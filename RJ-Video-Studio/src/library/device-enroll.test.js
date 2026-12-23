import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  handleDeviceEnroll,
  isValidMacAddress,
  isValidDeviceId,
  isValidSetupSecret,
  generateDeviceToken,
  hashSecret
} from '../../supabase/functions/device-enroll/handler.js';

const VALID_SECRET = 'aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bDfH1';
const VALID_MAC = '02:00:00:00:00:0A';
const VALID_DEVICE_ID = 'RJ-Device-01';

function createMockSupabaseAdmin(options = {}) {
  const {
    rpcResult = {
      data: {
        success: true,
        owner_id: 'owner-uuid-1234',
        device_id: VALID_DEVICE_ID,
        mac_address: VALID_MAC,
        status: 'active'
      },
      error: null
    },
    rpcHandler = null
  } = options;

  const calls = {
    rpcCalls: []
  };

  return {
    calls,
    rpc: async (fnName, params) => {
      calls.rpcCalls.push({ fnName, params });
      if (rpcHandler) {
        return rpcHandler(fnName, params);
      }
      return rpcResult;
    }
  };
}

function createEnrollRequest(body, headers = {}) {
  const defaultHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${VALID_SECRET}`,
    ...headers
  };

  return new Request('https://test.supabase.co/functions/v1/device-enroll', {
    method: 'POST',
    headers: defaultHeaders,
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
}

test('handles OPTIONS request with CORS headers', async () => {
  const req = new Request('https://test.supabase.co/functions/v1/device-enroll', {
    method: 'OPTIONS'
  });
  const res = await handleDeviceEnroll(req);
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), '*');
});

test('rejects non-POST methods with 405', async () => {
  for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
    const req = new Request('https://test.supabase.co/functions/v1/device-enroll', {
      method,
      headers: { Authorization: `Bearer ${VALID_SECRET}` }
    });
    const res = await handleDeviceEnroll(req);
    assert.strictEqual(res.status, 405);
    const json = await res.json();
    assert.match(json.error, /Method not allowed/i);
  }
});

test('rejects missing or malformed Authorization header with 401', async () => {
  const reqNoAuth = new Request('https://test.supabase.co/functions/v1/device-enroll', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mac: VALID_MAC, device_id: VALID_DEVICE_ID })
  });
  const resNoAuth = await handleDeviceEnroll(reqNoAuth);
  assert.strictEqual(resNoAuth.status, 401);
  const jsonNoAuth = await resNoAuth.json();
  assert.match(jsonNoAuth.error, /unauthorized/i);

  const reqBadAuth = createEnrollRequest({ mac: VALID_MAC, device_id: VALID_DEVICE_ID }, {
    Authorization: 'Basic credentials'
  });
  const resBadAuth = await handleDeviceEnroll(reqBadAuth);
  assert.strictEqual(resBadAuth.status, 401);
});

test('rejects invalid setup secret format with 401', async () => {
  const invalidSecrets = [
    'shortSecret',
    'thisSecretIsWayTooLongToBeValid1234567890',
    'contains-invalid-chars!@#$%^&*()',
    '31charslongsecret1234567890abcd',
    '33charslongsecret1234567890abcdef',
    ''
  ];

  for (const secret of invalidSecrets) {
    const req = createEnrollRequest({ mac: VALID_MAC, device_id: VALID_DEVICE_ID }, {
      Authorization: `Bearer ${secret}`
    });
    const res = await handleDeviceEnroll(req);
    assert.strictEqual(res.status, 401, `Expected 401 for secret: "${secret}"`);
    const json = await res.json();
    assert.match(json.error, /unauthorized/i);
  }
});

test('rejects invalid JSON or malformed body with 400', async () => {
  const reqBadJson = new Request('https://test.supabase.co/functions/v1/device-enroll', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${VALID_SECRET}`
    },
    body: '{"mac": invalid json'
  });
  const resBadJson = await handleDeviceEnroll(reqBadJson);
  assert.strictEqual(resBadJson.status, 400);

  const reqArrayBody = createEnrollRequest([1, 2, 3]);
  const resArrayBody = await handleDeviceEnroll(reqArrayBody);
  assert.strictEqual(resArrayBody.status, 400);
});

