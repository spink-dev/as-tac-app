import type { SnapCue } from '../core/store/ui';
import type { Element, LngLat } from '../core/model/schema';
import { vertices } from '../core/model/geometry';

/**
 * Snapping works on the original geometry (plan and basemap file), never on rendered tiles: those are
 * simplified and cut at tile edges, which would offer corners that do not exist.
 */

const M_PER_DEG = 111_195;
/** Grid cell of the basemap index in degrees (about 220 m north to south). */
const CELL = 0.002;

interface Segment {
    a: LngLat;
    b: LngLat;
}

export interface SnapIndex {
    corners: Map<string, LngLat[]>;
    segments: Map<string, Segment[]>;
}

const cellOf = (value: number) => Math.floor(value / CELL);
const key = (x: number, y: number) => `${x}:${y}`;

function push<T>(map: Map<string, T[]>, id: string, value: T) {
    const list = map.get(id);
    if (list) {
        list.push(value);
    } else {
        map.set(id, [value]);
    }
}

export function buildSnapIndex(data: GeoJSON.FeatureCollection): SnapIndex {
    const index: SnapIndex = { corners: new Map(), segments: new Map() };
    const addLine = (line: LngLat[]) => {
        for (let i = 1; i < line.length; i++) {
            const segment = { a: line[i - 1], b: line[i] };
            for (let x = cellOf(Math.min(segment.a[0], segment.b[0])); x <= cellOf(Math.max(segment.a[0], segment.b[0])); x++) {
                for (let y = cellOf(Math.min(segment.a[1], segment.b[1])); y <= cellOf(Math.max(segment.a[1], segment.b[1])); y++) {
                    push(index.segments, key(x, y), segment);
                }
            }
        }
    };
    const addRing = (ring: LngLat[]) => {
        // The last point of a ring repeats the first.
        for (const p of ring.slice(0, -1)) {
            push(index.corners, key(cellOf(p[0]), cellOf(p[1])), p);
        }
    };
    for (const feature of data.features) {
        const geometry = feature.geometry;
        if (!geometry) {
            continue;
        }
        if (feature.properties?.building) {
            if (geometry.type === 'Polygon') {
                (geometry.coordinates as LngLat[][]).forEach(addRing);
            } else if (geometry.type === 'MultiPolygon') {
                (geometry.coordinates as LngLat[][][]).forEach((polygon) => polygon.forEach(addRing));
            }
        } else if (feature.properties?.highway) {
            if (geometry.type === 'LineString') {
                addLine(geometry.coordinates as LngLat[]);
            } else if (geometry.type === 'MultiLineString') {
                (geometry.coordinates as LngLat[][]).forEach(addLine);
            }
        }
    }
    return index;
}

/** Metres from `p` on a plane that is flat around it; exact enough for a few dozen metres. */
function plane(p: LngLat) {
    const kx = M_PER_DEG * Math.cos((p[1] * Math.PI) / 180);
    return (q: LngLat): [number, number] => [(q[0] - p[0]) * kx, (q[1] - p[1]) * M_PER_DEG];
}

function nearestPoint<T>(p: LngLat, items: Iterable<T>, at: (item: T) => LngLat, radiusM: number): { item: T; d: number } | null {
    const local = plane(p);
    let best: { item: T; d: number } | null = null;
    for (const item of items) {
        const d = Math.hypot(...local(at(item)));
        if (d <= radiusM && (!best || d < best.d)) {
            best = { item, d };
        }
    }
    return best;
}

export interface PlanTargets {
    elements: Element[];
    /** Points of the unfinished draft that may be snapped to (never the last one). */
    draft?: LngLat[];
    /** Objects that must not attract: the one being dragged. */
    exclude?: ReadonlySet<string>;
    /** A marker never lands exactly on another marker: it would hide it. */
    markers?: boolean;
}

export function snapToPlan(p: LngLat, targets: PlanTargets, radiusM: number): SnapCue | null {
    const points: SnapCue[] = (targets.draft ?? []).map((q) => ({ p: q, kind: 'vertex' }));
    for (const element of targets.elements) {
        if (targets.exclude?.has(element.id)) {
            continue;
        }
        if (element.kind === 'marker') {
            if (targets.markers !== false) {
                points.push({ p: element.pos, kind: 'marker' });
            }
        } else if (element.kind === 'zone' && element.shape.type === 'circle') {
            points.push({ p: element.shape.center, kind: 'vertex' });
        } else {
            points.push(...vertices(element).map((q): SnapCue => ({ p: q, kind: 'vertex' })));
        }
    }
    return nearestPoint(p, points, (cue) => cue.p, radiusM)?.item ?? null;
}

/** Building corners win over paths: a corner is a place, a path is only a line. */
export function snapToBase(p: LngLat, index: SnapIndex, radiusM: number): SnapCue | null {
    const dLat = radiusM / M_PER_DEG;
    const dLng = dLat / Math.cos((p[1] * Math.PI) / 180);
    const corners: LngLat[] = [];
    const segments = new Set<Segment>();
    for (let x = cellOf(p[0] - dLng); x <= cellOf(p[0] + dLng); x++) {
        for (let y = cellOf(p[1] - dLat); y <= cellOf(p[1] + dLat); y++) {
            corners.push(...(index.corners.get(key(x, y)) ?? []));
            index.segments.get(key(x, y))?.forEach((segment) => segments.add(segment));
        }
    }
    const corner = nearestPoint(p, corners, (q) => q, radiusM);
    if (corner) {
        return { p: corner.item, kind: 'corner' };
    }
    const local = plane(p);
    let best: { p: LngLat; d: number } | null = null;
    for (const { a, b } of segments) {
        const [ax, ay] = local(a);
        const [bx, by] = local(b);
        const dx = bx - ax;
        const dy = by - ay;
        const f = Math.max(0, Math.min(1, -(ax * dx + ay * dy) / (dx * dx + dy * dy || 1)));
        const d = Math.hypot(ax + f * dx, ay + f * dy);
        if (d <= radiusM && (!best || d < best.d)) {
            best = { p: [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f], d };
        }
    }
    return best ? { p: best.p, kind: 'path' } : null;
}

let baseData: GeoJSON.FeatureCollection | null = null;
let baseIndex: SnapIndex | null = null;

/** The basemap now shown. Indexed on first use, so opening a plan costs nothing. */
export function setSnapBase(data: GeoJSON.FeatureCollection | null) {
    baseData = data;
    baseIndex = null;
}

export function snapBase(): SnapIndex | null {
    if (!baseIndex && baseData) {
        baseIndex = buildSnapIndex(baseData);
    }
    return baseIndex;
}
