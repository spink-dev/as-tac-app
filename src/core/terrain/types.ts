import type { Bounds } from '../geo/geo';

export const TERRAIN_FORMAT_VERSION = 1;

/** One elevation dataset used in the area, as named by Mapterhorn's coverage index. */
export interface TerrainSource {
    id: string;
    name: string;
    producer: string;
    short: string;
    license: string;
    website: string;
    resolution: number;
    year: number | null;
}

/**
 * - `fine`: ground model of 5 m or better.
 * - `medium`: ground model of about 10 m; ditches and berms are gone.
 * - `coarse`: 30 m surface model (treetops and roofs included). No line of sight.
 */
export type TerrainQuality = 'fine' | 'medium' | 'coarse';

export interface TerrainStats {
    /** Lowest and highest ground, and the 2nd/98th percentile the drawing is tuned to. */
    min: number;
    max: number;
    low: number;
    high: number;
}

export interface TerrainMeta {
    areaId: string;
    formatVersion: number;
    /** Bounds the tiles were fetched for; terrain of an area with other bounds is not used. */
    bounds: Bounds;
    /** `partial`: aborted or interrupted, can be resumed. `tiles`: all tiles, nothing derived yet. */
    state: 'partial' | 'tiles' | 'ready';
    /** Tiles the server says do not exist (no finer data there), so a resume does not ask again. */
    absent: string[];
    tileCount: number;
    byteSize: number;
    maxZoom: number;
    /** Came from another phone: heights end at the area's bounds, coarser zooms are averaged. */
    received?: boolean;
    quality: TerrainQuality;
    sources: TerrainSource[];
    /** Changes with every download, so the map never mixes two of them. */
    revision: string;
    updatedAt: string;
    stats?: TerrainStats;
    /** Vertical exaggeration of the hillshade (1 = none). */
    exaggeration?: number;
    /** Contour interval in metres. */
    interval?: number;
}

export interface TerrainTileRow {
    /** `areaId|z/x/y` */
    id: string;
    areaId: string;
    key: string;
    bytes: ArrayBuffer;
    size: number;
    sha256: string;
}

export interface TerrainContourRow {
    areaId: string;
    revision: string;
    data: GeoJSON.FeatureCollection;
}
