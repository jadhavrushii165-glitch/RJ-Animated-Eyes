create extension if not exists pgcrypto with schema extensions;

create table if not exists public.rj_devices (
  user_id uuid primary key references auth.users(id) on delete cascade,
  device_id text not null unique check (device_id ~ '^[A-Za-z0-9-]{1,64}$'),
  registered_at timestamptz not null default now()
);

create table if not exists public.rj_device_credentials (
  user_id uuid primary key references public.rj_devices(user_id) on delete cascade,
  password_hash text not null,
  created_at timestamptz not null default now()
);

revoke all on public.rj_device_credentials from anon, authenticated;

alter table public.rj_device_credentials enable row level security;

alter table public.rj_devices enable row level security;
grant select on public.rj_devices to authenticated;

create policy "Users can view their registered device"
  on public.rj_devices for select to authenticated
  using (user_id = (select auth.uid()));

create table if not exists public.cloud_videos (
  owner_id uuid not null references auth.users(id) on delete cascade,
  video_id text not null check (video_id ~ '^[0-9a-f]{16}$'),
  filename text not null check (filename ~ '\.rjv$'),
  duration_ms integer not null check (duration_ms between 1 and 60000),
  fps smallint not null check (fps in (1, 2, 5, 10)),
  width smallint not null check (width = 128),
  height smallint not null check (height = 64),
  file_size integer not null check (file_size between 1064 and 614440),
  frame_count integer not null check (frame_count between 1 and 600),
  frame_size integer not null check (frame_size = 1024),
  video_path text not null unique,
  thumbnail_path text not null unique,
  status text not null default 'uploading' check (status in ('uploading', 'ready')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (owner_id, video_id),
  unique (owner_id, filename),
  check (file_size = 40 + frame_count * frame_size),
  check (video_path = owner_id::text || '/' || video_id || '.rjv'),
  check (thumbnail_path = owner_id::text || '/' || video_id || '.png')
);

create index if not exists cloud_videos_owner_created_idx
  on public.cloud_videos (owner_id, created_at desc);

alter table public.cloud_videos enable row level security;
revoke insert, update, delete on public.cloud_videos from anon, authenticated;
grant select on public.cloud_videos to authenticated;

create policy "Registered users can read their cloud videos"
  on public.cloud_videos for select to authenticated
  using (
    owner_id = (select auth.uid())
    and exists (
      select 1 from public.rj_devices device
      where device.user_id = (select auth.uid())
    )
    and status in ('uploading', 'ready')
  );

create or replace function public.register_rj_device(
  p_device_id text,
  p_device_password text
)
returns text
language plpgsql
security definer
set search_path = public, extensions
as $$
declare
  current_user_id uuid := auth.uid();
begin
  if current_user_id is null then
    raise exception 'Sign in before registering an RJ device.';
  end if;
  if p_device_id is null or p_device_id !~ '^[A-Za-z0-9-]{1,64}$' then
    raise exception 'Device ID must contain 1–64 letters, numbers, or hyphens.';
  end if;
  if p_device_password is null or p_device_password !~ '^[A-Za-z0-9]{8,32}$' then
    raise exception 'Device password must be 8–32 letters and numbers.';
  end if;

  insert into public.rj_devices (user_id, device_id)
  values (current_user_id, p_device_id);

  insert into public.rj_device_credentials (user_id, password_hash)
  values (current_user_id, crypt(p_device_password, gen_salt('bf', 12)));

  return p_device_id;
end;
$$;

revoke all on function public.register_rj_device(text, text) from public, anon;
grant execute on function public.register_rj_device(text, text) to authenticated;

create or replace function public.reserve_cloud_video(
  p_video_id text,
  p_filename text,
  p_duration_ms integer,
  p_fps smallint,
  p_width smallint,
  p_height smallint,
  p_file_size integer,
  p_frame_count integer,
  p_frame_size integer
)
returns table(filename text, video_path text, thumbnail_path text)
language plpgsql
security definer
set search_path = public
as $$
declare
  current_user_id uuid := auth.uid();
  clean_base text;
  candidate text;
  suffix integer := 1;
begin
  if current_user_id is null or not exists (
    select 1 from public.rj_devices device where device.user_id = current_user_id
  ) then
    raise exception 'Sign in and register your RJ device before uploading to Cloud.';
  end if;
  if p_video_id is null or p_video_id !~ '^[0-9a-f]{16}$' then
    raise exception 'The RJV1 Video ID is invalid.';
  end if;
  if p_duration_ms not between 1 and 60000 or p_fps not in (1, 2, 5, 10)
    or p_width <> 128 or p_height <> 64 or p_frame_count not between 1 and 600
    or p_frame_size <> 1024 or p_file_size <> 40 + p_frame_count * p_frame_size then
    raise exception 'The RJV1 metadata is invalid.';
  end if;
  if p_filename is null or length(trim(p_filename)) = 0 then
    raise exception 'A cloud filename is required.';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(current_user_id::text, 0));
  clean_base := regexp_replace(trim(p_filename), '\.rjv$', '', 'i');
  clean_base := regexp_replace(clean_base, '[<>:"/\\|?*]', '_', 'g');
  clean_base := regexp_replace(clean_base, '[. ]+$', '', 'g');
  if clean_base = '' then
    clean_base := 'RJ_Video';
  end if;

  loop
    candidate := clean_base || case when suffix = 1 then '' else '_' || suffix::text end || '.rjv';
    exit when not exists (
      select 1 from public.cloud_videos video
      where video.owner_id = current_user_id and lower(video.filename) = lower(candidate)
    );
    suffix := suffix + 1;
  end loop;

  insert into public.cloud_videos (
    owner_id, video_id, filename, duration_ms, fps, width, height, file_size,
    frame_count, frame_size, video_path, thumbnail_path, status
  ) values (
    current_user_id, p_video_id, candidate, p_duration_ms, p_fps, p_width, p_height,
    p_file_size, p_frame_count, p_frame_size,
    current_user_id::text || '/' || p_video_id || '.rjv',
    current_user_id::text || '/' || p_video_id || '.png',
    'uploading'
  );

  return query select candidate,
    current_user_id::text || '/' || p_video_id || '.rjv',
    current_user_id::text || '/' || p_video_id || '.png';
