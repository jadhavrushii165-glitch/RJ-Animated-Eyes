import test from 'node:test';
import assert from 'node:assert/strict';
import {
  handleMarkersAuth,
  constantTimeCompare,
  parseJwtPayload,
  corsHeaders,
  CANONICAL_UUID_REGEX
} from '../../supabase/functions/markers-auth/handler.js';
import {
  unlockMarkers,
  lockMarkers,
  getMarkersAuthStatus,
  signOutCloudAccount
} from './supabase-cloud.js';

// Test constants
const TEST_USER_ID = 'b2c3d4e5-0000-0000-0000-000000000001';
const TEST_USER_ID_B = 'b2c3d4e5-0000-0000-0000-000000000002';
const TEST_SESSION_ID_A = 'a1b2c3d4-1111-1111-1111-111111111111';
const TEST_SESSION_ID_B = 'a1b2c3d4-2222-2222-2222-222222222222';
const TEST_PASSWORD = 'TestSecret@Password123';

function createMockJwt(sub = TEST_USER_ID, sessionId = TEST_SESSION_ID_A) {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      sub,
      session_id: sessionId,
      email: 'owner@example.com',
      role: 'authenticated',
      exp: Math.floor(Date.now() / 1000) + 3600
    })
  ).toString('base64url');
  const signature = 'mock_signature_bytes';
  return `${header}.${payload}.${signature}`;
}

function createMockSupabaseAdmin(options = {}) {
  const {
    user = { id: TEST_USER_ID, email: 'owner@example.com' },
    authError = null,
    lockoutState = { locked_out: false, locked_until: null },
    initialAttempts = 0,
    initialSessions = new Map() // sessionId -> { user_id, expires_at }
  } = options;

  let failedCount = initialAttempts;
  let lockedUntil = lockoutState.locked_until;
  const sessions = new Map(initialSessions);

  const rpcCalls = [];

  return {
    sessions,
    rpcCalls,
    auth: {
      getUser: async (token) => {
        if (authError) return { data: { user: null }, error: authError };
        return { data: { user }, error: null };
      }
    },
    rpc: async (funcName, args) => {
      rpcCalls.push({ funcName, args });

      if (funcName === 'check_markers_lockout') {
        const isLocked = lockedUntil && new Date(lockedUntil).getTime() > Date.now();
        return {
          data: {
            locked_out: Boolean(isLocked),
            locked_until: isLocked ? lockedUntil : null
          },
          error: null
        };
      }

      if (funcName === 'record_markers_auth_attempt') {
        const { p_user_id, p_session_id, p_is_valid } = args;

        // Check if currently locked out
        if (lockedUntil && new Date(lockedUntil).getTime() > Date.now()) {
          return {
            data: { ok: false, error: 'LOCKED_OUT', locked_until: lockedUntil },
            error: null
          };
        }

        if (!p_is_valid) {
          failedCount++;
          if (failedCount >= 5) {
            lockedUntil = new Date(Date.now() + 15 * 60 * 1000).toISOString();
            return {
              data: {
                ok: false,
                error: 'TOO_MANY_FAILED_ATTEMPTS',
                attempts_remaining: 0,
                locked_until: lockedUntil
              },
              error: null
            };
          }
          return {
            data: {
              ok: false,
              error: 'INVALID_PASSWORD',
              attempts_remaining: 5 - failedCount
            },
            error: null
          };
        }

        // Success
        failedCount = 0;
        lockedUntil = null;
        const expiresAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
        sessions.set(p_session_id, { user_id: p_user_id, expires_at: expiresAt });

        return {
          data: { ok: true, expires_at: expiresAt },
          error: null
        };
      }

      if (funcName === 'revoke_markers_session') {
        const { p_session_id } = args;
        sessions.delete(p_session_id);
        return { data: { ok: true, locked: true }, error: null };
      }

      if (funcName === 'get_markers_session_status') {
        const { p_user_id, p_session_id } = args;
        const grant = sessions.get(p_session_id);
        const isUnlocked = grant && grant.user_id === p_user_id && new Date(grant.expires_at).getTime() > Date.now();
        const isLocked = lockedUntil && new Date(lockedUntil).getTime() > Date.now();

        return {
          data: {
            unlocked: Boolean(isUnlocked),
            expires_at: isUnlocked ? grant.expires_at : null,
            locked_out: Boolean(isLocked),
            locked_until: isLocked ? lockedUntil : null
          },
          error: null
        };
      }

      return { data: null, error: new Error(`Unknown RPC ${funcName}`) };
    }
  };
}

