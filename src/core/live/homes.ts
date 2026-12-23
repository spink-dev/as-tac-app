import { kvGet, kvSet } from '../storage/db';
import { ORDER_ID, setStandInSink, type DiffCollection, type EntityOp, type StandIn } from '../store/diff';
import type { Project } from '../model/schema';
import { keyOf } from './ops';

/**
 * Elements and drawings whose layer is not here (not arrived yet, or removed by a partner who did not
 * know them). The plan format needs an existing layer, so they are shown on a stand-in. One rule: a
 * layer nobody chose never leaves this device. The only place that picks a stand-in is
 * `repairReferences`; it reports here, and `outgoing` puts the real layer back into every row sent.
 */

export interface Home {
    /** The layer the object belongs to. */
    layerId: string;
    /** The layer it is shown on until that one is here. */
    standIn: string;
}

type Layered = { id: string; layerId?: string };

export const homesKey = (projectId: string) => `live:h:${projectId}`;

const isLayered = (collection: string) => collection === 'elements' || collection === 'drawings';
const layerOf = (value: unknown) => (value as Layered | null | undefined)?.layerId;

function find(plan: Project, key: string): Layered | undefined {
    const at = key.indexOf(':');
    const collection = key.slice(0, at);
    return isLayered(collection) ? (plan[collection as 'elements' | 'drawings'] as Layered[]).find((item) => item.id === key.slice(at + 1)) : undefined;
}

/** Objects of a joined plan that are on a stand-in from the start; stored with the plan by `storeHomes`. */
const joined = new WeakMap<Project, Record<string, Home>>();

export function noteJoined(project: Project, ops: EntityOp[]): void {
    const homes: Record<string, Home> = {};
    const layers = new Set(project.layers.map((layer) => layer.id));
    const shown = new Map([...project.elements, ...project.drawings].map((item) => [item.id, item.layerId]));
    for (const op of ops) {
        const layerId = isLayered(op.collection) && op.entityId !== ORDER_ID ? layerOf(op.data) : undefined;
        const standIn = shown.get(op.entityId);
        if (layerId && standIn && !layers.has(layerId)) {
            homes[keyOf(op.collection, op.entityId)] = { layerId, standIn };
        }
    }
    joined.set(project, homes);
}

/** After storing a plan built by `projectFromEntities`, under the id it was stored with. */
export async function storeHomes(project: Project): Promise<void> {
    await kvSet(homesKey(project.id), joined.get(project) ?? {});
}

let active: Homes | null = null;

/** An object of the open plan as everybody else sees it. */
export function trueValue<T>(projectId: string, key: string, value: T): T {
    return active?.projectId === projectId ? active.homeward(key, value) : value;
}

export class Homes {
    private readonly away = new Map<string, Home>();
    /** Gone to their layer, but the plan with that may not be stored yet. */
    private readonly left = new Map<string, Home>();
    /** Left a stand-in in this session: an undo may put them back on it. */
    private readonly former = new Map<string, Home>();
    /** Reported by the repair; true once the change it belongs to is in the plan. */
    private reports: StandIn[] = [];

    constructor(readonly projectId: string, private readonly changed: () => void) {}

    async open(plan: Project | null): Promise<void> {
        for (const [key, home] of Object.entries(await kvGet<Record<string, Home>>(homesKey(this.projectId), {}))) {
            // Moved on or gone since: nothing left to wait for.
            if (plan?.id === this.projectId && find(plan, key)?.layerId === home.standIn) {
                this.away.set(key, home);
            }
        }
        active = this;
        setStandInSink((report) => {
            if (report.projectId !== this.projectId) {
                return;
            }
            if (this.reports.length === 0) {
                // A change is made and announced in one go; what is left was a copy or was refused.
                queueMicrotask(() => {
                    this.reports = [];
                });
            }
            this.reports.push(report);
        });
    }

    close(): void {
        if (active === this) {
            active = null;
            setStandInSink(null);
        }
    }

    private write(): Promise<void> {
        return kvSet(homesKey(this.projectId), Object.fromEntries([...this.left, ...this.away])).catch((error) => console.warn('live: missing layers could not be noted', error));
    }

    /** Called before the plan is stored; the result afterwards, once what had left is safely in it. */
    saving(): () => Promise<void> {
        const left = [...this.left];
        return async () => {
            if (left.length > 0) {
                left.forEach(([key, home]) => this.left.get(key) === home && this.left.delete(key));
                await this.write();
            }
        };
    }

    private set(key: string, home: Home): void {
        this.away.set(key, home);
        this.former.delete(key);
        void this.write();
    }

