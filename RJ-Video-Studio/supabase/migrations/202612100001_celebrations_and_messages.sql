-- RJ Date Celebrations & Portal Display Messages Migration
-- Migration: 202612100001_celebrations_and_messages.sql
-- Description: Adds owner-managed celebration events and per-device portal display messages
--              with strict device-ownership RLS without altering existing rj_devices UPDATE locks.

-- 1. Helper trigger function to maintain updated_at safely with pinned search_path
create or replace function public.set_rj_display_updated_at()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- 2. Date-Based Celebrations Table
create table if not exists public.rj_device_celebrations (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  device_id text not null references public.rj_devices(device_id) on delete cascade,
  name text not null check (char_length(trim(name)) between 1 and 40),
  celebration_date date not null,
  celebration_type text not null check (celebration_type in ('birthday', 'anniversary', 'festival', 'custom')),
  enabled boolean not null default true,
  repeat_yearly boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists rj_device_celebrations_user_date_idx
  on public.rj_device_celebrations (user_id, celebration_date asc, id asc);

create index if not exists rj_device_celebrations_device_enabled_idx
  on public.rj_device_celebrations (device_id, enabled, celebration_date asc);

drop trigger if exists trg_rj_device_celebrations_updated_at on public.rj_device_celebrations;
create trigger trg_rj_device_celebrations_updated_at
  before insert or update on public.rj_device_celebrations
  for each row
  execute function public.set_rj_display_updated_at();

revoke all on public.rj_device_celebrations from public, anon, authenticated;
grant select, insert, update, delete on public.rj_device_celebrations to authenticated;
grant all on public.rj_device_celebrations to service_role;

alter table public.rj_device_celebrations enable row level security;

create policy "Owners can view celebrations for their registered devices"
  on public.rj_device_celebrations for select to authenticated
  using (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.rj_devices d
      where d.user_id = (select auth.uid())
        and d.device_id = rj_device_celebrations.device_id
    )
  );

create policy "Owners can create celebrations for their registered devices"
  on public.rj_device_celebrations for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.rj_devices d
      where d.user_id = (select auth.uid())
        and d.device_id = rj_device_celebrations.device_id
    )
  );

create policy "Owners can update celebrations for their registered devices"
  on public.rj_device_celebrations for update to authenticated
  using (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.rj_devices d
      where d.user_id = (select auth.uid())
        and d.device_id = rj_device_celebrations.device_id
    )
  )
  with check (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.rj_devices d
      where d.user_id = (select auth.uid())
        and d.device_id = rj_device_celebrations.device_id
    )
  );

create policy "Owners can delete celebrations for their registered devices"
  on public.rj_device_celebrations for delete to authenticated
  using (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.rj_devices d
      where d.user_id = (select auth.uid())
        and d.device_id = rj_device_celebrations.device_id
    )
  );

-- 3. Portal Display Messages Table (one row per registered device)
create table if not exists public.rj_device_messages (
  device_id text primary key references public.rj_devices(device_id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  message_text text not null default '' check (
    char_length(message_text) <= 240
    and (not enabled or char_length(trim(message_text)) > 0)
  ),
  enabled boolean not null default false,
  updated_at timestamptz not null default now()
);

create index if not exists rj_device_messages_user_device_idx
  on public.rj_device_messages (user_id, device_id);

drop trigger if exists trg_rj_device_messages_updated_at on public.rj_device_messages;
create trigger trg_rj_device_messages_updated_at
  before insert or update on public.rj_device_messages
  for each row
  execute function public.set_rj_display_updated_at();

revoke all on public.rj_device_messages from public, anon, authenticated;
grant select, insert, update, delete on public.rj_device_messages to authenticated;
grant all on public.rj_device_messages to service_role;

alter table public.rj_device_messages enable row level security;

create policy "Owners can view message for their registered device"
  on public.rj_device_messages for select to authenticated
  using (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.rj_devices d
      where d.user_id = (select auth.uid())
        and d.device_id = rj_device_messages.device_id
    )
  );

create policy "Owners can create message for their registered device"
  on public.rj_device_messages for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.rj_devices d
      where d.user_id = (select auth.uid())
        and d.device_id = rj_device_messages.device_id
    )
  );

create policy "Owners can update message for their registered device"
  on public.rj_device_messages for update to authenticated
  using (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.rj_devices d
      where d.user_id = (select auth.uid())
        and d.device_id = rj_device_messages.device_id
    )
  )
  with check (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.rj_devices d
      where d.user_id = (select auth.uid())
        and d.device_id = rj_device_messages.device_id
    )
  );

create policy "Owners can delete message for their registered device"
  on public.rj_device_messages for delete to authenticated
  using (
    user_id = (select auth.uid())
    and exists (
      select 1 from public.rj_devices d
      where d.user_id = (select auth.uid())
        and d.device_id = rj_device_messages.device_id
    )
  );
