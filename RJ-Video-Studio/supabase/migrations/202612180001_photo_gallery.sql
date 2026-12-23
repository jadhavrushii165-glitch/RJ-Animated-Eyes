-- RJ Photo Gallery Migration
-- Migration: 202612180001_photo_gallery.sql
-- Description: Creates public.rj_device_photos table, private rj-photos Storage bucket,
--              and owner/device-scoped RLS policies following the RJ cloud-library security model.

create or replace function public.set_rj_photo_updated_at()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

create table if not exists public.rj_device_photos (
  photo_id text not null check (photo_id ~ '^[0-9a-f]{16}$'),
  owner_id uuid not null references auth.users(id) on delete cascade,
  device_id text not null references public.rj_devices(device_id) on delete cascade,
  filename text not null check (char_length(trim(filename)) between 1 and 80),
  storage_path text not null unique check (
    storage_path = owner_id::text || '/' || device_id || '/' || photo_id || '.xbm'
  ),
  file_size integer not null check (file_size = 1024),
  width smallint not null default 128 check (width = 128),
  height smallint not null default 64 check (height = 64),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (owner_id, device_id, photo_id),
  constraint rj_device_photos_device_photo_key unique (device_id, photo_id)
);

create index if not exists rj_device_photos_device_created_idx
  on public.rj_device_photos (owner_id, device_id, created_at desc, photo_id asc);

create or replace function public.enforce_rj_device_photo_limit()
returns trigger
language plpgsql
set search_path = pg_catalog, public
as $$
declare
  existing_count integer;
begin
  perform pg_advisory_xact_lock(hashtextextended(new.device_id, 0));
  select count(*) into existing_count
  from public.rj_device_photos p
  where p.device_id = new.device_id;

  if existing_count >= 30 then
    raise exception 'Photo gallery limit of 30 photos per RJ device reached.';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_rj_device_photos_updated_at on public.rj_device_photos;
create trigger trg_rj_device_photos_updated_at
  before insert or update on public.rj_device_photos
  for each row
  execute function public.set_rj_photo_updated_at();

drop trigger if exists trg_rj_device_photos_limit on public.rj_device_photos;
create trigger trg_rj_device_photos_limit
  before insert on public.rj_device_photos
  for each row
  execute function public.enforce_rj_device_photo_limit();

revoke all on public.rj_device_photos from public, anon, authenticated;
grant select, insert, delete on public.rj_device_photos to authenticated;
grant all on public.rj_device_photos to service_role;

alter table public.rj_device_photos enable row level security;

create policy "Owners can view photos for their registered devices"
  on public.rj_device_photos for select to authenticated
  using (
    owner_id = (select auth.uid())
    and exists (
      select 1 from public.rj_devices d
      where d.user_id = (select auth.uid())
        and d.device_id = rj_device_photos.device_id
    )
  );

create policy "Owners can upload photos for their registered devices"
  on public.rj_device_photos for insert to authenticated
  with check (
    owner_id = (select auth.uid())
    and exists (
      select 1 from public.rj_devices d
      where d.user_id = (select auth.uid())
        and d.device_id = rj_device_photos.device_id
    )
  );

create policy "Owners can delete photos for their registered devices"
  on public.rj_device_photos for delete to authenticated
  using (
    owner_id = (select auth.uid())
    and exists (
      select 1 from public.rj_devices d
      where d.user_id = (select auth.uid())
        and d.device_id = rj_device_photos.device_id
    )
  );

-- Private storage bucket strictly enforcing 1,024-byte converted XBM photo objects
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'rj-photos',
  'rj-photos',
  false,
  1024,
  array['application/octet-stream', 'image/x-xbitmap', 'image/xbm']
)
on conflict (id) do update set
  public = false,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

create policy "Owners can upload photo binaries for their registered devices"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'rj-photos'
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and exists (
      select 1 from public.rj_devices d
      where d.user_id = (select auth.uid())
        and d.device_id = (storage.foldername(name))[2]
    )
    and split_part(name, '/', 3) ~ '^[0-9a-f]{16}\.xbm$'
    and split_part(name, '/', 4) = ''
  );

create policy "Owners can read photo binaries for their registered devices"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'rj-photos'
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and exists (
      select 1 from public.rj_devices d
      where d.user_id = (select auth.uid())
        and d.device_id = (storage.foldername(name))[2]
    )
    and split_part(name, '/', 3) ~ '^[0-9a-f]{16}\.xbm$'
    and split_part(name, '/', 4) = ''
  );

create policy "Owners can delete photo binaries for their registered devices"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'rj-photos'
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and exists (
      select 1 from public.rj_devices d
      where d.user_id = (select auth.uid())
        and d.device_id = (storage.foldername(name))[2]
    )
    and split_part(name, '/', 3) ~ '^[0-9a-f]{16}\.xbm$'
    and split_part(name, '/', 4) = ''
  );
