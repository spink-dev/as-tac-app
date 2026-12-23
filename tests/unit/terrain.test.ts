import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { db } from '../../src/core/storage/db';
import { distanceM, type Bounds } from '../../src/core/geo/geo';
import type { LngLat } from '../../src/core/model/schema';
import { contourLines, simplify, smooth, traceLevel } from '../../src/core/terrain/contours';
import { COVERAGE_URL, lookupSources, parseSources, pmtilesId } from '../../src/core/terrain/coverage';
import { terrainDb } from '../../src/core/terrain/db';
import { heightsFromPixels, isElevationWebp } from '../../src/core/terrain/decode';
import { derive, type Derived } from '../../src/core/terrain/derive';
import { downloadTerrain, MAX_TILE_BYTES, readTile, tileKeys } from '../../src/core/terrain/download';
import { buildProfile, climbDescent } from '../../src/core/terrain/profile';
import { contourInterval, exaggerationFor, qualityOf } from '../../src/core/terrain/relief';
import { sampleHeight, type HeightSample } from '../../src/core/terrain/sample';
import { lineOfSight } from '../../src/core/terrain/sight';
import '../../src/core/terrain/store';
import { estimateBytes, lngToX, MAX_TILES, planTiles, tileKey } from '../../src/core/terrain/tiles';
import { terrainStrings } from '../../src/i18n/modules/terrain';

const FIXTURES = new URL('../fixtures/terrain/', import.meta.url);
const expected = JSON.parse(readFileSync(new URL('heights.json', FIXTURES), 'utf8')) as {
    tile: [number, number, number];
    crop: { x: number; y: number; size: number };
    heights: { point: LngLat; h: number; z: number }[];
};
const MAHLWINKEL: Bounds = [11.809, 52.375, 11.84, 52.387];
/** Tile numbers from a separate implementation of the PMTiles v3 Hilbert order. */
const HILBERT = [19866988, 19819616, 22368681];

describe('tiles', () => {
    it('plans every zoom of Mahlwinkel and stays within the limit for huge areas', () => {
        const plan = planTiles(MAHLWINKEL);
        expect(new Set(plan.map((tile) => tile.z))).toEqual(new Set([12, 13, 14, 15]));
        expect(plan).toContainEqual({ z: 15, x: 17461, y: 10767 });
        const size = estimateBytes(plan.length);
        // Measured with the real tiles: about 1.6 MB.
        expect(size.low).toBeLessThan(1.7e6);
        expect(size.high).toBeGreaterThan(1.6e6);
        const large = planTiles([11, 52, 11.4, 52.2]);
        expect(large.length).toBeLessThanOrEqual(MAX_TILES);
        expect(Math.max(...large.map((tile) => tile.z))).toBeLessThan(15);
        expect(() => planTiles([0, 40, 20, 55])).toThrow('terrain-area-too-large');
    });

    it('agrees with the fixture about which tile holds the field', () => {
        expect(Math.floor(lngToX(11.8347, 15))).toBe(expected.tile[1]);
        expect(tileKey({ z: 15, x: 17461, y: 10767 })).toBe('15/17461/10767');
    });
});

