import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  handleDeviceDisplaySync,
  hashToken,
  MAX_CELEBRATIONS,
  MAX_MESSAGE_LENGTH,
  MAX_RESPONSE_BYTES,
  sanitizeDisplayText
} from '../../supabase/functions/device-display-sync/handler.js';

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
    messageResult = {
      data: null,
      error: null
    },
    celebrationsResult = {
      data: [],
      error: null
    },
    deviceError = null,
    messageError = null,
    celebrationsError = null
  } = options;

  const calls = {
    deviceSelects: [],
    messageSelects: [],
    celebrationSelects: []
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

      if (table === 'rj_device_messages') {
        return {
          select: (columns) => {
            const eqFilters = {};
            const chain = {
              eq: (col, val) => {
                eqFilters[col] = val;
                return chain;
              },
              maybeSingle: async () => {
                calls.messageSelects.push({ columns, eqFilters });
                if (messageError) return { data: null, error: messageError };
                return messageResult;
              }
            };
            return chain;
          }
        };
      }

      if (table === 'rj_device_celebrations') {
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
                calls.celebrationSelects.push({
                  columns,
                  eqFilters,
                  orderCols,
                  limitVal
                });
                if (celebrationsError) return resolve({ data: null, error: celebrationsError });
                return resolve(celebrationsResult);
              }
            };
            return chain;
          }
        };
      }

      throw new Error(`Unexpected or mutating call on table: ${table}`);
    }
  };
}

function createSyncRequest(token, method = 'POST', body = null) {
  const headers = { 'Content-Type': 'application/json' };
  if (token !== null && token !== undefined) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  return new Request('https://test.supabase.co/functions/v1/device-display-sync', {
    method,
    headers,
    body: body ? JSON.stringify(body) : null
  });
}

test('device-display-sync: handles OPTIONS CORS preflight', async () => {
  const req = createSyncRequest(null, 'OPTIONS');
  const res = await handleDeviceDisplaySync(req);
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), '*');
});

test('device-display-sync: rejects non-POST methods with 405', async () => {
  for (const method of ['GET', 'PUT', 'DELETE', 'PATCH']) {
    const req = createSyncRequest(VALID_TOKEN, method);
    const res = await handleDeviceDisplaySync(req);
    assert.strictEqual(res.status, 405);
    const json = await res.json();
    assert.match(json.error, /Method not allowed/i);
  }
});

test('device-display-sync: rejects missing, malformed, and invalid device tokens with 401', async () => {
  for (const headerToken of [null, 'short', 'g'.repeat(64), 'A'.repeat(64)]) {
    const req = createSyncRequest(headerToken);
    const res = await handleDeviceDisplaySync(req);
    assert.strictEqual(res.status, 401);
  }

  const basicReq = new Request('https://test.supabase.co/functions/v1/device-display-sync', {
    method: 'POST',
    headers: { Authorization: `Basic ${VALID_TOKEN}` }
  });
  const basicRes = await handleDeviceDisplaySync(basicReq);
  assert.strictEqual(basicRes.status, 401);
});

test('device-display-sync: hashes bearer token cleanly and never sends raw token to DB', async () => {
  const mockAdmin = createMockSupabaseAdmin();
  const req = createSyncRequest(VALID_TOKEN);
  await handleDeviceDisplaySync(req, { supabaseAdmin: mockAdmin });

  const expectedHash = await hashToken(VALID_TOKEN);
  assert.strictEqual(mockAdmin.calls.deviceSelects.length, 1);
  assert.strictEqual(mockAdmin.calls.deviceSelects[0].col, 'device_token_hash');
  assert.strictEqual(mockAdmin.calls.deviceSelects[0].val, expectedHash);
  assert.notStrictEqual(mockAdmin.calls.deviceSelects[0].val, VALID_TOKEN);
});

test('device-display-sync: rejects unknown token with 401 and pending/revoked devices with 403', async () => {
  const unknownAdmin = createMockSupabaseAdmin({ deviceResult: { data: null, error: null } });
  const unknownRes = await handleDeviceDisplaySync(createSyncRequest(VALID_TOKEN), {
    supabaseAdmin: unknownAdmin
  });
  assert.strictEqual(unknownRes.status, 401);
  assert.doesNotMatch(JSON.stringify(await unknownRes.json()), new RegExp(VALID_TOKEN));

  for (const status of ['pending', 'revoked']) {
    const inactiveAdmin = createMockSupabaseAdmin({
      deviceResult: {
        data: { user_id: VALID_USER_ID, device_id: VALID_DEVICE_ID, status },
        error: null
      }
    });
    const inactiveRes = await handleDeviceDisplaySync(createSyncRequest(VALID_TOKEN), {
      supabaseAdmin: inactiveAdmin
    });
    assert.strictEqual(inactiveRes.status, 403);
    const json = await inactiveRes.json();
    assert.match(json.error, /Device is not active/i);
  }
});