test('rejects payloads containing user_id or owner_id with 400', async () => {
  const forbiddenPayloads = [
    { mac: VALID_MAC, device_id: VALID_DEVICE_ID, user_id: 'some-uuid' },
    { mac: VALID_MAC, device_id: VALID_DEVICE_ID, owner_id: 'some-uuid' },
    { mac: VALID_MAC, device_id: VALID_DEVICE_ID, userId: 'some-uuid' },
    { mac: VALID_MAC, device_id: VALID_DEVICE_ID, ownerId: 'some-uuid' }
  ];

  for (const body of forbiddenPayloads) {
    const req = createEnrollRequest(body);
    const res = await handleDeviceEnroll(req);
    assert.strictEqual(res.status, 400);
    const json = await res.json();
    assert.match(json.error, /must not be provided/i);
  }
});

test('rejects setup secret mismatch between Authorization header and body with 401', async () => {
  const req = createEnrollRequest({
    mac: VALID_MAC,
    device_id: VALID_DEVICE_ID,
    setup_secret: 'differentSecret1234567890abcdef'
  });
  const res = await handleDeviceEnroll(req);
  assert.strictEqual(res.status, 401);
  const json = await res.json();
  assert.match(json.error, /mismatch/i);
});

test('accepts matching setup_secret in body or Authorization header alone', async () => {
  const mockAdmin = createMockSupabaseAdmin();

  // Header alone
  const req1 = createEnrollRequest({ mac: VALID_MAC, device_id: VALID_DEVICE_ID });
  const res1 = await handleDeviceEnroll(req1, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res1.status, 200);

  // Both matching
  const req2 = createEnrollRequest({
    mac: VALID_MAC,
    device_id: VALID_DEVICE_ID,
    setup_secret: VALID_SECRET
  });
  const res2 = await handleDeviceEnroll(req2, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res2.status, 200);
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
    const req = createEnrollRequest({ mac, device_id: VALID_DEVICE_ID });
    const res = await handleDeviceEnroll(req, { supabaseAdmin: mockAdmin });
    assert.strictEqual(res.status, 400, `Expected 400 for MAC: ${mac}`);
    const json = await res.json();
    assert.match(json.error, /invalid mac address/i);
  }
});

test('rejects invalid device_id with 400', async () => {
  const mockAdmin = createMockSupabaseAdmin();
  const invalidDeviceIds = [
    '',
    '   ',
    'Device with spaces',
    'Device@Special#Chars!',
    'a'.repeat(65),
    null,
    {}
  ];

  for (const deviceId of invalidDeviceIds) {
    const req = createEnrollRequest({ mac: VALID_MAC, device_id: deviceId });
    const res = await handleDeviceEnroll(req, { supabaseAdmin: mockAdmin });
    assert.strictEqual(res.status, 400, `Expected 400 for device_id: ${deviceId}`);
    const json = await res.json();
    assert.match(json.error, /invalid device_id/i);
  }
});

test('expired claim returns generic 401', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    rpcResult: {
      data: null,
      error: { message: 'CLAIM_EXPIRED' }
    }
  });

  const req = createEnrollRequest({ mac: VALID_MAC, device_id: VALID_DEVICE_ID });
  const res = await handleDeviceEnroll(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 401);
  const json = await res.json();
  assert.strictEqual(json.error, 'Invalid or expired setup credentials');
});

test('incorrect secret hash returns generic 401', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    rpcResult: {
      data: null,
      error: { message: 'INVALID_SECRET' }
    }
  });

  const req = createEnrollRequest({ mac: VALID_MAC, device_id: VALID_DEVICE_ID });
  const res = await handleDeviceEnroll(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 401);
  const json = await res.json();
  assert.strictEqual(json.error, 'Invalid or expired setup credentials');
});

