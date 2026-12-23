import { create } from 'zustand';
import { db, requestPersistence } from '../storage/db';
import { registerStorageSize } from '../storage/usage';
import type { Bounds } from '../geo/geo';
import type { LngLat } from '../model/schema';
import { decodeInWorker, deriveInWorker } from './client';
import { terrainDb } from './db';
import { deriveTerrain, downloadTerrain, readTile, removeTerrain, sameBounds, storeTiles, tileKeys, type TerrainProgress } from './download';
import { neededKeys, sampleHeight, type HeightSample, type HeightTile } from './sample';
import { TERRAIN_FORMAT_VERSION, type TerrainMeta, type TerrainQuality, type TerrainSource } from './types';

const VIEW_KEY = 'as-tac.terrain';

/** How the ground is drawn: a device preference, never part of a plan. */
export interface TerrainView {
    hillshade: boolean;
    contours: boolean;
}

function readView(): TerrainView {
    try {
        const stored = JSON.parse(localStorage.getItem(VIEW_KEY) ?? 'null') as Partial<TerrainView> | null;
        return { hillshade: stored?.hillshade !== false, contours: stored?.contours !== false };
    } catch {
        return { hillshade: true, contours: true };
    }
}

interface TerrainState {
    /** Stored terrain by area id; `undefined` = not looked up yet, `null` = none. */
    sets: Record<string, TerrainMeta | null | undefined>;
    jobs: Record<string, TerrainProgress | undefined>;
    view: TerrainView;
    /** Spot of the profile the user points at, shown on the map (never stored). */
    cursor: LngLat | null;
    /** Counts decoded tiles, so readers that found nothing try again. */
    loaded: number;
}

export const useTerrain = create<TerrainState>(() => ({ sets: {}, jobs: {}, view: readView(), cursor: null, loaded: 0 }));

export function setTerrainView(patch: Partial<TerrainView>) {
    const view = { ...useTerrain.getState().view, ...patch };
    useTerrain.setState({ view });
    try {
        localStorage.setItem(VIEW_KEY, JSON.stringify(view));
    } catch {
        // Session-only when storage is unavailable.
    }
}

function setMeta(areaId: string, meta: TerrainMeta | null) {
    useTerrain.setState((state) => ({ sets: { ...state.sets, [areaId]: meta } }));
}

/** Look up what is stored for an area (once; later changes arrive through the store). */
export async function loadTerrain(areaId: string): Promise<TerrainMeta | null> {
    const known = useTerrain.getState().sets[areaId];
    if (known !== undefined) {
        return known;
    }
    let meta = (await terrainDb.sets.get(areaId).catch(() => undefined)) ?? null;
    if (meta && meta.formatVersion > TERRAIN_FORMAT_VERSION) {
        // Written by a newer app: leave it alone, show none.
        meta = null;
    }
    if (useTerrain.getState().sets[areaId] === undefined) {
        setMeta(areaId, meta);
    }
    if (meta?.state === 'tiles' && !useTerrain.getState().jobs[areaId]) {
        // The app was closed between the last tile and the contours: finish without the network.
        void deriveTerrain(meta, deriveInWorker).then((ready) => setMeta(areaId, ready), async () => {
            setMeta(areaId, (await terrainDb.sets.get(areaId)) ?? null);
        });
    }
    return meta;
}

const running = new Map<string, AbortController>();

function setJob(areaId: string, job: TerrainProgress | undefined) {
    useTerrain.setState((state) => ({ jobs: { ...state.jobs, [areaId]: job } }));
}

/** Runs on when the dialog or panel that started it closes; `cancelTerrain` stops it. */
export async function startTerrain(area: { id: string; bounds: Bounds }): Promise<TerrainMeta | null> {
    if (running.has(area.id)) {
        return null;
    }
    const controller = new AbortController();
    running.set(area.id, controller);
    setJob(area.id, { phase: 'download', done: 0, total: 0, bytes: 0 });
    void requestPersistence();
    try {
        const meta = await downloadTerrain(area, { signal: controller.signal, derive: deriveInWorker, onProgress: (progress) => setJob(area.id, progress) });
        dropTiles(area.id);
        setMeta(area.id, meta);
        return meta;
    } catch (error) {
        setMeta(area.id, (await terrainDb.sets.get(area.id).catch(() => undefined)) ?? null);
        if (controller.signal.aborted) {
            return null;
        }
        throw error;
    } finally {
        running.delete(area.id);
        setJob(area.id, undefined);
    }
}

/** Ground from another phone, already compared with the sender's hash. Replaces what is stored for the area. */
export async function storeReceived(area: { id: string; bounds: Bounds }, from: { sources: TerrainSource[]; quality: TerrainQuality }, tiles: { key: string; bytes: Uint8Array }[]): Promise<TerrainMeta> {
    if (running.has(area.id)) {
        throw new Error('terrain-busy');
    }
    running.set(area.id, new AbortController());
    void requestPersistence();
    try {
        const stored = await storeTiles(area, from, tiles);
        dropTiles(area.id);
        const meta = await deriveTerrain(stored, deriveInWorker);
        setMeta(area.id, meta);
        return meta;
    } catch (error) {
        setMeta(area.id, (await terrainDb.sets.get(area.id).catch(() => undefined)) ?? null);
        throw error;
    } finally {
        running.delete(area.id);
    }
}

