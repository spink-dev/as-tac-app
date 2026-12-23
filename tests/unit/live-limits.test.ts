import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { LIMITS } from '../../src/core/model/schema';
import { applyMigrations, Client, MIGRATIONS, startDb } from './live-db-setup';

/** The second live migration, tried from the right and the wrong side (PGlite, not a Supabase server). */
let db: PGlite;
let c: Client;
let owner: string;
let admin: string;
let viewer: string;
let outsider: string;
let plan: string;

const HASH = (n: number) => n.toString(16).padStart(64, '0');
const element = (id: string, size = 10, base = 0) => ({ collection: 'elements', entityId: id, data: { id, text: 'x'.repeat(size) }, base });
const image = (id: string, asset: string, base = 0) => ({ collection: 'images', entityId: id, data: { id, asset }, base });

async function join(user: string, role: 'admin' | 'viewer', name: string) {
    await c.as(owner);
    const code = await c.call<string>('live_create_invite', plan, role);
    await c.as(user);
    await c.call('live_redeem_invite', code, name);
    return code;
}

async function setting(sql: string) {
    await c.root();
    await db.exec(`update public.live_settings set ${sql}`);
}

const store = (name: string, size = 1000) => db.query("insert into storage.objects (bucket_id, name, metadata) values ('live-assets', $1, $2)", [name, JSON.stringify({ size, contentLength: size })]);

beforeAll(async () => {
    db = await startDb();
    c = new Client(db);
}, 60000);
afterAll(async () => {
    await db?.close();
});
beforeEach(async () => {
    await c.root();
    await db.exec('delete from public.live_settings; insert into public.live_settings default values; delete from storage.objects; delete from realtime.messages;');
    [owner, admin, viewer, outsider] = [await c.user(), await c.user(), await c.user(), await c.user()];
    await c.unlock(owner, outsider);
    await c.as(owner);
    plan = await c.call<string>('live_create_plan', 'Zug Alpha', 'mahlwinkel', 'Sam');
    await join(admin, 'admin', 'Ada');
    await join(viewer, 'viewer', 'Vic');
});

/** `permanentError` of the released app (origin/main, session.ts): what matches is thrown away there. */
const DROPPED_BY_RELEASED_APP = /violates|constraint|invalid input|batch|limit|too large|payload|22\d\d\d|23\d\d\d/i;

