import type { Bounds } from '../geo/geo';
import { sha256Hex } from '../storage/assets';
import { COVERAGE_URL, lookupSources, type ReadRange } from './coverage';
import { terrainDb, tileRowId } from './db';
import { isElevationWebp } from './decode';
import type { Derived } from './derive';
import { qualityOf } from './relief';
import { MIN_ZOOM, parentOf, parseTileKey, planTiles, tileKey, type TileId } from './tiles';
import { TERRAIN_FORMAT_VERSION, type TerrainMeta, type TerrainQuality, type TerrainSource } from './types';

/**
 * Elevation tiles by Mapterhorn: lossless WebP, terrarium encoding, no key. Its FAQ allows offline
 * storage «to the best of our knowledge» (https://mapterhorn.com/faq/, read 2026-12-23).
 */
export const TILE_URL = 'https://tiles.mapterhorn.com/{z}/{x}/{y}.webp';
export const MAX_TILE_BYTES = 1024 * 1024;
export const MAX_TERRAIN_BYTES = 48 * 1024 * 1024;
const PARALLEL = 4;
const ATTEMPTS = 3;
const STALL_MS = 25000;

export interface TerrainProgress {
    phase: 'download' | 'derive';
    done: number;
    total: number;
    bytes: number;
}

export type DeriveFn = (bounds: Bounds, quality: TerrainMeta['quality'], tiles: { key: string; bytes: ArrayBuffer }[]) => Promise<Derived>;

export function sameBounds(a: Bounds, b: Bounds): boolean {
    return a.every((value, i) => Math.abs(value - b[i]) < 1e-7);
}

const wait = (ms: number, signal: AbortSignal) => new Promise<void>((resolve, reject) => {
    const stop = () => {
        clearTimeout(timer);
        reject(signal.reason as Error);
    };
    const timer = setTimeout(() => {
        signal.removeEventListener('abort', stop);
        resolve();
    }, ms);
    signal.addEventListener('abort', stop, { once: true });
});

