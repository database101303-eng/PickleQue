-- PickleQue Supabase integration migration
-- Run in Supabase SQL Editor after configuring supabase-config.js.
-- The uploaded app had no database schema, so this migration adds a single shared
-- state document to preserve the existing app's data shape and queue features.

create extension if not exists pgcrypto;

create table if not exists public.pickleque_state (
  id integer primary key check (id = 1),
  data jsonb not null default '{"players":[],"matches":[],"active":{},"paused":false,"history":[],"stack":{"Novice":[],"Beginner":[]}}'::jsonb,
  updated_at timestamptz not null default now()
);
insert into public.pickleque_state (id) values (1) on conflict (id) do nothing;

alter table public.pickleque_state enable row level security;
drop policy if exists "Public can read live PickleQue state" on public.pickleque_state;
create policy "Public can read live PickleQue state" on public.pickleque_state
  for select to anon, authenticated using (true);

-- Admins can only write through the guarded RPC below.
revoke insert, update, delete on public.pickleque_state from anon, authenticated;
grant select on public.pickleque_state to anon, authenticated;

create or replace function public.pq_register_player(p_player jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_state jsonb;
  v_players jsonb;
  v_name text;
  v_level text;
begin
  v_name := trim(coalesce(p_player->>'name',''));
  v_level := p_player->>'level';
  if v_name = '' or length(v_name) > 60 then raise exception 'Please enter a valid full name.'; end if;
  if v_level not in ('Novice','Beginner') then raise exception 'Invalid player category.'; end if;
  if coalesce(p_player->>'id','') = '' or coalesce(p_player->>'code','') = '' then raise exception 'Invalid registration payload.'; end if;
  select data into v_state from public.pickleque_state where id = 1 for update;
  v_players := coalesce(v_state->'players','[]'::jsonb);
  if exists (
    select 1 from jsonb_array_elements(v_players) x
    where lower(trim(x->>'name')) = lower(v_name)
      and coalesce(x->>'status','') <> 'removed'
  ) then raise exception 'This player is already registered.'; end if;
  v_state := jsonb_set(v_state, '{players}', v_players || jsonb_build_array(
    jsonb_build_object(
      'id', p_player->>'id', 'code', p_player->>'code', 'name', v_name,
      'level', v_level, 'photo', coalesce(p_player->>'photo',''),
      'status', 'waiting', 'gamesPlayed', 0, 'createdAt', clock_timestamp(), 'joinedAt', clock_timestamp()
    )
  ));
  update public.pickleque_state set data = v_state, updated_at = now() where id = 1;
  return jsonb_build_object('ok', true, 'player', p_player);
end;
$$;
revoke all on function public.pq_register_player(jsonb) from public;
grant execute on function public.pq_register_player(jsonb) to anon, authenticated;

create or replace function public.pq_save_state(p_data jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if coalesce(auth.jwt()->'app_metadata'->>'role','') <> 'admin' then
    raise exception 'Admin role required.' using errcode = '42501';
  end if;
  if jsonb_typeof(p_data->'players') <> 'array' or jsonb_typeof(p_data->'active') <> 'object' then
    raise exception 'Invalid PickleQue state.';
  end if;
  update public.pickleque_state set data = p_data, updated_at = now() where id = 1;
  return jsonb_build_object('ok', true);
end;
$$;
revoke all on function public.pq_save_state(jsonb) from public;
grant execute on function public.pq_save_state(jsonb) to authenticated;

-- Server-clock court expiry and FIFO assignment. A row lock prevents two clients
-- from assigning the same player/court concurrently. Courts remain exactly 1–3.
create or replace function public.pq_process_queue()
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_state jsonb;
  v_active jsonb;
  v_players jsonb;
  v_history jsonb;
  v_court text;
  v_match jsonb;
  v_pid text;
  v_now timestamptz := clock_timestamp();
begin
  select data into v_state from public.pickleque_state where id = 1 for update;
  v_active := coalesce(v_state->'active','{}'::jsonb);
  v_players := coalesce(v_state->'players','[]'::jsonb);
  v_history := coalesce(v_state->'history','[]'::jsonb);

  -- Expired matches return every player to the waiting list; no court is auto-filled.
  foreach v_court in array array['Court 1','Court 2','Court 3'] loop
    v_match := v_active->v_court;
    if v_match is not null
      and coalesce((v_match->>'started')::boolean,false)
      and coalesce((v_match->>'endsAt')::timestamptz, (v_match->>'startedAt')::timestamptz + interval '20 minutes') <= v_now then
      for v_pid in select jsonb_array_elements_text(coalesce(v_match->'playerIds','[]'::jsonb)) loop
        select coalesce(jsonb_agg(case when x->>'id'=v_pid then
          (x - 'matchId') || jsonb_build_object(
            'status','waiting',
            'gamesPlayed',coalesce((x->>'gamesPlayed')::integer,0)+1,
            'joinedAt',v_now,
            'createdAt',v_now
          ) else x end order by ord), '[]'::jsonb)
        into v_players from jsonb_array_elements(v_players) with ordinality t(x,ord);
      end loop;
      v_history := jsonb_build_array(v_match || jsonb_build_object('endedAt',v_now,'completionReason','timer')) || v_history;
      v_active := v_active - v_court;
    end if;
  end loop;

  v_state := jsonb_set(v_state,'{players}',v_players);
  v_state := jsonb_set(v_state,'{active}',v_active);
  v_state := jsonb_set(v_state,'{history}',v_history);
  v_state := jsonb_set(v_state,'{serverNow}',to_jsonb(v_now::text),true);
  update public.pickleque_state set data=v_state, updated_at=now() where id=1;
  return v_state;
end;
$$;
revoke all on function public.pq_process_queue() from public;
grant execute on function public.pq_process_queue() to anon, authenticated;

-- Storage: private writes are limited by the bucket's MIME and 5 MB constraints.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('player-photos','player-photos',true,5242880,array['image/jpeg','image/png','image/webp'])
on conflict (id) do update set public=true, file_size_limit=5242880, allowed_mime_types=array['image/jpeg','image/png','image/webp'];

drop policy if exists "Public upload player photos" on storage.objects;
create policy "Public upload player photos" on storage.objects for insert to anon, authenticated
  with check (bucket_id = 'player-photos' and lower(storage.extension(name)) in ('jpg','jpeg','png','webp'));
drop policy if exists "Public read player photos" on storage.objects;
create policy "Public read player photos" on storage.objects for select to anon, authenticated
  using (bucket_id = 'player-photos');
drop policy if exists "Admin delete player photos" on storage.objects;
create policy "Admin delete player photos" on storage.objects for delete to authenticated
  using (bucket_id = 'player-photos' and coalesce(auth.jwt()->'app_metadata'->>'role','') = 'admin');

-- Enable Realtime for the shared state row.
alter publication supabase_realtime add table public.pickleque_state;
