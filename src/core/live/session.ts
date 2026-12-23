import { db, kvGet, kvSet, type LiveLinkRow, type OutboxRow as StoredRow } from '../storage/db';
import { getAsset, isRenderableImage, putVerifiedAsset, safeMime, sha256Hex } from '../storage/assets';
import { mayAutoDownload } from '../net';
import { flushNow, onProjectSaved, onSavedAsCopy, saveProject, savedAs, takeReplayedOps } from '../storage/projects';
import { mutate, onHistoryStep, onProjectChange, useProject } from '../store/project';
import { applyOps, diffProjects, entityOf, metaOf, ORDER_ID, type DiffCollection, type EntityOp } from '../store/diff';
import { FORMAT_VERSION, SYNCED_COLLECTIONS, ProjectSchema, type Project, type SyncedCollection } from '../model/schema';
import { migrateQueued, readFormat, tagFormat } from './format';
import { createProject, uid } from '../model/factory';
import { validEntity } from '../model/validate';
import { usePrefs } from '../store/prefs';
import { toast, useUi } from '../store/ui';
import { t } from '../../i18n';
import { checkForUpdate, onBeforeUpdate } from '../pwa';
import { resetLive, useLive, type LiveRole, type Presence } from './state';
import { classify, heldWait, troubleOf, type Trouble } from './errors';
import { merge3, mergeEntity, mergeOrder, sameValue as same, type FieldClash } from './merge';
import { keyOf, labelFor, toLocal, toRemote } from './ops';
import { conflictRows, finishShelf, keepConflicts, keepShelf, noteConflicts, openKept, pendingRestores, saveShelfAsPlan, updateShelf, useKept, type Shelf, type ShelfReason } from './keep';
import { setDropClashSink } from './drop';
import { Homes, homesKey, noteJoined, storeHomes } from './homes';
import { openView, VIEW_USER } from './viewLink';
import { broadcastBriefing, setBriefingSender } from './briefingSync';
import { currentCamera, mapRef, renderPlan } from '../../map/ref';
import { LoopbackBackend } from './loopback';
import { SupabaseBackend, supabaseConfigured } from './supabase';
import type { BriefingMessage, EditingMessage, JoinInfo, LiveBackend, LiveTransport, PushOp, PushResult, RemoteCollection, RemoteEntity, TransportHandlers } from './types';

/**
 * Live sync engine. Local edits become entity operations in a persistent outbox, each carrying
 * the server version it was based on. The server applies an op only if that version is still
 * current; otherwise the newer server value comes back and is merged with mine field by field
 * (merge.ts). Where both changed the same field, the server's value applies and mine is stored on
 * this device (keep.ts) for the user to decide, before anything else happens to it: no edit is ever
 * dropped without an entry. Remote changes are applied as `remote` mutations, so undo
 * history stays local and never reverts a partner's work. Own GPS is never part of any op.
 */

const PRESENCE_COLORS = ['#e8402a', '#2f9fe0', '#3bb273', '#f2c230', '#b5487f', '#1f9aa6', '#d08a1e', '#7a4cc2'];
const BATCH = 400;

/** `senders`: every session (client id) that tried to send this change; a landed one carries one of them. */
type OutboxRow = StoredRow & { senders?: string[] };

/** After this many requests in a row that got nothing done, each next one waits. */
const IDLE_ROUNDS = 10;
const IDLE_PAUSE_MS = 500;
/*
 * Weak mobile links: requests are small and resumable. Pushes start at 64 KB and grow while
 * they go through quickly; a timeout or drop shrinks them. Catch-up pulls come in pages whose
 * size adapts the same way, and each page is applied and remembered before the next one, so a
 * dropped connection continues where it stopped instead of starting over.
 */
const BUDGET_MIN = 8 * 1024;
const BUDGET_START = 64 * 1024;
const BUDGET_MAX = 1_500_000;
const PAGE_START = 200;
const PAGE_MAX = 1000;
/** Bytes per row, for deadlines: a first guess, then learned from what arrives. */
const ROW_GUESS = 600;
const ROW_MIN = 200;
const ROW_MAX = 2_000_000;
/** Edits within this window go out together (typing, dragging). */
const FLUSH_DELAY_MS = 250;
/** Without realtime (websocket blocked or dropping), changes are fetched this often over HTTP. */
const POLL_MS = 20000;
/** With realtime up, a rare missed message is still picked up within this time. */
const SAFETY_POLL_MS = 60000;
/**
 * Every request gets a deadline: base time plus a floor of about 0.5 KB/s for its size. On
 * Supabase a request that receives nothing for 30 s is cut earlier (see `stallFetch`), so this
 * is only the outer limit; sizes come from what was actually seen.
 */
const deadline = (bytes: number) => 15000 + bytes * 2;
/** A leader re-announces itself this often; silence for the timeout ends its leadership. */
const LEADER_HEARTBEAT_MS = 5000;
const LEADER_TIMEOUT_MS = 15000;
/** The own role is asked again this often: a removed member gets no error from the server, only silence. */
const ROLE_CHECK_MS = 60000;
/** «Kim is editing»: at most one message in the first time, repeated after the second, forgotten after the third. */
const EDITING_MS = 5000;
const EDITING_REPEAT_MS = 15000;
const EDITING_FORGET_MS = 30000;
const broadcastNow = () => broadcastBriefing();

export function backendFor(kind: 'supabase' | 'loopback'): LiveBackend {
    return kind === 'supabase' ? new SupabaseBackend() : new LoopbackBackend();
}

export function preferredBackend(): 'supabase' | 'loopback' {
    return supabaseConfigured() ? 'supabase' : 'loopback';
}

function colorFor(id: string): string {
    let hash = 0;
    for (const char of id) {
        hash = (hash * 31 + char.charCodeAt(0)) | 0;
    }
    return PRESENCE_COLORS[Math.abs(hash) % PRESENCE_COLORS.length];
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

function displayName(): string {
    return usePrefs.getState().displayName.trim().slice(0, 40) || t('live.anonymous');
}

/** Initial publish: every entity of the plan, containers first, then the explicit orders. */
function snapshotOps(project: Project): Omit<PushOp, 'base'>[] {
    const ops: Omit<PushOp, 'base'>[] = [{ collection: 'meta', entityId: 'meta', data: metaOf(project) }];
    for (const collection of SYNCED_COLLECTIONS) {
        for (const item of project[collection] as { id: string }[]) {
            ops.push({ collection, entityId: item.id, data: item });
        }
    }
    for (const collection of SYNCED_COLLECTIONS) {
        const items = project[collection] as { id: string }[];
        if (items.length > 1) {
            ops.push({ collection: 'order', entityId: collection, data: items.map((item) => item.id) });
        }
    }
    return ops;
}

/** Build a local plan from the server state of a live plan (join). Invalid entities are skipped. */
export function projectFromEntities(entities: RemoteEntity[], info: { name: string; areaId: string | null }): Project {
    const project = createProject({ name: info.name, areaId: info.areaId });
    project.layers = [];
    const live = entities.filter((e) => e.data !== null).flatMap((e) => {
        const incoming = readFormat(e.collection, e.data);
        if (!incoming.ok) {
            if (incoming.reason === 'newer') {
                // Joining would build a plan without the partner's newest objects: update first.
                throw new Error('live-newer');
            }
            if (incoming.reason === 'migration') {
                // Same for an object a migration step failed on: no plan with holes.
                throw new Error('live-migration');
            }
            return [];
        }
        return [{ ...e, data: incoming.data }];
    }).sort((a, b) => a.seq - b.seq);
    const rank = (c: RemoteCollection) => (c === 'meta' ? -1 : c === 'order' ? 99 : (SYNCED_COLLECTIONS as readonly string[]).indexOf(c));
    live.sort((a, b) => rank(a.collection) - rank(b.collection) || a.seq - b.seq);
    const ops = live.map(toLocal).filter((op): op is EntityOp => op !== null);
    applyOps(project, ops);
    const parsed = ProjectSchema.safeParse(project);
    if (!parsed.success) {
        console.warn('live: joined plan failed validation', parsed.error.issues.slice(0, 5));
        throw new Error('project-invalid');
    }
    const joined = parsed.data as Project;
    noteJoined(joined, ops);
    return joined;
}

/**
 * Coordinates and other fractions travel with 7 decimals (about 1 cm): map clicks produce 15+
 * digits that only cost bytes. Applied to data and to the base it was edited from, so the
 * version checks compare like with like.
 */
export function wire(value: unknown): unknown {
    if (typeof value === 'number') {
        return Number.isInteger(value) || !Number.isFinite(value) ? value : Math.round(value * 1e7) / 1e7;
    }
    if (Array.isArray(value)) {
        return value.map(wire);
    }
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
            out[key] = wire(item);
        }
        return out;
    }
    return value;
}

/** Run a request with a deadline; running out of time counts as network trouble. */
async function withDeadline<T>(run: (signal: AbortSignal) => Promise<T>, ms: number, outer?: AbortSignal): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    const cancel = () => controller.abort();
    outer?.addEventListener('abort', cancel, { once: true });
    try {
        return await run(controller.signal);
    } catch (error) {
        // `restart`: asked to start over (network back); `timeout`: ran out of time.
        throw outer?.aborted ? new Error('restart') : controller.signal.aborted ? new Error('timeout') : error;
    } finally {
        clearTimeout(timer);
        outer?.removeEventListener('abort', cancel);
    }
}

/** Average size of a row in a page (for request deadlines), learned from what arrives. */
function rowSize(page: RemoteEntity[]): number {
    return page.length ? JSON.stringify(page).length / page.length : 0;
}

/**
 * Download a whole live plan page by page (join, role change). Pages shrink and are retried on
 * a weak connection instead of failing the whole download; the newest version per object wins.
 */
export async function pullAll(transport: LiveTransport, onProgress?: (count: number) => void, signal?: AbortSignal): Promise<RemoteEntity[]> {
    const latest = new Map<string, RemoteEntity>();
    let since = 0;
    let limit = PAGE_START;
    let bytesPerRow = ROW_GUESS;
    let failures = 0;
    while (true) {
        signal?.throwIfAborted();
        const started = Date.now();
        let page: RemoteEntity[];
        try {
            page = await withDeadline((inner) => transport.pull(since, { limit, signal: inner }), deadline(limit * bytesPerRow), signal);
        } catch (error) {
            const message = error instanceof Error ? error.message : '';
            if (signal?.aborted || failures >= 6 || !['network', 'busy'].includes(classify(error))) {
                throw error;
            }
            failures += 1;
            // Smaller pages, and assume bigger rows (long routes, drawings) next time.
            limit = Math.max(1, Math.floor(limit / 2));
            if (message === 'timeout') {
                bytesPerRow = Math.min(ROW_MAX, bytesPerRow * 4);
            }
            await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** failures));
            continue;
        }
        failures = 0;
        for (const entity of page) {
            latest.set(keyOf(entity.collection, entity.entityId), entity);
        }
        bytesPerRow = page.length ? Math.max(ROW_MIN, rowSize(page)) : bytesPerRow;
        onProgress?.(latest.size);
        if (page.length < limit) {
            return [...latest.values()];
        }
        since = Math.max(since, ...page.map((entity) => entity.seq));
        if (Date.now() - started < 3000) {
            limit = Math.min(PAGE_MAX, limit * 2);
        }
    }
}

const resyncKey = (projectId: string) => `live:resync:${projectId}`;
export const versionsKey = (projectId: string) => `live:v:${projectId}`;
/** List orders kept across sessions: a catch-up may end between an order list and an object it places. */
const ordersKey = (projectId: string) => `live:o:${projectId}`;
type StoredOrders = { last: Record<string, string[]>; applied: Record<string, number> };

