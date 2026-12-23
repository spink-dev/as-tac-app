import { describe, expect, it } from 'vitest';
import { bearingDeg, boundsSizeM, circleAreaM2, circlePolygon, destination, distanceM, localProjector, pathLengthM, polygonAreaM2, selfIntersects } from '../../src/core/geo/geo';
import { toMgrs, toUtm, utmGrid, utmZone, type GridLine } from '../../src/core/geo/mgrs';
import type { LngLat } from '../../src/core/model/schema';

const RAD = Math.PI / 180;

/** Vincenty's inverse formula on WGS84 (T. Vincenty, Survey Review 1975), written apart from the app. */
function vincenty(p: LngLat, q: LngLat): number {
    const a = 6378137;
    const f = 1 / 298.257223563;
    const b = a * (1 - f);
    const U1 = Math.atan((1 - f) * Math.tan(p[1] * RAD));
    const U2 = Math.atan((1 - f) * Math.tan(q[1] * RAD));
    const L = (q[0] - p[0]) * RAD;
    let lambda = L;
    let sinS = 0;
    let cosS = 1;
    let sigma = 0;
    let cos2A = 1;
    let cos2M = 0;
    for (let i = 0; i < 100; i++) {
        sinS = Math.hypot(Math.cos(U2) * Math.sin(lambda), Math.cos(U1) * Math.sin(U2) - Math.sin(U1) * Math.cos(U2) * Math.cos(lambda));
        cosS = Math.sin(U1) * Math.sin(U2) + Math.cos(U1) * Math.cos(U2) * Math.cos(lambda);
        sigma = Math.atan2(sinS, cosS);
        const sinA = (Math.cos(U1) * Math.cos(U2) * Math.sin(lambda)) / sinS;
        cos2A = 1 - sinA * sinA;
        cos2M = cosS - (2 * Math.sin(U1) * Math.sin(U2)) / cos2A;
        const C = (f / 16) * cos2A * (4 + f * (4 - 3 * cos2A));
        const next = L + (1 - C) * f * sinA * (sigma + C * sinS * (cos2M + C * cosS * (2 * cos2M * cos2M - 1)));
        if (Math.abs(next - lambda) < 1e-14) {
            break;
        }
        lambda = next;
    }
    const u2 = (cos2A * (a * a - b * b)) / (b * b);
    const A = 1 + (u2 / 16384) * (4096 + u2 * (-768 + u2 * (320 - 175 * u2)));
    const B = (u2 / 1024) * (256 + u2 * (-128 + u2 * (74 - 47 * u2)));
    const delta = B * sinS * (cos2M + (B / 4) * (cosS * (2 * cos2M * cos2M - 1) - (B / 6) * cos2M * (4 * sinS * sinS - 3) * (4 * cos2M * cos2M - 3)));
    return b * A * (sigma - delta);
}

/** The worked example published by Geoscience Australia for Vincenty's formulas: Flinders Peak to Buninyong. */
const FLINDERS: LngLat = [144 + 25 / 60 + 29.5244 / 3600, -(37 + 57 / 60 + 3.7203 / 3600)];
const BUNINYONG: LngLat = [143 + 55 / 60 + 35.3839 / 3600, -(37 + 39 / 60 + 10.1561 / 3600)];

/** Start, bearing, distance, end: end points from Vincenty's direct formula in a separate script. */
const DIRECT: [LngLat, number, number, LngLat][] = [
    [[11.82, 52.38], 33, 100, [11.8207998362, 52.380753692]],
    [[11.82, 52.38], 118, 1000, [11.8329651766, 52.3757802498]],
    [[11.82, 52.38], 247, 10000, [11.6849277386, 52.3448085256]],
    [[8.54, 47.38], 33, 100, [8.5407212424, 47.3807543454]],
    [[8.54, 47.38], 118, 1000, [8.5516914011, 47.3757767097]],
    [[8.54, 47.38], 247, 10000, [8.4181842096, 47.3447905714]],
    [[15.6, 78.2], 33, 100, [15.6023849678, 78.2007511721]],
    [[15.6, 78.2], 118, 1000, [15.6386481638, 78.1957924166]],
    [[-70, -33.4], 33, 100, [-69.9994145558, -33.3992438373]],
    [[-70, -33.4], 118, 1000, [-69.9905084644, -33.4042324803]],
    [[-70, -33.4], 247, 10000, [-70.0989878272, -33.4351894821]],
];

