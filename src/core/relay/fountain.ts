/**
 * Fountain code for the animated codes: the payload is cut into K blocks. Frames 0..K-1 carry them
 * as they are, every later frame a random mix of them, endlessly. The receiver needs any K (or one
 * or two more) independent frames, whichever it catches, in any order; there is no way back needed.
 *
 * Frame: 'A' · version · 0 · 0 · id (4) · total length (4) · sequence (4) · block.
 * The message is SHA-256(payload) ‖ payload; `id` is the start of that hash. The hash over the whole
 * payload decides at the end; on a mismatch everything is thrown away and reception starts anew.
 */

/** Largest payload sent by code: at 10 frames/s this takes about a minute without losses. */
export const MAX_PAYLOAD = 256 * 1024;
const HEAD = 16;
const HASH = 32;
const MAGIC = 0x41;
const VERSION = 1;
const MIN_BLOCK = 32;
const MAX_BLOCK = 4096;
const MAX_BLOCKS = 1600;
/** So many well-formed frames of another payload in a row mean the sender changed. */
const SWITCH_AFTER = 3;

async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
    return new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as Uint8Array<ArrayBuffer>));
}

/** mulberry32: statistically good enough that random mixes are independent (xorshift was not). */
function mulberry32(seed: number): () => number {
    let a = Math.imul(seed + 1, 0x9e3779b1) | 0;
    return () => {
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return (t ^ (t >>> 14)) >>> 0;
    };
}

/** Which blocks frame `seq` mixes, as a bit set. */
function maskOf(seq: number, k: number): Uint32Array {
    const mask = new Uint32Array((k + 31) >>> 5);
    if (seq < k) {
        mask[seq >>> 5] = 1 << (seq & 31);
        return mask;
    }
    const random = mulberry32(seq);
    let any = 0;
    for (let i = 0; i < mask.length; i++) {
        mask[i] = random();
        if (i === mask.length - 1 && (k & 31) !== 0) {
            mask[i] &= (1 << (k & 31)) - 1;
        }
        any |= mask[i];
    }
    if (!any) {
        const only = seq % k;
        mask[only >>> 5] = 1 << (only & 31);
    }
    return mask;
}

function has(mask: Uint32Array, i: number): boolean {
    return ((mask[i >>> 5] >>> (i & 31)) & 1) === 1;
}

function xorInto(target: Uint8Array, source: Uint8Array): void {
    for (let i = 0; i < target.length; i++) {
        target[i] ^= source[i];
    }
}

export interface FrameSource {
    /** Number of blocks; 1 means a single still code is enough. */
    blocks: number;
    frame: (seq: number) => Uint8Array;
}

/** `capacity`: bytes that fit one code, header included. */
export async function createFrames(payload: Uint8Array, capacity: number): Promise<FrameSource> {
    if (payload.length === 0 || payload.length > MAX_PAYLOAD) {
        throw new Error('relay-too-large');
    }
    const hash = await sha256(payload);
    const total = HASH + payload.length;
    const size = capacity - HEAD;
    // A payload that fits one code gets a code no larger than needed.
    const block = Math.max(MIN_BLOCK, Math.min(size, total));
    const k = Math.ceil(total / block);
    const padded = new Uint8Array(k * block);
    padded.set(hash);
    padded.set(payload, HASH);
    return {
        blocks: k,
        frame(seq) {
            const out = new Uint8Array(HEAD + block);
            const view = new DataView(out.buffer);
            out[0] = MAGIC;
            out[1] = VERSION;
            out.set(hash.subarray(0, 4), 4);
            view.setUint32(8, total);
            view.setUint32(12, seq);
            const body = out.subarray(HEAD);
            const mask = maskOf(seq, k);
            for (let i = 0; i < k; i++) {
                if (has(mask, i)) {
                    xorInto(body, padded.subarray(i * block, (i + 1) * block));
                }
            }
            return out;
        },
    };
}

interface Header {
    key: string;
    total: number;
    seq: number;
    block: number;
    k: number;
}