test('non-existent claim returns generic 401', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    rpcResult: {
      data: null,
      error: { message: 'CLAIM_NOT_FOUND' }
    }
  });

  const req = createEnrollRequest({ mac: VALID_MAC, device_id: VALID_DEVICE_ID });
  const res = await handleDeviceEnroll(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 401);
  const json = await res.json();
  assert.strictEqual(json.error, 'Invalid or expired setup credentials');
});

test('device ID mismatch returns generic 401', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    rpcResult: {
      data: null,
      error: { message: 'DEVICE_ID_MISMATCH' }
    }
  });

  const req = createEnrollRequest({ mac: VALID_MAC, device_id: 'Wrong-Device' });
  const res = await handleDeviceEnroll(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 401);
  const json = await res.json();
  assert.strictEqual(json.error, 'Invalid or expired setup credentials');
});

test('successful enrollment returns raw token, device_id, mac_address, active status', async () => {
  const mockAdmin = createMockSupabaseAdmin();
  const req = createEnrollRequest({ mac: VALID_MAC, device_id: VALID_DEVICE_ID });
  const res = await handleDeviceEnroll(req, { supabaseAdmin: mockAdmin });

  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('Cache-Control'), 'no-store');

  const json = await res.json();
  assert.strictEqual(typeof json.device_token, 'string');
  assert.strictEqual(json.device_token.length, 64, 'Token must be 64-char hex string (32 bytes)');
  assert.match(json.device_token, /^[0-9a-f]{64}$/);
  assert.strictEqual(json.device_id, VALID_DEVICE_ID);
  assert.strictEqual(json.mac_address, VALID_MAC);
  assert.strictEqual(json.status, 'active');
});

test('raw token is returned to device but only its SHA-256 hash is passed to RPC', async () => {
  const mockAdmin = createMockSupabaseAdmin();
  const req = createEnrollRequest({ mac: VALID_MAC, device_id: VALID_DEVICE_ID });
  const res = await handleDeviceEnroll(req, { supabaseAdmin: mockAdmin });

  assert.strictEqual(res.status, 200);
  const json = await res.json();
  const returnedRawToken = json.device_token;

  assert.strictEqual(mockAdmin.calls.rpcCalls.length, 1);
  const rpcCall = mockAdmin.calls.rpcCalls[0];
  assert.strictEqual(rpcCall.fnName, 'enroll_rj_device');

  // Check RPC params
  const { p_mac, p_device_id, p_setup_secret_hash, p_device_token_hash } = rpcCall.params;
  assert.strictEqual(p_mac, VALID_MAC);
  assert.strictEqual(p_device_id, VALID_DEVICE_ID);

  // Verify setup secret hash
  const expectedSecretHash = await hashSecret(VALID_SECRET);
  assert.strictEqual(p_setup_secret_hash, expectedSecretHash);

  // Verify that raw device token was NOT passed to RPC
  assert.notStrictEqual(p_device_token_hash, returnedRawToken);

  // Verify that the hash passed to RPC matches SHA-256 of the raw token
  const expectedTokenHash = await hashSecret(returnedRawToken);
  assert.strictEqual(p_device_token_hash, expectedTokenHash);
});

