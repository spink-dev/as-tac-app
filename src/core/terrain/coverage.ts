import { gunzipSync } from 'fflate';
import type { Bounds } from '../geo/geo';
import { tilesAtZoom, type TileId } from './tiles';
import type { TerrainSource } from './types';

/**
 * Which survey the ground comes from: Mapterhorn's coverage index, a small PMTiles archive whose
 * zoom-12 entries are JSON objects of the local sources. Three to four short range requests.
 * PMTiles v3: https://github.com/protomaps/PMTiles/blob/main/spec/v3/spec.md
 */
export const COVERAGE_URL = 'https://download.mapterhorn.com/coverage-index.pmtiles';
const INDEX_ZOOM = 12;
const FIRST_BYTES = 16384;
const MAX_PART = 512 * 1024;

export type ReadRange = (offset: number, length: number) => Promise<Uint8Array>;

interface Entry {
    id: number;
    run: number;
    length: number;
    offset: number;
}

/** Hilbert position of a tile, as PMTiles numbers them. */
export function pmtilesId({ z, x, y }: TileId): number {
    let id = (4 ** z - 1) / 3;
    let [tx, ty] = [x, y];
    for (let s = 2 ** (z - 1); s >= 1; s /= 2) {
        const rx = (tx & s) > 0 ? 1 : 0;
        const ry = (ty & s) > 0 ? 1 : 0;
        id += s * s * ((3 * rx) ^ ry);
        if (ry === 0) {
            if (rx === 1) {
                tx = s - 1 - (tx & (s - 1));
                ty = s - 1 - (ty & (s - 1));
            }
            [tx, ty] = [ty, tx];
        }
    }
    return id;
}

function unpack(bytes: Uint8Array): Uint8Array {
    if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) {
        return bytes;
    }
    // The last four bytes of gzip name the unpacked size: refuse a bomb before unpacking.
    const size = new DataView(bytes.buffer, bytes.byteOffset + bytes.length - 4, 4).getUint32(0, true);
    if (size > 4 * 1024 * 1024) {
        throw new Error('coverage');
    }
    return gunzipSync(bytes);
}

export function readDirectory(packed: Uint8Array): Entry[] {
    const bytes = unpack(packed);
    let at = 0;
    const varint = () => {
        let value = 0;
        let factor = 1;
        while (at < bytes.length) {
            const byte = bytes[at++];
            value += (byte & 127) * factor;
            if (byte < 128) {
                return value;
            }
            factor *= 128;
        }
        throw new Error('coverage');
    };
    const n = varint();
    if (n > 100000) {
        throw new Error('coverage');
    }
    const entries: Entry[] = Array.from({ length: n }, () => ({ id: 0, run: 0, length: 0, offset: 0 }));
    let id = 0;
    for (const entry of entries) {
        id += varint();
        entry.id = id;
    }
    for (const entry of entries) {
        entry.run = varint();
    }
    for (const entry of entries) {
        entry.length = varint();
    }
    entries.forEach((entry, i) => {
        const value = varint();
        entry.offset = value === 0 && i > 0 ? entries[i - 1].offset + entries[i - 1].length : value - 1;
    });
    return entries;
}

function find(entries: Entry[], id: number): Entry | null {
    let result: Entry | null = null;
    for (const entry of entries) {
        if (entry.id > id) {
            break;
        }
        result = entry;
    }
    return result && (result.run === 0 || id < result.id + result.run) ? result : null;
}

const text = (value: unknown, max: number) => (typeof value === 'string' ? value.slice(0, max) : '');

/** Keep plain, bounded fields only: this is remote data shown in the interface. */
export function parseSources(json: unknown): TerrainSource[] {
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
        return [];
    }
    return Object.entries(json as Record<string, unknown>).slice(0, 40).flatMap(([id, value]) => {
        const row = value as Record<string, unknown> | null;
        if (!row || typeof row !== 'object' || typeof row.resolution !== 'number' || !(row.resolution > 0) || !row.producer) {
            return [];
        }
        const website = text(row.website, 300);
        return [{
            id: id.slice(0, 60),
            name: text(row.name, 160),
            producer: text(row.producer, 240),
            short: text(row.producer_short, 60) || text(row.producer, 60),
            license: text(row.license, 120),
            website: website.startsWith('https://') ? website : '',
            resolution: row.resolution,
            year: typeof row.access_year === 'number' ? row.access_year : null,
        }];
    });
}

export async function lookupSources(bounds: Bounds, read: ReadRange): Promise<TerrainSource[]> {
    const head = await read(0, FIRST_BYTES);
    if (head.length < 127 || String.fromCharCode(...head.subarray(0, 7)) !== 'PMTiles' || head[7] !== 3) {
        throw new Error('coverage');
    }
    const view = new DataView(head.buffer, head.byteOffset);
    const u64 = (at: number) => view.getUint32(at, true) + view.getUint32(at + 4, true) * 2 ** 32;
    const part = async (offset: number, length: number) => {
        if (length > MAX_PART) {
            throw new Error('coverage');
        }
        return read(offset, length);
    };
    const [rootAt, rootSize, leavesAt, tilesAt] = [u64(8), u64(16), u64(40), u64(56)];
    const root = rootAt + rootSize <= head.length ? head.subarray(rootAt, rootAt + rootSize) : await part(rootAt, rootSize);
    const rootEntries = readDirectory(root);
    const leaves = new Map<number, Entry[]>();
    const found = new Map<string, TerrainSource>();
    for (const tile of tilesAtZoom(bounds, INDEX_ZOOM).slice(0, 16)) {
        const id = pmtilesId(tile);
        let entry = find(rootEntries, id);
        for (let depth = 0; entry && entry.run === 0 && depth < 3; depth++) {
            let leaf = leaves.get(entry.offset);
            if (!leaf) {
                leaf = readDirectory(await part(leavesAt + entry.offset, entry.length));
                leaves.set(entry.offset, leaf);
            }
            entry = find(leaf, id);
        }
        if (entry && entry.run > 0) {
            const json = JSON.parse(new TextDecoder().decode(unpack(await part(tilesAt + entry.offset, entry.length)))) as unknown;
            for (const source of parseSources(json)) {
                found.set(source.id, source);
            }
        }
    }
    return [...found.values()].sort((a, b) => a.resolution - b.resolution);
}
