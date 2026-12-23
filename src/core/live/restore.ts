import type { EntityOp } from '../store/diff';
import { validEntity } from '../model/validate';
import { readFormat } from './format';
import type { HistoryEntry } from './types';

/** The stored version as an edit of this plan, `null` when this app can't use it. */
export function restoreOp(entry: Pick<HistoryEntry, 'collection' | 'entityId'>, data: unknown): EntityOp | null {
    if (entry.collection === 'order' || data === null || data === undefined) {
        return null;
    }
    const incoming = readFormat(entry.collection, data);
    if (!incoming.ok) {
        return null;
    }
    if (entry.collection === 'meta') {
        return validEntity('meta', incoming.data) ? { collection: 'meta', entityId: 'meta', data: incoming.data } : null;
    }
    const sameId = (incoming.data as { id?: unknown }).id === entry.entityId;
    return sameId && validEntity(entry.collection, incoming.data) ? { collection: entry.collection, entityId: entry.entityId, data: incoming.data } : null;
}