// ---------------------------------------------------------------------------
// 1. Constant-time comparison tests
// ---------------------------------------------------------------------------
test('constantTimeCompare: returns true for identical strings', async () => {
  const match = await constantTimeCompare('Secret123!', 'Secret123!');
  assert.equal(match, true);
});

test('constantTimeCompare: returns false for differing strings of equal length', async () => {
  const match = await constantTimeCompare('Secret123A', 'Secret123B');
  assert.equal(match, false);
});

test('constantTimeCompare: returns false for strings of unequal length', async () => {
  const match = await constantTimeCompare('Short', 'A_Much_Longer_Password_String');
  assert.equal(match, false);
});

test('constantTimeCompare: returns false for non-string / null inputs', async () => {
  assert.equal(await constantTimeCompare(null, 'secret'), false);
  assert.equal(await constantTimeCompare('secret', undefined), false);
  assert.equal(await constantTimeCompare(12345, '12345'), false);
});

// ---------------------------------------------------------------------------
// 2. JWT parser tests
// ---------------------------------------------------------------------------
test('parseJwtPayload: parses valid 3-part JWT and extracts claims', () => {
  const token = createMockJwt(TEST_USER_ID, TEST_SESSION_ID_A);
  const payload = parseJwtPayload(token);
  assert.equal(payload?.sub, TEST_USER_ID);
  assert.equal(payload?.session_id, TEST_SESSION_ID_A);
});

test('parseJwtPayload: returns null for invalid tokens', () => {
  assert.equal(parseJwtPayload('invalid.token'), null);
  assert.equal(parseJwtPayload(''), null);
  assert.equal(parseJwtPayload(null), null);
  assert.equal(parseJwtPayload('a.b.c.d'), null);
});

// ---------------------------------------------------------------------------
// 2.1 Canonical UUID regex & malformed session tests
// ---------------------------------------------------------------------------
test('CANONICAL_UUID_REGEX: accepts valid 8-4-4-4-12 canonical UUIDs (lowercase and uppercase)', () => {
  assert.equal(CANONICAL_UUID_REGEX.test('a1b2c3d4-1111-2222-3333-444455556666'), true);
  assert.equal(CANONICAL_UUID_REGEX.test('A1B2C3D4-E5F6-7890-ABCD-EF1234567890'), true);
  assert.equal(CANONICAL_UUID_REGEX.test(TEST_SESSION_ID_A), true);
  assert.equal(CANONICAL_UUID_REGEX.test(TEST_SESSION_ID_B), true);
});

test('CANONICAL_UUID_REGEX: rejects incorrectly positioned hyphens', () => {
  assert.equal(CANONICAL_UUID_REGEX.test('a1b2c3d41111-2222-3333-444455556666'), false); // missing 1st hyphen
  assert.equal(CANONICAL_UUID_REGEX.test('a1b2c3d4-11112222-3333-444455556666'), false); // missing 2nd hyphen
  assert.equal(CANONICAL_UUID_REGEX.test('a1b2-c3d4-1111-2222-3333444455556666'), false); // shifted hyphens
  assert.equal(CANONICAL_UUID_REGEX.test('--a1b2c3d4-1111-2222-3333-4444555566'), false); // leading hyphens
  assert.equal(CANONICAL_UUID_REGEX.test('a1b2c3d4-1111-2222-3333-4444555566--'), false); // trailing hyphens
});

test('CANONICAL_UUID_REGEX: rejects invalid non-hex characters, spaces, and punctuation', () => {
  assert.equal(CANONICAL_UUID_REGEX.test('a1b2c3d4-1111-2222-3333-44445555666g'), false); // non-hex 'g'
  assert.equal(CANONICAL_UUID_REGEX.test('a1b2c3d4-1111-2222-3333-44445555666z'), false); // non-hex 'z'
  assert.equal(CANONICAL_UUID_REGEX.test('a1b2c3d4-1111-2222-3333-44445555666!'), false); // punctuation '!'
  assert.equal(CANONICAL_UUID_REGEX.test('a1b2c3d4-1111-2222-3333-4444 5555666'), false); // space
  assert.equal(CANONICAL_UUID_REGEX.test('a1b2c3d4-1111-2222-3333-44445555666\n'), false); // newline
  assert.equal(CANONICAL_UUID_REGEX.test('{a1b2c3d4-1111-2222-3333-444455556666}'), false); // braces
});