describe('server limits', () => {
    it('words every temporary refusal so that released apps keep the change and try again', async () => {
        const refusal = async (work: Promise<unknown>) => {
            const error = await work.then(() => null, (reason: { code: string; message: string }) => reason);
            return `${error?.code} ${error?.message}`;
        };
        await c.as(admin);
        const texts: Record<string, string> = {};
        for (const [name, sql] of [['plan', 'plan_bytes = 300'], ['objects', 'objects_per_plan = 0'], ['database', 'db_hard_stop = 0'], ['busy', 'write_bytes_hour = 100']]) {
            await setting(sql);
            await c.as(admin);
            texts[name] = await refusal(c.push(plan, [element('a', 500)]));
            await c.root();
            await db.exec('delete from public.live_settings; insert into public.live_settings default values;');
        }
        expect(texts).toEqual({ plan: 'AT002 plan full', objects: 'AT002 plan full', database: 'AT003 server full', busy: 'AT004 busy: slow down' });
        for (const text of Object.values(texts)) {
            expect(text).not.toMatch(DROPPED_BY_RELEASED_APP);
        }
        // This one never fits, however often it is sent: released apps set it aside and go on.
        await c.as(admin);
        expect(await refusal(c.push(plan, [element('a', 200_000)]))).toMatch(DROPPED_BY_RELEASED_APP);
    });

    it('holds a plan to its number of objects without counting them, deletions included', async () => {
        await setting('objects_per_plan = 2');
        await c.as(admin);
        await c.push(plan, [element('a'), element('b')]);
        await expect(c.push(plan, [element('c')])).rejects.toMatchObject({ code: 'AT002' });
        await c.push(plan, [element('a', 20, 1), { collection: 'elements', entityId: 'b', data: null, base: 1 }]);
        // A deleted object stays as a row until the plan ends.
        await expect(c.push(plan, [element('c')])).rejects.toMatchObject({ code: 'AT002' });
        await c.push(plan, [element('b', 10, 2)]);
        expect(await c.rows('select objects from public.live_plans where id = $1', [plan])).toEqual([{ objects: 2 }]);
        await setting('objects_per_plan = 60000');
        expect((await c.rows<{ objects_per_plan: number }>('select objects_per_plan from public.live_settings'))[0].objects_per_plan).toBe(60000);
    });

    it('takes no more layers, teams and so on than the app can open, whoever adds them', async () => {
        const layer = (id: string, base = 0, data: object | null = { id }) => ({ collection: 'layers', entityId: id, data, base });
        const count = async () => (await c.rows<{ n: number }>("select count(*)::int as n from public.live_entities where plan_id = $1 and collection = 'layers' and data is not null", [plan]))[0].n;
        await c.as(owner);
        await c.push(plan, Array.from({ length: LIMITS.layers - 1 }, (_, i) => layer(`l${i}`)));
        // Both add the last one while apart.
        await c.push(plan, [layer('from-owner')]);
        await c.as(admin);
        await expect(c.push(plan, [layer('from-admin')])).rejects.toMatchObject({ code: 'AT006' });
        expect(await count()).toBe(LIMITS.layers);
        // Everything else still works: edits, other kinds, making room, swapping in one call.
        await c.push(plan, [layer('l0', 1), element('e1')]);
        await c.push(plan, [layer('l1', 1, null), layer('from-admin')]);
        await expect(c.push(plan, [layer('l1', 2)])).rejects.toMatchObject({ code: 'AT006' });
        // Outdated, so it would not be applied anyway: a conflict, not a refusal.
        expect((await c.push(plan, [layer('l1', 1), element('e2')])).conflicts).toHaveLength(1);
        await c.push(plan, [layer('l2', 1, null)]);
        await c.push(plan, [layer('l1', 2)]);
        expect(await count()).toBe(LIMITS.layers);
        const [row] = await c.rows<{ counts: Record<string, number> }>('select counts from public.live_plans where id = $1', [plan]);
        expect(row.counts).toMatchObject({ layers: LIMITS.layers, elements: 2 });
    });

    it('uses the same numbers as the app', async () => {
        const { tracks: _local, ...synced } = LIMITS;
        await c.root();
        expect((await c.rows<{ collection_objects: object }>('select collection_objects from public.live_settings'))[0].collection_objects).toEqual(synced);
    });

    it('answers a conflict once per object and counts what it sends back', async () => {
        await c.as(admin);
        await c.push(plan, [element('big', 100_000), element('small', 10)]);
        const stale = Array.from({ length: 100 }, () => element('big', 1, 0));
        const reply = await c.push(plan, [...stale, element('small', 1, 0)]);
        expect(reply.conflicts.map((conflict) => conflict.entityId)).toEqual(['big', 'small']);
        expect(reply.conflicts[0]).toMatchObject({ collection: 'elements', version: 1, by: 'Ada', data: { id: 'big' } });
        await c.root();
        const [{ bytes }] = await c.rows<{ bytes: number }>('select bytes from public.live_rate where user_id = $1', [admin]);
        expect(Number(bytes)).toBeGreaterThan(200_000);
        await setting('write_bytes_hour = 350000');
        await c.as(admin);
        await c.push(plan, [element('big', 1, 0)]);
        await expect(c.push(plan, [element('big', 1, 0)])).rejects.toMatchObject({ code: 'AT004' });
    });

    it('counts bytes exactly and refuses growth, never shrinking or deleting', async () => {
        await setting('plan_bytes = 5000');
        await c.as(admin);
        await c.push(plan, [element('a', 2000), element('b', 2000)]);
        await expect(c.push(plan, [element('c', 2000)])).rejects.toMatchObject({ code: 'AT002', message: 'plan full' });
        await c.push(plan, [element('a', 500, 1)]);
        await c.push(plan, [{ collection: 'elements', entityId: 'b', data: null, base: 1 }]);
        await c.push(plan, [element('c', 2000)]);
        const [row] = await c.rows<{ bytes: number; actual: number }>('select p.bytes, (select sum(octet_length(coalesce(data::text, $2)) + 160) from public.live_entities where plan_id = p.id)::int as actual from public.live_plans p where id = $1', [plan, '']);
        expect(Number(row.bytes)).toBe(row.actual);
        // A refused batch leaves nothing behind.
        await expect(c.push(plan, [element('d', 10), element('e', 4000)])).rejects.toMatchObject({ code: 'AT002' });
        expect(await c.rows("select 1 from public.live_entities where plan_id = $1 and entity_id = 'd'", [plan])).toHaveLength(0);
    });

    it('takes the longest valid route and refuses anything larger than one object may be', async () => {
        await c.as(admin);
        const points = Array.from({ length: 5000 }, (_, i) => [-123.1234567 - i / 1e7, -52.1234567]);
        await c.push(plan, [{ collection: 'elements', entityId: 'route', data: { id: 'route', points }, base: 0 }]);
        await expect(c.push(plan, [element('big', 200_000)])).rejects.toMatchObject({ code: 'AT001' });
        // The order of 5000 objects is one list.
        await c.push(plan, [{ collection: 'order', entityId: 'elements', data: Array.from({ length: 5000 }, (_, i) => `el_${i}_abcdefgh`), base: 0 }]);
    });

    it('stops new plans, then growth, near the free database size; small edits last longest', async () => {
        await setting('db_new_plans_stop = 1');
        await c.as(outsider);
        await expect(c.call('live_create_plan', 'x', null, 'x')).rejects.toMatchObject({ code: 'AT003' });
        await c.as(admin);
        await c.push(plan, [element('a', 100)]);
        await setting('db_growth_stop = 1');
        await c.as(admin);
        await expect(c.push(plan, [element('b', 5000)])).rejects.toMatchObject({ code: 'AT003', message: 'server full' });
        await c.push(plan, [element('b', 100)]);
        await setting('db_hard_stop = 1');
        await c.as(admin);
        await expect(c.push(plan, [element('c', 1)])).rejects.toMatchObject({ code: 'AT003' });
        await c.push(plan, [element('b', 10, 1)]);
        // Deletions alone always go through; the app sends them first when the server is full.
        const gone = (id: string, base: number) => ({ collection: 'elements', entityId: id, data: null, base });
        expect((await c.push(plan, [gone('a', 1), gone('b', 2)])).applied).toHaveLength(2);
        // Deleting what the server never had would only add a row.
        await expect(c.push(plan, [gone('never', 0)])).rejects.toMatchObject({ code: 'AT003' });
    });

    it('limits plans per account and what an account writes in an hour', async () => {
        await c.as(outsider);
        for (let i = 0; i < 5; i++) {
            await c.call('live_create_plan', `P${i}`, null, 'x');
        }
        await expect(c.call('live_create_plan', 'P6', null, 'x')).rejects.toThrow('limit');
        // Signed in with an email address: the higher number.
        await c.as(outsider, { is_anonymous: false });
        await c.call('live_create_plan', 'P6', null, 'x');
        await setting('write_bytes_hour = 3000');
        await c.as(admin);
        await c.push(plan, [element('a', 1500)]);
        await expect(c.push(plan, [element('a', 1500, 1)])).rejects.toMatchObject({ code: 'AT004' });
        await c.root();
        await db.query("update public.live_rate set hour = hour - interval '1 hour' where user_id = $1", [admin]);
        await c.as(admin);
        expect((await c.push(plan, [element('a', 1500, 1)])).applied).toHaveLength(1);
    });

    it('announces a push once, only on the plan channel, and slows down past the hourly number', async () => {
        await setting('hints_hour = 1');
        await c.root();
        await db.exec('delete from realtime.messages');
        await c.as(admin);
        await c.push(plan, [element('a'), element('b')], 'dev-1');
        await c.push(plan, [element('c')], 'dev-1');
        await c.push(plan, [element('c')], 'dev-1');
        await c.root();
        const sent = await c.rows<{ topic: string; payload: unknown; private: boolean }>('select topic, payload, private from realtime.messages');
        expect(sent).toEqual([{ topic: `plan:${plan}`, payload: { seq: 2, client: 'dev-1' }, private: true }]);
    });

    it('names the last writer in a conflict', async () => {
        await c.as(owner);
        await c.push(plan, [element('a')]);
        await c.as(admin);
        const reply = await c.push(plan, [element('a')]);
        expect(reply.conflicts[0]).toMatchObject({ entityId: 'a', version: 1, by: 'Sam' });
    });
});

