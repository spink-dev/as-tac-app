import type { ChatMessage, LiveRole, Presence } from './state';
import type { BriefingMessage, EditingMessage, HistoryEntry, JoinInfo, LiveAdmin, LiveBackend, LiveError, LiveTransport, Member, OpenInvite, OwnPlan, PictureRefusal, PlanInfo, PullOptions, PushOp, PushResult, RemoteEntity, TransferOptions, TransportHandlers, ViewReader } from './types';
import { getAsset } from '../storage/assets';
import { LIMITS, SYNCED_COLLECTIONS } from '../model/schema';

/**
 * Local test mode: the live protocol between tabs of this browser, no server. A tiny "server"
 * lives in localStorage (serialised with Web Locks) and changes fan out over BroadcastChannel.
 * Each tab is its own user, so roles (admin/viewer) can be tried side by side. Same rules as
 * the real backend: version checks, viewers can't write, chat for admins only.
 */

interface PlanState {
    name: string;
    areaId: string | null;
    seq: number;
    members: Record<string, { role: LiveRole; name: string }>;
    entities: Record<string, RemoteEntity>;
    chat: ChatMessage[];
    /** Later additions; test plans made before them lack these. */
    bans?: Record<string, string>;
    writers?: Record<string, { user: string; name: string; at: number; client: string }>;
    history?: (HistoryEntry & { data: unknown })[];
    historyId?: number;
    pictures?: Record<string, number>;
    view?: { token: string; since: string };
}

const PREFIX = 'as-tac-loopback';
const INVITES = `${PREFIX}:invites`;
/* Same limits as the SQL functions (supabase/migrations). */
const MAX_OPS = 500;
const MAX_ENTITY_BYTES = 192 * 1024;
const MAX_ORDER_BYTES = 256 * 1024;
const MAX_PLAN_BYTES = 5 * 1024 * 1024;
const MAX_PLANS = 5;
const MAX_PICTURES = 6;
const MAX_PICTURE_BYTES = 3 * 1024 * 1024;
const MAX_HISTORY_BYTES = 2 * 1024 * 1024;
const EXPIRE_DAYS = 180;
const ENTITY_ID = /^.{1,80}$/s;

type InviteRow = { planId: string; role: 'admin' | 'viewer'; expires: number; createdBy?: string };

const byteLength = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
const rowBytes = (data: unknown) => (data === null || data === undefined ? 0 : byteLength(data)) + 160;
const fail = (code: string, message: string): LiveError => Object.assign(new Error(`${code} ${message}`), { code, status: 400 });

export interface KeyValue {
    get(key: string): string | null;
    set(key: string, value: string): void;
    remove?(key: string): void;
    keys?(): string[];
}

const browserStore: KeyValue = {
    get: (key) => localStorage.getItem(key),
    set: (key, value) => localStorage.setItem(key, value),
    remove: (key) => localStorage.removeItem(key),
    keys: () => Object.keys(localStorage),
};

/** Per-tab identity (sessionStorage), so two tabs are two people. */
export function loopbackUserId(): string {
    try {
        let id = sessionStorage.getItem(`${PREFIX}:user`);
        if (!id) {
            id = crypto.randomUUID();
            sessionStorage.setItem(`${PREFIX}:user`, id);
        }
        return id;
    } catch {
        return 'tab';
    }
}

/**
 * Test hook: `window.__asTacNet = { latencyMs, kbps, failRate }` makes the test mode behave like
 * a weak mobile link — every request waits for latency plus its size at that speed, and a share
 * of them fail (before the server sees them, or after it applied them with the reply lost).
 * Realtime messages are dropped at the same rate. Off unless a test sets it.
 */
interface NetSim {
    latencyMs?: number;
    kbps?: number;
    failRate?: number;
    /** Every pull, push and role check is refused with this error (quota, read-only, too busy). */
    error?: { status?: number; code?: string; message: string };
}

function netSim(): NetSim | null {
    return typeof window !== 'undefined' ? (window as Window & { __asTacNet?: NetSim }).__asTacNet ?? null : null;
}

