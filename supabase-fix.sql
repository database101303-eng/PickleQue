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
    'photo',v_photo,'status','waiting','createdAt',clock_timestamp());
  update public.pickleque_state set data=jsonb_set(data,'{players}',v_players||jsonb_build_array(v_new)), updated_at=now() where id=1;
  return jsonb_build_object('ok',true,'player',v_new);
end $$;
update auth.users
set raw_app_meta_data = coalesce(raw_app_meta_data, '{}'::jsonb) || '{"role":"admin"}'::jsonb
where lower(email) = 'pickleque@gmail.com'
returning email, raw_app_meta_data;