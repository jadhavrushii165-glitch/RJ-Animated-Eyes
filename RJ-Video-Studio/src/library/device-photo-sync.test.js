import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  handleDevicePhotoSync,
  hashToken,
  MAX_SYNC_PHOTOS,
  PHOTO_XBM_BYTES,
  sanitizePhotoTitle
} from '../../supabase/functions/device-photo-sync/handler.js';

const VALID_TOKEN = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2';
const VALID_USER_ID = '11111111-2222-3333-4444-555555555555';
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
    photosResult = {
      data: [
        {
          photo_id: '0123456789abcdef',
          filename: 'Mountain Sunrise',
          storage_path: `${VALID_USER_ID}/${VALID_DEVICE_ID}/0123456789abcdef.xbm`,
          file_size: 1024,
          created_at: '2026-12-18T05:00:00Z',
          updated_at: '2026-12-18T05:00:00Z'
        }
      ],
      error: null
    },
    signedUrlResult = null,
    signedUrlError = null,
    deviceError = null,
    photosError = null
  } = options;

  const calls = {
    deviceSelects: [],
    photoSelects: [],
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

      if (table === 'rj_device_photos') {
        return {
          select: (columns) => {
            const eqFilters = {};
            const orderCols = [];
            let limitVal = null;
            const chain = {
              eq: (col, val) => {
                eqFilters[col] = val;
                return chain;
              },
              order: (col, opts) => {
                orderCols.push({ col, opts });
                return chain;
              },
              limit: (val) => {
                limitVal = val;
                return chain;
              },
              then: (resolve) => {
                calls.photoSelects.push({ columns, eqFilters, orderCols, limitVal });
                if (photosError) return resolve({ data: null, error: photosError });
                return resolve(photosResult);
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
          if (signedUrlError) return { data: null, error: signedUrlError };
          if (signedUrlResult) return signedUrlResult;
          return {
            data: { signedUrl: `https://example.supabase.co/storage/v1/object/sign/${bucket}/${path}?token=mock` },
            error: null
          };
        }
      })
    }
  };
}

test('device-photo-sync authenticates active device via SHA-256 token hash', async () => {
  const admin = createMockSupabaseAdmin();
  const req = new Request('https://example.com/functions/v1/device-photo-sync', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${VALID_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: '{}'
  });

  const resp = await handleDevicePhotoSync(req, { supabaseAdmin: admin });
  assert.equal(resp.status, 200);
  const body = await resp.json();
  assert.equal(body.ok, true);
  assert.equal(body.device_id, VALID_DEVICE_ID);
  assert.equal(body.max_photos, MAX_SYNC_PHOTOS);
  assert.equal(body.photos.length, 1);
  assert.deepEqual(body.photos[0], {
    photo_id: '0123456789abcdef',
    filename: 'Mountain Sunrise',
    file_size: PHOTO_XBM_BYTES,
    download_url: `https://example.supabase.co/storage/v1/object/sign/rj-photos/${VALID_USER_ID}/${VALID_DEVICE_ID}/0123456789abcdef.xbm?token=mock`,
    updated_at: '2026-12-18T05:00:00Z'
  });

  const expectedHash = await hashToken(VALID_TOKEN);
  assert.equal(admin.calls.deviceSelects[0].col, 'device_token_hash');
  assert.equal(admin.calls.deviceSelects[0].val, expectedHash);
  assert.deepEqual(admin.calls.photoSelects[0].eqFilters, {
    owner_id: VALID_USER_ID,
    device_id: VALID_DEVICE_ID
  });
  assert.equal(admin.calls.photoSelects[0].limitVal, MAX_SYNC_PHOTOS);
});

test('device-photo-sync rejects missing, malformed, unknown, and revoked tokens', async () => {
  const cases = [
    { req: new Request('https://example.com', { method: 'GET' }), status: 405 },
    { req: new Request('https://example.com', { method: 'POST' }), status: 401 },
    {
      req: new Request('https://example.com', { method: 'POST', headers: { Authorization: 'Bearer nothex' } }),
      status: 401
    },
    {
      req: new Request('https://example.com', { method: 'POST', headers: { Authorization: `Bearer ${VALID_TOKEN}` } }),
      admin: createMockSupabaseAdmin({ deviceResult: { data: null, error: null } }),
      status: 401
    },
    {
      req: new Request('https://example.com', { method: 'POST', headers: { Authorization: `Bearer ${VALID_TOKEN}` } }),
      admin: createMockSupabaseAdmin({
        deviceResult: { data: { user_id: VALID_USER_ID, device_id: VALID_DEVICE_ID, status: 'revoked' }, error: null }
      }),
      status: 403
    }
  ];

  for (const tc of cases) {
    const resp = await handleDevicePhotoSync(tc.req, {
      supabaseAdmin: tc.admin || createMockSupabaseAdmin()
    });
    assert.equal(resp.status, tc.status);
  }
});

