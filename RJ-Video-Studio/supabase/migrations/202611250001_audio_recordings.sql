-- RJ Microphone and Audio Recording Cloud Sync Migration
-- Migration: 202611250001_audio_recordings.sql
-- Description: Creates public.rj_audio_recordings table and rj-audio storage bucket for automatic and talk recordings.

-- 1. Create Audio Metadata Table
create table if not exists public.rj_audio_recordings (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  device_id text not null references public.rj_devices(device_id) on delete cascade,
  recording_type text not null check (recording_type in ('automatic', 'talk')),
  filename text not null check (filename ~ '^[A-Za-z0-9_-]{1,64}\.wav$'),
  file_path text not null unique,
  file_size integer not null check (file_size > 44 and file_size <= 52428800),
  duration_ms integer not null default 0 check (duration_ms >= 0),
  status text not null default 'uploading' check (status in ('uploading', 'ready')),
  recorded_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint rj_audio_device_file_key unique (device_id, recording_type, filename)
);

-- 2. Indexes for Separate Portal Section Queries
create index if not exists rj_audio_user_type_recorded_idx
  on public.rj_audio_recordings (user_id, recording_type, recorded_at desc);

-- 3. Security & Access Control
revoke all on public.rj_audio_recordings from anon, authenticated;
grant select on public.rj_audio_recordings to authenticated;

alter table public.rj_audio_recordings enable row level security;

create policy "Users can view their own audio recordings"
  on public.rj_audio_recordings for select to authenticated
  using (user_id = (select auth.uid()));

-- 4. Create Private Storage Bucket for Audio (50 MB limit for up to ~52 minutes of 8kHz WAV)
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'rj-audio',
  'rj-audio',
  false,
  52428800,
  array['audio/wav', 'audio/x-wav', 'application/octet-stream']
)
on conflict (id) do update set
  public = false,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

-- 5. Storage Access Policies
-- Owners can download their ready audio recordings
create policy "Owners can download their audio recordings"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'rj-audio'
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and exists (
      select 1 from public.rj_audio_recordings rec
      where rec.user_id = (select auth.uid())
        and rec.file_path = name
        and rec.status = 'ready'
    )
  );

-- Ingestion Security Architecture Note:
-- Direct client INSERT, UPDATE, and DELETE are strictly disallowed for anon and authenticated.
-- Audio recordings are ingested and confirmed exclusively through the trusted `device-audio-upload`
-- Edge Function using a service_role client. The Edge Function verifies the device's bearer
-- token against `rj_devices.device_token_hash`, derives the authoritative `user_id` and
-- `device_id` on the server, generates signed upload URLs, and confirms the uploaded storage
-- object before updating the recording status to 'ready'.
