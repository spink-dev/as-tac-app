import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { PGlite } from '@electric-sql/pglite';
import { Client, startDb } from './live-db-setup';

/** Who may start live plans (PGlite, not a Supabase server). */
let db: PGlite;
let c: Client;
let key: string;
let holder: string;
let other: string;

beforeAll(async () => {
    db = await startDb();
    c = new Client(db);
}, 60000);
afterAll(async () => {
    await db?.close();
});
beforeEach(async () => {
    await c.root();
    await db.exec('delete from public.live_keys; delete from public.live_plans; update public.live_settings set creation_needs_key = true;');
    key = await c.call<string>('live_key_create', 'Sam', 2);
    [holder, other] = [await c.user(), await c.user()];
});

const create = () => c.call<string>('live_create_plan', 'Zug Alpha', null, 'x');

describe('live key', () => {
    it('is long, readable and stored only as a hash', async () => {
        expect(key).toMatch(/^([0-9a-f]{4}-){7}[0-9a-f]{4}$/);
        const stored = JSON.stringify(await c.rows('select * from public.live_keys'));
        expect(stored).not.toContain(key);
        expect(stored).not.toContain(key.replaceAll('-', ''));
    });

    it('is needed to start a plan', async () => {
        await c.as(other);
        expect(await c.call('live_may_create')).toBe(false);
        await expect(create()).rejects.toMatchObject({ code: 'AT007' });
        await expect(c.call('live_unlock', '0000-0000')).rejects.toMatchObject({ code: 'AT007' });
        await expect(c.call('live_unlock', null)).rejects.toMatchObject({ code: 'AT007' });
        await expect(create()).rejects.toMatchObject({ code: 'AT007' });
        await c.as(holder);
        await c.call('live_unlock', ` ${key.toUpperCase().replaceAll('-', ' ')} `);
        expect(await c.call('live_may_create')).toBe(true);
        expect(await create()).toBeTruthy();
    });

    it('cannot be bypassed, read or made through the API', async () => {
        for (const user of [other, 'anon']) {
            await c.as(user);
            for (const sql of [
                `insert into public.live_plans (name, owner_id) values ('x', '${other}')`,
                `insert into public.live_creators (user_id, key_id) select '${other}', 1`,
                'select * from public.live_keys', 'select * from public.live_creators',
                'update public.live_settings set creation_needs_key = false',
                "select public.live_key_create('mine', 5)", "select public.live_key_revoke('Sam')", "select public.live_key_hash('x')",
            ]) {
                const outcome = await c.rows(sql).then((rows) => rows.length, () => 'refused');
                expect([0, 'refused'], sql).toContain(outcome);
            }
        }
        await c.as('anon');
        await expect(c.call('live_unlock', key)).rejects.toMatchObject({ code: '42501' });
        await expect(create()).rejects.toMatchObject({ code: '42501' });
        await c.root();
        expect(await c.rows('select 1 from public.live_plans')).toHaveLength(0);
        expect(await c.rows('select 1 from public.live_creators')).toHaveLength(0);
        expect(await c.rows('select 1 from public.live_settings where creation_needs_key')).toHaveLength(1);
        expect(await c.rows('select 1 from public.live_keys where revoked_at is null')).toHaveLength(1);
    });

    it('is not needed to join, and joining does not hand it on', async () => {
        await c.as(holder);
        await c.call('live_unlock', key);
        const plan = await create();
        const code = await c.call<string>('live_create_invite', plan, 'admin');
        await c.as(other);
        await c.call('live_redeem_invite', code, 'Ada');
        const reply = await c.push(plan, [{ collection: 'elements', entityId: 'e1', data: { id: 'e1' }, base: 0 }]);
        expect(reply.applied).toHaveLength(1);
        await expect(create()).rejects.toMatchObject({ code: 'AT007' });
        await c.as(holder);
        await c.call('live_transfer_owner', plan, other);
        await c.as(other);
        await expect(create()).rejects.toMatchObject({ code: 'AT007' });
    });

    it('works for a limited number of accounts', async () => {
        const third = await c.user();
        for (const user of [holder, other, holder]) {
            await c.as(user);
            await c.call('live_unlock', key);
        }
        await c.as(third);
        await expect(c.call('live_unlock', key)).rejects.toMatchObject({ code: 'AT008' });
        await expect(create()).rejects.toMatchObject({ code: 'AT007' });
    });

    it('stops new plans at once when revoked, and keeps existing ones', async () => {
        await c.as(holder);
        await c.call('live_unlock', key);
        const plan = await create();
        await c.root();
        await c.call('live_key_revoke', 'sam');
        await expect(c.call('live_key_revoke', 'sam')).rejects.toThrow('no active key');
        await c.as(holder);
        expect(await c.call('live_may_create')).toBe(false);
        await expect(create()).rejects.toMatchObject({ code: 'AT007' });
        await expect(c.call('live_unlock', key)).rejects.toMatchObject({ code: 'AT007' });
        expect((await c.push(plan, [{ collection: 'elements', entityId: 'e1', data: { id: 'e1' }, base: 0 }])).applied).toHaveLength(1);
        await c.root();
        const next = await c.call<string>('live_key_create', 'Sam', 1);
        await c.as(holder);
        await c.call('live_unlock', next);
        expect(await create()).toBeTruthy();
    });

    it('can be switched off for an open server', async () => {
        await c.root();
        await db.exec('update public.live_settings set creation_needs_key = false');
        await c.as(other);
        expect(await create()).toBeTruthy();
    });
});
