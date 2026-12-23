import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  handleDeviceHeartbeat,
  hashToken
} from '../../supabase/functions/device-heartbeat/handler.js';

// A valid 64-char hex device token (32 random bytes)
const VALID_TOKEN = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2';
const VALID_USER_ID = 'owner-uuid-1234';
const VALID_DEVICE_ID = 'RJ-Device-01';

function createMockSupabaseAdmin(options = {}) {
  const {
    selectResult = {
      data: {
        user_id: VALID_USER_ID,
        device_id: VALID_DEVICE_ID,
        status: 'active'
      },
      error: null
    },
    updateResult = { error: null },
    selectHandler = null,
    updateHandler = null
  } = options;

  const calls = {
    selectCalls: [],
    updateCalls: []
  };

  // Build a chainable query builder for .from().select().eq().maybeSingle()
  // and .from().update().eq()
  return {
    calls,
    from: (table) => ({
      select: (columns) => {
        const eqs = {};
        const chain = {
          eq: (col, val) => {
            eqs[col] = val;
            return chain;
          },
          maybeSingle: async () => {
            calls.selectCalls.push({ table, columns, eqs });
            if (selectHandler) return selectHandler({ table, columns, eqs });
            return selectResult;
          }
        };
        return chain;
      },
      update: (data) => {
        const eqs = {};
        const chain = {
          eq: (col, val) => {
            eqs[col] = val;
            calls.updateCalls.push({ table, data, eqs });
            if (updateHandler) return updateHandler({ table, data, eqs });
            return updateResult;
          }
        };
        return chain;
      }
    })
  };
}

function createHeartbeatRequest(token, method = 'POST', body = null) {
  const headers = { 'Content-Type': 'application/json' };
  if (token !== null && token !== undefined) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  return new Request('https://test.supabase.co/functions/v1/device-heartbeat', {
    method,
    headers,
    body: body ? JSON.stringify(body) : null
  });
}

// --- CORS and method tests ---

test('heartbeat: handles OPTIONS request with CORS headers', async () => {
  const req = new Request('https://test.supabase.co/functions/v1/device-heartbeat', {
    method: 'OPTIONS'
  });
  const res = await handleDeviceHeartbeat(req);
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), '*');
});

test('heartbeat: rejects non-POST methods with 405', async () => {
  for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
    const req = createHeartbeatRequest(VALID_TOKEN, method);
    const res = await handleDeviceHeartbeat(req);
    assert.strictEqual(res.status, 405, `Expected 405 for ${method}`);
    const json = await res.json();
    assert.match(json.error, /Method not allowed/i);
  }
});

// --- Authentication tests ---

test('heartbeat: rejects missing Authorization header with 401', async () => {
  const req = new Request('https://test.supabase.co/functions/v1/device-heartbeat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' }
  });
  const res = await handleDeviceHeartbeat(req);
  assert.strictEqual(res.status, 401);
  const json = await res.json();
  assert.match(json.error, /unauthorized/i);
});

test('heartbeat: rejects non-Bearer Authorization with 401', async () => {
  const req = new Request('https://test.supabase.co/functions/v1/device-heartbeat', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Basic credentials'
    }
  });
  const res = await handleDeviceHeartbeat(req);
  assert.strictEqual(res.status, 401);
});

test('heartbeat: rejects invalid token formats with 401', async () => {
  const invalidTokens = [
    'short',
    'UPPERCASE_NOT_HEX_64_CHARS_ABCDEFGH1234567890ABCDEFGH1234567890XXXX',
    'g1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2', // 'g' is not hex
    '',
    'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6', // 32 chars, too short
    'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2aa' // 66 chars, too long
  ];

  for (const token of invalidTokens) {
    const req = createHeartbeatRequest(token);
    const res = await handleDeviceHeartbeat(req);
    assert.strictEqual(res.status, 401, `Expected 401 for token: "${token}"`);
  }
});

test('heartbeat: rejects unknown device token with 401', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    selectResult: { data: null, error: null }
  });

  const req = createHeartbeatRequest(VALID_TOKEN);
  const res = await handleDeviceHeartbeat(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 401);
  const json = await res.json();
  assert.match(json.error, /device not found/i);
});

// --- Device status tests ---

