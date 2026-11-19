import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const migrationDirectory = new URL('../../supabase/migrations/', import.meta.url);
const enrollmentMigration = await readFile(
  new URL('202611130002_device_enrollment.sql', migrationDirectory),
  'utf8'
);
const stage1Migration = await readFile(
  new URL('202611130001_device_registration.sql', migrationDirectory),
  'utf8'
);

test('migration creates enroll_rj_device function with required parameters and return type', () => {
  assert.match(enrollmentMigration, /create\s+or\s+replace\s+function\s+public\.enroll_rj_device\s*\(/i);
  assert.match(enrollmentMigration, /p_mac\s+text/i);
  assert.match(enrollmentMigration, /p_device_id\s+text/i);
  assert.match(enrollmentMigration, /p_setup_secret_hash\s+text/i);
  assert.match(enrollmentMigration, /p_device_token_hash\s+text/i);
  assert.match(enrollmentMigration, /returns\s+jsonb/i);
});

test('enroll_rj_device enforces SECURITY DEFINER and fixed search_path', () => {
  assert.match(enrollmentMigration, /security\s+definer/i);
  assert.match(enrollmentMigration, /set\s+search_path\s*=\s*pg_catalog,\s*public/i);
});

test('enroll_rj_device locks the claim row with FOR UPDATE', () => {
  assert.match(enrollmentMigration, /from\s+public\.rj_device_claims\s+where\s+mac_address\s*=\s*p_mac\s+for\s+update/i);
});

test('enroll_rj_device verifies unexpired claim and matching secret hash', () => {
  assert.match(enrollmentMigration, /expires_at\s*<=\s*now\(\)/i);
  assert.match(enrollmentMigration, /password_hash\)\s*<>\s*lower\s*\(\s*p_setup_secret_hash\s*\)/i);
  assert.match(enrollmentMigration, /device_id\s*<>\s*p_device_id/i);
});

test('enroll_rj_device locks the owner rj_devices row with FOR UPDATE', () => {
  assert.match(enrollmentMigration, /from\s+public\.rj_devices\s+where\s+user_id\s*=\s*v_claim\.owner_id\s+for\s+update/i);
});

test('enroll_rj_device forbids unsafe upsert and enforces strict owner device replacement rules', () => {
  // Ensure the unsafe blind upsert is completely absent
  assert.doesNotMatch(enrollmentMigration, /on\s+conflict\s*\(\s*user_id\s*\)\s*do\s+update/i);

  // Rejects active devices
  assert.match(enrollmentMigration, /status\s*=\s*'active'/i);
  assert.match(enrollmentMigration, /OWNER_ALREADY_HAS_ACTIVE_DEVICE/i);

  // Rejects revoked devices
  assert.match(enrollmentMigration, /status\s*=\s*'revoked'/i);
  assert.match(enrollmentMigration, /OWNER_DEVICE_REVOKED/i);

  // Rejects non-NULL MAC devices
  assert.match(enrollmentMigration, /mac_address\s+is\s+not\s+null/i);
  assert.match(enrollmentMigration, /OWNER_ALREADY_HAS_REGISTERED_DEVICE/i);

  // Permits legacy row update only when BOTH status is pending AND mac_address IS NULL
  assert.match(enrollmentMigration, /status\s*=\s*'pending'\s+and\s+v_existing_owner_device\.mac_address\s+is\s+null/i);
  assert.match(enrollmentMigration, /update\s+public\.rj_devices\s+set/i);

  // Normal INSERT when no row exists
  assert.match(enrollmentMigration, /insert\s+into\s+public\.rj_devices/i);
});

test('enroll_rj_device consumes the claim by deleting it', () => {
  assert.match(enrollmentMigration, /delete\s+from\s+public\.rj_device_claims\s+where\s+mac_address\s*=\s*p_mac/i);
});

test('enroll_rj_device revokes access from public, anon, authenticated and grants only to service_role', () => {
  assert.match(
    enrollmentMigration,
    /revoke\s+all\s+on\s+function\s+public\.enroll_rj_device\(text,\s*text,\s*text,\s*text\)\s+from\s+public;/i
  );
  assert.match(
    enrollmentMigration,
    /revoke\s+all\s+on\s+function\s+public\.enroll_rj_device\(text,\s*text,\s*text,\s*text\)\s+from\s+anon,\s*authenticated;/i
  );
  assert.match(
    enrollmentMigration,
    /grant\s+execute\s+on\s+function\s+public\.enroll_rj_device\(text,\s*text,\s*text,\s*text\)\s+to\s+service_role;/i
  );
  assert.doesNotMatch(
    enrollmentMigration,
    /grant\s+(execute|all)\s+on\s+function\s+public\.enroll_rj_device[\s\S]*?to\s+(public|anon|authenticated)/i
  );
});

test('stage 1 migration remains unchanged', () => {
  assert.match(stage1Migration, /alter\s+table\s+public\.rj_devices/i);
  assert.match(stage1Migration, /create\s+table\s+if\s+not\s+exists\s+public\.rj_device_claims/i);
  assert.doesNotMatch(stage1Migration, /enroll_rj_device/i);
});
