-- Run once in the Supabase SQL Editor, after supabase-schema.sql. Deploy together with the new app.js.
create or replace function public.pq_bump_rev() returns trigger language plpgsql as $$
begin
  -- skip writes that change nothing (stops a Realtime broadcast every 5 seconds)
  if (new.data - 'rev' - 'serverNow') = (old.data - 'rev' - 'serverNow') then return null; end if;
  new.data := jsonb_set(new.data,'{rev}',to_jsonb(coalesce((old.data->>'rev')::bigint,0)+1));
  return new;
end $$;
drop trigger if exists pq_bump_rev on public.pickleque_state;
create trigger pq_bump_rev before update on public.pickleque_state for each row execute function public.pq_bump_rev();

create or replace function public.pq_save_state(p_data jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_rev bigint;
begin
  if coalesce(auth.jwt()->'app_metadata'->>'role','') <> 'admin' then
    raise exception 'Admin role required.' using errcode = '42501';
  end if;
  if jsonb_typeof(p_data->'players') is distinct from 'array' or jsonb_typeof(p_data->'active') is distinct from 'object' then
    raise exception 'Invalid PickleQue state.';
  end if;
  select coalesce((data->>'rev')::bigint,0) into v_rev from public.pickleque_state where id=1 for update;
  if coalesce((p_data->>'rev')::bigint,0) <> v_rev then raise exception 'STALE_STATE'; end if;
  update public.pickleque_state set data=p_data, updated_at=now() where id=1;
  select coalesce((data->>'rev')::bigint,0) into v_rev from public.pickleque_state where id=1;
  return jsonb_build_object('ok',true,'rev',v_rev);
end $$;

create or replace function public.pq_register_player(p_player jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_players jsonb; v_new jsonb;
  v_id text := coalesce(p_player->>'id','');
  v_name text := trim(coalesce(p_player->>'name',''));
  v_level text := coalesce(p_player->>'level','');
  v_photo text := coalesce(p_player->>'photo','');
begin
  if v_name = '' or length(v_name) > 60 then raise exception 'Please enter a valid full name.'; end if;
  if v_level not in ('Novice','Beginner') then raise exception 'Invalid player category.'; end if;
  if v_id !~ '^[A-Z0-9]{8,20}$' then raise exception 'Invalid registration.'; end if;
  if v_photo <> '' and v_photo !~ '^https://[a-z0-9]+\.supabase\.co/storage/v1/object/public/player-photos/[A-Za-z0-9_./-]+$' then
    raise exception 'Invalid photo.'; end if;
  select coalesce(data->'players','[]'::jsonb) into v_players from public.pickleque_state where id=1 for update;
  if exists (select 1 from jsonb_array_elements(v_players) x
    where lower(trim(x->>'name'))=lower(v_name) or x->>'id'=v_id or x->>'code'='PQ-'||left(v_id,6))
  then raise exception 'This player is already registered.'; end if;
  v_new := jsonb_build_object('id',v_id,'code','PQ-'||left(v_id,6),'name',v_name,'level',v_level,
    'photo',v_photo,'status','waiting','gamesPlayed',0,'createdAt',clock_timestamp(),'joinedAt',clock_timestamp());
  update public.pickleque_state set data=jsonb_set(data,'{players}',v_players||jsonb_build_array(v_new)), updated_at=now() where id=1;
  return jsonb_build_object('ok',true,'player',v_new);
end $$;
update auth.users
set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"role":"admin"}'::jsonb
where lower(email) = 'pickleque@gmail.com'
returning email, raw_app_meta_data;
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