describe('members', () => {
    it('closes every open code when someone is removed, so a new account cannot come back with it', async () => {
        const code = await join(await c.user(), 'viewer', 'Zed');
        await c.as(admin);
        const adminsCode = await c.call<string>('live_create_invite', plan, 'viewer');
        await expect(c.call('live_remove_member', plan, viewer)).rejects.toThrow('forbidden');
        await c.as(owner);
        await c.call('live_remove_member', plan, viewer);
        await c.as(await c.user());
        await expect(c.call('live_redeem_invite', code, 'again')).rejects.toThrow('invite');
        await expect(c.call('live_redeem_invite', adminsCode, 'again')).rejects.toThrow('invite');
        // Removed: reads nothing, writes nothing, and is told so.
        await c.as(viewer);
        expect(await c.rows('select * from public.live_entities where plan_id = $1', [plan])).toHaveLength(0);
        expect(await c.call('live_info', plan)).toEqual({ role: null, ended: false });
        await c.as(owner);
        expect(await c.call('live_banned', plan)).toEqual([{ userId: viewer, name: 'Vic' }]);
        // Leaving on one's own keeps the others' codes.
        const keep = await c.call<string>('live_create_invite', plan, 'viewer');
        await c.as(admin);
        await c.call('live_remove_member', plan, admin);
        await c.as(outsider);
        await c.call('live_redeem_invite', keep, 'Neu');
    });

    it('hands ownership to an admin only, by the owner only', async () => {
        for (const user of [admin, viewer, outsider]) {
            await c.as(user);
            await expect(c.call('live_transfer_owner', plan, user)).rejects.toThrow('forbidden');
        }
        await c.as(owner);
        await expect(c.call('live_transfer_owner', plan, viewer)).rejects.toThrow('role');
        await expect(c.call('live_transfer_owner', plan, outsider)).rejects.toThrow('role');
        await c.call('live_transfer_owner', plan, admin);
        expect((await c.call<{ role: string }>('live_info', plan)).role).toBe('admin');
        await expect(c.call('live_delete_plan', plan)).rejects.toThrow('forbidden');
        await c.as(admin);
        expect(await c.rows('select user_id from public.live_members where plan_id = $1 and role = $2', [plan, 'owner'])).toEqual([{ user_id: admin }]);
        await c.call('live_delete_plan', plan);
        await c.as(owner);
        expect(await c.call('live_info', plan)).toEqual({ role: null, ended: true });
    });

    it('survives the deletion of old anonymous accounts', async () => {
        await c.as(owner);
        await c.push(plan, [element('a')]);
        await c.root();
        await db.query('delete from auth.users where id = $1', [owner]);
        expect(await c.rows('select owner_id from public.live_plans where id = $1', [plan])).toEqual([{ owner_id: admin }]);
        await c.as(admin);
        expect((await c.call<{ role: string }>('live_info', plan)).role).toBe('owner');
        // Supabase's sample clean-up deletes everyone at once: the plan itself still stays.
        await c.root();
        await db.query('delete from auth.users where id = any($1)', [[admin, viewer]]);
        expect(await c.rows('select owner_id from public.live_plans where id = $1', [plan])).toEqual([{ owner_id: null }]);
        expect(await c.rows('select 1 from public.live_entities where plan_id = $1', [plan])).toHaveLength(1);
    });

    it('shows open codes to the owner, and to an admin only their own', async () => {
        await c.as(admin);
        const mine = await c.call<string>('live_create_invite', plan, 'viewer');
        expect((await c.call<{ code: string }[]>('live_open_invites', plan)).map((row) => row.code)).toEqual([mine]);
        await c.as(owner);
        expect(await c.call<unknown[]>('live_open_invites', plan)).toHaveLength(3);
        await c.as(viewer);
        await expect(c.call('live_open_invites', plan)).rejects.toThrow('forbidden');
    });
});