end;
$$;

revoke all on function public.reserve_cloud_video(text, text, integer, smallint, smallint, smallint, integer, integer, integer) from public, anon;
grant execute on function public.reserve_cloud_video(text, text, integer, smallint, smallint, smallint, integer, integer, integer) to authenticated;

create or replace function public.complete_cloud_video(p_video_id text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  current_user_id uuid := auth.uid();
  reserved_video public.cloud_videos%rowtype;
begin
  if current_user_id is null then
    raise exception 'Sign in before completing a cloud upload.';
  end if;
  select * into reserved_video
  from public.cloud_videos video
  where video.owner_id = current_user_id and video.video_id = p_video_id and video.status = 'uploading'
  for update;
  if not found then
    raise exception 'The pending cloud upload was not found.';
  end if;
  if not exists (
    select 1 from storage.objects stored_object
    where stored_object.bucket_id = 'rjv-videos' and stored_object.name = reserved_video.video_path
  ) or not exists (
    select 1 from storage.objects stored_object
    where stored_object.bucket_id = 'rjv-thumbnails' and stored_object.name = reserved_video.thumbnail_path
  ) then
    raise exception 'The RJV file and its cloud thumbnail must both upload before completion.';
  end if;
  update public.cloud_videos
  set status = 'ready', updated_at = now()
  where owner_id = current_user_id and video_id = p_video_id;
end;
$$;

revoke all on function public.complete_cloud_video(text) from public, anon;
grant execute on function public.complete_cloud_video(text) to authenticated;

create or replace function public.rename_cloud_video(p_video_id text, p_filename text)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  current_user_id uuid := auth.uid();
  clean_base text;
  candidate text;
  suffix integer := 1;
begin
  if current_user_id is null or not exists (
    select 1 from public.rj_devices device where device.user_id = current_user_id
  ) then
    raise exception 'Sign in and register your RJ device before renaming cloud videos.';
  end if;
  if p_filename is null or length(trim(p_filename)) = 0 then
    raise exception 'A cloud filename is required.';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(current_user_id::text, 0));
  clean_base := regexp_replace(trim(p_filename), '\.rjv$', '', 'i');
  clean_base := regexp_replace(clean_base, '[<>:"/\\|?*]', '_', 'g');
  clean_base := regexp_replace(clean_base, '[. ]+$', '', 'g');
  if clean_base = '' then
    clean_base := 'RJ_Video';
  end if;
  loop
    candidate := clean_base || case when suffix = 1 then '' else '_' || suffix::text end || '.rjv';
    exit when not exists (
      select 1 from public.cloud_videos video
      where video.owner_id = current_user_id and video.video_id <> p_video_id
        and lower(video.filename) = lower(candidate)
    );
    suffix := suffix + 1;
  end loop;
  update public.cloud_videos video
  set filename = candidate, updated_at = now()
  where video.owner_id = current_user_id and video.video_id = p_video_id and video.status = 'ready';
  if not found then
    raise exception 'The cloud video was not found.';
  end if;
  return candidate;
