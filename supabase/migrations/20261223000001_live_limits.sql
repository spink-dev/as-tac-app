-- AS-TAC live, second step: byte limits, history, public view link, lifecycle, small change hints.
-- Additive: released app versions keep working (same function signatures, same reply fields).
-- Own error codes: AT001 object too large, AT002 plan full, AT003 server near its free limit,
-- AT004 too much written in an hour, AT005 view link not valid (any more).
-- Released apps go by the text: a refusal containing "limit", "batch", "constraint", "too large",
-- "payload" or "invalid input" makes them throw the change away. AT002, AT003 and AT004 are temporary
-- and must not contain any of these words. AT001 and AT006 (too many objects of one kind) contain
-- "limit" on purpose: the one object is set aside and the other changes go on.
begin;

-- ───────────────────────────── Limits (one row, change them here) ─────────────────────────────
create table public.live_settings (
    only_row boolean primary key default true check (only_row),
    plans_anonymous int not null default 5,
    plans_account int not null default 10,
    members_per_plan int not null default 100,
    plan_bytes bigint not null default 5242880,
    -- The app's longest valid route (5000 points, 7 decimals) is about 140 KB as JSON text.
    object_bytes bigint not null default 196608,
    -- An order list names every object of one kind.
    order_bytes bigint not null default 262144,
    -- Deleted objects stay as rows and count too.
    objects_per_plan int not null default 60000,
    -- What the app accepts when it opens a plan (LIMITS in src/core/model/schema.ts); one more, and nobody could join.
    collection_objects jsonb not null default '{"layers": 64, "elements": 20000, "drawings": 5000, "images": 32, "teams": 200, "phases": 100, "log": 5000}',
    pictures_per_plan int not null default 6,
    picture_bytes bigint not null default 3145728,
    history_bytes bigint not null default 2097152,
    history_rows int not null default 2000,
    chat_bytes bigint not null default 524288,
    write_bytes_hour bigint not null default 62914560,
    hints_hour int not null default 1200,
    -- Free project: 500 MB database. New plans stop first, so existing plans keep room to grow.
    db_new_plans_stop bigint not null default 314572800,
    db_growth_stop bigint not null default 440401920,
    db_hard_stop bigint not null default 482344960,
    -- Free project: 1 GB file storage.
    storage_stop bigint not null default 943718400,
    expire_days int not null default 180 check (expire_days >= 90)
);
insert into public.live_settings default values;

create function public.live_row_bytes(p_data jsonb) returns bigint
language sql immutable set search_path = '' as $$
    -- Text size plus a flat share for the row and its two index entries (tombstones cost that too).
    select coalesce(octet_length(p_data::text), 0)::bigint + 160;
$$;

alter table public.live_plans add column bytes bigint not null default 0;
alter table public.live_plans add column objects int not null default 0;
-- Objects per collection, deleted ones not counted.
alter table public.live_plans add column counts jsonb not null default '{}';
alter table public.live_plans add column last_activity timestamptz not null default now();
create index live_plans_activity on public.live_plans(last_activity);
update public.live_plans p set bytes = coalesce((select sum(public.live_row_bytes(e.data)) from public.live_entities e where e.plan_id = p.id), 0),
    objects = (select count(*) from public.live_entities e where e.plan_id = p.id),
    counts = coalesce((select jsonb_object_agg(x.collection, x.n) from (select e.collection, count(*) as n from public.live_entities e
        where e.plan_id = p.id and e.data is not null and e.collection not in ('meta', 'order') group by 1) as x), '{}');

-- Deleting an old account must not take a plan with it (see live_owner_gone below).
alter table public.live_plans alter column owner_id drop not null;
alter table public.live_plans drop constraint live_plans_owner_id_fkey;
alter table public.live_plans add constraint live_plans_owner_id_fkey foreign key (owner_id) references auth.users(id) on delete set null;

alter table public.live_bans add column display_name text not null default '';

-- What an account wrote and announced in the current hour (dead rows and messages cost space too).
create table public.live_rate (
    user_id uuid primary key references auth.users(id) on delete cascade,
    hour timestamptz not null,
    bytes bigint not null default 0,
    hints int not null default 0,
    last_hint timestamptz not null default '-infinity'
);

-- Replaced versions of plan objects; readable by the plan's owner and admins.
create table public.live_history (
    id bigint generated always as identity primary key,
    plan_id uuid not null references public.live_plans(id) on delete cascade,
    collection text not null,
    entity_id text not null,
    version bigint not null,
    label text not null default '',
    data jsonb not null,
    bytes int not null,
    written_by uuid,
    writer_name text not null default '',
    written_at timestamptz not null,
    replaced_by uuid,
    replacer_name text not null default '',
    replaced_at timestamptz not null default now(),
    -- The replacing change was a deletion.
    removed boolean not null default false
);
create index live_history_plan on public.live_history(plan_id, id desc);
create index live_history_entity on public.live_history(plan_id, collection, entity_id, id desc);

-- The public view-only link: only the token's SHA-256 is stored.
create table public.live_view_links (
    plan_id uuid primary key references public.live_plans(id) on delete cascade,
    token_hash text not null unique,
    created_at timestamptz not null default now()
);

-- Picture slots of a plan: an upload is only accepted for a hash listed here.
create table public.live_pictures (
    plan_id uuid not null references public.live_plans(id) on delete cascade,
    hash text not null check (hash ~ '^[0-9a-f]{64}$'),
    bytes bigint not null default 0,
    reserved_at timestamptz not null default now(),
    -- The file was seen in the bucket: when it is gone later, it was deleted and is not still on its way.
    stored boolean not null default false,
    -- Signed address for viewers with the public link, renewed by the owner's or an admin's app.
    view_url text,
    view_until timestamptz,
    primary key (plan_id, hash)
);

