import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js';
import type { ChatMessage, LiveRole, Presence } from './state';
import type { BriefingMessage, EditingMessage, HistoryEntry, JoinInfo, LiveAdmin, LiveBackend, LiveError, LiveTransport, Member, OpenInvite, OwnPlan, PictureRefusal, PlanInfo, PullOptions, PushOp, PushResult, RemoteCollection, RemoteEntity, TransferOptions, TransportHandlers, ViewReader } from './types';
import { rangeDownload, TUS_PIECE, tusUpload } from './transfer';
import { captchaToken } from './turnstile';

/**
 * Supabase backend. Only the public URL and the publishable key reach the browser (build-time
 * env); every write is an RPC that checks the caller's role (supabase/migrations/*_live.sql).
 * The client library is loaded on demand, so plans without live mode never download it.
 */
const URL_ = import.meta.env.VITE_SUPABASE_URL as string | undefined;
const KEY = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY as string | undefined;

/** A legacy JWT key names its role inside the token: never use a service_role key in a browser. */
function secretKey(key: string): boolean {
    if (/service_role|sb_secret/i.test(key)) {
        return true;
    }
    const parts = key.split('.');
    if (parts.length === 3) {
        try {
            const payload = JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'))) as { role?: unknown };
            return payload.role === 'service_role';
        } catch {
            return false;
        }
    }
    return false;
}

export function supabaseConfigured(): boolean {
    return Boolean(URL_ && KEY && !secretKey(KEY));
}

/** Storage says "no such object" (as opposed to: could not ask). */
function missingObject(error: { message?: string; statusCode?: string | number } | null): boolean {
    // Storage also reports invalid tokens with statusCode 400: only the wording or a 404 means "missing".
    return Boolean(error && (/not.?found|does not exist/i.test(error.message ?? '') || ['404', 404].includes(error.statusCode ?? '')));
}

let client: Promise<SupabaseClient> | null = null;

/** Wait for the first byte of an answer; long enough for a slow upload of the request itself. */
const FIRST_BYTE_MS = 60000;
/** Then: no byte for this long means the connection is dead (mobile links stall silently). */
const STALL_MS = 30000;

function bodySize(body: BodyInit | null | undefined): number | null {
    if (body == null) {
        return 0;
    }
    if (typeof body === 'string') {
        return body.length;
    }
    if (body instanceof Blob) {
        return body.size;
    }
    if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
        return body.byteLength;
    }
    // FormData and streams: unknown size.
    return null;
}

/**
 * `fetch` for the Supabase client on weak links: a request is cut only when it stops receiving
 * data, never because it is merely slow, so large answers still arrive over EDGE.
 */
export function stallFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
    const controller = new AbortController();
    const outer = init.signal;
    if (outer?.aborted) {
        controller.abort(outer.reason);
    }
    outer?.addEventListener('abort', () => controller.abort(outer.reason), { once: true });
    const size = bodySize(init.body);
    // Sending the request body itself takes time on a slow uplink (about 1 KB/s assumed).
    const firstByte = size === null ? 10 * 60 * 1000 : FIRST_BYTE_MS + size;
    let timer = setTimeout(() => controller.abort(new DOMException('stalled', 'TimeoutError')), firstByte);
    return fetch(input, { ...init, signal: controller.signal }).then((response) => {
        clearTimeout(timer);
        // "No content" (functions that return nothing): some browsers still hand over an empty body, which `Response` refuses.
        if (!response.body || response.status === 204 || response.status === 205) {
            return response;
        }
        const reader = response.body.getReader();
        const arm = () => {
            clearTimeout(timer);
            timer = setTimeout(() => controller.abort(new DOMException('stalled', 'TimeoutError')), STALL_MS);
        };
        arm();
        const body = new ReadableStream<Uint8Array>({
            async pull(sink) {
                try {
                    const { value, done } = await reader.read();
                    if (done) {
                        clearTimeout(timer);
                        sink.close();
                        return;
                    }
                    arm();
                    sink.enqueue(value);
                } catch (error) {
                    clearTimeout(timer);
                    sink.error(error);
                }
            },
            cancel(reason) {
                clearTimeout(timer);
                return reader.cancel(reason);
            },
        });
        return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    }, (error: unknown) => {
        clearTimeout(timer);
        throw error;
    });
}

