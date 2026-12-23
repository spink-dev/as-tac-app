import type { LngLat } from '../model/schema';
import { distanceM, pathLengthM } from '../geo/geo';
import type { HeightSample } from './sample';
import { heightUncertainty } from './relief';

export interface ProfilePoint {
    /** Distance from the start in metres. */
    d: number;
    h: number | null;
    p: LngLat;
}

export interface Profile {
    points: ProfilePoint[];
    length: number;
    min: number;
    max: number;
    climb: number;
    descent: number;
    /** Steepest stretch: signed grade (0.1 = 10 % uphill) between two distances. */
    steepest: { from: number; to: number; grade: number } | null;
    /** Coarsest zoom used; 12 means at least part of it is the 30 m surface model. */
    zoom: number;
    /** Part of the line lies outside the stored terrain. */
    gaps: boolean;
}

const MAX_SAMPLES = 900;
/** Grade is judged over this distance: shorter would report single stones and data noise. */
const GRADE_WINDOW_M = 12;

/** Evenly spaced points along a line, both ends and every corner included. */
export function resample(points: readonly LngLat[], stepM = 1.5): { d: number; p: LngLat }[] {
    if (points.length === 0) {
        return [];
    }
    const step = Math.max(stepM, pathLengthM([...points]) / MAX_SAMPLES);
    const result: { d: number; p: LngLat }[] = [{ d: 0, p: points[0] }];
    let base = 0;
    for (let i = 1; i < points.length; i++) {
        const a = points[i - 1];
        const b = points[i];
        const length = distanceM(a, b);
        if (length === 0) {
            continue;
        }
        const n = Math.max(1, Math.round(length / step));
        for (let k = 1; k <= n; k++) {
            const f = k / n;
            result.push({ d: base + length * f, p: k === n ? b : [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f] });
        }
        base += length;
    }
    return result;
}

/**
 * Climb and descent as a walker feels them: a turn counts only once it exceeds the threshold, so
 * data noise does not add up to imaginary metres.
 */
export function climbDescent(heights: readonly number[], threshold: number): { climb: number; descent: number } {
    let climb = 0;
    let descent = 0;
    let low = heights[0] ?? 0;
    let high = low;
    let direction = 0;
    for (const h of heights) {
        if (direction === 0) {
            low = Math.min(low, h);
            high = Math.max(high, h);
            if (h - low >= threshold) {
                direction = 1;
            } else if (high - h >= threshold) {
                direction = -1;
            }
        } else if (direction > 0) {
            high = Math.max(high, h);
            if (high - h >= threshold) {
                climb += high - low;
                low = h;
                direction = -1;
            }
        } else {
            low = Math.min(low, h);
            if (h - low >= threshold) {
                descent += high - low;
                high = h;
                direction = 1;
            }
        }
    }
    if (direction > 0) {
        climb += high - low;
    } else if (direction < 0) {
        descent += high - low;
    }
    return { climb, descent };
}

function steepest(points: readonly ProfilePoint[]): Profile['steepest'] {
    let best: Profile['steepest'] = null;
    let j = 0;
    /** Index of the last gap passed on the way to j. */
    let gap = -1;
    for (let i = 0; i < points.length; i++) {
        while (j < points.length && points[j].d - points[i].d < GRADE_WINDOW_M) {
            if (points[j].h === null) {
                gap = j;
            }
            j++;
        }
        if (j >= points.length) {
            break;
        }
        const a = points[i].h;
        const b = points[j].h;
        if (a === null || b === null || gap >= i) {
            continue;
        }
        const grade = (b - a) / (points[j].d - points[i].d);
        if (!best || Math.abs(grade) > Math.abs(best.grade)) {
            best = { from: points[i].d, to: points[j].d, grade };
        }
    }
    return best;
}

export function buildProfile(line: readonly LngLat[], sample: (point: LngLat) => HeightSample | null): Profile | null {
    const path = resample(line);
    if (path.length < 2) {
        return null;
    }
    let zoom = 99;
    let min = Infinity;
    let max = -Infinity;
    let known = 0;
    const points: ProfilePoint[] = path.map(({ d, p }) => {
        const value = sample(p);
        if (value) {
            known++;
            zoom = Math.min(zoom, value.z);
            min = Math.min(min, value.h);
            max = Math.max(max, value.h);
        }
        return { d, p, h: value?.h ?? null };
    });
    if (known < 2) {
        return null;
    }
    // Runs between gaps are summed on their own: nothing is invented across a hole.
    let climb = 0;
    let descent = 0;
    let run: number[] = [];
    const flush = () => {
        const part = climbDescent(run, Math.max(0.5, heightUncertainty(zoom)));
        climb += part.climb;
        descent += part.descent;
        run = [];
    };
    for (const point of points) {
        if (point.h === null) {
            flush();
        } else {
            run.push(point.h);
        }
    }
    flush();
    return { points, length: path[path.length - 1].d, min, max, climb, descent, steepest: steepest(points), zoom, gaps: known < points.length };
}