/** Bytes and requests that crossed the simulated link (for tests to report). */
function count(bytes: number, direction: 'up' | 'down') {
    const stats = ((window as Window & { __asTacNetStats?: { up: number; down: number; requests: number } }).__asTacNetStats ??= { up: 0, down: 0, requests: 0 });
    stats[direction] += bytes;
    if (direction === 'up') {
        stats.requests += 1;
    }
}

async function travel(bytes: number, signal?: AbortSignal, direction: 'up' | 'down' = 'up'): Promise<void> {
    const sim = netSim();
    if (!sim) {
        return;
    }
    count(bytes, direction);
    const ms = (sim.latencyMs ?? 0) + (sim.kbps ? (bytes * 8) / sim.kbps : 0);
    await new Promise<void>((resolve, reject) => {
        const timer = window.setTimeout(resolve, ms);
        signal?.addEventListener('abort', () => {
            window.clearTimeout(timer);
            reject(new DOMException('aborted', 'AbortError'));
        }, { once: true });
    });
}

function refuseIfAsked() {
    const error = netSim()?.error;
    if (error) {
        throw Object.assign(new Error(error.message), { status: error.status, code: error.code });
    }
}

const unlucky = () => Math.random() < (netSim()?.failRate ?? 0);

async function locked<T>(name: string, fn: () => T | Promise<T>): Promise<T> {
    const locks = (navigator as Navigator & { locks?: LockManager }).locks;
    return locks ? locks.request(`${PREFIX}:${name}`, async () => fn()) : fn();
}

function code(): string {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = crypto.getRandomValues(new Uint8Array(8));
    return Array.from(bytes, (b) => alphabet[b % 32]).join('');
}

export class LoopbackBackend implements LiveBackend {
    readonly kind = 'loopback' as const;
    constructor(private store: KeyValue = browserStore, private user = loopbackUserId()) {}

    private read(planId: string): PlanState | null {
        const raw = this.store.get(`${PREFIX}:plan:${planId}`);
        return raw ? JSON.parse(raw) as PlanState : null;
    }

    private write(planId: string, state: PlanState) {
        this.store.set(`${PREFIX}:plan:${planId}`, JSON.stringify(state));
    }

    async userId(): Promise<string | null> {
        return this.user;
    }

    async createPlan(name: string, areaId: string | null, displayName: string): Promise<string> {
        if (this.plans().filter(([, state]) => state.members[this.user]?.role === 'owner').length >= MAX_PLANS) {
            throw new Error('P0001 limit');
        }
        const id = crypto.randomUUID();
        this.write(id, { name, areaId, seq: 0, members: { [this.user]: { role: 'owner', name: displayName } }, entities: {}, chat: [] });
        return id;
    }

    async redeem(input: string, displayName: string): Promise<JoinInfo> {
        const invites = JSON.parse(this.store.get(INVITES) ?? '{}') as Record<string, InviteRow>;
        const invite = invites[input.trim().toUpperCase()];
        if (!invite || invite.expires < Date.now()) {
            throw new Error('invite');
        }
        return locked(invite.planId, () => {
            const state = this.read(invite.planId);
            // The invite is only as good as its creator's current role (owner, or admin for viewers).
            const creator = invite.createdBy ? state?.members[invite.createdBy]?.role : undefined;
            if (!state || !creator || !(creator === 'owner' || (invite.role === 'viewer' && creator === 'admin'))) {
                throw new Error('invite');
            }
            // Codes only add new members; an existing member keeps their role (owner decides roles).
            if (state.bans?.[this.user] !== undefined) {
                throw new Error('invite');
            }
            const role: LiveRole = state.members[this.user]?.role ?? invite.role;
            state.members[this.user] = { role, name: displayName };
            this.write(invite.planId, state);
            return { planId: invite.planId, name: state.name, areaId: state.areaId, role };
        });
    }

    open(planId: string): LiveTransport {
        return new LoopbackTransport(this, planId, this.user);
    }

    private plans(): [string, PlanState][] {
        const prefix = `${PREFIX}:plan:`;
        return (this.store.keys?.() ?? []).filter((key) => key.startsWith(prefix)).map((key) => [key.slice(prefix.length), JSON.parse(this.store.get(key)!) as PlanState]);
    }