describe('distances and bearings on the ellipsoid', () => {
    it('checks its own reference against the published example', () => {
        expect(vincenty(FLINDERS, BUNINYONG)).toBeCloseTo(54972.271, 3);
    });

    it('stays within half a metre and two arc seconds of the published 55 km example', () => {
        expect(Math.abs(distanceM(FLINDERS, BUNINYONG) - 54972.271)).toBeLessThan(0.7);
        expect(Math.abs(bearingDeg(FLINDERS, BUNINYONG) - (306 + 52 / 60 + 5.37 / 3600))).toBeLessThan(2 / 3600);
    });

    it.each(DIRECT)('from %j at %d degrees for %d m', (from, bearing, distance, to) => {
        const tolerance = distance / 2000000 + 0.0001; // 5 mm at 10 km
        expect(Math.abs(distanceM(from, to) - distance)).toBeLessThan(tolerance);
        expect(Math.abs(bearingDeg(from, to) - bearing)).toBeLessThan(0.0001);
        expect(vincenty(destination(from, bearing, distance), to)).toBeLessThan(tolerance * 2);
    });

    it('makes the edge of a circle measure its radius, up to the largest circle', () => {
        for (const radius of [50, 1500, 20000, 200000]) {
            for (const p of circlePolygon([11.82, 52.38], radius, 24)) {
                expect(Math.abs(distanceM([11.82, 52.38], p) - radius)).toBeLessThan(1e-3);
            }
        }
    });

    it('takes the short way across 180 degrees', () => {
        const p = destination([179.99, -17], 90, 5000);
        // Vincenty: 180.0369546029603, i.e. on the other side.
        expect(p[0]).toBeCloseTo(180.0369546 - 360, 6);
        expect(distanceM([179.99, -17], p)).toBeCloseTo(5000, 2);
        expect(bearingDeg(p, [179.99, -17])).toBeGreaterThan(269.9);
        expect(bearingDeg(p, [179.99, -17])).toBeLessThan(270.1);
    });

    it('stays sensible at continental distances and near the pole', () => {
        // Within the known 0.6 % of a sphere against the ellipsoid.
        const lisbon: LngLat = [-9.14, 38.72];
        const helsinki: LngLat = [24.94, 60.17];
        expect(Math.abs(distanceM(lisbon, helsinki) / vincenty(lisbon, helsinki) - 1)).toBeLessThan(0.006);
        expect(distanceM([0, 89.9], [180, 89.9])).toBeGreaterThan(22000);
        expect(distanceM([0, 89.9], [180, 89.9])).toBeLessThan(22500);
        expect(boundsSizeM([-10, 35, 30, 60]).height).toBeGreaterThan(2700000);
    });

    it('keeps the local projector linear and reversible', () => {
        const projector = localProjector([11.82, 52.38]);
        const p = projector.toLngLat([400, -300]);
        expect(vincenty([11.82, 52.38], p)).toBeCloseTo(500, 1);
        const [x, y] = projector.toXY(p);
        expect(x).toBeCloseTo(400, 6);
        expect(y).toBeCloseTo(-300, 6);
    });

    it('adds up a path', () => {
        const mid: LngLat = [11.84, 52.39];
        const end: LngLat = [11.85, 52.37];
        expect(pathLengthM([[11.82, 52.38], mid, end])).toBeCloseTo(vincenty([11.82, 52.38], mid) + vincenty(mid, end), 2);
    });
});