alter table public.live_settings enable row level security;
alter table public.live_rate enable row level security;
alter table public.live_history enable row level security;
alter table public.live_view_links enable row level security;
alter table public.live_pictures enable row level security;
revoke all on public.live_settings, public.live_rate, public.live_history, public.live_view_links, public.live_pictures from public, anon, authenticated;
grant select on public.live_history to authenticated;
create policy live_history_read on public.live_history for select to authenticated using (public.live_role(plan_id) in ('owner', 'admin'));

-- ───────────────────────────── Helpers ─────────────────────────────

-- A small private message on the plan's channel ("something changed"); peers then pull. Never fails a write.
create function public.live_hint(p_plan uuid, p_payload jsonb) returns void
language plpgsql security definer set search_path = '' as $$
begin
    if to_regprocedure('realtime.send(jsonb,text,text,boolean)') is not null then
        execute 'select realtime.send($1, $2, $3, true)' using p_payload, 'changed', 'plan:' || p_plan::text;
    end if;
exception when others then
    raise warning 'live_hint: %', sqlerrm;
end;
$$;

create function public.live_is_anonymous() returns boolean
language plpgsql stable set search_path = '' as $$
begin
    return coalesce((nullif(current_setting('request.jwt.claims', true), '')::jsonb->>'is_anonymous')::boolean, true);
exception when others then
    return true;
end;
$$;

create function public.live_plan_limit() returns int
language sql stable security definer set search_path = '' as $$
    select case when public.live_is_anonymous() then plans_anonymous else plans_account end from public.live_settings;
$$;

-- Bytes of a stored picture, null when the object doesn't exist.
create function public.live_object_bytes(p_plan uuid, p_hash text) returns bigint
language plpgsql stable security definer set search_path = '' as $$
declare v_size bigint;
begin
    if to_regclass('storage.objects') is null then
        return null;
    end if;
    execute $q$select coalesce((metadata->>'size')::bigint, 0) from storage.objects where bucket_id = 'live-assets' and name = $1$q$
        into v_size using p_plan::text || '/' || p_hash;
    return v_size;
end;
$$;

create function public.live_storage_bytes() returns bigint
language plpgsql stable security definer set search_path = '' as $$
declare v_size bigint := 0;
begin
    if to_regclass('storage.objects') is not null then
        execute $q$select coalesce(sum((metadata->>'size')::bigint), 0) from storage.objects$q$ into v_size;
    end if;
    return v_size;
end;
$$;

create function public.live_picture_used(p_plan uuid, p_hash text) returns boolean
language sql stable security definer set search_path = '' as $$
    select exists (select 1 from public.live_entities where plan_id = p_plan
        and ((collection = 'images' and data->>'asset' = p_hash) or (collection = 'teams' and data->>'logoAsset' = p_hash)));
$$;

-- ───────────────────────────── History ─────────────────────────────

create function public.live_keep_history() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_recent timestamptz;
begin
    -- Order lists are noise; a tombstone holds nothing to restore.
    if old.collection = 'order' or old.data is null or old.data is not distinct from new.data then
        return null;
    end if;
    -- Rapid saves from one device fold into one step: the state before the burst is already kept.
    -- A deletion is always kept, and a long burst leaves a step every ten minutes.
    if new.data is not null and old.updated_by is not distinct from new.updated_by and old.client_id is not distinct from new.client_id
        and old.updated_at > now() - interval '2 minutes' then
        select max(replaced_at) into v_recent from public.live_history
            where plan_id = old.plan_id and collection = old.collection and entity_id = old.entity_id;
        if v_recent > now() - interval '10 minutes' then
            return null;
        end if;
    end if;
    insert into public.live_history (plan_id, collection, entity_id, version, label, data, bytes, written_by, writer_name, written_at, replaced_by, replacer_name, removed)
        values (old.plan_id, old.collection, old.entity_id, old.version,
            left(coalesce(nullif(old.data->>'label', ''), nullif(old.data->>'name', ''), nullif(old.data->>'text', ''), ''), 60),
            old.data, octet_length(old.data::text),
            old.updated_by, coalesce((select display_name from public.live_members where plan_id = old.plan_id and user_id = old.updated_by), ''), old.updated_at,
            new.updated_by, coalesce((select display_name from public.live_members where plan_id = old.plan_id and user_id = new.updated_by), ''),
            new.data is null);
    -- At most 20 steps per object, so one busy object can't push out the others.
    delete from public.live_history where id in (
        select id from public.live_history where plan_id = old.plan_id and collection = old.collection and entity_id = old.entity_id
        order by id desc offset 20);
    return null;
end;
$$;
create trigger live_entities_history after update on public.live_entities for each row execute function public.live_keep_history();

-- ───────────────────────────── Writing ─────────────────────────────

