import { ORDER_ID, type DiffCollection, type EntityOp } from '../store/diff';
import { SYNCED_COLLECTIONS } from '../model/schema';
import { validEntity } from '../model/validate';
import { t } from '../../i18n';
import type { PushOp, RemoteCollection } from './types';

/** Translation between plan operations (store/diff) and what travels to the server. */

export const keyOf = (collection: string, entityId: string) => `${collection}:${entityId}`;

export function toRemote(op: EntityOp): Omit<PushOp, 'base'> {
    if (op.collection === 'meta') {
        return { collection: 'meta', entityId: 'meta', data: op.data };
    }
    if (op.entityId === ORDER_ID) {
        return { collection: 'order', entityId: op.collection, data: op.data };
    }
    return { collection: op.collection as RemoteCollection, entityId: op.entityId, data: op.data };
}

export function toLocal(entity: { collection: RemoteCollection; entityId: string; data: unknown | null }): EntityOp | null {
    if (entity.collection === 'meta') {
        return entity.data ? { collection: 'meta', entityId: 'meta', data: entity.data } : null;
    }
    if (entity.collection === 'order') {
        const collection = entity.entityId as DiffCollection;
        return (SYNCED_COLLECTIONS as readonly string[]).includes(collection) && Array.isArray(entity.data) ? { collection, entityId: ORDER_ID, data: entity.data } : null;
    }
    // The entity's own id must be the key it travels under (else duplicates would break the plan).
    if (entity.data !== null && (!validEntity(entity.collection, entity.data) || (entity.data as { id?: unknown }).id !== entity.entityId)) {
        console.warn('live: ignoring invalid entity', entity.collection, entity.entityId);
        return null;
    }
    return { collection: entity.collection, entityId: entity.entityId, data: entity.data };
}

export function labelFor(collection: RemoteCollection, data: unknown): string {
    const value = data as { label?: string; name?: string; text?: string } | null;
    return value?.label || value?.name || value?.text || t(`live.kind.${collection}`);
}