describe('history', () => {
    const history = () => c.rows<{ version: number; data: { text: string }; writer_name: string; replacer_name: string; removed: boolean; label: string }>(
        'select version::int, data, writer_name, replacer_name, removed, label from public.live_history where plan_id = $1 order by id', [plan]);

    it('keeps what someone else overwrote or deleted, with names, for owner and admins only', async () => {
        await c.as(owner);
        await c.push(plan, [{ collection: 'elements', entityId: 'a', data: { id: 'a', label: 'Tor Nord', text: 'v1' }, base: 0 }]);
        await c.as(admin);
        await c.push(plan, [{ collection: 'elements', entityId: 'a', data: { id: 'a', label: 'Tor', text: 'v2' }, base: 1 }]);
        await c.push(plan, [{ collection: 'elements', entityId: 'a', data: null, base: 2 }]);
        const rows = await history();
        expect(rows).toMatchObject([
            { version: 1, label: 'Tor Nord', writer_name: 'Sam', replacer_name: 'Ada', removed: false, data: { text: 'v1' } },
            { version: 2, writer_name: 'Ada', replacer_name: 'Ada', removed: true, data: { text: 'v2' } },
        ]);
        await expect(db.query('delete from public.live_history')).rejects.toThrow('permission denied');
        for (const user of [viewer, outsider]) {
            await c.as(user);
            expect(await history()).toHaveLength(0);
        }
        await c.as('anon');
        await expect(history()).rejects.toThrow('permission denied');
    });

    it('folds rapid saves of one device, keeps another device apart and stays bounded', async () => {
        await c.as(owner);
        await c.push(plan, [element('a', 1)]);
        for (let i = 1; i <= 10; i++) {
            await c.push(plan, [element('a', i + 1, i)]);
        }
        expect(await history()).toHaveLength(1);
        await c.push(plan, [element('a', 50, 11)], 'old-app');
        expect((await history()).map((row) => row.version)).toEqual([1, 11]);
        // Many replaced versions: at most 20 per object and the plan's byte share.
        for (let i = 12; i < 45; i++) {
            await c.push(plan, [element('a', 50, i)], `dev-${i % 2}`);
            await c.push(plan, [{ ...element('a', 60, i + 1) }], 'other').catch(() => undefined);
            const [{ version }] = await c.rows<{ version: number }>("select version::int from public.live_entities where plan_id = $1 and entity_id = 'a'", [plan]);
            i = version - 1;
        }
        expect((await history()).length).toBeLessThanOrEqual(20);
        await setting('history_bytes = 3000');
        await c.as(owner);
        for (const id of ['x', 'y', 'z']) {
            await c.push(plan, [element(id, 1200)]);
            await c.push(plan, [element(id, 10, 1)], 'other');
        }
        const [{ total }] = await c.rows<{ total: number }>('select sum(bytes + 200)::int as total from public.live_history where plan_id = $1', [plan]);
        expect(total).toBeLessThanOrEqual(3000);
        expect((await history()).at(-1)?.data.text).toHaveLength(1200);
    });
});

