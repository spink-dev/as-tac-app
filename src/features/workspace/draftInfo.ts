import type { Draft } from '../../core/store/ui';
import type { LngLat } from '../../core/model/schema';
import { bearingDeg, distanceM, pathLengthM, polygonAreaM2, selfIntersects } from '../../core/geo/geo';

export interface DraftInfo {
    /** Last leg with its true bearing and start point (north references depend on the place); `live` while it still follows the cursor or the crosshair. */
    leg: { bearing: number; from: LngLat; meters: number; live: boolean } | null;
    totalM: number;
    areaM2: number | null;
    /** The outline crosses itself, so it has no meaningful area. */
    crosses: boolean;
}

/** Numbers of the draft bar. The live leg counts as soon as the cursor has left the last point. */
export function draftInfo(draft: Pick<Draft, 'tool' | 'points' | 'hover'>): DraftInfo {
    const { points, hover } = draft;
    const last = points[points.length - 1];
    const live = Boolean(hover && last && distanceM(last, hover) >= 1);
    const all: LngLat[] = live ? [...points, hover as LngLat] : points;
    const n = all.length;
    const outline = draft.tool === 'zone' && n >= 3;
    const crosses = outline && selfIntersects(all);
    return {
        leg: n >= 2 ? { bearing: bearingDeg(all[n - 2], all[n - 1]), from: all[n - 2], meters: distanceM(all[n - 2], all[n - 1]), live } : null,
        totalM: n >= 2 ? pathLengthM(all) : 0,
        areaM2: outline && !crosses ? polygonAreaM2(all) : null,
        crosses,
    };
}