    async ownPlans(): Promise<OwnPlan[]> {
        return this.plans().filter(([, state]) => state.members[this.user]).map(([planId, state]) => ({ planId, name: state.name, areaId: state.areaId, role: state.members[this.user].role }));
    }

    viewer(token: string): ViewReader {
        const find = () => {
            const found = this.plans().find(([, state]) => state.view?.token === token);
            if (!found) {
                throw fail('AT005', 'view-link');
            }
            return { planId: found[0], state: found[1] };
        };
        return {
            pull: async (since, limit, signal) => {
                await travel(200, signal);
                refuseIfAsked();
                if (unlucky()) {
                    throw new TypeError('Failed to fetch');
                }
                const { planId, state } = find();
                const rows = this.entities(planId, since).slice(0, limit).map((entity) => ({ ...entity, clientId: null }));
                await travel(JSON.stringify(rows).length, signal, 'down');
                return { planId, name: state.name, areaId: state.areaId, seq: state.seq, rows };
            },
            picture: async (hash) => {
                const { planId } = find();
                const cache = await openAssets();
                const stored = await cache?.match(assetUrl(planId, hash));
                return stored ? stored.blob() : null;
            },
        };
    }

    /* Server-side operations, used by the transport. */

    /** Change a plan as one of these roles (`null` result: delete it). */
    private change<T>(planId: string, user: string, roles: LiveRole[], fn: (state: PlanState) => T, drop = false): Promise<T> {
        return locked(planId, () => {
            const state = this.read(planId);
            const role = state?.members[user]?.role;
            if (!state || !role || !roles.includes(role)) {
                throw new Error('forbidden');
            }
            const result = fn(state);
            if (drop) {
                this.store.remove?.(`${PREFIX}:plan:${planId}`);
            } else {
                this.write(planId, state);
            }
            return result;
        });
    }

    private invites(): Record<string, InviteRow> {
        return JSON.parse(this.store.get(INVITES) ?? '{}') as Record<string, InviteRow>;
    }

    private dropInvites(match: (row: InviteRow, code: string) => boolean) {
        this.store.set(INVITES, JSON.stringify(Object.fromEntries(Object.entries(this.invites()).filter(([c, row]) => !match(row, c)))));
    }

    whoAmI(planId: string, user: string): { role: LiveRole | null; ended: boolean } {
        const state = this.read(planId);
        return { role: state?.members[user]?.role ?? null, ended: !state };
    }

    /** Same answers as `live_picture_reserve`. */
    reservePicture(planId: string, user: string, hash: string, bytes: number): Promise<'ok' | PictureRefusal> {
        return this.change(planId, user, ['owner', 'admin'], (state) => {
            const used = new Set(Object.values(state.entities).flatMap((entity) => {
                const data = entity.data as { asset?: string; logoAsset?: string } | null;
                return [data?.asset, data?.logoAsset].filter((h): h is string => Boolean(h));
            }));
            // Pictures nobody shows any more make way.
            const kept = Object.fromEntries(Object.entries(state.pictures ?? {}).filter(([h]) => h !== hash && used.has(h)));
            if (Object.keys(kept).length >= MAX_PICTURES) {
                return 'count';
            }
            if (Object.values(kept).reduce((sum, size) => sum + size, bytes) > MAX_PICTURE_BYTES) {
                return 'bytes';
            }
            state.pictures = { ...kept, [hash]: bytes };
            return 'ok';
        });
    }

