import type { LngLat } from '../model/schema';

const RAD = Math.PI / 180;
/** WGS84 ellipsoid. */
const A = 6378137;
const F = 1 / 298.257223563;
const E2 = F * (2 - F);
const B = A * (1 - F);
/** Mean sphere, here only for distances beyond `FAR_M` or next to a pole. */
export const EARTH_RADIUS_M = 6371008.8;
const FAR_M = 500000;
const POLAR_LAT = 89;

/*
 * Distance, bearing and destination share one method: the Gauss mid-latitude formulas on the WGS84
 * ellipsoid. A line is measured with the curvature radii M (north) and N (east) at its middle
 * latitude, and its start bearing differs from the middle one by half the meridian convergence.
 * Against Vincenty that is below 1 mm at 1 km, 4 mm at 10 km and about 0.5 m at 50 km (mid latitudes).
 * `destination` solves the same equations backwards, so a circle's edge measures exactly its radius.
 */

/** Curvature radii in metres at a latitude: along the meridian and across it. */
function curvature(lat: number): { M: number; N: number } {
    const w = 1 - E2 * Math.sin(lat) ** 2;
    const N = A / Math.sqrt(w);
    return { M: (N * (1 - E2)) / w, N };
}

/** Longitude difference taken the short way round, in [-180, 180). */
function wrapDeg(deg: number): number {
    return deg >= -180 && deg < 180 ? deg : ((((deg + 180) % 360) + 360) % 360) - 180;
}

function inverse(a: LngLat, b: LngLat): { distance: number; bearing: number } {
    const dLng = wrapDeg(b[0] - a[0]) * RAD;
    const mid = ((a[1] + b[1]) / 2) * RAD;
    if (Math.max(Math.abs(a[1]), Math.abs(b[1])) < POLAR_LAT) {
        const { M, N } = curvature(mid);
        const north = M * (b[1] - a[1]) * RAD;
        const east = N * Math.cos(mid) * dLng;
        const distance = Math.hypot(north, east);
        if (distance <= FAR_M) {
            return { distance, bearing: (Math.atan2(east, north) - (dLng * Math.sin(mid)) / 2) / RAD };
        }
    }
    const φ1 = a[1] * RAD;
    const φ2 = b[1] * RAD;
    const h = Math.sin((φ2 - φ1) / 2) ** 2 + Math.cos(φ1) * Math.cos(φ2) * Math.sin(dLng / 2) ** 2;
    const y = Math.sin(dLng) * Math.cos(φ2);
    const x = Math.cos(φ1) * Math.sin(φ2) - Math.sin(φ1) * Math.cos(φ2) * Math.cos(dLng);
    return { distance: 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h))), bearing: Math.atan2(y, x) / RAD };
}

export function distanceM(a: LngLat, b: LngLat): number {
    return inverse(a, b).distance;
}

/** Initial true bearing from a to b in degrees [0, 360). */
export function bearingDeg(a: LngLat, b: LngLat): number {
    return (inverse(a, b).bearing + 360) % 360;
}

export function destination(origin: LngLat, bearing: number, distance: number): LngLat {
    const θ = bearing * RAD;
    const φ1 = origin[1] * RAD;
    let φ2: number;
    let dLng: number;
    if (distance <= FAR_M && Math.abs(origin[1]) + distance / 110000 < POLAR_LAT) {
        φ2 = φ1;
        dLng = 0;
        for (let i = 0; i < 12; i++) {
            const mid = (φ1 + φ2) / 2;
            const { M, N } = curvature(mid);
            const α = θ + (dLng * Math.sin(mid)) / 2;
            const nextLat = φ1 + (distance * Math.cos(α)) / M;
            const nextLng = (distance * Math.sin(α)) / (N * Math.cos(mid));
            const change = Math.abs(nextLat - φ2) + Math.abs(nextLng - dLng);
            φ2 = nextLat;
            dLng = nextLng;
            if (change < 1e-14) {
                break;
            }
        }
    } else {
        const δ = distance / EARTH_RADIUS_M;
        φ2 = Math.asin(Math.sin(φ1) * Math.cos(δ) + Math.cos(φ1) * Math.sin(δ) * Math.cos(θ));
        dLng = Math.atan2(Math.sin(θ) * Math.sin(δ) * Math.cos(φ1), Math.cos(δ) - Math.sin(φ1) * Math.sin(φ2));
    }
    return [((origin[0] + dLng / RAD + 540) % 360) - 180, φ2 / RAD];
}

