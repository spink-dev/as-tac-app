import type { LngLat } from '../model/schema';

/** WGS84 UTM/MGRS conversion (Krüger series, sub-millimetre within a zone). */
const a = 6378137;
const f = 1 / 298.257223563;
const k0 = 0.9996;
const e2 = f * (2 - f);
const ep2 = e2 / (1 - e2);
const RAD = Math.PI / 180;

export interface Utm {
    zone: number;
    hemisphere: 'N' | 'S';
    easting: number;
    northing: number;
    band: string;
}

const BANDS = 'CDEFGHJKLMNPQRSTUVWX';

export function utmZone(p: LngLat): number {
    const [lng, lat] = p;
    let zone = Math.floor((lng + 180) / 6) + 1;
    if (lat >= 56 && lat < 64 && lng >= 3 && lng < 12) {
        zone = 32;
    }
    if (lat >= 72 && lat < 84) {
        if (lng >= 0 && lng < 9) {
            zone = 31;
        } else if (lng >= 9 && lng < 21) {
            zone = 33;
        } else if (lng >= 21 && lng < 33) {
            zone = 35;
        } else if (lng >= 33 && lng < 42) {
            zone = 37;
        }
    }
    return Math.min(60, Math.max(1, zone));
}

function meridionalArc(phi: number): number {
    const e4 = e2 * e2;
    const e6 = e4 * e2;
    return a * ((1 - e2 / 4 - (3 * e4) / 64 - (5 * e6) / 256) * phi
        - ((3 * e2) / 8 + (3 * e4) / 32 + (45 * e6) / 1024) * Math.sin(2 * phi)
        + ((15 * e4) / 256 + (45 * e6) / 1024) * Math.sin(4 * phi)
        - ((35 * e6) / 3072) * Math.sin(6 * phi));
}

export function toUtm(p: LngLat, forceZone?: number): Utm {
    const [lng, lat] = p;
    const zone = forceZone ?? utmZone(p);
    const lng0 = (zone - 1) * 6 - 180 + 3;
    const phi = lat * RAD;
    const lam = (lng - lng0) * RAD;
    const sin = Math.sin(phi);
    const cos = Math.cos(phi);
    const tan = Math.tan(phi);
    const N = a / Math.sqrt(1 - e2 * sin * sin);
    const T = tan * tan;
    const C = ep2 * cos * cos;
    const A = cos * lam;
    const M = meridionalArc(phi);
    const easting = k0 * N * (A + ((1 - T + C) * A ** 3) / 6 + ((5 - 18 * T + T * T + 72 * C - 58 * ep2) * A ** 5) / 120) + 500000;
    let northing = k0 * (M + N * tan * ((A * A) / 2 + ((5 - T + 9 * C + 4 * C * C) * A ** 4) / 24
        + ((61 - 58 * T + T * T + 600 * C - 330 * ep2) * A ** 6) / 720));
    if (lat < 0) {
        northing += 10000000;
    }
    const bandIndex = Math.min(BANDS.length - 1, Math.max(0, Math.floor((lat + 80) / 8)));
    return { zone, hemisphere: lat < 0 ? 'S' : 'N', easting, northing, band: BANDS[bandIndex] };
}

export function fromUtm(zone: number, hemisphere: 'N' | 'S', easting: number, northing: number): LngLat {
    const lng0 = (zone - 1) * 6 - 180 + 3;
    const x = easting - 500000;
    const y = hemisphere === 'S' ? northing - 10000000 : northing;
    const M = y / k0;
    const mu = M / (a * (1 - e2 / 4 - (3 * e2 * e2) / 64 - (5 * e2 ** 3) / 256));
    const e1 = (1 - Math.sqrt(1 - e2)) / (1 + Math.sqrt(1 - e2));
    const phi1 = mu + ((3 * e1) / 2 - (27 * e1 ** 3) / 32) * Math.sin(2 * mu)
        + ((21 * e1 * e1) / 16 - (55 * e1 ** 4) / 32) * Math.sin(4 * mu)
        + ((151 * e1 ** 3) / 96) * Math.sin(6 * mu)
        + ((1097 * e1 ** 4) / 512) * Math.sin(8 * mu);
    const sin = Math.sin(phi1);
    const cos = Math.cos(phi1);
    const tan = Math.tan(phi1);
    const N1 = a / Math.sqrt(1 - e2 * sin * sin);
    const T1 = tan * tan;
    const C1 = ep2 * cos * cos;
    const R1 = (a * (1 - e2)) / (1 - e2 * sin * sin) ** 1.5;
    const D = x / (N1 * k0);
    const lat = phi1 - ((N1 * tan) / R1) * ((D * D) / 2 - ((5 + 3 * T1 + 10 * C1 - 4 * C1 * C1 - 9 * ep2) * D ** 4) / 24
        + ((61 + 90 * T1 + 298 * C1 + 45 * T1 * T1 - 252 * ep2 - 3 * C1 * C1) * D ** 6) / 720);
    const lng = (D - ((1 + 2 * T1 + C1) * D ** 3) / 6 + ((5 - 2 * C1 + 28 * T1 - 3 * C1 * C1 + 8 * ep2 + 24 * T1 * T1) * D ** 5) / 120) / cos;
    return [lng0 + lng / RAD, lat / RAD];
}