    adminFor(planId: string, user: string, notify: () => void, refused: () => PictureRefusal[]): LiveAdmin {
        const both: LiveRole[] = ['owner', 'admin'];
        const others = (state: PlanState, target: string) => {
            if (target === user || !state.members[target]) {
                throw new Error('P0001 role');
            }
            return state.members[target];
        };
        const told = async (work: Promise<unknown>) => {
            await work;
            notify();
        };
        return {
            info: async (): Promise<PlanInfo> => {
                const state = this.read(planId);
                const sizes = Object.values(state?.pictures ?? {});
                return {
                    role: state?.members[user]?.role ?? null, ended: !state,
                    bytes: state ? Object.values(state.entities).reduce((sum, entity) => sum + rowBytes(entity.data), 0) : 0, maxBytes: MAX_PLAN_BYTES,
                    pictures: sizes.length, maxPictures: MAX_PICTURES, pictureBytes: sizes.reduce((sum, size) => sum + size, 0), maxPictureBytes: MAX_PICTURE_BYTES,
                    expireDays: EXPIRE_DAYS, viewSince: state?.view?.since ?? null,
                };
            },
            members: async (): Promise<Member[]> => {
                const state = this.read(planId);
                return state?.members[user] ? Object.entries(state.members).map(([userId, member]) => ({ userId, name: member.name, role: member.role, me: userId === user })) : [];
            },
            setRole: (target, role) => told(this.change(planId, user, ['owner'], (state) => {
                others(state, target).role = role;
                if (role === 'viewer') {
                    this.dropInvites((row) => row.planId === planId && row.createdBy === target);
                }
            })),
            remove: (target) => told(this.change(planId, user, ['owner'], (state) => {
                state.bans = { ...state.bans, [target]: others(state, target).name };
                delete state.members[target];
                this.dropInvites((row) => row.planId === planId);
            })),
            transfer: (target) => told(this.change(planId, user, ['owner'], (state) => {
                const next = others(state, target);
                if (next.role !== 'admin') {
                    throw new Error('P0001 role');
                }
                next.role = 'owner';
                state.members[user].role = 'admin';
                this.dropInvites((row) => row.planId === planId && row.role === 'admin');
            })),
            leave: () => told(this.change(planId, user, ['admin', 'viewer'], (state) => {
                delete state.members[user];
                this.dropInvites((row) => row.planId === planId && row.createdBy === user);
            })),
            end: async () => {
                await this.change(planId, user, ['owner'], () => this.dropInvites((row) => row.planId === planId), true);
                const cache = await openAssets();
                for (const request of await cache?.keys() ?? []) {
                    if (request.url.startsWith(assetUrl(planId, ''))) {
                        await cache?.delete(request);
                    }
                }
                notify();
            },
            invites: async (): Promise<OpenInvite[]> => {
                const role = this.role(planId, user);
                if (!role || !both.includes(role)) {
                    throw new Error('forbidden');
                }
                return Object.entries(this.invites()).filter(([, row]) => row.planId === planId && row.expires > Date.now() && (role === 'owner' || row.createdBy === user))
                    .map(([c, row]) => ({ code: c, role: row.role, expiresAt: new Date(row.expires).toISOString() }));
            },
            revokeInvite: (target) => this.change(planId, user, both, (state) => this.dropInvites((row, c) => c === target && row.planId === planId && (state.members[user].role === 'owner' || row.createdBy === user))),
            banned: () => this.change(planId, user, ['owner'], (state) => Object.entries(state.bans ?? {}).map(([userId, name]) => ({ userId, name }))),
            unban: (target) => this.change(planId, user, ['owner'], (state) => {
                delete state.bans?.[target];
            }),
            history: async (before, limit) => {
                const role = this.role(planId, user);
                const rows = role && both.includes(role) ? this.read(planId)?.history ?? [] : [];
                return rows.filter((row) => before === null || Number(row.id) < Number(before)).slice(-limit).reverse().map(({ data: _data, ...entry }) => entry);
            },
            historyData: async (id) => {
                const role = this.role(planId, user);
                return role && both.includes(role) ? this.read(planId)?.history?.find((row) => row.id === id)?.data ?? null : null;
            },
            createViewLink: () => this.change(planId, user, ['owner'], (state) => {
                const token = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24)))).replace(/\+/g, '-').replace(/\//g, '_');
                state.view = { token, since: new Date().toISOString() };
                return token;
            }),
            closeViewLink: () => this.change(planId, user, ['owner'], (state) => {
                delete state.view;
            }),
            refusedPictures: refused,
        };
    }

    /** Same rules as the trigger `live_keep_history`. */
    private keepHistory(state: PlanState, key: string, current: RemoteEntity, next: PushOp, user: string, clientId: string) {
        if (current.collection === 'order' || current.data === null || JSON.stringify(current.data) === JSON.stringify(next.data)) {
            return;
        }
        const history = state.history ??= [];
        const now = Date.now();
        const writer = state.writers?.[key];
        const mine = history.filter((row) => row.collection === current.collection && row.entityId === current.entityId);
        if (next.data !== null && writer?.user === user && writer.client === clientId && now - writer.at < 120000 && mine.length && now - Date.parse(mine[mine.length - 1].replacedAt) < 600000) {
            return;
        }
        const data = current.data as { label?: string; name?: string; text?: string };
        state.historyId = (state.historyId ?? 0) + 1;
        history.push({
            id: String(state.historyId), collection: current.collection, entityId: current.entityId, label: String(data.label || data.name || data.text || '').slice(0, 60), data: current.data,
            writer: writer?.name ?? '', writtenAt: new Date(writer?.at ?? now).toISOString(), replacer: state.members[user]?.name ?? '', replacedAt: new Date(now).toISOString(), removed: next.data === null,
        });
        const drop = new Set(mine.slice(0, Math.max(0, mine.length - 19)).map((row) => row.id));
        state.history = history.filter((row) => !drop.has(row.id));
        let bytes = 0;
        const from = state.history.findLastIndex((row) => (bytes += byteLength(row.data) + 200) > MAX_HISTORY_BYTES);
        state.history.splice(0, from + 1);
    }

    role(planId: string, user: string): LiveRole | null {
        return this.read(planId)?.members[user]?.role ?? null;
    }

    entities(planId: string, since: number): RemoteEntity[] {
        const state = this.read(planId);
        return state ? Object.values(state.entities).filter((e) => e.seq > since).sort((a, b) => a.seq - b.seq) : [];
    }

    apply(planId: string, user: string, ops: PushOp[], clientId: string): Promise<{ result: PushResult; changed: RemoteEntity[] }> {
        return locked(planId, () => {
            const state = this.read(planId);
            const role = state?.members[user]?.role;
            if (!state || (role !== 'owner' && role !== 'admin')) {
                throw new Error('forbidden');
            }
            if (!Array.isArray(ops) || ops.length > MAX_OPS) {
                throw new Error('batch');
            }
            // Validate the whole batch first: the server rolls back on any bad change.
            for (const op of ops) {
                const data = op.data as { id?: unknown } | null;
                if (typeof op.entityId !== 'string' || !ENTITY_ID.test(op.entityId)) {
                    throw new Error('22023 invalid entity id');
                }
                if (data !== null && typeof data !== 'object') {
                    throw new Error('23514 violates check constraint');
                }
                const size = rowBytes(data);
                if (size - 160 > (op.collection === 'order' ? MAX_ORDER_BYTES : MAX_ENTITY_BYTES) && size > rowBytes(state.entities[`${op.collection}:${op.entityId}`]?.data)) {
                    throw fail('AT001', 'limit: object too large');
                }
                if (op.collection !== 'meta' && op.collection !== 'order' && data && !Array.isArray(data) && data.id !== op.entityId) {
                    throw new Error('22023 entity id mismatch');
                }
            }
            const isLive = (entity: RemoteEntity | undefined) => (entity && entity.data !== null ? 1 : 0);
            for (const collection of SYNCED_COLLECTIONS) {
                // Net change of the whole call; what will come back as a conflict counts for nothing.
                const own = ops.filter((op) => op.collection === collection && (state.entities[`${collection}:${op.entityId}`]?.version ?? 0) === op.base);
                const net = own.reduce((sum, op) => sum + (op.data !== null ? 1 : 0) - isLive(state.entities[`${collection}:${op.entityId}`]), 0);
                if (net > 0 && net + Object.values(state.entities).filter((entity) => entity.collection === collection && isLive(entity)).length > LIMITS[collection]) {
                    throw fail('AT006', 'limit: too many');
                }
            }
            const result: PushResult = { applied: [], conflicts: [] };
            const changed: RemoteEntity[] = [];
            const writers = state.writers ??= {};
            let growth = 0;
            for (const op of ops) {
                const key = `${op.collection}:${op.entityId}`;
                const current = state.entities[key];
                if ((current?.version ?? 0) !== op.base) {
                    result.conflicts.push({ collection: op.collection, entityId: op.entityId, version: current?.version ?? 0, data: current?.data ?? null, by: writers[key]?.name ?? null });
                    continue;
                }
                state.seq += 1;
                const entity: RemoteEntity = { collection: op.collection, entityId: op.entityId, data: op.data, version: (current?.version ?? 0) + 1, seq: state.seq, clientId };
                if (current) {
                    this.keepHistory(state, key, current, op, user, clientId);
                }
                growth += rowBytes(op.data) - (current ? rowBytes(current.data) : 0);
                writers[key] = { user, name: state.members[user].name, at: Date.now(), client: clientId };
                state.entities[key] = entity;
                if (op.collection === 'meta' && op.data && typeof op.data === 'object') {
                    const meta = op.data as { name?: string; areaId?: string | null };
                    state.name = meta.name || state.name;
                    state.areaId = meta.areaId ?? null;
                }
                changed.push(entity);
                result.applied.push({ collection: op.collection, entityId: op.entityId, version: entity.version, seq: entity.seq });
            }
            if (growth > 0 && Object.values(state.entities).reduce((sum, entity) => sum + rowBytes(entity.data), 0) > MAX_PLAN_BYTES) {
                throw fail('AT002', 'plan full');
            }
            this.write(planId, state);
            return { result, changed };
        });
    }

    invite(planId: string, user: string, role: 'admin' | 'viewer'): string {
        const r = this.role(planId, user);
        // Admin invites are owner-only; admins may invite viewers.
        if (r !== 'owner' && !(r === 'admin' && role === 'viewer')) {
            throw new Error('forbidden');
        }
        const invites = JSON.parse(this.store.get(INVITES) ?? '{}') as Record<string, InviteRow>;
        const c = code();
        invites[c] = { planId, role, expires: Date.now() + 24 * 3600 * 1000, createdBy: user };
        this.store.set(INVITES, JSON.stringify(invites));
        return c;
    }

    chat(planId: string, user: string): ChatMessage[] {
        const r = this.role(planId, user);
        return r === 'owner' || r === 'admin' ? this.read(planId)?.chat ?? [] : [];
    }

    addChat(planId: string, user: string, body: string): Promise<ChatMessage> {
        return locked(planId, () => {
            const state = this.read(planId);
            const member = state?.members[user];
            if (!state || !member || member.role === 'viewer') {
                throw new Error('forbidden');
            }
            const message: ChatMessage = { id: crypto.randomUUID(), author: user, authorName: member.name, body: body.slice(0, 1000), createdAt: new Date().toISOString() };
            state.chat = [...state.chat.slice(-199), message];
            this.write(planId, state);
            return message;
        });
    }
}

