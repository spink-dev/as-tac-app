import type { Bounds } from '../geo/geo';
import type { Derived } from './derive';
import type { GridHead } from './grid';
import type { TerrainQuality } from './types';
import type { WorkerReply, WorkerRequest } from './worker';

let worker: Worker | null = null;
let nextId = 0;
const waiting = new Map<number, { resolve: (reply: WorkerReply & { ok: true }) => void; reject: (error: Error) => void }>();

function start(): Worker {
    if (worker) {
        return worker;
    }
    const instance = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
    instance.onmessage = (event: MessageEvent<WorkerReply>) => {
        const reply = event.data;
        const entry = waiting.get(reply.id);
        waiting.delete(reply.id);
        if (reply.ok) {
            entry?.resolve(reply);
        } else {
            entry?.reject(new Error(reply.error));
        }
    };
    instance.onerror = () => {
        // The worker file could not load or crashed: fail what waits, start afresh next time.
        for (const entry of waiting.values()) {
            entry.reject(new Error('terrain-worker'));
        }
        waiting.clear();
        instance.terminate();
        if (worker === instance) {
            worker = null;
        }
    };
    worker = instance;
    return instance;
}

type WithoutId<T> = T extends { id: number } ? Omit<T, 'id'> : never;

function ask(request: WithoutId<WorkerRequest>, transfer: Transferable[]): Promise<WorkerReply & { ok: true }> {
    return new Promise((resolve, reject) => {
        const id = ++nextId;
        waiting.set(id, { resolve, reject });
        start().postMessage({ ...request, id }, transfer);
    });
}

/** Heights of one stored tile, decoded off the main thread. `bytes` is handed over (detached). */
export async function decodeInWorker(bytes: ArrayBuffer): Promise<Float32Array> {
    return (await ask({ type: 'decode', bytes }, [bytes])).heights as Float32Array;
}

export async function deriveInWorker(bounds: Bounds, quality: TerrainQuality, tiles: { key: string; bytes: ArrayBuffer }[]): Promise<Derived> {
    return (await ask({ type: 'derive', bounds, quality, tiles }, tiles.map((tile) => tile.bytes))).derived as Derived;
}

export async function packInWorker(bounds: Bounds, zoom: number, tiles: { key: string; bytes: ArrayBuffer }[]): Promise<{ head: GridHead; data: Uint8Array }> {
    return (await ask({ type: 'pack', bounds, zoom, tiles }, tiles.map((tile) => tile.bytes))).packed as { head: GridHead; data: Uint8Array };
}

export async function unpackInWorker(head: GridHead, data: Uint8Array): Promise<{ key: string; bytes: Uint8Array }[]> {
    return (await ask({ type: 'unpack', head, data }, [])).tiles as { key: string; bytes: Uint8Array }[];
}
