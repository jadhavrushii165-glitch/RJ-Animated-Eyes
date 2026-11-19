import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const migrationDirectory = new URL('../../supabase/migrations/', import.meta.url);
const originalMigration = await readFile(
  new URL('202611050001_cloud_library.sql', migrationDirectory),
  'utf8'
);
const registrationRevocationMigration = await readFile(
  new URL('202611050002_revoke_legacy_device_registration.sql', migrationDirectory),
  'utf8'
);
const ownerAccessMigration = await readFile(
  new URL('202611050003_cloud_library_owner_access.sql', migrationDirectory),
  'utf8'
);

function functionDefinition(source, functionName) {
  const escapedName = functionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = source.match(
    new RegExp(`create or replace function public\\.${escapedName}\\([\\s\\S]*?\\n\\$\\$;`, 'i')
  );
  assert.ok(match, `Expected a definition for ${functionName}`);
  return match[0];
}

test('owner SELECT policy removes device dependency and retains owner-scoped pending and ready rows', () => {
  assert.match(ownerAccessMigration, /drop policy if exists ["']Registered users can read their cloud videos["']/i);
  const policy = ownerAccessMigration.match(
    /create policy ["']Owners can read their cloud videos["'][\s\S]*?;\s*/i
  )?.[0];
  assert.ok(policy, 'Expected the replacement Cloud Library SELECT policy');
  assert.match(policy, /for select to authenticated/i);
  assert.match(policy, /owner_id\s*=\s*\(select auth\.uid\(\)\)/i);
  assert.match(policy, /status in\s*\(\s*['"]uploading['"]\s*,\s*['"]ready['"]\s*\)/i);
  assert.doesNotMatch(policy, /rj_devices/i);
});

test('reservation keeps its signature, authentication, validation, owner paths, and uploading state without device checks', () => {
  const reserve = functionDefinition(ownerAccessMigration, 'reserve_cloud_video');
  assert.match(
    reserve,
    /reserve_cloud_video\(\s*p_video_id text,\s*p_filename text,\s*p_duration_ms integer,\s*p_fps smallint,\s*p_width smallint,\s*p_height smallint,\s*p_file_size integer,\s*p_frame_count integer,\s*p_frame_size integer\s*\)\s*returns table\(filename text, video_path text, thumbnail_path text\)/i
  );
  assert.match(reserve, /current_user_id uuid := auth\.uid\(\)/i);
  assert.match(reserve, /if current_user_id is null then/i);
  assert.match(reserve, /p_video_id !~ '\^\[0-9a-f\]\{16\}\$'/i);
  assert.match(reserve, /p_duration_ms not between 1 and 60000/i);
  assert.match(reserve, /p_fps not in \(1, 2, 5, 10\)/i);
  assert.match(reserve, /p_width <> 128 or p_height <> 64/i);
  assert.match(reserve, /p_frame_count not between 1 and 600/i);
  assert.match(reserve, /p_frame_size <> 1024 or p_file_size <> 40 \+ p_frame_count \* p_frame_size/i);
  assert.match(reserve, /pg_advisory_xact_lock\(hashtextextended\(current_user_id::text, 0\)\)/i);
  assert.match(reserve, /regexp_replace\(trim\(p_filename\)/i);
  assert.match(reserve, /video\.owner_id = current_user_id/i);
  assert.match(reserve, /current_user_id::text \|\| '\/' \|\| p_video_id \|\| '\.rjv'/i);
  assert.match(reserve, /current_user_id::text \|\| '\/' \|\| p_video_id \|\| '\.png'/i);
  assert.match(reserve, /'uploading'/i);
  assert.match(reserve, /set search_path = pg_catalog, public/i);
  assert.doesNotMatch(reserve, /rj_devices/i);
});

test('rename keeps its signature, authentication, owner-scoped ready-only update, and sanitization without device checks', () => {
  const rename = functionDefinition(ownerAccessMigration, 'rename_cloud_video');
  assert.match(rename, /rename_cloud_video\(p_video_id text, p_filename text\)\s*returns text/i);
  assert.match(rename, /current_user_id uuid := auth\.uid\(\)/i);
  assert.match(rename, /if current_user_id is null then/i);
  assert.match(rename, /regexp_replace\(trim\(p_filename\)/i);
  assert.match(rename, /video\.owner_id = current_user_id and video\.video_id = p_video_id and video\.status = 'ready'/i);
  assert.match(rename, /set search_path = pg_catalog, public/i);
  assert.doesNotMatch(rename, /rj_devices/i);
});

test('complete and delete owner protections remain in the original migration and are not replaced here', () => {
  const complete = functionDefinition(originalMigration, 'complete_cloud_video');
  const deleteVideo = functionDefinition(originalMigration, 'delete_cloud_video');
  assert.match(complete, /current_user_id uuid := auth\.uid\(\)/i);
  assert.match(complete, /video\.owner_id = current_user_id and video\.video_id = p_video_id/i);
  assert.match(deleteVideo, /current_user_id uuid := auth\.uid\(\)/i);
  assert.match(deleteVideo, /video\.owner_id = current_user_id and video\.video_id = p_video_id/i);
  assert.doesNotMatch(ownerAccessMigration, /complete_cloud_video|delete_cloud_video/i);
});

test('migration does not re-grant the legacy registration function or alter its revocation', () => {
  assert.match(
    registrationRevocationMigration,
    /revoke execute on function public\.register_rj_device\(text,\s*text\)\s+from public,\s*anon,\s*authenticated,\s*service_role/i
  );
  assert.doesNotMatch(ownerAccessMigration, /register_rj_device/i);
  assert.doesNotMatch(ownerAccessMigration, /\bgrant\b/i);
});

test('migration leaves storage buckets and policies untouched', () => {
  assert.doesNotMatch(ownerAccessMigration, /storage\.buckets|storage\.objects|create policy[\s\S]*?on storage/i);
  assert.doesNotMatch(ownerAccessMigration, /\b(drop|alter|insert|update|delete)\b[\s\S]*?storage/i);
});

test('migration retains a fixed search path and does not change direct table privileges', () => {
  assert.equal((ownerAccessMigration.match(/set search_path = pg_catalog, public/gi) || []).length, 2);
  assert.doesNotMatch(ownerAccessMigration, /\bgrant\b|\brevoke\b/i);
  assert.doesNotMatch(ownerAccessMigration, /owner_id\s*=\s*p_owner_id/i);
});
