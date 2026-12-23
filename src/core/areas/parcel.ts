import { deflateSync } from 'fflate';
import { z } from 'zod';
import { inflateCapped } from '../files/zip';
import type { Bounds } from '../geo/geo';
import { sha256Hex } from '../storage/assets';
import { geometryVertices } from './files';
import { bundledArea, getArea, MAX_FEATURES, saveArea } from './store';
import { AREA_FORMAT_VERSION, MAP_GROUPS, type AreaMeta, type MapGroup } from './types';

/**
 * An offline map on its way to another device: packed group by group, so the sender can leave parts out.
 *
 *   length (4) · JSON head · one deflated block per group
 *   block = coding (1) · columns: length (4) · JSON [type, properties, id?][] · varints (positions in the
 *           map, then coordinates as steps of 1e-7 degrees) · or, for data that this would change, plain JSON
 *
 * What arrives is compared with the sender's SHA-256 over the exact GeoJSON text.
 */
const COLUMNS = 1;
const PLAIN = 0;
const SCALE = 1e7;
/** A group inflates to well under this; anything larger is refused. */
const MAX_BLOCK = 32 * 1024 * 1024;
const MAX_HEAD = 8192;
const RINGS: Record<string, number> = { Point: 0, MultiPoint: 1, LineString: 1, MultiLineString: 2, Polygon: 2, MultiPolygon: 3 };
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

const PATHS = ['track', 'path', 'footway', 'cycleway', 'bridleway', 'steps', 'pedestrian', 'platform'];

/** Every feature belongs to exactly one group. */
export function groupOf(feature: GeoJSON.Feature): MapGroup {
    const tags = feature.properties ?? {};
    if (tags.building) {
        return 'buildings';
    }
    if (tags.highway) {
        return PATHS.includes(String(tags.highway)) ? 'paths' : 'roads';
    }
    if (tags.waterway || tags.water || tags.natural === 'water' || tags.landuse === 'reservoir' || tags.landuse === 'basin') {
        return 'water';
    }
    if ((tags.natural || tags.landuse || tags.leisure) && feature.geometry?.type !== 'Point') {
        return 'ground';
    }
    return 'other';
}