describe('heights', () => {
    it('reads the same heights from real pixels as an independent decoder', () => {
        const { crop } = expected;
        const rgb = readFileSync(new URL('crop-128.rgb', FIXTURES));
        const rgba = new Uint8Array(crop.size * crop.size * 4);
        for (let i = 0; i < crop.size * crop.size; i++) {
            rgba.set([rgb[i * 3], rgb[i * 3 + 1], rgb[i * 3 + 2], 255], i * 4);
        }
        const part = heightsFromPixels(rgba, crop.size);
        const tile = new Float32Array(512 * 512).fill(NaN);
        for (let y = 0; y < crop.size; y++) {
            tile.set(part.subarray(y * crop.size, (y + 1) * crop.size), (crop.y + y) * 512 + crop.x);
        }
        const key = expected.tile.join('/');
        let compared = 0;
        for (const { point, h } of expected.heights) {
            const sample = sampleHeight(point, (k) => (k === key ? tile : undefined));
            if (sample && Number.isFinite(sample.h)) {
                expect(sample.h).toBeCloseTo(h, 2);
                expect(sample.z).toBe(15);
                compared++;
            }
        }
        // Four of the twelve places lie in the crop, each on a pixel and between four, plus those at its rim.
        expect(compared).toBeGreaterThanOrEqual(8);
    });

    it('falls back to a coarser zoom and joins neighbouring tiles without a step', () => {
        const flat = (h: number) => new Float32Array(512 * 512).fill(h);
        const tiles = new Map([['15/17461/10767', flat(10)], ['15/17462/10767', flat(20)], ['12/2182/1345', flat(5)]]);
        const lng = (x: number) => (x / 2 ** 15) * 360 - 180;
        const get = (key: string) => tiles.get(key);
        expect(sampleHeight([lng(17462), 52.379], get)?.h).toBeCloseTo(15, 3);
        expect(sampleHeight([lng(17460.5), 52.379], get)).toEqual({ h: 5, z: 12 });
        expect(sampleHeight([20, 52], get)).toBeNull();
    });

    it('refuses pixels no ground can have', () => {
        const pixels = new Uint8Array(16 * 16 * 4).map((_, i) => [128, 40, 0, 255][i % 4]);
        expect(heightsFromPixels(pixels, 16)[0]).toBe(40);
        const flipped = pixels.slice();
        flipped[(5 * 16 + 5) * 4] = 129;
        expect(() => heightsFromPixels(flipped, 16)).toThrow('terrain-decode');
        const absurd = pixels.slice();
        absurd[0] = 0;
        expect(() => heightsFromPixels(absurd, 16)).toThrow('terrain-decode');
    });
});

describe('relief', () => {
    const stats = (relief: number) => ({ min: 0, max: relief, low: 0, high: relief });

    it('stretches flat ground, leaves hills alone and picks the contour interval', () => {
        expect(exaggerationFor(stats(6))).toBe(6);
        expect(exaggerationFor(stats(400))).toBe(1);
        expect(contourInterval(stats(6), 'fine')).toBe(1);
        expect(contourInterval(stats(120), 'fine')).toBe(5);
        expect(contourInterval(stats(6), 'coarse')).toBe(10);
    });

    it('calls the 30 m surface model coarse, by zoom or by source', () => {
        const source = (resolution: number) => ({ id: 'a', name: '', producer: 'x', short: 'x', license: '', website: '', resolution, year: null });
        expect(qualityOf(15, [source(1), source(30)])).toBe('fine');
        expect(qualityOf(12, [source(1)])).toBe('coarse');
        expect(qualityOf(15, [source(30)])).toBe('coarse');
        expect(qualityOf(13, [source(10)])).toBe('medium');
    });
});

describe('contours', () => {
    const cone = (size: number) => {
        const data = new Float32Array(size * size);
        for (let y = 0; y < size; y++) {
            for (let x = 0; x < size; x++) {
                data[y * size + x] = 20 - Math.hypot(x - size / 2, y - size / 2) / 2;
            }
        }
        return { width: size, height: size, data };
    };

    it('draws one closed ring at the right radius', () => {
        const lines = traceLevel(cone(80), 10);
        expect(lines).toHaveLength(1);
        expect(lines[0][0]).toEqual(lines[0][lines[0].length - 1]);
        for (const [x, y] of lines[0]) {
            expect(Math.abs(Math.hypot(x - 40, y - 40) - 20)).toBeLessThan(0.1);
        }
    });

    it('keeps lines that leave the area open and in one piece', () => {
        const slope = { width: 30, height: 20, data: new Float32Array(600).map((_, i) => (i % 30) / 2) };
        const lines = traceLevel(slope, 5.2);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toHaveLength(20);
        expect(lines[0].every(([x]) => Math.abs(x - 10.4) < 1e-4)).toBe(true);
    });

    it('uses every crossed edge once on random ground, saddles included', () => {
        let seed = 7;
        const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
        const grid = { width: 60, height: 60, data: new Float32Array(3600).map(random) };
        const points = traceLevel(grid, 0.5)
            .flatMap((line) => (line[0].join() === line[line.length - 1].join() ? line.slice(1) : line))
            .map((point) => point.join());
        let crossings = 0;
        for (let i = 0; i < 3600; i++) {
            const high = grid.data[i] >= 0.5;
            crossings += i % 60 < 59 && high !== grid.data[i + 1] >= 0.5 ? 1 : 0;
            crossings += i < 3540 && high !== grid.data[i + 60] >= 0.5 ? 1 : 0;
        }
        expect(points).toHaveLength(crossings);
        expect(new Set(points).size).toBe(crossings);
    });

    it('marks every fifth line, smooths without shifting and simplifies', () => {
        const { features } = contourLines(cone(80), { interval: 1, cellM: 3, minLengthM: 60, toLngLat: (x: number, y: number): [number, number] => [x, y] });
        expect(features.length).toBeGreaterThan(10);
        for (const feature of features) {
            expect(feature.properties?.i).toBe(feature.properties?.h % 5 === 0 ? 1 : 0);
        }
        const even = { width: 40, height: 40, data: new Float32Array(1600).map((_, i) => i % 40) };
        expect(smooth(even, 2).data[20 * 40 + 20]).toBeCloseTo(20, 3);
        expect(simplify([[0, 0], [1, 0.01], [2, 0]], 0.1)).toEqual([[0, 0], [2, 0]]);
    });

    it('derives from tiles, filling what the finest zoom lacks', async () => {
        const slope = new Float32Array(512 * 512).map((_, i) => 40 + (i % 512) / 64);
        const result = await derive([11.8325, 52.376, 11.8545, 52.382], ['12/2182/1345', '15/17461/10767'], 'fine', async (key) => (key.startsWith('15') ? slope : new Float32Array(512 * 512).fill(44)));
        expect(result.stats.min).toBeGreaterThanOrEqual(40);
        expect(result.stats.max).toBeLessThanOrEqual(48);
        expect(result.interval).toBe(1);
        expect(result.contours.features.length).toBeGreaterThan(5);
    });
});

