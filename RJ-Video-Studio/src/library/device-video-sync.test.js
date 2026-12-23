import test from 'node:test';
import assert from 'node:assert/strict';
import {
  handleDeviceVideoSync,
  hashToken
} from '../../supabase/functions/device-video-sync/handler.js';

// A valid 64-char hex device token (32 random bytes)
const VALID_TOKEN = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2';
const VALID_USER_ID = 'owner-uuid-1234';
const VALID_DEVICE_ID = 'RJ-Device-01';

function createMockSupabaseAdmin(options = {}) {
  const {
    deviceResult = {
      data: {
        user_id: VALID_USER_ID,
        device_id: VALID_DEVICE_ID,
        status: 'active'
      },
      error: null
    },
    videosResult = {
      data: [
        {
          video_id: '0123456789abcdef',
          filename: 'Intro.rjv',
          file_size: 10280,
          fps: 10,
          duration_ms: 1000,
          video_path: `${VALID_USER_ID}/0123456789abcdef.rjv`
        }
      ],
      error: null
    },
    signedUrlResult = {
      data: { signedUrl: 'https://test.supabase.co/storage/v1/object/sign/rjv-videos/test.rjv?token=signed' },
      error: null
    },
    deviceError = null,
    videosError = null,
    signedUrlError = null
  } = options;

  const calls = {
    deviceSelects: [],
    videoSelects: [],
    signedUrlCalls: []
  };

  return {
    calls,
    from: (table) => {
      if (table === 'rj_devices') {
        return {
          select: (columns) => {
            const chain = {
              eq: (col, val) => {
                chain.eqCol = col;
                chain.eqVal = val;
                return chain;
              },
              maybeSingle: async () => {
                calls.deviceSelects.push({ columns, col: chain.eqCol, val: chain.eqVal });
                if (deviceError) return { data: null, error: deviceError };
                return deviceResult;
              }
            };
            return chain;
          }
        };
      }
      if (table === 'cloud_videos') {
        return {
          select: (columns) => {
            const chain = {
              eqFilters: {},
              eq: (col, val) => {
                chain.eqFilters[col] = val;
                return chain;
              },
              order: (orderCol, orderOpts) => {
                chain.orderCol = orderCol;
                chain.orderOpts = orderOpts;
                return chain;
              },
              limit: (limitVal) => {
                chain.limitVal = limitVal;
                return chain;
              },
              then: (resolve) => {
                calls.videoSelects.push({
                  columns,
                  eqFilters: chain.eqFilters,
                  limitVal: chain.limitVal
                });
                if (videosError) {
                  return resolve({ data: null, error: videosError });
                }
                return resolve(videosResult);
              }
            };
            return chain;
          }
        };
      }
      throw new Error(`Unexpected table: ${table}`);
    },
    storage: {
      from: (bucket) => ({
        createSignedUrl: async (path, expiresIn) => {
          calls.signedUrlCalls.push({ bucket, path, expiresIn });
          const err = typeof signedUrlError === 'function' ? signedUrlError(path) : signedUrlError;
          if (err) return { data: null, error: err };
          return signedUrlResult;
        }
      })
    }
  };
}

function createSyncRequest(token, method = 'POST') {
  const headers = { 'Content-Type': 'application/json' };
  if (token !== null && token !== undefined) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  return new Request('https://test.supabase.co/functions/v1/device-video-sync', {
    method,
    headers
  });
}

// --- Tests ---

test('device-video-sync: handles OPTIONS request with CORS headers', async () => {
  const req = new Request('https://test.supabase.co/functions/v1/device-video-sync', {
    method: 'OPTIONS'
  });
  const res = await handleDeviceVideoSync(req);
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), '*');
});

test('device-video-sync: rejects non-POST methods with 405', async () => {
  for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
    const req = createSyncRequest(VALID_TOKEN, method);
    const res = await handleDeviceVideoSync(req);
    assert.strictEqual(res.status, 405, `Expected 405 for ${method}`);
    const json = await res.json();
    assert.match(json.error, /Method not allowed/i);
  }
});

test('device-video-sync: rejects missing Authorization header with 401', async () => {
  const req = createSyncRequest(null);
  const res = await handleDeviceVideoSync(req);
  assert.strictEqual(res.status, 401);
  const json = await res.json();
  assert.match(json.error, /Missing or malformed Authorization header/i);
});

