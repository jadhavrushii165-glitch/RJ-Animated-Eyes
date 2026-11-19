drop policy if exists "Registered users can read their cloud videos"
  on public.cloud_videos;

create policy "Owners can read their cloud videos"
  on public.cloud_videos for select to authenticated
  using (
    owner_id = (select auth.uid())
    and status in ('uploading', 'ready')
  );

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
set search_path = pg_catalog, public
as $$
declare
  current_user_id uuid := auth.uid();
  clean_base text;
  candidate text;
  suffix integer := 1;
begin
  if current_user_id is null then
    raise exception 'Sign in before uploading to Cloud.';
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

create or replace function public.rename_cloud_video(p_video_id text, p_filename text)
returns text
language plpgsql
security definer
set search_path = pg_catalog, public
as $$
declare
  current_user_id uuid := auth.uid();
  clean_base text;
  candidate text;
  suffix integer := 1;
begin
  if current_user_id is null then
    raise exception 'Sign in before renaming Cloud videos.';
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