type Wire =
    | { type: 'entity'; entity: RemoteEntity }
    | { type: 'presence'; person: Presence; user: string }
    | { type: 'leave'; clientId: string }
    | { type: 'hello' }
    | { type: 'briefing'; message: BriefingMessage; user: string }
    | { type: 'chat'; message: ChatMessage }
    | { type: 'members' }
    | { type: 'editing'; message: EditingMessage; user: string };

const assetUrl = (planId: string, hash: string) => `https://loopback.invalid/${planId}/${hash}`;

/*
 * Test mode keeps a "server copy" of pictures in Cache Storage, so transfers cross the
 * simulated link like on a real server (and a test can remove a device's own copy).
 */
async function openAssets(): Promise<Cache | null> {
    return typeof caches === 'undefined' ? null : caches.open(`${PREFIX}:assets`).catch(() => null);
}

class LoopbackTransport implements LiveTransport {
    readonly kind = 'loopback' as const;
    private channel: BroadcastChannel;
    private handlers: TransportHandlers | null = null;
    private people = new Map<string, { person: Presence; seen: number }>();
    private me: Presence | null = null;
    private timer = 0;
    /** Leaving the page (reload, close) says goodbye right away instead of after the timeout. */
    private readonly onPageHide = () => {
        if (this.me) {
            this.post({ type: 'leave', clientId: this.me.clientId });
        }
    };