/** Ground given by a function of the distance east of the origin. */
const ORIGIN: LngLat = [11.8, 52.38];
const east = (m: number): LngLat => [ORIGIN[0] + m / (111320 * Math.cos((52.38 * Math.PI) / 180)), ORIGIN[1]];
const ground = (height: (d: number) => number, z = 15) => (point: LngLat): HeightSample => ({ h: height(distanceM(ORIGIN, point)), z });

describe('profile', () => {
    it('sums climb and descent without counting noise', () => {
        expect(climbDescent([0, 0.2, 0, 0.2, 0, 0.2], 0.5)).toEqual({ climb: 0, descent: 0 });
        const { climb, descent } = climbDescent([0, 2, 1.8, 5, 1, 1.2, 3], 0.5);
        expect(climb).toBeCloseTo(7);
        expect(descent).toBeCloseTo(4);
    });

    it('finds the steepest stretch and marks gaps', () => {
        const ramp = ground((d) => (d < 100 ? 10 : d < 130 ? 10 + (d - 100) * 0.3 : 19));
        const profile = buildProfile([ORIGIN, east(200)], ramp);
        expect(profile?.length).toBeCloseTo(200, 0);
        expect(profile?.climb).toBeCloseTo(9, 1);
        expect(profile?.descent).toBe(0);
        expect(profile?.steepest?.grade).toBeCloseTo(0.3, 2);
        expect(profile?.steepest?.from).toBeGreaterThan(98);
        expect(profile?.gaps).toBe(false);
        const holed = buildProfile([ORIGIN, east(200)], (p) => (distanceM(ORIGIN, p) > 120 ? null : ramp(p)));
        expect(holed?.gaps).toBe(true);
        expect(buildProfile([ORIGIN, east(200)], () => null)).toBeNull();
    });
});

