-- Run once in the Supabase SQL Editor, AFTER supabase-fix.sql. One registration per device; admins are exempt.
create table if not exists public.pq_devices (device_id text primary key, player_id text not null);
alter table public.pq_devices enable row level security;
revoke all on public.pq_devices from anon, authenticated;

do $$ begin
  if to_regprocedure('public.pq_register_core(jsonb)') is null then
    alter function public.pq_register_player(jsonb) rename to pq_register_core;
  end if;
end $$;
revoke all on function public.pq_register_core(jsonb) from public, anon, authenticated;

create or replace function public.pq_register_player(p_player jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_device text := coalesce(p_player->>'deviceId','');
  v_admin boolean := coalesce(auth.jwt()->'app_metadata'->>'role','') = 'admin';
  v_data jsonb; v_result jsonb;
begin
  select data into v_data from public.pickleque_state where id=1 for update;
  if not v_admin then
    if length(v_device) < 8 or length(v_device) > 64 then raise exception 'Invalid registration.'; end if;
    -- a removed player or a reset session frees the device
    if exists (select 1 from public.pq_devices d, jsonb_array_elements(v_data->'players') x
               where d.device_id = v_device and x->>'id' = d.player_id)
    then raise exception 'DEVICE_USED'; end if;
  end if;
  v_result := public.pq_register_core(p_player);
  if not v_admin then
    insert into public.pq_devices values (v_device, v_result->'player'->>'id')
    on conflict (device_id) do update set player_id = excluded.player_id;
  end if;
  return v_result;
end $$;
revoke all on function public.pq_register_player(jsonb) from public;
grant execute on function public.pq_register_player(jsonb) to anon, authenticated;