class Session {
    readonly clientId = uid('c');
    readonly versions = new Map<string, number>();
    readonly pending = new Map<string, OutboxRow>();
    readonly inflight = new Map<string, OutboxRow>();
    lastSeq: number;
    leading = false;
    private closed = false;
    private subscribed = false;
    /** Realtime channel currently delivering (vs. HTTP only). */
    private realtime = false;
    /** The last request to the server got through. */
    private httpOk = false;
    private flushing = false;
    private flushTimer = 0;
    private pulling = false;
    private pullAgain = false;
    private pollTimer = 0;
    private budget = BUDGET_START;
    private pageSize = PAGE_START;
    private rowBytes = ROW_GUESS;
    /** Highest seq of my own writes the server confirmed. */
    private ownSeqMax = 0;
    private pullRestart: AbortController | null = null;
    /** Aborted on close: ends waits and downloads of this session. */
    private readonly life = new AbortController();
    /** Pictures being downloaded, and when a failed one may be tried again. */
    private assetJobs = new Map<string, Promise<void>>();
    private assetRetry = new Map<string, { at: number; wait: number }>();
    /** Pictures to put on the server, sent one at a time in the background. */
    private uploadQueue = new Set<string>();
    /** Uploads that failed and wait for their retry (restarted early when the link comes back). */
    private failedUploads = new Set<string>();
    /** Uploads refused for a lasting reason (quota, auth): left alone until their one long retry. */
    private refusedUploads = new Set<string>();
    /** Pictures the user tapped «Laden» for: fetched as soon as they exist, whatever the data saver says. */
    private requested = new Set<string>();
    /** Picture hashes seen in rows (only a new hash resets a waiting picture's backoff). */
    private knownPictures = new Set<string>();
    /** Downloads that arrived but did not match their hash (two strikes before giving up). */
    private mismatches = new Map<string, number>();
    private notYetToastAt = 0;
    private uploading = false;
    private ensureTimer = 0;
    private progressAt = 0;
    private ownPicturesQueued = false;
    /** The first realtime connect attempt has finished (until then: «connecting»). */
    private connectSettled = false;
    private isolate = false;
    private retry = 0;
    private order = 0;
    private timers = new Set<number>();
    private seenAbove = new Set<number>();
    /** Partner changes that arrived while my push of the same object was in flight. */
    private deferred = new Map<string, RemoteEntity>();
    private leaderSeen = 0;
    /** Last phase/camera applied while following: heartbeats that change nothing move nobody. */
    private lastApplied: string | null = null;
    /** Set while stepping back for another leader, so followers are handed over to them. */
    private yieldTo: string | null = null;
    /** Highest seq that may be stored: an entity this device couldn't apply is pulled again next time. */
    private holdSeq = Number.POSITIVE_INFINITY;
    private leaderTimer = 0;
    private heartbeat = 0;
    private persistChain: Promise<unknown> = Promise.resolve();
    private uploaded = new Set<string>();
    private stop: (() => void)[] = [];
    private demoting = false;
    /** The server takes no writes / no requests at all before these times (quota, paused, too many requests). */
    private pushHold = 0;
    private pullHold = 0;
    private heldFailures = 0;
    /** Changes the server refuses because the plan is full: left out until then. */
    private heldRows = new Map<string, number>();
    private roleAt = 0;
    private roleCheck: Promise<void> | null = null;
    /** Who last changed an object, as far as it was told. */
    private authors = new Map<string, string>();
    private editingSent = { at: 0, ids: '' };
    private editingTimer = 0;
    private keepWarned = false;
    private fullResync = false;
    /** Objects shown on another layer because theirs is not here. */
    private readonly homes: Homes;
    /** Requests in a row that got nothing done. */
    private idleRounds = 0;
    /** Newest partner version met while my own change of that object was still waiting. */
    private passed = new Map<string, RemoteEntity>();
    /** Partner changes that did not fit the plan here (one layer too many): tried again once something left. */
    private unfit = new Map<string, RemoteEntity>();
    /** The server is full: what makes room goes first. */
    private deletionsFirst = false;
    /** Latest time seen on this plan. The order of queue and plan must not depend on a clock set back. */
    private latest = '';

    /** `opened`: the plan as it was when connecting began; edits made since then are not queued yet. */
    constructor(readonly link: LiveLinkRow, readonly transport: LiveTransport, private readonly opened: Project | null = null) {
        this.lastSeq = link.lastSeq;
        this.latest = opened?.updatedAt ?? '';
        this.homes = new Homes(link.projectId, () => this.saveVersions());
    }

    /** Time of a queued change: never before any state of the plan it follows. */
    private stamp(): string {
        const plan = useProject.getState().project;
        for (const time of [new Date().toISOString(), plan?.id === this.link.projectId ? plan.updatedAt : '']) {
            if (time > this.latest) {
                this.latest = time;
            }
        }
        return this.latest;
    }

    get role(): LiveRole {
        return this.link.role;
    }

    private later(fn: () => void, ms: number): number {
        const id = window.setTimeout(() => {
            this.timers.delete(id);
            if (!this.closed) {
                fn();
            }
        }, ms);
        this.timers.add(id);
        return id;
    }

    /** Capture local edits right away (also offline); connecting happens in the background. */
    async start() {
        useLive.setState({ status: 'connecting', backend: this.link.backend, remoteId: this.link.remoteId, role: this.role, error: null });
        if (this.role === 'viewer') {
            useProject.getState().setReadOnly('viewer');
        }
        this.fullResync = await kvGet<boolean>(resyncKey(this.link.projectId), false);
        await openKept(this.link.projectId).catch((error) => console.warn('live: kept changes could not be read', error));
        const stored = await kvGet<Record<string, number>>(versionsKey(this.link.projectId), {});
        for (const [key, version] of Object.entries(stored)) {
            this.versions.set(key, version);
        }
        const orders = await kvGet<StoredOrders>(ordersKey(this.link.projectId), { last: {}, applied: {} });
        for (const [collection, ids] of Object.entries(orders.last ?? {})) {
            if (Array.isArray(ids)) {
                this.lastOrder.set(collection, ids.filter((id) => typeof id === 'string'));
            }
        }
        for (const [collection, seq] of Object.entries(orders.applied ?? {})) {
            if (typeof seq === 'number') {
                this.appliedOrder.set(collection, seq);
            }
        }
        await this.homes.open(useProject.getState().project);
        this.stop.push(() => this.homes.close());
        for (const stored of (await db.liveOutbox.where('projectId').equals(this.link.projectId).toArray()).sort((a, b) => a.order - b.order)) {
            this.order = Math.max(this.order, stored.order);
            // Queued before an app update: bring it to this format (or hold it, if a newer app queued it).
            const result = migrateQueued(stored);
            if (!result) {
                // A bug in a migration step: never sent half-converted. The change itself is in the plan;
                // the row is kept on the device (kv `live:stuck:…`) and leaves the queue, so this is said once.
                console.warn('live: queued change could not be migrated and is not sent', stored.id);
                toast(t('live.queuedUnusable'), { tone: 'warn' });
                this.persistChain = this.persistChain.then(() => kvSet(`live:stuck:${stored.id}`, stored)).then(() => db.liveOutbox.delete(stored.id))
                    .catch((error) => console.warn('live: could not set the stuck change aside', error));
                continue;
            }
            if ('newer' in result) {
                this.outdate(result.newer);
                this.pending.set(keyOf(stored.collection, stored.entityId), stored);
                continue;
            }
            if (result.changed) {
                this.persist(result.row);
            }
            this.pending.set(keyOf(stored.collection, stored.entityId), result.row);
        }
        if (this.role === 'viewer' && this.pending.size > 0) {
            // Demoted while this device was away: these can never be sent.
            await this.shelveQueue();
        }
        const replayed = this.role === 'viewer' ? [] : await takeReplayedOps(this.link.projectId).catch(() => []);
        if (this.closed) {
            return;
        }
        this.recoverQueue(replayed);
        useLive.setState({ queued: this.pending.size });
        this.stop.push(onProjectChange((prev, next, source) => this.onLocal(prev, next, source)));
        // Queued changes that the stored plan already holds are no longer "only in this window".
        this.stop.push(onProjectSaved((saved) => {
            if (saved.id !== this.link.projectId) {
                return;
            }
            this.lastSaved = saved;
            for (const key of [...this.touched]) {
                const row = this.pending.get(key);
                const op = row ? toLocal({ collection: row.collection as RemoteCollection, entityId: row.entityId, data: row.data }) : null;
                const inPlan = !row || (row.data === null
                    ? entityOf(saved, { collection: row.collection as DiffCollection, entityId: row.entityId, data: null }) === undefined
                    : op !== null && same(wire(entityOf(saved, op) ?? null), row.data));
                if (inPlan) {
                    this.touched.delete(key);
                }
            }
        }));
        // A newer app took this plan over on the device: this window's edits now go to a local copy,
        // which is not the live plan. Stop syncing (the queue stays for the newer app to send).
        this.stop.push(onSavedAsCopy((original) => {
            if (original !== this.link.projectId) {
                return;
            }
            toast(t('live.stoppedCopy'), { tone: 'warn' });
            // What this window queued since its last good save lives only in the local copy: it must not
            // reach the live plan through the newer window, whose plan never had it. A queued row goes
            // back to what the original plan holds (it may combine a saved and an unsaved edit);
            // without a known saved state, or for an object the server never had, it is withdrawn.
            for (const key of this.touched) {
                const row = this.pending.get(key);
                if (!row) {
                    continue;
                }
                const op = toLocal({ collection: row.collection as RemoteCollection, entityId: row.entityId, data: row.data })
                    ?? (row.data === null ? { collection: row.collection as DiffCollection, entityId: row.entityId, data: null } : null);
                const saved = this.lastSaved && op ? entityOf(this.lastSaved, op) : undefined;
                // Absent from the last save: a deletion made here stays one (if the server has the
                // object); anything else may simply be newer than that save — withdrawn, not deleted.
                if (!this.lastSaved || !op || (saved === undefined && (row.data !== null || row.base === 0))) {
                    this.pending.delete(key);
                    this.forget(row);
                    continue;
                }
                const restored = { ...row, data: saved === undefined ? null : wire(this.homes.homeward(key, saved)) };
                this.pending.set(key, restored);
                this.persist(restored);
            }
            void disconnectLive();
        }));
        // Before an update reloads the page: queued changes and the sync position are on disk.
        this.stop.push(onBeforeUpdate(async () => {
            await this.persistChain;
            await this.writeVersions();
            return null;
        }));
        setBriefingSender((state) => {
            if (this.leading && !this.closed) {
                this.transport.broadcast({ type: 'briefing', from: this.clientId, name: displayName(), leading: true, phaseIndex: state.phaseIndex, camera: state.camera });
            }
        }, () => ({ phaseIndex: useUi.getState().phaseIndex, camera: mapRef.current ? currentCamera(mapRef.current) : null }));
        // Leaving the briefing ends leading and following (no one is pulled back into it).
        this.stop.push(useUi.subscribe((state, prev) => {
            if (state.mode !== prev.mode && state.mode !== 'briefing') {
                if (this.leading) {
                    setLeading(false);
                }
                if (useLive.getState().following) {
                    useLive.setState({ following: false });
                }
            }
        }));
        this.stop.push(useLive.subscribe((state, prev) => {
            if (state.following && !prev.following) {
                this.lastApplied = null;
            }
        }));
        const onOnline = () => {
            this.kick();
            if (!this.subscribed) {
                void this.connect();
            }
        };
        window.addEventListener('online', onOnline);
        this.stop.push(() => window.removeEventListener('online', onOnline));
        // Back from the background (phone locked, app switched): the link may have died meanwhile.
        const onVisible = () => {
            if (!document.hidden) {
                // Polling rested meanwhile.
                void this.catchUp();
            }
        };
        document.addEventListener('visibilitychange', onVisible);
        this.stop.push(() => document.removeEventListener('visibilitychange', onVisible));
        // Switching to automatic downloads, or onto Wi-Fi, fetches what was held back.
        this.stop.push(usePrefs.subscribe((state, prev) => {
            if (state.mediaDownload !== prev.mediaDownload) {
                void this.ensureAssets();
            }
        }));
        const connection = (navigator as Navigator & { connection?: EventTarget }).connection;
        const onConnection = () => void this.ensureAssets();
        connection?.addEventListener?.('change', onConnection);
        this.stop.push(() => connection?.removeEventListener?.('change', onConnection));
        this.stop.push(onHistoryStep((step) => {
            if (step.skipped > 0) {
                const key = step.direction === 'undo' ? (step.applied > 0 ? 'live.undoPartly' : 'live.undoNothing') : step.applied > 0 ? 'live.redoPartly' : 'live.redoNothing';
                toast(t(key, { name: step.label }), { tone: 'warn' });
            }
        }));
        setDropClashSink((clashes) => {
            const rows = clashes.flatMap((c) => conflictRows({
                projectId: this.link.projectId, collection: c.collection as RemoteCollection, entityId: c.entityId, clashes: c.clashes, mine: c.mine,
                label: labelFor(c.collection as RemoteCollection, c.mine), by: this.authors.get(keyOf(c.collection, c.entityId)) ?? null, mark: uid('drop'),
            }));
            noteConflicts(rows);
            this.announceConflicts(rows.length, rows[0]?.label);
        });
        this.stop.push(() => setDropClashSink(null));
        this.stop.push(useUi.subscribe((state, prev) => {
            if (state.selection !== prev.selection || state.mode !== prev.mode) {
                this.announceEditing();
            }
        }));
        // HTTP does not wait for realtime: a blocked or slow websocket must not delay the data.
        void this.catchUp();
        void this.connect();
    }

