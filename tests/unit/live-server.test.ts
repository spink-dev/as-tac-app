// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TransportHandlers, ViewReader } from '../../src/core/live/types';
import type { KeyValue } from '../../src/core/live/loopback';

/*
 * The client side of the server functions against a stand-in for supabase-js, and the local test
 * mode's version of the same rules. No Supabase server is involved.
 */
const calls: { fn: string; args: Record<string, unknown> }[] = [];
const replies: Record<string, unknown> = {};
const bindings: { type: string; filter: Record<string, string>; run: (payload: Record<string, unknown>) => void }[] = [];
const removed: string[][] = [];
const joined: string[] = [];
const sent: { topic: string; event: string }[] = [];
let role = 'admin';
let stored: string[] = [];

vi.mock('@supabase/supabase-js', () => {
    const open = (topic: string) => {
        const channel = {
            topic: `realtime:${topic}`, presenceState: () => ({}), track: async () => undefined, untrack: async () => undefined,
            send: async (message: { event: string }) => void sent.push({ topic, event: message.event }),
            on(type: string, filter: Record<string, string>, run: (payload: Record<string, unknown>) => void) {
                bindings.push({ type, filter, run });
                return channel;
            },
            subscribe(fn?: (status: string) => void) {
                joined.push(topic);
                fn?.('SUBSCRIBED');
            },
        };
        return channel;
    };
    const select = { eq: () => Object.assign(Promise.resolve({ data: [{ user_id: 'me', role }], error: null, status: 200 }), select) };
    return {
        createClient: () => ({
            auth: { getSession: async () => ({ data: { session: { user: { id: 'me' }, access_token: 't' } } }) },
            realtime: { setAuth: async () => undefined },
            getChannels: () => [],
            channel: open,
            removeChannel: async (channel: { topic: string }) => void joined.splice(joined.indexOf(channel.topic.slice(9)), 1),
            from: () => ({ select: () => select }),
            rpc: async (fn: string, args: Record<string, unknown>) => {
                calls.push({ fn, args });
                const reply = replies[fn];
                const value = typeof reply === 'function' ? (reply as (args: Record<string, unknown>) => unknown)(args) : reply;
                return value && typeof value === 'object' && 'error' in value ? { data: null, status: 400, ...value } : { data: value ?? null, error: null, status: 200 };
            },
            storage: {
                from: () => ({
                    list: async () => ({ data: stored.map((name) => ({ name })), error: null }),
                    remove: async (paths: string[]) => {
                        removed.push(paths);
                        stored = stored.filter((name) => !paths.some((path) => path.endsWith(name)));
                        return { data: [], error: null };
                    },
                    upload: async () => ({ error: null }),
                    createSignedUrl: async (path: string) => ({ data: { signedUrl: `https://p.supabase.co/storage/v1/object/sign/live-assets/${path}?token=abc` }, error: null }),
                }),
            },
        }),
    };
});

// The service worker module only exists in the Vite build.
vi.mock('../../src/core/pwa', () => ({}));

const handlers = (): TransportHandlers => ({ entity: vi.fn(), stale: vi.fn(), presence: vi.fn(), briefing: vi.fn(), chat: vi.fn(), status: vi.fn(), members: vi.fn() });

async function backend() {
    vi.stubEnv('VITE_SUPABASE_URL', 'https://p.supabase.co');
    vi.stubEnv('VITE_SUPABASE_PUBLISHABLE_KEY', 'sb_publishable_x');
    vi.resetModules();
    return import('../../src/core/live/supabase');
}

beforeEach(() => {
    calls.length = 0;
    bindings.length = 0;
    removed.length = 0;
    joined.length = 0;
    sent.length = 0;
    role = 'admin';
    stored = [];
    for (const key of Object.keys(replies)) {
        delete replies[key];
    }
});
afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
});

