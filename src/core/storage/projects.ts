import { create } from 'zustand';
import { db, type BackupRow, type KvRow, type LiveLinkRow, type OutboxRow, type ProjectIndexRow, type ProjectRow } from './db';
import { FORMAT_VERSION, ProjectSchema, type Project } from '../model/schema';
import { migrateProject, versionOf } from '../model/migrations';
import { APP_VERSION } from '../../version';
import { onProjectChange, useProject } from '../store/project';
import { duplicateProject, uid } from '../model/factory';
import { MAX } from '../model/schema';
import { toast } from '../store/ui';
import { t } from '../../i18n';
import { useLive } from '../live/state';
import { applyOps, entityOf, HISTORY_COLLECTIONS, type EntityOp } from '../store/diff';
import { clearJournal, dropJournal, holdTabLock, openTabs, readJournal, TAB_ID, withReplayLock, writeJournal, type JournalEntry } from './journal';
import { repairProject, type Repaired } from './repair';
import { ownTracksDb, takeOwnTracks, type OwnTrack } from './ownTracks';

export type SaveState = 'idle' | 'saving' | 'saved' | 'error';

interface SaveStatus {
    state: SaveState;
    error?: string;
    /** Saving failed and has not worked since (stays true while a retry runs, so a banner doesn't flicker). */
    failing: boolean;
    /** This window's edits go to a copy, because another window or a newer app changed the plan. */
    copy: { id: string; name: string; reason: 'other-window' | 'newer' } | null;
}

export const useSaveState = create<SaveStatus>(() => ({ state: 'idle', failing: false, copy: null }));

/** Identifies one write of a plan. Rows of older versions have no `rev`: their save time stands in. */
export function revisionOf(row: ProjectIndexRow): string {
    return row.rev ?? `t:${row.updatedAt}`;
}

/** The stored revision a plan object was read from or written as. */
const revisions = new WeakMap<Project, string>();

function canonical(value: unknown): string {
    return JSON.stringify(value, (_key, v) => (v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)))
        : v)) ?? '';
}

export function sameContent(a: unknown, b: unknown): boolean {
    return a === b || canonical(a) === canonical(b);
}

function indexRow(project: Project, live = false): ProjectIndexRow {
    return {
        id: project.id,
        name: project.name,
        updatedAt: project.updatedAt,
        areaId: project.areaId,
        elementCount: project.elements.length,
        eventLabel: project.event ? `${project.event.eventId}` : undefined,
        live,
        formatVersion: project.formatVersion,
        rev: uid(),
    };
}

/**
 * Store a plan. A stored record written by a newer app is never replaced: the save fails with
 * 'newer' (autosave then keeps this tab's edits as a copy, see `write`). Replacing a record of an
 * older format keeps that original as a backup first (also when no migration wrote one).
 *
 * The stored format is read from the small index row, which every writer (this and later versions)
 * updates in the same transaction as the plan; index rows of 1.0.0-alpha.1 have none (= format 1).
 * So an autosave does not read the whole stored plan back each time.
 */
export async function saveProject(project: Project, current: number = FORMAT_VERSION): Promise<void> {
    await store(project, current);
}

/**
 * `expected`: the revisions the caller's plan is based on. Any other stored revision means somebody
 * else saved in between: the save fails with 'changed' and leaves the record alone, unless it
 * already holds the same content. Compared inside the transaction, so two windows can't both win.
 */