    private refused = new Map<string, PictureRefusal>();
    readonly admin: LiveAdmin;

    constructor(private server: LoopbackBackend, readonly planId: string, private user: string) {
        this.channel = new BroadcastChannel(`${PREFIX}:${planId}`);
        this.admin = server.adminFor(planId, user, () => this.post({ type: 'members' }), () => [...this.refused.values()]);
    }

    async myRole(signal?: AbortSignal): Promise<{ role: LiveRole | null; ended?: boolean }> {
        await travel(200, signal);
        refuseIfAsked();
        if (unlucky()) {
            throw new TypeError('Failed to fetch');
        }
        return this.server.whoAmI(this.planId, this.user);
    }

    announceEditing(message: EditingMessage): void {
        this.post({ type: 'editing', message, user: this.user });
    }

    async pull(since: number, options: PullOptions): Promise<RemoteEntity[]> {
        await travel(200, options.signal);
        refuseIfAsked();
        if (unlucky()) {
            throw new TypeError('Failed to fetch');
        }
        if (!this.server.role(this.planId, this.user)) {
            throw new Error('forbidden');
        }
        const page = this.server.entities(this.planId, since)
            .filter((entity) => !options.exclude || entity.clientId !== options.exclude)
            .slice(0, options.limit);
        await travel(JSON.stringify(page).length, options.signal, 'down');
        return page;
    }