describe('supabase transport', () => {
    it('listens to one small hint per push on a new server, never to rows, and ignores its own', async () => {
        const { SupabaseBackend } = await backend();
        replies.live_info = { role: 'admin', ended: false, hints: true, sign: [] };
        const transport = new SupabaseBackend().open('plan-1');
        const on = handlers();
        await transport.subscribe(on, { exclude: 'c_me' });
        expect(bindings.filter((b) => b.type === 'postgres_changes').map((b) => b.filter.table)).toEqual(['live_chat']);
        vi.useFakeTimers();
        const hint = bindings.find((b) => b.type === 'broadcast' && b.filter.event === 'changed')!;
        hint.run({ payload: { seq: 4, client: 'c_me' } });
        vi.advanceTimersByTime(2000);
        expect(on.stale).not.toHaveBeenCalled();
        for (let i = 0; i < 5; i++) {
            hint.run({ payload: { seq: 5 + i, client: 'c_other' } });
        }
        vi.advanceTimersByTime(2000);
        expect(on.stale).toHaveBeenCalledTimes(1);
        hint.run({ payload: { members: true } });
        expect(on.members).toHaveBeenCalledTimes(1);
    });

    it('sends who is editing only on the channel of owner and admins, which a viewer never joins', async () => {
        const { SupabaseBackend } = await backend();
        replies.live_info = { role: 'admin', ended: false, hints: true, sign: [] };
        const transport = new SupabaseBackend().open('plan-1');
        const on = handlers();
        await transport.subscribe(on, { exclude: 'c_me' });
        expect(joined).toEqual(['plan:plan-1', 'plan:plan-1:edit']);
        transport.announceEditing!({ clientId: 'c_me', ids: [] } as never);
        expect(sent).toEqual([{ topic: 'plan:plan-1:edit', event: 'editing' }]);
        // Made a viewer: the channel is left.
        role = 'viewer';
        bindings.find((b) => b.filter.event === 'changed')!.run({ payload: { members: true } });
        await vi.waitFor(() => expect(joined).toEqual(['plan:plan-1']));
        transport.announceEditing!({ clientId: 'c_me', ids: [] } as never);
        expect(sent).toHaveLength(1);
        transport.close();

        joined.length = 0;
        await new SupabaseBackend().open('plan-1').subscribe(handlers(), { exclude: 'c_me' });
        expect(joined).toEqual(['plan:plan-1']);
    });

    it('falls back to rows of this plan only, inserts and updates, on a server without the second migration', async () => {
        const { SupabaseBackend } = await backend();
        replies.live_info = { error: { code: 'PGRST202', message: 'Could not find the function' }, status: 404 };
        const transport = new SupabaseBackend().open('plan-1');
        await transport.subscribe(handlers(), { exclude: 'c_me' });
        const rows = bindings.filter((b) => b.filter.table === 'live_entities');
        expect(rows.map((b) => b.filter.event)).toEqual(['INSERT', 'UPDATE']);
        expect(new Set(rows.map((b) => b.filter.filter))).toEqual(new Set(['plan_id=eq.plan-1,client_id=isdistinct.c_me']));
    });

    it('keeps message, status and code of refusals, and never reads a lost sign-in as a removal', async () => {
        const { SupabaseBackend, rpcError } = await backend();
        const transport = new SupabaseBackend().open('plan-1');
        replies.live_push = { error: { code: 'AT003', message: 'server full' } };
        await expect(transport.push([], 'c')).rejects.toMatchObject({ message: 'AT003 server full', code: 'AT003', status: 400 });
        replies.live_info = { error: { code: '42501', message: 'permission denied for function live_info' }, status: 401 };
        await expect(transport.myRole!()).rejects.toMatchObject({ message: 'unauthenticated', status: 401 });
        expect(rpcError({ message: 'over quota' }, 402)).toMatchObject({ message: 'over quota', status: 402 });
        replies.live_info = { role: null, ended: true };
        expect(await transport.myRole!()).toEqual({ role: null, ended: true });
    });

    it('asks for room before an upload, clears unused pictures first, and says why one is refused', async () => {
        const { SupabaseBackend } = await backend();
        const transport = new SupabaseBackend().open('plan-1');
        replies.live_info = { role: 'admin', ended: false, sign: [] };
        const answers = ['count', 'ok', 'bytes'];
        replies.live_picture_reserve = () => answers.shift();
        replies.live_picture_unused = ['old'];
        await transport.uploadAsset('aa', new Blob(['x']));
        expect(removed).toEqual([['plan-1/old']]);
        replies.live_picture_unused = [];
        await expect(transport.uploadAsset('bb', new Blob(['x']))).rejects.toMatchObject({ message: 'picture-bytes', permanent: true });
        expect(transport.admin!.refusedPictures()).toEqual(['bytes']);
    });

    it('deletes the pictures before the plan', async () => {
        const { SupabaseBackend } = await backend();
        stored = ['p1', 'p2'];
        replies.live_delete_plan = () => {
            expect(stored).toEqual([]);
            return null;
        };
        await new SupabaseBackend().open('plan-1').admin!.end();
        expect(calls.map((call) => call.fn)).toEqual(['live_delete_plan']);
        expect(removed).toEqual([['plan-1/p1', 'plan-1/p2']]);
    });

    it('signs pictures for the view link as a path without the server address', async () => {
        const { SupabaseBackend } = await backend();
        replies.live_view_set = 'T'.repeat(32);
        replies.live_info = { role: 'owner', ended: false, sign: ['aa'] };
        expect(await new SupabaseBackend().open('plan-1').admin!.createViewLink()).toBe('T'.repeat(32));
        expect(calls.find((call) => call.fn === 'live_view_sign')?.args).toMatchObject({ p_hash: 'aa', p_url: '/object/sign/live-assets/plan-1/aa?token=abc' });
    });

    it('reads a view link with the public key alone, token in the body', async () => {
        const { SupabaseBackend } = await backend();
        const fetcher = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ planId: 'p', name: 'N', areaId: null, seq: 3, rows: [{ collection: 'log', entity_id: 'l1', data: { id: 'l1' }, version: 1, seq: 3 }] })));
        vi.stubGlobal('fetch', fetcher);
        const reader = new SupabaseBackend().viewer('tok');
        expect((await reader.pull(2, 10)).rows).toEqual([{ collection: 'log', entityId: 'l1', data: { id: 'l1' }, version: 1, seq: 3, clientId: null }]);
        const [url, init] = fetcher.mock.calls[0];
        expect(url).toBe('https://p.supabase.co/rest/v1/rpc/live_view_pull');
        expect(init.headers).toEqual({ apikey: 'sb_publishable_x', 'content-type': 'application/json' });
        expect(JSON.parse(String(init.body))).toEqual({ p_token: 'tok', p_since: 2, p_limit: 10 });
        vi.stubGlobal('fetch', async () => new Response('{"code":"AT005","message":"view-link"}', { status: 400 }));
        await expect(reader.pull(0, 1)).rejects.toMatchObject({ code: 'AT005' });
    });
});