async function store(project: Project, current: number, expected?: readonly string[], rev = uid()): Promise<string> {
    const live = Boolean(await db.liveLinks.get(project.id));
    const written = await db.transaction('rw', db.projects, db.projectIndex, db.backups, async () => {
        const index = await db.projectIndex.get(project.id);
        if (expected && index && !expected.includes(revisionOf(index)) && (index.formatVersion ?? 1) <= current) {
            if (sameContent((await db.projects.get(project.id))?.data, project)) {
                return revisionOf(index);
            }
            throw new Error('changed');
        }
        // Without an index row (should not happen) the record itself tells its format.
        const stored = index ? index.formatVersion ?? 1 : await db.projects.get(project.id).then((row) => (row ? versionOf(row.data) || 1 : null));
        if (stored !== null && stored > current) {
            throw new Error('newer');
        }
        if (stored !== null && stored < current) {
            const existing = await db.projects.get(project.id);
            const version = versionOf(existing?.data);
            if (existing && version > current) {
                throw new Error('newer');
            }
            const key = `${project.id}@${version}`;
            if (existing && version < current && !(await db.backups.get(key))) {
                await db.backups.put({ id: key, projectId: project.id, formatVersion: version, appVersion: APP_VERSION, createdAt: new Date().toISOString(), data: existing.data });
            }
        }
        await db.projects.put({ id: project.id, data: project });
        await db.projectIndex.put({ ...indexRow(project, live), rev });
        return rev;
    });
    revisions.set(project, written);
    if (opened && savedAs(opened.id) === project.id) {
        opened.base = written;
    }
    announce({ type: 'saved', id: project.id, rev: written });
    return written;
}

export async function listProjects(): Promise<ProjectIndexRow[]> {
    await replayJournal();
    return db.projectIndex.orderBy('updatedAt').reverse().toArray();
}

/**
 * A stored plan in the current format. An older record is migrated: its original goes to
 * `backups`, the migrated plan is written back. A record from a newer app is refused ('newer')
 * and left untouched, so going back to that version loses nothing.
 */
/** How stored plans are read: current format, its migration and its validation (tests pass a future format). */
export interface StoredFormat {
    current: number;
    migrate: (input: unknown) => Project;
    parse: (input: unknown) => Project | null;
}

export const STORED_FORMAT: StoredFormat = {
    current: FORMAT_VERSION,
    migrate: migrateProject,
    parse: (input) => {
        const parsed = ProjectSchema.safeParse(input);
        if (!parsed.success) {
            console.warn('stored project failed validation', parsed.error.issues.slice(0, 5));
            return null;
        }
        return parsed.data as Project;
    },
};

export async function loadProject(id: string): Promise<Project> {
    await replayJournal();
    return loadStored(id, STORED_FORMAT);
}

/**
 * A stored plan in the current format. An older record is migrated: its original goes to
 * `backups` (never overwritten), the migrated plan is written back — unless the record changed in
 * the meantime or storage refuses, then the migrated plan opens unsaved and the original stays.
 * A record from a newer app is refused ('newer') and left untouched.
 */
export async function loadStored(id: string, format: StoredFormat): Promise<Project> {
    const [row, index] = await db.transaction('r', db.projects, db.projectIndex, () => Promise.all([db.projects.get(id), db.projectIndex.get(id)]));
    if (!row) {
        throw new Error('missing');
    }
    const version = versionOf(row.data);
    if (version > format.current) {
        throw new Error('newer');
    }
    if (version === format.current) {
        const project = format.parse(row.data);
        if (!project) {
            throw new Error('invalid');
        }
        if (index) {
            revisions.set(project, revisionOf(index));
        }
        return project;
    }
    let project: Project;
    try {
        project = format.migrate(row.data);
    } catch (error) {
        console.warn('stored project could not be migrated', error);
        throw new Error('invalid');
    }
    let written: string | null = null;
    try {
        await db.transaction('rw', db.projects, db.projectIndex, db.backups, async () => {
            const current = await db.projects.get(id);
            if (!current || versionOf(current.data) !== version) {
                // Written by someone else since it was read: leave it to them.
                return;
            }
            const key = `${id}@${version}`;
            if (!(await db.backups.get(key))) {
                await db.backups.put({ id: key, projectId: id, formatVersion: version, appVersion: APP_VERSION, createdAt: new Date().toISOString(), data: current.data });
            }
            await db.projects.put({ id, data: project });
            const before = await db.projectIndex.get(id);
            const next = { ...indexRow(project, Boolean(before?.live)), updatedAt: before?.updatedAt ?? project.updatedAt };
            await db.projectIndex.put(next);
            written = revisionOf(next);
        });
    } catch (error) {
        // E.g. storage full after an update: open the migrated plan anyway; the original stays as it was.
        console.warn('migrated project could not be written back', error);
    }
    const revision = written ?? (index ? revisionOf(index) : null);
    if (revision) {
        revisions.set(project, revision);
    }
    return project;
}

