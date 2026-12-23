import type { TerrainQuality, TerrainSource, TerrainStats } from './types';

/**
 * How much the hillshade stretches heights. Shading follows slope, and a field with 6 m of relief
 * has almost none, so berms and ditches would vanish. Named in the interface whenever above 1.
 */
export function exaggerationFor(stats: TerrainStats): number {
    const relief = stats.high - stats.low;
    if (relief < 15) {
        return 6;
    }
    if (relief < 40) {
        return 4;
    }
    if (relief < 100) {
        return 2.5;
    }
    if (relief < 200) {
        return 1.5;
    }
    return 1;
}

/** Contour interval in metres. Coarse data gets no finer lines than it can carry. */
export function contourInterval(stats: TerrainStats, quality: TerrainQuality): number {
    const relief = stats.high - stats.low;
    const fine = relief < 15 ? 1 : relief < 40 ? 2 : relief < 150 ? 5 : relief < 500 ? 10 : 20;
    return Math.max(fine, quality === 'coarse' ? 10 : quality === 'medium' ? 5 : 1);
}

/**
 * Mapterhorn serves zoom 13 and up only where a national ground model exists, so the finest zoom
 * is evidence of its own; the named sources can only make the verdict stricter.
 */
export function qualityOf(maxZoom: number, sources: readonly TerrainSource[]): TerrainQuality {
    if (maxZoom <= 12) {
        return 'coarse';
    }
    const local = sources.filter((source) => source.resolution < 30);
    const finest = local.length ? Math.min(...local.map((source) => source.resolution)) : null;
    if (sources.length > 0 && finest === null) {
        return 'coarse';
    }
    if (maxZoom === 13 || (finest !== null && finest > 5)) {
        return 'medium';
    }
    return 'fine';
}

/** Expected height error (metres) by the zoom a height was read from: ground noise plus grid size. */
export function heightUncertainty(z: number): number {
    return z >= 15 ? 0.3 : z === 14 ? 0.8 : z === 13 ? 2 : 10;
}
