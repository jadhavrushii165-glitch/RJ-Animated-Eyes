import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  handleDeviceClaim,
  generateSetupSecret,
  hashSecret,
  isValidMacAddress,
  isValidDeviceId
} from '../../supabase/functions/device-claim/handler.js';

function createMockSupabaseAdmin(options = {}) {
  const {
    user = { id: 'owner-uuid-1234' },
    authError = null,
    devicesData = [],
    deviceError = null,
    claimsData = [],
    claimCheckError = null,
    insertError = null
  } = options;

  const calls = {
    deletedExpired: false,
    deletedOwnerClaim: null,
    insertedClaim: null
  };

  return {
    calls,
    auth: {
      getUser: async (token) => {
        if (authError || token === 'invalid-token') {
          return { data: { user: null }, error: authError || new Error('Invalid JWT') };
        }
        return { data: { user }, error: null };
      }
    },
    from: (table) => {
      if (table === 'rj_devices') {
        return {
          select: () => ({
            eq: async () => ({
              data: devicesData,
              error: deviceError
            })
          })
        };
      }
      if (table === 'rj_device_claims') {
        return {
          delete: () => ({
            lte: async (col, val) => {
              calls.deletedExpired = true;
              return { data: null, error: null };
            },
            eq: async (col, val) => {
              calls.deletedOwnerClaim = val;
              return { data: null, error: null };
            }
          }),
          select: () => ({
            eq: async () => ({
              data: claimsData,
              error: claimCheckError
            })
          }),
          insert: async (record) => {
            calls.insertedClaim = record;
            return { data: record, error: insertError };
          }
        };
      }
      throw new Error(`Unexpected table: ${table}`);
    }
  };
}

function createRequest(body, headers = {}) {
  const defaultHeaders = {
    'Content-Type': 'application/json',
    Authorization: 'Bearer valid-jwt-token',
    ...headers
  };
  return new Request('https://test.supabase.co/functions/v1/device-claim', {
    method: 'POST',
    headers: defaultHeaders,
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
}

test('rejects missing or invalid Authorization header with 401', async () => {
  const reqNoAuth = new Request('https://test.supabase.co/functions/v1/device-claim', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mac: '02:00:00:00:00:0A', device_id: 'RJ-Device-01' })
  });
  const resNoAuth = await handleDeviceClaim(reqNoAuth);
  assert.strictEqual(resNoAuth.status, 401);

  const reqBadAuth = createRequest({ mac: '02:00:00:00:00:0A', device_id: 'RJ-Device-01' }, {
    Authorization: 'Basic not-bearer'
  });
  const resBadAuth = await handleDeviceClaim(reqBadAuth);
  assert.strictEqual(resBadAuth.status, 401);
});

test('rejects invalid owner JWT with 401', async () => {
  const mockAdmin = createMockSupabaseAdmin({ authError: new Error('Token expired') });
  const req = createRequest({ mac: '02:00:00:00:00:0A', device_id: 'RJ-Device-01' });
  const res = await handleDeviceClaim(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 401);
  const json = await res.json();
  assert.match(json.error, /unauthorized/i);
});

test('rejects invalid MAC formats with 400', async () => {
  const mockAdmin = createMockSupabaseAdmin();
  const invalidMacs = [
    '02:00:00:00:00:0a', // lowercase
    '02-00-00-00-00-0A', // hyphens
    '02:00:00:00:00:ZZ', // non-hex
    '02:00:00:00:00',    // 5 octets
    '02:00:00:00:00:0A:00', // 7 octets
    '',
    null,
    12345
  ];

  for (const mac of invalidMacs) {
    const req = createRequest({ mac, device_id: 'RJ-Device-01' });
    const res = await handleDeviceClaim(req, { supabaseAdmin: mockAdmin });
    assert.strictEqual(res.status, 400, `Expected 400 for MAC: ${mac}`);
    const json = await res.json();
    assert.match(json.error, /invalid mac address/i);
  }
});

test('rejects invalid device_id with 400', async () => {
  const mockAdmin = createMockSupabaseAdmin();
  const invalidIds = [
    '',
    'RJ Device 01',     // spaces
    'RJ@Device01',     // symbols
    'RJ_Device_01',     // underscore (regex allows letters, numbers, hyphens)
    'A'.repeat(65), // over 64 characters
    null
  ];

  for (const device_id of invalidIds) {
    const req = createRequest({ mac: '02:00:00:00:00:0A', device_id });
    const res = await handleDeviceClaim(req, { supabaseAdmin: mockAdmin });
    assert.strictEqual(res.status, 400, `Expected 400 for device_id: ${device_id}`);
    const json = await res.json();
    assert.match(json.error, /invalid device_id/i);
  }
});

test('rejects MAC already registered to another owner with 409', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    user: { id: 'current-owner-uuid' },
    devicesData: [{ user_id: 'other-owner-uuid', status: 'active' }]
  });
  const req = createRequest({ mac: '02:00:00:00:00:0A', device_id: 'RJ-Device-01' });
  const res = await handleDeviceClaim(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 409);
  const json = await res.json();
  assert.match(json.error, /already registered to another owner/i);
});