export function supabaseClient(): Promise<SupabaseClient> {
    if (!supabaseConfigured()) {
        return Promise.reject(new Error('not-configured'));
    }
    client ??= import('@supabase/supabase-js').then(({ createClient }) => createClient(URL_!, KEY!, {
        auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
        global: { fetch: stallFetch },
    }));
    return client;
}

/** Signed-in user id, or `null`. */
export async function currentUser(): Promise<{ id: string; email: string | null; anonymous: boolean } | null> {
    if (!supabaseConfigured()) {
        return null;
    }
    const sb = await supabaseClient();
    const { data } = await sb.auth.getSession();
    const user = data.session?.user;
    return user ? { id: user.id, email: user.email ?? null, anonymous: Boolean(user.is_anonymous) } : null;
}

/**
 * The account stored on this device, read without any network call (an expired token offline
 * would otherwise keep auth retrying for many seconds). Used to decide whose copy a plan is —
 * not to authorise anything; the server checks the real session.
 */
export async function storedUserId(): Promise<string | null> {
    try {
        for (let i = 0; i < localStorage.length; i++) {
            const key = localStorage.key(i);
            if (key && /^sb-.*-auth-token$/.test(key)) {
                const stored = JSON.parse(localStorage.getItem(key) ?? 'null') as { user?: { id?: unknown } } | null;
                if (typeof stored?.user?.id === 'string') {
                    return stored.user.id;
                }
            }
        }
    } catch {
        // Storage unavailable: ask the client below.
    }
    return (await currentUser().catch(() => null))?.id ?? null;
}

/** Quick start: an anonymous account bound to this device (can be upgraded with an email later). */
export async function signInDevice(): Promise<void> {
    const sb = await supabaseClient();
    const token = await captchaToken();
    const { error } = await sb.auth.signInAnonymously(token ? { options: { captchaToken: token } } : undefined);
    if (error) {
        throw error;
    }
}

export async function sendMagicLink(email: string): Promise<void> {
    const sb = await supabaseClient();
    const token = await captchaToken();
    const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: `${location.origin}${import.meta.env.BASE_URL}`, ...(token ? { captchaToken: token } : {}) } });
    if (error) {
        throw error;
    }
}

export async function signOut(): Promise<void> {
    const sb = await supabaseClient();
    await sb.auth.signOut();
}

/** One shape for every failed call: message as before, plus HTTP status and SQLSTATE / PostgREST code. */
export function rpcError(error: { message?: string; code?: string } | null, status?: number): LiveError {
    const message = error?.message ?? 'error';
    // 401 also when a call went out without a session ("permission denied" for the anon role).
    const known = status === 401 ? 'unauthenticated' : ['forbidden', 'unauthenticated', 'invite'].find((word) => message.includes(word));
    // Keep the SQLSTATE so the engine can tell a permanent rejection from network trouble.
    const result: LiveError = new Error(known ?? (error?.code ? `${error.code} ${message}` : message));
    if (status) {
        result.status = status;
    }
    if (error?.code) {
        result.code = error.code;
    }
    return result;
}

/** The server doesn't have this function yet (only the first migration was applied). */
const missingFunction = (error: unknown) => (error as LiveError | null)?.code === 'PGRST202';

async function rpc<T>(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    const sb = await supabaseClient();
    const call = sb.rpc(name, args);
    const { data, error, status } = await (signal ? call.abortSignal(signal) : call);
    if (error) {
        throw rpcError(error, status);
    }
    return data as T;
}

