import { describe, expect, it } from 'vitest';
import { bearingDeg, destination, distanceM } from '../../src/core/geo/geo';
import { magneticToTrue } from '../../src/core/geo/north';
import type { LngLat } from '../../src/core/model/schema';
import {
    acceptFix, addSpeedSample, arrowReference, degreeDecimals, etaSeconds, fitSections, formatClock, formatSpan, iosScreenHeading, isArrived, isCompassValid, isGap,
    mgrsDigits, routeProgress, screenHeading, shouldEmit, shownDistance, signed, smoothAngle, smoothedSpeed, wedgeOpacity, type Fix, type SpeedSample,
} from '../../src/features/field/logic';
import { FIELD_KEY, readFieldData } from '../../src/features/field/deviceData';

const HOME: LngLat = [11.8187, 52.3832];
const fix = (patch: Partial<Fix> = {}): Fix => ({ p: HOME, accuracy: 8, heading: null, speed: null, at: 100000, ...patch });

describe('fixes', () => {
    it('keeps a recent good fix against a much worse one, for 15 s', () => {
        expect(acceptFix(null, fix({ accuracy: 2000 }))).toBe(true);
        expect(acceptFix(fix(), fix({ accuracy: 2000, at: 105000 }))).toBe(false);
        expect(acceptFix(fix(), fix({ accuracy: 25, at: 101000 }))).toBe(true);
        expect(acceptFix(fix({ accuracy: 40 }), fix({ accuracy: 110, at: 101000 }))).toBe(true);
        expect(acceptFix(fix(), fix({ accuracy: 2000, at: 115001 }))).toBe(true);
    });

    it('shows only the digits the accuracy supports', () => {
        expect([8, 10, 11, 100, 101, 1000, 2000].map(mgrsDigits)).toEqual([5, 5, 4, 4, 3, 3, 2]);
        expect(degreeDecimals(65)).toBe(4);
    });

    it('rounds distances and marks those too coarse for a bearing', () => {
        expect(shownDistance(347.4, 8)).toEqual({ meters: 347, approx: false });
        expect(shownDistance(347.4, 30)).toEqual({ meters: 350, approx: false });
        expect(shownDistance(347.4, 180)).toEqual({ meters: 350, approx: true });
        expect(shownDistance(1000, 500).approx).toBe(false);
        expect(shownDistance(1000, 501).approx).toBe(true);
    });
});

describe('arrival', () => {
    it('enters at max(10 m, accuracy) and leaves clearly beyond it', () => {
        expect(isArrived(10, 5, false)).toBe(true);
        expect(isArrived(11, 5, false)).toBe(false);
        expect(isArrived(20, 20, false)).toBe(true);
        // 10 m radius: stays in up to 20 m.
        expect(isArrived(19, 5, true)).toBe(true);
        expect(isArrived(21, 5, true)).toBe(false);
    });

    it('never announces an arrival from a coarse fix', () => {
        expect(isArrived(900, 2000, false)).toBe(false);
    });
});

describe('route', () => {
    // 200 m north, then 200 m east.
    const a = HOME;
    const b = destination(a, 0, 200);
    const c = destination(b, 90, 200);
    const route = [a, b, c];

    it('gives the next waypoint and the distance along the route', () => {
        const progress = routeProgress(destination(a, 0, 50), route, 8, null);
        expect(progress.next).toBe(1);
        expect(progress.remainingM).toBeCloseTo(350, 0);
        expect(progress.crossTrackM).toBeLessThan(0.5);
        expect(progress.offRoute).toBe(false);
    });

    it('moves on to the next waypoint within its radius and does not fall back', () => {
        const atB = routeProgress(destination(a, 0, 195), route, 8, null);
        expect(atB.next).toBe(2);
        const after = routeProgress(destination(b, 90, 12), route, 8, atB);
        expect(after.next).toBe(2);
        expect(after.remainingM).toBeCloseTo(188, 0);
    });

    it('is off route beyond max(25 m, 2 x accuracy)', () => {
        const side = (meters: number) => destination(destination(a, 0, 100), 270, meters);
        expect(routeProgress(side(24), route, 8, null).offRoute).toBe(false);
        expect(routeProgress(side(27), route, 8, null).offRoute).toBe(true);
        expect(routeProgress(side(38), route, 20, null).offRoute).toBe(false);
        expect(routeProgress(side(42), route, 20, null).offRoute).toBe(true);
        expect(routeProgress(side(42), route, 20, null).crossTrackM).toBeCloseTo(42, 0);
    });

    it('guides to the start first, without calling that off route', () => {
        const before = routeProgress(destination(a, 180, 300), route, 8, null);
        expect(before.next).toBe(0);
        expect(before.offRoute).toBe(false);
        expect(before.remainingM).toBeCloseTo(700, 0);
    });

    it('arrives at the end only', () => {
        expect(routeProgress(b, route, 8, null).arrived).toBe(false);
        expect(routeProgress(c, route, 8, null).arrived).toBe(true);
    });

    it('starts a loop on its first leg instead of arriving at once', () => {
        const loop = [a, b, c, a];
        const start = routeProgress(a, loop, 8, null);
        expect(start.next).toBe(1);
        expect(start.arrived).toBe(false);
        let progress = start;
        const walk = [destination(a, 0, 100), b, destination(b, 90, 100), c, destination(c, bearingDeg(c, a), 140), a];
        for (const p of walk) {
            progress = routeProgress(p, loop, 8, progress);
        }
        expect(progress.arrived).toBe(true);
    });
});