describe('public view link', () => {
    it('reads the plan without an account, and nothing else', async () => {
        await c.as(owner);
        const token = await c.call<string>('live_view_set', plan);
        expect(token).toMatch(/^[A-Za-z0-9_-]{32}$/);
        await c.push(plan, [element('a'), element('b')]);
        await c.as(admin);
        await c.call('live_chat_send', plan, 'geheim');
        await c.as('anon');
        const first = await c.call<{ seq: number; rows: Record<string, unknown>[]; name: string }>('live_view_pull', token, 0, 1);
        expect(first).toMatchObject({ planId: plan, name: 'Zug Alpha', seq: 2 });
        expect(first.rows).toHaveLength(1);
        // No account ids or devices of the planners.
        expect(Object.keys(first.rows[0]).sort()).toEqual(['collection', 'data', 'entity_id', 'seq', 'version']);
        expect((await c.call<{ rows: unknown[] }>('live_view_pull', token, 2, 200)).rows).toHaveLength(0);
        await expect(c.push(plan, [element('c')])).rejects.toThrow('permission denied');
        for (const sql of ['live_entities', 'live_plans', 'live_members', 'live_chat', 'live_view_links', 'live_history', 'live_settings', 'live_pictures']) {
            await expect(db.query(`select * from public.${sql}`)).rejects.toThrow('permission denied');
        }
        // Only the hash is stored.
        await c.root();
        expect(await c.rows('select 1 from public.live_view_links where token_hash = $1', [token])).toHaveLength(0);
    });

    it('ends for everyone when replaced or switched off, and only the owner can do that', async () => {
        await c.as(owner);
        const old = await c.call<string>('live_view_set', plan);
        for (const user of [admin, viewer, outsider]) {
            await c.as(user);
            await expect(c.call('live_view_set', plan)).rejects.toThrow('forbidden');
            await expect(c.call('live_view_off', plan)).rejects.toThrow('forbidden');
        }
        await c.as(owner);
        const next = await c.call<string>('live_view_set', plan);
        await c.as('anon');
        await expect(c.call('live_view_pull', old, 0, 10)).rejects.toMatchObject({ code: 'AT005' });
        await expect(c.call('live_view_pictures', old)).rejects.toMatchObject({ code: 'AT005' });
        await c.call('live_view_pull', next, 0, 10);
        await expect(c.call('live_view_pull', plan, 0, 10)).rejects.toMatchObject({ code: 'AT005' });
        await expect(c.call('live_view_pull', null, 0, 10)).rejects.toMatchObject({ code: 'AT005' });
        await c.as(owner);
        await c.call('live_view_off', plan);
        await c.as('anon');
        await expect(c.call('live_view_pull', next, 0, 10)).rejects.toMatchObject({ code: 'AT005' });
    });

    it('gives link viewers only signed addresses of pictures the plan still shows', async () => {
        await c.as(owner);
        const token = await c.call<string>('live_view_set', plan);
        await c.push(plan, [image('i1', HASH(1))]);
        await store(`${plan}/${HASH(1)}`);
        expect((await c.call<{ sign: string[] }>('live_info', plan)).sign).toEqual([HASH(1)]);
        const until = new Date(Date.now() + 30 * 86400000).toISOString();
        const url = (p: string, h: string) => `/object/sign/live-assets/${p}/${h}?token=${'a'.repeat(30)}.b-c_d`;
        await expect(c.call('live_view_sign', plan, HASH(1), 'https://evil.example/x', until)).rejects.toMatchObject({ code: '22023' });
        await expect(c.call('live_view_sign', plan, HASH(1), url(crypto.randomUUID(), HASH(1)), until)).rejects.toMatchObject({ code: '22023' });
        await c.as(viewer);
        await expect(c.call('live_view_sign', plan, HASH(1), url(plan, HASH(1)), until)).rejects.toThrow('forbidden');
        await c.as(admin);
        await c.call('live_view_sign', plan, HASH(1), url(plan, HASH(1)), until);
        expect((await c.call<{ sign: string[] }>('live_info', plan)).sign).toEqual([]);
        await c.as('anon');
        expect(await c.call('live_view_pictures', token)).toEqual({ [HASH(1)]: url(plan, HASH(1)) });
        await c.as(owner);
        await c.push(plan, [{ collection: 'images', entityId: 'i1', data: null, base: 1 }]);
        await c.as('anon');
        expect(await c.call('live_view_pictures', token)).toEqual({});
    });
});

