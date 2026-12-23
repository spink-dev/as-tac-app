import { boundsSizeM, type Bounds } from '../../core/geo/geo';

/** Edge lengths of the download frame in kilometres. */
export const FRAME_SIZES = [1, 2, 4, 6] as const;
export type FrameSize = typeof FRAME_SIZES[number];

/**
 * A little less than the round number: downloads are split into parts of 2 × 2 km, and 2001 m
 * would need four requests to the public service instead of one.
 */
export function frameMeters(size: FrameSize): number {
    return size * 990;
}

/** Earth's circumference in metres; MapLibre draws the world 512 px wide at zoom 0. */
const EQUATOR_M = 40075016.686;

/** Zoom at which `px` pixels cover `meters` on the ground at this latitude. */
export function frameZoom(meters: number, px: number, lat: number): number {
    return Math.log2(((px / meters) * EQUATOR_M * Math.cos((lat * Math.PI) / 180)) / 512);
}

/** The smallest frame around a found place, at least the usual 2 km. A whole town or region: 2 km in its middle. */
export function sizeCovering(bounds: Bounds): FrameSize {
    const { width, height } = boundsSizeM(bounds);
    return FRAME_SIZES.find((size) => size >= 2 && frameMeters(size) >= Math.max(width, height)) ?? 2;
}