describe('line of sight', () => {
    const sight = (height: (d: number) => number, z = 15, eyes: [number, number] = [1.7, 1.7]) => lineOfSight(ORIGIN, east(300), ...eyes, ground(height, z));

    it('knows a berm from open ground, with an uncertainty band', () => {
        expect(sight(() => 40)).toMatchObject({ ok: true, blocked: false, close: false });
        const berm = (h: number) => (d: number) => (Math.abs(d - 150) < 5 ? 40 + h : 40);
        const result = sight(berm(3));
        expect(result).toMatchObject({ ok: true, blocked: true, close: false });
        expect(result.ok && result.at).toBeGreaterThan(144);
        expect(result.ok && result.clearance).toBeCloseTo(-1.3, 1);
        expect(sight(berm(1.6))).toMatchObject({ ok: true, blocked: false, close: true });
        expect(sight(berm(1.6), 15, [0.3, 0.3])).toMatchObject({ blocked: true });
    });

    it('gives no verdict on coarse data or outside the terrain', () => {
        expect(sight(() => 40, 12)).toEqual({ ok: false, reason: 'coarse' });
        expect(lineOfSight(ORIGIN, east(300), 1.7, 1.7, (p) => (distanceM(ORIGIN, p) > 200 ? null : { h: 40, z: 15 }))).toEqual({ ok: false, reason: 'missing' });
        expect(lineOfSight(ORIGIN, east(1), 1.7, 1.7, () => ({ h: 40, z: 15 }))).toEqual({ ok: false, reason: 'short' });
    });

    it('never promises a clear view', () => {
        const texts = Object.values(terrainStrings).flatMap((value) => [...value]);
        expect(texts.filter((text) => /sicht frei|freie sicht|clear (view|sight|line)/i.test(text))).toEqual([]);
        expect(terrainStrings['terrain.sight.open'][0]).toBe('Gelände verdeckt nicht – Bewuchs und Gebäude nicht berücksichtigt');
        expect(terrainStrings['terrain.sight.blocked'][0]).toBe('Durch Gelände verdeckt');
    });
});

/** A small PMTiles v3 file: root directory, one leaf directory, uncompressed. */
function archive(entries: { id: number; json: unknown }[]): Uint8Array {
    const varint = (n: number): number[] => (n < 128 ? [n] : [(n % 128) | 128, ...varint(Math.floor(n / 128))]);
    const bodies = entries.map((entry) => new TextEncoder().encode(JSON.stringify(entry.json)));
    const directory = (rows: { id: number; run: number; length: number }[]) => new Uint8Array([
        ...varint(rows.length),
        ...rows.flatMap((row, i) => varint(row.id - (rows[i - 1]?.id ?? 0))),
        ...rows.flatMap((row) => varint(row.run)),
        ...rows.flatMap((row) => varint(row.length)),
        ...rows.flatMap((_, i) => varint(i === 0 ? 1 : 0)),
    ]);
    const leaf = directory(entries.map((entry, i) => ({ id: entry.id, run: 1, length: bodies[i].length })));
    const root = directory([{ id: 0, run: 0, length: leaf.length }]);
    const head = new Uint8Array(127);
    head.set(new TextEncoder().encode('PMTiles'));
    head[7] = 3;
    head[97] = 1;
    head[98] = 1;
    const view = new DataView(head.buffer);
    [127, root.length, 0, 0, 127 + root.length, leaf.length, 127 + root.length + leaf.length].forEach((value, i) => view.setUint32(8 + i * 8, value, true));
    return new Uint8Array([...head, ...root, ...leaf, ...bodies.flatMap((body) => [...body])]);
}

describe('coverage index', () => {
    const lsa = {
        desachsenanhalt: { name: 'DGM', producer: 'Landesamt für Vermessung und Geoinformation Sachsen-Anhalt (LVermGeo)', producer_short: 'Sachsen-Anhalt', resolution: 1, license: 'dl-de/by-2-0', website: 'javascript:alert(1)', access_year: 2025 },
        glo30: { name: 'GLO-30', producer: 'Copernicus', resolution: 30 },
    };

    it('numbers tiles like PMTiles', () => {
        expect([[0, 0], [0, 1], [1, 1], [1, 0]].map(([x, y]) => pmtilesId({ z: 1, x, y }))).toEqual([1, 2, 3, 4]);
        expect([[2182, 1345], [2274, 1427], [4095, 17]].map(([x, y]) => pmtilesId({ z: 12, x, y }))).toEqual(HILBERT);
    });

    it('finds the local survey and keeps only harmless fields', async () => {
        const file = archive([{ id: HILBERT[0], json: lsa }]);
        const sources = await lookupSources(MAHLWINKEL, async (offset, length) => file.slice(offset, offset + length));
        expect(sources.map((source) => source.id)).toEqual(['desachsenanhalt', 'glo30']);
        expect(sources[0]).toMatchObject({ short: 'Sachsen-Anhalt', website: '' });
        expect(parseSources([1, 2])).toEqual([]);
        await expect(lookupSources(MAHLWINKEL, async () => new Uint8Array(200))).rejects.toThrow();
    });
});