describe('who is editing', () => {
    it('travels on a channel that only owner and admins can join or send to', async () => {
        const can = async (user: string, topic: string) => {
            await c.as(user);
            await db.query("select set_config('realtime.topic', $1, false)", [topic]);
            const sent = await db.query("insert into realtime.messages (topic, extension, event, private) values ($1, 'broadcast', 'editing', true)", [topic]).then(() => true, () => false);
            const seen = (await db.query("select 1 from realtime.messages where topic = $1 and event = 'editing'", [topic])).rows.length > 0;
            return { sent, seen };
        };
        await c.root();
        await db.exec('grant select, insert on realtime.messages to authenticated, anon');
        const topic = `plan:${plan}:edit`;
        for (const user of [owner, admin]) {
            expect(await can(user, topic)).toEqual({ sent: true, seen: true });
        }
        for (const user of [viewer, outsider, 'anon']) {
            expect(await can(user, topic)).toEqual({ sent: false, seen: false });
        }
        // The plan's own channel still reaches viewers: change hints and briefings.
        await can(admin, `plan:${plan}`);
        expect((await can(viewer, `plan:${plan}`)).seen).toBe(true);
    });
});

describe('pictures', () => {
    it('accepts uploads only for a reserved slot of an owner or admin', async () => {
        await c.as(admin);
        await expect(store(`${plan}/${HASH(1)}`)).rejects.toThrow('row-level security');
        expect(await c.call('live_picture_reserve', plan, HASH(1), 1000)).toBe('ok');
        await store(`${plan}/${HASH(1)}`);
        // Released apps don't ask: the object that shows the picture opens its slot.
        await c.push(plan, [image('i2', HASH(2))]);
        await store(`${plan}/${HASH(2)}`);
        for (const user of [viewer, outsider, 'anon']) {
            await c.as(user);
            await expect(store(`${plan}/${HASH(3)}`)).rejects.toThrow('row-level security');
            await expect(c.call('live_picture_reserve', plan, HASH(3), 10)).rejects.toThrow();
        }
    });

    it('holds a plan to six pictures and three megabytes, and the server to its free size', async () => {
        await c.as(admin);
        const mb = 1024 * 1024;
        expect(await c.call('live_picture_reserve', plan, HASH(1), 4 * mb)).toBe('bytes');
        expect(await c.call('live_picture_reserve', plan, HASH(1), 2 * mb)).toBe('ok');
        expect(await c.call('live_picture_reserve', plan, HASH(2), 2 * mb)).toBe('bytes');
        for (let i = 2; i <= 6; i++) {
            expect(await c.call('live_picture_reserve', plan, HASH(i), 1000)).toBe('ok');
        }
        expect(await c.call('live_picture_reserve', plan, HASH(7), 1000)).toBe('count');
        await c.push(plan, [image('i7', HASH(7))]);
        await expect(store(`${plan}/${HASH(7)}`)).rejects.toThrow('row-level security');
        await c.root();
        await db.exec('delete from storage.objects');
        await setting('storage_stop = 500');
        await store('other/file', 600);
        await c.as(admin);
        expect(await c.call('live_picture_reserve', plan, HASH(1), 1000)).toBe('full');
        await expect(store(`${plan}/${HASH(1)}`)).rejects.toThrow('row-level security');
    });

    it('compares the real size with the reservation', async () => {
        const mb = 1024 * 1024;
        await c.as(admin);
        expect(await c.call('live_picture_reserve', plan, HASH(1), 2.9 * mb | 0)).toBe('ok');
        expect(await c.call('live_picture_reserve', plan, HASH(2), 1)).toBe('ok');
        // Before the big one is there, and after.
        await expect(store(`${plan}/${HASH(2)}`, 3 * mb)).rejects.toThrow('row-level security');
        // The declared length of a form upload includes its framing.
        await store(`${plan}/${HASH(1)}`, (2.9 * mb | 0) + 400);
        await expect(store(`${plan}/${HASH(2)}`, 3 * mb)).rejects.toThrow('row-level security');
        // Slots a released app got with its objects have no reserved size: the plan's total counts.
        await c.push(plan, [image('i3', HASH(3))]);
        await expect(store(`${plan}/${HASH(3)}`, mb)).rejects.toThrow('row-level security');
        await store(`${plan}/${HASH(3)}`, 50_000);
        await c.root();
        const [{ total }] = await c.rows<{ total: number }>("select sum((metadata->>'size')::bigint)::int as total from storage.objects");
        expect(total).toBeLessThan(3 * mb);
    });

    it('goes by the larger of two sizes, and still takes an upload that states none', async () => {
        const put = (n: number, metadata: object | null) => db.query("insert into storage.objects (bucket_id, name, metadata) values ('live-assets', $1, $2)", [`${plan}/${HASH(n)}`, metadata && JSON.stringify(metadata)]);
        await c.as(admin);
        for (const n of [1, 2, 3]) {
            expect(await c.call('live_picture_reserve', plan, HASH(n), 1000)).toBe('ok');
        }
        await expect(put(1, { contentLength: 1000, size: 2_000_000 })).rejects.toThrow('row-level security');
        await expect(put(1, { contentLength: 2_000_000, size: 1000 })).rejects.toThrow('row-level security');
        await put(1, { contentLength: 1000, size: 1000 });
        await put(2, { mimetype: 'image/png' });
        await put(3, null);
        // Without a slot, no size helps.
        await expect(put(4, null)).rejects.toThrow('row-level security');
    });

    it('swaps a picture at once, but only when the old file is really gone', async () => {
        await setting('pictures_per_plan = 1');
        await c.as(admin);
        expect(await c.call('live_picture_reserve', plan, HASH(1), 1000)).toBe('ok');
        // Still on its way: nobody can take the slot.
        await c.call('live_picture_release', plan);
        expect(await c.call('live_picture_reserve', plan, HASH(2), 1000)).toBe('count');
        await store(`${plan}/${HASH(1)}`);
        await c.push(plan, [image('i1', HASH(1))]);
        await c.push(plan, [image('i1', HASH(2), 1)]);
        expect(await c.call('live_picture_reserve', plan, HASH(2), 1000)).toBe('count');
        expect(await c.call('live_picture_unused', plan)).toEqual([HASH(1)]);
        // Claiming it without deleting the file changes nothing.
        await c.call('live_picture_release', plan);
        expect(await c.call('live_picture_reserve', plan, HASH(2), 1000)).toBe('count');
        await db.query('delete from storage.objects where name = $1', [`${plan}/${HASH(1)}`]);
        await c.call('live_picture_release', plan);
        expect(await c.call('live_picture_reserve', plan, HASH(2), 1000)).toBe('ok');
        await store(`${plan}/${HASH(2)}`);
    });

    it('lets the owner delete any picture, an admin only unused ones, others none', async () => {
        await c.as(admin);
        await c.push(plan, [image('i1', HASH(1))]);
        await c.call('live_picture_reserve', plan, HASH(2), 1000);
        await store(`${plan}/${HASH(1)}`);
        await store(`${plan}/${HASH(2)}`);
        const remove = async (n: number) => (await db.query('delete from storage.objects where name = $1', [`${plan}/${HASH(n)}`])).affectedRows;
        for (const user of [viewer, outsider, 'anon']) {
            await c.as(user);
            expect(await remove(2).catch(() => 0)).toBe(0);
        }
        await c.as(admin);
        expect(await remove(1)).toBe(0);
        expect(await c.call('live_picture_unused', plan)).toEqual([HASH(2)]);
        expect(await remove(2)).toBe(1);
        await c.as(owner);
        await c.call('live_picture_release', plan);
        expect(await remove(1)).toBe(1);
        await c.root();
        expect(await c.rows<{ hash: string }>('select hash from public.live_pictures where plan_id = $1', [plan])).toEqual([{ hash: HASH(1) }]);
    });
});

