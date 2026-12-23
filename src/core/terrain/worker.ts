import type { Bounds } from '../geo/geo';
import { decodeTile } from './decode';
import { derive, type Derived } from './derive';
import { packHeights, unpackHeights, type GridHead } from './grid';
import type { TerrainQuality } from './types';

export type WorkerRequest =
    | { id: number; type: 'decode'; bytes: ArrayBuffer }
    | { id: number; type: 'derive'; bounds: Bounds; quality: TerrainQuality; tiles: { key: string; bytes: ArrayBuffer }[] }
    | { id: number; type: 'pack'; bounds: Bounds; zoom: number; tiles: { key: string; bytes: ArrayBuffer }[] }
    | { id: number; type: 'unpack'; head: GridHead; data: Uint8Array };
export type WorkerReply = { id: number; ok: true; heights?: Float32Array; derived?: Derived; packed?: { head: GridHead; data: Uint8Array }; tiles?: { key: string; bytes: Uint8Array }[] } | { id: number; ok: false; error: string };

const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = async (event: MessageEvent<WorkerRequest>) => {
    const request = event.data;
    try {
        if (request.type === 'decode') {
            const heights = await decodeTile(request.bytes);
            scope.postMessage({ id: request.id, ok: true, heights } satisfies WorkerReply, [heights.buffer as ArrayBuffer]);
            return;
        }
        if (request.type === 'unpack') {
            scope.postMessage({ id: request.id, ok: true, tiles: await unpackHeights(request.head, request.data) } satisfies WorkerReply);
            return;
        }
        const tiles = new Map(request.tiles.map((tile) => [tile.key, tile.bytes]));
        if (request.type === 'pack') {
            const packed = await packHeights(request.bounds, request.zoom, (key) => decodeTile(tiles.get(key) as ArrayBuffer));
            scope.postMessage({ id: request.id, ok: true, packed } satisfies WorkerReply);
            return;
        }
        const derived = await derive(request.bounds, [...tiles.keys()], request.quality, (key) => decodeTile(tiles.get(key) as ArrayBuffer));
        scope.postMessage({ id: request.id, ok: true, derived } satisfies WorkerReply);
    } catch (error) {
        scope.postMessage({ id: request.id, ok: false, error: error instanceof Error ? error.message : 'terrain-decode' } satisfies WorkerReply);
    }
};
