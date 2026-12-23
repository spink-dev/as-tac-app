import { zlibSync } from 'fflate';
import type { Bounds } from '../geo/geo';
import { packGrid, unpackGrid } from './pack';
import type { HeightTile } from './sample';
import { latToY, lngToX, MIN_ZOOM, parseTileKey, TILE_PX, tileKey, tilesAtZoom } from './tiles';

/** One rectangle of heights at one zoom, in pixels of the whole world at that zoom. */
export interface GridHead {
    z: number;
    x: number;
    y: number;
    w: number;
    h: number;
    /** Lowest height and the step between heights, in 1/256 m (what the tiles can hold). */
    base: number;
    step: number;
    /** SHA-256 of all heights (32-bit little endian, 1/256 m, row by row): equal means not one height differs. */
    sha256: string;
}

/** Far more than any field at the finest zoom; keeps a hostile header from reserving memory. */
export const MAX_CELLS = 12_000_000;

/** The pixels an area covers, the same ones `derive` draws contours from. */
export function gridOf(bounds: Bounds, z: number): { x: number; y: number; w: number; h: number } {
    const x = Math.floor(lngToX(bounds[0], z) * TILE_PX);
    const y = Math.floor(latToY(bounds[3], z) * TILE_PX);
    return { x, y, w: Math.ceil(lngToX(bounds[2], z) * TILE_PX) - x, h: Math.ceil(latToY(bounds[1], z) * TILE_PX) - y };
}

async function hashOf(heights: Int32Array): Promise<string> {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', heights.buffer as ArrayBuffer));
    return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Finest zoom of these tiles that covers the whole area, at most `top`; `null` without one. */
export function completeZoom(bounds: Bounds, keys: readonly string[], top: number): number | null {
    const have = new Set(keys);
    for (let z = Math.min(top, Math.max(0, ...keys.map((key) => parseTileKey(key).z))); z >= MIN_ZOOM; z--) {
        if (tilesAtZoom(bounds, z).every((tile) => have.has(tileKey(tile)))) {
            return z;
        }
    }
    return null;
}

export async function packHeights(bounds: Bounds, z: number, tile: (key: string) => Promise<HeightTile>): Promise<{ head: GridHead; data: Uint8Array }> {
    const { x, y, w, h } = gridOf(bounds, z);
    if (w < 1 || h < 1 || w * h > MAX_CELLS) {
        throw new Error('terrain-too-large');
    }
    const heights = new Int32Array(w * h);
    for (const id of tilesAtZoom(bounds, z)) {
        const source = await tile(tileKey(id));
        const left = id.x * TILE_PX;
        const top = id.y * TILE_PX;
        for (let py = Math.max(y, top); py < Math.min(y + h, top + TILE_PX); py++) {
            for (let px = Math.max(x, left); px < Math.min(x + w, left + TILE_PX); px++) {
                heights[(py - y) * w + px - x] = Math.round(source[(py - top) * TILE_PX + px - left] * 256);
            }
        }
    }
    let base = Infinity;
    for (const value of heights) {
        base = Math.min(base, value);
    }
    let step = 0;
    for (const value of heights) {
        for (let a = value - base; a > 0 && step !== 1;) {
            [step, a] = [a, step % a];
        }
    }
    step ||= 1;
    const sha256 = await hashOf(heights);
    return { head: { z, x, y, w, h, base, step, sha256 }, data: packGrid(heights.map((value) => (value - base) / step), w, h) };
}

const CRC = new Uint32Array(256).map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) {
        c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    return c >>> 0;
});

function chunk(type: string, data: Uint8Array): Uint8Array {
    const out = new Uint8Array(data.length + 12);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    out.set([...type].map((letter) => letter.charCodeAt(0)), 4);
    out.set(data, 8);
    let crc = 0xffffffff;
    for (let i = 4; i < data.length + 8; i++) {
        crc = CRC[(crc ^ out[i]) & 255] ^ (crc >>> 8);
    }
    view.setUint32(data.length + 8, (crc ^ 0xffffffff) >>> 0);
    return out;
}

