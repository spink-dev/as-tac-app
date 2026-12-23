import type { FrameResult } from '../../core/relay/fountain';
import type { ScanReply, ScanRequest } from './scan.worker';

export type CameraProblem = 'denied' | 'missing' | 'busy' | 'insecure' | 'scanner';

export interface ScannerEvents {
    onRunning: () => void;
    /** After every picture looked at. */
    onResult: (result: FrameResult | { state: 'nothing' }) => void;
    onProblem: (problem: CameraProblem) => void;
}

/** Pictures larger than this only cost time; a code filling the frame has several pixels per dot. */
const PICTURE = 800;

function problemOf(error: unknown): CameraProblem {
    const name = error instanceof DOMException ? error.name : '';
    return name === 'NotAllowedError' || name === 'SecurityError' ? 'denied' : name === 'NotFoundError' || name === 'OverconstrainedError' ? 'missing' : 'busy';
}

/**
 * One camera stream and one worker, looking at one picture at a time. The camera is off while the
 * page is hidden and comes back with it. Returns the function that ends everything.
 */
export function startScanner(video: HTMLVideoElement, events: ScannerEvents): () => void {
    let ended = false;
    let stream: MediaStream | null = null;
    let opening = false;
    let ready = false;
    let busy = false;
    let timer = 0;
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { willReadFrequently: true });
    const worker = new Worker(new URL('./scan.worker.ts', import.meta.url), { type: 'module' });
    const post = (request: ScanRequest, transfer: Transferable[] = []) => worker.postMessage(request, transfer);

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
        worker.terminate();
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
    const look = () => {
        const side = Math.min(video.videoWidth, video.videoHeight);
        if (ended || busy || !ready || !stream || !context || side === 0 || video.currentTime === lastTime) {
            return;
        }
        lastTime = video.currentTime;
        const size = Math.min(PICTURE, side);
        if (canvas.width !== size) {
            canvas.width = size;
            canvas.height = size;
        }
        // The square the viewfinder shows.
        context.drawImage(video, (video.videoWidth - side) / 2, (video.videoHeight - side) / 2, side, side, 0, 0, size, size);
        const picture = context.getImageData(0, 0, size, size);
        busy = true;
        post({ type: 'picture', picture }, [picture.data.buffer]);
    };

    worker.onmessage = (event: MessageEvent<ScanReply>) => {
        const reply = event.data;
        if (reply.type === 'ready') {
            ready = true;
        } else if (reply.type === 'failed') {
            fail('scanner');
        } else if (!ended) {
            busy = false;
            events.onResult(reply.result);
            look();
        }
    };
    worker.onerror = () => fail('scanner');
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
