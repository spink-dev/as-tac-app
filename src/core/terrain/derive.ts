import type { Bounds } from '../geo/geo';
import { contourLines, smooth, type HeightGrid } from './contours';
import { contourInterval, exaggerationFor } from './relief';
import { sampleHeight, type HeightTile } from './sample';
import { latToY, lngToX, parseTileKey, pixelSizeM, TILE_PX, xToLng, yToLat } from './tiles';
import type { TerrainQuality, TerrainStats } from './types';

export interface Derived {
    stats: TerrainStats;
    exaggeration: number;
    interval: number;
    contours: GeoJSON.FeatureCollection;
}

/** Longest side of the grid contours are traced on. */
const MAX_CELLS = 1400;
/** Contours are drawn from ground smoothed over about this radius. */
const SMOOTH_M = 4;

function percentileStats(data: Float32Array): TerrainStats {
    const step = Math.max(1, Math.floor(data.length / 60000));
    const values: number[] = [];
    let min = Infinity;
    let max = -Infinity;
    for (let i = 0; i < data.length; i++) {
        min = Math.min(min, data[i]);
        max = Math.max(max, data[i]);
        if (i % step === 0) {
            values.push(data[i]);
        }
    }
    values.sort((a, b) => a - b);
    const at = (q: number) => values[Math.min(values.length - 1, Math.floor(q * values.length))];
    return { min, max, low: at(0.02), high: at(0.98) };
}

/**
 * Everything drawn from the raw tiles, made once after the download: relief statistics, the
 * exaggeration and the contours. Tiles are decoded one at a time, finest zoom first, so a 36 km²
 * area never has to be in memory at full resolution.
 */
export async function derive(bounds: Bounds, keys: string[], quality: TerrainQuality, tile: (key: string) => Promise<HeightTile>): Promise<Derived> {
    const ordered = [...keys].sort((a, b) => parseTileKey(b).z - parseTileKey(a).z);
    if (ordered.length === 0) {
        throw new Error('terrain-none');
    }
    const z = parseTileKey(ordered[0]).z;
    const x0 = Math.floor(lngToX(bounds[0], z) * TILE_PX);
    const x1 = Math.ceil(lngToX(bounds[2], z) * TILE_PX);
    const y0 = Math.floor(latToY(bounds[3], z) * TILE_PX);
    const y1 = Math.ceil(latToY(bounds[1], z) * TILE_PX);
    const factor = Math.max(z > 13 ? 2 : 1, Math.ceil(Math.max(x1 - x0, y1 - y0) / MAX_CELLS));
    const width = Math.max(2, Math.ceil((x1 - x0) / factor));
    const height = Math.max(2, Math.ceil((y1 - y0) / factor));
    const sum = new Float32Array(width * height);
    const count = new Uint16Array(width * height);
    const lngAt = (x: number) => xToLng((x0 + (x + 0.5) * factor) / TILE_PX, z);
    const latAt = (y: number) => yToLat((y0 + (y + 0.5) * factor) / TILE_PX, z);
    for (const key of ordered) {
        const id = parseTileKey(key);
        const scale = 2 ** (z - id.z);
        // The part of the grid this tile covers.
        const cx0 = Math.max(0, Math.floor((id.x * scale * TILE_PX - x0) / factor));
        const cx1 = Math.min(width - 1, Math.floor((((id.x + 1) * scale) * TILE_PX - 1 - x0) / factor));
        const cy0 = Math.max(0, Math.floor((id.y * scale * TILE_PX - y0) / factor));
        const cy1 = Math.min(height - 1, Math.floor((((id.y + 1) * scale) * TILE_PX - 1 - y0) / factor));
        if (cx0 > cx1 || cy0 > cy1) {
            continue;
        }
        if (id.z === z) {
            const heights = await tile(key);
            for (let py = Math.max(y0, id.y * TILE_PX); py < Math.min(y1, (id.y + 1) * TILE_PX); py++) {
                const row = Math.min(height - 1, Math.floor((py - y0) / factor)) * width;
                for (let px = Math.max(x0, id.x * TILE_PX); px < Math.min(x1, (id.x + 1) * TILE_PX); px++) {
                    const cell = row + Math.min(width - 1, Math.floor((px - x0) / factor));
                    sum[cell] += heights[(py - id.y * TILE_PX) * TILE_PX + (px - id.x * TILE_PX)];
                    count[cell]++;
                }
            }
            continue;
        }
        // Coarser zooms only fill what finer tiles left open.
        let open = false;
        for (let y = cy0; y <= cy1 && !open; y++) {
            for (let x = cx0; x <= cx1 && !open; x++) {
                open = count[y * width + x] === 0;
            }
        }
        if (!open) {
            continue;
        }
        const heights = await tile(key);
        for (let y = cy0; y <= cy1; y++) {
            for (let x = cx0; x <= cx1; x++) {
                const cell = y * width + x;
                if (count[cell] === 0) {
                    const value = sampleHeight([lngAt(x), latAt(y)], (k) => (k === key ? heights : undefined));
                    if (value) {
                        sum[cell] = value.h;
                        count[cell] = 1;
                    }
                }
            }
        }
    }
    let last = NaN;
    for (let i = 0; i < sum.length; i++) {
        last = count[i] > 0 ? sum[i] / count[i] : last;
        sum[i] = last;
    }
    if (!Number.isFinite(sum[0]) || !Number.isFinite(last)) {
        throw new Error('terrain-none');
    }
    const grid: HeightGrid = { width, height, data: sum };
    const stats = percentileStats(grid.data);
    const interval = contourInterval(stats, quality);
    const cellM = pixelSizeM((bounds[1] + bounds[3]) / 2, z) * factor;
    const contours = contourLines(smooth(grid, Math.max(1, Math.round(SMOOTH_M / cellM))), {
        interval, cellM, minLengthM: 60, toLngLat: (x, y) => [lngAt(x), latAt(y)],
    });
    return { stats, exaggeration: exaggerationFor(stats), interval, contours };
}
