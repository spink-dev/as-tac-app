import type { LngLat } from '../model/schema';
import { utmZone } from './mgrs';
import { WMM_COEFFICIENTS, WMM_DEGREE, WMM_EPOCH, WMM_VALID_UNTIL } from './wmm2025';

/**
 * The three norths. All angles are degrees, east positive; bearings run clockwise.
 *   true bearing = magnetic bearing + declination
 *   grid bearing = true bearing - convergence
 */
export type NorthRef = 'true' | 'grid' | 'magnetic';

const RAD = Math.PI / 180;
const A_KM = 6378.137;
const F = 1 / 298.257223563;
const E2 = F * (2 - F);
/** Reference radius of the magnetic model. */
const RE_KM = 6371.2;

const index = (n: number, m: number) => (n * (n + 1)) / 2 + m;

/** Schmidt semi-normalisation, by index(n, m). */
const SCHMIDT: number[] = [];
for (let n = 0; n <= WMM_DEGREE; n++) {
    let ratio = 1; // (n - m)! / (n + m)!
    for (let m = 0; m <= n; m++) {
        if (m > 0) {
            ratio /= (n + m) * (n - m + 1);
        }
        SCHMIDT[index(n, m)] = m === 0 ? 1 : Math.sqrt(2 * ratio);
    }
}

function normalize(deg: number): number {
    return ((deg % 360) + 360) % 360;
}

export function decimalYear(date: Date): number {
    const year = date.getUTCFullYear();
    const start = Date.UTC(year, 0, 1);
    return year + (date.getTime() - start) / (Date.UTC(year + 1, 0, 1) - start);
}

/** Whether the magnetic model covers this date (2025.0 to 2030.0). */
export function isMagneticModelValid(date = new Date()): boolean {
    const year = decimalYear(date);
    return year >= WMM_EPOCH && year <= WMM_VALID_UNTIL;
}

export interface MagneticField {
    /** North, east and down components in nT, geodetic. */
    x: number;
    y: number;
    z: number;
    declination: number;
}

/** World Magnetic Model 2025 at a decimal year, without any limit on the year. */
export function magneticField(p: LngLat, year: number, heightKm = 0): MagneticField {
    const t = year - WMM_EPOCH;
    // At the poles east has no direction; staying a hair away keeps the division finite.
    const lat = Math.max(-89.9999, Math.min(89.9999, p[1])) * RAD;
    const lng = p[0] * RAD;
    const n0 = A_KM / Math.sqrt(1 - E2 * Math.sin(lat) ** 2);
    const px = (n0 + heightKm) * Math.cos(lat);
    const pz = (n0 * (1 - E2) + heightKm) * Math.sin(lat);
    const r = Math.hypot(px, pz);
    const s = pz / r;
    const c = px / r;

    // Unnormalised Legendre functions of sin(geocentric latitude), without the Condon-Shortley sign.
    const P: number[] = [1];
    for (let m = 0; m <= WMM_DEGREE; m++) {
        if (m > 0) {
            P[index(m, m)] = P[index(m - 1, m - 1)] * (2 * m - 1) * c;
        }
        for (let n = m + 1; n <= WMM_DEGREE; n++) {
            const older = n - 2 >= m ? P[index(n - 2, m)] : 0;
            P[index(n, m)] = ((2 * n - 1) * s * P[index(n - 1, m)] - (n + m - 1) * older) / (n - m);
        }
    }

    let north = 0;
    let east = 0;
    let down = 0;
    let row = 0;
    for (let n = 1; n <= WMM_DEGREE; n++) {
        const scale = (RE_KM / r) ** (n + 2);
        for (let m = 0; m <= n; m++) {
            const [g0, h0, gDot, hDot] = WMM_COEFFICIENTS[row++];
            const g = g0 + t * gDot;
            const h = h0 + t * hDot;
            const cosM = Math.cos(m * lng);
            const sinM = Math.sin(m * lng);
            const k = SCHMIDT[index(n, m)] * scale;
            const p0 = P[index(n, m)];
            const previous = n - 1 >= m ? P[index(n - 1, m)] : 0;
            const slope = ((n + m) * previous - n * s * p0) / c; // dP / d(geocentric latitude)
            const wave = g * cosM + h * sinM;
            north -= k * wave * slope;
            east += (k * m * (g * sinM - h * cosM) * p0) / c;
            down -= k * (n + 1) * wave * p0;
        }
    }
    const tilt = Math.atan2(s, c) - lat; // geocentric minus geodetic latitude
    const x = north * Math.cos(tilt) - down * Math.sin(tilt);
    const z = north * Math.sin(tilt) + down * Math.cos(tilt);
    return { x, y: east, z, declination: Math.atan2(east, x) / RAD };
}

/**
 * Magnetic declination in degrees, east positive, at the ellipsoid surface. Works offline.
 *
 * The model is valid from 2025.0 to 2030.0. Outside that span the date is held at the nearer end,
 * so a wrong device clock never yields a wild value; the result is then off by the yearly change
 * (about 0.2 degrees per year in Central Europe). `isMagneticModelValid(date)` tells the two apart.
 * Local iron, power lines and the phone itself can deflect a compass by far more than the model error.
 */
export function declinationDeg(p: LngLat, date: Date = new Date()): number {
    const year = decimalYear(date);
    const held = Number.isFinite(year) ? Math.min(WMM_VALID_UNTIL, Math.max(WMM_EPOCH, year)) : WMM_EPOCH;
    return magneticField(p, held).declination;
}

/** Angle from true north to grid north of the point's own UTM zone, east positive. */
export function gridConvergenceDeg(p: LngLat): number {
    const centralMeridian = (utmZone(p) - 1) * 6 - 180 + 3;
    return Math.atan(Math.tan((p[0] - centralMeridian) * RAD) * Math.sin(p[1] * RAD)) / RAD;
}

/** Turns a compass reading into a true bearing in [0, 360). */
export function magneticToTrue(deg: number, p: LngLat, date: Date = new Date()): number {
    return normalize(deg + declinationDeg(p, date));
}

/** Expresses a true bearing against the chosen north, in [0, 360). */
export function bearingIn(trueDeg: number, ref: NorthRef, p: LngLat, date: Date = new Date()): number {
    if (ref === 'grid') {
        return normalize(trueDeg - gridConvergenceDeg(p));
    }
    if (ref === 'magnetic') {
        return normalize(trueDeg - declinationDeg(p, date));
    }
    return normalize(trueDeg);
}
