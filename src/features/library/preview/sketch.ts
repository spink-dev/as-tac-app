import type { Bounds } from '../../../core/geo/geo';

/**
 * A map reduced to what a preview shows: ground cover, water, buildings, roads and place names of
 * one area, clipped to its bounds, on an integer grid. Small enough to ship for every catalogue
 * field (`fields/*.json`, written by scripts/build-previews.mjs) and to keep on the device for
 * downloaded areas, so the start screen never reads a multi-megabyte area just to draw a thumbnail.
 *
 * This file runs in the browser and in Node (the script): type imports only, no DOM.
 */
export const SKETCH_VERSION = 1;

export const FILLS = ['residential', 'industrial', 'farm', 'grass', 'scrub', 'wood', 'water', 'building'] as const;
export const LINES = ['waterLine', 'rail', 'path', 'track', 'road', 'major'] as const;
export type FillKind = typeof FILLS[number];
export type LineKind = typeof LINES[number];

export interface Sketch {
    v: number;
    /** SHA-256 of the area data it was made from. */
    sha: string;
    bounds: Bounds;
    /** Grid size: x runs 0…w (west to east), y runs 0…h (north to south). */
    w: number;
    h: number;
    fills: Partial<Record<FillKind, string>>;
    lines: Partial<Record<LineKind, string>>;
    /** Wind turbines and other generators: landmarks in the woods. */
    power: string;
    /** Place names, most important first: name, x, y, rank (0 = town … 3 = locality). */
    places: [string, number, number, number][];
}

/** `thumb` ships with the app and serves cards; `full` is for the large preview. */
export type Detail = 'thumb' | 'full';
const DETAIL: Record<Detail, { grid: number; tolerance: number; minArea: number; minBuilding: number; paths: boolean }> = {
    thumb: { grid: 700, tolerance: 1.1, minArea: 26, minBuilding: 9, paths: false },
    full: { grid: 3000, tolerance: 1, minArea: 40, minBuilding: 6, paths: true },
};

type Pt = [number, number];

const PATHS = new Set(['path', 'footway', 'cycleway', 'steps', 'bridleway', 'pedestrian']);
const MAJOR = new Set(['motorway', 'trunk', 'primary', 'secondary', 'motorway_link', 'trunk_link', 'primary_link', 'secondary_link']);
const MINOR = new Set(['tertiary', 'tertiary_link', 'residential', 'unclassified', 'living_street', 'service', 'road']);
const PLACE_RANK: Record<string, number> = { city: 0, town: 0, village: 1, suburb: 1, hamlet: 2, quarter: 2, neighbourhood: 2, isolated_dwelling: 3, locality: 3 };

type Tags = Record<string, unknown>;
const among = (value: unknown, values: string[]) => typeof value === 'string' && values.includes(value);

/** Same classes as the basemap style (src/map/basemap.ts). */
export function fillKind(tags: Tags): FillKind | null {
    if (tags.building) {
        return 'building';
    }
    if (tags.natural === 'water' || among(tags.waterway, ['riverbank', 'dock']) || among(tags.landuse, ['reservoir', 'basin'])) {
        return 'water';
    }
    if (tags.natural === 'wood' || tags.landuse === 'forest') {
        return 'wood';
    }
    if (among(tags.natural, ['scrub', 'heath']) || among(tags.landuse, ['orchard', 'vineyard', 'plant_nursery'])) {
        return 'scrub';
    }
    if (among(tags.natural, ['grassland', 'wetland']) || among(tags.landuse, ['meadow', 'grass', 'village_green', 'recreation_ground', 'cemetery', 'allotments']) || among(tags.leisure, ['park', 'pitch', 'garden', 'playground'])) {
        return 'grass';
    }
    if (among(tags.landuse, ['farmland', 'farmyard', 'animal_keeping', 'greenhouse_horticulture'])) {
        return 'farm';
    }
    if (among(tags.landuse, ['industrial', 'commercial', 'retail', 'military', 'construction', 'railway', 'brownfield'])) {
        return 'industrial';
    }
    return tags.landuse === 'residential' ? 'residential' : null;
}

export function lineKind(tags: Tags): LineKind | null {
    const highway = typeof tags.highway === 'string' ? tags.highway : '';
    if (MAJOR.has(highway)) {
        return 'major';
    }
    if (MINOR.has(highway)) {
        return 'road';
    }
    if (highway === 'track') {
        return 'track';
    }
    if (PATHS.has(highway)) {
        return 'path';
    }
    if (tags.railway) {
        return 'rail';
    }
    return tags.waterway ? 'waterLine' : null;
}

/* ---------------------------------------------------------------- encoding */

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const CODE = new Map([...ALPHABET].map((char, i) => [char, i]));

function pushNumber(value: number, out: string[]) {
    let n = value < 0 ? -value * 2 - 1 : value * 2;
    while (n >= 32) {
        out.push(ALPHABET[32 + (n % 32)]);
        n = Math.floor(n / 32);
    }
    out.push(ALPHABET[n]);
}

