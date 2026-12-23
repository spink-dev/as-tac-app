import type { LngLat } from '../../core/model/schema';
import { distanceM, localProjector, pathLengthM } from '../../core/geo/geo';

/**
 * Numbers behind the field mode, without any browser access: which fix to believe, how precisely
 * it may be shown, when a target is reached, where a route continues, when a recording has a gap.
 */
export interface Fix {
    p: LngLat;
    accuracy: number;
    heading: number | null;
    speed: number | null;
    at: number;
}

const RAD = Math.PI / 180;

/** An older fix is shown greyed and never as "here". */
export const STALE_MS = 30000;
/** From this age on the age is written next to the position. */
export const AGE_SHOWN_MS = 10000;
/** Fixes worse than this are not recorded and cannot announce an arrival. */
export const USABLE_ACCURACY_M = 50;
/** How long a good fix is protected from a much worse one. */
export const GOOD_FIX_MS = 15000;

/** Whether `next` may replace `prev`: a much worse fix never pushes out a recent good one. */
export function acceptFix(prev: Fix | null, next: Fix): boolean {
    if (!prev || next.at - prev.at > GOOD_FIX_MS) {
        return true;
    }
    return next.accuracy <= Math.max(30, prev.accuracy * 3);
}

/** MGRS digits per axis that the accuracy supports: 5 = 1 m, 4 = 10 m, 3 = 100 m, 2 = 1 km. */
export function mgrsDigits(accuracy: number): number {
    return accuracy <= 10 ? 5 : accuracy <= 100 ? 4 : accuracy <= 1000 ? 3 : 2;
}

/** Decimals of a degree that the accuracy supports (5 = about 1 m north-south). */
export function degreeDecimals(accuracy: number): number {
    return mgrsDigits(accuracy);
}

export interface ShownDistance {
    meters: number;
    /** Too coarse for a direction: shown with "≈" and without a bearing. */
    approx: boolean;
}

/** Distance rounded to what the accuracy supports. */
export function shownDistance(meters: number, accuracy: number): ShownDistance {
    const step = accuracy <= 10 ? 1 : accuracy <= 50 ? 10 : accuracy <= 250 ? 50 : 100;
    return { meters: Math.round(meters / step) * step, approx: accuracy > meters / 2 };
}

/** "Am Ziel" with hysteresis: in at max(10 m, accuracy), out only clearly beyond it. */
export function isArrived(distance: number, accuracy: number, was: boolean): boolean {
    if (accuracy > USABLE_ACCURACY_M) {
        // ±2000 m would otherwise "arrive" two kilometres away.
        return was;
    }
    const radius = Math.max(10, accuracy);
    return distance <= (was ? radius * 1.5 + 5 : radius);
}

export interface RouteProgress {
    /** Leg being walked (index of its first point). */
    leg: number;
    /** Index of the waypoint ahead. */
    next: number;
    /** Along the route from here, including the way to the next waypoint. */
    remainingM: number;
    crossTrackM: number;
    offRoute: boolean;
    arrived: boolean;
}

function onLeg(p: LngLat, a: LngLat, b: LngLat): { cross: number; t: number } {
    const project = localProjector(p);
    const [ax, ay] = project.toXY(a);
    const [bx, by] = project.toXY(b);
    const length2 = (bx - ax) ** 2 + (by - ay) ** 2;
    const t = length2 === 0 ? 0 : Math.max(0, Math.min(1, -(ax * (bx - ax) + ay * (by - ay)) / length2));
    return { cross: Math.hypot(ax + t * (bx - ax), ay + t * (by - ay)), t };
}

/**
 * Where a route continues from `p`. Progress looks forward from the last known leg, so crossing or
 * returning routes do not jump; only off the route is the whole route searched again.
 */