const COLUMN_SETS = ['ABCDEFGH', 'JKLMNPQR', 'STUVWXYZ'];
const ROWS = 'ABCDEFGHJKLMNPQRSTUV';

export function squareId(utm: Utm): string {
    const set = (utm.zone - 1) % 3;
    const column = COLUMN_SETS[set][Math.floor(utm.easting / 100000) - 1] ?? '?';
    const rowOffset = utm.zone % 2 === 0 ? 5 : 0;
    const row = ROWS[(Math.floor(utm.northing / 100000) + rowOffset) % 20];
    return `${column}${row}`;
}

/** MGRS string, e.g. "32T MN 12345 67890". Precision in digits per axis (1–5). */
export function toMgrs(p: LngLat, digits = 5): string {
    if (p[1] < -80 || p[1] > 84) {
        return '–';
    }
    const utm = toUtm(p);
    const divisor = 10 ** (5 - digits);
    const e = String(Math.floor((utm.easting % 100000) / divisor)).padStart(digits, '0');
    const n = String(Math.floor((utm.northing % 100000) / divisor)).padStart(digits, '0');
    return `${utm.zone}${utm.band} ${squareId(utm)} ${e} ${n}`;
}

export interface GridLine {
    coordinates: LngLat[];
    label: string;
    major: boolean;
}

/** Part of the view that belongs to one UTM zone. `turn` is 360 on the next copy of the world. */
interface GridCell {
    zone: number;
    turn: number;
    west: number;
    south: number;
    east: number;
    north: number;
}

/** Latitudes where zones change their width (Norway and Svalbard). */
const ZONE_BREAKS = [56, 64, 72];

function gridCells(west: number, south: number, east: number, north: number): GridCell[] {
    const cells: GridCell[] = [];
    const lats = [south, ...ZONE_BREAKS.filter((lat) => lat > south && lat < north), north];
    for (let i = 0; i + 1 < lats.length; i++) {
        let last: GridCell | null = null;
        // Every zone limit, exceptions included, is a multiple of three degrees.
        for (let from = west; from < east;) {
            const to = Math.min(east, (Math.floor(from / 3 + 1e-9) + 1) * 3);
            const middle = (from + to) / 2;
            const turn = Math.floor((middle + 180) / 360) * 360;
            const zone = utmZone([middle - turn, (lats[i] + lats[i + 1]) / 2]);
            if (last && last.zone === zone && last.turn === turn) {
                last.east = to;
            } else {
                last = { zone, turn, west: from, south: lats[i], east: to, north: lats[i + 1] };
                cells.push(last);
            }
            from = to;
        }
    }
    return cells;
}

/** The pieces of a polyline inside a cell, cut exactly at its edges. */
function clipToCell(points: LngLat[], cell: GridCell): LngLat[][] {
    const pieces: LngLat[][] = [];
    let open = false;
    for (let i = 1; i < points.length; i++) {
        const [x, y] = points[i - 1];
        const dx = points[i][0] - x;
        const dy = points[i][1] - y;
        let t0 = 0;
        let t1 = 1;
        for (const [step, room] of [[-dx, x - cell.west], [dx, cell.east - x], [-dy, y - cell.south], [dy, cell.north - y]]) {
            if (step === 0) {
                if (room < 0) {
                    t1 = -1;
                }
            } else if (step < 0) {
                t0 = Math.max(t0, room / step);
            } else {
                t1 = Math.min(t1, room / step);
            }
        }
        if (t0 >= t1) {
            open = false;
            continue;
        }
        if (!open || t0 > 0) {
            pieces.push([[x + t0 * dx, y + t0 * dy]]);
        }
        pieces[pieces.length - 1].push([x + t1 * dx, y + t1 * dy]);
        open = t1 === 1;
    }
    return pieces;
}

