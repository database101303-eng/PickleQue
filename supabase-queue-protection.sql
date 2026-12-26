-- PickleQue queue protection and newcomer placement.
-- Apply this migration to the existing project after supabase-schema.sql.
-- It changes only registration queue placement; court processing and timers
-- remain unchanged.

create or replace function public.pq_register_player(p_player jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_state jsonb;
  v_players jsonb;
  v_stack jsonb;
  v_slots jsonb;
  v_slot jsonb;
  v_new_slot jsonb;
  v_name text;
  v_level text;
  v_slot_index integer := null;
  v_insert_index integer := null;
  v_len integer;
  v_i integer;
  v_id text;
  v_queue_id text;
  v_now timestamptz := clock_timestamp();
begin
  v_name := trim(coalesce(p_player->>'name',''));
  v_level := p_player->>'level';
  v_id := coalesce(p_player->>'id','');
  if v_name = '' or length(v_name) > 60 then raise exception 'Please enter a valid full name.'; end if;
  if v_level not in ('Novice','Beginner') then raise exception 'Invalid player category.'; end if;
  if v_id = '' or coalesce(p_player->>'code','') = '' then raise exception 'Invalid registration payload.'; end if;

  select data into v_state from public.pickleque_state where id = 1 for update;
  if v_state is null then raise exception 'PickleQue state is not initialized.'; end if;
  v_players := coalesce(v_state->'players','[]'::jsonb);
  if exists (
    select 1 from jsonb_array_elements(v_players) x
    where lower(trim(x->>'name')) = lower(v_name)
      and coalesce(x->>'status','') <> 'removed'
  ) then raise exception 'This player is already registered.'; end if;

  v_players := v_players || jsonb_build_array(jsonb_build_object(
    'id', v_id, 'code', p_player->>'code', 'name', v_name,
    'level', v_level, 'photo', coalesce(p_player->>'photo',''),
    'status', 'waiting', 'gamesPlayed', 0, 'createdAt', v_now, 'joinedAt', v_now
  ));

  v_stack := coalesce(v_state->'stack','{}'::jsonb);
  v_slots := coalesce(v_stack->v_level,
    '[{"id":"q1","label":"Queue 1","playerIds":[]},{"id":"q2","label":"Queue 2","playerIds":[]}]'::jsonb);

  -- Normalize full queues to protected. Existing protected state is sticky.
  for v_i in 0..jsonb_array_length(v_slots)-1 loop
    v_slot := v_slots->v_i;
    v_len := jsonb_array_length(coalesce(v_slot->'playerIds','[]'::jsonb));
    if coalesce((v_slot->>'protected')::boolean,false) or v_len >= 4 then
      v_slot := jsonb_set(v_slot,'{protected}','true'::jsonb,true);
      v_slots := jsonb_set(v_slots,array[v_i::text],v_slot,true);
    end if;
  end loop;

  -- First reuse an incomplete unprotected queue containing only newcomers.
  for v_i in 0..jsonb_array_length(v_slots)-1 loop
    v_slot := v_slots->v_i;
    v_len := jsonb_array_length(coalesce(v_slot->'playerIds','[]'::jsonb));
    if not coalesce((v_slot->>'protected')::boolean,false) and v_len < 4
      and not exists (
        select 1
        from jsonb_array_elements_text(coalesce(v_slot->'playerIds','[]'::jsonb)) as ids(pid)
        join jsonb_array_elements(v_players) as players(pl) on pl->>'id' = pid
        where coalesce((pl->>'gamesPlayed')::integer,0) > 0
      )
    then
      v_slot_index := v_i;
      exit;
    end if;
  end loop;

  if v_slot_index is not null then
    v_slot := v_slots->v_slot_index;
    v_slot := jsonb_set(v_slot,'{playerIds}',
      coalesce(v_slot->'playerIds','[]'::jsonb) || jsonb_build_array(v_id),true);
    if jsonb_array_length(v_slot->'playerIds') >= 4 then
      v_slot := jsonb_set(v_slot,'{protected}','true'::jsonb,true);
    end if;
    v_slots := jsonb_set(v_slots,array[v_slot_index::text],v_slot,true);
  else
    -- Newcomer queues go after protected queues and before incomplete
    -- returning groups. If every queue is protected, this appends at bottom.
    -- Insert immediately after the last protected queue. This guarantees
    -- that no protected queue changes its absolute position.
    v_insert_index := 0;
    for v_i in 0..jsonb_array_length(v_slots)-1 loop
      v_slot := v_slots->v_i;
      if coalesce((v_slot->>'protected')::boolean,false) then
        v_insert_index := v_i + 1;
      end if;
    end loop;

    v_queue_id := 'q' || substr(md5(random()::text || clock_timestamp()::text),1,10);
    v_new_slot := jsonb_build_object('id',v_queue_id,
      'label','Queue ' || (jsonb_array_length(v_slots)+1),
      'playerIds',jsonb_build_array(v_id),'protected',false);

    -- Rebuild the JSON array with the new queue at the selected position.
    declare
      v_rebuilt jsonb := '[]'::jsonb;
    begin
      for v_i in 0..jsonb_array_length(v_slots) loop
        if v_i = v_insert_index then
          v_rebuilt := v_rebuilt || jsonb_build_array(v_new_slot);
        end if;
        if v_i < jsonb_array_length(v_slots) then
          v_rebuilt := v_rebuilt || jsonb_build_array(v_slots->v_i);
        end if;
      end loop;
      v_slots := v_rebuilt;
    end;
  end if;

  v_stack := jsonb_set(v_stack,array[v_level],v_slots,true);
  v_state := jsonb_set(v_state,'{players}',v_players,true);
  v_state := jsonb_set(v_state,'{stack}',v_stack,true);
  update public.pickleque_state set data = v_state, updated_at = now() where id = 1;
  return jsonb_build_object('ok',true,'player',v_players->(jsonb_array_length(v_players)-1));
end;
$$;

revoke all on function public.pq_register_player(jsonb) from public;
grant execute on function public.pq_register_player(jsonb) to anon, authenticated;