    async push(ops: PushOp[], clientId: string, signal?: AbortSignal): Promise<PushResult> {
        await travel(JSON.stringify(ops).length, signal);
        refuseIfAsked();
        if (unlucky()) {
            throw new TypeError('Failed to fetch');
        }
        const { result, changed } = await this.server.apply(this.planId, this.user, ops, clientId);
        for (const entity of changed) {
            this.post({ type: 'entity', entity });
        }
        if (unlucky()) {
            // Applied on the server, but the reply never arrives.
            throw new TypeError('Failed to fetch');
        }
        await travel(JSON.stringify(result).length, signal, 'down');
        return result;
    }

    async subscribe(handlers: TransportHandlers): Promise<void> {
        this.handlers = handlers;
        this.channel.onmessage = (event: MessageEvent<Wire>) => this.receive(event.data);
        // Presence heartbeat; people not heard from for 15 s are gone.
        this.timer = window.setInterval(() => {
            if (this.me) {
                this.post({ type: 'presence', person: this.me, user: this.user });
            }
            this.prune();
        }, 5000);
        this.post({ type: 'hello' });
        window.addEventListener('pagehide', this.onPageHide);
        handlers.status(true);
    }

    private post(message: Wire) {
        this.channel.postMessage(message);
    }

    private emitPresence() {
        const list = [...this.people.values()].map((entry) => entry.person);
        if (this.me) {
            list.unshift(this.me);
        }
        this.handlers?.presence(list);
    }

    private prune() {
        const now = Date.now();
        let changed = false;
        for (const [id, entry] of this.people) {
            if (now - entry.seen > 15000) {
                this.people.delete(id);
                changed = true;
            }
        }
        if (changed) {
            this.emitPresence();
        }
    }

    private receive(message: Wire) {
        const role = this.server.role(this.planId, this.user);
        if (message.type === 'members') {
            // Also for someone who was just removed: that is how they learn about it.
            this.handlers?.members?.();
            return;
        }
        if (!role || !this.handlers) {
            return;
        }
        switch (message.type) {
            case 'entity':
                // A weak link loses realtime messages too; catch-up has to fill the gap.
                if (!unlucky()) {
                    this.handlers.entity(message.entity);
                }
                break;
            case 'presence': {
                // Roles come from the membership list, never from what a peer claims.
                const senderRole = this.server.role(this.planId, message.user);
                if (!senderRole) {
                    break;
                }
                const person: Presence = { clientId: String(message.person.clientId), name: String(message.person.name ?? '').slice(0, 40), color: String(message.person.color ?? '#888888'), role: senderRole, userId: message.user };
                this.people.set(person.clientId, { person, seen: Date.now() });
                this.emitPresence();
                break;
            }
            case 'leave':
                this.people.delete(message.clientId);
                this.emitPresence();
                break;
            case 'hello':
                if (this.me) {
                    this.post({ type: 'presence', person: this.me, user: this.user });
                }
                break;
            case 'briefing': {
                // Only admins may lead a presentation (mirrors the realtime channel policy).
                const senderRole = this.server.role(this.planId, message.user);
                if (senderRole === 'owner' || senderRole === 'admin') {
                    this.handlers.briefing(message.message);
                }
                break;
            }
            case 'editing': {
                const senderRole = this.server.role(this.planId, message.user);
                if (role !== 'viewer' && (senderRole === 'owner' || senderRole === 'admin')) {
                    this.handlers.editing?.(message.message);
                }
                break;
            }
            case 'chat':
                if (role !== 'viewer') {
                    this.handlers.chat(message.message);
                }
                break;
        }
    }