test('heartbeat: rejects revoked device with 403', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    selectResult: {
      data: {
        user_id: VALID_USER_ID,
        device_id: VALID_DEVICE_ID,
        status: 'revoked'
      },
      error: null
    }
  });

  const req = createHeartbeatRequest(VALID_TOKEN);
  const res = await handleDeviceHeartbeat(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 403);
  const json = await res.json();
  assert.match(json.error, /not active/i);
});

test('heartbeat: rejects pending device with 403', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    selectResult: {
      data: {
        user_id: VALID_USER_ID,
        device_id: VALID_DEVICE_ID,
        status: 'pending'
      },
      error: null
    }
  });

  const req = createHeartbeatRequest(VALID_TOKEN);
  const res = await handleDeviceHeartbeat(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 403);
  const json = await res.json();
  assert.match(json.error, /not active/i);
});

// --- Successful heartbeat ---

test('heartbeat: successful heartbeat updates last_seen_at and returns ok', async () => {
  const mockAdmin = createMockSupabaseAdmin();

  const req = createHeartbeatRequest(VALID_TOKEN);
  const res = await handleDeviceHeartbeat(req, { supabaseAdmin: mockAdmin });

  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('Cache-Control'), 'no-store');

  const json = await res.json();
  assert.strictEqual(json.ok, true);
  assert.strictEqual(json.device_id, VALID_DEVICE_ID);

  // Verify the correct table was queried with the hashed token
  assert.strictEqual(mockAdmin.calls.selectCalls.length, 1);
  const selectCall = mockAdmin.calls.selectCalls[0];
  assert.strictEqual(selectCall.table, 'rj_devices');
  assert.strictEqual(selectCall.columns, 'user_id, device_id, status, desired_auto_record, auto_record_enabled');

  const expectedHash = await hashToken(VALID_TOKEN);
  assert.strictEqual(selectCall.eqs['device_token_hash'], expectedHash);

  // Verify update was called on the authenticated device's user_id
  assert.strictEqual(mockAdmin.calls.updateCalls.length, 1);
  const updateCall = mockAdmin.calls.updateCalls[0];
  assert.strictEqual(updateCall.table, 'rj_devices');
  assert.strictEqual(updateCall.eqs['user_id'], VALID_USER_ID);
  assert.ok(updateCall.data.last_seen_at, 'last_seen_at must be set');
});

test('heartbeat: token is hashed with SHA-256, raw token is never sent to database', async () => {
  const mockAdmin = createMockSupabaseAdmin();

  const req = createHeartbeatRequest(VALID_TOKEN);
  await handleDeviceHeartbeat(req, { supabaseAdmin: mockAdmin });

  const selectCall = mockAdmin.calls.selectCalls[0];
  const queriedHash = selectCall.eqs['device_token_hash'];

  // The hash must NOT be the raw token
  assert.notStrictEqual(queriedHash, VALID_TOKEN);

  // The hash must match SHA-256 of the raw token
  const expectedHash = await hashToken(VALID_TOKEN);
  assert.strictEqual(queriedHash, expectedHash);
});

// --- Error handling ---

test('heartbeat: database select failure returns 500', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    selectResult: { data: null, error: { message: 'connection timeout' } }
  });

  const req = createHeartbeatRequest(VALID_TOKEN);
  const res = await handleDeviceHeartbeat(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 500);
  const json = await res.json();
  assert.match(json.error, /internal server error/i);
});

test('heartbeat: database update failure returns 500', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    updateResult: { error: { message: 'write failure' } }
  });

  const req = createHeartbeatRequest(VALID_TOKEN);
  const res = await handleDeviceHeartbeat(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 500);
  const json = await res.json();
  assert.match(json.error, /failed to update heartbeat/i);
});

// --- Security: no sensitive data exposure ---

test('heartbeat: no sensitive credentials appear in source code or error responses', async () => {
  const handlerSource = await readFile(
    new URL('../../supabase/functions/device-heartbeat/handler.js', import.meta.url),
    'utf8'
  );

  // No console.log leaking tokens, hashes, or keys
  assert.doesNotMatch(handlerSource, /console\.log\([^)]*token/i);
  assert.doesNotMatch(handlerSource, /console\.log\([^)]*hash/i);
  assert.doesNotMatch(handlerSource, /console\.log\([^)]*key/i);
  assert.doesNotMatch(handlerSource, /console\.log\([^)]*secret/i);
  assert.doesNotMatch(handlerSource, /console\.log\([^)]*auth/i);

  // Error responses for unknown device do not leak the hash
  const mockAdmin = createMockSupabaseAdmin({
    selectResult: { data: null, error: null }
  });
  const req = createHeartbeatRequest(VALID_TOKEN);
  const res = await handleDeviceHeartbeat(req, { supabaseAdmin: mockAdmin });
  const json = await res.json();
  const responseText = JSON.stringify(json);

  const tokenHash = await hashToken(VALID_TOKEN);
  assert.ok(!responseText.includes(VALID_TOKEN), 'Raw token must not appear in response');
  assert.ok(!responseText.includes(tokenHash), 'Token hash must not appear in response');
});