describe('upkeep', () => {
    it('expires plans by activity only, lists first, and is out of reach for the app', async () => {
        await c.as(owner);
        for (const fn of ['live_expire_plans()', 'live_orphan_pictures()', "live_view_plan('x')", 'live_storage_bytes()', "live_hint(null, '{}')", 'live_plan_limit()']) {
            await expect(db.query(`select * from public.${fn}`)).rejects.toThrow('permission denied');
        }
        await c.root();
        // An old account with an active plan is not touched.
        await db.query("update auth.users set created_at = now() - interval '5 years' where id = $1", [owner]);
        expect(await c.rows('select * from public.live_expire_plans()')).toHaveLength(0);
        await db.query("update public.live_plans set last_activity = now() - interval '200 days' where id = $1", [plan]);
        expect(await c.rows('select plan_id from public.live_expire_plans()')).toEqual([{ plan_id: plan }]);
        expect(await c.rows('select 1 from public.live_plans where id = $1', [plan])).toHaveLength(1);
        await expect(c.rows('select * from public.live_expire_plans(5, true)')).rejects.toThrow('at least 90 days');
        // Opening it counts as use.
        await c.as(viewer);
        await c.call('live_info', plan);
        await c.root();
        expect(await c.rows('select * from public.live_expire_plans()')).toHaveLength(0);
        await db.query("update public.live_plans set last_activity = now() - interval '200 days' where id = $1", [plan]);
        await store(`${plan}/${HASH(1)}`, 700);
        expect(await c.rows('select plan_id from public.live_expire_plans(p_apply => true)')).toEqual([{ plan_id: plan }]);
        expect(await c.rows('select folder, bytes::int from public.live_orphan_pictures()')).toEqual([{ folder: plan, bytes: 700 }]);
    });

    it('takes over a server that already has plans, also ones above the new limits', async () => {
        const old = await startDb({ migrations: MIGRATIONS.slice(0, 1) });
        const o = new Client(old);
        const user = await o.user();
        await o.as(user);
        const ids: string[] = [];
        for (let i = 0; i < 7; i++) {
            ids.push(await o.call<string>('live_create_plan', `P${i}`, null, 'Sam'));
        }
        await o.push(ids[0], [element('huge', 300_000), element('small', 10)]);
        await o.root();
        for (let i = 1; i <= 8; i++) {
            await old.query("insert into storage.objects (bucket_id, name, metadata) values ('live-assets', $1, '{\"size\": 5000000}')", [`${ids[0]}/${HASH(i)}`]);
        }
        await applyMigrations(old, MIGRATIONS.slice(1));
        expect(await o.rows('select objects from public.live_plans where id = $1', [ids[0]])).toEqual([{ objects: 2 }]);
        expect(await o.rows('select counts from public.live_plans where id = $1', [ids[0]])).toEqual([{ counts: { elements: 2 } }]);
        await o.unlock(user);
        await o.as(user);
        const info = await o.call<{ bytes: number; pictures: number; role: string }>('live_info', ids[0]);
        expect(info).toMatchObject({ role: 'owner', pictures: 8 });
        expect(info.bytes).toBeGreaterThan(300_000);
        // The large object can still be edited and shrunk, just not grown.
        expect((await o.push(ids[0], [element('huge', 299_000, 1)])).applied).toHaveLength(1);
        await expect(o.push(ids[0], [element('huge', 299_500, 2)])).rejects.toMatchObject({ code: 'AT001' });
        await expect(o.call('live_create_plan', 'more', null, 'x')).rejects.toThrow('limit');
        await old.close();
    }, 60000);
});