test('device-display-sync: handles missing and disabled messages gracefully without leaking disabled draft', async () => {
  const missingAdmin = createMockSupabaseAdmin({
    messageResult: { data: null, error: null },
    celebrationsResult: { data: [], error: null }
  });
  const fixedNow = '2026-12-10T17:00:00.000Z';
  const missingRes = await handleDeviceDisplaySync(createSyncRequest(VALID_TOKEN), {
    supabaseAdmin: missingAdmin,
    now: () => fixedNow
  });
  assert.strictEqual(missingRes.status, 200);
  const missingJson = await missingRes.json();
  assert.strictEqual(missingJson.ok, true);
  assert.strictEqual(missingJson.device_id, VALID_DEVICE_ID);
  assert.strictEqual(missingJson.server_time_iso, fixedNow);
  assert.deepStrictEqual(missingJson.message, {
    enabled: false,
    text: '',
    updated_at: null
  });
  assert.deepStrictEqual(missingJson.celebrations, []);

  const disabledAdmin = createMockSupabaseAdmin({
    messageResult: {
      data: {
        message_text: 'Private draft note',
        enabled: false,
        updated_at: '2026-12-10T16:45:00.000Z'
      },
      error: null
    }
  });
  const disabledRes = await handleDeviceDisplaySync(createSyncRequest(VALID_TOKEN), {
    supabaseAdmin: disabledAdmin
  });
  const disabledJson = await disabledRes.json();
  assert.deepStrictEqual(disabledJson.message, {
    enabled: false,
    text: '',
    updated_at: '2026-12-10T16:45:00.000Z'
  });
});

test('device-display-sync: returns active message, annual & one-time celebrations, and ignores body spoofing', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    messageResult: {
      data: {
        message_text: 'Dinner\nat 8 PM!\u2764\uFE0F',
        enabled: true,
        updated_at: '2026-12-10T16:58:00.000Z'
      },
      error: null
    },
    celebrationsResult: {
      data: [
        {
          id: 101,
          name: 'Aarav Birthday',
          celebration_date: '2026-12-10',
          celebration_type: 'birthday',
          enabled: true,
          repeat_yearly: true
        },
        {
          id: 102,
          name: 'Launch Day',
          celebration_date: '2026-12-25',
          celebration_type: 'custom',
          enabled: true,
          repeat_yearly: false
        }
      ],
      error: null
    }
  });

  // Attempt body spoofing of different user/device
  const req = createSyncRequest(VALID_TOKEN, 'POST', {
    user_id: 'attacker-user-999',
    device_id: 'Other-Device',
    message_text: 'Spoofed'
  });
  const res = await handleDeviceDisplaySync(req, { supabaseAdmin: mockAdmin });
  assert.strictEqual(res.status, 200);
  assert.strictEqual(res.headers.get('Cache-Control'), 'no-store');

  const json = await res.json();
  assert.strictEqual(json.device_id, VALID_DEVICE_ID);
  assert.strictEqual(json.user_id, undefined);
  assert.deepStrictEqual(json.message, {
    enabled: true,
    text: 'Dinner at 8 PM!',
    updated_at: '2026-12-10T16:58:00.000Z'
  });
  assert.deepStrictEqual(json.celebrations, [
    {
      id: 101,
      name: 'Aarav Birthday',
      date: '2026-12-10',
      type: 'birthday',
      enabled: true,
      repeat_yearly: true
    },
    {
      id: 102,
      name: 'Launch Day',
      date: '2026-12-25',
      type: 'custom',
      enabled: true,
      repeat_yearly: false
    }
  ]);

  // Verify strict device & owner scoping + limit enforcement on DB queries
  assert.strictEqual(mockAdmin.calls.messageSelects[0].eqFilters.device_id, VALID_DEVICE_ID);
  assert.strictEqual(mockAdmin.calls.messageSelects[0].eqFilters.user_id, VALID_USER_ID);
  assert.strictEqual(mockAdmin.calls.celebrationSelects[0].eqFilters.device_id, VALID_DEVICE_ID);
  assert.strictEqual(mockAdmin.calls.celebrationSelects[0].eqFilters.user_id, VALID_USER_ID);
  assert.strictEqual(mockAdmin.calls.celebrationSelects[0].eqFilters.enabled, true);
  assert.strictEqual(mockAdmin.calls.celebrationSelects[0].limitVal, MAX_CELEBRATIONS);
});