describe('speed and time to go', () => {
    const walk = (speed: number, seconds: number) => {
        let samples: SpeedSample[] = [];
        for (let s = 0; s <= seconds; s++) {
            samples = addSpeedSample(samples, fix({ p: destination(HOME, 45, speed * s), at: 100000 + s * 1000 }));
        }
        return samples;
    };

    it('measures walking speed over the last half minute', () => {
        expect(smoothedSpeed(walk(1.4, 60))).toBeCloseTo(1.4, 2);
        expect(smoothedSpeed(walk(1.4, 5))).toBeNull();
        expect(etaSeconds(420, 1.4)).toBeCloseTo(300, 5);
    });

    it('is zero while standing, and then there is no ETA', () => {
        const wander = [0, 3, 1, 4, 2].map((m, i) => ({ p: destination(HOME, i * 80, m), at: 100000 + i * 5000, accuracy: 8 }));
        expect(smoothedSpeed(wander)).toBe(0);
        expect(etaSeconds(420, 0)).toBeNull();
        expect(etaSeconds(420, null)).toBeNull();
    });
});

describe('recording gaps', () => {
    it('splits after a silence with movement or behind a locked screen, not while standing still', () => {
        expect(isGap(5000, 200, 8, true)).toBe(false);
        expect(isGap(40000, 3, 8, false)).toBe(false);
        expect(isGap(40000, 60, 8, false)).toBe(true);
        expect(isGap(40000, 3, 8, true)).toBe(true);
    });
});

describe('sections and the track limit', () => {
    const section = (meters: number) => [{ p: HOME }, { p: destination(HOME, 0, meters) }];

    it('keeps the longest sections in order when not all fit', () => {
        const [a, b, c] = [section(100), section(20), section(300)];
        expect(fitSections([a, b, c], 5)).toEqual([a, b, c]);
        expect(fitSections([a, b, c], 2)).toEqual([a, c]);
        expect(fitSections([a, b, c], 0)).toEqual([]);
    });
});

