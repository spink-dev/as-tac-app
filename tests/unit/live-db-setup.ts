import { PGlite } from '@electric-sql/pglite';
import { readFileSync, readdirSync } from 'node:fs';

/**
 * A PGlite database with the parts of Supabase the migrations touch rebuilt in small: auth.uid(),
 * default grants to anon/authenticated, storage.objects with row level security, realtime.send().
 * It is not a Supabase server; what only a real project can show is listed in supabase/README.md.
 */
export const MIGRATIONS = readdirSync('supabase/migrations').filter((name) => name.endsWith('.sql')).sort();

export async function startDb(options: { migrations?: string[] } = {}): Promise<PGlite> {
    const db = new PGlite();
    await db.exec(`create role anon; create role authenticated; create schema auth; create schema storage; create schema realtime;
        create table auth.users(id uuid primary key, is_anonymous boolean default true, created_at timestamptz default now());
        create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid$$;
        grant usage on schema auth, public, storage, realtime to authenticated, anon;
        grant execute on function auth.uid() to authenticated, anon;
        alter default privileges in schema public grant all on tables to anon, authenticated;
        alter default privileges in schema public grant execute on functions to anon, authenticated;
        create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
        create table storage.objects(id uuid primary key default gen_random_uuid(), bucket_id text, name text, metadata jsonb, unique (bucket_id, name));
        alter table storage.objects enable row level security;
        grant select, insert, update, delete on storage.objects to authenticated, anon;
        create table realtime.messages(id bigint generated always as identity, topic text, extension text, event text, payload jsonb, private boolean);
        alter table realtime.messages enable row level security;
        create function realtime.topic() returns text language sql stable as $$select current_setting('realtime.topic', true)$$;
        create function realtime.send(payload jsonb, event text, topic text, private boolean default true) returns void language sql as
            $$insert into realtime.messages(topic, extension, event, payload, private) values (topic, 'broadcast', event, payload, private)$$;`);
    await applyMigrations(db, options.migrations ?? MIGRATIONS);
    return db;
}

export async function applyMigrations(db: PGlite, names: string[]) {
    for (const name of names) {
        await db.exec(readFileSync(`supabase/migrations/${name}`, 'utf8'));
    }
}

export type PushReply = { applied: { entityId: string; version: number; seq: number }[]; conflicts: { entityId: string; version: number; data: unknown; by?: string | null }[] };

export class Client {
    constructor(readonly db: PGlite) {}

    /** Act as this signed-in user (`null`: signed in without an account, `'anon'`: only the public key). */
    async as(user: string | null, claims: Record<string, unknown> = {}) {
        await this.db.exec('reset role');
        await this.db.query("select set_config('request.jwt.claim.sub', $1, false), set_config('request.jwt.claims', $2, false)", [user && user !== 'anon' ? user : '', JSON.stringify(claims)]);
        await this.db.exec(user === 'anon' ? 'set role anon' : 'set role authenticated');
    }

    async root() {
        await this.db.exec('reset role');
    }

    async call<T = unknown>(fn: string, ...args: unknown[]): Promise<T> {
        const result = await this.db.query<{ r: T }>(`select public.${fn}(${args.map((_, i) => `$${i + 1}`).join(', ')}) as r`, args);
        return result.rows[0].r;
    }

    push(plan: string, ops: unknown[], client = 'client-a'): Promise<PushReply> {
        return this.call<PushReply>('live_push', plan, JSON.stringify(ops), client);
    }

    async rows<T = Record<string, unknown>>(sql: string, args: unknown[] = []): Promise<T[]> {
        return (await this.db.query<T>(sql, args)).rows;
    }

    async user(): Promise<string> {
        await this.root();
        const id = crypto.randomUUID();
        await this.db.query('insert into auth.users (id) values ($1)', [id]);
        return id;
    }

    /** Give accounts the right to start plans, as a key would (keys themselves: live-keys.test.ts). */
    async unlock(...users: string[]) {
        await this.root();
        const label = crypto.randomUUID();
        await this.call('live_key_create', label, users.length);
        for (const user of users) {
            await this.db.query('insert into public.live_creators (user_id, key_id) select $1, id from public.live_keys where label = $2', [user, label]);
        }
    }
}