end;
$$;

revoke all on function public.rename_cloud_video(text, text) from public, anon;
grant execute on function public.rename_cloud_video(text, text) to authenticated;

create or replace function public.delete_cloud_video(p_video_id text)
returns void
language plpgsql
security definer
set search_path = public
as $$
declare
  current_user_id uuid := auth.uid();
begin
  if current_user_id is null then
    raise exception 'Sign in before deleting cloud videos.';
  end if;
  delete from public.cloud_videos video
  where video.owner_id = current_user_id and video.video_id = p_video_id;
  if not found then
    raise exception 'The cloud video was not found.';
  end if;
end;
$$;

revoke all on function public.delete_cloud_video(text) from public, anon;
grant execute on function public.delete_cloud_video(text) to authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values
  ('rjv-videos', 'rjv-videos', false, 614440, array['application/octet-stream', 'application/vnd.rj-video']),
  ('rjv-thumbnails', 'rjv-thumbnails', false, 1048576, array['image/png'])
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

create policy "Owners can upload reserved RJV files"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'rjv-videos'
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and exists (
      select 1 from public.cloud_videos video
      where video.owner_id = (select auth.uid())
        and video.video_path = name and video.status = 'uploading'
    )
  );

create policy "Owners can download ready RJV files"
  on storage.objects for select to authenticated
  using (
    bucket_id in ('rjv-videos', 'rjv-thumbnails')
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and exists (
      select 1 from public.cloud_videos video
      where video.owner_id = (select auth.uid())
        and ((bucket_id = 'rjv-videos' and video.video_path = name)
          or (bucket_id = 'rjv-thumbnails' and video.thumbnail_path = name))
        and video.status = 'ready'
    )
  );

create policy "Owners can upload reserved thumbnails"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'rjv-thumbnails'
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and exists (
      select 1 from public.cloud_videos video
      where video.owner_id = (select auth.uid())
        and video.thumbnail_path = name and video.status = 'uploading'
    )
  );

create policy "Owners can delete their cloud files"
  on storage.objects for delete to authenticated
  using (
    bucket_id in ('rjv-videos', 'rjv-thumbnails')
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and exists (
      select 1 from public.cloud_videos video
      where video.owner_id = (select auth.uid())
        and ((bucket_id = 'rjv-videos' and video.video_path = name)
          or (bucket_id = 'rjv-thumbnails' and video.thumbnail_path = name))
    )
  );
