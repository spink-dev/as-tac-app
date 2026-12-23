import { db, kvSet, type LiveLinkRow } from '../storage/db';
import { loadProject } from '../storage/projects';
import type { Project } from '../model/schema';
import { useProject } from '../store/project';
import type { RosterBlock } from './envelope';
import { openRoster, type Bundle, type LivePosition, type Roster } from './bundle';
import { noteReceived } from './guard';

export const RECORD_PREFIX = 'relay:plan:';
/** Older states kept to combine changes made on both sides since then. */
const HISTORY = 6;

export interface HistoryItem {
    signer: string;
    revision: number;
    bytes: Uint8Array;
}

/**
 * What this device knows about a plan that is passed on (kv `relay:plan:<local plan id>`).
 * It outlives the plan, so a deleted and received again plan is still tied to the first key.
 */
export interface RelayRecord {
    projectId: string;
    planId: string;
    remoteId?: string;
    /** `received`: opened for viewing, only ever replaced by newer signed states. */
    role: 'owner' | 'admin' | 'received';
    /** The owner's key, pinned the first time. */
    root: Uint8Array;
    rootName: string;
    pinnedAt: string;
    roster: RosterBlock | null;
    /** The signed state this device holds or last combined with (0 = none yet). */
    revision: number;
    signer: string;
    signedAt: string;
    by: string;
    live?: LivePosition;
    seen: Record<string, number>;
    /** Content hash of `history[0]`; the plan differs from it once somebody edits. */
    hash: string;
    /** Newest first. */
    history: HistoryItem[];
}

export async function readRecord(projectId: string): Promise<RelayRecord | null> {
    return ((await db.kv.get(RECORD_PREFIX + projectId))?.value as RelayRecord | undefined) ?? null;
}

export async function writeRecord(record: RelayRecord): Promise<void> {
    await kvSet(RECORD_PREFIX + record.projectId, record);
    noteReceived(record.projectId, record.role === 'received');
}

/** The owner's current list of admins as far as this device knows. */
export async function rosterOf(record: RelayRecord): Promise<Roster | null> {
    return record.roster ? openRoster(record.root, record.roster).catch(() => null) : null;
}

export function highest(a: Roster | null, b: Roster | null): Roster | null {
    return a && b ? (b.epoch > a.epoch ? b : a) : a ?? b;
}

/** This device's copy of a plan, open or stored. */
export interface LocalPlan {
    projectId: string;
    project: Project;
    open: boolean;
    record: RelayRecord | null;
    link: LiveLinkRow | null;
    /** Position in the live plan, if linked. */
    live: LivePosition | null;
}

export async function localPlan(projectId: string): Promise<LocalPlan | null> {
    const current = useProject.getState().project;
    const open = current?.id === projectId;
    if (!open && !(await db.projects.get(projectId))) {
        return null;
    }
    const project = open ? current : await loadProject(projectId);
    const link = (await db.liveLinks.get(projectId)) ?? null;
    // The stored position may lag behind what the open plan already holds, but never runs ahead.
    const live = link ? { r: link.remoteId, seq: link.lastSeq, q: await db.liveOutbox.where('projectId').equals(projectId).count() } : null;
    return { projectId, project, open, record: await readRecord(projectId), link, live };
}

export async function findRecord(planId: string): Promise<RelayRecord | null> {
    const rows = (await db.kv.where('key').startsWith(RECORD_PREFIX).toArray()).map((row) => row.value as RelayRecord).filter((record) => record.planId === planId);
    for (const record of rows) {
        if (await db.projectIndex.get(record.projectId)) {
            return record;
        }
    }
    return rows[0] ?? null;
}

/** Which local plan something received belongs to: known by relay, joined live, or opened from a file. */
export async function findLocal(planId: string, remoteId?: string): Promise<{ record: RelayRecord | null; local: LocalPlan | null }> {
    const record = await findRecord(planId);
    if (record) {
        return { record, local: await localPlan(record.projectId) };
    }
    const link = remoteId ? await db.liveLinks.where('remoteId').equals(remoteId).first() : undefined;
    const local = await localPlan(link?.projectId ?? planId);
    return { record: local?.record ?? null, local };
}

/** Vector of everything the state behind this record contains. */
export function knownBy(record: RelayRecord): Record<string, number> {
    return record.revision > 0 ? { ...record.seen, [record.signer]: Math.max(record.revision, record.seen[record.signer] ?? 0) } : { ...record.seen };
}

export function mergeSeen(a: Record<string, number>, b: Record<string, number>): Record<string, number> {
    const out = { ...a };
    for (const [id, revision] of Object.entries(b)) {
        out[id] = Math.max(out[id] ?? 0, revision);
    }
    // Bounded; the oldest entries matter least.
    return Object.fromEntries(Object.entries(out).sort((x, y) => y[1] - x[1]).slice(0, 32));
}

export function includes(bundle: Pick<Bundle, 'signer' | 'revision' | 'seen'>, item: { signer: string; revision: number }): boolean {
    return (bundle.signer === item.signer ? bundle.revision : bundle.seen[item.signer] ?? 0) >= item.revision;
}

export function pushHistory(history: HistoryItem[], bundle: Bundle, keep: (item: HistoryItem) => boolean = () => true): HistoryItem[] {
    const item = { signer: bundle.signer ?? '', revision: bundle.revision, bytes: bundle.bytes };
    return [item, ...history.filter((old) => keep(old) && !(old.signer === item.signer && old.revision === item.revision))].slice(0, HISTORY);
}