describe('compass', () => {
    it('reads the top edge of a flat phone, also in landscape', () => {
        expect(screenHeading(90, 0, 0, 0)).toBeCloseTo(270, 5);
        expect(screenHeading(0, 0, 0, 90)).toBeCloseTo(90, 5);
        expect(screenHeading(0, 0, 0, 270)).toBeCloseTo(270, 5);
    });

    it('does not turn when the phone is tilted towards the reader', () => {
        // Portrait, facing north-east.
        for (const beta of [0, 30, 60, 85]) {
            expect(screenHeading(315, beta, 0, 0)).toBeCloseTo(45, 4);
        }
        // Landscape (90°): the right-hand edge is up, tilting is a rotation about the long axis (gamma).
        for (const gamma of [0, -30, -60, -85]) {
            expect(screenHeading(45, 0, gamma, 90)).toBeCloseTo(45, 4);
        }
    });

    it('corrects the landscape heading for a rolled phone, where adding the angle is wrong', () => {
        // beta 30, gamma -45, screen 90°: E = cos(-45°), N = sin30·sin(-45°), so atan2(1, -0.5) = 116.57°.
        expect(screenHeading(0, 30, -45, 90)).toBeCloseTo(116.565, 2);
        expect(iosScreenHeading(20, 30, -45, 90)).toBeCloseTo(136.565, 2);
        expect(iosScreenHeading(20, 0, -45, 90)).toBeCloseTo(110, 4);
        expect(iosScreenHeading(20, null, null, 90)).toBe(110);
        expect(iosScreenHeading(20, 50, 10, 0)).toBe(20);
    });

    it('rejects a negative accuracy and fades above 20 degrees', () => {
        expect(isCompassValid(-1)).toBe(false);
        expect(isCompassValid(0)).toBe(true);
        expect(isCompassValid(null)).toBe(true);
        expect([null, 15, 20, 40, 90].map(wedgeOpacity)).toEqual([1, 1, 1, 0.5, 0.25]);
    });

    it('smooths by time, not by event rate, and across north', () => {
        const once = smoothAngle(350, 10, 100);
        const twice = smoothAngle(smoothAngle(350, 10, 50), 10, 50);
        expect(signed(once - twice)).toBeCloseTo(0, 6);
        expect(signed(once - 350)).toBeGreaterThan(0);
        expect(signed(once - 350)).toBeCloseTo(20 * (1 - Math.exp(-0.5)), 6);
    });

    it('emits at most ten times a second and from 1 degree on', () => {
        expect(shouldEmit(null, 10, 0)).toBe(true);
        expect(shouldEmit(10, 15, 50)).toBe(false);
        expect(shouldEmit(10, 10.5, 500)).toBe(false);
        expect(shouldEmit(359.5, 0.6, 100)).toBe(true);
    });

    it('turns a magnetic reading into true north at Mahlwinkel', () => {
        const heading = magneticToTrue(0, HOME, new Date('2026-12-23T00:00:00Z'));
        expect(heading).toBeGreaterThan(4);
        expect(heading).toBeLessThan(5.6);
        // Uncorrected, 500 m ahead is some 42 m to the side.
        expect(distanceM(destination(HOME, 0, 500), destination(HOME, heading, 500))).toBeCloseTo(2 * 500 * Math.sin((heading / 2) * (Math.PI / 180)), 0);
    });

    it('refers the arrow to compass, then walking direction, then the map', () => {
        const walking = fix({ heading: 80, speed: 1.3 });
        expect(arrowReference({ heading: 30, accuracy: 10 }, walking, 5)).toEqual({ deg: 30, source: 'compass' });
        expect(arrowReference({ heading: 30, accuracy: 60 }, walking, 5)).toEqual({ deg: 80, source: 'course' });
        expect(arrowReference({ heading: 30, accuracy: 60 }, fix(), 5)).toEqual({ deg: 30, source: 'compass' });
        expect(arrowReference({ heading: null, accuracy: null }, walking, 5)).toEqual({ deg: 80, source: 'course' });
        expect(arrowReference({ heading: null, accuracy: null }, fix({ heading: 80, speed: 0.2 }), 5)).toEqual({ deg: 5, source: 'map' });
    });
});

describe('timers and remembered places', () => {
    it('formats clocks and spans', () => {
        expect([309000, 3723000, 400, 0, -500, -61000].map(formatClock)).toEqual(['5:09', '1:02:03', '0:01', '0:00', '0:00', '−1:01']);
        expect([40000, 130000, 7500000].map(formatSpan)).toEqual(['40 s', '2 min', '2 h 5 min']);
    });

    it('reads stored data defensively', () => {
        const now = 1_800_000_000_000;
        const spot = { id: 'spot1', kind: 'car', p: HOME, accuracy: 8, at: now };
        const data = readFieldData({ timers: { game: now + 60000, respawn: now + 999 * 60000 }, minutes: { game: 90, respawn: 0 }, spots: [spot, { ...spot, kind: 'x' }, { ...spot, p: [999, 0] }, null] }, now);
        expect(data.timers).toEqual({ game: now + 60000, respawn: null });
        expect(data.minutes).toEqual({ game: 90, respawn: 5 });
        expect(data.spots).toEqual([spot]);
        expect(readFieldData('nonsense', now).spots).toEqual([]);
        expect(readFieldData({ timers: { game: now - 7 * 3600000 } }, now).timers.game).toBeNull();
        expect(FIELD_KEY).toBe('as-tac.field');
    });
});