test('claim is consumed and reusing the same secret fails', async () => {
  let claimConsumed = false;

  const mockAdmin = {
    calls: { rpcCalls: [] },
    rpc: async (fnName, params) => {
      mockAdmin.calls.rpcCalls.push({ fnName, params });
      if (claimConsumed) {
        return { data: null, error: { message: 'CLAIM_NOT_FOUND' } };
      }
      claimConsumed = true;
      return {
        data: { success: true, owner_id: 'owner-uuid-1', status: 'active' },
        error: null
      };
    }
  };

  // First enrollment succeeds
  const req1 = createEnrollRequest({ mac: VALID_MAC, device_id: VALID_DEVICE_ID });
  const res1 = await handleDeviceEnroll(req1, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res1.status, 200);

  // Reusing the same secret fails with 401
  const req2 = createEnrollRequest({ mac: VALID_MAC, device_id: VALID_DEVICE_ID });
  const res2 = await handleDeviceEnroll(req2, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res2.status, 401);
  const json2 = await res2.json();
  assert.strictEqual(json2.error, 'Invalid or expired setup credentials');
});

test('concurrent enrollment cannot consume the same claim twice', async () => {
  let activeClaim = true;

  const mockAdmin = {
    calls: { rpcCalls: [] },
    rpc: async (fnName, params) => {
      mockAdmin.calls.rpcCalls.push({ fnName, params });
      // Simulate atomic row lock: only the first transaction gets the claim
      if (activeClaim) {
        activeClaim = false;
        return { data: { success: true }, error: null };
      } else {
        return { data: null, error: { message: 'CLAIM_NOT_FOUND' } };
      }
    }
  };

  const req1 = createEnrollRequest({ mac: VALID_MAC, device_id: VALID_DEVICE_ID });
  const req2 = createEnrollRequest({ mac: VALID_MAC, device_id: VALID_DEVICE_ID });

  const [res1, res2] = await Promise.all([
    handleDeviceEnroll(req1, { supabaseAdmin: mockAdmin }),
    handleDeviceEnroll(req2, { supabaseAdmin: mockAdmin })
  ]);

  const statuses = [res1.status, res2.status].sort();
  assert.deepStrictEqual(statuses, [200, 401], 'Exactly one concurrent call succeeds with 200, the other fails with 401');
});

test('MAC already registered returns 409 Conflict', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    rpcResult: {
      data: null,
      error: { message: 'DEVICE_ALREADY_REGISTERED' }
    }
  });

  const req = createEnrollRequest({ mac: VALID_MAC, device_id: VALID_DEVICE_ID });
  const res = await handleDeviceEnroll(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 409);
  const json = await res.json();
  assert.match(json.error, /already registered/i);
});

test('database failure does not leave a partially registered device and returns 500', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    rpcResult: {
      data: null,
      error: { message: 'connection failure to database cluster' }
    }
  });

  const req = createEnrollRequest({ mac: VALID_MAC, device_id: VALID_DEVICE_ID });
  const res = await handleDeviceEnroll(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 500);
  const json = await res.json();
  assert.match(json.error, /failed to enroll device/i);
});

test('no sensitive credentials appear in logs or error responses', async () => {
  const handlerSource = await readFile(
    new URL('../../supabase/functions/device-enroll/handler.js', import.meta.url),
    'utf8'
  );

  // Check no console.log leaking secrets, tokens, hashes, or keys
  assert.doesNotMatch(handlerSource, /console\.log\([^)]*secret/i);
  assert.doesNotMatch(handlerSource, /console\.log\([^)]*hash/i);
  assert.doesNotMatch(handlerSource, /console\.log\([^)]*token/i);
  assert.doesNotMatch(handlerSource, /console\.log\([^)]*key/i);
  assert.doesNotMatch(handlerSource, /console\.log\([^)]*auth/i);

  // Check error response content
  const mockAdmin = createMockSupabaseAdmin({
    rpcResult: {
      data: null,
      error: { message: 'CLAIM_EXPIRED' }
    }
  });

  const req = createEnrollRequest({ mac: VALID_MAC, device_id: VALID_DEVICE_ID });
  const res = await handleDeviceEnroll(req, { supabaseAdmin: mockAdmin });
  const json = await res.json();

  // Does not leak any parameters or database details
  assert.strictEqual(json.error, 'Invalid or expired setup credentials');
  assert.strictEqual(json.device_token, undefined);
  assert.strictEqual(json.mac, undefined);
  assert.strictEqual(json.setup_secret, undefined);
});