    private async connect() {
        if (this.closed || this.subscribed) {
            return;
        }
        const held = this.pullHold - Date.now();
        if (held > 0) {
            this.later(() => void this.connect(), held + 1000);
            return;
        }
        const handlers: TransportHandlers = {
            entity: (entity) => this.onRemote(entity),
            presence: (people) => this.onPresence(people),
            briefing: (message) => this.onBriefing(message),
            chat: (message) => {
                if (this.closed) {
                    return;
                }
                const { chat, unread } = useLive.getState();
                if (!chat.some((m) => m.id === message.id)) {
                    const open = useUi.getState().panel === 'live' && useUi.getState().sheet !== 'closed';
                    useLive.setState({ chat: [...chat.slice(-199), message], unread: open ? 0 : unread + 1 });
                }
            },
            stale: () => {
                // A change was announced without its content (too large for realtime): fetch it.
                if (!this.closed) {
                    this.later(() => void this.catchUp(), 300);
                }
            },
            status: (online) => {
                if (this.closed) {
                    return;
                }
                this.realtime = online;
                this.connectSettled = true;
                this.showStatus();
                // Back online: fetch what was missed. Dropped: keep fetching over HTTP.
                void this.catchUp();
            },
            editing: (message) => this.onEditing(message),
            members: () => void this.checkRole(),
        };
        try {
            await Promise.race([
                this.transport.subscribe(handlers, { exclude: this.clientId }),
                new Promise((_, reject) => window.setTimeout(() => reject(new Error('timeout')), 30000)),
            ]);
        } catch (error) {
            console.warn('live: connect failed', error);
            if (!this.closed) {
                this.realtime = false;
                this.connectSettled = true;
                this.showStatus();
                this.connectRetry = Math.min(this.connectRetry + 1, 6);
                this.later(() => void this.connect(), 1000 * 2 ** this.connectRetry);
                // Realtime may be blocked (proxy, flaky websocket) while plain HTTP works.
                void this.catchUp();
            }
            return;
        }
        this.connectRetry = 0;
        if (this.closed) {
            return;
        }
        this.subscribed = true;
        this.track();
        void this.checkRole();
        if (this.role !== 'viewer') {
            void this.transport.chatHistory().then((chat) => !this.closed && useLive.setState({ chat })).catch(() => undefined);
        }
    }

    private connectRetry = 0;

    /** online = realtime + HTTP; limited = HTTP only (polling); offline = nothing gets through. */
    private showStatus() {
        if (!this.closed) {
            useLive.setState({ status: this.httpOk ? (this.realtime ? 'online' : this.connectSettled ? 'limited' : 'connecting') : this.subscribed || this.retry > 0 ? 'offline' : 'connecting' });
        }
    }