function toEntity(row: Record<string, unknown>): RemoteEntity | null {
    // A row without a data field (partial realtime payload) is not a deletion: ignore it.
    if (!('data' in row) || typeof row.collection !== 'string') {
        return null;
    }
    return {
        collection: row.collection as RemoteCollection,
        entityId: String(row.entity_id),
        data: row.data ?? null,
        version: Number(row.version),
        seq: Number(row.seq),
        clientId: typeof row.client_id === 'string' ? row.client_id : null,
    };
}

/** Whether this account may start live plans. A server without the key migration lets everybody. */
export async function mayCreatePlans(): Promise<boolean> {
    try {
        return Boolean(await rpc('live_may_create', {}));
    } catch (error) {
        if (missingFunction(error)) {
            return true;
        }
        throw error;
    }
}

/** Unlock starting live plans for this account (signs this device in first when needed). The key is not kept. */
export async function unlockLive(key: string): Promise<void> {
    if (!(await currentUser())) {
        await signInDevice();
    }
    await rpc('live_unlock', { p_key: key });
}

export class SupabaseBackend implements LiveBackend {
    readonly kind = 'supabase' as const;

    async userId(): Promise<string | null> {
        return storedUserId();
    }

    async createPlan(name: string, areaId: string | null, displayName: string): Promise<string> {
        return String(await rpc('live_create_plan', { p_name: name, p_area: areaId, p_display: displayName }));
    }

    async redeem(code: string, displayName: string): Promise<JoinInfo> {
        const info = await rpc<JoinInfo>('live_redeem_invite', { p_code: code, p_display: displayName });
        return { planId: info.planId, name: info.name, areaId: info.areaId, role: info.role };
    }

    async ownPlans(): Promise<OwnPlan[]> {
        const me = await storedUserId();
        if (!me) {
            return [];
        }
        const sb = await supabaseClient();
        const { data, error, status } = await sb.from('live_plans').select('id, name, area_id, live_members!inner(role, user_id)').eq('live_members.user_id', me);
        if (error) {
            throw rpcError(error, status);
        }
        return (data ?? []).map((row) => ({ planId: String(row.id), name: String(row.name), areaId: (row.area_id as string | null) ?? null, role: (row.live_members as { role: LiveRole }[])[0]?.role ?? 'viewer' }));
    }

    viewer(token: string): ViewReader {
        return new SupabaseViewReader(token);
    }

    open(planId: string): LiveTransport {
        return new SupabaseTransport(planId);
    }
}

type ServerInfo = PlanInfo & { hints?: boolean; sign?: string[] };

const VIEW_URL_SECONDS = 30 * 24 * 3600;

/**
 * The public view link over plain HTTP: no client library, no account, no websocket. The token
 * goes in the request body, so it stays out of addresses and access logs.
 */
class SupabaseViewReader implements ViewReader {
    private urls: { at: number; map: Record<string, string> } | null = null;

    constructor(private token: string) {}

    private async ask<T>(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
        const response = await stallFetch(`${URL_!.replace(/\/+$/, '')}/rest/v1/rpc/${name}`, {
            method: 'POST', signal, headers: { apikey: KEY!, 'content-type': 'application/json' }, body: JSON.stringify({ p_token: this.token, ...args }),
        });
        const body = await response.json().catch(() => null) as unknown;
        if (!response.ok) {
            const error = body as { message?: string; code?: string } | null;
            throw rpcError({ message: error?.message ?? `HTTP ${response.status}`, code: error?.code }, response.status);
        }
        return body as T;
    }

    async pull(since: number, limit: number, signal?: AbortSignal) {
        const page = await this.ask<{ planId: string; name: string; areaId: string | null; seq: number; rows: Record<string, unknown>[] }>('live_view_pull', { p_since: since, p_limit: limit }, signal);
        return { ...page, seq: Number(page.seq), rows: page.rows.map(toEntity).filter((row): row is RemoteEntity => row !== null) };
    }

