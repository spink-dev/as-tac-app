import type { Bounds } from '../geo/geo';
import { decodeTile } from './decode';
import { derive, type Derived } from './derive';
import type { TerrainQuality } from './types';

export type WorkerRequest =
    | { id: number; type: 'decode'; bytes: ArrayBuffer }
    | { id: number; type: 'derive'; bounds: Bounds; quality: TerrainQuality; tiles: { key: string; bytes: ArrayBuffer }[] };
export type WorkerReply = { id: number; ok: true; heights?: Float32Array; derived?: Derived } | { id: number; ok: false; error: string };

const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = async (event: MessageEvent<WorkerRequest>) => {
    const request = event.data;
    try {
        if (request.type === 'decode') {
            const heights = await decodeTile(request.bytes);
            scope.postMessage({ id: request.id, ok: true, heights } satisfies WorkerReply, [heights.buffer as ArrayBuffer]);
            return;
        }
        const tiles = new Map(request.tiles.map((tile) => [tile.key, tile.bytes]));
        const derived = await derive(request.bounds, [...tiles.keys()], request.quality, (key) => decodeTile(tiles.get(key) as ArrayBuffer));
        scope.postMessage({ id: request.id, ok: true, derived } satisfies WorkerReply);
    } catch (error) {
        scope.postMessage({ id: request.id, ok: false, error: error instanceof Error ? error.message : 'terrain-decode' } satisfies WorkerReply);
    }
};
