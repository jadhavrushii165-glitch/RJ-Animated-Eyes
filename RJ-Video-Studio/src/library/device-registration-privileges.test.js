import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const migrationDirectory = new URL('../../supabase/migrations/', import.meta.url);
const originalMigration = await readFile(
  new URL('202611050001_cloud_library.sql', migrationDirectory),
  'utf8'
);
const privilegeMigration = await readFile(
  new URL('202611050002_revoke_legacy_device_registration.sql', migrationDirectory),
  'utf8'
);
const cloudClientSource = await readFile(new URL('./supabase-cloud.js', import.meta.url), 'utf8');

test('revokes the exact legacy device-registration RPC from API roles', () => {
  assert.match(
    originalMigration,
    /create or replace function public\.register_rj_device\(\s*p_device_id text,\s*p_device_password text\s*\)/i
  );
  assert.match(
    privilegeMigration,
    /^revoke execute on function public\.register_rj_device\(text,\s*text\)\s+from public,\s*anon,\s*authenticated,\s*service_role;\s*$/i
  );
  assert.doesNotMatch(privilegeMigration, /\b(grant|drop|delete|truncate)\b/i);
  assert.doesNotMatch(privilegeMigration, /reserve_cloud_video|complete_cloud_video/i);
});

test('revokes the legacy user-bound RPC from service_role because it requires auth.uid()', () => {
  assert.match(originalMigration, /current_user_id uuid := auth\.uid\(\)/i);
  assert.match(originalMigration, /if current_user_id is null then/i);
  assert.match(privilegeMigration, /\bservice_role\b/i);
});

test('no other migration RPC inserts directly into the device registration table', () => {
  const deviceInsertStatements = originalMigration.match(/insert\s+into\s+public\.rj_devices\b/gi) || [];
  assert.equal(deviceInsertStatements.length, 1);
  assert.match(originalMigration, /revoke all on function public\.register_rj_device\(text, text\) from public, anon;/i);
  assert.match(originalMigration, /grant execute on function public\.register_rj_device\(text, text\) to authenticated;/i);
});

test('keeps browser account authentication and Cloud operations available', () => {
  assert.match(cloudClientSource, /auth\.signUp\(\{ email, password \}\)/);
  assert.match(cloudClientSource, /auth\.signInWithPassword\(\{ email, password \}\)/);
  assert.match(cloudClientSource, /export async function listCloudVideos\(\)/);
  assert.match(cloudClientSource, /export async function uploadCloudVideo\(/);
  assert.match(cloudClientSource, /export async function downloadCloudVideo\(/);
});
