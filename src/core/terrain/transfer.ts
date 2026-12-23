import { z } from 'zod';
import { hasArea, listAreas } from '../areas/store';
import type { AreaMeta } from '../areas/types';
import type { Bounds } from '../geo/geo';
import { packInWorker, unpackInWorker } from './client';
import { readTile, sameBounds, tileKeys } from './download';
import { completeZoom, gridOf, MAX_CELLS } from './grid';
import { PACK_VERSION } from './pack';
import { loadTerrain, storeReceived, usableTerrain } from './store';
import { MAX_ZOOM, MIN_ZOOM, parseTileKey } from './tiles';
import type { TerrainMeta } from './types';

/** Largest packed ground that is passed on by code: about a minute and a half (assumed, see docs/relay.md). */
export const MAX_TRANSFER = 500 * 1024;

const text = (max: number) => z.string().max(max);
const pixel = z.number().int().min(0).max(2 ** MAX_ZOOM * 512);

/** Untrusted: comes from another phone. */
export const TerrainHeadSchema = z.object({
    v: z.literal(PACK_VERSION),
    area: z.string().min(1).max(120),
    name: text(200),
    bounds: z.tuple([z.number().min(-180).max(180), z.number().min(-85).max(85), z.number().min(-180).max(180), z.number().min(-85).max(85)]).refine(([w, s, e, n]) => w < e && s < n),
    quality: z.enum(['fine', 'medium', 'coarse']),
    sources: z.array(z.object({
        id: text(80), name: text(200), producer: text(200), short: text(80), license: text(200),
        // Shown as a link.
        website: text(400).refine((url) => url === '' || /^https?:\/\//i.test(url)),
        resolution: z.number().min(0).max(1000), year: z.number().int().min(1900).max(2200).nullable(),
    })).max(12),
    grid: z.object({
        z: z.number().int().min(MIN_ZOOM).max(MAX_ZOOM), x: pixel, y: pixel, w: z.number().int().positive(), h: z.number().int().positive(),
        base: z.number().int().min(-500 * 256).max(9000 * 256), step: z.number().int().min(1).max(9500 * 256), sha256: z.string().regex(/^[0-9a-f]{64}$/),
    }).refine((grid) => grid.w * grid.h <= MAX_CELLS),
}).refine(({ bounds, grid }) => {
    // One pixel of play: browsers may round the projection differently.
    const own = gridOf(bounds as Bounds, grid.z);
    return (['x', 'y', 'w', 'h'] as const).every((side) => Math.abs(own[side] - grid[side]) <= 2);
});
export type TerrainHead = z.infer<typeof TerrainHeadSchema>;

export interface TerrainParcel {
    head: TerrainHead;
    data: Uint8Array;
}

/** The ground of an area at the finest zoom that is complete and fits a code, exactly as stored. */
export async function packTerrain(area: { id: string; name: string; bounds: Bounds }, budget = MAX_TRANSFER): Promise<TerrainParcel> {
    const meta = usableTerrain(await loadTerrain(area.id), area.bounds);
    if (!meta) {
        throw new Error('terrain-none');
    }
    const keys = await tileKeys(area.id);
    if (completeZoom(area.bounds, keys, MAX_ZOOM) === null) {
        throw new Error('terrain-gaps');
    }
    for (let zoom = completeZoom(area.bounds, keys, MAX_ZOOM); zoom !== null; zoom = completeZoom(area.bounds, keys, zoom - 1)) {
        const tiles: { key: string; bytes: ArrayBuffer }[] = [];
        for (const key of keys.filter((item) => parseTileKey(item).z === zoom)) {
            const bytes = await readTile(area.id, key);
            if (!bytes) {
                throw new Error('terrain-damaged');
            }
            tiles.push({ key, bytes });
        }
        const { head: grid, data } = await packInWorker(area.bounds, zoom, tiles);
        if (data.length <= Math.min(budget, MAX_TRANSFER)) {
            return {
                head: {
                    v: PACK_VERSION, area: area.id, name: area.name.slice(0, 200), bounds: area.bounds, sources: meta.sources, grid,
                    // The coarsest zoom is the surface model, whatever the finer ones are made of.
                    quality: zoom === MIN_ZOOM ? 'coarse' : meta.quality,
                },
                data,
            };
        }
    }
    throw new Error('relay-too-large');
}

/** The stored map this ground belongs to: same id, or same section for maps drawn on each device. */
export async function findTerrainArea(head: TerrainHead): Promise<AreaMeta | null> {
    const same = await hasArea(head.area);
    if (same && sameBounds(same.bounds, head.bounds as Bounds)) {
        return same;
    }
    return (await listAreas()).find((area) => sameBounds(area.bounds, head.bounds as Bounds)) ?? null;
}

/** Whether this device already has ground at least as fine. */
export async function hasAsFine(area: { id: string; bounds: Bounds }, head: TerrainHead): Promise<boolean> {
    const meta = usableTerrain(await loadTerrain(area.id), area.bounds);
    return meta !== null && meta.maxZoom >= head.grid.z;
}

type Tiles = Awaited<ReturnType<typeof unpackInWorker>>;

/** Unpack and compare with the sender's hash; stores nothing. */
export function checkTerrain(parcel: TerrainParcel): Promise<Tiles> {
    return unpackInWorker(parcel.head.grid, parcel.data);
}

export function storeTerrain(area: { id: string; bounds: Bounds }, parcel: TerrainParcel, tiles: Tiles): Promise<TerrainMeta> {
    return storeReceived(area, parcel.head, tiles);
}

/** Checked first, and only then stored. */
export async function takeTerrain(area: { id: string; bounds: Bounds }, parcel: TerrainParcel): Promise<TerrainMeta> {
    if (!sameBounds(area.bounds, parcel.head.bounds as Bounds)) {
        throw new Error('terrain-other-area');
    }
    return storeTerrain(area, parcel, await checkTerrain(parcel));
}
