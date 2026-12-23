-- Live plans behind a key: only accounts that unlocked the server with a valid key can start one.
-- The address and publishable key of the project are public, so the app hiding a button protects nothing:
-- the check sits in live_create_plan. Invited people need no key; standalone use never touches the server.
begin;

-- `false` opens the server to everybody again.
alter table public.live_settings add column creation_needs_key boolean not null default true;

create table public.live_keys (
    id bigint generated always as identity primary key,
    label text not null check (label = btrim(label) and char_length(label) between 1 and 60),
    -- Only the SHA-256: the key itself is shown once, when it is created.
    key_hash text not null unique,
    -- Device sign-in makes one account per browser, so one person needs a few.
    accounts int not null check (accounts between 1 and 100),
    created_at timestamptz not null default now(),
    revoked_at timestamptz
);
create unique index live_keys_label on public.live_keys(lower(label)) where revoked_at is null;

create table public.live_creators (
    user_id uuid primary key references auth.users(id) on delete cascade,
    key_id bigint not null references public.live_keys(id) on delete cascade,
    unlocked_at timestamptz not null default now()
);
create index live_creators_key on public.live_creators(key_id);

-- No policies: nobody reads or writes these through the API.
alter table public.live_keys enable row level security;
alter table public.live_creators enable row level security;
revoke all on public.live_keys, public.live_creators from public, anon, authenticated;

create function public.live_key_hash(p_key text) returns text
language sql immutable set search_path = '' as $$
    -- Spaces, dashes and upper case from copying or typing don't matter.
    select encode(sha256(convert_to(lower(regexp_replace(coalesce(p_key, ''), '[^0-9A-Za-z]', '', 'g')), 'UTF8')), 'hex');
$$;

-- For the SQL editor only. Returns the new key: the one time it can be read.
create function public.live_key_create(p_label text, p_accounts int default 5) returns text
language plpgsql security definer set search_path = '' as $$
declare v_key text;
begin
    -- 128 of the bits of two random UUIDs (122 random bits each).
    v_key := encode(substr(sha256(convert_to(gen_random_uuid()::text || gen_random_uuid()::text, 'UTF8')), 1, 16), 'hex');
    insert into public.live_keys (label, key_hash, accounts) values (btrim(p_label), public.live_key_hash(v_key), p_accounts);
    return btrim(regexp_replace(v_key, '(.{4})', '\1-', 'g'), '-');
end;
$$;

-- For the SQL editor only. Every account that used the key can start no new plan from now on; plans that exist stay.
create function public.live_key_revoke(p_label text) returns text
language plpgsql security definer set search_path = '' as $$
begin
    update public.live_keys set revoked_at = now() where lower(label) = lower(btrim(p_label)) and revoked_at is null;
    if not found then
        raise exception 'no active key with this label';
    end if;
    return 'revoked';
end;
$$;

create function public.live_may_create() returns boolean
language sql stable security definer set search_path = '' as $$
    select auth.uid() is not null and (not (select s.creation_needs_key from public.live_settings s)
        or exists (select 1 from public.live_creators c join public.live_keys k on k.id = c.key_id where c.user_id = auth.uid() and k.revoked_at is null));
$$;

create function public.live_unlock(p_key text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_key public.live_keys;
begin
    if auth.uid() is null then
        raise exception 'unauthenticated' using errcode = '42501';
    end if;
    -- The lock makes parallel calls count one after the other.
    select * into v_key from public.live_keys where key_hash = public.live_key_hash(p_key) and revoked_at is null for update;
    if not found then
        raise exception 'key not valid' using errcode = 'AT007';
    end if;
    if exists (select 1 from public.live_creators where user_id = auth.uid() and key_id = v_key.id) then
        return;
    end if;
    if (select count(*) from public.live_creators where key_id = v_key.id) >= v_key.accounts then
        raise exception 'key used up' using errcode = 'AT008';
    end if;
    insert into public.live_creators (user_id, key_id) values (auth.uid(), v_key.id)
        on conflict (user_id) do update set key_id = excluded.key_id, unlocked_at = now();
end;
$$;

-- As before, plus the key. Same signature on purpose: a second one would leave this one open.
create or replace function public.live_create_plan(p_name text, p_area text, p_display text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
    if auth.uid() is null then
        raise exception 'unauthenticated' using errcode = '42501';
    end if;
    if not public.live_may_create() then
        raise exception 'key needed' using errcode = 'AT007';
    end if;
    -- One at a time per account: parallel calls must not slip past the count.
    perform pg_advisory_xact_lock(hashtextextended('live_create_plan:' || auth.uid()::text, 0));
    if (select count(*) from public.live_plans where owner_id = auth.uid()) >= public.live_plan_limit() then
        raise exception 'limit';
    end if;
    if pg_database_size(current_database()) > (select db_new_plans_stop from public.live_settings) then
        raise exception 'server full' using errcode = 'AT003';
    end if;
    insert into public.live_plans (name, owner_id, area_id) values (left(btrim(p_name), 120), auth.uid(), nullif(left(p_area, 120), '')) returning id into v_id;
    insert into public.live_members (plan_id, user_id, role, display_name) values (v_id, auth.uid(), 'owner', left(coalesce(p_display, ''), 40));
    return v_id;
end;
$$;

revoke all on function public.live_key_hash(text), public.live_key_create(text, int), public.live_key_revoke(text), public.live_may_create(), public.live_unlock(text)
    from public, anon, authenticated;
grant execute on function public.live_may_create(), public.live_unlock(text) to authenticated;

commit;
