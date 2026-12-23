import { prepareZXingModule, readBarcodes, type ReaderOptions } from 'zxing-wasm/reader';
import wasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url';
import { splitFrames } from '../../core/relay/pages';
import type { GreyPicture } from '../../core/roundcode/decode';
import { decodeRound } from '../../core/roundcode';
import { decodeWall } from '../../core/screencode';

/** Finds and reads the code in one camera picture, beside the page. Several of these work at the same time. */
export type ScanRequest = { type: 'picture'; picture: ImageData };
/** `seen`: a code of our own is there but could not be read. `wide`: it covers a whole screen, so the whole camera picture is of use. */
export type ScanReply = { type: 'ready' } | { type: 'failed' } | { type: 'result'; frames: Uint8Array[]; seen: boolean; wide?: boolean };

const OPTIONS: ReaderOptions = { formats: ['QRCode'], tryHarder: true, tryRotate: false, tryInvert: false, maxNumberOfSymbols: 1 };
const scope = self as unknown as { postMessage: (reply: ScanReply) => void; onmessage: ((event: MessageEvent<ScanRequest>) => void) | null };
const LOOKS = ['lines'] as const;
/** After so many pictures without a code of the last kind, all kinds are looked for again. */
const PATIENCE = 3;
let kind: 'round' | 'qr' | 'wall' | null = null;
let missed = 0;

// The library would fetch its WebAssembly from a CDN; this one ships with the app and works offline.
const ready = prepareZXingModule({
    overrides: { locateFile: (path: string, prefix: string) => (path.endsWith('.wasm') ? wasmUrl : prefix + path) },
    fireImmediately: true,
});
ready.then(() => scope.postMessage({ type: 'ready' }), (error: unknown) => {
    console.warn('relay: scanner could not start', error);
    scope.postMessage({ type: 'failed' });
});

type Found = { frames: Uint8Array[]; seen: boolean; wide?: boolean };

function split({ data, width, height }: ImageData): GreyPicture {
    const colour = [0, 1, 2].map(() => new Uint8Array(width * height));
    const [red, green, blue] = colour;
    const grey = new Uint8Array(width * height);
    for (let i = 0, at = 0; i < grey.length; i++, at += 4) {
        red[i] = data[at];
        green[i] = data[at + 1];
        blue[i] = data[at + 2];
        grey[i] = (data[at] * 77 + data[at + 1] * 150 + data[at + 2] * 29) >> 8;
    }
    return { data: grey, width, height, colour };
}

function readRound(picture: GreyPicture): Found {
    const { content, seen } = decodeRound(picture, LOOKS);
    return { frames: content ? splitFrames(content) : [], seen };
}

async function scan(picture: ImageData): Promise<Found> {
    let seen = false;
    if (kind === null || kind === 'qr') {
        await ready;
        const [code] = await readBarcodes(picture, OPTIONS);
        if (code?.isValid) {
            kind = 'qr';
            missed = 0;
            return { frames: [code.bytes], seen: true };
        }
    }
    if (kind !== 'qr') {
        const own = split(picture);
        if (kind !== 'round') {
            const wall = decodeWall(own, kind === 'wall' ? 3 : 1);
            if (wall.seen > 1 || wall.frames.length > 0) {
                kind = 'wall';
                missed = 0;
                return { frames: wall.frames, seen: true, wide: true };
            }
        }
        const round = kind === 'wall' ? { frames: [], seen: false } : readRound(own);
        if (round.frames.length > 0) {
            kind = 'round';
            missed = 0;
            return round;
        }
        seen = round.seen;
    }
    missed += 1;
    if (missed > PATIENCE) {
        kind = null;
    }
    return { frames: [], seen };
}

scope.onmessage = (event) => {
    void scan(event.data.picture).catch(() => ({ frames: [], seen: false })).then((result) => scope.postMessage({ type: 'result', ...result }));
};