test('rejects MAC already registered to the same owner with 409', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    user: { id: 'current-owner-uuid' },
    devicesData: [{ user_id: 'current-owner-uuid', status: 'active' }]
  });
  const req = createRequest({ mac: '02:00:00:00:00:0A', device_id: 'RJ-Device-01' });
  const res = await handleDeviceClaim(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 409);
  const json = await res.json();
  assert.match(json.error, /already registered to your account/i);
});

test('expired claims are cleaned up before creating claim', async () => {
  const mockAdmin = createMockSupabaseAdmin();
  const req = createRequest({ mac: '02:00:00:00:00:0A', device_id: 'RJ-Device-01' });
  const res = await handleDeviceClaim(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(mockAdmin.calls.deletedExpired, true);
});

test('safely replaces an existing claim for the same owner', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    user: { id: 'owner-replace-uuid' }
  });
  const req = createRequest({ mac: '02:00:00:00:00:0A', device_id: 'RJ-Device-01' });
  const res = await handleDeviceClaim(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(mockAdmin.calls.deletedOwnerClaim, 'owner-replace-uuid');
});

test('rejects active claim on the same MAC belonging to another owner with 409', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    user: { id: 'owner-A-uuid' },
    claimsData: [{ owner_id: 'owner-B-uuid', expires_at: new Date(Date.now() + 600000).toISOString() }]
  });
  const req = createRequest({ mac: '02:00:00:00:00:0A', device_id: 'RJ-Device-01' });
  const res = await handleDeviceClaim(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 409);
  const json = await res.json();
  assert.match(json.error, /another account/i);
});

test('generates cryptographically secure 32-character alphanumeric secret', () => {
  const secret1 = generateSetupSecret(32);
  const secret2 = generateSetupSecret(32);

  assert.strictEqual(secret1.length, 32);
  assert.strictEqual(secret2.length, 32);
  assert.match(secret1, /^[A-Za-z0-9]{32}$/);
  assert.match(secret2, /^[A-Za-z0-9]{32}$/);
  assert.notStrictEqual(secret1, secret2, 'Consecutive secrets must be random');
});

test('only the SHA-256 hash is persisted, raw secret is returned to caller', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    user: { id: 'owner-hash-uuid' }
  });
  const req = createRequest({ mac: '02:00:00:00:00:0A', device_id: 'RJ-Device-01' });
  const res = await handleDeviceClaim(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 200);

  const json = await res.json();
  assert.strictEqual(typeof json.setup_secret, 'string');
  assert.strictEqual(json.setup_secret.length, 32);

  const persisted = mockAdmin.calls.insertedClaim;
  assert.ok(persisted, 'Claim must be inserted');
  assert.strictEqual(persisted.owner_id, 'owner-hash-uuid');
  assert.strictEqual(persisted.mac_address, '02:00:00:00:00:0A');
  assert.strictEqual(persisted.device_id, 'RJ-Device-01');

  // Verify that password_hash is exactly 64 hex characters (SHA-256)
  assert.match(persisted.password_hash, /^[0-9a-f]{64}$/);
  // Verify that raw setup secret is NOT in database
  assert.notStrictEqual(persisted.password_hash, json.setup_secret);

  // Verify that hashing the raw setup secret produces the exact stored password_hash
  const computedHash = await hashSecret(json.setup_secret);
  assert.strictEqual(persisted.password_hash, computedHash);
});

test('expiry timestamp is approximately 15 minutes in the future', async () => {
  const mockAdmin = createMockSupabaseAdmin();
  const req = createRequest({ mac: '02:00:00:00:00:0A', device_id: 'RJ-Device-01' });
  const res = await handleDeviceClaim(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 200);

  const json = await res.json();
  const expiresAt = new Date(json.expires_at).getTime();
  const now = Date.now();
  const diffMinutes = (expiresAt - now) / (60 * 1000);

  assert.ok(diffMinutes >= 14.8 && diffMinutes <= 15.2, `Expected ~15 minutes expiry, got ${diffMinutes}`);
});

test('database uniqueness conflict returns 409', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    insertError: { code: '23505', message: 'duplicate key value violates unique constraint' }
  });
  const req = createRequest({ mac: '02:00:00:00:00:0A', device_id: 'RJ-Device-01' });
  const res = await handleDeviceClaim(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 409);
  const json = await res.json();
  assert.match(json.error, /conflict/i);
});

test('error responses and source code do not leak secrets or service-role keys', async () => {
  const handlerSource = await readFile(new URL('../../supabase/functions/device-claim/handler.js', import.meta.url), 'utf8');
  assert.doesNotMatch(handlerSource, /console\.log\([^)]*secret/i);
  assert.doesNotMatch(handlerSource, /console\.log\([^)]*hash/i);
  assert.doesNotMatch(handlerSource, /console\.log\([^)]*token/i);
  assert.doesNotMatch(handlerSource, /console\.log\([^)]*key/i);
});

test('no service-role credentials exposed in browser client files', async () => {
  const clientFiles = [
    '../../src/main.js',
    '../../src/library/supabase-cloud.js'
  ];
  for (const file of clientFiles) {
    const content = await readFile(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(content, /service_role/i);
    assert.doesNotMatch(content, /SUPABASE_SERVICE_ROLE_KEY/i);
  }
});
