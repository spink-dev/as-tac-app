import type { LngLat } from '../model/schema';
import { MAX_ZOOM, MIN_ZOOM, TILE_PX, latToY, lngToX, tileKey } from './tiles';

export type HeightTile = Float32Array;
export interface HeightSample {
    h: number;
    /** Zoom the height came from: 12 is the 30 m surface model. */
    z: number;
}

/** Decoded pixel of a terrarium tile. One step of red is 256 m, so inputs must be exact. */
export function terrarium(r: number, g: number, b: number): number {
    return r * 256 + g + b / 256 - 32768;
}

/** Pixel position at one zoom, and the tiles a bilinear read there touches (1, 2 or 4). */
function touched(point: LngLat, z: number): { px: number; py: number; keys: string[] } {
    // Heights belong to pixel centres.
    const px = lngToX(point[0], z) * TILE_PX - 0.5;
    const py = latToY(point[1], z) * TILE_PX - 0.5;
    const keys = new Set<string>();
    for (const x of [Math.floor(px), Math.floor(px) + 1]) {
        for (const y of [Math.floor(py), Math.floor(py) + 1]) {
            keys.add(tileKey({ z, x: Math.floor(x / TILE_PX), y: Math.floor(y / TILE_PX) }));
        }
    }
    return { px, py, keys: [...keys] };
}

function ownTileId(point: LngLat, z: number) {
    return { z, x: Math.floor(lngToX(point[0], z)), y: Math.floor(latToY(point[1], z)) };
}

/** Finest zoom that covers the point, or null outside the stored terrain. */
export function zoomAt(point: LngLat, has: (key: string) => boolean): number | null {
    for (let z = MAX_ZOOM; z >= MIN_ZOOM; z--) {
        if (has(tileKey(ownTileId(point, z)))) {
            return z;
        }
    }
    return null;
}

/** Stored tiles needed to read these points. */
export function neededKeys(points: readonly LngLat[], has: (key: string) => boolean): string[] {
    const keys = new Set<string>();
    for (const point of points) {
        const z = zoomAt(point, has);
        if (z !== null) {
            for (const key of touched(point, z).keys) {
                if (has(key)) {
                    keys.add(key);
                }
            }
        }
    }
    return [...keys];
}

/** Bilinear height. A missing neighbour tile falls back to the nearest pixel of the point's own tile. */
export function sampleHeight(point: LngLat, get: (key: string) => HeightTile | undefined): HeightSample | null {
    const z = zoomAt(point, (key) => get(key) !== undefined);
    if (z === null) {
        return null;
    }
    const own = ownTileId(point, z);
    const ownTile = get(tileKey(own)) as HeightTile;
    const px = lngToX(point[0], z) * TILE_PX - 0.5;
    const py = latToY(point[1], z) * TILE_PX - 0.5;
    const x0 = Math.floor(px);
    const y0 = Math.floor(py);
    const read = (x: number, y: number): number => {
        const cx = x - own.x * TILE_PX;
        const cy = y - own.y * TILE_PX;
        if (cx >= 0 && cy >= 0 && cx < TILE_PX && cy < TILE_PX) {
            return ownTile[cy * TILE_PX + cx];
        }
        const tile = get(tileKey({ z, x: Math.floor(x / TILE_PX), y: Math.floor(y / TILE_PX) }));
        if (tile) {
            return tile[(y & (TILE_PX - 1)) * TILE_PX + (x & (TILE_PX - 1))];
        }
        return ownTile[Math.max(0, Math.min(TILE_PX - 1, cy)) * TILE_PX + Math.max(0, Math.min(TILE_PX - 1, cx))];
    };
    const fx = px - x0;
    const fy = py - y0;
    const top = read(x0, y0) * (1 - fx) + read(x0 + 1, y0) * fx;
    const bottom = read(x0, y0 + 1) * (1 - fx) + read(x0 + 1, y0 + 1) * fx;
    const h = top * (1 - fy) + bottom * fy;
    return Number.isFinite(h) ? { h, z } : null;
}
