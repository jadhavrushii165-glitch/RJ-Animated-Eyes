-- RJ GPS Location History Cloud Sync Migration
-- Migration: 202611240001_device_location_history.sql
-- Description: Creates public.rj_device_locations table for device GPS telemetry synchronization.

-- 1. Create table
create table if not exists public.rj_device_locations (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  device_id text not null references public.rj_devices(device_id) on delete cascade,
  recorded_at timestamptz not null,
  latitude double precision not null check (latitude between -90.0 and 90.0),
  longitude double precision not null check (longitude between -180.0 and 180.0),
  altitude double precision null,
  satellites smallint not null default 0 check (satellites >= 0),
  created_at timestamptz not null default now(),
  constraint rj_device_locations_device_recorded_at_key unique (device_id, recorded_at)
);

-- 2. Indexes
-- Optimized for owner-scoped chronological history queries in the web portal
create index if not exists rj_device_locations_user_recorded_at_idx
  on public.rj_device_locations (user_id, recorded_at desc);

-- 3. Security & Access Control
-- Revoke all direct privileges from public, anon, and authenticated roles
revoke all on public.rj_device_locations from anon, authenticated;

-- Grant read-only access to authenticated users
grant select on public.rj_device_locations to authenticated;

-- Enable Row Level Security
alter table public.rj_device_locations enable row level security;

-- RLS Policy: Authenticated users can only read GPS history belonging to their user_id
create policy "Users can view their own device locations"
  on public.rj_device_locations for select to authenticated
  using (user_id = (select auth.uid()));

-- Ingestion Security Architecture Note:
-- Direct client INSERT, UPDATE, and DELETE are strictly disallowed for anon and authenticated.
-- Device location records are ingested exclusively through the trusted `device-location-sync`
-- Edge Function using a service_role client. The Edge Function verifies the device's bearer
-- token against `rj_devices.device_token_hash`, derives the authoritative `user_id` and
-- `device_id` on the server, and safely batch-inserts records with duplicate prevention
-- handled by the `(device_id, recorded_at)` unique constraint.