/** Plans with a backup from before a format migration. */
export async function plansWithBackup(): Promise<Set<string>> {
    const keys = await db.backups.toCollection().primaryKeys();
    return new Set(keys.map((key) => String(key).replace(/@\d+$/, '')));
}

/**
 * The plan as it was before its last format migration, migrated again by this version and stored as
 * a new plan (the current one stays). Useful when a migration got something wrong and a later version fixed it.
 */
export async function restoreBackup(projectId: string): Promise<Project> {
    const rows = await db.backups.where('projectId').equals(projectId).toArray();
    const latest = rows.sort((a, b) => b.formatVersion - a.formatVersion)[0];
    if (!latest) {
        throw new Error('missing');
    }
    const restored = migrateProject(latest.data);
    const copy = duplicateProject(restored, t('library.backupName', { name: restored.name.slice(0, MAX.projectName - 20) }));
    await saveProject(copy);
    return copy;
}

/** Drop migration backups older than 60 days. */
export async function pruneBackups(now = Date.now()): Promise<void> {
    const cutoff = new Date(now - 60 * 24 * 3600 * 1000).toISOString();
    await db.backups.where('createdAt').below(cutoff).delete();
}

/** Everything removed with a plan, so the deletion can be undone exactly (also for plans this app can't open). */
export interface DeletedPlan {
    project?: ProjectRow;
    index?: ProjectIndexRow;
    link?: LiveLinkRow;
    outbox: OutboxRow[];
    versions?: KvRow;
    /** Live list orders and queued changes set aside (kv `live:o:…`, `live:stuck:…`). */
    liveKv?: KvRow[];
    backups: BackupRow[];
    /** Own paths kept outside the plan. */
    ownTracks?: OwnTrack[];
}

/** Pictures of plans deleted while this page is open: undo may still bring those plans back. */
const heldHashes = new Set<string>();

export function heldPictures(): ReadonlySet<string> {
    return heldHashes;
}

export async function deleteProject(id: string): Promise<DeletedPlan> {
    const removed = await removeRows(id);
    // A database of its own: if it can't be read, the plan is deleted all the same.
    removed.ownTracks = await takeOwnTracks(id).catch((error: unknown) => {
        console.warn('own paths of the plan not deleted', error);
        return [];
    });
    for (const hash of JSON.stringify(removed).match(/[a-f0-9]{64}/g) ?? []) {
        heldHashes.add(hash);
    }
    clearJournal(id);
    announce({ type: 'deleted', id });
    return removed;
}

function removeRows(id: string): Promise<DeletedPlan> {
    return db.transaction('rw', [db.projects, db.projectIndex, db.liveLinks, db.liveOutbox, db.kv, db.backups], async () => {
        const snapshot: DeletedPlan = {
            project: await db.projects.get(id),
            index: await db.projectIndex.get(id),
            link: await db.liveLinks.get(id),
            outbox: await db.liveOutbox.where('projectId').equals(id).toArray(),
            versions: await db.kv.get(`live:v:${id}`),
            liveKv: [
                ...(await db.kv.where('key').equals(`live:o:${id}`).toArray()),
                ...(await db.kv.where('key').startsWith(`live:stuck:${id}|`).toArray()),
            ],
            backups: await db.backups.where('projectId').equals(id).toArray(),
        };
        await db.projects.delete(id);
        await db.backups.where('projectId').equals(id).delete();
        await db.projectIndex.delete(id);
        await db.liveLinks.delete(id);
        await db.liveOutbox.where('projectId').equals(id).delete();
        await db.kv.delete(`live:v:${id}`);
        await db.kv.delete(`live:o:${id}`);
        await db.kv.where('key').startsWith(`live:stuck:${id}|`).delete();
        return snapshot;
    });
}