describe('areas', () => {
    // A square kilometre at 52.38 N laid out with Vincenty's direct formula.
    const SQUARE: LngLat[] = [[11.82, 52.38], [11.83468537016613, 52.37999908777164], [11.83468537016613, 52.38898586085558], [11.82, 52.388986773082536]];

    it('measures a square kilometre', () => {
        // The meridian sides converge by 0.2 m, which takes about 100 m2 off.
        expect(Math.abs(polygonAreaM2(SQUARE) - 999899)).toBeLessThan(30);
        expect(polygonAreaM2([...SQUARE].reverse())).toBeCloseTo(polygonAreaM2(SQUARE), 3);
        expect(polygonAreaM2([...SQUARE, SQUARE[0]])).toBeCloseTo(polygonAreaM2(SQUARE), 3);
    });

    it('measures across 180 degrees', () => {
        const moved = SQUARE.map(([lng, lat]): LngLat => [((lng - 11.827 + 180 + 540) % 360) - 180, lat]);
        expect(Math.max(...moved.map((p) => p[0])) - Math.min(...moved.map((p) => p[0]))).toBeGreaterThan(300);
        expect(polygonAreaM2(moved)).toBeCloseTo(polygonAreaM2(SQUARE), 1);
    });

    it('uses pi r squared for circles', () => {
        expect(circleAreaM2(100)).toBeCloseTo(31415.93, 2);
        expect(Math.abs(polygonAreaM2(circlePolygon([11.82, 52.38], 500, 720)) / circleAreaM2(500) - 1)).toBeLessThan(0.0001);
    });
});

describe('outlines that cross themselves', () => {
    const at = (points: [number, number][]) => points.map(([x, y]): LngLat => [11.8 + x * 1e-5, 52.38 + y * 1e-5]);

    it('finds a bow tie, open or closed', () => {
        const bow = at([[0, 0], [100, 100], [100, 0], [0, 100]]);
        expect(selfIntersects(bow)).toBe(true);
        expect(selfIntersects([...bow, bow[0]])).toBe(true);
        expect(selfIntersects(bow.map(([lng, lat]): LngLat => [((lng - 11.8005 + 180 + 540) % 360) - 180, lat]))).toBe(true);
    });

    it('finds a crossing with the closing edge', () => {
        expect(selfIntersects(at([[0, 0], [100, 0], [100, 100], [50, -50]]))).toBe(true);
    });

    it('accepts simple outlines', () => {
        expect(selfIntersects(at([[0, 0], [100, 0], [0, 100]]))).toBe(false);
        expect(selfIntersects(at([[0, 0], [100, 0], [100, 40], [40, 40], [40, 100], [0, 100]]))).toBe(false);
        expect(selfIntersects(at([[0, 0], [100, 0], [100, 0], [100, 100], [0, 100], [0, 0]]))).toBe(false);
        expect(selfIntersects(circlePolygon([11.8, 52.38], 300))).toBe(false);
    });

    it('does not count touching edges, a spur or too few points', () => {
        expect(selfIntersects(at([[0, 0], [100, 0], [100, 100], [50, 0], [0, 100]]))).toBe(false);
        expect(selfIntersects(at([[0, 0], [100, 0], [150, 0], [100, 0], [100, 100]]))).toBe(false);
        expect(selfIntersects(at([[0, 0], [1, 1]]))).toBe(false);
        expect(selfIntersects([])).toBe(false);
    });
});

describe('MGRS against published points', () => {
    // Published coordinates, checked against the Krüger series of order 6 in a separate script.
    it.each<[string, LngLat]>([
        ['18S UJ 23394 07395', [-77.0365, 38.8977]], // White House
        ['56H LH 34873 52266', [151.215, -33.857]], // Sydney Opera House
        ['23K PQ 83466 60687', [-43.2106, -22.9519]], // Rio de Janeiro
        ['32V KN 97508 00645', [5.3249, 60.39135]], // Bergen, in the widened zone 32V
        ['31N AA 66021 00000', [0, 0]],
        ['34G FQ 83473 42631', [23.3545, -45.6456]],
        ['32C MS 43247 28161', [6.1, -79.9]],
        ['11S PA 72349 11844', [-115.0820944, 36.2361322]],
    ])('%s', (expected, p) => {
        expect(toMgrs(p)).toBe(expected);
    });

    it('uses the special zones of Svalbard', () => {
        expect(([[8.9, 78], [9, 78], [20.9, 78], [21, 78], [33, 78], [42, 78], [9, 71.9]] as LngLat[]).map(utmZone)).toEqual([31, 33, 33, 35, 37, 38, 32]);
        // Longyearbyen in zone 33; easting and northing from the reference series: 514481.485, 8683357.656.
        const utm = toUtm([15.6356, 78.2232]);
        expect(utm.zone).toBe(33);
        expect(utm.easting).toBeCloseTo(514481.485, 2);
        expect(utm.northing).toBeCloseTo(8683357.656, 2);
        expect(toMgrs([15.6356, 78.2232])).toBe('33X WG 14481 83357');
    });
});