export function routeProgress(p: LngLat, points: LngLat[], accuracy: number, prev: RouteProgress | null): RouteProgress {
    const last = points.length - 1;
    const limit = Math.max(25, 2 * accuracy);
    // On a tie the earlier leg wins: at the start of a loop that is the first leg, not the last.
    const margin = Math.max(3, accuracy / 2);
    const nearest = (from: number, to: number) => {
        let best = { leg: from, ...onLeg(p, points[from], points[from + 1]) };
        for (let leg = from + 1; leg <= to; leg++) {
            const candidate = onLeg(p, points[leg], points[leg + 1]);
            if (candidate.cross < best.cross - margin) {
                best = { leg, ...candidate };
            }
        }
        return best;
    };
    let best = prev ? nearest(Math.min(prev.leg, last - 1), Math.min(prev.leg + 2, last - 1)) : nearest(0, last - 1);
    if (prev && best.cross > limit) {
        const anywhere = nearest(0, last - 1);
        if (anywhere.cross < best.cross - margin) {
            best = anywhere;
        }
    }
    const usable = accuracy <= USABLE_ACCURACY_M;
    const radius = Math.max(10, accuracy);
    // Still before the start: guide to the first point, and do not call that "off route".
    const approaching = best.leg === 0 && best.t === 0 && distanceM(p, points[0]) > radius && (!prev || prev.next === 0);
    let next = approaching ? 0 : best.leg + 1;
    // Within reach of the waypoint: look ahead to the one after it, and never back again on this leg.
    while (!approaching && usable && next < last && distanceM(p, points[next]) <= radius) {
        next += 1;
    }
    if (prev && best.leg === prev.leg && prev.next > next) {
        next = prev.next;
    }
    let remainingM = distanceM(p, points[next]);
    for (let i = next; i < last; i++) {
        remainingM += distanceM(points[i], points[i + 1]);
    }
    return {
        leg: Math.max(best.leg, next - 1),
        next,
        remainingM,
        crossTrackM: best.cross,
        offRoute: !approaching && best.cross > (prev?.offRoute ? limit * 0.8 : limit),
        arrived: next === last && isArrived(distanceM(p, points[last]), accuracy, prev?.arrived ?? false),
    };
}

export interface SpeedSample {
    p: LngLat;
    at: number;
    accuracy: number;
}

const SPEED_WINDOW_MS = 30000;

export function addSpeedSample(samples: SpeedSample[], fix: Fix): SpeedSample[] {
    return [...samples.filter((sample) => sample.at < fix.at && fix.at - sample.at <= SPEED_WINDOW_MS), { p: fix.p, at: fix.at, accuracy: fix.accuracy }];
}

/** Walking speed in m/s over the last half minute, from displacement; 0 while standing, null while unknown. */
export function smoothedSpeed(samples: SpeedSample[]): number | null {
    const first = samples[0];
    const last = samples[samples.length - 1];
    if (!first || last.at - first.at < 8000) {
        return null;
    }
    const moved = distanceM(first.p, last.p);
    // GPS wander inside its own accuracy is not walking.
    if (moved < Math.max(5, last.accuracy)) {
        return 0;
    }
    return moved / ((last.at - first.at) / 1000);
}

/** Seconds to go, or null when standing or unknown. */
export function etaSeconds(remainingM: number, speed: number | null): number | null {
    return speed === null || speed < 0.4 ? null : remainingM / speed;
}

export const GAP_MS = 20000;

/**
 * Whether a recording has to be split between two usable fixes. Standing still with sparse fixes is
 * no gap; a hidden page (locked phone) always is, since nobody knows the way in between.
 */
export function isGap(silenceMs: number, movedM: number, accuracy: number, hidden: boolean): boolean {
    return silenceMs >= GAP_MS && (hidden || movedM > Math.max(15, accuracy));
}

/** The sections that fit into `free` track slots: the longest ones, in their original order. */
export function fitSections<T extends { p: LngLat }>(sections: T[][], free: number): T[][] {
    if (sections.length <= free) {
        return sections;
    }
    const keep = new Set([...sections].sort((a, b) => pathLengthM(b.map((point) => point.p)) - pathLengthM(a.map((point) => point.p))).slice(0, Math.max(0, free)));
    return sections.filter((section) => keep.has(section));
}

/* ---------- Compass ---------- */

export const wrap360 = (deg: number) => ((deg % 360) + 360) % 360;
/** Normalise an angle to −180…180 so rotations take the short way round. */
export const signed = (deg: number) => wrap360(deg + 180) - 180;

/**
 * Compass direction of the top of the screen from W3C orientation angles (rotation order Z-X'-Y'').
 * The screen-up axis is projected onto the ground, so tilting the phone does not turn the needle,
 * in portrait and landscape alike. Held nearly upright, that axis points at the sky; then the
 * direction the back of the phone faces is used, which is where the person looks.
 */