export function cancelTerrain(areaId: string) {
    running.get(areaId)?.abort();
}

export async function deleteTerrain(areaId: string): Promise<void> {
    cancelTerrain(areaId);
    await removeTerrain(areaId);
    dropTiles(areaId);
    setMeta(areaId, null);
}

// The ground goes with its area, whoever deletes it.
db.areaMeta.hook('deleting', (id, _row, transaction) => {
    transaction.on('complete', () => {
        void deleteTerrain(id).catch(() => undefined);
    });
});

/** Terrain whose area is gone (deleted by an older app or in another tab). */
export async function sweepTerrain(): Promise<void> {
    const areas = new Set(await db.areaMeta.toCollection().primaryKeys());
    for (const id of await terrainDb.sets.toCollection().primaryKeys()) {
        if (!areas.has(id) && !running.has(id)) {
            await deleteTerrain(id);
        }
    }
}

/** Terrain that can be drawn and read for this area. */
export function usableTerrain(meta: TerrainMeta | null | undefined, bounds?: Bounds): TerrainMeta | null {
    return meta?.state === 'ready' && (!bounds || sameBounds(meta.bounds, bounds)) ? meta : null;
}

// Decoded tiles, 1 MB each: the recently used ones stay.
const CACHE_TILES = 24;
const decoded = new Map<string, HeightTile>();
const loading = new Map<string, Promise<HeightTile | null>>();
const stored = new Map<string, Promise<Set<string>>>();

function dropTiles(areaId: string) {
    stored.delete(areaId);
    for (const map of [decoded, loading]) {
        for (const key of [...map.keys()]) {
            if (key.startsWith(`${areaId}|`)) {
                map.delete(key);
            }
        }
    }
}

function storedKeys(areaId: string): Promise<Set<string>> {
    let keys = stored.get(areaId);
    if (!keys) {
        keys = tileKeys(areaId).then((list) => new Set(list));
        stored.set(areaId, keys);
    }
    return keys;
}

function loadTile(areaId: string, key: string): Promise<HeightTile | null> {
    const id = `${areaId}|${key}`;
    const hit = decoded.get(id);
    if (hit) {
        // Most recently used moves to the end.
        decoded.delete(id);
        decoded.set(id, hit);
        return Promise.resolve(hit);
    }
    const pending = loading.get(id);
    if (pending) {
        return pending;
    }
    const read = async () => {
        const bytes = await readTile(areaId, key);
        return bytes ? decodeInWorker(bytes) : null;
    };
    const job = read();
    loading.set(id, job);
    return job.then((heights) => {
        // Replaced or deleted while it was decoding: do not keep it.
        if (heights && loading.get(id) === job) {
            decoded.set(id, heights);
            for (const old of decoded.keys()) {
                if (decoded.size <= CACHE_TILES) {
                    break;
                }
                decoded.delete(old);
            }
            useTerrain.setState((state) => ({ loaded: state.loaded + 1 }));
        }
        return heights;
    }).finally(() => {
        if (loading.get(id) === job) {
            loading.delete(id);
        }
    });
}

/** Heights along a line: loads what it needs first, then reads synchronously. */
export async function heightReader(areaId: string, points: readonly LngLat[]): Promise<(point: LngLat) => HeightSample | null> {
    const keys = await storedKeys(areaId);
    const tiles = new Map<string, HeightTile>();
    await Promise.all(neededKeys(points, (key) => keys.has(key)).map(async (key) => {
        const tile = await loadTile(areaId, key);
        if (!tile) {
            // A damaged tile must not be papered over with the coarse one below it.
            throw new Error('terrain-damaged');
        }
        tiles.set(key, tile);
    }));
    const meta = await loadTerrain(areaId);
    const [west, south, east, north] = meta?.received ? meta.bounds : [-180, -90, 180, 90];
    // Received ground ends at the area: what its tiles hold beyond is only there for drawing.
    return (point) => (point[0] < west || point[0] > east || point[1] < south || point[1] > north ? null : sampleHeight(point, (key) => tiles.get(key)));
}

registerStorageSize('terrain', async () => (await terrainDb.sets.toArray()).reduce((sum, set) => sum + set.byteSize, 0));

/** Test hook for the browser suite: the height the app reads at a point. */
if (typeof window !== 'undefined') {
    (window as unknown as { __asTacHeight: (areaId: string, point: LngLat) => Promise<HeightSample | null> }).__asTacHeight = async (areaId, point) => (await heightReader(areaId, [point]))(point);
}
