import { prepareZXingModule, readBarcodes, type ReaderOptions } from 'zxing-wasm/reader';
import wasmUrl from 'zxing-wasm/reader/zxing_reader.wasm?url';
import { FrameCollector, type FrameResult } from '../../core/relay/fountain';

/** Finds the code in one camera picture and collects its part; runs beside the page so the picture stays smooth. */
export type ScanRequest = { type: 'picture'; picture: ImageData } | { type: 'reset' };
export type ScanReply = { type: 'ready' } | { type: 'failed' } | { type: 'result'; result: FrameResult | { state: 'nothing' } };

const OPTIONS: ReaderOptions = { formats: ['QRCode'], tryHarder: true, tryRotate: false, tryInvert: false, maxNumberOfSymbols: 1 };
const scope = self as unknown as { postMessage: (reply: ScanReply) => void; onmessage: ((event: MessageEvent<ScanRequest>) => void) | null };
const collector = new FrameCollector();

// The library would fetch its WebAssembly from a CDN; this one ships with the app and works offline.
const ready = prepareZXingModule({
    overrides: { locateFile: (path: string, prefix: string) => (path.endsWith('.wasm') ? wasmUrl : prefix + path) },
    fireImmediately: true,
});
ready.then(() => scope.postMessage({ type: 'ready' }), (error: unknown) => {
    console.warn('relay: scanner could not start', error);
    scope.postMessage({ type: 'failed' });
});

async function scan(picture: ImageData): Promise<FrameResult | { state: 'nothing' }> {
    await ready;
    const [code] = await readBarcodes(picture, OPTIONS);
    return code?.isValid ? collector.push(code.bytes) : { state: 'nothing' };
}

scope.onmessage = (event) => {
    if (event.data.type === 'reset') {
        collector.reset();
        return;
    }
    void scan(event.data.picture).catch((): { state: 'nothing' } => ({ state: 'nothing' })).then((result) => scope.postMessage({ type: 'result', result }));
};