test('device-photo-sync filters invalid photo IDs, wrong paths, and non-1024 file sizes', async () => {
  const admin = createMockSupabaseAdmin({
    photosResult: {
      data: [
        {
          photo_id: '../evil',
          filename: 'bad',
          storage_path: `${VALID_USER_ID}/${VALID_DEVICE_ID}/../evil.xbm`,
          file_size: 1024
        },
        {
          photo_id: 'abcdef0123456789',
          filename: 'wrong-size',
          storage_path: `${VALID_USER_ID}/${VALID_DEVICE_ID}/abcdef0123456789.xbm`,
          file_size: 2048
        },
        {
          photo_id: 'fedcba9876543210',
          filename: 'other-device-path',
          storage_path: `${VALID_USER_ID}/Other-Device/fedcba9876543210.xbm`,
          file_size: 1024
        },
        {
          photo_id: '1122334455667788',
          filename: 'Valid Photo\n\rTitle 😊',
          storage_path: `${VALID_USER_ID}/${VALID_DEVICE_ID}/1122334455667788.xbm`,
          file_size: 1024
        }
      ],
      error: null
    }
  });

  const req = new Request('https://example.com', {
    method: 'POST',
    headers: { Authorization: `Bearer ${VALID_TOKEN}` }
  });
  const resp = await handleDevicePhotoSync(req, { supabaseAdmin: admin });
  assert.equal(resp.status, 200);
  const body = await resp.json();
  assert.equal(body.photos.length, 1);
  assert.equal(body.photos[0].photo_id, '1122334455667788');
  assert.equal(body.photos[0].filename, 'Valid Photo Title');
  assert.equal(admin.calls.signedUrlCalls.length, 1);
});

test('device-photo-sync returns empty authoritative list when all photos deleted and fails atomically on URL signing error', async () => {
  const emptyAdmin = createMockSupabaseAdmin({ photosResult: { data: [], error: null } });
  const req = new Request('https://example.com', {
    method: 'POST',
    headers: { Authorization: `Bearer ${VALID_TOKEN}` }
  });
  const emptyResp = await handleDevicePhotoSync(req, { supabaseAdmin: emptyAdmin });
  assert.equal(emptyResp.status, 200);
  const emptyBody = await emptyResp.json();
  assert.equal(emptyBody.ok, true);
  assert.deepEqual(emptyBody.photos, []);

  const failingSignAdmin = createMockSupabaseAdmin({
    signedUrlError: { message: 'storage signing failure' }
  });
  const signErrResp = await handleDevicePhotoSync(req, { supabaseAdmin: failingSignAdmin });
  assert.equal(signErrResp.status, 500);
  assert.equal(sanitizePhotoTitle('  \x01  '), 'RJ_Photo');
});

test('contract: photo gallery migration enforces 1024-byte limit, owner/device RLS, and verify_jwt=false config', async () => {
  const migrationSql = await readFile(
    new URL('../../supabase/migrations/202612180001_photo_gallery.sql', import.meta.url),
    'utf8'
  );
  const configToml = await readFile(
    new URL('../../supabase/config.toml', import.meta.url),
    'utf8'
  );

  assert.match(migrationSql, /create table if not exists public\.rj_device_photos/i);
  assert.match(migrationSql, /file_size integer not null check \(file_size = 1024\)/i);
  assert.match(migrationSql, /'rj-photos'[\s\S]*1024/i);
  assert.match(migrationSql, /alter table public\.rj_device_photos enable row level security;/i);
  assert.match(migrationSql, /enforce_rj_device_photo_limit\(\)/i);
  assert.match(migrationSql, /if existing_count >= 30 then/i);
  assert.match(migrationSql, /d\.user_id = \(select auth\.uid\(\)\)\s+and d\.device_id = rj_device_photos\.device_id/i);
  assert.match(migrationSql, /revoke all on public\.rj_device_photos from public, anon, authenticated;/i);
  assert.match(configToml, /\[functions\.device-photo-sync\]\s+verify_jwt = false/);
});