/** Read a response up to `limit` bytes; a longer one is cut off, never collected. */
async function readLimited(response: Response, limit: number, alive: () => void): Promise<Uint8Array<ArrayBuffer>> {
    if (Number(response.headers.get('content-length')) > limit || !response.body) {
        void response.body?.cancel().catch(() => undefined);
        throw new Error('terrain-tile');
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    while (true) {
        const { value, done } = await reader.read();
        alive();
        if (done) {
            break;
        }
        size += value.length;
        if (size > limit) {
            void reader.cancel().catch(() => undefined);
            throw new Error('terrain-tile');
        }
        chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
    }
    return bytes;
}

/** Fetch with a stall limit and a few tries. `null`: the server says there is no such file. */
async function fetchBytes(url: string, limit: number, signal: AbortSignal, init?: RequestInit): Promise<Uint8Array<ArrayBuffer> | null> {
    let lastError: Error = new Error('terrain-network');
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        signal.throwIfAborted();
        const transfer = new AbortController();
        const cancel = () => transfer.abort();
        signal.addEventListener('abort', cancel, { once: true });
        let stall = setTimeout(cancel, STALL_MS);
        const alive = () => {
            clearTimeout(stall);
            stall = setTimeout(cancel, STALL_MS);
        };
        let pause = 1500 * 3 ** attempt;
        try {
            const response = await fetch(url, { ...init, signal: transfer.signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
            alive();
            if (response.status === 404) {
                return null;
            }
            if (response.ok) {
                return await readLimited(response, limit, alive);
            }
            lastError = new Error(response.status === 429 ? 'terrain-busy' : 'terrain-network');
            if (response.status < 500 && response.status !== 429) {
                break;
            }
            pause = Math.max(pause, Math.min(30, Number(response.headers.get('retry-after')) || 0) * 1000);
        } catch (error) {
            signal.throwIfAborted();
            if (error instanceof Error && error.message === 'terrain-tile') {
                throw error;
            }
            if (typeof navigator !== 'undefined' && navigator.onLine === false) {
                throw new Error('terrain-offline');
            }
        } finally {
            clearTimeout(stall);
            signal.removeEventListener('abort', cancel);
        }
        if (attempt < ATTEMPTS - 1) {
            await wait(pause, signal);
        }
    }
    throw lastError;
}

async function sourcesOf(bounds: Bounds, signal: AbortSignal): Promise<TerrainSource[]> {
    const read: ReadRange = async (offset, length) => {
        const bytes = await fetchBytes(COVERAGE_URL, length, signal, { headers: { Range: `bytes=${offset}-${offset + length - 1}` } });
        if (!bytes) {
            throw new Error('coverage');
        }
        return bytes;
    };
    try {
        return await lookupSources(bounds, read);
    } catch {
        // The names are missing then, not the ground: the credit falls back to Mapterhorn alone.
        signal.throwIfAborted();
        return [];
    }
}

/** An intact stored tile, or null when it is missing or its bytes no longer match their hash. */
export async function readTile(areaId: string, key: string): Promise<ArrayBuffer | null> {
    const row = await terrainDb.tiles.get(tileRowId(areaId, key));
    if (!row || row.bytes.byteLength !== row.size || (await sha256Hex(new Uint8Array(row.bytes))) !== row.sha256) {
        return null;
    }
    return row.bytes;
}

export async function tileKeys(areaId: string): Promise<string[]> {
    const ids = await terrainDb.tiles.where('areaId').equals(areaId).primaryKeys();
    return ids.map((id) => id.slice(areaId.length + 1));
}

export async function removeTerrain(areaId: string): Promise<void> {
    await terrainDb.transaction('rw', terrainDb.sets, terrainDb.tiles, terrainDb.contours, async () => {
        await terrainDb.tiles.where('areaId').equals(areaId).delete();
        await terrainDb.contours.delete(areaId);
        await terrainDb.sets.delete(areaId);
    });
}

/** Put a complete set of tiles in place of what is stored, in one step: a failure leaves the old ground. */
export async function storeTiles(area: { id: string; bounds: Bounds }, from: { sources: TerrainSource[]; quality: TerrainQuality }, tiles: { key: string; bytes: Uint8Array }[]): Promise<TerrainMeta> {
    const rows = await Promise.all(tiles.map(async ({ key, bytes }) => ({
        id: tileRowId(area.id, key), areaId: area.id, key, bytes: bytes.slice().buffer as ArrayBuffer, size: bytes.length, sha256: await sha256Hex(bytes as Uint8Array<ArrayBuffer>),
    })));
    const meta: TerrainMeta = {
        areaId: area.id, formatVersion: TERRAIN_FORMAT_VERSION, bounds: area.bounds, state: 'tiles', absent: [], tileCount: rows.length,
        byteSize: rows.reduce((sum, row) => sum + row.size, 0), maxZoom: Math.max(...tiles.map((tile) => parseTileKey(tile.key).z)),
        quality: from.quality, sources: from.sources, received: true, revision: Date.now().toString(36), updatedAt: new Date().toISOString(),
    };
    await terrainDb.transaction('rw', terrainDb.sets, terrainDb.tiles, terrainDb.contours, async () => {
        await terrainDb.tiles.where('areaId').equals(area.id).delete();
        await terrainDb.contours.delete(area.id);
        await terrainDb.tiles.bulkPut(rows);
        await terrainDb.sets.put(meta);
    });
    return meta;
}

/** Contours, relief and exaggeration from the stored tiles; needs no network. */
export async function deriveTerrain(meta: TerrainMeta, derive: DeriveFn): Promise<TerrainMeta> {
    const tiles: { key: string; bytes: ArrayBuffer }[] = [];
    for (const key of await tileKeys(meta.areaId)) {
        const bytes = await readTile(meta.areaId, key);
        if (!bytes) {
            await terrainDb.tiles.delete(tileRowId(meta.areaId, key));
            await terrainDb.sets.put({ ...meta, state: 'partial' });
            throw new Error('terrain-damaged');
        }
        tiles.push({ key, bytes });
    }
    const { stats, exaggeration, interval, contours } = await derive(meta.bounds, meta.quality, tiles);
    const ready: TerrainMeta = { ...meta, state: 'ready', stats, exaggeration, interval };
    await terrainDb.transaction('rw', terrainDb.sets, terrainDb.contours, async () => {
        // Removed while this ran: a deleted area must not come back.
        if (await terrainDb.sets.get(meta.areaId)) {
            await terrainDb.contours.put({ areaId: meta.areaId, revision: meta.revision, data: contours });
            await terrainDb.sets.put(ready);
        }
    });
    return ready;
}

/**
 * Download the ground of one area. Every finished tile is stored at once, so an aborted or broken
 * download continues where it stopped. Only ever called from a button.
 */
export async function downloadTerrain(area: { id: string; bounds: Bounds }, options: { signal: AbortSignal; derive: DeriveFn; onProgress?: (progress: TerrainProgress) => void }): Promise<TerrainMeta> {
    const { signal, derive, onProgress } = options;
    const wanted = planTiles(area.bounds);
    let meta = await terrainDb.sets.get(area.id);
    if (meta && (!sameBounds(meta.bounds, area.bounds) || meta.formatVersion !== TERRAIN_FORMAT_VERSION || meta.state === 'ready')) {
        await removeTerrain(area.id);
        meta = undefined;
    }
    const keys = new Set(meta ? await tileKeys(area.id) : []);
    const absent = new Set(meta?.absent ?? []);
    let bytes = 0;
    if (meta) {
        await terrainDb.tiles.where('areaId').equals(area.id).each((row) => {
            bytes += row.size;
        });
    }
    const revision = meta?.revision ?? Date.now().toString(36);
    const record = (patch: Partial<TerrainMeta> = {}): TerrainMeta => ({
        areaId: area.id, formatVersion: TERRAIN_FORMAT_VERSION, bounds: area.bounds, state: 'partial', absent: [...absent],
        tileCount: keys.size, byteSize: bytes, maxZoom: Math.max(MIN_ZOOM, ...[...keys].map((key) => parseTileKey(key).z)),
        quality: 'coarse', sources: meta?.sources ?? [], revision, updatedAt: new Date().toISOString(), ...patch,
    });
    signal.throwIfAborted();
    await terrainDb.sets.put(record());

    const sources = meta?.sources.length ? meta.sources : await sourcesOf(area.bounds, signal);
    const isAbsent = (tile: TileId): boolean => absent.has(tileKey(tile)) || (tile.z > MIN_ZOOM && isAbsent(parentOf(tile)));
    const report = () => {
        const open = wanted.filter((tile) => !keys.has(tileKey(tile)) && !isAbsent(tile)).length;
        onProgress?.({ phase: 'download', done: keys.size, total: keys.size + open, bytes });
    };
    report();
    const fetchTile = async (tile: TileId) => {
        const key = tileKey(tile);
        const url = TILE_URL.replace('{z}', String(tile.z)).replace('{x}', String(tile.x)).replace('{y}', String(tile.y));
        const data = await fetchBytes(url, MAX_TILE_BYTES, signal);
        if (data === null) {
            absent.add(key);
        } else {
            if (!isElevationWebp(data)) {
                throw new Error('terrain-tile');
            }
            if (bytes + data.length > MAX_TERRAIN_BYTES) {
                throw new Error('terrain-too-large');
            }
            const sha256 = await sha256Hex(data);
            signal.throwIfAborted();
            await terrainDb.tiles.put({ id: tileRowId(area.id, key), areaId: area.id, key, bytes: data.buffer, size: data.length, sha256 });
            keys.add(key);
            bytes += data.length;
        }
        report();
    };
    try {
        // Zoom by zoom: where a zoom has no tile, the finer ones below it are not asked for.
        for (let z = MIN_ZOOM; z <= Math.max(...wanted.map((tile) => tile.z)); z++) {
            const queue = wanted.filter((tile) => tile.z === z && !keys.has(tileKey(tile)) && !isAbsent(tile));
            const group = new AbortController();
            const lane = async () => {
                while (queue.length && !group.signal.aborted) {
                    await fetchTile(queue.shift() as TileId).catch((error: unknown) => {
                        group.abort();
                        throw error;
                    });
                }
            };
            const lanes = await Promise.allSettled(Array.from({ length: PARALLEL }, lane));
            const failed = lanes.find((result) => result.status === 'rejected');
            if (failed) {
                throw failed.reason;
            }
        }
    } catch (error) {
        // Removed in the meantime (area deleted): leave nothing behind. Otherwise keep it for a resume.
        if (await terrainDb.sets.get(area.id)) {
            await terrainDb.sets.put(record({ sources }));
        } else {
            await removeTerrain(area.id);
        }
        throw error;
    }
    if (![...keys].some((key) => parseTileKey(key).z === MIN_ZOOM)) {
        await removeTerrain(area.id);
        throw new Error('terrain-none');
    }
    const complete = record({ state: 'tiles', sources });
    complete.quality = qualityOf(complete.maxZoom, sources);
    if (!(await terrainDb.sets.get(area.id))) {
        await removeTerrain(area.id);
        throw new DOMException('removed', 'AbortError');
    }
    await terrainDb.sets.put(complete);
    onProgress?.({ phase: 'derive', done: keys.size, total: keys.size, bytes });
    return deriveTerrain(complete, derive);
}
