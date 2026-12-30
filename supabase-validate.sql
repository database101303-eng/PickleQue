-- Run after supabase-queue1.sql. Restores input checks on public registration.
begin;
create or replace function public.pq_register_core(p_player jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_state jsonb; v_players jsonb; v_slots jsonb; v_i integer;
  v_name text := trim(coalesce(p_player->>'name',''));
  v_level text := p_player->>'level';
  v_id text := coalesce(p_player->>'id','');
  v_now timestamptz := clock_timestamp();
begin
  if v_name = '' or length(v_name) > 60 then raise exception 'Please enter a valid full name.'; end if;
  if v_level is null or v_level not in ('Novice','Beginner') then raise exception 'Invalid player category.'; end if;
  -- id and photo end up in the page's HTML, so only accept the expected formats
  if v_id !~ '^[A-Z0-9]{8,20}$' or coalesce(p_player->>'code','') <> 'PQ-' || left(v_id,6) then
    raise exception 'Invalid registration payload.';
  end if;
  if coalesce(p_player->>'photo','') <> ''
     and p_player->>'photo' !~ '^https://[a-z0-9]+\.supabase\.co/storage/v1/object/public/player-photos/[A-Za-z0-9_./-]+$' then
    raise exception 'Invalid photo.';
  end if;
  select data into v_state from public.pickleque_state where id = 1 for update;
  if v_state is null then raise exception 'PickleQue state is not initialized.'; end if;
  v_players := coalesce(v_state->'players','[]'::jsonb);
  if exists (select 1 from jsonb_array_elements(v_players) x
             where x->>'id' = v_id or x->>'code' = p_player->>'code'
                or (lower(trim(x->>'name')) = lower(v_name) and coalesce(x->>'status','') <> 'removed'))
  then raise exception 'This player is already registered.'; end if;
  v_players := v_players || jsonb_build_array(jsonb_build_object(
    'id', v_id, 'code', p_player->>'code', 'name', v_name, 'level', v_level,
    'photo', coalesce(p_player->>'photo',''), 'status', 'waiting', 'gamesPlayed', 0,
    'autoQueued', true, 'createdAt', v_now, 'joinedAt', v_now));

  v_slots := coalesce(v_state->'stack'->v_level, '[]'::jsonb);
  select n - 1 into v_i from jsonb_array_elements(v_slots) with ordinality t(s, n)
    where jsonb_array_length(coalesce(s->'playerIds','[]'::jsonb)) < 4 order by n limit 1;
  if v_i is null then
    v_i := jsonb_array_length(v_slots);
    v_slots := v_slots || jsonb_build_array(jsonb_build_object(
      'id', 'q' || substr(md5(random()::text || v_now::text),1,10),
      'label', 'Queue ' || (v_i + 1), 'playerIds', '[]'::jsonb, 'protected', v_i = 0));
  end if;
  v_slots := jsonb_set(v_slots, array[v_i::text,'playerIds'],
    coalesce(v_slots->v_i->'playerIds','[]'::jsonb) || jsonb_build_array(v_id), true);

  v_state := jsonb_set(v_state, '{players}', v_players, true);
  v_state := jsonb_set(v_state, '{stack}',
    jsonb_set(coalesce(v_state->'stack','{}'::jsonb), array[v_level], v_slots, true), true);
  update public.pickleque_state set data = v_state, updated_at = now() where id = 1;
  return jsonb_build_object('ok', true, 'player', v_players->-1);
end $$;
revoke all on function public.pq_register_core(jsonb) from public, anon, authenticated;
commit;
