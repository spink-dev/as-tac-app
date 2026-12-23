import { unzlibSync } from 'fflate';
import { describe, expect, it } from 'vitest';
import type { Bounds } from '../../src/core/geo/geo';
import { MAX_PLAN, openReceived, packTerrainParcel } from '../../src/core/relay/bundle';
import { createFrames, FrameCollector, MAX_PAYLOAD } from '../../src/core/relay/fountain';
import { heightsFromPixels, isElevationPng } from '../../src/core/terrain/decode';
import { completeZoom, gridOf, packHeights, unpackHeights } from '../../src/core/terrain/grid';
import { packGrid, unpackGrid } from '../../src/core/terrain/pack';
import type { HeightTile } from '../../src/core/terrain/sample';
import { MIN_ZOOM, TILE_PX, tileKey, tilesAtZoom } from '../../src/core/terrain/tiles';
import { TerrainHeadSchema, type TerrainHead } from '../../src/core/terrain/transfer';

const FIELD: Bounds = [11.809, 52.375, 11.84, 52.387];
const ZOOM = 14;

/** Ground with slopes, a step and noise, in 1/16 m, the same wherever it is read from. */
function ground(x: number, y: number): number {
    const noise = ((x * 7919 + y * 104729) ^ (x * y)) & 7;
    return (Math.round(Math.sin(x / 40) * 60 + Math.cos(y / 55) * 45) + (x % 300 > 150 ? 48 : 0) + noise) / 16 + 45;
}
const tile = async (key: string): Promise<HeightTile> => {
    const [, tx, ty] = key.split('/').map(Number);
    return Float32Array.from({ length: TILE_PX * TILE_PX }, (_, i) => ground(tx * TILE_PX + (i % TILE_PX), ty * TILE_PX + Math.floor(i / TILE_PX)));
};

/** Reads the PNGs this app writes (filter 1 only), independent of the writer. */
function readPng(bytes: Uint8Array): Float32Array {
    expect(isElevationPng(bytes)).toBe(true);
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    const raw = unzlibSync(bytes.subarray(41, 41 + view.getUint32(33)));
    const rgba = new Uint8ClampedArray(TILE_PX * TILE_PX * 4);
    for (let y = 0; y < TILE_PX; y++) {
        const at = y * (TILE_PX * 3 + 1);
        expect(raw[at]).toBe(1);
        for (let x = 0; x < TILE_PX; x++) {
            for (let c = 0; c < 3; c++) {
                rgba[(y * TILE_PX + x) * 4 + c] = (raw[at + 1 + x * 3 + c] + (x ? rgba[(y * TILE_PX + x - 1) * 4 + c] : 0)) & 255;
            }
            rgba[(y * TILE_PX + x) * 4 + 3] = 255;
        }
    }
    return heightsFromPixels(rgba) as Float32Array;
}

describe('packed heights', () => {
    it('come back unchanged, whatever they look like', () => {
        const shapes: [number, number, (x: number, y: number) => number][] = [
            [1, 1, () => 5], [1, 40, (_, y) => y * 3], [40, 1, (x) => x % 7], [64, 50, () => 0],
            [90, 70, (x, y) => Math.round((ground(x, y) - 40) * 16)], [33, 31, (x, y) => ((x * 48271 + y * 69621) % 65521) * 37],
            [30, 30, (x) => (x === 15 ? 2_000_000 : 0)],
        ];
        for (const [w, h, at] of shapes) {
            const grid = Int32Array.from({ length: w * h }, (_, i) => at(i % w, Math.floor(i / w)));
            expect(unpackGrid(packGrid(grid, w, h), w, h)).toEqual(grid);
        }
    });
});

