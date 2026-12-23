import Dexie, { type Table } from 'dexie';
import { create } from 'zustand';
import { db, type OutboxRow } from '../storage/db';
import { saveProject } from '../storage/projects';
import { applyOps, entityOf, type DiffCollection, type EntityOp } from '../store/diff';
import { mutate, useProject } from '../store/project';
import { canEdit } from '../actions';
import { duplicateProject } from '../model/factory';
import { FORMAT_VERSION, MAX, ProjectSchema, type Project } from '../model/schema';
import { t } from '../../i18n';
import { validEntity } from '../model/validate';
import { clashParts, getPath, merge3, sameValue, setPath, type FieldClash, type Path } from './merge';
import { trueValue } from './homes';
import { keyOf, toLocal } from './ops';
import type { RemoteCollection } from './types';

/**
 * What live editing would otherwise lose, kept on this device in its own small database: the losing
 * side of every clash and the queues that can no longer be sent. Written before the queue or the
 * plan changes, without a limit, until the user decides; a decision can be taken back for a week.
 */

export interface KeptConflict {
    id: string;
    projectId: string;
    collection: RemoteCollection;
    entityId: string;
    /** Name of the object when it happened. */
    label: string;
    clash: FieldClash;
    /** My whole object: brings it back when it was deleted meanwhile. */
    whole: unknown | null;
    /** Who made the other change, if known. */
    by: string | null;
    createdAt: string;
    formatVersion: number;
    state: 'open' | 'mine' | 'theirs';
    resolvedAt?: string;
    /**
     * What the decision replaced, so it can be taken back. `missing`: the object did not exist.
     * `wrote`: the object as written, when mine was combined with what had been done to it since.
     */
    before?: { missing: boolean; parts: { path: Path; value: unknown }[]; wrote?: unknown };
}

export type ShelfReason = 'demoted' | 'removed' | 'ended' | 'unlinked' | 'rejected';

/** Unsent changes that this device may (or can) not send any more. */
export interface Shelf {
    id: string;
    projectId: string;
    planName: string;
    reason: ShelfReason;
    rows: OutboxRow[];
    createdAt: string;
    /** Objects still to be set back to the server's state (after a demotion). */
    restore?: string[];
    state: 'open' | 'done';
    resolvedAt?: string;
}

class KeepDatabase extends Dexie {
    conflicts!: Table<KeptConflict, string>;
    shelves!: Table<Shelf, string>;

    constructor() {
        super('as-tac-live');
        this.version(1).stores({ conflicts: 'id, projectId, resolvedAt', shelves: 'id, projectId, resolvedAt' });
    }
}

export const keepDb = new KeepDatabase();

/** A decision can be taken back this long. */
export const REVERT_MS = 7 * 24 * 3600 * 1000;

interface KeptState {
    projectId: string | null;
    conflicts: KeptConflict[];
    shelves: Shelf[];
}

export const useKept = create<KeptState>(() => ({ projectId: null, conflicts: [], shelves: [] }));

const byAge = <T extends { createdAt: string; id: string }>(list: T[]) => [...list].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));

/** Show what is kept for a plan (also when it is not live any more). */
export async function openKept(projectId: string | null): Promise<void> {
    if (useKept.getState().projectId !== projectId) {
        useKept.setState({ projectId, conflicts: [], shelves: [] });
    }
    if (!projectId) {
        return;
    }
    const cutoff = new Date(Date.now() - REVERT_MS).toISOString();
    await keepDb.conflicts.where('resolvedAt').below(cutoff).delete();
    await keepDb.shelves.where('resolvedAt').below(cutoff).delete();
    const conflicts = await keepDb.conflicts.where('projectId').equals(projectId).toArray();
    const shelves = await keepDb.shelves.where('projectId').equals(projectId).toArray();
    if (useKept.getState().projectId !== projectId) {
        return;
    }
    // What arrived while reading (and is perhaps not stored yet) stays.
    const merge = <T extends { id: string; createdAt: string }>(stored: T[], shown: T[]) => byAge([...stored.filter((row) => !shown.some((s) => s.id === row.id)), ...shown]);
    useKept.setState((state) => ({ conflicts: merge(conflicts, state.conflicts), shelves: merge(shelves, state.shelves) }));
}

function show(table: 'conflicts' | 'shelves', rows: (KeptConflict | Shelf)[]) {
    useKept.setState((state) => {
        const mine = rows.filter((row) => row.projectId === state.projectId);
        const rest = (state[table] as (KeptConflict | Shelf)[]).filter((row) => !mine.some((m) => m.id === row.id));
        return { [table]: byAge([...rest, ...mine]) } as Partial<KeptState>;
    });
}

/**
 * Store losing values. Resolves once they are on disk — callers wait for it before they drop the
 * queued change. The id is the same when the same clash comes up again (a crash in between), so
 * nothing is listed twice and a decision already made is not reopened.
 */