describe('view link viewer', () => {
    it('slows down while nothing changes, stops when hidden, and ends with the link', async () => {
        const { ViewTransport } = await import('../../src/core/live/viewLink');
        vi.useFakeTimers();
        let seq = 1;
        const pull = vi.fn(async (since: number) => ({ planId: 'p', name: 'N', areaId: null, seq, rows: since < seq ? [{ collection: 'elements' as const, entityId: 'a', data: {}, version: seq, seq, clientId: null }] : [] }));
        const transport = new ViewTransport('p', { pull, picture: async () => null } as unknown as ViewReader, 'loopback');
        let since = 0;
        const on = handlers();
        const read = async () => {
            const page = await transport.pull(since, { limit: 100 }).catch(() => []);
            since = page.at(-1)?.seq ?? since;
        };
        on.stale = vi.fn(() => void read());
        await transport.subscribe(on);
        await read();
        // The session's own polling costs nothing in between.
        await read();
        await read();
        expect(pull).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(3600_000);
        const hour = pull.mock.calls.length;
        expect(hour).toBeGreaterThan(10);
        expect(hour).toBeLessThan(26);
        // A change brings the short interval back.
        seq = 2;
        await vi.advanceTimersByTimeAsync(6 * 60_000);
        expect(since).toBe(2);
        const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
        document.dispatchEvent(new Event('visibilitychange'));
        const before = pull.mock.calls.length;
        await vi.advanceTimersByTimeAsync(3600_000);
        expect(pull).toHaveBeenCalledTimes(before);
        hidden.mockReturnValue(false);
        pull.mockRejectedValue(Object.assign(new Error('AT005 view-link'), { code: 'AT005' }));
        document.dispatchEvent(new Event('visibilitychange'));
        await vi.advanceTimersByTimeAsync(10);
        expect(on.members).toHaveBeenCalledTimes(1);
        expect(await transport.myRole()).toEqual({ role: null, ended: true });
        await expect(transport.push()).rejects.toThrow('forbidden');
        transport.close();
        hidden.mockRestore();
    });

    it('remembers which layer an object belongs to when the layer has not arrived yet', async () => {
        // Without the server address an earlier test configured: local test mode.
        vi.resetModules();
        const { LoopbackBackend } = await import('../../src/core/live/loopback');
        const { openViewLink } = await import('../../src/core/live/viewLink');
        const { homesKey } = await import('../../src/core/live/homes');
        const { kvGet } = await import('../../src/core/storage/db');
        const { createProject } = await import('../../src/core/model/factory');
        const layer = createProject({ name: 'x', areaId: null }).layers[0];
        const marker = { id: 'm1', kind: 'marker', type: 'hq', pos: [11, 52], layerId: 'late' };
        const reader: ViewReader = {
            picture: async () => null,
            pull: async (since) => ({ planId: 'homes', name: 'N', areaId: null, seq: 2, rows: since >= 2 ? [] : [
                { collection: 'layers', entityId: layer.id, data: layer, version: 1, seq: 1, clientId: null },
                { collection: 'elements', entityId: marker.id, data: marker, version: 1, seq: 2, clientId: null },
            ] }),
        };
        const viewer = vi.spyOn(LoopbackBackend.prototype, 'viewer').mockReturnValue(reader);
        const { projectId } = await openViewLink('A'.repeat(32)).finally(() => viewer.mockRestore());
        expect(JSON.stringify(await kvGet(homesKey(projectId), {}))).toContain('late');
    });

    it('finds the token in a pasted link and nothing in a code', async () => {
        const { viewToken } = await import('../../src/core/live/viewLink');
        const token = 'Ab_-'.repeat(8);
        expect(viewToken(`https://x.test/app/#view=${token}`)).toBe(token);
        expect(viewToken(token)).toBe(token);
        expect(viewToken('ABCD2345')).toBeNull();
        expect(viewToken(`#view=${token}x`)).toBeNull();
    });
});