test('CANONICAL_UUID_REGEX: rejects incorrect lengths (truncated, oversized, empty)', () => {
  assert.equal(CANONICAL_UUID_REGEX.test('a1b2c3d4-1111-2222-3333-44445555666'), false); // 35 chars
  assert.equal(CANONICAL_UUID_REGEX.test('a1b2c3d4-1111-2222-3333-4444555566666'), false); // 37 chars
  assert.equal(CANONICAL_UUID_REGEX.test(''), false);
  assert.equal(CANONICAL_UUID_REGEX.test('a1b2c3d4'), false);
});

test('handleMarkersAuth: rejects token with malformed session_id (bad hyphens, non-hex, bad length) with 401', async () => {
  const mockAdmin = createMockSupabaseAdmin();

  const malformedSessions = [
    'a1b2c3d41111-2222-3333-444455556666', // bad hyphens
    'a1b2c3d4-1111-2222-3333-44445555666g', // non-hex character
    'a1b2c3d4-1111-2222-3333-44445555666',  // truncated (35 chars)
    'a1b2c3d4-1111-2222-3333-4444555566666', // oversized (37 chars)
    'not-a-valid-uuid-at-all-000000000000'
  ];

  for (const badSessionId of malformedSessions) {
    const token = createMockJwt(TEST_USER_ID, badSessionId);
    const req = new Request('http://localhost/markers-auth', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ action: 'status' })
    });
    const res = await handleMarkersAuth(req, { supabaseAdmin: mockAdmin });
    assert.equal(res.status, 401, `Expected 401 for malformed session_id: ${badSessionId}`);
    const data = await res.json();
    assert.match(data.error, /session_id claim missing/i);
  }
});

// ---------------------------------------------------------------------------
// 3. Edge Function markers-auth tests
// ---------------------------------------------------------------------------
test('handleMarkersAuth: handles OPTIONS CORS pre-flight', async () => {
  const req = new Request('http://localhost/markers-auth', { method: 'OPTIONS' });
  const res = await handleMarkersAuth(req);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
});

test('handleMarkersAuth: rejects non-POST methods with 405', async () => {
  const req = new Request('http://localhost/markers-auth', { method: 'GET' });
  const res = await handleMarkersAuth(req);
  assert.equal(res.status, 405);
});

test('handleMarkersAuth: rejects missing or invalid Authorization header with 401', async () => {
  const req1 = new Request('http://localhost/markers-auth', { method: 'POST' });
  const res1 = await handleMarkersAuth(req1);
  assert.equal(res1.status, 401);

  const req2 = new Request('http://localhost/markers-auth', {
    method: 'POST',
    headers: { Authorization: 'Basic user:pass' }
  });
  const res2 = await handleMarkersAuth(req2);
  assert.equal(res2.status, 401);
});

test('handleMarkersAuth: rejects invalid or expired owner token with 401', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    authError: new Error('Token expired')
  });
  const req = new Request('http://localhost/markers-auth', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${createMockJwt()}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ action: 'status' })
  });
  const res = await handleMarkersAuth(req, { supabaseAdmin: mockAdmin });
  assert.equal(res.status, 401);
});

test('handleMarkersAuth: rejects token missing session_id claim with 401', async () => {
  const mockAdmin = createMockSupabaseAdmin();
  const tokenWithoutSession = Buffer.from(JSON.stringify({ alg: 'HS256' })).toString('base64url') +
    '.' + Buffer.from(JSON.stringify({ sub: TEST_USER_ID, email: 'owner@example.com' })).toString('base64url') +
    '.sig';

  const req = new Request('http://localhost/markers-auth', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tokenWithoutSession}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ action: 'status' })
  });
  const res = await handleMarkersAuth(req, { supabaseAdmin: mockAdmin });
  assert.equal(res.status, 401);
  const data = await res.json();
  assert.match(data.error, /session_id claim missing/i);
});