// --- Automatic Recording Setting in Heartbeat ---

test('heartbeat: device reports auto_record setting and updates database', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    selectResult: {
      data: {
        user_id: VALID_USER_ID,
        device_id: VALID_DEVICE_ID,
        status: 'active',
        auto_record_enabled: true,
        desired_auto_record: null
      },
      error: null
    }
  });

  const req = createHeartbeatRequest(VALID_TOKEN, 'POST', { auto_record: false });
  const res = await handleDeviceHeartbeat(req, { supabaseAdmin: mockAdmin });

  assert.strictEqual(res.status, 200);
  const json = await res.json();
  assert.strictEqual(json.ok, true);
  assert.strictEqual(json.device_id, VALID_DEVICE_ID);
  assert.strictEqual(json.auto_record_enabled, false);

  const updateCall = mockAdmin.calls.updateCalls[0];
  assert.strictEqual(updateCall.data.auto_record_enabled, false);
});

test('heartbeat: responds with set_auto_record when desired differs from reported', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    selectResult: {
      data: {
        user_id: VALID_USER_ID,
        device_id: VALID_DEVICE_ID,
        status: 'active',
        auto_record_enabled: true,
        desired_auto_record: false
      },
      error: null
    }
  });

  const req = createHeartbeatRequest(VALID_TOKEN, 'POST', { auto_record: true });
  const res = await handleDeviceHeartbeat(req, { supabaseAdmin: mockAdmin });

  assert.strictEqual(res.status, 200);
  const json = await res.json();
  assert.strictEqual(json.ok, true);
  assert.strictEqual(json.set_auto_record, false);
});

test('heartbeat: clears desired_auto_record when device reported setting matches desired', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    selectResult: {
      data: {
        user_id: VALID_USER_ID,
        device_id: VALID_DEVICE_ID,
        status: 'active',
        auto_record_enabled: true,
        desired_auto_record: false
      },
      error: null
    }
  });

  const req = createHeartbeatRequest(VALID_TOKEN, 'POST', { auto_record: false });
  const res = await handleDeviceHeartbeat(req, { supabaseAdmin: mockAdmin });

  assert.strictEqual(res.status, 200);
  const json = await res.json();
  assert.strictEqual(json.ok, true);
  assert.strictEqual(json.auto_record_enabled, false);
  assert.strictEqual(json.set_auto_record, undefined);

  const updateCall = mockAdmin.calls.updateCalls[0];
  assert.strictEqual(updateCall.data.auto_record_enabled, false);
  assert.strictEqual(updateCall.data.desired_auto_record, null);
});

test('heartbeat: fallback query used when desired_auto_record / auto_record_enabled columns do not exist in DB', async () => {
  let selectCount = 0;
  const mockAdmin = createMockSupabaseAdmin({
    selectHandler: ({ columns }) => {
      selectCount++;
      if (columns.includes('desired_auto_record')) {
        return { data: null, error: { message: 'column desired_auto_record does not exist' } };
      }
      return {
        data: {
          user_id: VALID_USER_ID,
          device_id: VALID_DEVICE_ID,
          status: 'active'
        },
        error: null
      };
    }
  });

  const req = createHeartbeatRequest(VALID_TOKEN, 'POST', { auto_record: true });
  const res = await handleDeviceHeartbeat(req, { supabaseAdmin: mockAdmin });

  assert.strictEqual(res.status, 200);
  const json = await res.json();
  assert.strictEqual(json.ok, true);
  assert.strictEqual(json.device_id, VALID_DEVICE_ID);
  assert.strictEqual(selectCount, 2);
  const updateCall = mockAdmin.calls.updateCalls[0];
  assert.ok(updateCall.data.last_seen_at);
  assert.strictEqual(updateCall.data.auto_record_enabled, undefined);
});