/** Everything a stranger's code could claim is checked before anything is allocated for it. */
function readHeader(frame: Uint8Array): Header | null {
    if (frame.length < HEAD + MIN_BLOCK || frame.length > HEAD + MAX_BLOCK || frame[0] !== MAGIC || frame[1] !== VERSION || frame[2] !== 0 || frame[3] !== 0) {
        return null;
    }
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const total = view.getUint32(8);
    const block = frame.length - HEAD;
    const k = Math.ceil(total / block);
    if (total <= HASH || total > HASH + MAX_PAYLOAD || k > MAX_BLOCKS) {
        return null;
    }
    return { key: `${view.getUint32(4)}:${total}:${block}`, total, seq: view.getUint32(12), block, k };
}

/** A frame in our format (a cheap test to tell foreign QR codes from plan codes). */
export function isRelayFrame(frame: Uint8Array): boolean {
    return readHeader(frame) !== null;
}

export type FrameResult =
    /** Not one of our codes. */
    | { state: 'foreign' }
    /** Nothing new (seen before, or it adds no information). */
    | { state: 'idle'; got: number; blocks: number }
    | { state: 'progress'; got: number; blocks: number }
    /** Complete but damaged: everything was discarded, reception starts anew. */
    | { state: 'restart' }
    | { state: 'done'; payload: Uint8Array };

interface Row {
    mask: Uint32Array;
    data: Uint8Array;
}

/** Collects frames (Gaussian elimination as they come in) until the payload is complete and verified. */
export class FrameCollector {
    private header: Header | null = null;
    private rows: (Row | undefined)[] = [];
    private got = 0;
    private seen = new Set<number>();
    private otherKey = '';
    private otherCount = 0;

    reset(): void {
        this.header = null;
        this.rows = [];
        this.got = 0;
        this.seen.clear();
        this.otherKey = '';
        this.otherCount = 0;
    }

    async push(frame: Uint8Array): Promise<FrameResult> {
        const header = readHeader(frame);
        if (!header) {
            return { state: 'foreign' };
        }
        if (this.header && this.header.key !== header.key) {
            this.otherCount = this.otherKey === header.key ? this.otherCount + 1 : 1;
            this.otherKey = header.key;
            if (this.otherCount < SWITCH_AFTER) {
                return { state: 'idle', got: this.got, blocks: this.header.k };
            }
            this.reset();
        }
        if (!this.header) {
            this.header = header;
            this.rows = new Array<Row | undefined>(header.k);
        } else {
            this.otherCount = 0;
        }
        const { k } = header;
        if (this.seen.has(header.seq)) {
            return { state: 'idle', got: this.got, blocks: k };
        }
        // Bounded: a hostile animation cannot fill the memory with sequence numbers.
        if (this.seen.size > k * 20 + 1000) {
            this.reset();
            return { state: 'restart' };
        }
        this.seen.add(header.seq);
        if (!this.reduce(maskOf(header.seq, k), frame.slice(HEAD), k)) {
            return { state: 'idle', got: this.got, blocks: k };
        }
        if (this.got < k) {
            return { state: 'progress', got: this.got, blocks: k };
        }
        const message = this.solve(header);
        this.reset();
        const payload = message.slice(HASH);
        const hash = await sha256(payload);
        return hash.every((byte, i) => byte === message[i]) ? { state: 'done', payload } : { state: 'restart' };
    }

    /** Returns whether the frame added information. */
    private reduce(mask: Uint32Array, data: Uint8Array, k: number): boolean {
        for (let i = 0; i < k; i++) {
            if (!has(mask, i)) {
                continue;
            }
            const row = this.rows[i];
            if (!row) {
                this.rows[i] = { mask, data };
                this.got += 1;
                return true;
            }
            for (let w = i >>> 5; w < mask.length; w++) {
                mask[w] ^= row.mask[w];
            }
            xorInto(data, row.data);
        }
        return false;
    }

    private solve(header: Header): Uint8Array {
        const { k, block, total } = header;
        const out = new Uint8Array(k * block);
        for (let i = k - 1; i >= 0; i--) {
            const { mask, data } = this.rows[i]!;
            for (let j = i + 1; j < k; j++) {
                if (has(mask, j)) {
                    xorInto(data, out.subarray(j * block, (j + 1) * block));
                }
            }
            out.set(data, i * block);
        }
        return out.subarray(0, total);
    }
}