test('device-video-sync: rejects non-Bearer Authorization with 401', async () => {
  const req = new Request('https://test.supabase.co/functions/v1/device-video-sync', {
    method: 'POST',
    headers: { Authorization: `Basic ${VALID_TOKEN}` }
  });
  const res = await handleDeviceVideoSync(req);
  assert.strictEqual(res.status, 401);
  const json = await res.json();
  assert.match(json.error, /Missing or malformed Authorization header/i);
});

test('device-video-sync: rejects invalid token formats with 401', async () => {
  const invalidTokens = [
    'tooshort',
    'not-hex-chars-at-all-should-be-rejected-immediately-because-invalid',
    'A'.repeat(64), // uppercase not allowed by regex
    '1234'
  ];
  for (const token of invalidTokens) {
    const req = createSyncRequest(token);
    const res = await handleDeviceVideoSync(req);
    assert.strictEqual(res.status, 401);
    const json = await res.json();
    assert.match(json.error, /Invalid device token format/i);
  }
});

test('device-video-sync: rejects unknown device token with 401', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    deviceResult: { data: null, error: null }
  });
  const req = createSyncRequest(VALID_TOKEN);
  const res = await handleDeviceVideoSync(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 401);
  const json = await res.json();
  assert.match(json.error, /Device not found/i);
});

test('device-video-sync: rejects pending device with 403', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    deviceResult: {
      data: { user_id: VALID_USER_ID, device_id: VALID_DEVICE_ID, status: 'pending' },
      error: null
    }
  });
  const req = createSyncRequest(VALID_TOKEN);
  const res = await handleDeviceVideoSync(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 403);
  const json = await res.json();
  assert.match(json.error, /Device is not active/i);
});

test('device-video-sync: rejects revoked device with 403', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    deviceResult: {
      data: { user_id: VALID_USER_ID, device_id: VALID_DEVICE_ID, status: 'revoked' },
      error: null
    }
  });
  const req = createSyncRequest(VALID_TOKEN);
  const res = await handleDeviceVideoSync(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 403);
  const json = await res.json();
  assert.match(json.error, /Device is not active/i);
});

test('device-video-sync: database error on rj_devices returns 500', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    deviceError: { message: 'connection failure' }
  });
  const req = createSyncRequest(VALID_TOKEN);
  const res = await handleDeviceVideoSync(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 500);
});

test('device-video-sync: database error on cloud_videos returns 500', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    videosError: { message: 'select failed' }
  });
  const req = createSyncRequest(VALID_TOKEN);
  const res = await handleDeviceVideoSync(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 500);
  const json = await res.json();
  assert.match(json.error, /Failed to retrieve cloud videos/i);
});

test('device-video-sync: skips video if signed URL generation fails and continues with remaining videos', async () => {
  const originalConsoleError = console.error;
  const loggedErrors = [];
  console.error = (...args) => { loggedErrors.push(args.join(' ')); };

  try {
    const mockAdmin = createMockSupabaseAdmin({
      videosResult: {
        data: [
          {
            video_id: 'fail-video-1',
            filename: 'Bad.rjv',
            file_size: 1024,
            fps: 10,
            duration_ms: 500,
            video_path: `${VALID_USER_ID}/fail-video-1.rjv`
          },
          {
            video_id: 'success-video-2',
            filename: 'Good.rjv',
            file_size: 2048,
            fps: 10,
            duration_ms: 1000,
            video_path: `${VALID_USER_ID}/success-video-2.rjv`
          }
        ],
        error: null
      },
      signedUrlError: (path) => (path.includes('fail-video-1') ? { message: 'object not found' } : null)
    });

    const req = createSyncRequest(VALID_TOKEN);
    const res = await handleDeviceVideoSync(req, { supabaseAdmin: mockAdmin });
    assert.strictEqual(res.status, 200);
    const json = await res.json();
    assert.strictEqual(json.ok, true);
    assert.strictEqual(json.videos.length, 1);
    assert.strictEqual(json.videos[0].video_id, 'success-video-2');
    assert.strictEqual(json.videos[0].filename, 'Good.rjv');

    // Verify safe logging occurred without exposing credentials or internal paths
    assert.strictEqual(loggedErrors.length, 1);
    assert.match(loggedErrors[0], /fail-video-1/);
    assert.doesNotMatch(loggedErrors[0], new RegExp(VALID_USER_ID));
    assert.doesNotMatch(loggedErrors[0], /storage\/v1/);
  } finally {
    console.error = originalConsoleError;
  }
});