describe('restoring from the history', () => {
    it('turns a stored version into an edit and refuses what this app cannot read', async () => {
        const { restoreOp } = await import('../../src/core/live/restore');
        const { tagFormat } = await import('../../src/core/live/format');
        const { createProject } = await import('../../src/core/model/factory');
        const layer = createProject({ name: 'x', areaId: null }).layers[0];
        expect(restoreOp({ collection: 'layers', entityId: layer.id }, tagFormat('layers', layer))).toEqual({ collection: 'layers', entityId: layer.id, data: layer });
        expect(restoreOp({ collection: 'layers', entityId: 'other' }, layer)).toBeNull();
        expect(restoreOp({ collection: 'layers', entityId: layer.id }, tagFormat('layers', layer, 999))).toBeNull();
        expect(restoreOp({ collection: 'layers', entityId: 'l' }, { id: 'l' })).toBeNull();
        expect(restoreOp({ collection: 'layers', entityId: 'l' }, null)).toBeNull();
    });
});

describe('local test mode, same rules as the server', () => {
    const memory = (): KeyValue => {
        const map = new Map<string, string>();
        return { get: (key) => map.get(key) ?? null, set: (key, value) => void map.set(key, value), remove: (key) => void map.delete(key), keys: () => [...map.keys()] };
    };

    it('covers members, history, view link and limits', async () => {
        const { LoopbackBackend } = await import('../../src/core/live/loopback');
        const store = memory();
        const [sam, ada, eve] = ['sam', 'ada', 'eve'].map((user) => new LoopbackBackend(store, user));
        const plan = await sam.createPlan('Alpha', null, 'Sam');
        const owner = sam.open(plan);
        const code = await owner.createInvite('admin');
        await ada.redeem(code, 'Ada');
        const admin = ada.open(plan);
        const edit = (id: string, text: string, base: number) => ({ collection: 'elements' as const, entityId: id, data: { id, text }, base });
        await owner.push([edit('a', 'v1', 0)], 'c1');
        await admin.push([edit('a', 'v2', 1)], 'c2');
        expect((await owner.push([edit('a', 'v3', 1)], 'c1')).conflicts[0].by).toBe('Ada');
        const [entry] = await owner.admin!.history(null, 10);
        expect(entry).toMatchObject({ entityId: 'a', writer: 'Sam', replacer: 'Ada', removed: false });
        expect(await owner.admin!.historyData(entry.id)).toEqual({ id: 'a', text: 'v1' });
        await expect(admin.push([edit('big', 'x'.repeat(200_000), 0)], 'c2')).rejects.toMatchObject({ code: 'AT001' });

        await expect(admin.admin!.createViewLink()).rejects.toThrow('forbidden');
        const token = await owner.admin!.createViewLink();
        expect((await eve.viewer(token).pull(0, 10)).rows).toHaveLength(1);
        await owner.admin!.createViewLink();
        await expect(eve.viewer(token).pull(0, 10)).rejects.toMatchObject({ code: 'AT005' });

        const open = await owner.createInvite('viewer');
        await expect(admin.admin!.remove('sam')).rejects.toThrow('forbidden');
        await owner.admin!.remove('ada');
        await expect(eve.redeem(open, 'Ada again')).rejects.toThrow('invite');
        expect(await admin.myRole!()).toEqual({ role: null, ended: false });
        expect(await admin.admin!.history(null, 10)).toEqual([]);
        await owner.admin!.end();
        expect(await owner.myRole!()).toEqual({ role: null, ended: true });
        expect(await sam.ownPlans()).toEqual([]);
        owner.close();
        admin.close();
    });
});