describe('download', () => {
    const area = { id: 'feld', bounds: MAHLWINKEL };
    const tile = new Uint8Array(readFileSync(new URL(`${expected.tile.join('-')}.webp`, FIXTURES)));
    const derived: Derived = { stats: { min: 40, max: 46, low: 41, high: 46 }, exaggeration: 6, interval: 1, contours: { type: 'FeatureCollection', features: [] } };
    let requests: string[] = [];
    let respond: (key: string) => Response;
    const run = (signal = new AbortController().signal, onProgress?: Parameters<typeof downloadTerrain>[1]['onProgress']) => downloadTerrain(area, { signal, derive: async () => derived, onProgress });

    beforeEach(async () => {
        await Promise.all([terrainDb.sets.clear(), terrainDb.tiles.clear(), terrainDb.contours.clear()]);
        requests = [];
        respond = () => new Response(tile);
        vi.stubGlobal('fetch', vi.fn(async (url: string) => {
            if (url === COVERAGE_URL) {
                return new Response(null, { status: 404 });
            }
            const key = url.replace('https://tiles.mapterhorn.com/', '').replace('.webp', '');
            requests.push(key);
            return respond(key);
        }));
    });
    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('recognises exactly the tiles it expects', () => {
        expect(isElevationWebp(tile)).toBe(true);
        expect(isElevationWebp(tile.slice(0, 10))).toBe(false);
        expect(isElevationWebp(new TextEncoder().encode('<html>not a tile at all, sorry</html>'))).toBe(false);
    });

    it('stores every tile with its hash and reports progress', async () => {
        const progress: number[] = [];
        const meta = await run(undefined, ({ done }) => progress.push(done));
        const count = planTiles(MAHLWINKEL).length;
        expect(meta).toMatchObject({ state: 'ready', tileCount: count, maxZoom: 15, quality: 'fine', exaggeration: 6, interval: 1, byteSize: count * tile.length });
        expect(Math.max(...progress)).toBe(count);
        expect((await readTile('feld', '15/17461/10767'))?.byteLength).toBe(tile.length);
        const row = await terrainDb.tiles.filter((entry) => entry.id.endsWith('15/17461/10767')).first();
        await terrainDb.tiles.update(row!.id, { bytes: new Uint8Array(tile.length).buffer });
        // Damaged bytes are never passed on, whether that shows as null or as an error.
        expect(await readTile('feld', '15/17461/10767').catch(() => null)).toBeNull();
    });

    it('does not ask for finer tiles where the server has none', async () => {
        respond = (key) => (key.startsWith('12/') ? new Response(tile) : new Response(null, { status: 404 }));
        const meta = await run();
        expect(meta).toMatchObject({ maxZoom: 12, quality: 'coarse' });
        expect(requests.some((key) => key.startsWith('14/'))).toBe(false);
    });

    it('stops on abort, keeps what is there and resumes with the rest only', async () => {
        const controller = new AbortController();
        await expect(run(controller.signal, ({ done }) => {
            if (done >= 6) {
                controller.abort();
            }
        })).rejects.toThrow();
        const kept = await tileKeys('feld');
        expect(kept.length).toBeGreaterThanOrEqual(6);
        expect(kept.length).toBeLessThan(planTiles(MAHLWINKEL).length);
        expect((await terrainDb.sets.get('feld'))?.state).toBe('partial');
        requests = [];
        const meta = await run();
        expect(meta.state).toBe('ready');
        expect(requests.filter((key) => kept.includes(key))).toEqual([]);
        expect(meta.tileCount).toBe(planTiles(MAHLWINKEL).length);
    });

    it('refuses oversized and foreign answers', async () => {
        respond = () => new Response(new Uint8Array(MAX_TILE_BYTES + 1));
        await expect(run()).rejects.toThrow('terrain-tile');
        respond = () => new Response('<html>captive portal</html>');
        await expect(run()).rejects.toThrow('terrain-tile');
        expect(await tileKeys('feld')).toEqual([]);
    });

    it('goes with its area', async () => {
        await db.areaMeta.put({ id: 'feld', meta: { id: 'feld', bounds: MAHLWINKEL } } as never);
        await run();
        await db.areaMeta.delete('feld');
        await vi.waitFor(async () => {
            expect(await terrainDb.sets.get('feld')).toBeUndefined();
            expect(await terrainDb.tiles.count()).toBe(0);
        });
    });
});