    private leave(key: string): void {
        const home = this.away.get(key);
        if (home) {
            this.away.delete(key);
            this.left.set(key, home);
            this.former.set(key, home);
            this.changed();
        }
    }

    homeward<T>(key: string, data: T): T {
        const home = this.away.get(key);
        return home && data && layerOf(data) === home.standIn ? { ...data, layerId: home.layerId } : data;
    }

    private note(key: string, lost: string, standIn: string): void {
        const old = this.away.get(key);
        // The stand-in itself is gone: another one, for the same layer.
        this.set(key, { layerId: old?.standIn === lost ? old.layerId : lost, standIn });
    }

    /** The plan changed: what the repair moved in this change is on a stand-in now. */
    settle(prev: Project, next: Project): void {
        const reports = this.reports;
        this.reports = [];
        for (const { collection, entityId, layerId, standIn } of reports) {
            const key = keyOf(collection, entityId);
            const item = find(next, key);
            if (item?.layerId === standIn && item !== find(prev, key)) {
                this.note(key, layerId, standIn);
            }
        }
    }

    /**
     * A row about to be queued: with the layer everybody should have. `undo`: the change came from
     * undo or redo, which know nothing of stand-ins. `gone`: layers removed in the same change.
     */
    outgoing(key: string, before: unknown, data: unknown, undo: boolean, gone: Set<string>): unknown {
        const away = this.away.get(key);
        const home = away ?? this.former.get(key);
        const layerId = layerOf(data);
        if (!home || !data || !layerId) {
            return data;
        }
        const was = layerOf(before);
        if (layerId !== home.standIn) {
            if (away && was === away.standIn && gone.has(was)) {
                // Not moved, only its stand-in was removed.
                this.set(key, { layerId: away.layerId, standIn: layerId });
                return { ...data, layerId: away.layerId };
            }
            this.leave(key);
            return data;
        }
        if (before && was !== home.standIn && !undo) {
            // Put there on purpose.
            this.leave(key);
            this.former.delete(key);
            return data;
        }
        if (!away) {
            if (!undo) {
                return data;
            }
            this.set(key, home);
        }
        return { ...data, layerId: home.layerId };
    }

    /**
     * Before server state is applied: objects waiting for one of the layers it brings go there, and
     * those it puts somewhere itself wait no more. `done` once it was applied.
     */
    arriving(plan: Project, ops: EntityOp[]): { ops: EntityOp[]; done: () => void } {
        const layers = new Set(plan.layers.map((layer) => layer.id));
        for (const op of ops) {
            if (op.collection === 'layers' && op.entityId !== ORDER_ID) {
                if (op.data === null) {
                    layers.delete(op.entityId);
                } else {
                    layers.add(op.entityId);
                }
            }
        }
        const named = new Map(ops.filter((op) => isLayered(op.collection) && op.entityId !== ORDER_ID).map((op) => [keyOf(op.collection, op.entityId), layerOf(op.data)]));
        const gone = [...this.away.keys()].filter((key) => named.has(key) && (!named.get(key) || layers.has(named.get(key)!)));
        const back: EntityOp[] = [];
        for (const [key, home] of this.away) {
            if (!named.has(key) && layers.has(home.layerId)) {
                const item = find(plan, key);
                if (item?.layerId === home.standIn) {
                    back.push({ collection: key.slice(0, key.indexOf(':')) as DiffCollection, entityId: item.id, data: { ...item, layerId: home.layerId } });
                }
                gone.push(key);
            }
        }
        return {
            ops: [...ops, ...back],
            done: () => {
                gone.forEach((key) => this.leave(key));
                for (const [key, home] of this.former) {
                    // A partner put it on that very layer on purpose: an undo must leave it there.
                    if (named.get(key) === home.standIn) {
                        this.former.delete(key);
                    }
                }
            },
        };
    }

    /** Server state that changed nothing here: an object already on the very layer that stands in. */
    unchanged(plan: Project, op: EntityOp): EntityOp {
        const layerId = isLayered(op.collection) && op.entityId !== ORDER_ID ? layerOf(op.data) : undefined;
        if (!layerId || plan.layers.some((layer) => layer.id === layerId)) {
            return op;
        }
        const key = keyOf(op.collection, op.entityId);
        const standIn = find(plan, key)?.layerId;
        if (!standIn) {
            return op;
        }
        if (this.away.get(key)?.layerId !== layerId) {
            this.note(key, layerId, standIn);
        }
        return { ...op, data: { ...(op.data as object), layerId: standIn } };
    }

    /** Objects on a stand-in although their layer is here (an undo put them there). */
    misplaced(plan: Project): EntityOp[] {
        return this.away.size === 0 ? [] : this.arriving(plan, []).ops;
    }
}
