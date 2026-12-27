-- Run once in the Supabase SQL Editor, after your other .sql files.
-- A device can check in again 4 hours after its last check-in. Admins are exempt.
begin;
do $$ begin
  -- keep whichever registration function is currently live as the core
  if (select prosrc from pg_proc where oid = to_regprocedure('public.pq_register_player(jsonb)'))
       not like '%pq_register_core%' then
    drop function if exists public.pq_register_core(jsonb);
    alter function public.pq_register_player(jsonb) rename to pq_register_core;
  end if;
end $$;
revoke all on function public.pq_register_core(jsonb) from public, anon, authenticated;

create table if not exists public.pq_devices (device_id text primary key, player_id text not null);
alter table public.pq_devices add column if not exists registered_at timestamptz not null default now();
alter table public.pq_devices enable row level security;
revoke all on public.pq_devices from anon, authenticated;

create or replace function public.pq_register_player(p_player jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_device text := coalesce(p_player->>'deviceId','');
  v_admin boolean := coalesce(auth.jwt()->'app_metadata'->>'role','') = 'admin';
  v_data jsonb; v_result jsonb; v_old jsonb; v_at timestamptz; v_level text;
begin
  select data into v_data from public.pickleque_state where id=1 for update;
  if not v_admin then
    if length(v_device) < 8 or length(v_device) > 64 then raise exception 'Invalid registration.'; end if;
    select x, d.registered_at into v_old, v_at
      from public.pq_devices d, jsonb_array_elements(v_data->'players') x
      where d.device_id = v_device and x->>'id' = d.player_id;
    if v_old is not null then
      if v_at > now() - interval '4 hours' or v_old->>'status' = 'playing' then
        raise exception 'DEVICE_USED';
      end if;
      -- same person returning: replace their old entry so the name is free again
      if lower(trim(v_old->>'name')) = lower(trim(p_player->>'name')) then
        v_data := jsonb_set(v_data, '{players}', coalesce((select jsonb_agg(x)
          from jsonb_array_elements(v_data->'players') x where x->>'id' <> v_old->>'id'), '[]'::jsonb));
        foreach v_level in array array['Novice','Beginner'] loop
          if v_data->'stack'->v_level is not null then
            v_data := jsonb_set(v_data, array['stack', v_level], coalesce((
              select jsonb_agg(jsonb_set(s, '{playerIds}', coalesce(s->'playerIds','[]'::jsonb) - (v_old->>'id')) order by n)
              from jsonb_array_elements(v_data->'stack'->v_level) with ordinality t(s, n)), '[]'::jsonb));
          end if;
        end loop;
        update public.pickleque_state set data = v_data where id=1;
      end if;
    end if;
  end if;
  v_result := public.pq_register_core(p_player);
  if not v_admin then
    insert into public.pq_devices (device_id, player_id, registered_at)
    values (v_device, v_result->'player'->>'id', now())
    on conflict (device_id) do update set player_id = excluded.player_id, registered_at = now();
  end if;
  return v_result;
end $$;
revoke all on function public.pq_register_player(jsonb) from public;
grant execute on function public.pq_register_player(jsonb) to anon, authenticated;
commit;