test('handleMarkersAuth: strictly ignores body-supplied user_id or session_id spoofing', async () => {
  const mockAdmin = createMockSupabaseAdmin();
  const token = createMockJwt(TEST_USER_ID, TEST_SESSION_ID_A);

  const req = new Request('http://localhost/markers-auth', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      action: 'unlock',
      password: TEST_PASSWORD,
      user_id: 'spoofed-user-id',
      session_id: 'spoofed-session-id'
    })
  });

  const res = await handleMarkersAuth(req, {
    supabaseAdmin: mockAdmin,
    expectedPassword: TEST_PASSWORD
  });
  assert.equal(res.status, 200);

  // Check RPC calls were made with authoritative token identities, not body identities
  const recordCall = mockAdmin.rpcCalls.find((c) => c.funcName === 'record_markers_auth_attempt');
  assert.equal(recordCall.args.p_user_id, TEST_USER_ID);
  assert.equal(recordCall.args.p_session_id, TEST_SESSION_ID_A);
});

test('handleMarkersAuth: records failed attempt and returns attempts remaining on wrong password', async () => {
  const mockAdmin = createMockSupabaseAdmin({ initialAttempts: 0 });
  const token = createMockJwt();

  const req = new Request('http://localhost/markers-auth', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ action: 'unlock', password: 'WrongPassword' })
  });

  const res = await handleMarkersAuth(req, {
    supabaseAdmin: mockAdmin,
    expectedPassword: TEST_PASSWORD
  });
  assert.equal(res.status, 401);
  const data = await res.json();
  assert.equal(data.ok, false);
  assert.equal(data.error, 'INVALID_PASSWORD');
  assert.equal(data.attempts_remaining, 4);
});

test('handleMarkersAuth: 5 consecutive failures triggers 15-minute lockout', async () => {
  const mockAdmin = createMockSupabaseAdmin({ initialAttempts: 4 });
  const token = createMockJwt();

  const req = new Request('http://localhost/markers-auth', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ action: 'unlock', password: 'WrongPassword' })
  });

  const res = await handleMarkersAuth(req, {
    supabaseAdmin: mockAdmin,
    expectedPassword: TEST_PASSWORD
  });
  assert.equal(res.status, 403);
  const data = await res.json();
  assert.equal(data.ok, false);
  assert.equal(data.error, 'TOO_MANY_FAILED_ATTEMPTS');
  assert.equal(data.attempts_remaining, 0);
  assert.ok(data.locked_until);
});

test('handleMarkersAuth: rejects attempts immediately while locked out', async () => {
  const lockedUntil = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const mockAdmin = createMockSupabaseAdmin({
    lockoutState: { locked_out: true, locked_until: lockedUntil }
  });
  const token = createMockJwt();

  const req = new Request('http://localhost/markers-auth', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ action: 'unlock', password: TEST_PASSWORD })
  });

  const res = await handleMarkersAuth(req, {
    supabaseAdmin: mockAdmin,
    expectedPassword: TEST_PASSWORD
  });
  assert.equal(res.status, 403);
  const data = await res.json();
  assert.equal(data.ok, false);
  assert.equal(data.error, 'LOCKED_OUT');
  assert.equal(data.locked_until, lockedUntil);
});

test('handleMarkersAuth: successful unlock issues session grant and resets attempts', async () => {
  const mockAdmin = createMockSupabaseAdmin({ initialAttempts: 3 });
  const token = createMockJwt(TEST_USER_ID, TEST_SESSION_ID_A);

  const req = new Request('http://localhost/markers-auth', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ action: 'unlock', password: TEST_PASSWORD })
  });

  const res = await handleMarkersAuth(req, {
    supabaseAdmin: mockAdmin,
    expectedPassword: TEST_PASSWORD
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.ok(data.expires_at);

  // Verify grant was saved in session table
  const grant = mockAdmin.sessions.get(TEST_SESSION_ID_A);
  assert.ok(grant);
  assert.equal(grant.user_id, TEST_USER_ID);
});

// ---------------------------------------------------------------------------
// 4. Session Isolation & Expiry Tests
// ---------------------------------------------------------------------------
test('Session Isolation: Unlocking Session A leaves Session B locked', async () => {
  const mockAdmin = createMockSupabaseAdmin();
  const tokenA = createMockJwt(TEST_USER_ID, TEST_SESSION_ID_A);
  const tokenB = createMockJwt(TEST_USER_ID, TEST_SESSION_ID_B);

  // 1. Unlock Session A
  const unlockReqA = new Request('http://localhost/markers-auth', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tokenA}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ action: 'unlock', password: TEST_PASSWORD })
  });
  const unlockResA = await handleMarkersAuth(unlockReqA, {
    supabaseAdmin: mockAdmin,
    expectedPassword: TEST_PASSWORD
  });
  assert.equal(unlockResA.status, 200);

  // 2. Query status with Session A -> unlocked
  const statusReqA = new Request('http://localhost/markers-auth', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tokenA}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ action: 'status' })
  });
  const statusResA = await handleMarkersAuth(statusReqA, { supabaseAdmin: mockAdmin });
  const statusDataA = await statusResA.json();
  assert.equal(statusDataA.unlocked, true);

  // 3. Query status with Session B -> still locked!
  const statusReqB = new Request('http://localhost/markers-auth', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tokenB}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ action: 'status' })
  });
  const statusResB = await handleMarkersAuth(statusReqB, { supabaseAdmin: mockAdmin });
  const statusDataB = await statusResB.json();
  assert.equal(statusDataB.unlocked, false);
});