    async picture(hash: string, options: TransferOptions = {}): Promise<Blob | null> {
        const known = async (fresh: boolean) => {
            if (fresh || !this.urls || Date.now() - this.urls.at > 60000) {
                this.urls = { at: Date.now(), map: await this.ask<Record<string, string>>('live_view_pictures', {}, options.signal) };
            }
            return this.urls.map[hash];
        };
        if (!(await known(false))) {
            return null;
        }
        let asked = 0;
        const link = async () => {
            const path = await known(asked++ > 0);
            if (!path) {
                throw Object.assign(new Error('missing'), { permanent: true });
            }
            return `${URL_!.replace(/\/+$/, '')}/storage/v1${path}`;
        };
        try {
            return new Blob([await rangeDownload(link, hash, { ...options, fetcher: stallFetch })]);
        } catch (failure) {
            if ((failure as LiveError).permanent) {
                return null;
            }
            throw failure;
        }
    }
}

class SupabaseTransport implements LiveTransport {
    readonly kind = 'supabase' as const;
    private channel: RealtimeChannel | null = null;
    private closed = false;
    /** Roles by account, from the membership table (presence claims are not trusted). */
    private roles = new Map<string, LiveRole>();
    private rolesAt = 0;

    constructor(readonly planId: string) {}

    async pull(since: number, options: PullOptions): Promise<RemoteEntity[]> {
        const sb = await supabaseClient();
        let query = sb.from('live_entities').select('collection, entity_id, data, version, seq, client_id')
            .eq('plan_id', this.planId).gt('seq', since);
        if (options.exclude && /^[A-Za-z0-9_-]+$/.test(options.exclude)) {
            query = query.or(`client_id.is.null,client_id.neq.${options.exclude}`);
        }
        let ordered = query.order('seq', { ascending: true }).limit(options.limit);
        if (options.signal) {
            ordered = ordered.abortSignal(options.signal);
        }
        const { data, error, status } = await ordered;
        if (error) {
            throw rpcError(error, status);
        }
        return (data ?? []).map((row) => toEntity(row as Record<string, unknown>)).filter((row): row is RemoteEntity => row !== null);
    }

    async push(ops: PushOp[], clientId: string, signal?: AbortSignal): Promise<PushResult> {
        return rpc<PushResult>('live_push', { p_plan: this.planId, p_ops: ops, p_client: clientId }, signal);
    }

    /** What the server says about this plan, `null` on a server without the second migration. */
    private async askInfo(signal?: AbortSignal): Promise<ServerInfo | null> {
        try {
            return await rpc<ServerInfo>('live_info', { p_plan: this.planId }, signal);
        } catch (error) {
            if (missingFunction(error)) {
                return null;
            }
            throw error;
        }
    }

    async myRole(signal?: AbortSignal): Promise<{ role: LiveRole | null; ended?: boolean }> {
        const info = await this.askInfo(signal);
        if (info) {
            void this.signPictures(info.sign ?? []);
            return { role: info.role, ended: info.ended };
        }
        const me = await storedUserId();
        const sb = await supabaseClient();
        if (!me || !(await sb.auth.getSession()).data.session) {
            throw new Error('unauthenticated');
        }
        const { data, error, status } = await sb.from('live_members').select('role').eq('plan_id', this.planId).eq('user_id', me);
        if (error) {
            throw rpcError(error, status);
        }
        return { role: (data?.[0]?.role as LiveRole | undefined) ?? null };
    }

    private async loadRoles() {
        const sb = await supabaseClient();
        const { data } = await sb.from('live_members').select('user_id, role').eq('plan_id', this.planId);
        this.roles = new Map((data ?? []).map((row) => [String(row.user_id), row.role as LiveRole]));
        this.rolesAt = Date.now();
        this.syncEditing?.();
    }
    private syncEditing: (() => void) | null = null;
    private editing: RealtimeChannel | null = null;

