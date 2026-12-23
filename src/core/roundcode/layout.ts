/**
 * AS-TAC's own round code. Data sits on rings around the logo, one bit per cell; four round marks
 * give position, size and tilt. Lengths are in cells, the origin is the centre, angles run clockwise
 * from north.
 */
export type RoundLook = 'lines' | 'dots' | 'rays';

export interface RoundFormat {
    name: string;
    /** Radius of the innermost ring and of the outer edge. */
    inner: number;
    outer: number;
}

export const FORMATS: readonly RoundFormat[] = [
    { name: 'S', inner: 7, outer: 22 },
    { name: 'M', inner: 9, outer: 38 },
    { name: 'L', inner: 11, outer: 58 },
    { name: 'XL', inner: 12, outer: 68 },
];
/** Free space around the code. */
export const MARGIN = 2;
/** A mark is a dot (radius 1.5) in a ring (2.5 to 3.5): seen as 1:1:3:1:1 along every line through it. */
export const MARK = 3.5;
const MARK_FREE = 4.6;
/** Share of the bytes used for repair. */
export const PARITY = 0.26;
const MAX_BLOCK = 240;

export interface Cell {
    ring: number;
    index: number;
    /** Cells on this ring. */
    of: number;
    radius: number;
    x: number;
    y: number;
}

export interface RoundLayout {
    format: RoundFormat;
    rays: boolean;
    /** Every usable cell, ring by ring; the first `sync` ones carry a fixed pattern. */
    cells: Cell[];
    sync: number;
    /** Position in `cells` by ring and index, -1 where a mark is. */
    at: Int32Array[];
    marks: readonly [number, number][];
    /** Bytes that carry data and repair, the block sizes and the bytes for content. */
    bytes: number;
    blocks: { length: number; parity: number }[];
    capacity: number;
}

/** Fixed pseudo-random bits: the sync pattern and the mask that keeps dark and light in balance. */
export function noiseBits(count: number, seed: number): Uint8Array {
    let state = seed >>> 0;
    return Uint8Array.from({ length: count }, () => {
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return (state >>> 9) & 1;
    });
}

/** Cells per ring: as many as fit, or for rays the same number over several rings so that lines can run outwards. */
function perRing(rays: boolean, radius: number, previous: number): number {
    const fit = Math.floor(2 * Math.PI * radius);
    if (!rays) {
        return fit;
    }
    return previous && fit < previous * 1.5 ? previous : Math.floor(fit / 8) * 8;
}

const cache = new Map<string, RoundLayout>();
export function layoutOf(format: RoundFormat, look: RoundLook): RoundLayout {
    const rays = look === 'rays';
    const key = `${format.name}${rays}`;
    const known = cache.get(key);
    if (known) {
        return known;
    }
    const reach = format.outer - MARK;
    const marks = [[0, -reach], [reach, 0], [0, reach], [-reach, 0]] as [number, number][];
    const cells: Cell[] = [];
    const at: Int32Array[] = [];
    let of = 0;
    let sync = 0;
    for (let ring = 0; format.inner + ring + 0.5 <= format.outer; ring++) {
        const radius = format.inner + ring;
        of = perRing(rays, radius, of);
        const row = new Int32Array(of).fill(-1);
        for (let index = 0; index < of; index++) {
            const angle = ((index + 0.5) / of) * 2 * Math.PI;
            const x = radius * Math.sin(angle);
            const y = -radius * Math.cos(angle);
            if (marks.every(([mx, my]) => Math.hypot(x - mx, y - my) > MARK_FREE)) {
                row[index] = cells.length;
                cells.push({ ring, index, of, radius, x, y });
            }
        }
        at.push(row);
        sync ||= cells.length;
    }
    const bytes = Math.floor((cells.length - sync) / 8);
    const count = Math.ceil(bytes / MAX_BLOCK);
    const parity = Math.round((bytes * PARITY) / count / 2) * 2;
    const blocks = Array.from({ length: count }, (_, i) => ({ length: Math.floor((bytes + i) / count), parity }));
    // Two bytes of length and four of checksum travel with the content.
    const layout: RoundLayout = { format, rays, cells, sync, at, marks, bytes, blocks, capacity: bytes - count * parity - 6 };
    cache.set(key, layout);
    return layout;
}

export function crc32(bytes: Uint8Array): number {
    let crc = 0xffffffff;
    for (const byte of bytes) {
        crc ^= byte;
        for (let k = 0; k < 8; k++) {
            crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
        }
    }
    return (crc ^ 0xffffffff) >>> 0;
}