test('device-display-sync: enforces bounded celebration count and max response byte limit', async () => {
  const manyCelebrations = Array.from({ length: 20 }, (_, i) => ({
    id: i + 1,
    name: `Celebration Event Name Number ${i + 1}`,
    celebration_date: '2026-12-10',
    celebration_type: 'festival',
    enabled: true,
    repeat_yearly: true
  }));

  const mockAdmin = createMockSupabaseAdmin({
    messageResult: {
      data: {
        message_text: 'A'.repeat(MAX_MESSAGE_LENGTH),
        enabled: true,
        updated_at: '2026-12-10T17:00:00.000Z'
      },
      error: null
    },
    celebrationsResult: { data: manyCelebrations, error: null }
  });

  const res = await handleDeviceDisplaySync(createSyncRequest(VALID_TOKEN), {
    supabaseAdmin: mockAdmin,
    maxResponseBytes: 900
  });
  assert.strictEqual(res.status, 200);
  const raw = await res.text();
  assert.ok(new TextEncoder().encode(raw).length <= 900);
  const json = JSON.parse(raw);
  assert.ok(json.celebrations.length < manyCelebrations.length);
  assert.strictEqual(json.celebrations_truncated, true);
  assert.strictEqual(sanitizeDisplayText('Hello\tWorld\n\u2605', 20), 'Hello World');
  assert.ok(MAX_RESPONSE_BYTES >= 4096);
});

test('device-display-sync: returns safe 500 errors on database failures without leaking credentials', async () => {
  for (const override of [
    { deviceError: { message: 'db down' } },
    { messageError: { message: 'select err' } },
    { celebrationsError: { message: 'select err' } }
  ]) {
    const res = await handleDeviceDisplaySync(createSyncRequest(VALID_TOKEN), {
      supabaseAdmin: createMockSupabaseAdmin(override)
    });
    assert.strictEqual(res.status, 500);
    const bodyText = await res.text();
    assert.ok(!bodyText.includes(VALID_TOKEN));
  }
});