    /** "Kim is editing" has its own channel: the server lets only the owner and admins join it. */
    private joinEditing(sb: SupabaseClient, me: string | null, handlers: TransportHandlers) {
        const role = me ? this.roles.get(me) : undefined;
        const allowed = !this.closed && (role === 'owner' || role === 'admin');
        if (allowed && !this.editing) {
            const topic = `plan:${this.planId}:edit`;
            for (const stale of sb.getChannels().filter((channel) => channel.topic === `realtime:${topic}`)) {
                void sb.removeChannel(stale);
            }
            this.editing = sb.channel(topic, { config: { private: true, broadcast: { self: false } } })
                .on('broadcast', { event: 'editing' }, ({ payload }) => handlers.editing?.(payload as EditingMessage));
            // Only a hint for people: without this channel everything else works.
            this.editing.subscribe();
        } else if (!allowed && this.editing) {
            void sb.removeChannel(this.editing);
            this.editing = null;
        }
    }

    async subscribe(handlers: TransportHandlers, options: { exclude?: string } = {}): Promise<void> {
        const sb = await supabaseClient();
        const me = await storedUserId();
        await this.loadRoles();
        const info = await this.askInfo().catch(() => null);
        await sb.realtime.setAuth();
        const topic = `plan:${this.planId}`;
        // A channel left over from an earlier session would swallow this subscribe: remove it first.
        for (const stale of sb.getChannels().filter((channel) => channel.topic === `realtime:${topic}`)) {
            await sb.removeChannel(stale);
        }
        if (this.closed) {
            return;
        }
        const channel = sb.channel(topic, { config: { private: true, broadcast: { self: false }, presence: { key: me ?? undefined } } });
        const emitPresence = () => {
            const state = channel.presenceState<Presence>();
            const people: Presence[] = [];
            for (const [userId, entries] of Object.entries(state)) {
                const role = this.roles.get(userId);
                if (!role) {
                    continue;
                }
                for (const p of entries) {
                    people.push({ clientId: String(p.clientId), name: String(p.name ?? '').slice(0, 40), role, userId, color: String(p.color ?? '#888888') });
                }
            }
            handlers.presence(people);
        };
        const own = options.exclude && /^[A-Za-z0-9_-]+$/.test(options.exclude) ? options.exclude : null;
        if (info?.hints) {
            // One small message per push instead of one per changed row and listener: peers pull what
            // changed. Older apps on the same plan keep listening to the rows.
            channel.on('broadcast', { event: 'changed' }, ({ payload }) => {
                const hint = (payload ?? {}) as { client?: unknown; members?: unknown };
                if (hint.members) {
                    void this.loadRoles().then(emitPresence).catch(() => undefined);
                    handlers.members?.();
                } else if (!own || hint.client !== own) {
                    this.pullSoon(handlers);
                }
            });
        } else {
            const onRow = (payload: { new: unknown }) => {
                const row = (payload.new ?? {}) as Record<string, unknown>;
                if (row.plan_id !== undefined && row.plan_id !== this.planId) {
                    return;
                }
                const entity = toEntity(row);
                if (entity) {
                    handlers.entity(entity);
                } else if ('seq' in row || 'entity_id' in row) {
                    // Realtime leaves out large columns: the content comes with a pull instead.
                    handlers.stale();
                }
            };
            // This plan only, and not this device's own writes (`isdistinct` also passes rows without
            // a device). Deletions of rows are not asked for: they can't be filtered, and plan
            // deletions arrive as an update with empty data.
            const filter = `plan_id=eq.${this.planId}${own ? `,client_id=isdistinct.${own}` : ''}`;
            channel.on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'live_entities', filter }, onRow);
            channel.on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'live_entities', filter }, onRow);
        }
        channel
            .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'live_chat', filter: `plan_id=eq.${this.planId}` }, (payload) => {
                const row = payload.new as Record<string, unknown>;
                handlers.chat({ id: String(row.id), author: String(row.user_id), authorName: String(row.display_name ?? ''), body: String(row.body ?? ''), createdAt: String(row.created_at) });
            })
            .on('presence', { event: 'sync' }, () => {
                // Reload roles for newcomers, and now and then so a changed role shows up.
                const unknown = Object.keys(channel.presenceState()).some((userId) => !this.roles.has(userId));
                if (unknown || Date.now() - this.rolesAt > 30000) {
                    void this.loadRoles().then(emitPresence);
                } else {
                    emitPresence();
                }
            })
            .on('broadcast', { event: 'briefing' }, ({ payload }) => handlers.briefing(payload as BriefingMessage));
        this.channel = channel;
        await new Promise<void>((resolve, reject) => {
            channel.subscribe((status) => {
                if (status === 'SUBSCRIBED') {
                    handlers.status(true);
                    resolve();
                } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
                    handlers.status(false);
                    reject(new Error(status));
                }
            });
        });
        if (this.closed) {
            this.close();
            return;
        }
        if (info?.hints) {
            this.syncEditing = () => this.joinEditing(sb, me, handlers);
            this.syncEditing();
        }
        void this.signPictures(info?.sign ?? []);
    }

    /** Several hints in a row lead to one pull; a random share keeps many devices from asking at once. */
    private pullSoon(handlers: TransportHandlers) {
        this.pullTimer ??= setTimeout(() => {
            this.pullTimer = null;
            if (!this.closed) {
                handlers.stale();
            }
        }, 200 + Math.random() * 600);
    }
    private pullTimer: ReturnType<typeof setTimeout> | null = null;

    announceEditing(message: EditingMessage): void {
        void this.editing?.send({ type: 'broadcast', event: 'editing', payload: message });
    }

    track(me: Presence): void {
        void this.channel?.track(me);
    }

    broadcast(message: BriefingMessage): void {
        void this.channel?.send({ type: 'broadcast', event: 'briefing', payload: message });
    }

    async createInvite(role: 'admin' | 'viewer'): Promise<string> {
        return String(await rpc('live_create_invite', { p_plan: this.planId, p_role: role }));
    }

    async chatHistory(): Promise<ChatMessage[]> {
        const sb = await supabaseClient();
        const { data } = await sb.from('live_chat').select('id, user_id, display_name, body, created_at').eq('plan_id', this.planId).order('id', { ascending: false }).limit(100);
        return (data ?? []).reverse().map((row) => ({ id: String(row.id), author: String(row.user_id), authorName: String(row.display_name ?? ''), body: String(row.body), createdAt: String(row.created_at) }));
    }

    async sendChat(body: string): Promise<void> {
        await rpc('live_chat_send', { p_plan: this.planId, p_body: body });
    }

    readonly admin: LiveAdmin = {
        info: async () => {
            const info = await this.askInfo();
            if (!info) {
                throw Object.assign(new Error('old-server'), { permanent: true });
            }
            return info;
        },
        members: async (): Promise<Member[]> => {
            const sb = await supabaseClient();
            const me = await storedUserId();
            const { data, error, status } = await sb.from('live_members').select('user_id, role, display_name').eq('plan_id', this.planId).order('joined_at');
            if (error) {
                throw rpcError(error, status);
            }
            return (data ?? []).map((row) => ({ userId: String(row.user_id), role: row.role as LiveRole, name: String(row.display_name ?? ''), me: row.user_id === me }));
        },
        setRole: (userId, role) => rpc('live_set_role', { p_plan: this.planId, p_user: userId, p_role: role }),
        remove: (userId) => rpc('live_remove_member', { p_plan: this.planId, p_user: userId }),
        transfer: (userId) => rpc('live_transfer_owner', { p_plan: this.planId, p_user: userId }),
        leave: async () => {
            const me = await storedUserId();
            await rpc('live_remove_member', { p_plan: this.planId, p_user: me });
        },
        end: async () => {
            // Files first and through the Storage API: deleting them with the plan's rows would leave
            // them in the bucket, with nobody left who may remove them.
            const sb = await supabaseClient();
            const bucket = sb.storage.from('live-assets');
            for (let round = 0; ; round++) {
                const { data, error } = await bucket.list(this.planId, { limit: 100 });
                if (error) {
                    throw error;
                }
                if (!data?.length) {
                    break;
                }
                if (round >= 10) {
                    throw new Error('pictures-remain');
                }
                const { error: refused } = await bucket.remove(data.map((file) => `${this.planId}/${file.name}`));
                if (refused) {
                    throw refused;
                }
            }
            await rpc('live_delete_plan', { p_plan: this.planId });
        },
        invites: () => rpc<OpenInvite[]>('live_open_invites', { p_plan: this.planId }),
        revokeInvite: (code) => rpc('live_revoke_invite', { p_plan: this.planId, p_code: code }),
        banned: () => rpc<{ userId: string; name: string }[]>('live_banned', { p_plan: this.planId }),
        unban: (userId) => rpc('live_unban', { p_plan: this.planId, p_user: userId }),
        history: async (before, limit): Promise<HistoryEntry[]> => {
            const sb = await supabaseClient();
            let query = sb.from('live_history').select('id, collection, entity_id, label, writer_name, written_at, replacer_name, replaced_at, removed').eq('plan_id', this.planId);
            if (before) {
                query = query.lt('id', before);
            }
            const { data, error, status } = await query.order('id', { ascending: false }).limit(limit);
            if (error) {
                throw rpcError(error, status);
            }
            return (data ?? []).map((row) => ({
                id: String(row.id), collection: row.collection as RemoteCollection, entityId: String(row.entity_id), label: String(row.label ?? ''),
                writer: String(row.writer_name ?? ''), writtenAt: String(row.written_at), replacer: String(row.replacer_name ?? ''), replacedAt: String(row.replaced_at), removed: Boolean(row.removed),
            }));
        },
        historyData: async (id) => {
            const sb = await supabaseClient();
            const { data, error, status } = await sb.from('live_history').select('data').eq('plan_id', this.planId).eq('id', id).maybeSingle();
            if (error) {
                throw rpcError(error, status);
            }
            return data?.data ?? null;
        },
        createViewLink: async () => {
            const token = String(await rpc('live_view_set', { p_plan: this.planId }));
            const info = await this.askInfo().catch(() => null);
            await this.signPictures(info?.sign ?? []);
            return token;
        },
        closeViewLink: () => rpc('live_view_off', { p_plan: this.planId }),
        refusedPictures: () => [...this.refused.values()],
    };

    private refused = new Map<string, PictureRefusal>();

    /**
     * Viewers with the public link have no account, so the storage rules can't let them in. The
     * owner's or an admin's app signs an address per picture instead (30 days, renewed ten days
     * before it ends) and the server hands it to whoever holds the current link.
     */
    private async signPictures(hashes: string[]): Promise<void> {
        for (const hash of hashes) {
            try {
                const sb = await supabaseClient();
                const { data, error } = await sb.storage.from('live-assets').createSignedUrl(`${this.planId}/${hash}`, VIEW_URL_SECONDS);
                const url = data?.signedUrl;
                const path = url?.slice(url.indexOf('/object/sign/'));
                if (error || !path) {
                    continue;
                }
                await rpc('live_view_sign', { p_plan: this.planId, p_hash: hash, p_url: path, p_until: new Date(Date.now() + VIEW_URL_SECONDS * 1000).toISOString() });
            } catch (error) {
                console.warn('live: picture not shared with the view link yet', error);
                return;
            }
        }
    }

    /** Ask for room before sending a picture; unused ones make way first. */
    private async reserve(hash: string, bytes: number): Promise<void> {
        const ask = () => rpc<'ok' | PictureRefusal>('live_picture_reserve', { p_plan: this.planId, p_hash: hash, p_bytes: bytes });
        let answer: 'ok' | PictureRefusal;
        try {
            answer = await ask();
        } catch (error) {
            if (missingFunction(error)) {
                return;
            }
            throw error;
        }
        if (answer === 'count' || answer === 'bytes') {
            const unused = await rpc<string[]>('live_picture_unused', { p_plan: this.planId });
            if (unused.length) {
                const sb = await supabaseClient();
                await sb.storage.from('live-assets').remove(unused.map((old) => `${this.planId}/${old}`));
                await rpc('live_picture_release', { p_plan: this.planId });
                answer = await ask();
            }
        }
        if (answer !== 'ok') {
            this.refused.set(hash, answer);
            throw Object.assign(new Error(`picture-${answer}`), { permanent: true });
        }
        this.refused.delete(hash);
    }

    async hasAsset(hash: string): Promise<boolean> {
        const sb = await supabaseClient();
        // A signed URL is only issued for an existing object: a few hundred bytes instead of an upload.
        const { data, error } = await sb.storage.from('live-assets').createSignedUrl(`${this.planId}/${hash}`, 60);
        if (error && !missingObject(error as { message?: string; statusCode?: string })) {
            throw error;
        }
        return !error && Boolean(data?.signedUrl);
    }

    async uploadAsset(hash: string, blob: Blob, options: TransferOptions = {}): Promise<void> {
        const sb = await supabaseClient();
        const path = `${this.planId}/${hash}`;
        await this.reserve(hash, blob.size);
        if (blob.size > TUS_PIECE) {
            // Large pictures go up resumably: a dropped connection continues at the last 6 MB.
            await tusUpload({
                endpoint: `${URL_!.replace(/\/+$/, '')}/storage/v1/upload/resumable`,
                // Asked per attempt: a long upload outlives the access token.
                headers: async () => {
                    const token = (await sb.auth.getSession()).data.session?.access_token;
                    if (!token) {
                        throw new Error('unauthenticated');
                    }
                    return { authorization: `Bearer ${token}`, apikey: KEY ?? '', 'x-upsert': 'false' };
                },
                bucket: 'live-assets',
                object: path,
                contentType: blob.type || 'application/octet-stream',
            }, blob, { ...options, fetcher: stallFetch });
            return;
        }
        options.onProgress?.({ done: 0, total: blob.size });
        const { error } = await sb.storage.from('live-assets').upload(path, blob, { contentType: blob.type, upsert: false });
        if (error && !/exist|duplicate/i.test(error.message)) {
            throw error;
        }
        options.onProgress?.({ done: blob.size, total: blob.size });
        void this.askInfo().then((info) => this.signPictures(info?.sign ?? [])).catch(() => undefined);
    }

    async downloadAsset(hash: string, options: TransferOptions = {}): Promise<Blob | null> {
        const sb = await supabaseClient();
        const path = `${this.planId}/${hash}`;
        // Asked again when the server refuses an old link (it expired during a slow download).
        const link = async () => {
            const { data, error } = await sb.storage.from('live-assets').createSignedUrl(path, 3600);
            if (error || !data?.signedUrl) {
                throw missingObject(error as { message?: string; statusCode?: string } | null) ? Object.assign(new Error('missing'), { permanent: true }) : (error ?? new Error('link'));
            }
            return data.signedUrl;
        };
        try {
            return new Blob([await rangeDownload(link, hash, { ...options, fetcher: stallFetch })]);
        } catch (failure) {
            if ((failure as { permanent?: boolean }).permanent && /missing|HTTP 40[04]|HTTP 410/.test((failure as Error).message)) {
                // Not uploaded (yet): try again later.
                return null;
            }
            throw failure;
        }
    }

    close(): void {
        this.closed = true;
        if (this.pullTimer) {
            clearTimeout(this.pullTimer);
        }
        const editing = this.editing;
        this.editing = null;
        this.syncEditing = null;
        if (editing) {
            void supabaseClient().then((sb) => sb.removeChannel(editing)).catch(() => undefined);
        }
        const channel = this.channel;
        this.channel = null;
        if (channel) {
            void channel.untrack().catch(() => undefined);
            void supabaseClient().then((sb) => sb.removeChannel(channel)).catch(() => undefined);
        }
    }
}