/** West, south, east, north of a cell in its own zone, in metres; northing is negative south of the equator. */
function cellRange(cell: GridCell): [number, number, number, number] {
    const range: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity];
    const steps = 8;
    for (let i = 0; i <= steps; i++) {
        const lng = cell.west + ((cell.east - cell.west) * i) / steps - cell.turn;
        const lat = cell.south + ((cell.north - cell.south) * i) / steps;
        for (const p of [[lng, cell.south], [lng, cell.north], [cell.west - cell.turn, lat], [cell.east - cell.turn, lat]] as LngLat[]) {
            const utm = toUtm(p, cell.zone);
            const northing = utm.hemisphere === 'S' ? utm.northing - 10000000 : utm.northing;
            range[0] = Math.min(range[0], utm.easting);
            range[1] = Math.min(range[1], northing);
            range[2] = Math.max(range[2], utm.easting);
            range[3] = Math.max(range[3], northing);
        }
    }
    return range;
}

/**
 * UTM grid lines covering the given bounds (west, south, east, north). Each UTM zone in view gets its
 * own lines, cut at the zone limit, and the limit itself is drawn with both zone numbers. When the view
 * would need more than `maxLines`, the next coarser grid is drawn instead (100 m, 1 km, 10 km, 100 km).
 * Lines have intermediate points so they curve correctly in Web Mercator.
 */
export function utmGrid(bounds: [number, number, number, number], spacing: number, maxLines = 160): GridLine[] {
    // A margin of one square, so that lines reach past the edge of the view.
    const padLat = spacing / 110000;
    const padLng = padLat / Math.max(0.1, Math.cos(Math.max(Math.abs(bounds[1]), Math.abs(bounds[3])) * RAD));
    const south = Math.max(-80, bounds[1] - padLat);
    const north = Math.min(84, bounds[3] + padLat);
    const west = bounds[0] - padLng;
    const east = Math.min(bounds[2] + padLng, west + 360);
    if (!(south < north) || !(west < east)) {
        return [];
    }
    const cells = gridCells(west, south, east, north);
    const ranges = cells.map(cellRange);
    let step = spacing;
    const count = () => ranges.reduce((sum, r) => sum + (r[2] - r[0]) / step + (r[3] - r[1]) / step, 0);
    while (count() > maxLines) {
        if (step >= 100000) {
            return [];
        }
        step *= 10;
    }
    const label = (value: number) => {
        const within = Math.round(((value % 100000) + 100000) % 100000);
        return step >= 1000 ? String(Math.floor(within / 1000)).padStart(2, '0') : String(Math.floor(within / 100)).padStart(3, '0');
    };
    const lines: GridLine[] = [];
    cells.forEach((cell, index) => {
        const [minE, minN, maxE, maxN] = ranges[index];
        const steps = 12;
        const add = (value: number, at: (part: number) => [number, number]) => {
            const points: LngLat[] = [];
            for (let i = 0; i <= steps; i++) {
                const [easting, northing] = at(i / steps);
                // 'N' for both hemispheres: the northing is signed here.
                const p = fromUtm(cell.zone, 'N', easting, northing);
                points.push([p[0] + cell.turn, p[1]]);
            }
            for (const coordinates of clipToCell(points, cell)) {
                lines.push({ coordinates, label: label(value), major: value % (step * 10) === 0 });
            }
        };
        for (let e = Math.ceil(minE / step) * step; e <= maxE; e += step) {
            add(e, (part) => [e, minN + (maxN - minN) * part]);
        }
        for (let n = Math.ceil(minN / step) * step; n <= maxN; n += step) {
            add(n, (part) => [minE + (maxE - minE) * part, n]);
        }
        const next = cells[index + 1];
        if (next && next.west === cell.east && next.south === cell.south) {
            lines.push({ coordinates: [[cell.east, cell.south], [cell.east, cell.north]], label: `${cell.zone} | ${next.zone}`, major: true });
        }
    });
    return lines;
}