/**
 * Undo `deleteProject`: the stored rows come back as they were. A plan another window has saved
 * again since (it was still open there) is the newer state and stays.
 */
export async function restoreDeleted(snapshot: DeletedPlan): Promise<void> {
    await db.transaction('rw', [db.projects, db.projectIndex, db.liveLinks, db.liveOutbox, db.kv, db.backups], async () => {
        const again = snapshot.project && await db.projects.get(snapshot.project.id);
        if (snapshot.project && !again) {
            await db.projects.put(snapshot.project);
        }
        if (snapshot.index && !again) {
            await db.projectIndex.put(snapshot.index);
        }
        if (snapshot.link) {
            await db.liveLinks.put(snapshot.link);
        }
        if (snapshot.versions) {
            await db.kv.put(snapshot.versions);
        }
        await db.kv.bulkPut(snapshot.liveKv ?? []);
        await db.liveOutbox.bulkPut(snapshot.outbox);
        await db.backups.bulkPut(snapshot.backups);
    });
    await ownTracksDb.tracks.bulkPut(snapshot.ownTracks ?? []);
    if (snapshot.index) {
        announce({ type: 'saved', id: snapshot.index.id, rev: revisionOf(snapshot.index) });
    }
}

/** A damaged plan as a new, valid plan; the damaged record stays as it is. */
export async function repairStored(id: string): Promise<Repaired> {
    const row = await db.projects.get(id);
    if (!row) {
        throw new Error('missing');
    }
    const repaired = repairProject(row.data);
    const project = duplicateProject(repaired.project, t('store.repairedName', { name: repaired.project.name.slice(0, MAX.projectName - 20) }));
    await saveProject(project);
    return { ...repaired, project };
}

/** The stored record exactly as it is, as a JSON file. */
export async function exportRaw(id: string): Promise<{ blob: Blob; filename: string }> {
    const row = await db.projects.get(id);
    if (!row) {
        throw new Error('missing');
    }
    return rawFile(row.data);
}

