import { prepareZXingModule, readBarcodes, type ReaderOptions } from 'zxing-wasm/reader';
import wasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url';
import { splitFrames } from '../../core/relay/pages';
import { decodeRound } from '../../core/roundcode';

/** Finds and reads the code in one camera picture, beside the page. Several of these work at the same time. */
export type ScanRequest = { type: 'picture'; picture: ImageData };
/** `seen`: a round code is there but could not be read. */
export type ScanReply = { type: 'ready' } | { type: 'failed' } | { type: 'result'; frames: Uint8Array[]; seen: boolean };

const OPTIONS: ReaderOptions = { formats: ['QRCode'], tryHarder: true, tryRotate: false, tryInvert: false, maxNumberOfSymbols: 1 };
const scope = self as unknown as { postMessage: (reply: ScanReply) => void; onmessage: ((event: MessageEvent<ScanRequest>) => void) | null };
const LOOKS = ['lines'] as const;
/** After so many pictures without a code of the last kind, both kinds are looked for again. */
const PATIENCE = 3;
let kind: 'round' | 'qr' | null = null;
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

function readRound({ data, width, height }: ImageData): { frames: Uint8Array[]; seen: boolean } {
    const colour = [0, 1, 2].map(() => new Uint8Array(width * height));
    const [red, green, blue] = colour;
    const grey = new Uint8Array(width * height);
    for (let i = 0, at = 0; i < grey.length; i++, at += 4) {
        red[i] = data[at];
        green[i] = data[at + 1];
        blue[i] = data[at + 2];
        grey[i] = (data[at] * 77 + data[at + 1] * 150 + data[at + 2] * 29) >> 8;
    }
    const picture = { data: grey, width, height, colour };
    const { content, seen } = decodeRound(picture, LOOKS);
    return { frames: content ? splitFrames(content) : [], seen };
}

async function scan(picture: ImageData): Promise<{ frames: Uint8Array[]; seen: boolean }> {
    let seen = false;
    if (kind !== 'round') {
        await ready;
        const [code] = await readBarcodes(picture, OPTIONS);
        if (code?.isValid) {
            kind = 'qr';
            missed = 0;
            return { frames: [code.bytes], seen: true };
        }
    }
    if (kind !== 'qr') {
        const round = readRound(picture);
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