/** Paths as deltas on the grid, 5 bits per character; paths are separated by commas. */
export function encodePaths(paths: Pt[][]): string {
    return paths.map((path) => {
        const out: string[] = [];
        let x = 0;
        let y = 0;
        for (const point of path) {
            pushNumber(point[0] - x, out);
            pushNumber(point[1] - y, out);
            [x, y] = point;
        }
        return out.join('');
    }).join(',');
}

export function decodePaths(text: string | undefined): Pt[][] {
    if (!text) {
        return [];
    }
    return text.split(',').map((part) => {
        const values: number[] = [];
        let n = 0;
        let factor = 1;
        for (const char of part) {
            const code = CODE.get(char) ?? 0;
            n += (code % 32) * factor;
            if (code >= 32) {
                factor *= 32;
                continue;
            }
            values.push(n % 2 ? -(n + 1) / 2 : n / 2);
            n = 0;
            factor = 1;
        }
        const path: Pt[] = [];
        let x = 0;
        let y = 0;
        for (let i = 0; i + 1 < values.length; i += 2) {
            x += values[i];
            y += values[i + 1];
            path.push([x, y]);
        }
        return path;
    });
}

/* ---------------------------------------------------------------- geometry */

/** Clip a closed ring to 0…w × 0…h (Sutherland–Hodgman). */
export function clipRing(ring: Pt[], w: number, h: number): Pt[] {
    const edges: [axis: 0 | 1, limit: number, keepBelow: boolean][] = [[0, 0, false], [0, w, true], [1, 0, false], [1, h, true]];
    let out = ring;
    for (const [axis, limit, keepBelow] of edges) {
        const inside = (p: Pt) => (keepBelow ? p[axis] <= limit : p[axis] >= limit);
        const next: Pt[] = [];
        for (let i = 0; i < out.length; i++) {
            const a = out[(i + out.length - 1) % out.length];
            const b = out[i];
            if (inside(a) !== inside(b)) {
                const f = (limit - a[axis]) / (b[axis] - a[axis]);
                const cut: Pt = [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
                cut[axis] = limit;
                next.push(cut);
            }
            if (inside(b)) {
                next.push(b);
            }
        }
        out = next;
        if (out.length < 3) {
            return [];
        }
    }
    return out;
}

/** The parts of a line inside 0…w × 0…h (Liang–Barsky per segment). */
export function clipLine(line: Pt[], w: number, h: number): Pt[][] {
    const parts: Pt[][] = [];
    let current: Pt[] = [];
    for (let i = 1; i < line.length; i++) {
        const [ax, ay] = line[i - 1];
        const [bx, by] = line[i];
        let t0 = 0;
        let t1 = 1;
        let visible = true;
        for (const [p, q] of [[ax - bx, ax], [bx - ax, w - ax], [ay - by, ay], [by - ay, h - ay]]) {
            if (p === 0) {
                visible = visible && q >= 0;
            } else if (p < 0) {
                t0 = Math.max(t0, q / p);
            } else {
                t1 = Math.min(t1, q / p);
            }
        }
        if (!visible || t0 > t1) {
            if (current.length > 1) {
                parts.push(current);
            }
            current = [];
            continue;
        }
        if (current.length === 0 || t0 > 0) {
            if (current.length > 1) {
                parts.push(current);
            }
            current = [[ax + (bx - ax) * t0, ay + (by - ay) * t0]];
        }
        current.push([ax + (bx - ax) * t1, ay + (by - ay) * t1]);
        if (t1 < 1) {
            parts.push(current);
            current = [];
        }
    }
    if (current.length > 1) {
        parts.push(current);
    }
    return parts;
}

/** Douglas–Peucker, iterative (area rings can have tens of thousands of points). */
export function simplify(points: Pt[], tolerance: number): Pt[] {
    if (points.length < 3) {
        return points;
    }
    const keep = new Uint8Array(points.length);
    keep[0] = 1;
    keep[points.length - 1] = 1;
    const stack: [number, number][] = [[0, points.length - 1]];
    while (stack.length) {
        const [from, to] = stack.pop()!;
        const [ax, ay] = points[from];
        const dx = points[to][0] - ax;
        const dy = points[to][1] - ay;
        const length = dx * dx + dy * dy;
        let worst = tolerance * tolerance;
        let index = -1;
        for (let i = from + 1; i < to; i++) {
            const px = points[i][0] - ax;
            const py = points[i][1] - ay;
            const f = length > 0 ? Math.max(0, Math.min(1, (px * dx + py * dy) / length)) : 0;
            const distance = (px - f * dx) ** 2 + (py - f * dy) ** 2;
            if (distance > worst) {
                worst = distance;
                index = i;
            }
        }
        if (index > 0) {
            keep[index] = 1;
            stack.push([from, index], [index, to]);
        }
    }
    return points.filter((_, i) => keep[i]);
}

function signedArea(ring: Pt[]): number {
    let sum = 0;
    for (let i = 0; i < ring.length; i++) {
        const [ax, ay] = ring[i];
        const [bx, by] = ring[(i + 1) % ring.length];
        sum += ax * by - bx * ay;
    }
    return sum / 2;
}

function snap(points: Pt[]): Pt[] {
    const out: Pt[] = [];
    for (const [x, y] of points) {
        const p: Pt = [Math.round(x), Math.round(y)];
        const last = out[out.length - 1];
        if (!last || last[0] !== p[0] || last[1] !== p[1]) {
            out.push(p);
        }
    }
    return out;
}

/** Grid of a sketch: long edge = `grid`, square on the ground. */
export function gridSize(bounds: Bounds, grid: number): { w: number; h: number } {
    const width = (bounds[2] - bounds[0]) * Math.cos(((bounds[1] + bounds[3]) / 2) * Math.PI / 180);
    const height = bounds[3] - bounds[1];
    const k = grid / Math.max(width, height);
    return { w: Math.max(1, Math.round(width * k)), h: Math.max(1, Math.round(height * k)) };
}

export function makeSketch(data: GeoJSON.FeatureCollection, bounds: Bounds, sha: string, detail: Detail): Sketch {
    const { grid, tolerance, minArea, minBuilding, paths } = DETAIL[detail];
    const { w, h } = gridSize(bounds, grid);
    const project = (p: GeoJSON.Position): Pt => [((p[0] - bounds[0]) / (bounds[2] - bounds[0])) * w, ((bounds[3] - p[1]) / (bounds[3] - bounds[1])) * h];
    const fills = new Map<FillKind, Pt[][]>();
    const lines = new Map<LineKind, Pt[][]>();
    const power: Pt[] = [];
    const places: Sketch['places'] = [];
    const add = <K>(map: Map<K, Pt[][]>, kind: K, path: Pt[]) => {
        const list = map.get(kind);
        if (list) {
            list.push(path);
        } else {
            map.set(kind, [path]);
        }
    };
    const addPolygon = (kind: FillKind, rings: GeoJSON.Position[][]) => {
        rings.forEach((ring, i) => {
            // The last position repeats the first; the ring is closed again when drawn.
            const clipped = clipRing(ring.slice(0, -1).map(project), w, h);
            const reduced = snap(simplify([...clipped, ...clipped.slice(0, 1)], tolerance)).slice(0, -1);
            const area = signedArea(reduced);
            if (reduced.length < 3 || Math.abs(area) < (kind === 'building' ? minBuilding : minArea)) {
                return;
            }
            // Outer rings one way, holes the other: a non-zero fill then keeps holes open.
            add(fills, kind, (area > 0) === (i === 0) ? reduced : reduced.reverse());
        });
    };
    const addLine = (kind: LineKind, line: GeoJSON.Position[]) => {
        if (kind === 'path' && !paths) {
            return;
        }
        for (const part of clipLine(line.map(project), w, h)) {
            const reduced = snap(simplify(part, tolerance));
            if (reduced.length > 1) {
                add(lines, kind, reduced);
            }
        }
    };
    for (const feature of data.features) {
        const geometry = feature.geometry;
        const tags = (feature.properties ?? {}) as Tags;
        if (geometry?.type === 'Polygon' || geometry?.type === 'MultiPolygon') {
            const kind = fillKind(tags);
            if (kind) {
                (geometry.type === 'Polygon' ? [geometry.coordinates] : geometry.coordinates).forEach((rings) => addPolygon(kind, rings));
            }
        } else if (geometry?.type === 'LineString' || geometry?.type === 'MultiLineString') {
            const kind = lineKind(tags);
            if (kind) {
                (geometry.type === 'LineString' ? [geometry.coordinates] : geometry.coordinates).forEach((line) => addLine(kind, line));
            }
        } else if (geometry?.type === 'Point') {
            const [x, y] = project(geometry.coordinates).map(Math.round);
            if (x < 0 || y < 0 || x > w || y > h) {
                continue;
            }
            if (tags.power === 'generator') {
                power.push([x, y]);
            } else if (typeof tags.name === 'string' && typeof tags.place === 'string' && tags.place in PLACE_RANK) {
                places.push([tags.name.slice(0, 40), x, y, PLACE_RANK[tags.place]]);
            }
        }
    }
    const encode = <K extends string>(map: Map<K, Pt[][]>) => Object.fromEntries([...map].map(([kind, list]) => [kind, encodePaths(list)])) as Partial<Record<K, string>>;
    return {
        v: SKETCH_VERSION, sha, bounds, w, h, fills: encode(fills), lines: encode(lines), power: power.length ? encodePaths([power]) : '',
        places: places.sort((a, b) => a[3] - b[3]).slice(0, detail === 'full' ? 40 : 8),
    };
}
