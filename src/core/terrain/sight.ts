import type { LngLat } from '../model/schema';
import { distanceM } from '../geo/geo';
import { heightUncertainty } from './relief';
import type { HeightSample } from './sample';

export interface Sight {
    ok: true;
    blocked: boolean;
    /** The clearance is smaller than the data's own error: it may just as well be the other way. */
    close: boolean;
    /** Smallest distance between sight line and ground (negative: ground is above it), metres. */
    clearance: number;
    /** ± band in metres the verdict was judged against. */
    uncertainty: number;
    /** Distance from the observer to the tightest spot. */
    at: number;
    atPoint: LngLat;
    distance: number;
    /** Heights of both ends of the sight line (ground plus eye height). */
    from: number;
    to: number;
}

/**
 * What bare ground says about a sight line. There is deliberately no «visible»: trees, buildings
 * and people are not in the data, so the best possible answer is that the ground does not block it.
 */
export type SightResult = Sight | { ok: false; reason: 'coarse' | 'missing' | 'short' };

/** Refraction bends sight lines slightly along the earth: the usual 0.13. */
const EFFECTIVE_RADIUS = 6371008.8 / (1 - 0.13);
/** The ground right under both ends is where they lie or stand, not an obstacle. */
const END_M = 3;

export function lineOfSight(a: LngLat, b: LngLat, eyeA: number, eyeB: number, sample: (point: LngLat) => HeightSample | null): SightResult {
    const distance = distanceM(a, b);
    if (distance < 10) {
        return { ok: false, reason: 'short' };
    }
    const start = sample(a);
    const end = sample(b);
    if (!start || !end) {
        return { ok: false, reason: 'missing' };
    }
    const from = start.h + eyeA;
    const to = end.h + eyeB;
    const steps = Math.min(8000, Math.ceil(distance));
    let zoom = Math.min(start.z, end.z);
    let clearance = Infinity;
    let at = 0;
    let atPoint = a;
    for (let i = 1; i < steps; i++) {
        const f = i / steps;
        const d = distance * f;
        const point: LngLat = [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f];
        const ground = sample(point);
        if (!ground) {
            return { ok: false, reason: 'missing' };
        }
        zoom = Math.min(zoom, ground.z);
        if (d < END_M || distance - d < END_M) {
            continue;
        }
        const bulge = (d * (distance - d)) / (2 * EFFECTIVE_RADIUS);
        const gap = from + (to - from) * f - (ground.h + bulge);
        if (gap < clearance) {
            clearance = gap;
            at = d;
            atPoint = point;
        }
    }
    if (zoom <= 12) {
        return { ok: false, reason: 'coarse' };
    }
    const uncertainty = heightUncertainty(zoom);
    return { ok: true, blocked: clearance < 0, close: Math.abs(clearance) <= uncertainty + 0.05, clearance, uncertainty, at, atPoint, distance, from, to };
}
