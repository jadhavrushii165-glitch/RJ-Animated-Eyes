import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const migrationDirectory = new URL('../../supabase/migrations/', import.meta.url);
const migration = await readFile(
  new URL('202611130001_device_registration.sql', migrationDirectory),
  'utf8'
);
const revocationMigration = await readFile(
  new URL('202611050002_revoke_legacy_device_registration.sql', migrationDirectory),
  'utf8'
);

test('migration extends rj_devices with mac_address, device_token_hash, status, and last_seen_at', () => {
  assert.match(migration, /alter\s+table\s+public\.rj_devices/i);
  assert.match(migration, /add\s+column\s+if\s+not\s+exists\s+mac_address\s+text\s+unique/i);
  assert.match(migration, /add\s+column\s+if\s+not\s+exists\s+device_token_hash\s+text\s+unique/i);
  assert.match(migration, /add\s+column\s+if\s+not\s+exists\s+status\s+text\s+not\s+null\s+default\s+'pending'/i);
  assert.match(migration, /add\s+column\s+if\s+not\s+exists\s+last_seen_at\s+timestamptz/i);
  assert.doesNotMatch(migration, /add\s+column\s+if\s+not\s+exists\s+device_name/i);
  assert.doesNotMatch(migration, /Bokya-10/i);
});

test('mac_address in rj_devices is nullable and requires canonical uppercase colon format', () => {
  assert.match(migration, /mac_address\s+is\s+null\s+or\s+mac_address\s+~\s+'\^/i);
  const regexMatch = migration.match(/mac_address\s+~\s+'(\^[^']+)'/);
  assert.ok(regexMatch, 'Expected regex pattern for mac_address');
  const macRegex = new RegExp(regexMatch[1]);

  assert.ok(macRegex.test('02:00:00:00:00:0A'));
  assert.ok(macRegex.test('00:11:22:AA:BB:CC'));

  assert.strictEqual(macRegex.test('02:00:00:00:00:0a'), false, 'lowercase rejected');
  assert.strictEqual(macRegex.test('02-00-00-00-00-0A'), false, 'hyphens rejected');
  assert.strictEqual(macRegex.test('02:00:00:00:00'), false, 'too short rejected');
  assert.strictEqual(macRegex.test('02:00:00:00:00:0A:00'), false, 'too long rejected');
  assert.strictEqual(macRegex.test('02:00:00:00:00:ZZ'), false, 'invalid hex rejected');
});

test('device_token_hash in rj_devices is nullable and constrained to 64 hex characters', () => {
  assert.match(migration, /device_token_hash\s+is\s+null\s+or\s+device_token_hash\s+~\s+'\^\[0-9a-fA-F\]\{64\}\$'/i);
  const regexMatch = migration.match(/device_token_hash\s+~\s+'(\^[^']+)'/);
  assert.ok(regexMatch, 'Expected regex pattern for device_token_hash');
  const hashRegex = new RegExp(regexMatch[1]);

  const validHash = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  assert.ok(hashRegex.test(validHash));
  assert.strictEqual(hashRegex.test('abc123'), false, 'too short rejected');
  assert.strictEqual(hashRegex.test(validHash + '00'), false, 'too long rejected');
  assert.strictEqual(hashRegex.test('g'.repeat(64)), false, 'invalid hex rejected');
});

test('rj_devices status defaults to pending and supports pending, active, and revoked', () => {
  assert.match(migration, /default\s+'pending'/i);
  assert.match(migration, /status\s+in\s*\(\s*'pending'\s*,\s*'active'\s*,\s*'revoked'\s*\)/i);
});

test('creates internal rj_device_claims table with required columns and constraints', () => {
  assert.match(migration, /create\s+table\s+if\s+not\s+exists\s+public\.rj_device_claims/i);
  assert.match(migration, /owner_id\s+uuid\s+primary\s+key\s+references\s+auth\.users\(id\)\s+on\s+delete\s+cascade/i);
  assert.match(migration, /mac_address\s+text\s+not\s+null\s+unique/i);
  assert.match(migration, /password_hash\s+text\s+not\s+null/i);
  assert.match(migration, /device_id\s+text\s+not\s+null\s+check\s*\(device_id\s+~\s+'\^\[A-Za-z0-9-\]\{1,64\}\$'\)/i);
  assert.match(migration, /created_at\s+timestamptz\s+not\s+null\s+default\s+now\(\)/i);
  assert.match(migration, /expires_at\s+timestamptz\s+not\s+null\s+default\s+\(now\(\)\s*\+\s*interval\s+'15 minutes'\)/i);
  assert.match(migration, /check\s*\(expires_at\s*>\s*created_at\)/i);
});

test('claims uniqueness prevents duplicate claims per owner and per MAC address', () => {
  assert.match(migration, /owner_id\s+uuid\s+primary\s+key/i);
  assert.match(migration, /mac_address\s+text\s+not\s+null\s+unique/i);
});

test('claims table secures password_hash with 64 hex character constraint', () => {
  assert.match(migration, /password_hash\s+text\s+not\s+null\s+check\s*\(password_hash\s+~\s+'\^\[0-9a-fA-F\]\{64\}\$'\)/i);
});

test('claims table has index on expires_at for efficient lookup and pruning', () => {
  assert.match(migration, /create\s+index\s+if\s+not\s+exists\s+rj_device_claims_expires_at_idx\s+on\s+public\.rj_device_claims\s*\(expires_at\)/i);
});

test('browser roles cannot access claims table, service_role has access, and RLS is enabled', () => {
  assert.match(migration, /revoke\s+all\s+on\s+public\.rj_device_claims\s+from\s+public;/i);
  assert.match(migration, /revoke\s+all\s+on\s+public\.rj_device_claims\s+from\s+anon,\s*authenticated;/i);
  assert.match(migration, /grant\s+all\s+on\s+public\.rj_device_claims\s+to\s+service_role;/i);
  assert.match(migration, /grant\s+all\s+on\s+public\.rj_devices\s+to\s+service_role;/i);
  assert.match(migration, /alter\s+table\s+public\.rj_device_claims\s+enable\s+row\s+level\s+security;/i);
  assert.doesNotMatch(migration, /grant\s+(select|insert|update|delete|all)\s+on\s+public\.rj_device_claims\s+to\s+(public|anon|authenticated)/i);
  assert.doesNotMatch(migration, /create\s+policy[\s\S]*?on\s+public\.rj_device_claims/i);
});

test('migration does not re-enable revoked legacy registration or touch rj_device_credentials', () => {
  assert.doesNotMatch(migration, /register_rj_device/i);
  assert.doesNotMatch(migration, /grant[\s\S]*?register_rj_device/i);
  assert.doesNotMatch(migration, /rj_device_credentials/i);
  assert.match(
    revocationMigration,
    /revoke execute on function public\.register_rj_device\(text,\s*text\)\s+from public,\s*anon,\s*authenticated,\s*service_role/i
  );
});

test('migration does not touch cloud_videos, storage, or create public RPCs or views', () => {
  assert.doesNotMatch(migration, /cloud_videos/i);
  assert.doesNotMatch(migration, /storage\./i);
  assert.doesNotMatch(migration, /create\s+(or\s+replace\s+)?function/i);
  assert.doesNotMatch(migration, /create\s+(or\s+replace\s+)?view/i);
});
