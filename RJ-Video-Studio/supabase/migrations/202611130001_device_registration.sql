-- RJ Device Registration Migration
-- Extends rj_devices with physical MAC, bearer token hash, status, and last seen timestamp.
-- Adds internal rj_device_claims table for one-time enrollment.

alter table public.rj_devices
  add column if not exists mac_address text unique check (mac_address is null or mac_address ~ '^([0-9A-F]{2}:){5}[0-9A-F]{2}$'),
  add column if not exists device_token_hash text unique check (device_token_hash is null or device_token_hash ~ '^[0-9a-fA-F]{64}$'),
  add column if not exists status text not null default 'pending' check (status in ('pending', 'active', 'revoked')),
  add column if not exists last_seen_at timestamptz;

create table if not exists public.rj_device_claims (
  owner_id uuid primary key references auth.users(id) on delete cascade,
  mac_address text not null unique check (mac_address ~ '^([0-9A-F]{2}:){5}[0-9A-F]{2}$'),
  password_hash text not null check (password_hash ~ '^[0-9a-fA-F]{64}$'),
  device_id text not null check (device_id ~ '^[A-Za-z0-9-]{1,64}$'),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default (now() + interval '15 minutes'),
  check (expires_at > created_at)
);

create index if not exists rj_device_claims_expires_at_idx
  on public.rj_device_claims (expires_at);

revoke all on public.rj_device_claims from public;
revoke all on public.rj_device_claims from anon, authenticated;
grant all on public.rj_device_claims to service_role;
grant all on public.rj_devices to service_role;

alter table public.rj_device_claims enable row level security;
