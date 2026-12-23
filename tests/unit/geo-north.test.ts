import { describe, expect, it } from 'vitest';
import { bearingIn, declinationDeg, gridConvergenceDeg, isMagneticModelValid, magneticField, magneticToTrue } from '../../src/core/geo/north';
import { bearingLabel } from '../../src/core/geo/bearingLabel';
import { normalizePrefs } from '../../src/core/store/prefs';
import type { LngLat } from '../../src/core/model/schema';

const MAHLWINKEL: LngLat = [11.82, 52.38];
const DECEMBER = new Date('2026-12-23T12:00:00Z');

/**
 * NOAA/NCEI, https://www.ncei.noaa.gov/sites/default/files/2025-02/WMM2025_TEST_VALUES.txt
 * year, height km, latitude, longitude, X, Y, Z in nT, declination in degrees.
 */
const NOAA = [
    [2025.0, 0, 80, 0, 6521.6, 145.9, 54791.5, 1.28],
    [2025.0, 0, 0, 120, 39677.8, -109.6, -10580.2, -0.16],
    [2025.0, 0, -80, 240, 6117.5, 15751.9, -52022.5, 68.78],
    [2025.0, 100, 80, 0, 6216.0, 92.4, 52598.8, 0.85],
    [2025.0, 100, 0, 120, 37688.6, -96.2, -10152.1, -0.15],
    [2025.0, 100, -80, 240, 5907.6, 14780.3, -49540.7, 68.21],
    [2027.5, 0, 80, 0, 6500.8, 294.5, 54869.4, 2.59],
    [2027.5, 0, 0, 120, 39701.6, -167.4, -10381.8, -0.24],
    [2027.5, 0, -80, 240, 6200.7, 15730.3, -51783.7, 68.49],
    [2027.5, 100, 80, 0, 6196.7, 233.8, 52670.5, 2.16],
    [2027.5, 100, 0, 120, 37711.5, -148.7, -9969.8, -0.23],
    [2027.5, 100, -80, 240, 5984.0, 14760.1, -49317.7, 67.93],
] as const;

describe('World Magnetic Model 2025', () => {
    // Tolerance: the published rounding, 0.05 nT per component and 0.005 degrees, plus a hair for ties.
    it.each(NOAA)('matches NOAA at year %d, %d km, %d N, %d E', (year, height, lat, lng, x, y, z, declination) => {
        const field = magneticField([lng, lat], year, height);
        expect(Math.abs(field.x - x)).toBeLessThan(0.051);
        expect(Math.abs(field.y - y)).toBeLessThan(0.051);
        expect(Math.abs(field.z - z)).toBeLessThan(0.051);
        expect(Math.abs(field.declination - declination)).toBeLessThan(0.0051);
    });

    it('gives about 4.8 degrees east at Mahlwinkel in December 2026', () => {
        expect(Math.abs(declinationDeg(MAHLWINKEL, DECEMBER) - 4.8)).toBeLessThan(0.1);
    });

    it('holds the date at the ends of its validity', () => {
        const start = declinationDeg(MAHLWINKEL, new Date('2025-01-01T00:00:00Z'));
        const end = declinationDeg(MAHLWINKEL, new Date('2030-01-01T00:00:00Z'));
        expect(declinationDeg(MAHLWINKEL, new Date(0))).toBe(start);
        expect(declinationDeg(MAHLWINKEL, new Date('2041-06-01T00:00:00Z'))).toBe(end);
        expect(declinationDeg(MAHLWINKEL, new Date(Number.NaN))).toBe(start);
        expect(isMagneticModelValid(DECEMBER)).toBe(true);
        expect(isMagneticModelValid(new Date('2024-12-31T00:00:00Z'))).toBe(false);
        expect(isMagneticModelValid(new Date('2030-02-01T00:00:00Z'))).toBe(false);
    });

    it('stays finite at the poles', () => {
        expect(Number.isFinite(declinationDeg([0, 90], DECEMBER))).toBe(true);
        expect(Number.isFinite(declinationDeg([0, -90], DECEMBER))).toBe(true);
    });
});

describe('grid convergence and references', () => {
    it('is zero on the central meridian and points east of it in the north', () => {
        expect(gridConvergenceDeg([9, 52])).toBeCloseTo(0, 9);
        // 2.82 degrees east of 9 E: 2.82 * sin(52.38) = 2.23
        expect(gridConvergenceDeg(MAHLWINKEL)).toBeCloseTo(2.23, 2);
        expect(gridConvergenceDeg([MAHLWINKEL[0], -MAHLWINKEL[1]])).toBeCloseTo(-2.23, 2);
    });

    it('converts with the documented signs', () => {
        const declination = declinationDeg(MAHLWINKEL, DECEMBER);
        expect(magneticToTrue(358, MAHLWINKEL, DECEMBER)).toBeCloseTo(358 + declination - 360, 9);
        expect(bearingIn(2, 'magnetic', MAHLWINKEL, DECEMBER)).toBeCloseTo(362 - declination, 9);
        expect(bearingIn(90, 'grid', MAHLWINKEL)).toBeCloseTo(90 - gridConvergenceDeg(MAHLWINKEL), 9);
        expect(bearingIn(-10, 'true', MAHLWINKEL)).toBe(350);
    });

    it('names the reference in labels', () => {
        // True 90 degrees is 88 against the grid (convergence 2.23) and 85 on a compass (declination 4.8).
        expect(bearingLabel(90, MAHLWINKEL, 'deg', 'true', DECEMBER)).toBe('090° GeN');
        expect(bearingLabel(90, MAHLWINKEL, 'deg', 'grid', DECEMBER)).toBe('088° GiN');
        expect(bearingLabel(90, MAHLWINKEL, 'deg', 'magnetic', DECEMBER)).toBe('085° MaN');
        expect(bearingLabel(90, MAHLWINKEL, 'mil', 'true', DECEMBER)).toBe('1600 mil GeN');
    });

    it('is a preference that defaults to true north', () => {
        expect(normalizePrefs({}, 'day').prefs.northRef).toBe('true');
        expect(normalizePrefs({ northRef: 'magnetic' }, 'day').prefs.northRef).toBe('magnetic');
        expect(normalizePrefs({ northRef: 'south' }, 'day').prefs.northRef).toBe('true');
    });
});