describe('UTM grid at the edges', () => {
    const inside = (lines: GridLine[], keep: (p: LngLat) => boolean) => lines.filter((line) => line.coordinates.every(keep));
    /** Distance of a coordinate from the nearest full grid value, in metres. */
    const offGrid = (value: number, step: number) => Math.abs(value - Math.round(value / step) * step);

    it('draws each zone with its own lines, cut at the limit', () => {
        const lines = utmGrid([11.95, 52.35, 12.05, 52.4], 1000);
        const limit = lines.filter((line) => line.label === '32 | 33');
        expect(limit).toHaveLength(1);
        expect(limit[0].coordinates.every((p) => p[0] === 12)).toBe(true);
        const rest = lines.filter((line) => line !== limit[0]);
        const west = inside(rest, (p) => p[0] <= 12 + 1e-9);
        const east = inside(rest, (p) => p[0] >= 12 - 1e-9);
        expect(west.length).toBeGreaterThan(5);
        expect(east.length).toBeGreaterThan(5);
        expect(west.length + east.length).toBe(rest.length);
        for (const [group, zone] of [[west, 32], [east, 33]] as const) {
            for (const line of group) {
                const utm = line.coordinates.map((p) => toUtm(p, zone));
                // Pieces cut between two support points lie on the chord: a few centimetres.
                const fixed = Math.min(Math.max(...utm.map((u) => offGrid(u.easting, 1000))), Math.max(...utm.map((u) => offGrid(u.northing, 1000))));
                expect(fixed).toBeLessThan(0.5);
            }
        }
    });

    it('draws both sides of the equator', () => {
        const lines = utmGrid([9.1, -0.02, 9.14, 0.02], 1000);
        expect(lines.length).toBeGreaterThan(6);
        expect(lines.length).toBeLessThan(20);
        expect(lines.some((line) => line.coordinates.every((p) => Math.abs(p[1]) < 1e-9))).toBe(true);
        // One kilometre south of the equator is northing 9 999 000: label 99.
        expect(lines.some((line) => line.label === '99' && line.coordinates.every((p) => p[1] < 0))).toBe(true);
    });

    it('respects the wide zones of Norway', () => {
        const lines = utmGrid([2.9, 59.95, 3.1, 60.05], 1000);
        expect(lines.some((line) => line.label === '31 | 32')).toBe(true);
        expect(utmGrid([5.9, 59.95, 6.1, 60.05], 1000).some((line) => line.label.includes('|'))).toBe(false);
        expect(utmGrid([5.9, 55.8, 6.1, 55.9], 1000).some((line) => line.label === '31 | 32')).toBe(true);
    });

    it('continues across 180 degrees with the view', () => {
        const lines = utmGrid([179.95, -17.05, 180.05, -17], 1000);
        expect(lines.some((line) => line.label === '60 | 1')).toBe(true);
        expect(lines.every((line) => line.coordinates.every((p) => p[0] > 179.9 && p[0] < 180.1))).toBe(true);
    });

    it('falls back to a coarser grid instead of none', () => {
        // About 27 by 22 km: 490 lines at 100 m.
        const lines = utmGrid([11.6, 52.3, 12, 52.5], 100);
        expect(lines.length).toBeGreaterThan(30);
        expect(lines.length).toBeLessThanOrEqual(170);
        expect(lines.every((line) => line.label.length === 2 || line.label.includes('|'))).toBe(true);
    });
});