export function rawFile(data: unknown): { blob: Blob; filename: string } {
    const name = (data as { name?: unknown } | null)?.name;
    const base = (typeof name === 'string' ? name : '').normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'plan';
    return { blob: new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' }), filename: `${base}.raw.json` };
}

export async function duplicateStored(id: string, name: string): Promise<Project> {
    const copy = duplicateProject(await loadProject(id), name);
    await saveProject(copy);
    return copy;
}

let timer = 0;
let pending: Project | null = null;
/** The plan being written right now and the revision it will get (the page may go away before it lands). */
let writing: { project: Project; rev: string } | null = null;
/** The open plan and what this window knows to be stored of it. */
let opened: { id: string; at: number; base: string | null; saved: Project } | null = null;
/**
 * Plans whose stored record a newer app or another window changed while open here: this window saves
 * to a copy (id). Forgotten when the plan is opened again.
 */
const copies = new Map<string, string>();

/** The id this window saves the plan under (a copy, when a newer app took the original over). */
export function savedAs(id: string): string {
    return copies.get(id) ?? id;
}

type SavedListener = (project: Project) => void;
const savedListeners = new Set<SavedListener>();

/** A plan was autosaved under its own id (not redirected to a copy): the stored record holds this state. */
export function onProjectSaved(listener: SavedListener): () => void {
    savedListeners.add(listener);
    return () => {
        savedListeners.delete(listener);
    };
}

type CopyListener = (originalId: string, copyId: string) => void;
const copyListeners = new Set<CopyListener>();

/** A plan's saves were redirected to a copy (e.g. a live session must stop syncing the original). */
export function onSavedAsCopy(listener: CopyListener): () => void {
    copyListeners.add(listener);
    return () => {
        copyListeners.delete(listener);
    };
}

function target(project: Project): Project {
    const copy = copies.get(project.id);
    return copy ? { ...project, id: copy, name: t('save.copyName', { name: project.name.slice(0, MAX.projectName - 20) }) } : project;
}
let inflight: Promise<boolean> | null = null;

/** Serialise writes so a close waits for (and learns the result of) a write already running. */
function flush(): Promise<boolean> {
    const run = (inflight ?? Promise.resolve(true)).then(() => write());
    inflight = run.finally(() => {
        if (inflight === tracked) {
            inflight = null;
        }
    });
    const tracked = inflight;
    return run;
}

const RETRY_MS = [2000, 5000, 15000, 30000, 60000];
let retryTimer = 0;
let failures = 0;
/** The journal holds edits made after the running write began, so that write does not cover them. */
let journalAhead = false;

function saveWorked(project: Project) {
    window.clearTimeout(retryTimer);
    failures = 0;
    if (opened?.id === project.id) {
        opened.saved = project;
    }
    // Also with newer edits pending: a journal older than the stored plan must never be replayed over it.
    if (!journalAhead) {
        clearJournal(savedAs(project.id));
    }
    useSaveState.setState({ state: pending ? 'saving' : 'saved', error: undefined, failing: false });
}

/** Keeps the edits pending, and tries again by itself where waiting can help (not for an invalid plan). */
function saveFailed(project: Project, error: string, retry: boolean): false {
    pending = pending ?? project;
    useSaveState.setState({ state: 'error', error, failing: true });
    window.clearTimeout(retryTimer);
    if (retry) {
        retryTimer = window.setTimeout(() => void flush(), RETRY_MS[Math.min(failures, RETRY_MS.length - 1)]);
        failures += 1;
    }
    return false;
}

/**
 * The windows of one live session exchange their changes themselves, so their saves don't clash.
 * A linked plan without a running session (another account, no server) is an ordinary plan here.
 * Right after opening the session is still starting.
 */
async function inLiveSession(id: string): Promise<boolean> {
    const live = useLive.getState();
    const starting = live.error === null && opened !== null && Date.now() - opened.at < 15000;
    return (live.status !== 'off' || starting) && Boolean(await db.liveLinks.get(id));
}

/** Returns false when the write failed; the unsaved project stays pending for a retry. */
async function write(): Promise<boolean> {
    const project = pending;
    pending = null;
    journalAhead = false;
    if (!project) {
        return true;
    }
    useSaveState.setState({ state: 'saving' });
    // Last line of defence: never store a record that loadProject would refuse.
    const valid = ProjectSchema.safeParse(project);
    if (!valid.success) {
        const issue = valid.error.issues[0];
        console.error('refusing to store invalid project', valid.error.issues.slice(0, 5));
        // Keep it pending so a later close keeps reporting the failure instead of dropping edits.
        return saveFailed(project, `invalid: ${issue?.path.join('.') ?? ''}`, false);
    }
    const rev = uid();
    writing = { project, rev };
    try {
        const own = target(project);
        const base = opened?.id === project.id ? opened.base : null;
        await store(own, FORMAT_VERSION, base === null || await inLiveSession(own.id) ? undefined : [base], rev);
        saveWorked(project);
        if (!copies.has(project.id)) {
            savedListeners.forEach((listener) => listener(project));
        }
        return true;
    } catch (error) {
        const code = error instanceof Error ? error.message : String(error);
        if (code !== 'newer' && code !== 'changed') {
            return saveFailed(project, code, true);
        }
        // Another window or a newer app changed this plan meanwhile: its record stays as it is, and
        // this window's edits go to a copy from now on — nothing is lost.
        const before = copies.get(project.id);
        copies.set(project.id, uid());
        const copy = target(project);
        try {
            await store(copy, FORMAT_VERSION, undefined, rev);
        } catch (copyError) {
            // Not redirected yet: the retry decides again.
            if (before === undefined) {
                copies.delete(project.id);
            } else {
                copies.set(project.id, before);
            }
            return saveFailed(project, copyError instanceof Error ? copyError.message : String(copyError), true);
        }
        clearJournal(before ?? project.id);
        saveWorked(project);
        useSaveState.setState({ copy: { id: copy.id, name: copy.name, reason: code === 'newer' ? 'newer' : 'other-window' } });
        copyListeners.forEach((listener) => listener(project.id, copy.id));
        return true;
    } finally {
        writing = null;
    }
}

/** Save everything, also edits made while a slow write was running: callers close the plan afterwards. */
export async function flushNow(): Promise<boolean> {
    do {
        window.clearTimeout(timer);
        if (!(await flush())) {
            return false;
        }
    } while (pending);
    return true;
}

/** The plan as it is in this window while its last save failed, for a file the user can keep. */
export function unsavedPlan(): Project | null {
    return pending ? target(pending) : null;
}

export function resetSaveState() {
    window.clearTimeout(timer);
    window.clearTimeout(retryTimer);
    failures = 0;
    pending = null;
    useSaveState.setState({ state: 'idle', error: undefined, failing: false, copy: null });
}

/** A plan is shown in this window (or none any more): saves compare against what it was read from. */
export function trackOpened(project: Project | null) {
    opened = null;
    if (!project) {
        return;
    }
    copies.delete(project.id);
    const mine = { id: project.id, at: Date.now(), base: revisions.get(project) ?? null, saved: project };
    opened = mine;
    if (mine.base === null) {
        // Not read through `loadProject` (e.g. a joined live plan): adopt the stored revision if it is this very plan.
        void Promise.all([db.projectIndex.get(project.id), db.projects.get(project.id)]).then(([index, row]) => {
            if (mine.base === null && index && row && sameContent(row.data, project)) {
                mine.base = revisionOf(index);
            }
        }).catch(() => undefined);
    }
}

/* ------------------------------------------------------------ other windows */

type TabMessage = { type: 'saved'; id: string; rev: string } | { type: 'deleted'; id: string };

let channel: BroadcastChannel | null = null;

function announce(message: TabMessage) {
    channel?.postMessage(message);
}

function onTabMessage(event: MessageEvent<TabMessage>) {
    window.dispatchEvent(new Event('as-tac:library-changed'));
    if (event.data?.type === 'saved' && event.data.id === opened?.id) {
        void catchUp();
    }
}

/** Set while the stored state is taken over: it is what is stored, so there is nothing to save. */
let adopting = false;
let toldAt = 0;

/** Same objects where nothing changed, so undo, selection and rendering carry on undisturbed. */
function reconcile(current: Project, stored: Project): Project {
    const next = { ...stored } as Project & Record<string, unknown>;
    for (const collection of HISTORY_COLLECTIONS) {
        const known = new Map((current[collection] as { id: string }[]).map((item) => [item.id, item]));
        next[collection] = (stored[collection] as { id: string }[]).map((item) => {
            const mine = known.get(item.id);
            return mine && sameContent(mine, item) ? mine : item;
        }) as never;
    }
    for (const field of ['settings', 'event', 'view'] as const) {
        if (sameContent(current[field], stored[field])) {
            next[field] = current[field] as never;
        }
    }
    return next;
}

/** The open plan was saved by another window and nothing is unsaved here: show that state. */
async function catchUp(): Promise<void> {
    const mine = opened;
    const busy = () => opened !== mine || pending !== null || writing !== null;
    if (!mine || mine.base === null || copies.has(mine.id) || busy()) {
        // Unsaved edits here: the next save finds the other revision and keeps them as a copy.
        return;
    }
    try {
        const index = await db.projectIndex.get(mine.id);
        if (!index || busy() || revisionOf(index) === mine.base) {
            return;
        }
        if (useLive.getState().status !== 'off' && await db.liveLinks.get(mine.id)) {
            if (!busy()) {
                mine.base = revisionOf(index);
            }
            return;
        }
        const stored = await loadStored(mine.id, STORED_FORMAT);
        const current = useProject.getState().project;
        if (busy() || current?.id !== mine.id) {
            return;
        }
        const next = reconcile(current, stored);
        adopting = true;
        let changed = false;
        try {
            changed = useProject.getState().mutate('', (draft) => {
                Object.assign(draft, next, { view: next.view, event: next.event });
            }, { remote: true });
        } finally {
            adopting = false;
        }
        mine.saved = useProject.getState().project ?? stored;
        mine.base = revisions.get(stored) ?? mine.base;
        if (changed && Date.now() - toldAt > 60000) {
            toldAt = Date.now();
            toast(t('store.updatedElsewhere'));
        }
    } catch (error) {
        // E.g. saved by a newer app: this window keeps what it has; its next save goes to a copy.
        console.warn('could not take over the state of another window', error);
    }
}

/* ----------------------------------------------------------- crash journal */

/** Synchronous, for a page that may be gone in a moment: everything not confirmed on disk. */
function journalUnsaved() {
    const project = pending ?? writing?.project;
    if (!project) {
        return;
    }
    journalAhead = pending !== null;
    const known = opened?.id === project.id ? opened : null;
    writeJournal(target(project), known ? target(known.saved) : null, [known?.base, writing?.rev].filter((rev): rev is string => Boolean(rev)));
}

let replay: Promise<void> | null = null;

/**
 * Bring back edits a page could not save before it went away. Runs before plans are read, and again
 * as long as entries of other windows are left: a window that is just closing still counts as open
 * for a moment, and its edits must not be missed because of that.
 */
export function replayJournal(): Promise<void> {
    replay ??= (async () => {
        let left = await runReplay();
        for (let i = 0; left && i < 3; i++) {
            await new Promise((resolve) => setTimeout(resolve, 150));
            left = await runReplay();
        }
        if (left) {
            replay = null;
        }
    })().catch((error: unknown) => console.warn('journal could not be replayed', error));
    return replay;
}

/** Whether entries of windows that are still open are left. */
async function runReplay(): Promise<boolean> {
    if (typeof localStorage === 'undefined' || readJournal().length === 0) {
        return false;
    }
    let left = false;
    await withReplayLock(async () => {
        const tabs = await openTabs();
        for (const { key, entry } of readJournal()) {
            // Another window that is still open saves (or retries) its edits itself.
            // And a plan open in this window is not changed underneath it: its turn comes once it is closed.
            if ((entry.tab !== TAB_ID && tabs?.includes(entry.tab)) || opened?.id === entry.id) {
                left = true;
                continue;
            }
            try {
                await replayEntry(entry);
                dropJournal(key, entry.at);
            } catch (error) {
                // Storage still full, or the edits can't be read: they stay for the next start (30 days).
                console.warn('journal entry could not be replayed', error);
                if (Date.now() - entry.at > 30 * 24 * 3600 * 1000) {
                    dropJournal(key, entry.at);
                }
            }
        }
    });
    return left;
}

const replayedKey = (id: string) => `store.replayed:${id}`;

/** A replayed change and the object as it was stored before it (`null` = it did not exist). */
export type ReplayedOp = EntityOp & { prev: unknown | null };

/** In one transaction: another window that saves at the same moment comes before or after it, never in between. */
export async function replayEntry(entry: JournalEntry): Promise<void> {
    const copied = await db.transaction('rw', [db.projects, db.projectIndex, db.backups, db.liveLinks, db.kv], () => applyEntry(entry));
    if (copied) {
        toast(t('store.replayedCopy', { name: copied }), { tone: 'warn' });
    }
}

/** Returns the name of the copy when the edits went to one. */
async function applyEntry(entry: JournalEntry): Promise<string | null> {
    const [row, index] = await Promise.all([db.projects.get(entry.id), db.projectIndex.get(entry.id)]);
    const linked = Boolean(await db.liveLinks.get(entry.id));
    const untouched = !index || entry.bases.includes(revisionOf(index));
    // The changes on top of what is stored: for large plans, and for live plans, whose stored state moves on by itself.
    const merged = () => {
        if (!row) {
            throw new Error('missing');
        }
        const project = structuredClone(row.data);
        applyOps(project, entry.ops);
        project.updatedAt = entry.head.updatedAt;
        if (entry.head.view) {
            project.view = entry.head.view;
        }
        return project;
    };
    const candidate = entry.project && (untouched || !linked) ? entry.project : merged();
    if (row && sameContent(row.data, candidate)) {
        return null;
    }
    const project = STORED_FORMAT.parse(candidate) ?? repairProject(candidate).project;
    if (untouched || linked) {
        const ops: ReplayedOp[] = row ? entry.ops.map((op) => ({ ...op, prev: entityOf(row.data, op) ?? null })) : [];
        await store(project, FORMAT_VERSION);
        if (linked && ops.length > 0) {
            const before = (await db.kv.get(replayedKey(entry.id)))?.value as ReplayedOp[] | undefined;
            await db.kv.put({ key: replayedKey(entry.id), value: [...(before ?? []), ...ops] });
        }
        return null;
    }
    const copy = duplicateProject(project, t('save.copyName', { name: project.name.slice(0, MAX.projectName - 20) }));
    await store(copy, FORMAT_VERSION);
    return copy.name;
}

/** Changes of a live plan brought back from the journal since the last call; they may never have reached the send queue. */
export function takeReplayedOps(projectId: string): Promise<ReplayedOp[]> {
    return db.transaction('rw', db.kv, async () => {
        const row = await db.kv.get(replayedKey(projectId));
        await db.kv.delete(replayedKey(projectId));
        return (row?.value as ReplayedOp[] | undefined) ?? [];
    });
}

/** Debounced autosave of every change (local, remote, undo) of a writable project. */
export function startAutosave(): () => void {
    holdTabLock();
    void replayJournal();
    channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('as-tac.plans');
    channel?.addEventListener('message', onTabMessage);
    const stop = onProjectChange((_prev, next, source) => {
        if (!next || source === 'load' || adopting || useProject.getState().readOnly === 'copy') {
            return;
        }
        pending = next;
        useSaveState.setState({ state: 'saving' });
        window.clearTimeout(timer);
        timer = window.setTimeout(() => void flush(), 450);
    });
    const leave = () => {
        journalUnsaved();
        if (pending) {
            void flushNow();
        }
    };
    const onVisibility = () => {
        if (document.visibilityState === 'hidden') {
            leave();
            return;
        }
        // A sleeping window may have missed another one's saves; a failed save may work now.
        if (useSaveState.getState().failing) {
            void flushNow();
        }
        void catchUp();
    };
    const onShow = () => void catchUp();
    // Only while a save has failed: leaving would lose edits. The browser shows its own question.
    const askBeforeLeaving = (event: Event) => {
        event.preventDefault();
        (event as BeforeUnloadEvent).returnValue = '';
    };
    const stopAsking = useSaveState.subscribe((now, before) => {
        if (now.failing && !before.failing) {
            window.addEventListener('beforeunload', askBeforeLeaving);
        } else if (!now.failing && before.failing) {
            window.removeEventListener('beforeunload', askBeforeLeaving);
        }
    });
    window.addEventListener('pagehide', leave);
    window.addEventListener('pageshow', onShow);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
        stop();
        stopAsking();
        channel?.close();
        channel = null;
        window.removeEventListener('beforeunload', askBeforeLeaving);
        window.removeEventListener('pagehide', leave);
        window.removeEventListener('pageshow', onShow);
        document.removeEventListener('visibilitychange', onVisibility);
    };
}