export async function keepConflicts(rows: KeptConflict[]): Promise<KeptConflict[]> {
    if (rows.length === 0) {
        return [];
    }
    const fresh: KeptConflict[] = [];
    await keepDb.transaction('rw', keepDb.conflicts, async () => {
        for (const row of rows) {
            const known = await keepDb.conflicts.get(row.id);
            if (!known || !sameValue(known.clash, row.clash)) {
                await keepDb.conflicts.put(row);
                fresh.push(row);
            }
        }
    });
    show('conflicts', fresh);
    return fresh;
}

/** A clash found while the user acts (a drop): shown at once, stored right after. */
export function noteConflicts(rows: KeptConflict[]): void {
    show('conflicts', rows);
    void keepDb.conflicts.bulkPut(rows).catch((error) => console.warn('live: clash could not be stored', error));
}

export async function keepShelf(shelf: Shelf): Promise<void> {
    if (shelf.rows.length === 0 && !shelf.restore?.length) {
        return;
    }
    await keepDb.shelves.put(shelf);
    show('shelves', [shelf]);
}

export async function updateShelf(id: string, change: Partial<Shelf>): Promise<void> {
    await keepDb.shelves.update(id, change);
    const shelf = await keepDb.shelves.get(id);
    if (shelf) {
        show('shelves', [shelf]);
    }
}

/** Objects a demoted device still has to set back to the server's state. */
export async function pendingRestores(projectId: string): Promise<Shelf[]> {
    return (await keepDb.shelves.where('projectId').equals(projectId).toArray()).filter((shelf) => shelf.restore?.length);
}

/** Every picture named by something kept here (the picture clean-up must not remove those). */
export async function keptAssetRefs(): Promise<string[]> {
    const text = JSON.stringify([await keepDb.conflicts.toArray(), await keepDb.shelves.toArray()]);
    return [...new Set(text.match(/\b[a-f0-9]{64}\b/g) ?? [])];
}

/* ---- decisions ---- */

function address(conflict: KeptConflict): EntityOp {
    return conflict.collection === 'order'
        ? { collection: conflict.entityId as DiffCollection, entityId: '__order', data: null }
        : { collection: conflict.collection as EntityOp['collection'], entityId: conflict.entityId, data: null };
}

/** The object as it is in the open plan (`undefined`: gone). */
export function currentValue(conflict: KeptConflict, project: Project | null): unknown {
    return project ? trueValue(project.id, keyOf(conflict.collection, conflict.entityId), entityOf(project, address(conflict))) : undefined;
}

function write(conflict: KeptConflict, value: unknown, label: string): boolean {
    const current = currentValue(conflict, useProject.getState().project);
    if (sameValue(current, value)) {
        return true;
    }
    return mutate(label, (draft) => {
        applyOps(draft as Project, [{ ...address(conflict), data: value ?? null }]);
    });
}

async function store(conflict: KeptConflict): Promise<void> {
    show('conflicts', [conflict]);
    await keepDb.conflicts.put(conflict);
}

/** Only meaningful together (see `merge.ts`). */
const TOGETHER = ['corners', 'controlPoints', 'fit'];

/**
 * Mine for a clash over the whole object, when the object is there now: what was done to it since
 * stays, except for the fields I changed. Where that is more than the plan allows (attachments of
 * both), my fields go in one by one and `partly` says that some did not. `null`: nothing to combine.
 */
function overCurrent(conflict: KeptConflict, current: unknown): { next: unknown; partly: boolean } | null {
    const { path, base, mine } = conflict.clash;
    const { collection } = conflict;
    if (path.length > 0 || collection === 'order' || !mine || !current) {
        return null;
    }
    const { merged, clashes } = merge3(base, mine, current, { collection });
    const next = clashes.flatMap(clashParts).reduce<unknown>((value, part) => setPath(value, part.path, part.mine ?? (part.path.length === 0 || isNullable(part.path) ? null : undefined)), merged);
    if (validEntity(collection, next)) {
        return { next, partly: false };
    }
    const wanted = next as Record<string, unknown>;
    const now = current as Record<string, unknown>;
    const keys = [...new Set([...Object.keys(wanted), ...Object.keys(now)])].filter((key) => !sameValue(wanted[key], now[key]));
    const steps = [keys.filter((key) => TOGETHER.includes(key)), ...keys.filter((key) => !TOGETHER.includes(key)).map((key) => [key])].filter((step) => step.length > 0);
    const fitted = steps.reduce<unknown>((value, step) => {
        const more = step.reduce<unknown>((v, key) => setPath(v, [key], wanted[key]), value);
        return validEntity(collection, more) ? more : value;
    }, current);
    return { next: fitted, partly: true };
}

/** `partly`: some of my values did not fit in next to what is there now. */
export type DecisionResult = 'ok' | 'partly' | 'refused' | 'changed';

/**
 * Decide a clash. `mine` writes only the clashing fields into the current object; `theirs` writes
 * nothing (that value applies already).
 */
