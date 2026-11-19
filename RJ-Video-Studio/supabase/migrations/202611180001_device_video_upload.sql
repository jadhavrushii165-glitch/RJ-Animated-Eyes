-- RJ Device-to-Cloud Video Upload Migration
-- Permits NULL thumbnail_path for device-originated uploads while preserving
-- owner-scoped thumbnail path format check when a thumbnail is supplied.

alter table public.cloud_videos
  alter column thumbnail_path drop not null;

alter table public.cloud_videos
  drop constraint if exists cloud_videos_thumbnail_path_check;

alter table public.cloud_videos
  add constraint cloud_videos_thumbnail_path_check
  check (thumbnail_path is null or thumbnail_path = owner_id::text || '/' || video_id || '.png');