    private timed<T>(run: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> {
        return withDeadline(run, ms);
    }

    private scheduleRetry(fn: () => void) {
        this.retry = Math.min(this.retry + 1, 6);
        this.later(fn, 1000 * 2 ** this.retry);
    }

    track() {
        if (!this.closed) {
            this.transport.track({ clientId: this.clientId, name: displayName(), role: this.role, color: colorFor(this.clientId) });
        }
    }

    private onPresence(people: Presence[]) {
        if (this.closed) {
            return;
        }
        // Roles in the list come from the membership, not from what a client claims (transport).
        // Who leads a briefing comes only from admin broadcasts (onBriefing), never from presence.
        useLive.setState({ presence: people });
    }

    /** Leading: announce now and every few seconds, so late joiners learn who leads. */
    setLeading(on: boolean) {
        const was = this.leading;
        this.leading = on;
        window.clearInterval(this.heartbeat);
        this.heartbeat = 0;
        if (on) {
            this.heartbeat = window.setInterval(() => broadcastNow(), LEADER_HEARTBEAT_MS);
        } else if (was && !this.closed) {
            this.transport.broadcast({ type: 'briefing', from: this.clientId, name: displayName(), leading: false, to: this.yieldTo ?? undefined, phaseIndex: 0, camera: null });
        }
    }

    private setLeader(id: string | null, name: string | null) {
        const live = useLive.getState();
        window.clearTimeout(this.leaderTimer);
        this.timers.delete(this.leaderTimer);
        if (!id) {
            if (live.leaderId && live.leaderId !== this.clientId) {
                useLive.setState({ leaderId: null, leaderName: null, following: false });
            }
            return;
        }
        this.leaderSeen = Date.now();
        // A leader that went silent (closed the app, lost signal) stops counting as leading.
        this.leaderTimer = this.later(() => {
            if (useLive.getState().leaderId === id && Date.now() - this.leaderSeen >= LEADER_TIMEOUT_MS) {
                this.setLeader(null, null);
            }
        }, LEADER_TIMEOUT_MS);
        if (live.leaderId === id) {
            if (name && live.leaderName !== name) {
                useLive.setState({ leaderName: name });
            }
            return;
        }
        // A handover (another admin takes over the same briefing) keeps followers following.
        const handover = Boolean(live.leaderId) && live.leaderId !== this.clientId;
        useLive.setState({ leaderId: id, leaderName: name, following: handover ? live.following : false });
        if (handover && live.following) {
            return;
        }
        toast(t('briefing.leaderStarted', { name: name ?? '?' }), {
            action: {
                label: t('briefing.follow'),
                run: () => {
                    useLive.setState({ following: true });
                    void import('../../features/workspace/modes').then(({ setMode }) => setMode('briefing'));
                },
            },
        });
    }

    /**
     * Fetch everything since the last known sequence, page by page, then send what waited.
     * Each page is applied and its position remembered before the next one is requested.
     */
    async catchUp() {
        if (this.closed) {
            return;
        }
        if (this.pulling) {
            this.pullAgain = true;
            return;
        }
        if (this.pullHold > Date.now()) {
            // The server said it takes nothing now: asking more often only makes it worse.
            return;
        }
        this.pulling = true;
        window.clearTimeout(this.pollTimer);
        this.timers.delete(this.pollTimer);
        let received = 0;
        try {
            if (Date.now() - this.roleAt > ROLE_CHECK_MS) {
                await this.checkRole();
                if (this.closed) {
                    return;
                }
            }
            do {
                this.pullAgain = false;
                // Everything up to my own latest write is known once a full pass is done:
                // unseen rows at or below it can only be mine (excluded from pulls).
                const ceiling = this.ownSeqMax;
                let complete = false;
                while (!this.closed && !complete) {
                    const limit = this.pageSize;
                    const started = Date.now();
                    const restart = new AbortController();
                    this.pullRestart = restart;
                    let page: RemoteEntity[];
                    try {
                        page = await withDeadline((signal) => this.transport.pull(this.lastSeq, { limit, signal, exclude: this.clientId }), deadline(limit * this.rowBytes), restart.signal);
                    } catch (error) {
                        if (error instanceof Error && error.message === 'restart') {
                            // The network came back while this request hung: ask again right away.
                            continue;
                        }
                        if (error instanceof Error && error.message === 'timeout') {
                            // Rows are bigger than assumed (long routes, drawings): smaller pages with
                            // a longer deadline each (rows ×4, page ÷2: twice the time per request).
                            this.rowBytes = Math.min(ROW_MAX, this.rowBytes * 4);
                            this.pageSize = Math.max(1, Math.floor(this.pageSize / 2));
                        }
                        throw error;
                    } finally {
                        this.pullRestart = null;
                    }
                    if (this.closed) {
                        return;
                    }
                    this.httpOk = true;
                    if (this.pullHold > 0) {
                        this.pullHold = 0;
                        this.clearTrouble();
                    }
                    for (const entity of page) {
                        this.onRemote(entity);
                    }
                    if (page.length > 0) {
                        this.rowBytes = Math.max(ROW_MIN, Math.round(this.rowBytes * 0.5 + rowSize(page) * 0.5));
                        // A page holds every change up to its highest seq (ordered, then limited).
                        this.advanceTo(Math.max(...page.map((entity) => entity.seq)));
                        received += page.length;
                        useLive.setState({ receiving: received });
                    }
                    complete = page.length < limit;
                    // Grow only on full pages that came quickly (idle polls say nothing about the link).
                    if (!complete && Date.now() - started < 3000) {
                        this.pageSize = Math.min(PAGE_MAX, this.pageSize * 2);
                    }
                }
                if (this.closed) {
                    return;
                }
                if (complete) {
                    this.advanceTo(ceiling);
                }
                useLive.setState({ receiving: null });
                this.showStatus();
                // A request for another pass that arrives during this flush is handled by the loop.
                await this.flush();
            } while (this.pullAgain && !this.closed);
            if (this.closed) {
                return;
            }
            if (this.pending.size === 0) {
                // Back off again only once something actually got through.
                this.retry = 0;
            }
            this.retryUnfit();
            await this.restoreServerState();
            void this.ensureAssets();
            this.resumeUploads();
            if (!this.ownPicturesQueued) {
                this.ownPicturesQueued = true;
                this.queueOwnPictures();
            }
            this.schedulePoll(this.realtime ? SAFETY_POLL_MS : POLL_MS);
        } catch (error) {
            console.warn('live: catch-up failed', error);
            if (!this.closed) {
                const kind = classify(error);
                const trouble = troubleOf(kind);
                this.httpOk = false;
                useLive.setState({ receiving: null });
                if (kind === 'forbidden') {
                    void this.checkRole();
                }
                if (trouble) {
                    this.pullHold = this.hold(trouble);
                    this.retry = Math.max(this.retry, 1);
                } else if (!document.hidden || this.pending.size > 0) {
                    this.scheduleRetry(() => void this.catchUp());
                }
                this.showStatus();
            }
        } finally {
            this.pulling = false;
        }
    }

    /** Nobody looks at a hidden page: polling rests until it is in front again (`onVisible`). */
    private schedulePoll(ms: number) {
        if (!document.hidden) {
            this.pollTimer = this.later(() => {
                if (!document.hidden) {
                    void this.catchUp();
                }
            }, ms);
        }
    }

    /** The server is there but takes nothing now: everything stays queued, the next try is far away. Returns when. */
    private hold(trouble: Trouble): number {
        this.heldFailures += 1;
        const wait = heldWait(trouble, this.heldFailures);
        useLive.setState({ trouble });
        this.later(() => void this.catchUp(), wait + 500);
        return Date.now() + wait;
    }

    private clearTrouble() {
        if (this.pushHold === 0 && this.pullHold === 0 && this.heldRows.size === 0) {
            this.heldFailures = 0;
            useLive.setState({ trouble: null });
        }
    }

    /** «Try now»: the user asked, so the long waits end. */
    retryNow() {
        this.pushHold = 0;
        this.pullHold = 0;
        this.heldRows.clear();
        void this.catchUp();
        void this.connect();
    }

    /**
     * The device got a new network connection: a request on the old one is dead, so it is
     * restarted at once. Everything else (realtime flapping, app back in front) only asks for
     * another pass — a slow pull that is still receiving data must never be thrown away.
     */
    private kick() {
        if (this.pullRestart) {
            this.pullRestart.abort();
        } else {
            void this.catchUp();
        }
    }

    private onLocal(prev: Project | null, next: Project | null, source: string) {
        if (prev?.id === this.link.projectId && prev.updatedAt > this.latest) {
            this.latest = prev.updatedAt;
        }
        if (!this.closed && prev && next && source !== 'load' && next.id === this.link.projectId) {
            this.homes.settle(prev, next);
        }
        if (this.closed || !prev || !next || source === 'remote' || source === 'load' || next.id !== this.link.projectId || this.role === 'viewer'
            || savedAs(this.link.projectId) !== this.link.projectId) {
            return;
        }
        const ops = diffProjects(prev, next, SYNCED_COLLECTIONS);
        if (ops.length > 0) {
            this.enqueue(ops.map((op) => ({ ...toRemote(op), prev: entityOf(prev, op) ?? null })), source !== 'local');
        }
        if (this.homes.misplaced(next).length > 0) {
            // Not within the change that is just being announced.
            this.later(() => {
                const plan = useProject.getState().project;
                const ops = plan?.id === this.link.projectId ? this.homes.misplaced(plan) : [];
                if (ops.length > 0) {
                    this.applyRemote(ops.map((op) => ({ ...toRemote(op) })));
                }
            }, 0);
        }
    }

    /** Keys this window queued in this session (see the copy takeover in `start`). */
    private touched = new Set<string>();
    /** The plan as last saved under its own id in this session. */
    private lastSaved: Project | null = null;

    /** Synchronous: the pending map is always current; Dexie writes follow in order. */
    enqueue(ops: (Omit<PushOp, 'base'> & { prev?: unknown | null })[], undo = false) {
        const gone = new Set(ops.filter((op) => op.collection === 'layers' && op.data === null).map((op) => op.entityId));
        const now = this.stamp();
        if (this.pushHold > Date.now() && useLive.getState().trouble === 'quota' && ops.some((op) => op.data === null)) {
            // The server is full and the user makes room: that does not wait.
            this.pushHold = 0;
            this.deletionsFirst = true;
        }
        this.announceEditing(ops.filter((op) => op.collection !== 'order' && op.collection !== 'log').map((op) => op.entityId));
        for (const op of ops) {
            const key = keyOf(op.collection, op.entityId);
            this.touched.add(key);
            if (op.collection === 'order' && Array.isArray(op.data)) {
                this.lastOrder.set(op.entityId, op.data as string[]);
            }
            const existing = this.pending.get(key);
            // Repeated edits of one entity before sending collapse into one op with the original base.
            const prev = wire(this.homes.homeward(key, op.prev ?? null));
            const data = wire(this.homes.outgoing(key, op.prev, op.data, undo, gone));
            const row: OutboxRow = existing
                ? { ...existing, data, createdAt: now, formatVersion: FORMAT_VERSION }
                : {
                    id: `${this.link.projectId}|${key}`, projectId: this.link.projectId, collection: op.collection, entityId: op.entityId,
                    data, prev, base: this.versions.get(key) ?? 0, order: ++this.order, clientId: this.clientId, createdAt: now,
                    formatVersion: FORMAT_VERSION,
                };
            this.heldRows.delete(key);
            if (existing && data === null && row.base === 0 && row.prev === null && !row.unacked?.length) {
                // Created and deleted again before anything of it left this device: nothing to send.
                this.pending.delete(key);
                this.forgetAfterSave(row);
                continue;
            }
            this.pending.set(key, row);
            this.persist(row);
        }
        useLive.setState({ queued: this.pending.size });
        this.scheduleFlush();
    }

    /**
     * Before the first request: queue and plan must agree. An edit reaches the queue at once but the
     * stored plan only half a second later; after a crash in between, the plan lacks it — and the
     * next edit of that object would erase it for everyone. Also queues what was edited while this
     * session was still starting, and what the storage layer brought back (`replayed`).
     * The times compared here come from `stamp`, so they are in order whatever the clock did.
     */
    private recoverQueue(replayed: (EntityOp & { prev: unknown | null })[]) {
        const plan = useProject.getState().project;
        if (this.role === 'viewer' || plan?.id !== this.link.projectId) {
            return;
        }
        const opened = this.opened?.id === plan.id ? this.opened : plan;
        const early = diffProjects(opened, plan, SYNCED_COLLECTIONS).map((op) => ({ ...op, prev: entityOf(opened, op) ?? null }));
        const back: { collection: RemoteCollection; entityId: string; data: unknown | null }[] = [];
        for (const row of [...this.pending.values()].sort((a, b) => a.order - b.order)) {
            // Stored after this row was queued: the plan has it already (and may be further on).
            if (opened.updatedAt > row.createdAt) {
                continue;
            }
            const collection = row.collection as RemoteCollection;
            const at: EntityOp = collection === 'order'
                ? { collection: row.entityId as DiffCollection, entityId: ORDER_ID, data: null }
                : { collection: row.collection as EntityOp['collection'], entityId: row.entityId, data: null };
            const before = entityOf(opened, at) ?? null;
            const current = entityOf(plan, at) ?? null;
            if (same(wire(this.homes.homeward(keyOf(collection, row.entityId), before)), row.data)) {
                continue;
            }
            const data = same(before, current) || collection === 'order' ? row.data : merge3(before, row.data, current, { collection: at.collection }).merged ?? null;
            if (data === null || toLocal({ collection, entityId: row.entityId, data })) {
                back.push({ collection, entityId: row.entityId, data });
            }
        }
        if (back.length > 0 && !this.applyRemote(back)) {
            // One of them does not fit the plan: the others still go in.
            back.forEach((item) => this.applyRemote([item]));
        }
        const now = useProject.getState().project ?? plan;
        const isQueued = (op: EntityOp) => {
            const { collection, entityId } = toRemote(op);
            return this.pending.has(keyOf(collection, entityId));
        };
        const ops = [...replayed.filter((op) => !isQueued(op)), ...early];
        if (ops.length > 0) {
            this.enqueue(ops.map((op) => ({ ...toRemote({ collection: op.collection, entityId: op.entityId, data: entityOf(now, op) ?? null }), prev: op.prev })));
        }
    }

    /** Coalesce bursts (typing, dragging) into one request. */
    private scheduleFlush() {
        if (!this.flushTimer) {
            this.flushTimer = this.later(() => {
                this.flushTimer = 0;
                void this.flush();
            }, FLUSH_DELAY_MS);
        }
    }

    private persist(row: OutboxRow) {
        this.persistChain = this.persistChain.then(() => db.liveOutbox.put(row)).catch((error) => console.warn('live: outbox write failed', error));
    }

    private forget(row: OutboxRow) {
        this.persistChain = this.persistChain.then(() => db.liveOutbox.delete(row.id)).catch(() => undefined);
    }

    /** The partner's value replaced this change: it leaves the disk only once the plan with that value is stored. */
    private forgetAfterSave(row: OutboxRow) {
        this.persistChain = this.persistChain.then(() => flushNow()).then((stored) => (stored ? db.liveOutbox.delete(row.id) : undefined)).catch(() => undefined);
    }

    /**
     * On disk before it leaves: a request may land although its answer never arrives (link lost, app
     * killed). The next try then recognises my own write instead of taking it for a partner's.
     * Returns the rows it noted something for.
     */
    private async noteSent(batch: OutboxRow[]): Promise<OutboxRow[]> {
        const rows = batch.filter((row) => !row.unacked?.length || !same(row.unacked[row.unacked.length - 1], row.data));
        const signed = batch.filter((row) => !row.senders?.includes(this.clientId));
        const stored = [...new Set([...rows, ...signed])];
        if (stored.length === 0) {
            return rows;
        }
        for (const row of signed) {
            // Sent by an app that did not note who: nothing can be concluded about those (see `learn`).
            if (row.senders || !row.unacked?.length) {
                row.senders = [...(row.senders ?? []), this.clientId];
            }
        }
        for (const row of rows) {
            row.unacked = [...(row.unacked ?? []).slice(-9), row.data];
        }
        this.persistChain = this.persistChain.then(() => db.liveOutbox.bulkPut(stored)).catch((error) => console.warn('live: outbox write failed', error));
        // A disk that hangs must not stop syncing for good.
        await Promise.race([this.persistChain, new Promise((resolve) => setTimeout(resolve, 3000))]);
        return rows;
    }

    /** A partner's version right on top of the one I edited: then nothing I sent for it has landed. */
    private learn(row: OutboxRow, entity: RemoteEntity | undefined) {
        if (entity?.clientId && entity.version === row.base + 1 && row.unacked?.length && row.senders && !row.senders.includes(entity.clientId)) {
            delete row.unacked;
            this.persist(row);
        }
    }

    /** The server answered and refused: what was just noted as sent did certainly not land. */
    private unnoteSent(rows: OutboxRow[]) {
        for (const row of rows) {
            const current = this.pending.get(keyOf(row.collection, row.entityId));
            const last = row.unacked?.[row.unacked.length - 1];
            for (const item of new Set([row, current])) {
                if (item?.unacked?.length && item.unacked[item.unacked.length - 1] === last) {
                    item.unacked = item.unacked.slice(0, -1);
                }
            }
            if (current) {
                this.persist(current);
            }
        }
    }

    /**
     * Remember versions and position — only after the plan itself is stored, so a crash can
     * never leave a position that claims changes the stored plan doesn't have.
     */
    private saveVersions() {
        window.clearTimeout(this.versionTimer);
        this.versionTimer = window.setTimeout(() => void this.writeVersions(), 800);
    }

    private outdated: number | null = null;
    private migrationWarned = false;
    /** Some object was held back in this session (newer, or a failed migration step). */
    private heldBack = false;
    /** Seq of the last order list applied per collection (an order may place objects held back later). */
    private appliedOrder = new Map<string, number>();
    /** The last known list order per collection (from partners or sent by this device). */
    private lastOrder = new Map<string, string[]>();

    /**
     * An object of `collection` was held back: an order list of that collection applied earlier (e.g.
     * earlier in the same catch-up) may already place it. Its version is forgotten and the stored
     * position kept below it, so it is applied again together with the object.
     */
    private holdOrderOf(collection: RemoteCollection) {
        this.heldBack = true;
        if (collection === 'order' || collection === 'meta') {
            return;
        }
        const seq = this.appliedOrder.get(collection);
        if (this.versions.delete(keyOf('order', collection))) {
            // Also on disk: an earlier write may already hold it.
            this.saveVersions();
        }
        if (seq !== undefined) {
            this.holdSeq = Math.min(this.holdSeq, seq - 1);
        }
    }

    /**
     * A partner's app writes a newer plan format. Its entities are not applied (fetched again after
     * the update), and this device's changes stay queued until then — reading older formats is
     * possible, writing next to a newer one is not.
     */
    private outdate(version: number) {
        if (this.outdated !== null || this.closed) {
            return;
        }
        this.outdated = version;
        useLive.setState({ outdated: version });
        toast(t(this.role === 'viewer' ? 'live.outdatedViewer' : 'live.outdated'), { tone: 'warn', action: { label: t('update.check'), run: () => void checkForUpdate(true) } });
        void checkForUpdate();
    }

    /** The format sent; the local test mode can pretend to be a newer app (`window.__asTacWireFormat`). */
    private wireFormat(): number {
        const override = this.transport.kind === 'loopback' && typeof window !== 'undefined' ? (window as unknown as { __asTacWireFormat?: unknown }).__asTacWireFormat : undefined;
        return typeof override === 'number' && Number.isInteger(override) && override >= 1 ? override : FORMAT_VERSION;
    }

    private async writeVersions(): Promise<void> {
        const versions = Object.fromEntries(this.versions);
        const lastSeq = this.storedSeq();
        const homesSaved = this.homes.saving();
        if (!(await flushNow().catch(() => false)) || savedAs(this.link.projectId) !== this.link.projectId) {
            // The plan couldn't be stored — or it went to a copy (a newer app took the original over):
            // keep the old position, so the next session fetches again what the original lacks.
            return;
        }
        await kvSet(versionsKey(this.link.projectId), versions).catch(() => undefined);
        await kvSet(ordersKey(this.link.projectId), { last: Object.fromEntries(this.lastOrder), applied: Object.fromEntries(this.appliedOrder) } satisfies StoredOrders).catch(() => undefined);
        await homesSaved();
        await db.liveLinks.update(this.link.projectId, { lastSeq }).catch(() => undefined);
    }
    private versionTimer = 0;

    private storedSeq(): number {
        return Math.max(this.link.lastSeq, Math.min(this.lastSeq, this.holdSeq));
    }

    private nextBatch(): OutboxRow[] {
        const now = Date.now();
        let rows = [...this.pending.values()].filter((row) => (this.heldRows.get(keyOf(row.collection, row.entityId)) ?? 0) <= now).sort((a, b) => a.order - b.order);
        if (this.deletionsFirst) {
            // Deleting what the server may never have had needs room there: those go last.
            const all = rows.filter((row) => row.data === null);
            const known = all.filter((row) => row.base > 0);
            const deletions = known.length > 0 ? known : all;
            this.deletionsFirst = deletions.length > 0;
            rows = this.deletionsFirst ? deletions : rows;
        }
        if (this.isolate) {
            return rows.slice(0, 1);
        }
        const batch: OutboxRow[] = [];
        let bytes = 0;
        for (const row of rows) {
            const size = JSON.stringify(row.data ?? null).length;
            if (batch.length > 0 && (batch.length >= BATCH || bytes + size > this.budget)) {
                break;
            }
            batch.push(row);
            bytes += size;
        }
        return batch;
    }

    async flush(): Promise<void> {
        if (this.flushing || this.closed || !this.httpOk || this.outdated !== null || this.pushHold > Date.now()) {
            return;
        }
        this.flushing = true;
        let batch: OutboxRow[] = [];
        try {
            while (this.pending.size > 0 && !this.closed && this.outdated === null) {
                if (this.idleRounds >= IDLE_ROUNDS) {
                    // Whatever the reason: requests that get nothing done never follow each other without a pause.
                    await new Promise((resolve) => setTimeout(resolve, IDLE_PAUSE_MS));
                    if (this.closed) {
                        return;
                    }
                }
                this.idleRounds += 1;
                batch = this.nextBatch();
                if (batch.length === 0) {
                    break;
                }
                // Pictures go up in the background: plan edits never wait behind a large upload.
                this.queueUploads(batch);
                const sent = new Map(batch.map((row) => [keyOf(row.collection, row.entityId), row]));
                sent.forEach((row, key) => this.inflight.set(key, row));
                const format = this.wireFormat();
                const ops = batch.map((row) => ({ collection: row.collection as RemoteCollection, entityId: row.entityId, data: tagFormat(row.collection as RemoteCollection, row.data, format), base: row.base }));
                const bytes = JSON.stringify(ops).length;
                const noted = await this.noteSent(batch);
                if (this.closed || this.role === 'viewer') {
                    this.inflight.clear();
                    this.replayDeferred();
                    return;
                }
                const started = Date.now();
                let result: PushResult;
                try {
                    result = await this.timed((signal) => this.transport.push(ops, this.clientId, signal), deadline(bytes));
                } catch (error) {
                    if (classify(error) !== 'network' && !this.closed) {
                        this.unnoteSent(noted);
                    }
                    throw error;
                }
                this.inflight.clear();
                if (this.closed) {
                    return;
                }
                this.httpOk = true;
                this.pushHold = 0;
                if (Date.now() - started < 3000 && bytes >= this.budget / 2) {
                    this.budget = Math.min(BUDGET_MAX, this.budget * 2);
                }
                if (result.applied.length > 0) {
                    this.idleRounds = 0;
                }
                for (const applied of result.applied) {
                    const key = keyOf(applied.collection, applied.entityId);
                    this.versions.set(key, Math.max(this.versions.get(key) ?? 0, applied.version));
                    this.ownSeqMax = Math.max(this.ownSeqMax, applied.seq);
                    this.markSeq(applied.seq);
                    this.heldRows.delete(key);
                    this.settle(key, sent.get(key), applied.version);
                }
                if (this.heldRows.size > 0 && batch.some((row) => row.data === null)) {
                    // A deletion made room.
                    this.heldRows.clear();
                }
                this.clearTrouble();
                // Refused as a clash: this attempt did not land (an earlier one may have).
                const clashed = new Set(result.conflicts.map((raw) => keyOf(raw.collection, raw.entityId)));
                this.unnoteSent(noted.filter((row) => clashed.has(keyOf(row.collection, row.entityId))));
                let listed = 0;
                let name = '';
                try {
                    for (const raw of result.conflicts) {
                        const kept = await this.reconcile(raw, sent.get(keyOf(raw.collection, raw.entityId)));
                        if (this.closed) {
                            return;
                        }
                        listed += kept.count;
                        name = kept.count > 0 ? kept.label : name;
                    }
                } finally {
                    // One message for all of them: hours offline can end in dozens.
                    this.announceConflicts(listed, name);
                }
                this.saveVersions();
                useLive.setState({ queued: this.pending.size });
                this.retry = 0;
                this.replayDeferred();
            }
            // Isolation (one change per request) ends once the bad change was found or all went out.
            this.isolate = false;
        } catch (error) {
            this.inflight.clear();
            if (this.closed) {
                return;
            }
            this.replayDeferred();
            const message = error instanceof Error ? error.message : String(error);
            console.warn('live: push failed', message);
            await this.pushFailed(error, batch);
        } finally {
            this.flushing = false;
        }
    }

    private async pushFailed(error: unknown, batch: OutboxRow[]) {
        const kind = classify(error);
        const trouble = troubleOf(kind);
        const again = () => this.later(() => void this.flush(), 0);
        if (kind === 'forbidden') {
            await this.checkRole(true);
            return;
        }
        if ((kind === 'permanent' || kind === 'planFull') && batch.length > 1) {
            // Find the one bad change by sending one at a time (a full plan still takes edits that don't grow it).
            this.isolate = true;
            again();
            return;
        }
        if (kind === 'planFull' && batch[0]) {
            // All refused ones share one wait: thirty waiting objects are one full plan, not thirty failures.
            const until = Math.max(0, ...this.heldRows.values());
            this.heldRows.set(keyOf(batch[0].collection, batch[0].entityId), until > Date.now() ? until : this.hold('planFull'));
            again();
            return;
        }
        if (kind === 'permanent' && batch[0]) {
            this.isolate = false;
            if (await this.quarantine(batch[0], (error as { code?: unknown })?.code === 'AT006' || message(error).startsWith('AT006'))) {
                again();
            } else {
                this.scheduleRetry(() => void this.catchUp());
            }
            return;
        }
        if (kind === 'quota' && batch.some((row) => row.data !== null) && [...this.pending.values()].some((row) => row.data === null && (this.heldRows.get(keyOf(row.collection, row.entityId)) ?? 0) <= Date.now())) {
            // A full server still takes what makes room.
            this.deletionsFirst = true;
            again();
            return;
        }
        if (trouble) {
            this.deletionsFirst = false;
            this.pushHold = this.hold(trouble);
            return;
        }
        // Timeout or dropped connection: smaller requests from now on, then try again.
        this.budget = Math.max(BUDGET_MIN, Math.floor(this.budget / 4));
        this.httpOk = false;
        this.scheduleRetry(() => void this.catchUp());
        this.showStatus();
    }

    /**
     * The server holds a newer version than the one I edited: combine both. My losing values are on
     * disk before the queued change or the plan is touched; the combined object is sent again.
     */
    private async reconcile(raw: PushResult['conflicts'][number], sent: OutboxRow | undefined): Promise<{ count: number; label: string }> {
        const key = keyOf(raw.collection, raw.entityId);
        const nothing = { count: 0, label: '' };
        const incoming = readFormat(raw.collection, raw.data);
        if (!incoming.ok && incoming.reason === 'newer' && incoming.newer !== null) {
            // Its version is not recorded, so no later edit replaces it silently. Mine stays queued and
            // goes out after the update, checked against it then.
            this.outdate(incoming.newer);
            return nothing;
        }
        // A row a migration step failed on is not recorded either: «use mine» meets it as a clash again.
        const recordVersion = () => {
            if (incoming.ok || incoming.reason === 'tag') {
                this.versions.set(key, raw.version);
            }
        };
        if (!sent) {
            recordVersion();
            return nothing;
        }
        const theirs = incoming.ok ? incoming.data ?? null : null;
        if (incoming.ok && same(theirs, sent.data)) {
            // My write had already landed (lost acknowledgement): nothing clashed.
            recordVersion();
            this.settle(key, sent, raw.version);
            return nothing;
        }
        const readable = incoming.ok && (theirs === null || raw.collection === 'order' || toLocal({ collection: raw.collection, entityId: raw.entityId, data: theirs }) !== null);
        const author = raw.by ? raw.by.slice(0, 40) : this.authors.get(key) ?? null;
        while (true) {
            const row = this.pending.get(key);
            if (!row) {
                // Withdrawn meanwhile (the plan went to a copy, or the queue was set aside).
                return nothing;
            }
            this.learn(row, this.passed.get(key));
            this.learn(row, this.deferred.get(key));
            const { merged, clashes, resend } = this.combine(raw.collection, row, theirs, readable, raw.version > row.base + 1);
            const label = raw.collection === 'order' ? t('live.orderOf', { name: t(`live.kinds.${raw.entityId as SyncedCollection}`) }) : labelFor(raw.collection, row.data ?? theirs ?? row.prev);
            let fresh = 0;
            if (clashes.length > 0) {
                try {
                    fresh = (await keepConflicts(conflictRows({
                        projectId: this.link.projectId, collection: raw.collection, entityId: raw.entityId, clashes, mine: row.data, label, by: author, mark: `v${raw.version}`,
                    }))).length;
                } catch (error) {
                    // Cannot be kept, so it is not given up either: it stays queued and is tried again.
                    this.warnKeep();
                    throw error;
                }
                if (this.closed) {
                    return nothing;
                }
                if (this.pending.get(key) !== row) {
                    // Edited again while that was written: combine the newest state.
                    continue;
                }
            }
            recordVersion();
            this.passed.delete(key);
            if (resend) {
                // Its time is new as well: a plan stored before this merge lacks the partner's part.
                const next: OutboxRow = { ...row, data: wire(merged), prev: theirs, base: raw.version, createdAt: this.stamp() };
                delete next.unacked;
                delete next.senders;
                this.pending.set(key, next);
                this.persist(next);
            } else {
                this.pending.delete(key);
                this.forgetAfterSave(row);
            }
            if (readable) {
                if (raw.collection === 'order') {
                    this.lastOrder.set(raw.entityId, merged as string[]);
                }
                this.applyRemote([{ collection: raw.collection, entityId: raw.entityId, data: merged }]);
            }
            return { count: fresh, label };
        }
    }

    /** What a refused change and the server's version make together, and whether it has to be sent. */
    private combine(collection: RemoteCollection, row: OutboxRow, theirs: unknown, readable: boolean, wentOn = false): { merged: unknown; clashes: FieldClash[]; resend: boolean } {
        const whole = { path: [], base: row.prev, mine: row.data, theirs };
        if (!readable) {
            return { merged: theirs, clashes: [whole], resend: false };
        }
        if (collection === 'order') {
            const list = (value: unknown) => (Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : []);
            if (row.unacked?.some((data) => same(data, theirs))) {
                return { merged: row.data, clashes: [], resend: true };
            }
            // Taken back after it was sent: compared with what was sent, that is a change (see merge.ts).
            const from = same(row.data, row.prev) ? [...(row.unacked ?? [])].reverse().find((data) => !same(data, row.data)) ?? row.prev : row.prev;
            const result = mergeOrder(list(from), list(row.data), list(theirs));
            return { merged: result.merged, clashes: result.clash ? [{ ...whole, theirs: result.merged }] : [], resend: result.changed };
        }
        if (theirs === null && row.prev === null && row.data !== null && !row.unacked?.some((data) => data === null)) {
            // Created here, it had landed unseen, and a partner deleted it: not created again for everyone.
            return { merged: null, clashes: [whole], resend: false };
        }
        const { merged, clashes } = mergeEntity(row.prev, row.data, theirs, (value) => validEntity(collection, value), { collection: collection as DiffCollection | 'meta', alts: row.unacked, wentOn });
        return { merged, clashes, resend: !same(merged, theirs) };
    }

    private announceConflicts(count: number, name: string | undefined) {
        if (count > 0) {
            toast(count === 1 ? t('live.conflict', { name: name ?? '' }) : t('live.conflictMany', { n: count }), { tone: 'warn', action: { label: t('live.conflictOpen'), run: () => useUi.getState().set({ panel: 'live', sheet: 'half' }) } });
        }
    }

    private warnKeep() {
        if (!this.keepWarned) {
            this.keepWarned = true;
            toast(t('live.keepFailed'), { tone: 'danger' });
        }
    }

    /** After the server accepted (or already had) my row for `key`. */
    private settle(key: string, sent: OutboxRow | undefined, version: number) {
        const current = this.pending.get(key);
        this.passed.delete(key);
        if (current && current === sent) {
            this.pending.delete(key);
            this.forget(current);
        } else if (current) {
            // Edited again while in flight: that edit builds on what was just accepted.
            current.base = version;
            current.prev = sent ? sent.data : current.prev;
            delete current.unacked;
            delete current.senders;
            this.persist(current);
        }
    }

    private shelf(reason: ShelfReason, rows: OutboxRow[], restore?: string[]): Shelf {
        return {
            id: uid('shelf'), projectId: this.link.projectId, planName: useProject.getState().project?.name ?? this.link.name, reason,
            rows: rows.map((row) => ({ ...row })), createdAt: new Date().toISOString(), restore, state: 'open',
        };
    }

    /**
     * A change the server can never accept: set it aside, take it out of the queue and say so.
     * `tooMany`: the plan holds as many of these as it may. An object created here then leaves the
     * plan as well — with the partner's in its place, it would be one too many to open the plan again.
     */
    private async quarantine(row: OutboxRow, tooMany = false): Promise<boolean> {
        const key = keyOf(row.collection, row.entityId);
        try {
            await keepShelf(this.shelf('rejected', [row]));
        } catch (error) {
            console.warn('live: refused change could not be set aside', error);
            this.warnKeep();
            return false;
        }
        if (this.pending.get(key) === row) {
            this.pending.delete(key);
            this.forget(row);
            const newer = this.passed.get(key);
            this.passed.delete(key);
            if (newer && newer.version > (this.versions.get(key) ?? 0)) {
                // A partner changed the object meanwhile: that part comes in now, mine stays only here.
                const { merged } = this.combine(newer.collection, row, newer.data, true);
                if (this.applyRemote([{ collection: newer.collection, entityId: newer.entityId, data: merged }])) {
                    this.versions.set(key, newer.version);
                    this.saveVersions();
                }
            } else if (tooMany && row.prev === null) {
                this.applyRemote([{ collection: row.collection as RemoteCollection, entityId: row.entityId, data: null }]);
                this.retryUnfit();
            }
        }
        useLive.setState({ queued: this.pending.size });
        toast(t('live.rejected', { name: labelFor(row.collection as RemoteCollection, row.data ?? row.prev) }), { tone: 'danger' });
        return true;
    }

    private retryUnfit() {
        const waiting = [...this.unfit.values()];
        this.unfit.clear();
        waiting.forEach((entity) => this.onRemote(entity));
    }

    /** Move the whole queue to the kept changes of this device (never sent any more). */
    private async shelveQueue(): Promise<Shelf | null> {
        const rows = [...this.pending.values()];
        if (rows.length === 0) {
            return null;
        }
        const shelf = this.shelf('demoted', rows, rows.map((row) => keyOf(row.collection, row.entityId)));
        try {
            await keepShelf(shelf);
        } catch (error) {
            // Left in the queue: tried again at the next start.
            console.warn('live: queue could not be set aside', error);
            this.warnKeep();
            return null;
        }
        rows.forEach((row) => this.forget(row));
        this.pending.clear();
        return shelf;
    }

    /**
     * Ask the server what this device may do: a removed member or an ended plan answers with
     * nothing at all, so silence alone would look like «in sync». `refused`: a write was just denied.
     */
    checkRole(refused = false): Promise<void> {
        this.roleCheck ??= this.askRole(refused).finally(() => {
            this.roleCheck = null;
        });
        return this.roleCheck;
    }

    private async askRole(refused: boolean): Promise<void> {
        const again = () => this.scheduleRetry(() => void this.catchUp());
        if (!this.transport.myRole) {
            this.roleAt = Date.now();
            if (refused) {
                await this.demote();
            }
            return;
        }
        const ask = () => this.timed((signal) => this.transport.myRole!(signal), 20000);
        try {
            let answer = await ask();
            if (answer.role === null && !this.closed) {
                // Leaving a plan is final for this device: only on a second, equal answer.
                await new Promise((resolve) => setTimeout(resolve, 1500));
                answer = await ask();
            }
            if (this.closed) {
                return;
            }
            this.roleAt = Date.now();
            const { role } = answer;
            if (role === null) {
                void endMembership(this.link.projectId, answer.ended ? 'ended' : 'removed');
            } else if (role === 'viewer' && this.role !== 'viewer') {
                await this.demote();
            } else if (role !== this.role) {
                await this.promote(role);
            } else if (refused) {
                // Allowed after all (changed back meanwhile): the queue is tried again.
                again();
            }
        } catch (error) {
            console.warn('live: role could not be checked', error);
            if (refused && !this.closed) {
                again();
            }
        }
    }

    private async promote(role: LiveRole) {
        const wasViewer = this.role === 'viewer';
        if (wasViewer) {
            // Leftovers of an earlier demotion first: from here on edits count again.
            await this.restoreServerState();
        }
        this.link.role = role;
        await db.liveLinks.update(this.link.projectId, { role });
        if (this.closed) {
            return;
        }
        useLive.setState({ role });
        this.track();
        if (!wasViewer) {
            return;
        }
        if (useProject.getState().readOnly === 'viewer' && useProject.getState().project?.id === this.link.projectId) {
            useProject.getState().setReadOnly(false);
        }
        toast(t('live.nowAdmin'), { tone: 'ok' });
        void this.transport.chatHistory().then((chat) => !this.closed && useLive.setState({ chat })).catch(() => undefined);
    }

    /** Role lowered on the server: set the unsent changes aside, then show the server's state of those objects. */
    private async demote() {
        if (this.demoting || this.role === 'viewer') {
            return;
        }
        this.demoting = true;
        try {
            // First no more edits, then the queue: nothing can slip in between.
            useProject.getState().setReadOnly('viewer');
            this.link.role = 'viewer';
            const shelf = await this.shelveQueue();
            await db.liveLinks.update(this.link.projectId, { role: 'viewer' });
            this.uploadQueue.clear();
            this.failedUploads.clear();
            this.refusedUploads.clear();
            this.heldRows.clear();
            this.pushHold = 0;
            this.clearTrouble();
            if (this.closed) {
                return;
            }
            useLive.setState({ role: 'viewer', queued: this.pending.size, chat: [], unread: 0, editing: {} });
            this.track();
            if (shelf) {
                toast(t('live.nowViewerUnsent', { n: shelf.rows.length }), { tone: 'warn', action: { label: t('live.shelfSave'), run: () => void keepShelfAsPlan(shelf) } });
            } else {
                toast(t('live.nowViewer'), { tone: 'warn' });
            }
            await this.restoreServerState();
        } finally {
            this.demoting = false;
        }
    }

    /**
     * Objects whose unsent changes were set aside show what the server has (tried again later if
     * offline). After `requestFullResync` that goes for every object.
     */
    private async restoreServerState() {
        const demoted = useKept.getState().shelves.some((shelf) => shelf.projectId === this.link.projectId && shelf.restore?.length);
        if (this.closed || (!demoted && !this.fullResync)) {
            return;
        }
        const full = this.fullResync;
        try {
            const shelves = await pendingRestores(this.link.projectId);
            const wanted = new Set(shelves.flatMap((shelf) => shelf.restore ?? []));
            const known = new Map(this.versions);
            const found = new Map((await pullAll(this.transport, undefined, this.life.signal)).map((entity) => [keyOf(entity.collection, entity.entityId), entity]));
            const plan = useProject.getState().project;
            if (this.closed || plan?.id !== this.link.projectId) {
                return;
            }
            if (!found.has(keyOf('meta', 'meta'))) {
                // Every plan has its settings on the server: without them this answer is not the whole plan.
                throw new Error('incomplete');
            }
            if (full) {
                found.forEach((_entity, key) => wanted.add(key));
                if (this.role === 'viewer') {
                    // Objects only this copy has; an admin's own are never removed unseen.
                    SYNCED_COLLECTIONS.forEach((collection) => (plan[collection] as { id: string }[]).forEach((item) => wanted.add(keyOf(collection, item.id))));
                }
            }
            const changes: { collection: RemoteCollection; entityId: string; data: unknown | null }[] = [];
            const versions = new Map<string, number>();
            for (const key of wanted) {
                const entity = found.get(key);
                const collection = key.slice(0, key.indexOf(':')) as RemoteCollection;
                const entityId = key.slice(key.indexOf(':') + 1);
                const incoming = entity ? readFormat(entity.collection, entity.data) : null;
                const now = this.versions.get(key) ?? 0;
                // What arrived or was sent while the whole state was being read is newer than that state.
                // (Compared with the start: versions that really went back on the server are taken over.)
                const overtaken = now > (known.get(key) ?? 0) && (entity?.version ?? 0) < now;
                if (this.pending.has(key) || overtaken) {
                    continue;
                }
                if (entity && incoming?.ok) {
                    changes.push({ collection, entityId, data: incoming.data ?? null });
                    versions.set(key, entity.version);
                } else if (!entity && collection !== 'meta' && collection !== 'order') {
                    // Only ever existed here.
                    changes.push({ collection, entityId, data: null });
                }
            }
            // All at once: an object and its layer may only go together.
            const together = changes.length === 0 || this.applyRemote(changes);
            for (const change of changes) {
                const key = keyOf(change.collection, change.entityId);
                if ((together || this.applyRemote([change])) && versions.has(key)) {
                    this.versions.set(key, versions.get(key)!);
                }
            }
            this.saveVersions();
            for (const shelf of shelves) {
                await updateShelf(shelf.id, { restore: [] });
            }
            if (full) {
                this.fullResync = false;
                await db.kv.delete(resyncKey(this.link.projectId));
            }
        } catch (error) {
            console.warn('live: server state not restored yet', error);
        }
    }

    /** The plan was changed past the server (a plan code): bring it back to the server's state. */
    resync() {
        this.fullResync = true;
        void this.catchUp();
    }

    /** Tell the other admins what I am working on — a hint, never a lock. */
    private announceEditing(touched: string[] = []) {
        const announce = this.transport.announceEditing?.bind(this.transport);
        const { presence } = useLive.getState();
        if (!announce || this.role === 'viewer' || !presence.some((p) => p.clientId !== this.clientId && p.role !== 'viewer')) {
            return;
        }
        window.clearTimeout(this.editingTimer);
        this.timers.delete(this.editingTimer);
        this.editingTimer = this.later(() => {
            const { mode, selection } = useUi.getState();
            const ids = [...new Set([...(mode === 'plan' ? selection : []), ...touched])].slice(0, 5);
            const signature = ids.join('|');
            if (signature === this.editingSent.ids && (ids.length === 0 || Date.now() - this.editingSent.at < EDITING_REPEAT_MS)) {
                return;
            }
            this.editingSent = { at: Date.now(), ids: signature };
            announce({ from: this.clientId, name: displayName(), ids });
        }, Math.max(300, this.editingSent.at + EDITING_MS - Date.now()));
    }

    private onEditing(message: EditingMessage) {
        if (this.closed || this.role === 'viewer' || typeof message?.from !== 'string' || message.from === this.clientId || !Array.isArray(message.ids)) {
            return;
        }
        const at = Date.now();
        const ids = message.ids.filter((id): id is string => typeof id === 'string').slice(0, 5);
        const without = () => Object.fromEntries(Object.entries(useLive.getState().editing).filter(([from]) => from !== message.from));
        if (ids.length === 0) {
            useLive.setState({ editing: without() });
            return;
        }
        useLive.setState({ editing: { ...without(), [message.from]: { name: String(message.name ?? '').slice(0, 40), ids, at } } });
        this.later(() => {
            if (useLive.getState().editing[message.from]?.at === at) {
                useLive.setState({ editing: without() });
            }
        }, EDITING_FORGET_MS);
    }

    /** Pictures referenced by these rows (image maps, team logos) go into the upload queue. */
    private queueUploads(rows: OutboxRow[]) {
        if (this.role === 'viewer') {
            return;
        }
        for (const row of rows) {
            const pictureOf = (value: unknown) => {
                const data = value as { asset?: string; logoAsset?: string } | null;
                return row.collection === 'images' ? data?.asset : row.collection === 'teams' ? data?.logoAsset : undefined;
            };
            const hash = pictureOf(row.data);
            if (hash && pictureOf(row.prev) !== hash) {
                // Newly shown (perhaps again, after an undo): unused pictures get removed on the server, so ask.
                this.uploaded.delete(hash);
            }
            // A refused picture is not re-sent on every edit of its row (dragging corners).
            if (hash && !this.uploaded.has(hash) && !this.refusedUploads.has(hash)) {
                this.uploadQueue.add(hash);
            }
        }
        void this.runUploads();
    }

    /** Make sure the server has every picture this device holds for the plan (e.g. after a reload). */
    private queueOwnPictures() {
        const project = useProject.getState().project;
        if (!project || project.id !== this.link.projectId || this.role === 'viewer') {
            return;
        }
        for (const hash of [...project.images.map((image) => image.asset), ...project.teams.map((team) => team.logoAsset)]) {
            if (hash && !this.uploaded.has(hash)) {
                this.uploadQueue.add(hash);
            }
        }
        void this.runUploads();
    }

    /** One upload at a time (a weak uplink is shared), resumable, retried later on failure. */
    private async runUploads() {
        if (this.uploading || this.closed) {
            return;
        }
        this.uploading = true;
        try {
            for (const hash of [...this.uploadQueue]) {
                if (this.closed) {
                    return;
                }
                this.uploadQueue.delete(hash);
                if (this.role === 'viewer') {
                    // Demoted meanwhile: the server would refuse it anyway.
                    this.uploadQueue.clear();
                    this.failedUploads.clear();
                    return;
                }
                const asset = await getAsset(hash).catch(() => undefined);
                // Only real images go to the shared bucket (passive types only); a missing one can't.
                if (!asset || !isRenderableImage(asset)) {
                    continue;
                }
                try {
                    if (!(await this.transport.hasAsset(hash, this.life.signal))) {
                        this.showTransfer(hash, 'up', { done: 0, total: asset.blob.size });
                        await this.transport.uploadAsset(hash, asset.blob, { signal: this.life.signal, onProgress: (p) => this.showTransfer(hash, 'up', p) });
                    }
                    this.uploaded.add(hash);
                    this.failedUploads.delete(hash);
                    this.assetRetry.delete(`up:${hash}`);
                } catch (error) {
                    if (this.closed) {
                        return;
                    }
                    console.warn('live: picture upload failed, retrying later', error);
                    const retry = this.assetRetry.get(`up:${hash}`);
                    const wait = retry ? Math.min(retry.wait * 2, 15 * 60 * 1000) : 15000;
                    this.assetRetry.set(`up:${hash}`, { at: Date.now() + wait, wait });
                    const text = String((error as Error)?.message ?? error);
                    const lasting = (error as { permanent?: boolean })?.permanent || !['network', 'busy'].includes(classify(error)) || /quota|storage.*(full|exceed)|location|unauthenticated|too large/i.test(text);
                    if (lasting && !/rate.?limit|too many requests|429/i.test(text)) {
                        // Refused for a reason that won't change by itself: one timer per picture tries
                        // again later; polls and row edits leave it alone meanwhile.
                        if (!this.refusedUploads.has(hash)) {
                            this.refusedUploads.add(hash);
                            this.later(() => {
                                this.refusedUploads.delete(hash);
                                this.uploadQueue.add(hash);
                                void this.runUploads();
                            }, 15 * 60 * 1000);
                        }
                        continue;
                    }
                    this.failedUploads.add(hash);
                    this.later(() => {
                        if (this.failedUploads.delete(hash)) {
                            this.uploadQueue.add(hash);
                            void this.runUploads();
                        }
                    }, wait);
                } finally {
                    this.showTransfer(hash, 'up', null);
                }
            }
        } finally {
            this.uploading = false;
        }
        if (this.uploadQueue.size > 0) {
            void this.runUploads();
        }
    }

    /** Transfer progress for the UI (at most four updates a second). */
    private showTransfer(hash: string, dir: 'up' | 'down', progress: { done: number; total: number | null } | null) {
        const transfers = { ...useLive.getState().transfers };
        if (!progress) {
            delete transfers[hash];
            useLive.setState({ transfers });
            return;
        }
        const now = Date.now();
        if (now - this.progressAt < 250 && transfers[hash] && progress.done !== progress.total) {
            return;
        }
        this.progressAt = now;
        transfers[hash] = { dir, done: progress.done, total: progress.total };
        useLive.setState({ transfers });
    }

    /** Pictures of the open plan that this device doesn't have. */
    private async missingPictures(): Promise<{ hash: string; mime: string | undefined }[]> {
        const project = useProject.getState().project;
        if (!project || project.id !== this.link.projectId) {
            return [];
        }
        const wanted = [
            ...project.images.map((image) => ({ hash: image.asset, mime: image.mime as string | undefined })),
            ...project.teams.filter((team) => team.logoAsset).map((team) => ({ hash: team.logoAsset!, mime: undefined })),
        ];
        const missing: { hash: string; mime: string | undefined }[] = [];
        for (const item of wanted) {
            if (!missing.some((m) => m.hash === item.hash) && !(await getAsset(item.hash))) {
                missing.push(item);
            }
        }
        return missing;
    }

    /**
     * Fetch image maps and logos this device doesn't have yet — automatically only when the
     * «Bildkarten laden» setting and the connection allow it; otherwise they wait for a tap.
     */
    private async ensureAssets(force = false) {
        const missing = await this.missingPictures();
        if (this.closed) {
            return;
        }
        useLive.setState({ missing: missing.map((m) => m.hash) });
        const auto = force || mayAutoDownload();
        for (const { hash, mime } of missing) {
            if (this.closed) {
                return;
            }
            // With the data saver on, only pictures someone asked for (a tap) are fetched.
            if (auto || this.requested.has(hash)) {
                await this.ensureAsset(hash, mime, force);
            }
        }
    }

    /** Many picture rows in one catch-up: one sweep for all of them, shortly after. */
    private scheduleEnsureAssets() {
        if (!this.ensureTimer) {
            this.ensureTimer = this.later(() => {
                this.ensureTimer = 0;
                void this.ensureAssets();
            }, 500);
        }
    }

    /** The link works again: failed uploads go now instead of after their (long) backoff. */
    private resumeUploads() {
        if (this.failedUploads.size === 0 || this.role === 'viewer') {
            return;
        }
        for (const hash of this.failedUploads) {
            this.assetRetry.delete(`up:${hash}`);
            this.uploadQueue.add(hash);
        }
        this.failedUploads.clear();
        void this.runUploads();
    }

    /** Download pictures now, regardless of the data-saver setting (the user asked for them). */
    loadPictures(hashes?: string[]) {
        for (const hash of hashes ?? useLive.getState().missing) {
            this.requested.add(hash);
        }
        if (!hashes) {
            void this.ensureAssets(true);
            return;
        }
        for (const hash of hashes) {
            const project = useProject.getState().project;
            const mime = project?.images.find((image) => image.asset === hash)?.mime;
            void this.ensureAsset(hash, mime, true);
        }
    }

    /**
     * Fetch one picture. Never twice at the same time (polls would otherwise start parallel
     * copies that share — and starve — a weak link), and a failed one waits before the next try.
     */
    private ensureAsset(hash: string | undefined, mime: string | undefined, force = false): Promise<void> {
        if (!hash) {
            return Promise.resolve();
        }
        const running = this.assetJobs.get(hash);
        if (running) {
            return running;
        }
        const retry = this.assetRetry.get(hash);
        if (retry?.at === Number.POSITIVE_INFINITY) {
            // Arrived before but wasn't this picture (or too large): fetching again won't help.
            if (force && Date.now() - this.notYetToastAt > 3000) {
                this.notYetToastAt = Date.now();
                toast(t('maps.imageUnusable'), { tone: 'warn' });
            }
            return Promise.resolve();
        }
        if (!force && retry && retry.at > Date.now()) {
            return Promise.resolve();
        }
        const job = (async () => {
            if (await getAsset(hash)) {
                return;
            }
            let blob: Blob | null = null;
            let unreachable = false;
            // Visible from the start: the first piece can take a while on a weak link.
            this.showTransfer(hash, 'down', { done: 0, total: null });
            try {
                blob = await this.transport.downloadAsset(hash, { signal: this.life.signal, onProgress: (p) => this.showTransfer(hash, 'down', p) });
            } catch {
                blob = null;
                unreachable = true;
            } finally {
                this.showTransfer(hash, 'down', null);
            }
            if (this.closed) {
                return;
            }
            const bytes = blob && blob.size <= 40 * 1024 * 1024 ? new Uint8Array(await blob.arrayBuffer()) : null;
            // Content-addressed: anything that doesn't hash to its name is dropped.
            if (bytes && (await sha256Hex(bytes)) === hash) {
                this.assetRetry.delete(hash);
                this.requested.delete(hash);
                this.mismatches.delete(hash);
                await putVerifiedAsset(hash, bytes, safeMime(mime ?? blob?.type));
                useLive.setState({ missing: useLive.getState().missing.filter((m) => m !== hash) });
                renderPlan();
                return;
            }
            const strikes = (this.mismatches.get(hash) ?? 0) + 1;
            if ((bytes && strikes >= 2) || (blob && blob.size > 40 * 1024 * 1024)) {
                // Twice not this picture (or too large): no point fetching it again this session.
                this.assetRetry.set(hash, { at: Number.POSITIVE_INFINITY, wait: 0 });
                this.requested.delete(hash);
                return;
            }
            if (bytes) {
                // Once could be a captive-portal page: one more try later.
                this.mismatches.set(hash, strikes);
            }
            // Not on the server yet (the partner is still uploading): ask again soon — that is one
            // tiny request. The link broke: back off longer. A tap never makes later tries slower.
            const cap = unreachable ? 5 * 60 * 1000 : 60 * 1000;
            const wait = force || !retry ? 15000 : Math.min(retry.wait * 2, cap);
            this.assetRetry.set(hash, { at: Date.now() + wait, wait });
            // Its own timer: polls alone (60 s while realtime is up) would often miss the moment.
            this.later(() => this.scheduleEnsureAssets(), wait + 100);
            if (force && !unreachable && Date.now() - this.notYetToastAt > 3000) {
                // One message per tap, however many pictures are still on their way.
                this.notYetToastAt = Date.now();
                toast(t('maps.imageNotYet'), { tone: 'warn' });
            }
        })().finally(() => this.assetJobs.delete(hash));
        this.assetJobs.set(hash, job);
        return job;
    }

    /** Everything up to `seq` is known (after a complete pull). */
    private advanceTo(seq: number) {
        if (seq > this.lastSeq) {
            this.lastSeq = seq;
        }
        for (const seen of this.seenAbove) {
            if (seen <= this.lastSeq) {
                this.seenAbove.delete(seen);
            }
        }
        while (this.seenAbove.has(this.lastSeq + 1)) {
            this.seenAbove.delete(this.lastSeq + 1);
            this.lastSeq += 1;
        }
        this.saveVersions();
    }

    /** Partner changes held back during a push: apply them now through the normal path. */
    private replayDeferred() {
        if (this.deferred.size === 0) {
            return;
        }
        const held = [...this.deferred.values()];
        this.deferred.clear();
        for (const entity of held) {
            this.onRemote(entity);
        }
    }

    /** Track the contiguous sequence; a gap (missed realtime event) is filled by a catch-up. */
    private markSeq(seq: number) {
        if (seq <= this.lastSeq) {
            return;
        }
        this.seenAbove.add(seq);
        while (this.seenAbove.has(this.lastSeq + 1)) {
            this.seenAbove.delete(this.lastSeq + 1);
            this.lastSeq += 1;
        }
        if (this.seenAbove.size > 0 && !this.gapTimer) {
            this.gapTimer = this.later(() => {
                this.gapTimer = 0;
                if (this.seenAbove.size > 0) {
                    void this.catchUp();
                }
            }, 2000);
        }
        this.saveVersions();
    }
    private gapTimer = 0;

    private onRemote(raw: RemoteEntity) {
        if (this.closed) {
            return;
        }
        this.markSeq(raw.seq);
        if (raw.clientId !== this.clientId) {
            const name = raw.by ? raw.by.slice(0, 40) : useLive.getState().presence.find((p) => p.clientId === raw.clientId)?.name;
            if (name) {
                this.authors.set(keyOf(raw.collection, raw.entityId), name);
            }
        }
        const incoming = readFormat(raw.collection, raw.data);
        if (!incoming.ok) {
            if (incoming.reason === 'tag') {
                if (raw.version > (this.versions.get(keyOf(raw.collection, raw.entityId)) ?? 0)) {
                    // A broken tag no update can read: skipped for good. Its version is recorded, so an
                    // edit here can replace it (no endless clash) and it is not fetched every session.
                    console.warn('live: ignoring entity with a broken format tag', raw.collection, raw.entityId);
                    this.versions.set(keyOf(raw.collection, raw.entityId), raw.version);
                    this.saveVersions();
                }
                return;
            }
            // Newer, or a failed migration step (a later release may fix it): not applied, its version
            // not recorded, and the stored position stays below it, so it is fetched again later.
            this.holdSeq = Math.min(this.holdSeq, raw.seq - 1);
            this.holdOrderOf(raw.collection);
            if (incoming.reason === 'newer' && incoming.newer !== null) {
                this.outdate(incoming.newer);
            } else if (!this.migrationWarned) {
                this.migrationWarned = true;
                toast(t('live.migrationFailed'), { tone: 'warn' });
            }
            return;
        }
        const entity = { ...raw, data: incoming.data };
        const key = keyOf(entity.collection, entity.entityId);
        if (entity.version <= (this.versions.get(key) ?? 0)) {
            return;
        }
        if (entity.clientId === this.clientId) {
            // My own write. If its acknowledgement got lost and I edited again since, that edit
            // builds on this write: rebase it so the retry doesn't clash with myself.
            const row = this.pending.get(key);
            if (row && !this.inflight.has(key) && entity.version > row.base) {
                row.base = entity.version;
                row.prev = entity.data;
                this.persist(row);
            }
            this.versions.set(key, entity.version);
            this.saveVersions();
            return;
        }
        if (this.inflight.has(key)) {
            // Hold it until my push returns, then apply or let the version check catch the clash.
            // Held as it came (tagged): the replay goes through `onRemote` and reads the format again.
            const held = this.deferred.get(key);
            if (!held || held.version < entity.version) {
                this.deferred.set(key, raw);
            }
            return;
        }
        if (this.pending.has(key)) {
            // My waiting edit is based on an older version: its push meets this one and both are combined.
            this.learn(this.pending.get(key)!, entity);
            this.passed.set(key, entity);
            return;
        }
        const plan = useProject.getState().project;
        const existed = entity.collection === 'meta' || entity.collection === 'order'
            || Boolean((plan?.[entity.collection as SyncedCollection] as { id: string }[] | undefined)?.some((item) => item.id === entity.entityId));
        if (!this.applyRemote([entity])) {
            // Not applied (invalid for this device, or the plan was just closed): its version is not
            // recorded and the stored seq stays below it, so the next session pulls it again.
            this.holdSeq = Math.min(this.holdSeq, entity.seq - 1);
            this.unfit.set(key, raw);
            return;
        }
        this.unfit.delete(key);
        if (entity.collection === 'order' && Array.isArray(entity.data)) {
            this.lastOrder.set(entity.entityId, entity.data as string[]);
        } else if (!existed && entity.data !== null) {
            const order = this.lastOrder.get(entity.collection);
            if (order?.includes(entity.entityId) && !this.pending.has(keyOf('order', entity.collection))) {
                // Its list order arrived first (catch-up pages run by seq, and an object edited again
                // after being placed comes later): place it now, where the partner put it.
                this.applyRemote([{ collection: 'order', entityId: entity.collection, data: order }]);
            }
        }
        if (entity.collection === 'order' && (this.outdated !== null || this.heldBack)) {
            // It may place objects this device held back: applied now, applied again after the update.
            this.holdSeq = Math.min(this.holdSeq, entity.seq - 1);
            return;
        }
        if (entity.collection === 'order') {
            this.appliedOrder.set(entity.entityId, entity.seq);
        }
        this.versions.set(key, entity.version);
        this.saveVersions();
        if (entity.collection === 'images' || entity.collection === 'teams') {
            // A new or changed picture row: its picture may be ready now — no waiting out an old backoff.
            const data = entity.data as { asset?: string; logoAsset?: string } | null;
            const hash = entity.collection === 'images' ? data?.asset : data?.logoAsset;
            // A new picture: no waiting out an old backoff. Other edits of the row (moving corners,
            // renaming a team) change nothing about the picture and keep its schedule.
            if (hash && !this.knownPictures.has(hash)) {
                this.knownPictures.add(hash);
                if (this.assetRetry.get(hash)?.at !== Number.POSITIVE_INFINITY) {
                    this.assetRetry.delete(hash);
                }
            }
            this.scheduleEnsureAssets();
        }
    }

    /** Apply server state to the open plan — only if it is this session's plan. */
    applyRemote(entities: { collection: RemoteCollection; entityId: string; data: unknown | null }[]): boolean {
        if (this.closed || useProject.getState().project?.id !== this.link.projectId) {
            return false;
        }
        const deletes = entities.filter((e) => e.data === null && e.collection !== 'meta' && e.collection !== 'order')
            .map((e) => ({ collection: e.collection as DiffCollection, entityId: e.entityId, data: null }));
        const ops = entities.filter((e) => e.data !== null).map(toLocal).filter((op): op is EntityOp => op !== null);
        const { ops: all, done } = this.homes.arriving(useProject.getState().project!, [...ops, ...deletes]);
        if (all.length === 0) {
            return entities.every((e) => e.data === null);
        }
        const applied = mutate(t('live.remoteChange'), (draft) => {
            applyOps(draft as Project, all);
        }, { remote: true });
        if (!applied) {
            const current = useProject.getState().project;
            // A no-op (already equal) is fine; a rejection is not.
            const unchanged = current && all.map((op) => this.homes.unchanged(current, op)).every((op) => {
                const value = entityOf(current, op) ?? null;
                if (op.entityId === ORDER_ID && Array.isArray(op.data) && Array.isArray(value)) {
                    // An order may name objects not here (yet): it holds when the ones here follow it.
                    const here = new Set(value as string[]);
                    const listed = new Set(op.data as string[]);
                    return same((value as string[]).filter((id) => listed.has(id)), (op.data as string[]).filter((id) => here.has(id)));
                }
                return same(value, op.data);
            });
            if (!unchanged) {
                console.warn('live: remote change rejected locally', all.map((op) => `${op.collection}:${op.entityId}`));
                return false;
            }
        }
        done();
        return true;
    }

    private onBriefing(message: BriefingMessage) {
        // Only owners and admins can send on the channel (realtime policy / loopback check).
        if (this.closed || typeof message.from !== 'string' || message.from === this.clientId) {
            return;
        }
        if (message.leading === false) {
            if (useLive.getState().leaderId === message.from) {
                // Stepping back for another admin hands the followers over instead of dropping them.
                const to = typeof message.to === 'string' && message.to !== this.clientId ? message.to : null;
                if (to) {
                    this.setLeader(to, useLive.getState().presence.find((p) => p.clientId === to)?.name ?? null);
                } else {
                    this.setLeader(null, null);
                }
            }
            return;
        }
        if (this.leading) {
            // Two admins started at once: the smaller client id keeps leading, the other yields.
            if (message.from > this.clientId) {
                return;
            }
            this.yieldTo = message.from;
            setLeading(false);
            this.yieldTo = null;
        }
        this.setLeader(message.from, typeof message.name === 'string' ? message.name.slice(0, 40) : null);
        const live = useLive.getState();
        if (!live.following || message.from !== live.leaderId || !Number.isInteger(message.phaseIndex) || message.phaseIndex < 0) {
            return;
        }
        const signature = JSON.stringify([message.phaseIndex, message.camera]);
        if (signature === this.lastApplied) {
            return;
        }
        this.lastApplied = signature;
        const camera = message.camera;
        const validCamera = camera && Array.isArray(camera.center) && camera.center.every(Number.isFinite) && Number.isFinite(camera.zoom) && Number.isFinite(camera.bearing);
        void import('../../features/briefing/briefing').then(({ goToPhase }) => {
            if (this.closed) {
                return;
            }
            if (useUi.getState().mode !== 'briefing') {
                void import('../../features/workspace/modes').then(({ setMode }) => setMode('briefing'));
            }
            goToPhase(message.phaseIndex, true);
            if (validCamera) {
                mapRef.current?.easeTo({ center: camera.center, zoom: camera.zoom, bearing: camera.bearing, duration: 600 });
            }
        });
    }

    async close() {
        this.closed = true;
        this.life.abort();
        window.clearInterval(this.heartbeat);
        stopCameraShare?.();
        stopCameraShare = null;
        this.stop.forEach((fn) => fn());
        this.stop = [];
        this.timers.forEach((id) => window.clearTimeout(id));
        this.timers.clear();
        window.clearTimeout(this.versionTimer);
        await this.persistChain;
        await this.writeVersions();
        setBriefingSender(null, () => null);
        this.transport.close();
    }
}

let session: Session | null = null;
let generation = 0;

export function liveSession(): Session | null {
    return session;
}

async function stopSession() {
    const current = session;
    session = null;
    if (current) {
        await current.close();
    }
    resetLive();
}

/** Connect the open plan if it is linked to a live plan (called when the workspace opens). */
export async function connectLive(projectId: string): Promise<void> {
    const token = ++generation;
    const shown = useProject.getState().project;
    await stopSession();
    void openKept(projectId).catch((error) => console.warn('live: kept changes could not be read', error));
    const link = await db.liveLinks.get(projectId);
    if (token !== generation || !link || (link.backend === 'supabase' && !supabaseConfigured())) {
        return;
    }
    // Viewers stay read-only even before (or without) a connection.
    if (link.role === 'viewer') {
        useProject.getState().setReadOnly('viewer');
    }
    const backend = backendFor(link.backend);
    let transport: LiveTransport | null = null;
    if (link.userId === VIEW_USER) {
        // A public view link needs no account.
        try {
            transport = await openView(link);
        } catch (error) {
            console.warn('live: view link not usable', error);
            return;
        }
    }
    const userId = transport ? VIEW_USER : await backend.userId();
    if (token !== generation) {
        return;
    }
    // Another account on this device (or another tab in test mode) never syncs this copy.
    if (userId !== link.userId) {
        useLive.setState({ status: 'off', error: 'other-account' });
        return;
    }
    const next = new Session(link, transport ?? backend.open(link.remoteId), shown?.id === projectId ? shown : null);
    session = next;
    try {
        await next.start();
    } catch (error) {
        console.warn('live: start failed', error);
        useLive.setState({ status: 'offline', error: String(error) });
    }
}

export async function disconnectLive(): Promise<void> {
    generation += 1;
    await stopSession();
}

/** Publish the open plan as a new live plan (this device becomes its owner). */
export async function goLive(kind: 'supabase' | 'loopback'): Promise<void> {
    const before = useProject.getState().project;
    if (!before || useProject.getState().readOnly) {
        return;
    }
    await flushNow();
    if (savedAs(before.id) !== before.id) {
        // Its saves go to a copy (a newer app took the original over): nothing to publish from here.
        throw new Error('newer');
    }
    const backend = backendFor(kind);
    const userId = await backend.userId();
    if (!userId) {
        throw new Error('unauthenticated');
    }
    const remoteId = await backend.createPlan(before.name, before.areaId, displayName());
    const link: LiveLinkRow = { projectId: before.id, remoteId, role: 'owner', backend: kind, lastSeq: 0, name: before.name, userId };
    await db.liveLinks.put(link);
    await connectLive(before.id);
    // Snapshot what is open now (edits made while creating the plan included).
    const project = useProject.getState().project;
    if (project && project.id === before.id) {
        await saveProject(project);
        session?.enqueue(snapshotOps(project));
    }
}

/** Join with an invite code: download the live plan, store it locally and open it. */
export async function joinLive(code: string, kind: 'supabase' | 'loopback', onProgress?: (count: number) => void): Promise<{ project: Project; info: JoinInfo; alreadyMember: boolean }> {
    const backend = backendFor(kind);
    const userId = await backend.userId();
    if (!userId) {
        throw new Error('unauthenticated');
    }
    const info = await backend.redeem(code, displayName());
    // Reuse this account's existing copy of the plan; other accounts get their own copy.
    const existing = (await db.liveLinks.where('remoteId').equals(info.planId).toArray()).find((link) => link.userId === userId);
    if (existing) {
        await db.liveLinks.update(existing.projectId, { role: existing.role === 'owner' ? 'owner' : info.role });
        const stored = await db.projects.get(existing.projectId);
        if (stored) {
            return { project: stored.data, info, alreadyMember: true };
        }
    }
    const transport = backend.open(info.planId);
    let entities: RemoteEntity[];
    try {
        entities = await pullAll(transport, onProgress);
    } finally {
        transport.close();
    }
    const project = projectFromEntities(entities, info);
    await saveProject(project);
    // The versions this copy is based on, so the first edit isn't mistaken for a clash.
    await kvSet(versionsKey(project.id), Object.fromEntries(entities.map((e) => [keyOf(e.collection, e.entityId), e.version])));
    await db.liveLinks.put({ projectId: project.id, remoteId: info.planId, role: info.role, backend: kind, lastSeq: entities.reduce((max, e) => Math.max(max, e.seq), 0), name: info.name, userId });
    await storeHomes(project);
    return { project, info, alreadyMember: false };
}

/**
 * Stop syncing this plan on this device. The local copy stays as it is; what was not sent is also
 * set aside as a list (it can be exported or saved as a plan of its own).
 */
export async function unlinkLive(projectId: string, reason: ShelfReason = 'unlinked'): Promise<void> {
    const name = (await db.liveLinks.get(projectId))?.name ?? '';
    await disconnectLive();
    const rows = await db.liveOutbox.where('projectId').equals(projectId).toArray();
    if (rows.length > 0) {
        const open = useProject.getState().project;
        await keepShelf({ id: uid('shelf'), projectId, planName: open?.id === projectId ? open.name : name, reason, rows, createdAt: new Date().toISOString(), state: 'open' });
    }
    await db.liveLinks.delete(projectId);
    await db.liveOutbox.where('projectId').equals(projectId).delete();
    await db.kv.delete(versionsKey(projectId));
    await db.kv.delete(ordersKey(projectId));
    await db.kv.delete(homesKey(projectId));
    await db.kv.delete(resyncKey(projectId));
    await db.kv.where('key').startsWith(`live:stuck:${projectId}|`).delete();
    if (useProject.getState().readOnly === 'viewer') {
        useProject.getState().setReadOnly(false);
    }
}

/** No longer a member, or the plan was ended by its owner: this device keeps its copy and stops syncing. */
async function endMembership(projectId: string, reason: 'removed' | 'ended'): Promise<void> {
    try {
        await unlinkLive(projectId, reason);
    } catch (error) {
        console.warn('live: leaving failed', error);
        return;
    }
    if (useProject.getState().project?.id === projectId) {
        useLive.setState({ error: reason });
    }
    toast(t(reason === 'ended' ? 'live.endedByOwner' : 'live.removed'), { tone: 'warn', action: { label: t('live.conflictOpen'), run: () => useUi.getState().set({ panel: 'live', sheet: 'half' }) } });
}

/** Save set-aside changes as a plan of their own and say where they are. */
export async function keepShelfAsPlan(shelf: Shelf): Promise<void> {
    try {
        const copy = await saveShelfAsPlan(shelf);
        await finishShelf(shelf.id);
        toast(t('live.shelfSaved', { name: copy.name }), { tone: 'ok' });
    } catch (error) {
        console.warn('live: set-aside changes could not be saved', error);
        toast(t('live.shelfFailed'), { tone: 'danger' });
    }
}

/** Ask for the own role now (somebody changed the members). */
export function recheckRole(): void {
    void session?.checkRole();
}

/**
 * The stored copy was changed without the server (a plan taken over by code while offline): with the
 * next connection it follows the server again, objects unknown there included (viewers only).
 */
export async function requestFullResync(projectId: string): Promise<void> {
    await kvSet(resyncKey(projectId), true);
    if (session?.link.projectId === projectId) {
        session.resync();
    }
}

/** End a long wait (server paused, quota) because the user asks. */
export function retryNow(): void {
    session?.retryNow();
}

export async function createInvite(role: 'admin' | 'viewer'): Promise<string> {
    if (!session) {
        throw new Error('offline');
    }
    return session.transport.createInvite(role);
}

export async function sendChat(body: string): Promise<void> {
    const text = body.trim().slice(0, 1000);
    if (session && text && session.role !== 'viewer') {
        await session.transport.sendChat(text);
    }
}

let stopCameraShare: (() => void) | null = null;

/** Lead the briefing: phase changes and (throttled) map moves go to everyone following. */
export function isLeading(): boolean {
    return session?.leading ?? false;
}

export function setLeading(on: boolean) {
    if (!session || session.role === 'viewer' || (!on && !session.leading && useLive.getState().leaderId !== session.clientId)) {
        return;
    }
    session.setLeading(on);
    useLive.setState({ leaderId: on ? session.clientId : null, leaderName: on ? displayName() : null, following: false });
    stopCameraShare?.();
    stopCameraShare = null;
    const map = mapRef.current;
    if (on && map) {
        let timer = 0;
        const share = () => {
            window.clearTimeout(timer);
            timer = window.setTimeout(() => broadcastNow(), 250);
        };
        map.on('moveend', share);
        stopCameraShare = () => {
            window.clearTimeout(timer);
            map.off('moveend', share);
        };
        broadcastNow();
    }
}

export function setFollowing(on: boolean) {
    useLive.setState({ following: on });
}

/** Load pictures held back by the data saver (all missing ones, or the given ones). */
export function loadPictures(hashes?: string[]) {
    session?.loadPictures(hashes);
}

export function myClientId(): string | null {
    return session?.clientId ?? null;
}