export async function decide(id: string, side: 'mine' | 'theirs'): Promise<DecisionResult> {
    const { conflicts, projectId } = useKept.getState();
    const conflict = conflicts.find((c) => c.id === id);
    const project = useProject.getState().project;
    if (!conflict || conflict.state !== 'open' || project?.id !== projectId) {
        return 'refused';
    }
    const resolvedAt = new Date().toISOString();
    if (side === 'theirs') {
        await store({ ...conflict, state: 'theirs', resolvedAt, before: undefined });
        return 'ok';
    }
    if (!canEdit()) {
        return 'refused';
    }
    const current = currentValue(conflict, project);
    const missing = current === undefined;
    const parts = clashParts(conflict.clash);
    const combined = missing ? null : overCurrent(conflict, current);
    if (combined?.partly && sameValue(combined.next, current)) {
        return 'refused';
    }
    const before = { missing, parts: missing ? [] : parts.map((part) => ({ path: part.path, value: getPath(current, part.path) })), ...(combined ? { wrote: combined.next } : {}) };
    // Deleted meanwhile: a single field has nothing to go into, so the object comes back whole.
    const next = missing ? conflict.whole : combined ? combined.next : parts.reduce<unknown>((value, part) => setPath(value, part.path, part.mine ?? (part.path.length === 0 || isNullable(part.path) ? null : undefined)), current);
    if (!write(conflict, next, t('live.keepMine'))) {
        return 'refused';
    }
    await store({ ...conflict, state: 'mine', resolvedAt, before });
    return combined?.partly ? 'partly' : 'ok';
}

/** Fields whose «nothing» is stored as `null` (the others are simply absent). */
function isNullable(path: Path): boolean {
    return path.length === 1 && (path[0] === 'areaId' || path[0] === 'event');
}

/** Take a decision back: the clash is open again, and what `mine` had replaced returns. */
export async function revert(id: string): Promise<DecisionResult> {
    const conflict = useKept.getState().conflicts.find((c) => c.id === id);
    if (!conflict || conflict.state === 'open') {
        return 'refused';
    }
    let result: DecisionResult = 'ok';
    if (conflict.state === 'mine' && conflict.before) {
        if (!canEdit()) {
            return 'refused';
        }
        const current = currentValue(conflict, useProject.getState().project);
        const { before } = conflict;
        const mine = clashParts(conflict.clash);
        const untouched = before.wrote ? sameValue(current, before.wrote) : before.missing ? sameValue(current, conflict.whole) : mine.every((part) => sameValue(getPath(current, part.path), part.mine));
        if (!untouched) {
            // Somebody worked on it since: that stays, the clash is only listed again.
            result = 'changed';
        } else {
            const back = before.missing ? null : before.parts.reduce<unknown>((value, part) => setPath(value, part.path, part.value), current);
            if (!write(conflict, back, t('live.reverted'))) {
                return 'refused';
            }
        }
    }
    await store({ ...conflict, state: 'open', resolvedAt: undefined, before: undefined });
    return result;
}

/** Put a set-aside queue away (it can be brought back for a week, too). */
export async function finishShelf(id: string, done = true): Promise<void> {
    await updateShelf(id, done ? { state: 'done', resolvedAt: new Date().toISOString() } : { state: 'open', resolvedAt: undefined });
}

/** The plan with the set-aside changes in it, as a new local plan (not stored yet). */
export async function shelfPlan(shelf: Shelf): Promise<Project> {
    const open = useProject.getState().project;
    const base = open?.id === shelf.projectId ? open : (await db.projects.get(shelf.projectId))?.data;
    if (!base) {
        throw new Error('missing');
    }
    const plan = structuredClone(base) as Project;
    const ops = [...shelf.rows].sort((a, b) => a.order - b.order)
        .map((row) => toLocal({ collection: row.collection as RemoteCollection, entityId: row.entityId, data: row.data })
            ?? (row.data === null && row.collection !== 'meta' && row.collection !== 'order' ? { collection: row.collection as DiffCollection, entityId: row.entityId, data: null } : null))
        .filter((op): op is EntityOp => op !== null);
    applyOps(plan, ops);
    if (!ProjectSchema.safeParse(plan).success) {
        // One layer too many, say: such a copy could not be opened. The list keeps the changes.
        throw new Error('project-invalid');
    }
    const name = t('live.shelfCopyName', { name: shelf.planName });
    return duplicateProject(plan, name.length > MAX.projectName ? t('live.shelfCopyName', { name: shelf.planName.slice(0, MAX.projectName - 24) }) : name);
}

export async function saveShelfAsPlan(shelf: Shelf): Promise<Project> {
    const copy = await shelfPlan(shelf);
    await saveProject(copy);
    return copy;
}

/** One stored row per clashing field, so each can be decided on its own. */
export function conflictRows(input: { projectId: string; collection: RemoteCollection; entityId: string; clashes: FieldClash[]; mine: unknown; label: string; by: string | null; mark: string }): KeptConflict[] {
    const createdAt = new Date().toISOString();
    return input.clashes.map((clash) => ({
        id: [input.projectId, `${input.collection}:${input.entityId}`, input.mark, clash.path.join('.')].join('|'),
        projectId: input.projectId, collection: input.collection, entityId: input.entityId, label: input.label, clash,
        whole: input.mine ?? null, by: input.by, createdAt, formatVersion: FORMAT_VERSION, state: 'open',
    }));
}
