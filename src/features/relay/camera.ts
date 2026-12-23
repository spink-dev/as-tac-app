import { FrameCollector, type FrameResult } from '../../core/relay/fountain';
import type { ScanReply, ScanRequest } from './scan.worker';

export type CameraProblem = 'denied' | 'missing' | 'busy' | 'insecure' | 'scanner';

export interface ScannerEvents {
    onRunning: () => void;
    /** After every picture looked at. */
    onResult: (result: FrameResult | { state: 'nothing'; seen: boolean }) => void;
    /** Whether the whole camera picture is used instead of its middle square. */
    onWide: (wide: boolean) => void;
    onProblem: (problem: CameraProblem) => void;
}

/** Pictures larger than this only cost time; the colour code needs this much (docs/round-code.md). */
const PICTURE = 1080;
/** After so many pictures without a full-screen code only the middle square is looked at again. */
const WIDE_PATIENCE = 12;
/** Readers working side by side: one alone is too slow for the colour code on a slow phone. */
const READERS = Math.max(1, Math.min(3, (navigator.hardwareConcurrency || 2) - 1));

function problemOf(error: unknown): CameraProblem {
    const name = error instanceof DOMException ? error.name : '';
    return name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : name === 'NotFoundError' || name === 'OverconstrainedError' ? 'missing' : 'busy';
}

/**
 * One camera stream and a few workers, each looking at one picture at a time. The camera is off while the
 * page is hidden and comes back with it. Returns the function that ends everything.
 */
export function startScanner(video: HTMLVideoElement, events: ScannerEvents): () => void {
    let ended = false;
    let stream: MediaStream | null = null;
    let opening = false;
    let collecting = Promise.resolve();
    const collector = new FrameCollector();
    let timer = 0;
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    const idle: Worker[] = [];
    const workers = Array.from({ length: READERS }, () => new Worker(new URL('./scan.worker.ts', import.meta.url), { type: 'module' }));

    const release = () => {
        stream?.getTracks().forEach((track) => track.stop());
        stream = null;
        video.srcObject = null;
    };
    const end = () => {
        if (ended) {
            return;
        }
        ended = true;
        window.clearInterval(timer);
        document.removeEventListener('visibilitychange', onVisibility);
        release();
        workers.forEach((worker) => worker.terminate());
    };
    const fail = (problem: CameraProblem) => {
        if (!ended) {
            end();
            events.onProblem(problem);
        }
    };
    const open = async () => {
        if (ended || stream || opening || document.hidden) {
            return;
        }
        opening = true;
        try {
            const next = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } } });
            if (ended || document.hidden) {
                next.getTracks().forEach((track) => track.stop());
                return;
            }
            stream = next;
            // Unplugged, or taken by another app: say so instead of showing a frozen picture.
            next.getVideoTracks()[0]?.addEventListener('ended', () => stream === next && fail('busy'));
            video.srcObject = next;
            await video.play().catch(() => undefined);
            events.onRunning();
        } catch (error) {
            console.warn('relay: camera', error);
            fail(problemOf(error));
        } finally {
            opening = false;
        }
    };
    function onVisibility() {
        if (document.hidden) {
            release();
        } else {
            void open();
        }
    }

    let lastTime = -1;
    let wide = false;
    let without = 0;
    /** For full-screen codes the readers take turns evenly: together they would all read the same picture. */
    let pause = 0;
    let next = 0;
    const started = new Map<Worker, number>();
    const look = () => {
        const side = Math.min(video.videoWidth, video.videoHeight);
        const now = performance.now();
        if (ended || idle.length === 0 || (wide && now < next) || !stream || !context || side === 0 || video.currentTime === lastTime) {
            return;
        }
        lastTime = video.currentTime;
        // What the viewfinder shows: the middle square, or everything.
        const from = wide ? { width: video.videoWidth, height: video.videoHeight } : { width: side, height: side };
        const scale = Math.min(1, PICTURE / side);
        const width = Math.round(from.width * scale);
        const height = Math.round(from.height * scale);
        if (canvas.width !== width || canvas.height !== height) {
            canvas.width = width;
            canvas.height = height;
        }
        context.drawImage(video, (video.videoWidth - from.width) / 2, (video.videoHeight - from.height) / 2, from.width, from.height, 0, 0, width, height);
        const picture = context.getImageData(0, 0, width, height);
        const worker = idle.pop();
        if (!worker) {
            return;
        }
        started.set(worker, now);
        next = now + pause / READERS;
        worker.postMessage({ type: 'picture', picture } satisfies ScanRequest, [picture.data.buffer]);
    };

    /** Parts are put together here, one after the other, whichever reader found them. */
    const collect = async (frames: readonly Uint8Array[]) => {
        let last: FrameResult | null = null;
        for (const frame of frames) {
            if (ended) {
                return;
            }
            const result = await collector.push(frame);
            if (last === null || result.state !== 'idle') {
                last = result;
            }
            if (result.state === 'done' || result.state === 'restart') {
                break;
            }
        }
        if (last && !ended) {
            events.onResult(last);
        }
    };
    for (const worker of workers) {
        worker.onmessage = (event: MessageEvent<ScanReply>) => {
            const reply = event.data;
            if (reply.type === 'failed') {
                fail('scanner');
                return;
            }
            if (ended) {
                return;
            }
            idle.push(worker);
            if (reply.type === 'result') {
                const spent = performance.now() - (started.get(worker) ?? 0);
                pause = wide ? 0.7 * (pause || spent) + 0.3 * spent : 0;
                without = reply.wide ? 0 : without + 1;
                if (wide !== (reply.wide || (wide && without < WIDE_PATIENCE))) {
                    wide = !wide;
                    events.onWide(wide);
                }
                if (reply.frames.length > 0) {
                    collecting = collecting.then(() => collect(reply.frames));
                } else {
                    events.onResult({ state: 'nothing', seen: reply.seen });
                }
            }
            look();
        };
        worker.onerror = () => fail('scanner');
    }
    document.addEventListener('visibilitychange', onVisibility);
    if (!navigator.mediaDevices?.getUserMedia) {
        // Reported after the caller has the end function.
        queueMicrotask(() => fail('insecure'));
    } else {
        void open();
        timer = window.setInterval(look, 20);
    }
    return end;
}