describe('ground from phone to phone', () => {
    it('stores exactly the heights that were sent', async () => {
        const { head, data } = await packHeights(FIELD, ZOOM, tile);
        expect(head.step).toBe(16);
        const tiles = new Map((await unpackHeights(head, data)).map(({ key, bytes }) => [key, bytes]));
        const { x, y, w, h } = gridOf(FIELD, ZOOM);
        let differing = 0;
        let compared = 0;
        for (const id of tilesAtZoom(FIELD, ZOOM)) {
            const got = readPng(tiles.get(tileKey(id)) as Uint8Array);
            for (let i = 0; i < got.length; i++) {
                const px = id.x * TILE_PX + (i % TILE_PX);
                const py = id.y * TILE_PX + Math.floor(i / TILE_PX);
                if (px >= x && px < x + w && py >= y && py < y + h) {
                    compared += 1;
                    differing += got[i] === ground(px, py) ? 0 : 1;
                }
            }
        }
        expect(compared).toBe(w * h);
        expect(differing).toBe(0);
        for (let z = MIN_ZOOM; z < ZOOM; z++) {
            expect(tilesAtZoom(FIELD, z).every((id) => tiles.has(tileKey(id)))).toBe(true);
        }
    }, 20000);

    it('refuses data with a single changed byte, and a wrong hash', async () => {
        const { head, data } = await packHeights(FIELD, 12, tile);
        for (const at of [0, data.length >> 1, data.length - 6]) {
            const broken = data.slice();
            broken[at] ^= 1;
            await expect(unpackHeights(head, broken)).rejects.toThrow();
        }
        await expect(unpackHeights({ ...head, base: head.base + 1 }, data)).rejects.toThrow('terrain-differs');
        await expect(unpackHeights({ ...head, w: 100000, h: 100000 }, data)).rejects.toThrow('terrain-too-large');
    });

    it('takes the finest zoom without a gap', () => {
        const keys = [12, 13, 14].flatMap((z) => tilesAtZoom(FIELD, z).map(tileKey));
        expect(completeZoom(FIELD, keys, 15)).toBe(14);
        expect(completeZoom(FIELD, keys, 13)).toBe(13);
        expect(completeZoom(FIELD, keys.slice(0, -1), 15)).toBe(13);
        expect(completeZoom(FIELD, [], 15)).toBeNull();
    });
});

describe('ground parcels', () => {
    const parcel = async (): Promise<{ head: TerrainHead; data: Uint8Array }> => {
        const { head: grid, data } = await packHeights(FIELD, 13, tile);
        return { head: { v: 1, area: 'feld', name: 'Feld', bounds: FIELD, quality: 'fine', sources: [], grid }, data };
    };

    it('survive the moving code with every second frame lost', async () => {
        const sent = await parcel();
        const source = await createFrames(packTerrainParcel(sent), 997);
        const collector = new FrameCollector();
        let payload: Uint8Array | null = null;
        for (let seq = 0; seq < source.blocks * 6 && !payload; seq += 2) {
            const result = await collector.push(source.frame(seq));
            payload = result.state === 'done' ? result.payload : null;
        }
        const got = await openReceived(payload as unknown as Uint8Array);
        expect(got).toEqual({ kind: 'terrain', ...sent });
    });

    it('are refused when the head does not fit', async () => {
        const { head, data } = await parcel();
        const bad: unknown[] = [
            { ...head, v: 2 }, { ...head, bounds: [11.84, 52.375, 11.809, 52.387] }, { ...head, grid: { ...head.grid, w: head.grid.w + 9 } },
            { ...head, grid: { ...head.grid, z: 15 } }, { ...head, grid: { ...head.grid, sha256: 'x' } },
            { ...head, sources: [{ id: 'a', name: 'a', producer: 'a', short: 'a', license: 'a', website: 'javascript:alert(1)', resolution: 1, year: null }] },
        ];
        for (const item of bad) {
            expect(TerrainHeadSchema.safeParse(item).success).toBe(false);
            await expect(openReceived(packTerrainParcel({ head: item as TerrainHead, data }))).rejects.toThrow();
        }
    });

    it('may be larger than a plan, but not without limit', async () => {
        const { head } = await parcel();
        expect((await openReceived(packTerrainParcel({ head, data: new Uint8Array(MAX_PLAN + 10) }))).kind).toBe('terrain');
        await expect(openReceived(new Uint8Array(MAX_PAYLOAD + 1))).rejects.toThrow('relay-too-large');
    });
});