export function pathLengthM(points: LngLat[]): number {
    let total = 0;
    for (let i = 1; i < points.length; i++) {
        total += distanceM(points[i - 1], points[i]);
    }
    return total;
}

/**
 * Local metres around an origin, with the ellipsoid's radii at that latitude. Deliberately linear in
 * longitude and latitude (image maps rely on exact round trips) and without wrapping at 180 degrees.
 * Exact at the origin; at 52 degrees the east scale drifts by about 0.02 % per kilometre north or south.
 */
export function localProjector(origin: LngLat) {
    const { M, N } = curvature(origin[1] * RAD);
    const kx = Math.cos(origin[1] * RAD) * N * RAD;
    const ky = M * RAD;
    return {
        toXY(p: LngLat): [number, number] {
            return [(p[0] - origin[0]) * kx, (p[1] - origin[1]) * ky];
        },
        toLngLat(xy: [number, number]): LngLat {
            return [origin[0] + xy[0] / kx, origin[1] + xy[1] / ky];
        },
    };
}

/** Ellipsoid area between the equator and a latitude, per radian of longitude. */
function areaToLat(lat: number): number {
    const e = Math.sqrt(E2);
    const s = Math.sin(lat * RAD);
    return ((B * B) / 2) * (s / (1 - E2 * s * s) + Math.atanh(e * s) / e);
}

/**
 * Area on the ellipsoid, open or closed ring, also across 180 degrees. Only meaningful for an outline that
 * does not cross itself: check `selfIntersects` first. For circles use `circleAreaM2`.
 */
export function polygonAreaM2(points: LngLat[]): number {
    if (points.length < 3) {
        return 0;
    }
    const base = areaToLat(points[0][1]);
    // Longitude against the equal-area latitude: the plain shoelace sum is then the true area.
    const xy = points.map((p) => [wrapDeg(p[0] - points[0][0]) * RAD, areaToLat(p[1]) - base]);
    let sum = 0;
    for (let i = 0; i < xy.length; i++) {
        const [x1, y1] = xy[i];
        const [x2, y2] = xy[(i + 1) % xy.length];
        sum += x1 * y2 - x2 * y1;
    }
    return Math.abs(sum) / 2;
}

/** Area of a circle. The drawn outline is a polygon and slightly smaller. */
export function circleAreaM2(radiusM: number): number {
    return Math.PI * radiusM * radiusM;
}

/**
 * Whether an outline (open or closed ring) crosses itself, so that it has no single area.
 * Repeated points are ignored, and edges that merely touch or run along each other do not count.
 */
export function selfIntersects(points: LngLat[]): boolean {
    const ring: [number, number][] = [];
    for (const p of points) {
        const q: [number, number] = [wrapDeg(p[0] - points[0][0]), p[1]];
        const last = ring[ring.length - 1];
        if (!last || last[0] !== q[0] || last[1] !== q[1]) {
            ring.push(q);
        }
    }
    while (ring.length > 1 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]) {
        ring.pop();
    }
    const n = ring.length;
    const side = (a: [number, number], b: [number, number], c: [number, number]) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    for (let i = 0; i < n - 2; i++) {
        const a = ring[i];
        const b = ring[i + 1];
        const west = Math.min(a[0], b[0]);
        const east = Math.max(a[0], b[0]);
        const south = Math.min(a[1], b[1]);
        const north = Math.max(a[1], b[1]);
        // Neighbouring edges share a corner and cannot cross.
        for (let j = i + 2; j < (i === 0 ? n - 1 : n); j++) {
            const c = ring[j];
            const d = ring[(j + 1) % n];
            if ((c[0] < west && d[0] < west) || (c[0] > east && d[0] > east) || (c[1] < south && d[1] < south) || (c[1] > north && d[1] > north)) {
                continue;
            }
            if (side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0) {
                return true;
            }
        }
    }
    return false;
}