const HeadSchema = z.object({
    v: z.literal(1),
    id: z.string().regex(/^[\w.-]{1,120}$/),
    name: z.string().max(160),
    bounds: z.tuple([z.number().min(-180).max(180), z.number().min(-85).max(85), z.number().min(-180).max(180), z.number().min(-85).max(85)]).refine(([w, s, e, n]) => w < e && s < n),
    time: z.string().max(40),
    source: z.string().max(400),
    /** All groups the map has are here. */
    whole: z.boolean(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    groups: z.array(z.object({ g: z.enum(MAP_GROUPS), n: z.number().int().positive().max(MAX_FEATURES), size: z.number().int().positive() })).min(1)
        .refine((groups) => new Set(groups.map((group) => group.g)).size === groups.length && groups.reduce((sum, group) => sum + group.n, 0) <= MAX_FEATURES),
});

export interface AreaParcel {
    head: z.infer<typeof HeadSchema>;
    data: GeoJSON.FeatureCollection;
}

interface Placed {
    at: number;
    feature: GeoJSON.Feature;
}

export interface PackedGroup {
    group: MapGroup;
    count: number;
    block: Uint8Array;
}

/** The stored map, packed once; `areaParcel` puts the chosen groups together. */
export interface PackedArea {
    meta: AreaMeta;
    data: GeoJSON.FeatureCollection;
    groups: PackedGroup[];
}

function varint(out: number[], value: number): void {
    let rest = value;
    while (rest > 127) {
        out.push((rest % 128) | 128);
        rest = Math.floor(rest / 128);
    }
    out.push(rest);
}

function columns(placed: Placed[]): Uint8Array {
    const json = encoder.encode(JSON.stringify(placed.map(({ feature }) => (
        feature.id === undefined ? [feature.geometry.type, feature.properties] : [feature.geometry.type, feature.properties, feature.id]))));
    const numbers: number[] = [];
    let last = 0;
    for (const { at } of placed) {
        varint(numbers, at - last);
        last = at;
    }
    let x = 0;
    let y = 0;
    const step = (n: number) => varint(numbers, n < 0 ? -n * 2 - 1 : n * 2);
    const walk = (part: unknown[], depth: number) => {
        if (depth === 0) {
            const nextX = Math.round((part[0] as number) * SCALE);
            const nextY = Math.round((part[1] as number) * SCALE);
            step(nextX - x);
            step(nextY - y);
            x = nextX;
            y = nextY;
            return;
        }
        varint(numbers, part.length);
        part.forEach((child) => walk(child as unknown[], depth - 1));
    };
    placed.forEach(({ feature }) => walk((feature.geometry as GeoJSON.Point).coordinates, RINGS[feature.geometry.type]));
    const out = new Uint8Array(5 + json.length + numbers.length);
    out[0] = COLUMNS;
    new DataView(out.buffer).setUint32(1, json.length);
    out.set(json, 5);
    out.set(numbers, 5 + json.length);
    return out;
}

function fail(): never {
    throw new Error('relay-format');
}

function parse(bytes: Uint8Array): unknown {
    try {
        return JSON.parse(decoder.decode(bytes));
    } catch {
        return fail();
    }
}

function wellFormed(feature: GeoJSON.Feature): boolean {
    const { type, id, properties, geometry } = feature ?? {};
    return type === 'Feature'
        && (id === undefined || typeof id === 'number' || (typeof id === 'string' && id.length <= 120))
        && typeof properties === 'object' && properties !== null && !Array.isArray(properties)
        && Object.entries(properties).every(([key, value]) => key.length <= 120 && (typeof value === 'string' ? value.length <= 2000 : value === null || typeof value === 'number' || typeof value === 'boolean'))
        && typeof geometry === 'object' && geometry !== null && typeof geometry.type === 'string' && Object.hasOwn(RINGS, geometry.type)
        && geometryVertices(geometry.type, (geometry as GeoJSON.Point).coordinates) !== null;
}

/** Untrusted: sizes are checked against what is really there before anything is built. */
function readBlock(bytes: Uint8Array, count: number): Placed[] {
    let placed: Placed[];
    if (bytes[0] === PLAIN) {
        const value = parse(bytes.subarray(1));
        placed = Array.isArray(value) ? value.map((item) => (Array.isArray(item) ? { at: item[0], feature: item[1] } : fail())) : fail();
    } else if (bytes[0] === COLUMNS && bytes.length >= 5) {
        const end = 5 + new DataView(bytes.buffer, bytes.byteOffset).getUint32(1);
        const heads = end <= bytes.length ? parse(bytes.subarray(5, end)) : fail();
        if (!Array.isArray(heads) || heads.length !== count) {
            return fail();
        }
        let from = end;
        const next = (): number => {
            let value = 0;
            for (let scale = 1; scale < 2 ** 50; scale *= 128) {
                if (from >= bytes.length) {
                    return fail();
                }
                const byte = bytes[from++];
                value += (byte & 127) * scale;
                if (byte < 128) {
                    return value;
                }
            }
            return fail();
        };
        const step = () => {
            const n = next();
            return n % 2 === 1 ? -(n + 1) / 2 : n / 2;
        };
        let at = 0;
        const places = heads.map(() => (at += next()));
        let x = 0;
        let y = 0;
        const read = (depth: number): unknown[] => {
            if (depth === 0) {
                x += step();
                y += step();
                return [x / SCALE, y / SCALE];
            }
            const length = next();
            // Every child takes at least one byte.
            return length > bytes.length - from ? fail() : Array.from({ length }, () => read(depth - 1));
        };
        placed = heads.map((head: unknown, i) => {
            if (!Array.isArray(head) || typeof head[0] !== 'string' || !Object.hasOwn(RINGS, head[0])) {
                return fail();
            }
            const [type, properties, id] = head;
            const geometry = { type, coordinates: read(RINGS[type]) } as GeoJSON.Geometry;
            return { at: places[i], feature: (id === undefined ? { type: 'Feature', properties, geometry } : { type: 'Feature', id, properties, geometry }) as GeoJSON.Feature };
        });
        if (from !== bytes.length) {
            return fail();
        }
    } else {
        return fail();
    }
    if (placed.length !== count || !placed.every(({ at, feature }) => Number.isSafeInteger(at) && at >= 0 && wellFormed(feature))) {
        return fail();
    }
    return placed;
}

function packGroup(placed: Placed[]): Uint8Array {
    const text = JSON.stringify(placed.map(({ at, feature }) => [at, feature]));
    try {
        const block = columns(placed);
        if (JSON.stringify(readBlock(block, placed.length).map(({ at, feature }) => [at, feature])) === text) {
            return deflateSync(block, { level: 9 });
        }
    } catch {
        // Not expressible in columns: plain JSON below.
    }
    const json = encoder.encode(text);
    const plain = new Uint8Array(1 + json.length);
    plain.set(json, 1);
    return deflateSync(plain, { level: 9 });
}

export async function packArea(id: string): Promise<PackedArea> {
    const row = await getArea(id);
    if (!row) {
        throw new Error('area-unknown');
    }
    const byGroup = new Map<MapGroup, Placed[]>();
    row.data.features.forEach((feature, at) => {
        const group = groupOf(feature);
        if (!byGroup.has(group)) {
            byGroup.set(group, []);
        }
        byGroup.get(group)!.push({ at, feature });
    });
    const groups: PackedGroup[] = [];
    for (const group of MAP_GROUPS) {
        const placed = byGroup.get(group);
        if (placed) {
            groups.push({ group, count: placed.length, block: packGroup(placed) });
            // A large map takes a moment: let the screen breathe between groups.
            await new Promise((resolve) => setTimeout(resolve));
        }
    }
    return { meta: row.meta, data: row.data, groups };
}

const collection = (features: GeoJSON.Feature[]): GeoJSON.FeatureCollection => ({ type: 'FeatureCollection', features });

export async function areaParcel(packed: PackedArea, chosen: readonly MapGroup[]): Promise<Uint8Array> {
    const groups = packed.groups.filter(({ group }) => chosen.includes(group));
    if (groups.length === 0) {
        throw new Error('area-unknown');
    }
    const { meta } = packed;
    const head: AreaParcel['head'] = {
        v: 1, id: meta.id, name: meta.name.slice(0, 160), bounds: meta.bounds as Bounds, time: String(meta.dataTimestamp).slice(0, 40), source: String(meta.source).slice(0, 400),
        whole: groups.length === packed.groups.length && !meta.partial,
        sha256: await sha256Hex(JSON.stringify(collection(packed.data.features.filter((feature) => chosen.includes(groupOf(feature)))))),
        groups: groups.map(({ group, count, block }) => ({ g: group, n: count, size: block.length })),
    };
    const json = encoder.encode(JSON.stringify(head));
    const out = new Uint8Array(4 + json.length + groups.reduce((sum, { block }) => sum + block.length, 0));
    new DataView(out.buffer).setUint32(0, json.length);
    out.set(json, 4);
    let at = 4 + json.length;
    for (const { block } of groups) {
        out.set(block, at);
        at += block.length;
    }
    return out;
}

/** Everything is checked here, up to the sender's hash; nothing is stored. */
export async function openAreaParcel(bytes: Uint8Array): Promise<AreaParcel> {
    const length = bytes.length > 4 ? new DataView(bytes.buffer, bytes.byteOffset).getUint32(0) : 0;
    if (length === 0 || length > MAX_HEAD || 4 + length > bytes.length) {
        return fail();
    }
    const parsed = HeadSchema.safeParse(parse(bytes.subarray(4, 4 + length)));
    if (!parsed.success) {
        return fail();
    }
    const head = parsed.data;
    const placed: Placed[] = [];
    let at = 4 + length;
    for (const { g, n, size } of head.groups) {
        if (at + size > bytes.length) {
            return fail();
        }
        const part = readBlock(await inflateCapped(bytes.subarray(at, at + size), MAX_BLOCK), n);
        if (!part.every(({ feature }) => groupOf(feature) === g)) {
            return fail();
        }
        for (const item of part) {
            placed.push(item);
        }
        at += size;
    }
    if (at !== bytes.length) {
        return fail();
    }
    const data = collection(placed.sort((a, b) => a.at - b.at).map(({ feature }) => feature));
    if (await sha256Hex(JSON.stringify(data)) !== head.sha256) {
        throw new Error('area-checksum');
    }
    return { head, data };
}

export const sameSection = (a: readonly number[], b: readonly number[]) => a.every((side, i) => side === b[i]);

/** What taking the parcel would do here. A complete map is never replaced. */
export function parcelUse(existing: AreaMeta | undefined, head: AreaParcel['head']): 'new' | 'more' | 'have' {
    if (!existing) {
        return 'new';
    }
    if (!existing.partial) {
        return 'have';
    }
    return head.whole || !sameSection(existing.bounds, head.bounds) || head.groups.some(({ g }) => !existing.partial!.includes(g)) || existing.dataTimestamp !== head.time ? 'more' : 'have';
}

/** Stores the map under the id the plan names. Parts add to parts that are already here. */
export async function storeAreaParcel({ head, data }: AreaParcel): Promise<AreaMeta> {
    const existing = await getArea(head.id);
    if (existing && parcelUse(existing.meta, head) === 'have') {
        return existing.meta;
    }
    const sent = head.groups.map(({ g }) => g);
    let stored = data;
    let partial: MapGroup[] | undefined;
    if (!head.whole) {
        const kept = existing && sameSection(existing.meta.bounds, head.bounds) ? existing.data.features.filter((feature) => !sent.includes(groupOf(feature))) : [];
        stored = collection([...kept, ...data.features]);
        partial = MAP_GROUPS.filter((group) => sent.includes(group) || kept.some((feature) => groupOf(feature) === group));
    }
    const text = JSON.stringify(stored);
    const field = bundledArea(head.id);
    return saveArea({
        format: 'as-tac-map', formatVersion: AREA_FORMAT_VERSION, id: head.id, name: head.name, bounds: head.bounds as Bounds, dataTimestamp: head.time, source: head.source,
        attribution: '© OpenStreetMap contributors', license: 'ODbL 1.0', byteSize: encoder.encode(text).byteLength, sha256: await sha256Hex(text),
        // Exactly the file of the catalog: as good as downloaded.
        origin: head.whole && field?.sha256 === head.sha256 ? 'bundled' : 'import',
        ...(partial ? { partial } : {}),
        data: stored,
    });
}