create or replace function public.live_push(p_plan uuid, p_ops jsonb, p_client text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
    op jsonb;
    v_cfg public.live_settings;
    v_seq bigint;
    v_bytes bigint;
    v_objects int;
    v_new int := 0;
    v_counts jsonb;
    v_grown text[] := '{}';
    v_step int;
    v_replied bigint := 0;
    v_told text[] := '{}';
    v_key text;
    v_cur public.live_entities;
    v_data jsonb;
    v_base bigint;
    v_version bigint;
    v_size bigint;
    v_delta bigint := 0;
    v_written bigint := 0;
    v_replaced boolean := false;
    v_hash text;
    v_db bigint;
    v_rate public.live_rate;
    v_announce boolean;
    v_applied jsonb := '[]'::jsonb;
    v_conflicts jsonb := '[]'::jsonb;
begin
    perform public.live_require(p_plan, array['owner', 'admin']);
    if jsonb_typeof(p_ops) <> 'array' or jsonb_array_length(p_ops) > 500 then
        raise exception 'batch';
    end if;
    select * into v_cfg from public.live_settings;
    -- Serialise pushes per plan: one monotonic sequence, no lost updates.
    select seq, bytes, objects, counts into v_seq, v_bytes, v_objects, v_counts from public.live_plans where id = p_plan for update;
    -- Again: the role may have been taken away while this call waited for the lock.
    perform public.live_require(p_plan, array['owner', 'admin']);
    for op in select value from jsonb_array_elements(p_ops) loop
        v_base := coalesce((op->>'base')::bigint, 0);
        v_data := case when jsonb_typeof(op->'data') = 'null' then null else op->'data' end;
        -- An entity travels under its own id (meta/order are keyed by name).
        if op->>'collection' not in ('meta', 'order') and jsonb_typeof(v_data) = 'object' and (v_data->>'id') is distinct from (op->>'entityId') then
            raise exception 'entity id mismatch' using errcode = '22023';
        end if;
        select * into v_cur from public.live_entities
            where plan_id = p_plan and collection = op->>'collection' and entity_id = op->>'entityId';
        if coalesce(v_cur.version, 0) <> v_base then
            -- Once per object: a small request must not fetch the same large object many times.
            v_key := concat(op->>'collection', ':', op->>'entityId');
            if v_key = any(v_told) then
                continue;
            end if;
            v_told := v_told || v_key;
            v_replied := v_replied + public.live_row_bytes(v_cur.data);
            v_conflicts := v_conflicts || jsonb_build_object('collection', op->>'collection', 'entityId', op->>'entityId',
                'version', coalesce(v_cur.version, 0), 'data', v_cur.data,
                'by', (select display_name from public.live_members where plan_id = p_plan and user_id = v_cur.updated_by));
            continue;
        end if;
        v_size := public.live_row_bytes(v_data);
        -- An object that was larger before these limits existed may stay as large as it is.
        if v_size - 160 > (case when op->>'collection' = 'order' then v_cfg.order_bytes else v_cfg.object_bytes end)
            and v_size > public.live_row_bytes(v_cur.data) then
            raise exception 'limit: object too large' using errcode = 'AT001';
        end if;
        v_delta := v_delta + v_size - (case when v_cur.version is null then 0 else public.live_row_bytes(v_cur.data) end);
        v_written := v_written + v_size;
        v_replaced := v_replaced or v_cur.version is not null;
        v_new := v_new + (v_cur.version is null)::int;
        v_step := (v_data is not null)::int - (v_cur.data is not null)::int;
        if v_step <> 0 and op->>'collection' not in ('meta', 'order') then
            v_counts := jsonb_set(v_counts, array[op->>'collection'], to_jsonb(coalesce((v_counts->>(op->>'collection'))::int, 0) + v_step));
            if v_step > 0 and not op->>'collection' = any(v_grown) then
                v_grown := v_grown || (op->>'collection');
            end if;
        end if;
        v_seq := v_seq + 1;
        v_version := coalesce(v_cur.version, 0) + 1;
        insert into public.live_entities (plan_id, collection, entity_id, data, version, seq, updated_by, client_id, updated_at)
            values (p_plan, op->>'collection', op->>'entityId', v_data, v_version, v_seq, auth.uid(), left(p_client, 64), now())
            on conflict (plan_id, collection, entity_id) do update
            set data = excluded.data, version = excluded.version, seq = excluded.seq, updated_by = excluded.updated_by,
                client_id = excluded.client_id, updated_at = excluded.updated_at;
        if op->>'collection' = 'meta' and jsonb_typeof(v_data) = 'object' then
            update public.live_plans set name = coalesce(nullif(left(btrim(v_data->>'name'), 120), ''), name), area_id = left(v_data->>'areaId', 120)
                where id = p_plan;
        end if;
        -- Released apps upload without asking for a slot: give the picture of this object one while there is room.
        v_hash := case op->>'collection' when 'images' then v_data->>'asset' when 'teams' then v_data->>'logoAsset' end;
        if v_hash ~ '^[0-9a-f]{64}$' and (select count(*) from public.live_pictures where plan_id = p_plan) < v_cfg.pictures_per_plan then
            insert into public.live_pictures (plan_id, hash) values (p_plan, v_hash) on conflict do nothing;
        end if;
        v_applied := v_applied || jsonb_build_object('collection', op->>'collection', 'entityId', op->>'entityId', 'version', v_version, 'seq', v_seq);
    end loop;
    -- What goes back in conflicts counts like what comes in.
    insert into public.live_rate as r (user_id, hour, bytes) values (auth.uid(), date_trunc('hour', now()), v_written + v_replied)
        on conflict (user_id) do update set
            bytes = case when r.hour = excluded.hour then r.bytes else 0 end + excluded.bytes,
            hints = case when r.hour = excluded.hour then r.hints else 0 end,
            hour = excluded.hour
        returning * into v_rate;
    if v_rate.bytes > v_cfg.write_bytes_hour then
        raise exception 'busy: slow down' using errcode = 'AT004';
    end if;
    if jsonb_array_length(v_applied) = 0 then
        return jsonb_build_object('applied', v_applied, 'conflicts', v_conflicts);
    end if;
    -- The call as a whole decides: deleting one and adding one works in a full collection.
    if exists (select 1 from unnest(v_grown) as g(kind) join public.live_plans p on p.id = p_plan
        where (v_counts->>g.kind)::int > (v_cfg.collection_objects->>g.kind)::int and (v_counts->>g.kind)::int > coalesce((p.counts->>g.kind)::int, 0)) then
        raise exception 'limit: too many' using errcode = 'AT006';
    end if;
    -- Only growth is refused: deleting and shrinking always work.
    if v_new > 0 and v_objects + v_new > v_cfg.objects_per_plan then
        raise exception 'plan full' using errcode = 'AT002';
    end if;
    if v_delta > 0 then
        if v_bytes + v_delta > v_cfg.plan_bytes then
            raise exception 'plan full' using errcode = 'AT002';
        end if;
        v_db := pg_database_size(current_database());
        if v_db > v_cfg.db_hard_stop or (v_db > v_cfg.db_growth_stop and v_delta > 2048) then
            raise exception 'server full' using errcode = 'AT003';
        end if;
    end if;
    if v_replaced then
        delete from public.live_history h using (
            select id, row_number() over newest as n, sum(bytes + 200) over newest as total
            from public.live_history where plan_id = p_plan window newest as (order by id desc)) as x
        where h.id = x.id and (x.n > v_cfg.history_rows or x.total > v_cfg.history_bytes);
    end if;
    update public.live_plans set seq = v_seq, bytes = greatest(0, bytes + v_delta), objects = objects + v_new, counts = v_counts, last_activity = now() where id = p_plan;
    -- Every hint is stored by Realtime for three days: past the hourly number, at most one in five seconds.
    v_announce := v_rate.hints < v_cfg.hints_hour or v_rate.last_hint < now() - interval '5 seconds';
    if v_announce then
        update public.live_rate set hints = hints + 1, last_hint = now() where user_id = auth.uid();
        perform public.live_hint(p_plan, jsonb_build_object('seq', v_seq, 'client', left(p_client, 64)));
    end if;
    return jsonb_build_object('applied', v_applied, 'conflicts', v_conflicts);
end;
$$;

create or replace function public.live_create_plan(p_name text, p_area text, p_display text) returns uuid
language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
    if auth.uid() is null then
        raise exception 'unauthenticated' using errcode = '42501';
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

create or replace function public.live_chat_send(p_plan uuid, p_body text) returns bigint
language plpgsql security definer set search_path = '' as $$
declare v_id bigint; v_name text;
begin
    perform public.live_require(p_plan, array['owner', 'admin']);
    if (select count(*) from public.live_chat where plan_id = p_plan and user_id = auth.uid() and created_at > now() - interval '1 minute') >= 30 then
        raise exception 'limit';
    end if;
    select display_name into v_name from public.live_members where plan_id = p_plan and user_id = auth.uid();
    insert into public.live_chat (plan_id, user_id, display_name, body) values (p_plan, auth.uid(), coalesce(v_name, ''), left(btrim(p_body), 1000)) returning id into v_id;
    -- Keep the last 1000 messages of this plan, within its share of the database.
    delete from public.live_chat c using (
        select id, row_number() over newest as n, sum(octet_length(body) + 150) over newest as total
        from public.live_chat where plan_id = p_plan window newest as (order by id desc)) as x
    where c.id = x.id and (x.n > 1000 or x.total > (select chat_bytes from public.live_settings));
    return v_id;
end;
$$;

-- ───────────────────────────── Members ─────────────────────────────

create or replace function public.live_redeem_invite(p_code text, p_display text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_inv public.live_invites; v_role text; v_creator text; v_plan public.live_plans;
begin
    if auth.uid() is null then
        raise exception 'unauthenticated' using errcode = '42501';
    end if;
    select * into v_inv from public.live_invites where code = upper(btrim(p_code)) and expires_at > now();
    if v_inv.code is null then
        raise exception 'invite';
    end if;
    -- Serialised with removals: a code closed by a removal can't be redeemed at the same moment.
    select * into v_plan from public.live_plans where id = v_inv.plan_id for update;
    if v_plan.id is null or not exists (select 1 from public.live_invites where code = v_inv.code) then
        raise exception 'invite';
    end if;
    -- An invite is only as good as its creator's current role (owner for admin invites).
    v_creator := (select role from public.live_members where plan_id = v_inv.plan_id and user_id = v_inv.created_by);
    if v_creator is null or not (v_creator = 'owner' or (v_inv.role = 'viewer' and v_creator = 'admin')) then
        raise exception 'invite';
    end if;
    if exists (select 1 from public.live_bans where plan_id = v_inv.plan_id and user_id = auth.uid()) then
        raise exception 'invite';
    end if;
    v_role := public.live_role(v_inv.plan_id);
    if v_role is null then
        if (select count(*) from public.live_members where plan_id = v_inv.plan_id) >= (select members_per_plan from public.live_settings) then
            raise exception 'limit: members';
        end if;
        insert into public.live_members (plan_id, user_id, role, display_name) values (v_inv.plan_id, auth.uid(), v_inv.role, left(coalesce(p_display, ''), 40));
        v_role := v_inv.role;
        perform public.live_hint(v_inv.plan_id, '{"members": true}'::jsonb);
    end if;
    update public.live_plans set last_activity = now() where id = v_inv.plan_id;
    return jsonb_build_object('planId', v_plan.id, 'name', v_plan.name, 'areaId', v_plan.area_id, 'role', v_role);
end;
$$;

create or replace function public.live_set_role(p_plan uuid, p_user uuid, p_role text) returns void
language plpgsql security definer set search_path = '' as $$
begin
    perform public.live_require(p_plan, array['owner']);
    if p_role not in ('admin', 'viewer') or p_user = auth.uid() then
        raise exception 'role';
    end if;
    update public.live_members set role = p_role where plan_id = p_plan and user_id = p_user and role <> 'owner';
    if p_role = 'viewer' then
        delete from public.live_invites where plan_id = p_plan and created_by = p_user;
    end if;
    perform public.live_hint(p_plan, '{"members": true}'::jsonb);
end;
$$;

-- Removing someone closes every open code of the plan: they know one, and a new anonymous account
-- would pass the ban. Leaving on one's own only withdraws one's own codes.
create or replace function public.live_remove_member(p_plan uuid, p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_role text; v_name text;
begin
    v_role := public.live_require(p_plan, array['owner', 'admin', 'viewer']);
    if p_user = auth.uid() then
        if v_role = 'owner' then
            raise exception 'owner';
        end if;
    elsif v_role <> 'owner' then
        raise exception 'forbidden' using errcode = '42501';
    end if;
    perform 1 from public.live_plans where id = p_plan for update;
    delete from public.live_members where plan_id = p_plan and user_id = p_user and role <> 'owner' returning display_name into v_name;
    delete from public.live_invites where plan_id = p_plan and (created_by = p_user or p_user <> auth.uid());
    if p_user <> auth.uid() and v_name is not null then
        insert into public.live_bans (plan_id, user_id, display_name) values (p_plan, p_user, v_name) on conflict do nothing;
    end if;
    perform public.live_hint(p_plan, '{"members": true}'::jsonb);
end;
$$;

create or replace function public.live_delete_plan(p_plan uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
    perform public.live_require(p_plan, array['owner']);
    perform public.live_hint(p_plan, '{"members": true}'::jsonb);
    delete from public.live_plans where id = p_plan;
end;
$$;

-- Hand the plan over to one of its admins; the previous owner stays as an admin.
create function public.live_transfer_owner(p_plan uuid, p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
    perform public.live_require(p_plan, array['owner']);
    perform 1 from public.live_plans where id = p_plan for update;
    perform public.live_require(p_plan, array['owner']);
    if p_user = auth.uid() or not exists (select 1 from public.live_members where plan_id = p_plan and user_id = p_user and role = 'admin') then
        raise exception 'role';
    end if;
    -- The new owner's own limit isn't known here (their sign-in type isn't): the higher one applies.
    if (select count(*) from public.live_plans where owner_id = p_user) >= (select greatest(plans_anonymous, plans_account) from public.live_settings) then
        raise exception 'limit';
    end if;
    update public.live_members set role = 'admin' where plan_id = p_plan and user_id = auth.uid();
    update public.live_members set role = 'owner' where plan_id = p_plan and user_id = p_user;
    update public.live_plans set owner_id = p_user where id = p_plan;
    -- Admin codes are only valid from an owner; open ones of the previous owner end here.
    delete from public.live_invites where plan_id = p_plan and role = 'admin';
    perform public.live_hint(p_plan, '{"members": true}'::jsonb);
end;
$$;

-- The owner's account was deleted: the longest-standing admin takes over. Without one the plan
-- stays readable for its members until it expires for inactivity.
create function public.live_owner_gone() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_heir uuid;
begin
    select m.user_id into v_heir from public.live_members m join auth.users u on u.id = m.user_id
        where m.plan_id = new.id and m.role = 'admin' and m.user_id <> old.owner_id order by m.joined_at, m.user_id limit 1;
    if v_heir is not null then
        delete from public.live_members where plan_id = new.id and user_id = old.owner_id;
        update public.live_members set role = 'owner' where plan_id = new.id and user_id = v_heir;
        update public.live_plans set owner_id = v_heir where id = new.id;
    end if;
    return null;
end;
$$;
create trigger live_plans_owner_gone after update of owner_id on public.live_plans for each row
    when (old.owner_id is not null and new.owner_id is null) execute function public.live_owner_gone();

create function public.live_open_invites(p_plan uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_role text;
begin
    v_role := public.live_require(p_plan, array['owner', 'admin']);
    return coalesce((select jsonb_agg(jsonb_build_object('code', code, 'role', role, 'expiresAt', expires_at) order by expires_at)
        from public.live_invites where plan_id = p_plan and expires_at > now() and (v_role = 'owner' or created_by = auth.uid())), '[]'::jsonb);
end;
$$;

create function public.live_banned(p_plan uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
    perform public.live_require(p_plan, array['owner']);
    return coalesce((select jsonb_agg(jsonb_build_object('userId', user_id, 'name', display_name)) from public.live_bans where plan_id = p_plan), '[]'::jsonb);
end;
$$;

-- What the app shows about a plan, and how it learns what this server can do. Never an error for
-- someone who isn't a member (any more): `role` is null then.
create function public.live_info(p_plan uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_role text; v_plan public.live_plans; v_cfg public.live_settings; v_link timestamptz; v_admin boolean;
begin
    if auth.uid() is null then
        raise exception 'unauthenticated' using errcode = '42501';
    end if;
    v_role := public.live_role(p_plan);
    select * into v_plan from public.live_plans where id = p_plan;
    if v_role is null then
        return jsonb_build_object('role', null, 'ended', v_plan.id is null);
    end if;
    -- Opening a plan counts as activity (written at most once a day).
    if v_plan.last_activity < now() - interval '1 day' then
        update public.live_plans set last_activity = now() where id = p_plan;
    end if;
    select * into v_cfg from public.live_settings;
    select created_at into v_link from public.live_view_links where plan_id = p_plan;
    v_admin := v_role in ('owner', 'admin');
    return jsonb_build_object('role', v_role, 'ended', false,
        'hints', to_regprocedure('realtime.send(jsonb,text,text,boolean)') is not null,
        'seq', v_plan.seq, 'bytes', v_plan.bytes, 'maxBytes', v_cfg.plan_bytes,
        'pictures', (select count(*) from public.live_pictures where plan_id = p_plan and public.live_object_bytes(plan_id, hash) is not null),
        'maxPictures', v_cfg.pictures_per_plan,
        'pictureBytes', (select coalesce(sum(public.live_object_bytes(plan_id, hash)), 0) from public.live_pictures where plan_id = p_plan),
        'maxPictureBytes', v_cfg.picture_bytes,
        'expireDays', v_cfg.expire_days,
        'viewSince', v_link,
        -- Pictures whose address for the public link is missing or ends within ten days.
        'sign', case when v_admin and v_link is not null then coalesce((select jsonb_agg(hash) from public.live_pictures
            where plan_id = p_plan and coalesce(view_until, '-infinity') < now() + interval '10 days'
                and public.live_object_bytes(plan_id, hash) is not null and public.live_picture_used(plan_id, hash)), '[]'::jsonb) else '[]'::jsonb end);
end;
$$;

-- ───────────────────────────── Public view link ─────────────────────────────

create function public.live_token_hash(p_token text) returns text
language sql immutable set search_path = '' as $$
    select encode(sha256(convert_to(p_token, 'UTF8')), 'hex');
$$;

-- New token for the plan's one public link; the previous one stops working. Returned once, never stored.
create function public.live_view_set(p_plan uuid) returns text
language plpgsql security definer set search_path = '' as $$
declare v_token text;
begin
    perform public.live_require(p_plan, array['owner']);
    -- 32 characters from 192 bits of a hash over two random UUIDs (244 random bits).
    v_token := translate(encode(substr(sha256(convert_to(gen_random_uuid()::text || gen_random_uuid()::text, 'UTF8')), 1, 24), 'base64'), '+/', '-_');
    insert into public.live_view_links (plan_id, token_hash) values (p_plan, public.live_token_hash(v_token))
        on conflict (plan_id) do update set token_hash = excluded.token_hash, created_at = now();
    update public.live_pictures set view_url = null, view_until = null where plan_id = p_plan;
    return v_token;
end;
$$;

create function public.live_view_off(p_plan uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
    perform public.live_require(p_plan, array['owner']);
    delete from public.live_view_links where plan_id = p_plan;
    update public.live_pictures set view_url = null, view_until = null where plan_id = p_plan;
end;
$$;

create function public.live_view_plan(p_token text) returns uuid
language plpgsql stable security definer set search_path = '' as $$
declare v_plan uuid;
begin
    if p_token ~ '^[A-Za-z0-9_-]{32}$' then
        select plan_id into v_plan from public.live_view_links where token_hash = public.live_token_hash(p_token);
    end if;
    if v_plan is null then
        raise exception 'view-link' using errcode = 'AT005';
    end if;
    return v_plan;
end;
$$;

-- Everything changed after `p_since`, for anyone holding the link: no account, no chat, no people,
-- no write of plan data. Plan state and rows come from one statement, so `seq` always fits the rows.
create function public.live_view_pull(p_token text, p_since bigint default 0, p_limit int default 200) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_plan uuid; v_result jsonb;
begin
    v_plan := public.live_view_plan(p_token);
    select jsonb_build_object('planId', p.id, 'name', p.name, 'areaId', p.area_id, 'seq', p.seq, 'rows', coalesce((
        select jsonb_agg(jsonb_build_object('collection', e.collection, 'entity_id', e.entity_id, 'data', e.data, 'version', e.version, 'seq', e.seq) order by e.seq)
        from (select * from public.live_entities where plan_id = p.id and seq > greatest(p_since, 0) order by seq limit least(greatest(p_limit, 1), 1000)) as e
    ), '[]'::jsonb)) into v_result from public.live_plans p where p.id = v_plan;
    update public.live_plans set last_activity = now() where id = v_plan and last_activity < now() - interval '1 day';
    return v_result;
end;
$$;

create function public.live_view_pictures(p_token text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_plan uuid;
begin
    v_plan := public.live_view_plan(p_token);
    return coalesce((select jsonb_object_agg(hash, view_url) from public.live_pictures
        where plan_id = v_plan and view_url is not null and view_until > now() and public.live_picture_used(plan_id, hash)), '{}'::jsonb);
end;
$$;

-- Signed storage addresses for the link's viewers, made by the owner's or an admin's app.
create function public.live_view_sign(p_plan uuid, p_hash text, p_url text, p_until timestamptz) returns void
language plpgsql security definer set search_path = '' as $$
begin
    perform public.live_require(p_plan, array['owner', 'admin']);
    -- Only a path into this plan's own folder: the viewer's app puts the server address in front.
    if p_url !~ ('^/object/sign/live-assets/' || p_plan::text || '/' || coalesce(p_hash, '') || '\?token=[A-Za-z0-9._-]{20,}$') or length(p_url) > 1500 or p_hash !~ '^[0-9a-f]{64}$' then
        raise exception 'url' using errcode = '22023';
    end if;
    if exists (select 1 from public.live_view_links where plan_id = p_plan) then
        update public.live_pictures set view_url = p_url, view_until = least(p_until, now() + interval '31 days') where plan_id = p_plan and hash = p_hash;
    end if;
end;
$$;

-- ───────────────────────────── Pictures ─────────────────────────────

-- Free the slots of deleted files. The bucket decides, not the caller: a slot goes when its file was
-- there and is gone, or when nothing arrived for ten minutes (until then it may still be uploading).
create function public.live_picture_sweep(p_plan uuid, p_keep text default null) returns void
language plpgsql security definer set search_path = '' as $$
begin
    update public.live_pictures set stored = true where plan_id = p_plan and not stored and public.live_object_bytes(plan_id, hash) is not null;
    delete from public.live_pictures where plan_id = p_plan and hash is distinct from p_keep and (stored or reserved_at < now() - interval '10 minutes')
        and public.live_object_bytes(plan_id, hash) is null and not public.live_picture_used(plan_id, hash);
end;
$$;

-- Ask for a slot before uploading. Answers 'ok', 'count', 'bytes' (this plan) or 'full' (the server).
create function public.live_picture_reserve(p_plan uuid, p_hash text, p_bytes bigint) returns text
language plpgsql security definer set search_path = '' as $$
declare v_cfg public.live_settings; v_count bigint; v_sum bigint;
begin
    perform public.live_require(p_plan, array['owner', 'admin']);
    if p_hash !~ '^[0-9a-f]{64}$' or p_bytes is null or p_bytes < 1 then
        raise exception 'picture' using errcode = '22023';
    end if;
    select * into v_cfg from public.live_settings;
    perform 1 from public.live_plans where id = p_plan for update;
    perform public.live_picture_sweep(p_plan, p_hash);
    select count(*), coalesce(sum(coalesce(public.live_object_bytes(plan_id, hash), bytes)), 0) into v_count, v_sum
        from public.live_pictures where plan_id = p_plan and hash <> p_hash;
    if v_count >= v_cfg.pictures_per_plan then
        return 'count';
    end if;
    if v_sum + p_bytes > v_cfg.picture_bytes then
        return 'bytes';
    end if;
    if public.live_storage_bytes() + p_bytes > v_cfg.storage_stop then
        return 'full';
    end if;
    insert into public.live_pictures (plan_id, hash, bytes) values (p_plan, p_hash, p_bytes)
        on conflict (plan_id, hash) do update set bytes = excluded.bytes, reserved_at = now(), stored = public.live_object_bytes(p_plan, p_hash) is not null;
    return 'ok';
end;
$$;

-- Pictures no object of the plan shows any more (their files can be deleted through the Storage API).
create function public.live_picture_unused(p_plan uuid) returns jsonb
language plpgsql security definer set search_path = '' as $$
begin
    perform public.live_require(p_plan, array['owner', 'admin']);
    -- Notes which files are there now, before the app deletes them.
    perform public.live_picture_sweep(p_plan);
    return coalesce((select jsonb_agg(hash) from public.live_pictures where plan_id = p_plan and not public.live_picture_used(plan_id, hash)), '[]'::jsonb);
end;
$$;

create function public.live_picture_release(p_plan uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
    perform public.live_require(p_plan, array['owner', 'admin']);
    perform public.live_picture_sweep(p_plan);
end;
$$;

-- Storage policies: may this path be uploaded / deleted by the caller? Supabase's storage server
-- checks the policy before it takes the file, with the declared length in the row's metadata. The
-- length of a form upload includes its framing, hence the 4 KB of tolerance.
create function public.live_picture_may_upload(p_path text, p_metadata jsonb default null) returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare v_plan uuid; v_cfg public.live_settings; v_reserved bigint; v_size bigint; v_others bigint;
begin
    if coalesce(public.live_path_role(p_path), '') not in ('owner', 'admin') then
        return false;
    end if;
    v_plan := substr(p_path, 1, 36)::uuid;
    select * into v_cfg from public.live_settings;
    select bytes into v_reserved from public.live_pictures where plan_id = v_plan and hash = substr(p_path, 38);
    if v_reserved is null then
        return false;
    end if;
    -- The larger one counts. Neither: allowed within the plan's share, as not every storage version or
    -- upload states a length (see README).
    v_size := greatest(greatest((p_metadata->>'contentLength')::bigint, (p_metadata->>'size')::bigint, 0) - 4096, 0);
    -- Slots of released apps come with the object and have no reserved size.
    if v_reserved > 0 and v_size > v_reserved then
        return false;
    end if;
    select coalesce(sum(coalesce(public.live_object_bytes(plan_id, hash), bytes)), 0) into v_others
        from public.live_pictures where plan_id = v_plan and hash <> substr(p_path, 38);
    return v_others < v_cfg.picture_bytes and v_others + greatest(v_reserved, v_size) <= v_cfg.picture_bytes
        and public.live_storage_bytes() < v_cfg.storage_stop;
end;
$$;

create function public.live_picture_may_delete(p_path text) returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare v_role text := public.live_path_role(p_path);
begin
    return coalesce(v_role = 'owner' or (v_role = 'admin' and not public.live_picture_used(substr(p_path, 1, 36)::uuid, substr(p_path, 38))), false);
end;
$$;

-- ───────────────────────────── Upkeep (run by hand in the SQL editor) ─────────────────────────────

-- Plans nobody opened, changed or viewed for `p_days` (default from live_settings). Lists them;
-- deletes them only with p_apply => true. It looks at the plan's activity, never at account age.
create function public.live_expire_plans(p_days int default null, p_apply boolean default false) returns table (plan_id uuid, plan_name text, last_used timestamptz, picture_files bigint)
language plpgsql security definer set search_path = '' as $$
declare v_days int := coalesce(p_days, (select expire_days from public.live_settings));
begin
    if v_days < 90 then
        raise exception 'at least 90 days';
    end if;
    return query select p.id, p.name, p.last_activity, (select count(*) from public.live_pictures x where x.plan_id = p.id and public.live_object_bytes(x.plan_id, x.hash) is not null)
        from public.live_plans p where p.last_activity < now() - make_interval(days => v_days) order by p.last_activity;
    if p_apply then
        delete from public.live_plans p where p.last_activity < now() - make_interval(days => v_days);
    end if;
end;
$$;

-- Folders in the bucket whose plan is gone; delete them in the dashboard (Storage), never with SQL.
create function public.live_orphan_pictures() returns table (folder text, files bigint, bytes bigint)
language plpgsql stable security definer set search_path = '' as $$
begin
    if to_regclass('storage.objects') is not null then
        return query execute $q$select split_part(o.name, '/', 1), count(*), coalesce(sum((o.metadata->>'size')::bigint), 0)::bigint from storage.objects o
            where o.bucket_id = 'live-assets' and not exists (select 1 from public.live_plans p where p.id::text = split_part(o.name, '/', 1)) group by 1$q$;
    end if;
end;
$$;

-- "Kim is editing" goes over its own channel, `plan:<id>:edit`: viewers can't join it.
create function public.live_edit_topic(p_topic text) returns boolean
language plpgsql stable security definer set search_path = '' as $$
begin
    return coalesce(right(p_topic, 5) = ':edit' and public.live_topic_role(left(p_topic, -5)) in ('owner', 'admin'), false);
end;
$$;

-- ───────────────────────────── Rights ─────────────────────────────
-- Supabase grants new functions to anon and authenticated by default: take that back for all, then grant one by one.
revoke all on function public.live_row_bytes(jsonb), public.live_hint(uuid, jsonb), public.live_is_anonymous(), public.live_plan_limit(),
    public.live_object_bytes(uuid, text), public.live_storage_bytes(), public.live_picture_used(uuid, text), public.live_keep_history(),
    public.live_transfer_owner(uuid, uuid), public.live_owner_gone(), public.live_open_invites(uuid), public.live_banned(uuid), public.live_info(uuid),
    public.live_token_hash(text), public.live_view_set(uuid), public.live_view_off(uuid), public.live_view_plan(text),
    public.live_view_pull(text, bigint, int), public.live_view_pictures(text), public.live_view_sign(uuid, text, text, timestamptz),
    public.live_edit_topic(text), public.live_picture_sweep(uuid, text),
    public.live_picture_reserve(uuid, text, bigint), public.live_picture_unused(uuid), public.live_picture_release(uuid),
    public.live_picture_may_upload(text, jsonb), public.live_picture_may_delete(text), public.live_expire_plans(int, boolean), public.live_orphan_pictures()
    from public, anon, authenticated;
grant execute on function public.live_transfer_owner(uuid, uuid), public.live_open_invites(uuid), public.live_banned(uuid), public.live_info(uuid),
    public.live_view_set(uuid), public.live_view_off(uuid), public.live_view_sign(uuid, text, text, timestamptz),
    public.live_picture_reserve(uuid, text, bigint), public.live_picture_unused(uuid), public.live_picture_release(uuid),
    public.live_picture_may_upload(text, jsonb), public.live_picture_may_delete(text), public.live_edit_topic(text) to authenticated;
grant execute on function public.live_view_pull(text, bigint, int), public.live_view_pictures(text) to anon, authenticated;

-- Supabase-only parts (skipped where the schema doesn't exist).
do $$
begin
    if to_regclass('storage.buckets') is not null and to_regclass('storage.objects') is not null then
        update storage.buckets set file_size_limit = (select picture_bytes from public.live_settings) where id = 'live-assets';
        -- Pictures already on the server keep their place, also where a plan has more than the new number.
        insert into public.live_pictures (plan_id, hash, bytes, stored)
            select p.id, split_part(o.name, '/', 2), coalesce((o.metadata->>'size')::bigint, 0), true
            from storage.objects o join public.live_plans p on p.id::text = split_part(o.name, '/', 1)
            where o.bucket_id = 'live-assets' and split_part(o.name, '/', 2) ~ '^[0-9a-f]{64}$' on conflict do nothing;
        execute 'drop policy if exists live_assets_write on storage.objects';
        execute $p$create policy live_assets_write on storage.objects for insert to authenticated
            with check (bucket_id = 'live-assets' and public.live_picture_may_upload(name, metadata))$p$;
        execute $p$create policy live_assets_delete on storage.objects for delete to authenticated
            using (bucket_id = 'live-assets' and public.live_picture_may_delete(name))$p$;
    end if;
    if to_regclass('realtime.messages') is not null then
        execute $p$create policy live_edit_receive on realtime.messages for select to authenticated
            using (public.live_edit_topic(realtime.topic()))$p$;
        execute $p$create policy live_edit_send on realtime.messages for insert to authenticated
            with check (realtime.messages.extension = 'broadcast' and public.live_edit_topic(realtime.topic()))$p$;
    end if;
end;
$$;

commit;
