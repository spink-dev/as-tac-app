import { terrarium, type HeightTile } from './sample';
import { TILE_PX } from './tiles';

/** Eight known pixels (lossless PNG): what the browser returns must be exactly `CANARY_RGB`. */
const CANARY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAgAAAABCAIAAABsYngUAAAAIklEQVR4nGNo8DxR/5+RgZHp/7+/jQz/GxoaGE8INiU7AACO4QsNKpCFcAAAAABJRU5ErkJggg==';
const CANARY_RGB = [128, 73, 200, 127, 255, 1, 0, 1, 2, 255, 254, 253, 129, 0, 255, 128, 128, 128, 1, 200, 17, 130, 99, 64];

/** The tiles are lossless WebP (`VP8L`) of exactly 512 × 512; anything else is refused unread. */
export function isElevationWebp(bytes: Uint8Array): boolean {
    const text = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
    if (bytes.length < 26 || text(0) !== 'RIFF' || text(8) !== 'WEBP' || text(12) !== 'VP8L' || bytes[20] !== 0x2f) {
        return false;
    }
    const size = bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24);
    return (size & 0x3fff) + 1 === TILE_PX && ((size >>> 14) & 0x3fff) + 1 === TILE_PX;
}

/** Tiles made on this device from received heights (`grid.ts`): PNG, 512 x 512, 8 bit RGB. */
export function isElevationPng(bytes: Uint8Array): boolean {
    const head = [137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, TILE_PX >> 8, TILE_PX & 255, 0, 0, TILE_PX >> 8, TILE_PX & 255, 8, 2, 0, 0, 0];
    return bytes.length > head.length && head.every((byte, i) => bytes[i] === byte);
}

/** Pixels exactly as stored: no colour conversion, no premultiplied alpha. */
async function pixels(blob: Blob): Promise<ImageData> {
    const bitmap = await createImageBitmap(blob, { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    try {
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context = canvas.getContext('2d', { willReadFrequently: true, colorSpace: 'srgb' });
        if (!context) {
            throw new Error('terrain-decode');
        }
        context.drawImage(bitmap, 0, 0);
        return context.getImageData(0, 0, bitmap.width, bitmap.height, { colorSpace: 'srgb' });
    } finally {
        bitmap.close();
    }
}

let exact: Promise<boolean> | null = null;

/**
 * Some browsers change pixels on purpose (fingerprint protection) or through colour management.
 * One step of red is 256 m, so heights are only offered when known pixels survive untouched.
 */
function readsExactly(): Promise<boolean> {
    exact ??= (async () => {
        const png = Uint8Array.from(atob(CANARY_PNG), (c) => c.charCodeAt(0));
        const { data } = await pixels(new Blob([png], { type: 'image/png' }));
        for (let i = 0; i < 8; i++) {
            if (data[i * 4] !== CANARY_RGB[i * 3] || data[i * 4 + 1] !== CANARY_RGB[i * 3 + 1] || data[i * 4 + 2] !== CANARY_RGB[i * 3 + 2]) {
                return false;
            }
        }
        // Protection that only alters larger canvases: write a known pattern, read it back.
        const size = 64;
        const pattern = new ImageData(size, size);
        for (let i = 0; i < size * size; i++) {
            pattern.data.set([(i * 37) & 255, (i * 91 + 13) & 255, (i * 151 + 7) & 255, 255], i * 4);
        }
        const context = new OffscreenCanvas(size, size).getContext('2d', { willReadFrequently: true });
        context?.putImageData(pattern, 0, 0);
        const back = context?.getImageData(0, 0, size, size).data;
        return back !== undefined && back.every((value, i) => value === pattern.data[i]);
    })();
    return exact;
}

/** Heights from pixels, refusing what no real ground looks like (a flipped red step is a 256 m spike). */
export function heightsFromPixels(data: Uint8ClampedArray | Uint8Array, size = TILE_PX): HeightTile {
    const heights = new Float32Array(size * size);
    for (let i = 0; i < heights.length; i++) {
        const o = i * 4;
        const h = terrarium(data[o], data[o + 1], data[o + 2]);
        if (h < -500 || h > 9000) {
            throw new Error('terrain-decode');
        }
        heights[i] = h;
    }
    for (let i = 1; i < heights.length - 1; i++) {
        const x = i % size;
        if (x > 0 && x < size - 1 && Math.abs(heights[i] - heights[i - 1]) > 200 && Math.abs(heights[i] - heights[i + 1]) > 200) {
            throw new Error('terrain-decode');
        }
    }
    return heights;
}

export async function decodeTile(bytes: ArrayBuffer): Promise<HeightTile> {
    const png = isElevationPng(new Uint8Array(bytes));
    if (!png && !isElevationWebp(new Uint8Array(bytes))) {
        throw new Error('terrain-tile');
    }
    if (typeof OffscreenCanvas === 'undefined' || !(await readsExactly())) {
        throw new Error('terrain-inexact');
    }
    const image = await pixels(new Blob([bytes], { type: png ? 'image/png' : 'image/webp' }));
    return heightsFromPixels(image.data);
}