test('contract: migration SQL enforces schemas, owner+device RLS, anon revokes, and preserves rj_devices hardening', async () => {
  const sql = await readFile(
    new URL('../../supabase/migrations/202612100001_celebrations_and_messages.sql', import.meta.url),
    'utf8'
  );
  const configToml = await readFile(
    new URL('../../supabase/config.toml', import.meta.url),
    'utf8'
  );
  const handlerSource = await readFile(
    new URL('../../supabase/functions/device-display-sync/handler.js', import.meta.url),
    'utf8'
  );

  // Required tables & columns
  assert.match(sql, /create table if not exists public\.rj_device_celebrations/i);
  assert.match(sql, /celebration_date date not null/i);
  assert.match(sql, /celebration_type text not null check \(celebration_type in \('birthday', 'anniversary', 'festival', 'custom'\)\)/i);
  assert.match(sql, /repeat_yearly boolean not null default true/i);
  assert.match(sql, /create table if not exists public\.rj_device_messages/i);
  assert.match(sql, /device_id text primary key references public\.rj_devices\(device_id\)/i);
  assert.match(sql, /user_id uuid not null references auth\.users\(id\)/i);

  // Strict RLS & anon revokes + rj_devices ownership check + pinned search_path
  assert.match(sql, /set search_path = pg_catalog, public/i);
  assert.match(sql, /revoke all on public\.rj_device_celebrations from public, anon, authenticated/i);
  assert.match(sql, /revoke all on public\.rj_device_messages from public, anon, authenticated/i);
  assert.match(sql, /alter table public\.rj_device_celebrations enable row level security/i);
  assert.match(sql, /alter table public\.rj_device_messages enable row level security/i);
  assert.match(sql, /d\.user_id = \(select auth\.uid\(\)\)/i);
  assert.doesNotMatch(sql, /alter table public\.rj_devices|grant update on public\.rj_devices/i);

  // Edge Function config & read-only enforcement
  assert.match(configToml, /\[functions\.device-display-sync\]\s+verify_jwt = false/);
  assert.doesNotMatch(handlerSource, /\.(insert|update|upsert|delete)\(/);
  assert.doesNotMatch(handlerSource, /console\.log\([^)]*token/i);
});

test('contract: rj_device_messages allows multiple devices per owner while keeping one row per device_id', async () => {
  const sql = await readFile(
    new URL('../../supabase/migrations/202612100001_celebrations_and_messages.sql', import.meta.url),
    'utf8'
  );

  const messagesTableMatch = sql.match(
    /create table if not exists public\.rj_device_messages\s*\(([\s\S]*?)\);/i
  );
  assert.ok(messagesTableMatch, 'Expected rj_device_messages table definition');
  const tableBody = messagesTableMatch[1];

  // One message row per device: device_id is the primary key
  assert.match(tableBody, /device_id text primary key references public\.rj_devices\(device_id\)/i);

  // Multiple devices per owner: user_id has no UNIQUE constraint or unique index
  assert.doesNotMatch(tableBody, /user_id\s+uuid[^\n]*\bunique\b/i);
  assert.doesNotMatch(tableBody, /\bunique\s*\(\s*user_id\s*\)/i);
  assert.doesNotMatch(sql, /create unique index[^\n]*rj_device_messages[^\n]*\(\s*user_id\s*\)/i);

  // Ownership policies verify both user_id = auth.uid() and device ownership through rj_devices
  const ownershipChecks = sql.match(
    /user_id = \(select auth\.uid\(\)\)\s+and exists \(\s*select 1 from public\.rj_devices d\s+where d\.user_id = \(select auth\.uid\(\)\)\s+and d\.device_id = rj_device_messages\.device_id\s*\)/gi
  ) || [];
  assert.strictEqual(ownershipChecks.length, 5, 'Expected SELECT, INSERT, UPDATE (using + with check), and DELETE checks on rj_device_messages');
});

test('device-display-sync: omits deleted Anniversary ("Happy Test") and all deleted celebration types on next snapshot', async () => {
  for (const [type, name] of [
    ['anniversary', 'Happy Test'],
    ['birthday', 'Test Birthday'],
    ['festival', 'Test Festival'],
    ['custom', 'Test Custom']
  ]) {
    const resCreated = await handleDeviceDisplaySync(createSyncRequest(VALID_TOKEN), {
      supabaseAdmin: createMockSupabaseAdmin({
        celebrationsResult: {
          data: [
            {
              id: 77,
              name,
              celebration_date: '2020-12-11',
              celebration_type: type,
              enabled: true,
              repeat_yearly: true
            }
          ],
          error: null
        }
      })
    });
    assert.strictEqual(resCreated.status, 200);
    const jsonCreated = await resCreated.json();
    assert.strictEqual(jsonCreated.celebrations.length, 1);
    assert.strictEqual(jsonCreated.celebrations[0].type, type);
    assert.strictEqual(jsonCreated.celebrations[0].name, name);

    const resAfterDelete = await handleDeviceDisplaySync(createSyncRequest(VALID_TOKEN), {
      supabaseAdmin: createMockSupabaseAdmin({
        celebrationsResult: { data: [], error: null }
      })
    });
    assert.strictEqual(resAfterDelete.status, 200);
    const jsonDeleted = await resAfterDelete.json();
    assert.deepStrictEqual(jsonDeleted.celebrations, []);
  }
});

test('device-display-sync: transitions cleanly from enabled message -> disabled -> newly published replacement', async () => {
  const enabledRes = await handleDeviceDisplaySync(createSyncRequest(VALID_TOKEN), {
    supabaseAdmin: createMockSupabaseAdmin({
      messageResult: {
        data: { message_text: 'Initial msg', enabled: true, updated_at: '2026-12-11T13:30:00Z' },
        error: null
      }
    })
  });
  const enabledJson = await enabledRes.json();
  assert.deepStrictEqual(enabledJson.message, {
    enabled: true,
    text: 'Initial msg',
    updated_at: '2026-12-11T13:30:00Z'
  });

  const disabledRes = await handleDeviceDisplaySync(createSyncRequest(VALID_TOKEN), {
    supabaseAdmin: createMockSupabaseAdmin({
      messageResult: {
        data: { message_text: 'Initial msg', enabled: false, updated_at: '2026-12-11T13:33:12Z' },
        error: null
      }
    })
  });
  const disabledJson = await disabledRes.json();
  assert.deepStrictEqual(disabledJson.message, {
    enabled: false,
    text: '',
    updated_at: '2026-12-11T13:33:12Z'
  });

  const republishedRes = await handleDeviceDisplaySync(createSyncRequest(VALID_TOKEN), {
    supabaseAdmin: createMockSupabaseAdmin({
      messageResult: {
        data: { message_text: 'Replacement msg', enabled: true, updated_at: '2026-12-11T13:35:00Z' },
        error: null
      }
    })
  });
  const republishedJson = await republishedRes.json();
  assert.deepStrictEqual(republishedJson.message, {
    enabled: true,
    text: 'Replacement msg',
    updated_at: '2026-12-11T13:35:00Z'
  });
});