test('device-video-sync: returns empty array when all signed URL generations fail', async () => {
  const originalConsoleError = console.error;
  console.error = () => {};

  try {
    const mockAdmin = createMockSupabaseAdmin({
      signedUrlError: { message: 'all failed' }
    });
    const req = createSyncRequest(VALID_TOKEN);
    const res = await handleDeviceVideoSync(req, { supabaseAdmin: mockAdmin });
    assert.strictEqual(res.status, 200);
    const json = await res.json();
    assert.strictEqual(json.ok, true);
    assert.deepStrictEqual(json.videos, []);
  } finally {
    console.error = originalConsoleError;
  }
});

test('device-video-sync: returns empty array when owner has no cloud videos', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    videosResult: { data: [], error: null }
  });
  const req = createSyncRequest(VALID_TOKEN);
  const res = await handleDeviceVideoSync(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 200);
  const json = await res.json();
  assert.strictEqual(json.ok, true);
  assert.strictEqual(json.device_id, VALID_DEVICE_ID);
  assert.deepStrictEqual(json.videos, []);
});

test('device-video-sync: successful sync returns all required video metadata and signed URLs', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    videosResult: {
      data: [
        {
          video_id: '0123456789abcdef',
          filename: 'Intro.rjv',
          file_size: 10280,
          fps: 10,
          duration_ms: 1000,
          video_path: `${VALID_USER_ID}/0123456789abcdef.rjv`
        },
        {
          video_id: 'fedcba9876543210',
          filename: 'Dance.rjv',
          file_size: 20520,
          fps: 5,
          duration_ms: 2000,
          video_path: `${VALID_USER_ID}/fedcba9876543210.rjv`
        }
      ],
      error: null
    }
  });

  const req = createSyncRequest(VALID_TOKEN);
  const res = await handleDeviceVideoSync(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 200);
  const json = await res.json();
  assert.strictEqual(json.ok, true);
  assert.strictEqual(json.device_id, VALID_DEVICE_ID);
  assert.strictEqual(json.videos.length, 2);

  const [v1, v2] = json.videos;
  assert.strictEqual(v1.video_id, '0123456789abcdef');
  assert.strictEqual(v1.filename, 'Intro.rjv');
  assert.strictEqual(v1.file_size, 10280);
  assert.strictEqual(v1.fps, 10);
  assert.strictEqual(v1.duration_ms, 1000);
  assert.match(v1.download_url, /^https:\/\/test\.supabase\.co/);
  // Internal video_path must not be exposed in video object
  assert.strictEqual(v1.video_path, undefined);

  assert.strictEqual(v2.video_id, 'fedcba9876543210');
  assert.strictEqual(v2.filename, 'Dance.rjv');
  assert.strictEqual(v2.file_size, 20520);
  assert.strictEqual(v2.fps, 5);
  assert.strictEqual(v2.duration_ms, 2000);
  assert.match(v2.download_url, /^https:\/\/test\.supabase\.co/);
  assert.strictEqual(v2.video_path, undefined);
});

test('device-video-sync: queries cloud_videos with owner_id and status=ready', async () => {
  const mockAdmin = createMockSupabaseAdmin();
  const req = createSyncRequest(VALID_TOKEN);
  await handleDeviceVideoSync(req, { supabaseAdmin: mockAdmin });

  assert.strictEqual(mockAdmin.calls.videoSelects.length, 1);
  const call = mockAdmin.calls.videoSelects[0];
  assert.strictEqual(call.eqFilters.owner_id, VALID_USER_ID);
  assert.strictEqual(call.eqFilters.status, 'ready');
});

test('device-video-sync: hashes device token with SHA-256 and never sends raw token to DB', async () => {
  const mockAdmin = createMockSupabaseAdmin();
  const req = createSyncRequest(VALID_TOKEN);
  await handleDeviceVideoSync(req, { supabaseAdmin: mockAdmin });

  const expectedHash = await hashToken(VALID_TOKEN);
  assert.strictEqual(mockAdmin.calls.deviceSelects.length, 1);
  assert.strictEqual(mockAdmin.calls.deviceSelects[0].col, 'device_token_hash');
  assert.strictEqual(mockAdmin.calls.deviceSelects[0].val, expectedHash);
  assert.notStrictEqual(mockAdmin.calls.deviceSelects[0].val, VALID_TOKEN);
});

test('device-video-sync: enforces query limit of 50 ready videos', async () => {
  const mockAdmin = createMockSupabaseAdmin();
  const req = createSyncRequest(VALID_TOKEN);
  await handleDeviceVideoSync(req, { supabaseAdmin: mockAdmin });

  assert.strictEqual(mockAdmin.calls.videoSelects.length, 1);
  const call = mockAdmin.calls.videoSelects[0];
  assert.strictEqual(call.limitVal, 50);
});