test('generateDeviceToken produces 32 cryptographically secure random bytes (64 hex chars)', () => {
  const token1 = generateDeviceToken();
  const token2 = generateDeviceToken();

  assert.strictEqual(token1.length, 64);
  assert.strictEqual(token2.length, 64);
  assert.match(token1, /^[0-9a-f]{64}$/);
  assert.match(token2, /^[0-9a-f]{64}$/);
  assert.notStrictEqual(token1, token2, 'Consecutive tokens must be distinct');
});

test('first enrollment when no device row exists succeeds with 200', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    rpcResult: {
      data: {
        success: true,
        owner_id: 'new-owner-uuid',
        device_id: VALID_DEVICE_ID,
        mac_address: VALID_MAC,
        status: 'active'
      },
      error: null
    }
  });

  const req = createEnrollRequest({ mac: VALID_MAC, device_id: VALID_DEVICE_ID });
  const res = await handleDeviceEnroll(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 200);
  const json = await res.json();
  assert.strictEqual(json.status, 'active');
  assert.strictEqual(json.mac_address, VALID_MAC);
  assert.strictEqual(json.device_id, VALID_DEVICE_ID);
  assert.ok(json.device_token);
});

test('legacy pending row with NULL MAC can be enrolled with 200', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    rpcResult: {
      data: {
        success: true,
        owner_id: 'legacy-owner-uuid',
        device_id: VALID_DEVICE_ID,
        mac_address: VALID_MAC,
        status: 'active'
      },
      error: null
    }
  });

  const req = createEnrollRequest({ mac: VALID_MAC, device_id: VALID_DEVICE_ID });
  const res = await handleDeviceEnroll(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 200);
  const json = await res.json();
  assert.strictEqual(json.status, 'active');
  assert.ok(json.device_token);
});

test('existing active device is rejected with 409 without replacement', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    rpcResult: {
      data: null,
      error: { message: 'OWNER_ALREADY_HAS_ACTIVE_DEVICE' }
    }
  });

  const req = createEnrollRequest({ mac: VALID_MAC, device_id: VALID_DEVICE_ID });
  const res = await handleDeviceEnroll(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 409);
  const json = await res.json();
  assert.strictEqual(json.error, 'Device or identifier already registered');
  assert.strictEqual(json.device_token, undefined);
});

test('existing revoked device is rejected with 409 and remains revoked', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    rpcResult: {
      data: null,
      error: { message: 'OWNER_DEVICE_REVOKED' }
    }
  });

  const req = createEnrollRequest({ mac: VALID_MAC, device_id: VALID_DEVICE_ID });
  const res = await handleDeviceEnroll(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 409);
  const json = await res.json();
  assert.strictEqual(json.error, 'Device or identifier already registered');
  assert.strictEqual(json.device_token, undefined);
});

test('existing pending row with a non-NULL MAC is rejected with 409', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    rpcResult: {
      data: null,
      error: { message: 'OWNER_ALREADY_HAS_REGISTERED_DEVICE' }
    }
  });

  const req = createEnrollRequest({ mac: VALID_MAC, device_id: VALID_DEVICE_ID });
  const res = await handleDeviceEnroll(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 409);
  const json = await res.json();
  assert.strictEqual(json.error, 'Device or identifier already registered');
  assert.strictEqual(json.device_token, undefined);
});

test('another owner MAC remains protected with 409', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    rpcResult: {
      data: null,
      error: { message: 'DEVICE_ALREADY_REGISTERED' }
    }
  });

  const req = createEnrollRequest({ mac: VALID_MAC, device_id: VALID_DEVICE_ID });
  const res = await handleDeviceEnroll(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 409);
  const json = await res.json();
  assert.strictEqual(json.error, 'Device or identifier already registered');
  assert.strictEqual(json.device_token, undefined);
});