export function screenHeading(alpha: number, beta: number, gamma: number, screenAngle: number): number {
    const sa = Math.sin(alpha * RAD);
    const ca = Math.cos(alpha * RAD);
    const sb = Math.sin(beta * RAD);
    const cb = Math.cos(beta * RAD);
    const sg = Math.sin(gamma * RAD);
    const cg = Math.cos(gamma * RAD);
    const st = Math.sin(screenAngle * RAD);
    const ct = Math.cos(screenAngle * RAD);
    let east = st * (ca * cg - sa * sb * sg) - ct * sa * cb;
    let north = st * (sa * cg + ca * sb * sg) + ct * ca * cb;
    if (Math.hypot(east, north) < 0.35) {
        east = -ca * sg - sa * sb * cg;
        north = -sa * sg + ca * sb * cg;
    }
    return wrap360(Math.atan2(east, north) / RAD);
}

/**
 * iOS gives the magnetic heading of the top edge of the phone. For a turned screen the difference to
 * the screen-up axis is added; it depends only on the tilt, not on the (arbitrary) alpha of iOS.
 */
export function iosScreenHeading(heading: number, beta: number | null, gamma: number | null, screenAngle: number): number {
    if (screenAngle % 360 === 0) {
        return wrap360(heading);
    }
    if (beta === null || gamma === null) {
        return wrap360(heading + screenAngle);
    }
    return wrap360(heading + screenHeading(0, beta, gamma, screenAngle) - screenHeading(0, beta, gamma, 0));
}

/** iOS reports heading 0 with a negative accuracy while the compass is not usable. */
export function isCompassValid(accuracy: number | null): boolean {
    return accuracy === null || accuracy >= 0;
}

export const COMPASS_POOR_DEG = 20;

/** Opacity of the heading wedge: full up to 20°, then fading, never gone while a heading is shown. */
export function wedgeOpacity(accuracy: number | null): number {
    if (accuracy === null || accuracy <= COMPASS_POOR_DEG) {
        return 1;
    }
    return Math.max(0.25, 1 - (accuracy - COMPASS_POOR_DEG) / 40);
}

/** Low-pass on the circle whose strength depends on elapsed time, not on the event rate. */
export function smoothAngle(previous: number | null, next: number, dtMs: number, tauMs = 200): number {
    if (previous === null) {
        return wrap360(next);
    }
    return wrap360(previous + signed(next - previous) * (1 - Math.exp(-Math.max(0, dtMs) / tauMs)));
}

/** At most 10 updates per second, and only for a visible change. */
export function shouldEmit(shown: number | null, next: number, sinceMs: number): boolean {
    return shown === null || (sinceMs >= 100 && Math.abs(signed(next - shown)) >= 1);
}

export type ArrowSource = 'compass' | 'course' | 'map';

/** What the navigation arrow is relative to: compass, else GPS course while walking, else map-up. */
export function arrowReference(compass: { heading: number | null; accuracy: number | null }, fix: Fix | null, mapBearing: number): { deg: number; source: ArrowSource } {
    const course = fix && (fix.speed ?? 0) > 0.7 && fix.heading !== null ? fix.heading : null;
    const poor = compass.accuracy !== null && compass.accuracy > COMPASS_POOR_DEG;
    if (compass.heading !== null && !(poor && course !== null)) {
        return { deg: compass.heading, source: 'compass' };
    }
    return course !== null ? { deg: course, source: 'course' } : { deg: mapBearing, source: 'map' };
}

/* ---------- Timers ---------- */

/** "5:09", "1:02:03"; past the end it counts up with a minus. */
export function formatClock(ms: number): string {
    const over = ms <= -1000;
    const total = over ? Math.floor(-ms / 1000) : Math.max(0, Math.ceil(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = String(total % 60).padStart(2, '0');
    return `${over ? '−' : ''}${h > 0 ? `${h}:${String(m).padStart(2, '0')}` : m}:${s}`;
}

/** Age or duration in words that fit both languages: "40 s", "3 min", "2 h 5 min". */
export function formatSpan(ms: number): string {
    const s = Math.max(0, Math.round(ms / 1000));
    if (s < 90) {
        return `${s} s`;
    }
    const min = Math.round(s / 60);
    return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h${min % 60 ? ` ${min % 60} min` : ''}`;
}
