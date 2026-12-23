-- Migration: Add Automatic Recording ON/OFF Setting to rj_devices
-- Allows device to report current setting and owner to set desired setting

alter table public.rj_devices
  add column if not exists auto_record_enabled boolean not null default true,
  add column if not exists desired_auto_record boolean default null;

-- Grant authenticated owners ability to update desired_auto_record
grant update (desired_auto_record) on public.rj_devices to authenticated;

-- Ensure policy exists for authenticated owners to update their device settings
do $$
begin
  if not exists (
    select 1 from pg_policies
    where schemaname = 'public'
      and tablename = 'rj_devices'
      and policyname = 'Users can update their device settings'
  ) then
    create policy "Users can update their device settings"
      on public.rj_devices for update to authenticated
      using (auth.uid() = user_id)
      with check (auth.uid() = user_id);
  end if;
end $$;

-- RPC function for updating desired auto record setting cleanly
create or replace function public.set_device_auto_record(p_enabled boolean)
returns jsonb
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_user_id uuid;
  v_device record;
begin
  v_user_id := auth.uid();
  if v_user_id is null then
    return jsonb_build_object('ok', false, 'error', 'Unauthorized');
  end if;

  update public.rj_devices
  set desired_auto_record = p_enabled
  where user_id = v_user_id
  returning device_id into v_device;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'No registered device found');
  end if;

  return jsonb_build_object('ok', true, 'device_id', v_device.device_id, 'desired_auto_record', p_enabled);
end;
$$;

revoke all on function public.set_device_auto_record(boolean) from public;
revoke all on function public.set_device_auto_record(boolean) from anon;
grant execute on function public.set_device_auto_record(boolean) to authenticated;