test('Manual Lock: revokes the active session grant immediately', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    initialSessions: new Map([
      [TEST_SESSION_ID_A, { user_id: TEST_USER_ID, expires_at: new Date(Date.now() + 3600000).toISOString() }]
    ])
  });
  const tokenA = createMockJwt(TEST_USER_ID, TEST_SESSION_ID_A);

  // Lock request
  const lockReq = new Request('http://localhost/markers-auth', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tokenA}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ action: 'lock' })
  });
  const lockRes = await handleMarkersAuth(lockReq, { supabaseAdmin: mockAdmin });
  assert.equal(lockRes.status, 200);

  // Check grant removed
  assert.equal(mockAdmin.sessions.has(TEST_SESSION_ID_A), false);

  // Status now returns locked
  const statusReq = new Request('http://localhost/markers-auth', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tokenA}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ action: 'status' })
  });
  const statusRes = await handleMarkersAuth(statusReq, { supabaseAdmin: mockAdmin });
  const statusData = await statusRes.json();
  assert.equal(statusData.unlocked, false);
});

test('Automatic Expiry: grant past expires_at evaluates to locked', async () => {
  // Session grant expired 5 minutes ago
  const expiredTime = new Date(Date.now() - 5 * 60 * 1000).toISOString();
  const mockAdmin = createMockSupabaseAdmin({
    initialSessions: new Map([
      [TEST_SESSION_ID_A, { user_id: TEST_USER_ID, expires_at: expiredTime }]
    ])
  });
  const tokenA = createMockJwt(TEST_USER_ID, TEST_SESSION_ID_A);

  const statusReq = new Request('http://localhost/markers-auth', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tokenA}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ action: 'status' })
  });
  const statusRes = await handleMarkersAuth(statusReq, { supabaseAdmin: mockAdmin });
  const statusData = await statusRes.json();
  assert.equal(statusData.unlocked, false);
});

// ---------------------------------------------------------------------------
// 5. Client Portal API helpers tests
// ---------------------------------------------------------------------------
test('unlockMarkers: invokes markers-auth with password', async () => {
  const calls = [];
  const mockClient = {
    functions: {
      invoke: async (fn, opts) => {
        calls.push({ fn, opts });
        return { data: { ok: true, expires_at: '2026-11-23T14:00:00Z' }, error: null };
      }
    }
  };

  const res = await unlockMarkers('OwnerPass123', mockClient);
  assert.equal(res.ok, true);
  assert.equal(calls[0].fn, 'markers-auth');
  assert.equal(calls[0].opts.body.action, 'unlock');
  assert.equal(calls[0].opts.body.password, 'OwnerPass123');
});

test('lockMarkers: invokes markers-auth with lock action', async () => {
  const calls = [];
  const mockClient = {
    functions: {
      invoke: async (fn, opts) => {
        calls.push({ fn, opts });
        return { data: { ok: true, locked: true }, error: null };
      }
    }
  };

  const res = await lockMarkers(mockClient);
  assert.equal(res.ok, true);
  assert.equal(calls[0].fn, 'markers-auth');
  assert.equal(calls[0].opts.body.action, 'lock');
});

test('getMarkersAuthStatus: invokes markers-auth with status action', async () => {
  const calls = [];
  const mockClient = {
    functions: {
      invoke: async (fn, opts) => {
        calls.push({ fn, opts });
        return { data: { unlocked: true, locked_out: false }, error: null };
      }
    }
  };

  const res = await getMarkersAuthStatus(mockClient);
  assert.equal(res.unlocked, true);
  assert.equal(calls[0].fn, 'markers-auth');
  assert.equal(calls[0].opts.body.action, 'status');
});