/** One tile as PNG in terrarium colours, written byte by byte: a canvas could change pixels. */
function pngTile(value: (x: number, y: number) => number): Uint8Array {
    const line = TILE_PX * 3 + 1;
    const raw = new Uint8Array(line * TILE_PX);
    for (let y = 0; y < TILE_PX; y++) {
        const at = y * line;
        // Filter 1: each pixel as the difference to its left neighbour.
        raw[at] = 1;
        let before = [0, 0, 0];
        for (let x = 0; x < TILE_PX; x++) {
            const level = value(x, y) + 32768 * 256;
            const now = [(level >>> 16) & 255, (level >>> 8) & 255, level & 255];
            for (let i = 0; i < 3; i++) {
                raw[at + 1 + x * 3 + i] = now[i] - before[i];
            }
            before = now;
        }
    }
    const header = new Uint8Array(13);
    const view = new DataView(header.buffer);
    view.setUint32(0, TILE_PX);
    view.setUint32(4, TILE_PX);
    header.set([8, 2, 0, 0, 0], 8);
    const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', zlibSync(raw, { level: 6 })), chunk('IEND', new Uint8Array())];
    const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
    let at = 0;
    for (const part of parts) {
        out.set(part, at);
        at += part.length;
    }
    return out;
}

/**
 * Reads a grid also beyond its rectangle, only for drawing: there the edge flattens out, averaged
 * over a stretch as long as the distance. Repeating the edge would draw streaks, a constant a cliff.
 */
function extended(grid: Int32Array, w: number, h: number): (x: number, y: number) => number {
    const sums = (length: number, at: (i: number) => number) => {
        const sum = new Float64Array(length + 1);
        for (let i = 0; i < length; i++) {
            sum[i + 1] = sum[i] + at(i);
        }
        return (middle: number, reach: number) => {
            const from = Math.max(0, Math.min(length - 1, middle) - reach);
            const to = Math.min(length, Math.max(0, middle) + reach + 1);
            return (sum[to] - sum[from]) / (to - from);
        };
    };
    const [left, right] = [0, w - 1].map((x) => sums(h, (y) => grid[y * w + x]));
    const [top, bottom] = [0, h - 1].map((y) => sums(w, (x) => grid[y * w + x]));
    return (x, y) => {
        const dx = Math.max(-x, x - w + 1, 0);
        const dy = Math.max(-y, y - h + 1, 0);
        if (dx === 0 && dy === 0) {
            return grid[y * w + x];
        }
        const reach = Math.max(dx, dy);
        const inX = Math.max(0, Math.min(w - 1, x));
        const inY = Math.max(0, Math.min(h - 1, y));
        return Math.round(((x < 0 ? left : right)(inY, reach) * dx + (y < 0 ? top : bottom)(inX, reach) * dy) / (dx + dy));
    };
}

/**
 * The received heights as map tiles, after checking that they equal the sent ones. Coarser zooms
 * are averaged from them (only drawn when zoomed out). Beyond the rectangle the ground
 * flattens out; `heightReader` gives no heights there.
 */
export async function unpackHeights(head: GridHead, data: Uint8Array): Promise<{ key: string; bytes: Uint8Array }[]> {
    if (head.w * head.h > MAX_CELLS) {
        throw new Error('terrain-too-large');
    }
    let heights = unpackGrid(data, head.w, head.h).map((value) => value * head.step + head.base);
    if (await hashOf(heights) !== head.sha256) {
        throw new Error('terrain-differs');
    }
    let { x, y, w, h } = head;
    const tiles: { key: string; bytes: Uint8Array }[] = [];
    for (let z = head.z; z >= MIN_ZOOM; z--) {
        const read = extended(heights, w, h);
        for (let ty = Math.floor(y / TILE_PX); ty <= Math.floor((y + h - 1) / TILE_PX); ty++) {
            for (let tx = Math.floor(x / TILE_PX); tx <= Math.floor((x + w - 1) / TILE_PX); tx++) {
                const left = tx * TILE_PX - x;
                const top = ty * TILE_PX - y;
                tiles.push({
                    key: tileKey({ z, x: tx, y: ty }),
                    bytes: pngTile((px, py) => read(px + left, py + top)),
                });
            }
        }
        const nx = Math.floor(x / 2);
        const ny = Math.floor(y / 2);
        const nw = Math.floor((x + w - 1) / 2) - nx + 1;
        const nh = Math.floor((y + h - 1) / 2) - ny + 1;
        const half = new Int32Array(nw * nh);
        for (let py = 0; py < nh; py++) {
            for (let px = 0; px < nw; px++) {
                let sum = 0;
                for (let i = 0; i < 4; i++) {
                    const fx = Math.max(0, Math.min(w - 1, (px + nx) * 2 + (i & 1) - x));
                    const fy = Math.max(0, Math.min(h - 1, (py + ny) * 2 + (i >> 1) - y));
                    sum += heights[fy * w + fx];
                }
                half[py * nw + px] = Math.round(sum / 4);
            }
        }
        heights = half;
        [x, y, w, h] = [nx, ny, nw, nh];
    }
    return tiles;
}
