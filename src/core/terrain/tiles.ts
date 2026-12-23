import type { Bounds } from '../geo/geo';

/** Web Mercator tile maths for the elevation tiles (512 px, zoom 12–15, see download.ts). */
export const TILE_PX = 512;
export const MIN_ZOOM = 12;
export const MAX_ZOOM = 15;
/** Upper limit per area; a 36 km² field needs about 110 tiles. Larger areas get a lower zoom. */
export const MAX_TILES = 260;

const EARTH_M = 40075016.686;

export interface TileId {
    z: number;
    x: number;
    y: number;
}

export function tileKey(tile: TileId): string {
    return `${tile.z}/${tile.x}/${tile.y}`;
}

export function parseTileKey(key: string): TileId {
    const [z, x, y] = key.split('/').map(Number);
    return { z, x, y };
}

/** Longitude in tile units at zoom z. */
export function lngToX(lng: number, z: number): number {
    return ((lng + 180) / 360) * 2 ** z;
}

export function latToY(lat: number, z: number): number {
    return ((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * 2 ** z;
}

export function xToLng(x: number, z: number): number {
    return (x / 2 ** z) * 360 - 180;
}

export function yToLat(y: number, z: number): number {
    return (Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / 2 ** z))) * 180) / Math.PI;
}

/** Ground size of one elevation pixel in metres. */
export function pixelSizeM(lat: number, z: number): number {
    return (EARTH_M * Math.cos((lat * Math.PI) / 180)) / (2 ** z * TILE_PX);
}

function range(bounds: Bounds, z: number): { x0: number; x1: number; y0: number; y1: number } {
    return {
        x0: Math.floor(lngToX(bounds[0], z)), x1: Math.floor(lngToX(bounds[2], z)),
        y0: Math.floor(latToY(bounds[3], z)), y1: Math.floor(latToY(bounds[1], z)),
    };
}

export function tilesAtZoom(bounds: Bounds, z: number): TileId[] {
    const { x0, x1, y0, y1 } = range(bounds, z);
    const tiles: TileId[] = [];
    for (let x = x0; x <= x1; x++) {
        for (let y = y0; y <= y1; y++) {
            tiles.push({ z, x, y });
        }
    }
    return tiles;
}

/** Every tile of an area, zoom by zoom; the finest zoom drops until the area fits `MAX_TILES`. */
export function planTiles(bounds: Bounds): TileId[] {
    let top = MAX_ZOOM;
    const total = () => {
        let sum = 0;
        for (let z = MIN_ZOOM; z <= top; z++) {
            const { x0, x1, y0, y1 } = range(bounds, z);
            sum += (x1 - x0 + 1) * (y1 - y0 + 1);
        }
        return sum;
    };
    while (total() > MAX_TILES) {
        top--;
        if (top < MIN_ZOOM) {
            throw new Error('terrain-area-too-large');
        }
    }
    const tiles: TileId[] = [];
    for (let z = MIN_ZOOM; z <= top; z++) {
        tiles.push(...tilesAtZoom(bounds, z));
    }
    return tiles;
}

/** Measured tiles: 35–70 KB in the lowlands, up to 150 KB in the Alps. */
export function estimateBytes(tileCount: number): { low: number; high: number } {
    return { low: tileCount * 45 * 1024, high: tileCount * 140 * 1024 };
}

export function parentOf(tile: TileId): TileId {
    return { z: tile.z - 1, x: tile.x >> 1, y: tile.y >> 1 };
}