    track(me: Presence): void {
        this.me = me;
        this.post({ type: 'presence', person: me, user: this.user });
        this.emitPresence();
    }

    broadcast(message: BriefingMessage): void {
        this.post({ type: 'briefing', message, user: this.user });
    }

    async createInvite(role: 'admin' | 'viewer'): Promise<string> {
        return this.server.invite(this.planId, this.user, role);
    }

    async chatHistory(): Promise<ChatMessage[]> {
        return this.server.chat(this.planId, this.user);
    }

    async sendChat(body: string): Promise<void> {
        const message = await this.server.addChat(this.planId, this.user, body);
        this.post({ type: 'chat', message });
        this.handlers?.chat(message);
    }

    private assetUrl(hash: string): string {
        return assetUrl(this.planId, hash);
    }

    async hasAsset(hash: string): Promise<boolean> {
        await travel(200);
        const cache = await openAssets();
        return Boolean(cache && await cache.match(this.assetUrl(hash)));
    }

    async uploadAsset(hash: string, blob: Blob, options: TransferOptions = {}): Promise<void> {
        const cache = await openAssets();
        if (!cache || await cache.match(this.assetUrl(hash))) {
            options.onProgress?.({ done: blob.size, total: blob.size });
            return;
        }
        const answer = await this.server.reservePicture(this.planId, this.user, hash, blob.size);
        if (answer !== 'ok') {
            this.refused.set(hash, answer);
            throw Object.assign(new Error(`picture-${answer}`), { permanent: true });
        }
        this.refused.delete(hash);
        await this.travelPieces(blob.size, 'up', options);
        await cache.put(this.assetUrl(hash), new Response(blob, { headers: { 'content-type': blob.type } }));
    }

    async downloadAsset(hash: string, options: TransferOptions = {}): Promise<Blob | null> {
        const cache = await openAssets();
        const response = cache ? await cache.match(this.assetUrl(hash)) : undefined;
        if (!response) {
            // Older test plans: the picture only exists in this browser's own store.
            return (await getAsset(hash))?.blob ?? null;
        }
        const blob = await response.blob();
        await this.travelPieces(blob.size, 'down', options);
        return blob;
    }

    /** Move `size` bytes over the simulated link in 512 KB pieces (each may fail and is retried). */
    private async travelPieces(size: number, direction: 'up' | 'down', options: TransferOptions) {
        const piece = 512 * 1024;
        let done = 0;
        let failures = 0;
        while (done < size) {
            const length = Math.min(piece, size - done);
            try {
                await travel(length, options.signal, direction);
                if (unlucky()) {
                    throw new TypeError('Failed to fetch');
                }
                done += length;
                failures = 0;
                options.onProgress?.({ done, total: size });
            } catch (error) {
                failures += 1;
                if (options.signal?.aborted || failures >= 5) {
                    throw error;
                }
                // Like the real transfer: a pause before the piece is tried again.
                await new Promise((resolve) => window.setTimeout(resolve, 500 * failures));
            }
        }
    }

    close(): void {
        if (this.me) {
            this.post({ type: 'leave', clientId: this.me.clientId });
        }
        window.clearInterval(this.timer);
        window.removeEventListener('pagehide', this.onPageHide);
        this.channel.close();
        this.handlers = null;
    }
}