export function centroid(points: LngLat[]): LngLat {
    let x = 0;
    let y = 0;
    for (const p of points) {
        x += p[0];
        y += p[1];
    }
    return [x / points.length, y / points.length];
}

export function circlePolygon(center: LngLat, radiusM: number, steps = 72): LngLat[] {
    const ring: LngLat[] = [];
    for (let i = 0; i <= steps; i++) {
        ring.push(destination(center, (i / steps) * 360, radiusM));
    }
    return ring;
}

export type Bounds = [number, number, number, number];

export function boundsOf(points: LngLat[]): Bounds {
    let w = Infinity;
    let s = Infinity;
    let e = -Infinity;
    let n = -Infinity;
    for (const p of points) {
        w = Math.min(w, p[0]);
        s = Math.min(s, p[1]);
        e = Math.max(e, p[0]);
        n = Math.max(n, p[1]);
    }
    return [w, s, e, n];
}

export function boundsSizeM(bounds: Bounds): { width: number; height: number } {
    const midLat = (bounds[1] + bounds[3]) / 2;
    return {
        width: distanceM([bounds[0], midLat], [bounds[2], midLat]),
        height: distanceM([bounds[0], bounds[1]], [bounds[0], bounds[3]]),
    };
}

export function pointInPolygon(point: LngLat, ring: LngLat[]): boolean {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i];
        const [xj, yj] = ring[j];
        if ((yi > point[1]) !== (yj > point[1]) && point[0] < ((xj - xi) * (point[1] - yi)) / (yj - yi) + xi) {
            inside = !inside;
        }
    }
    return inside;
}

/** Shortest distance from p to segment ab in metres (local projection). */
export function distanceToSegmentM(p: LngLat, a: LngLat, b: LngLat): number {
    const projector = localProjector(p);
    const [ax, ay] = projector.toXY(a);
    const [bx, by] = projector.toXY(b);
    const dx = bx - ax;
    const dy = by - ay;
    const lengthSq = dx * dx + dy * dy;
    const t = lengthSq === 0 ? 0 : Math.max(0, Math.min(1, (-ax * dx - ay * dy) / lengthSq));
    return Math.hypot(ax + t * dx, ay + t * dy);
}

export function distanceToPathM(p: LngLat, points: LngLat[]): number {
    let best = Infinity;
    for (let i = 1; i < points.length; i++) {
        best = Math.min(best, distanceToSegmentM(p, points[i - 1], points[i]));
    }
    return best;
}

export function midpoint(a: LngLat, b: LngLat): LngLat {
    return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
}

export function translate(points: LngLat[], dLng: number, dLat: number): LngLat[] {
    return points.map((p) => [p[0] + dLng, p[1] + dLat] as LngLat);
}

export function formatDistance(meters: number): string {
    if (!Number.isFinite(meters)) {
        return '–';
    }
    if (meters < 1000) {
        return `${Math.round(meters)} m`;
    }
    return `${(meters / 1000).toFixed(meters < 10000 ? 2 : 1)} km`;
}

export function formatArea(m2: number): string {
    if (m2 < 10000) {
        return `${Math.round(m2)} m²`;
    }
    return `${(m2 / 10000).toFixed(m2 < 1000000 ? 2 : 0)} ha`;
}

export function formatBearing(deg: number): string {
    const normalized = ((Math.round(deg) % 360) + 360) % 360;
    return `${String(normalized).padStart(3, '0')}°`;
}

/** NATO mils (6400 per circle). */
export function formatMils(deg: number): string {
    return `${String(Math.round((((deg % 360) + 360) % 360) * (6400 / 360)) % 6400).padStart(4, '0')} mil`;
}

export function formatLngLat(p: LngLat): string {
    const latH = p[1] >= 0 ? 'N' : 'S';
    const lngH = p[0] >= 0 ? 'E' : 'W';
    return `${Math.abs(p[1]).toFixed(5)}° ${latH}  ${Math.abs(p[0]).toFixed(5)}° ${lngH}`;
}

export function compassPoint(deg: number): string {
    const points = ['N', 'NO', 'O', 'SO', 'S', 'SW', 'W', 'NW'];
    return points[Math.round((((deg % 360) + 360) % 360) / 45) % 8];
}
