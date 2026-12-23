import test from 'node:test';
import assert from 'node:assert/strict';
import {
  handleDeviceLocationSync,
  hashToken,
  corsHeaders
} from '../../supabase/functions/device-location-sync/handler.js';

// Valid test constants
const VALID_TOKEN = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2';
const VALID_USER_ID = 'owner-uuid-1234';
const VALID_DEVICE_ID = 'RJ-Device-01';

function createValidRecord(overrides = {}) {
  return {
    timestamp: '2026-11-23T03:39:28Z',
    latitude: 19.90591,
    longitude: 75.35287,
    altitude: 615.0,
    satellites: 6,
    ...overrides
  };
}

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
    deviceError = null,
    insertError = null,
    existingKeys = new Set(), // Set of "device_id:recorded_at"
    upsertHandler = null
  } = options;

  const calls = {
    deviceSelects: [],
    upsertCalls: []
  };

  const storedKeys = new Set(existingKeys);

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

      if (table === 'rj_device_locations') {
        return {
          upsert: (rows, upsertOpts) => {
            calls.upsertCalls.push({ table, rows, upsertOpts });

            return {
              select: async (selectCols) => {
                if (upsertHandler) {
                  return upsertHandler({ table, rows, upsertOpts, selectCols });
                }

                if (insertError) {
                  return { data: null, error: insertError };
                }

                // Simulate PostgreSQL ON CONFLICT DO NOTHING RETURNING id:
                // Only newly inserted rows are returned
                const inserted = [];
                for (let i = 0; i < rows.length; i++) {
                  const r = rows[i];
                  const key = `${r.device_id}:${r.recorded_at}`;
                  if (!storedKeys.has(key)) {
                    storedKeys.add(key);
                    inserted.push({ id: i + 1, ...r });
                  }
                }

                return { data: inserted, error: null };
              }
            };
          }
        };
      }

      throw new Error(`Unexpected table queried: ${table}`);
    }
  };
}

function createRequest(options = {}) {
  const {
    method = 'POST',
    token = VALID_TOKEN,
    body = { records: [createValidRecord()] },
    headers = {},
    rawJson = false
  } = options;

  const reqHeaders = new Headers(headers);
  if (token !== undefined && !reqHeaders.has('Authorization') && !reqHeaders.has('authorization')) {
    reqHeaders.set('Authorization', `Bearer ${token}`);
  }
  if (!reqHeaders.has('Content-Type') && body !== undefined && typeof body !== 'string') {
    reqHeaders.set('Content-Type', 'application/json');
  }

  let req;
  if (rawJson && typeof body === 'object') {
    // Allows testing in-memory objects containing NaN/Infinity without JSON.stringify mutating them to null
    req = new Request('https://test.supabase.co/functions/v1/device-location-sync', {
      method,
      headers: reqHeaders,
      body: '{}'
    });
    req.json = async () => body;
  } else {
    const reqBody = typeof body === 'string' ? body : body !== undefined ? JSON.stringify(body) : undefined;
    req = new Request('https://test.supabase.co/functions/v1/device-location-sync', {
      method,
      headers: reqHeaders,
      body: method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS' ? reqBody : undefined
    });
  }

  return req;
}

// ============================================================================
// 1. Successful Authentication and Batch Insertion
// ============================================================================
test('device-location-sync: successfully authenticates active device and inserts location batch', async () => {
  const mock = createMockSupabaseAdmin();
  const records = [
    createValidRecord({ timestamp: '2026-11-23T03:39:28Z', latitude: 19.90591, longitude: 75.35287 }),
    createValidRecord({ timestamp: '2026-11-23T03:40:28Z', latitude: 19.90589, longitude: 75.35285 }),
    createValidRecord({ timestamp: '2026-11-23T03:41:28Z', latitude: -12.04637, longitude: -77.04279, altitude: null, satellites: 0 })
  ];

  const req = createRequest({ body: { records } });
  const res = await handleDeviceLocationSync(req, { supabaseAdmin: mock });

  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.processed, 3);
  assert.equal(data.inserted, 3);
  assert.equal(data.duplicates, 0);

  // Verify upsert call
  assert.equal(mock.calls.upsertCalls.length, 1);
  const upsertCall = mock.calls.upsertCalls[0];
  assert.equal(upsertCall.table, 'rj_device_locations');
  assert.deepEqual(upsertCall.upsertOpts, { onConflict: 'device_id,recorded_at', ignoreDuplicates: true });

  // Verify every inserted row derives user_id and device_id from authenticated record
  assert.equal(upsertCall.rows.length, 3);
  for (let i = 0; i < 3; i++) {
    const row = upsertCall.rows[i];
    assert.equal(row.user_id, VALID_USER_ID);
    assert.equal(row.device_id, VALID_DEVICE_ID);
  }
  assert.equal(upsertCall.rows[2].altitude, null);
  assert.equal(upsertCall.rows[2].satellites, 0);
  assert.equal(upsertCall.rows[2].latitude, -12.04637);
  assert.equal(upsertCall.rows[2].longitude, -77.04279);
});

// ============================================================================
// 2. Missing or Invalid Bearer Token
// ============================================================================
test('device-location-sync: rejects missing Authorization header with 401', async () => {
  const mock = createMockSupabaseAdmin();
  const req = new Request('https://test.supabase.co/functions/v1/device-location-sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ records: [createValidRecord()] })
  });

  const res = await handleDeviceLocationSync(req, { supabaseAdmin: mock });
  assert.equal(res.status, 401);
  const data = await res.json();
  assert.match(data.error, /missing or malformed/i);
});

test('device-location-sync: rejects non-Bearer Authorization with 401', async () => {
  const mock = createMockSupabaseAdmin();
  const req = createRequest({ headers: { Authorization: 'Basic dGVzdDp0ZXN0' } });
  const res = await handleDeviceLocationSync(req, { supabaseAdmin: mock });
  assert.equal(res.status, 401);
  const data = await res.json();
  assert.match(data.error, /missing or malformed/i);
});

test('device-location-sync: rejects invalid token formats with 401', async () => {
  const mock = createMockSupabaseAdmin();
  const badTokens = [
    '',
    'short-token',
    'not-hex-'.repeat(8),
    VALID_TOKEN.slice(0, 63), // 63 chars
    `${VALID_TOKEN}0`, // 65 chars
    VALID_TOKEN.replace('a', 'z') // non-hex character
  ];

  for (const token of badTokens) {
    const req = createRequest({ token });
    const res = await handleDeviceLocationSync(req, { supabaseAdmin: mock });
    assert.equal(res.status, 401, `Expected 401 for bad token: ${token}`);
    const data = await res.json();
    assert.match(data.error, /invalid device token format|missing or malformed/i);
  }
});

test('device-location-sync: rejects unknown device with 401', async () => {
  const mock = createMockSupabaseAdmin({ deviceResult: { data: null, error: null } });
  const req = createRequest();
  const res = await handleDeviceLocationSync(req, { supabaseAdmin: mock });

  assert.equal(res.status, 401);
  const data = await res.json();
  assert.match(data.error, /device not found/i);
});

// ============================================================================
// 3. Revoked or Inactive Device
// ============================================================================
test('device-location-sync: rejects revoked, pending, or inactive devices with 403', async () => {
  for (const status of ['pending', 'revoked', 'suspended', 'inactive']) {
    const mock = createMockSupabaseAdmin({
      deviceResult: {
        data: { user_id: VALID_USER_ID, device_id: VALID_DEVICE_ID, status },
        error: null
      }
    });
    const req = createRequest();
    const res = await handleDeviceLocationSync(req, { supabaseAdmin: mock });

    assert.equal(res.status, 403);
    const data = await res.json();
    assert.match(data.error, /not active/i);
  }
});

// ============================================================================
// 4. Request Attempting to Supply Another User's ID or Device ID
// ============================================================================
test('device-location-sync: rejects client-supplied user_id, device_id, or owner identifiers with 400', async () => {
  const mock = createMockSupabaseAdmin();

  // Forbidden top-level keys
  const forbiddenKeys = ['user_id', 'userId', 'device_id', 'deviceId', 'owner_id', 'ownerId'];
  for (const key of forbiddenKeys) {
    const payload = {
      [key]: 'attacker-override',
      records: [createValidRecord()]
    };
    const req = createRequest({ body: payload });
    const res = await handleDeviceLocationSync(req, { supabaseAdmin: mock });

    assert.equal(res.status, 400, `Expected 400 when top-level contains ${key}`);
    const data = await res.json();
    assert.match(data.error, /must not contain/i);
  }

  // Forbidden keys inside individual records
  for (const key of forbiddenKeys) {
    const payload = {
      records: [createValidRecord({ [key]: 'attacker-spoof' })]
    };
    const req = createRequest({ body: payload });
    const res = await handleDeviceLocationSync(req, { supabaseAdmin: mock });

    assert.equal(res.status, 400, `Expected 400 when record contains ${key}`);
    const data = await res.json();
    assert.match(data.error, /must not contain/i);
  }
});

test('device-location-sync: derives user_id and device_id exclusively from authenticated database record', async () => {
  const mock = createMockSupabaseAdmin({
    deviceResult: {
      data: { user_id: 'authentic-owner-id', device_id: 'authentic-device-id', status: 'active' },
      error: null
    }
  });

  const req = createRequest({ body: { records: [createValidRecord()] } });
  const res = await handleDeviceLocationSync(req, { supabaseAdmin: mock });

  assert.equal(res.status, 200);
  const row = mock.calls.upsertCalls[0].rows[0];
  assert.equal(row.user_id, 'authentic-owner-id');
  assert.equal(row.device_id, 'authentic-device-id');
});

// ============================================================================
// 5. Empty Batch
// ============================================================================
test('device-location-sync: rejects empty batch or missing records array with 400', async () => {
  const mock = createMockSupabaseAdmin();

  const emptyPayloads = [
    { records: [] },
    { records: null },
    { records: 'not-an-array' },
    {},
    { other: 'value' }
  ];

  for (const body of emptyPayloads) {
    const req = createRequest({ body });
    const res = await handleDeviceLocationSync(req, { supabaseAdmin: mock });

    assert.equal(res.status, 400);
    const data = await res.json();
    assert.match(data.error, /batch must contain at least 1 record|"records" must be an array/i);
  }
});

// ============================================================================
// 6. More Than 20 Records
// ============================================================================
test('device-location-sync: rejects batches exceeding 20 records with 400', async () => {
  const mock = createMockSupabaseAdmin();
  const oversizedBatch = Array.from({ length: 21 }, (_, i) =>
    createValidRecord({ timestamp: `2026-11-23T03:${String(i).padStart(2, '0')}:00Z` })
  );

  const req = createRequest({ body: { records: oversizedBatch } });
  const res = await handleDeviceLocationSync(req, { supabaseAdmin: mock });

  assert.equal(res.status, 400);
  const data = await res.json();
  assert.match(data.error, /exceeds maximum limit of 20 records/i);
});

test('device-location-sync: accepts maximum allowed batch of exactly 20 records', async () => {
  const mock = createMockSupabaseAdmin();
  const maxBatch = Array.from({ length: 20 }, (_, i) =>
    createValidRecord({ timestamp: `2026-11-23T03:${String(i).padStart(2, '0')}:00Z` })
  );

  const req = createRequest({ body: { records: maxBatch } });
  const res = await handleDeviceLocationSync(req, { supabaseAdmin: mock });

  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.processed, 20);
  assert.equal(data.inserted, 20);
});

// ============================================================================
// 7. Invalid Timestamp
// ============================================================================
test('device-location-sync: rejects invalid timestamps with 400', async () => {
  const mock = createMockSupabaseAdmin();
  const badTimestamps = [
    '2026-11-23T03:39:28',      // Missing timezone
    '2026/11/23 03:39:28',      // Not ISO 8601
    'not-a-timestamp',          // Gibberish
    '',                         // Empty
    1700000000,                 // Number
    null,                       // Null
    '2026-11-23',               // Date only without time
    '2026-99-99T99:99:99Z'      // Out-of-bounds date
  ];

  for (const timestamp of badTimestamps) {
    const req = createRequest({ body: { records: [createValidRecord({ timestamp })] } });
    const res = await handleDeviceLocationSync(req, { supabaseAdmin: mock });

    assert.equal(res.status, 400, `Expected 400 for bad timestamp: ${timestamp}`);
    const data = await res.json();
    assert.match(data.error, /timestamp/i);
  }
});

test('device-location-sync: accepts valid ISO 8601 timestamps with explicit timezones', async () => {
  const mock = createMockSupabaseAdmin();
  const validTimestamps = [
    '2026-11-23T03:39:28Z',
    '2026-11-23T03:39:28.123Z',
    '2026-11-23T09:09:28+05:30',
    '2026-11-22T19:39:28-08:00'
  ];

  for (const timestamp of validTimestamps) {
    const req = createRequest({ body: { records: [createValidRecord({ timestamp })] } });
    const res = await handleDeviceLocationSync(req, { supabaseAdmin: mock });

    assert.equal(res.status, 200, `Expected 200 for valid timestamp: ${timestamp}`);
    const data = await res.json();
    assert.equal(data.ok, true);
  }
});

// ============================================================================
// 8. Invalid Latitude and Longitude
// ============================================================================
test('device-location-sync: rejects out-of-range or malformed latitude and longitude with 400', async () => {
  const mock = createMockSupabaseAdmin();
  const badCoords = [
    { latitude: 90.0001, longitude: 0 },
    { latitude: -90.0001, longitude: 0 },
    { latitude: '19.90591', longitude: 75.35287 },
    { latitude: true, longitude: 75.35287 },
    { latitude: 0, longitude: 180.0001 },
    { latitude: 0, longitude: -180.0001 },
    { latitude: 0, longitude: '75.35287' },
    { latitude: 0, longitude: false }
  ];

  for (const coords of badCoords) {
    const req = createRequest({ body: { records: [createValidRecord(coords)] } });
    const res = await handleDeviceLocationSync(req, { supabaseAdmin: mock });

    assert.equal(res.status, 400, `Expected 400 for coords: ${JSON.stringify(coords)}`);
    const data = await res.json();
    assert.match(data.error, /latitude|longitude/i);
  }
});

test('device-location-sync: accepts boundary and zero coordinates', async () => {
  const mock = createMockSupabaseAdmin();
  const boundaryCoords = [
    { latitude: -90.0, longitude: -180.0 },
    { latitude: 90.0, longitude: 180.0 },
    { latitude: 0.0, longitude: 0.0 }, // Equator & Prime Meridian
    { latitude: -45.12345, longitude: 120.54321 }
  ];

  for (let i = 0; i < boundaryCoords.length; i++) {
    const coords = boundaryCoords[i];
    const req = createRequest({
      body: {
        records: [createValidRecord({
          ...coords,
          timestamp: `2026-11-23T04:${String(i).padStart(2, '0')}:00Z`
        })]
      }
    });
    const res = await handleDeviceLocationSync(req, { supabaseAdmin: mock });

    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
  }
});

// ============================================================================
// 9. NaN and Infinity Values
// ============================================================================
test('device-location-sync: rejects in-memory NaN and Infinity values in numeric fields with 400', async () => {
  const mock = createMockSupabaseAdmin();
  const nonFiniteCases = [
    { latitude: NaN },
    { latitude: Infinity },
    { latitude: -Infinity },
    { longitude: NaN },
    { longitude: Infinity },
    { longitude: -Infinity },
    { altitude: NaN },
    { altitude: Infinity },
    { altitude: -Infinity },
    { satellites: NaN },
    { satellites: Infinity }
  ];

  for (const badValue of nonFiniteCases) {
    const req = createRequest({
      body: { records: [createValidRecord(badValue)] },
      rawJson: true
    });
    const res = await handleDeviceLocationSync(req, { supabaseAdmin: mock });

    assert.equal(res.status, 400, `Expected 400 for non-finite field: ${JSON.stringify(badValue)}`);
    const data = await res.json();
    assert.match(data.error, /latitude|longitude|altitude|satellites|Validation failed/i);
  }
});

test('device-location-sync: rejects raw wire payloads with literal NaN/Infinity with 400', async () => {
  const mock = createMockSupabaseAdmin();
  const rawMalformedPayload = '{"records":[{"timestamp":"2026-11-23T03:39:28Z","latitude":NaN,"longitude":75.35287}]}';

  const req = createRequest({ body: rawMalformedPayload });
  const res = await handleDeviceLocationSync(req, { supabaseAdmin: mock });

  assert.equal(res.status, 400);
  const data = await res.json();
  assert.match(data.error, /invalid json payload/i);
});

// ============================================================================
// 10. Invalid Altitude
// ============================================================================
test('device-location-sync: rejects non-numeric altitude values with 400', async () => {
  const mock = createMockSupabaseAdmin();
  const badAltitudes = ['615.0', true, [615], { alt: 615 }];

  for (const altitude of badAltitudes) {
    const req = createRequest({ body: { records: [createValidRecord({ altitude })] } });
    const res = await handleDeviceLocationSync(req, { supabaseAdmin: mock });

    assert.equal(res.status, 400, `Expected 400 for bad altitude: ${JSON.stringify(altitude)}`);
    const data = await res.json();
    assert.match(data.error, /altitude/i);
  }
});

test('device-location-sync: accepts null, omitted, negative and high altitudes', async () => {
  const mock = createMockSupabaseAdmin();
  const validAltitudes = [
    null,
    undefined,
    -430.5,    // Dead Sea
    0.0,       // Sea level
    8848.86    // Mt. Everest
  ];

  for (let i = 0; i < validAltitudes.length; i++) {
    const alt = validAltitudes[i];
    const rec = createValidRecord({ timestamp: `2026-11-23T05:${String(i).padStart(2, '0')}:00Z` });
    if (alt !== undefined) {
      rec.altitude = alt;
    } else {
      delete rec.altitude;
    }

    const req = createRequest({ body: { records: [rec] } });
    const res = await handleDeviceLocationSync(req, { supabaseAdmin: mock });

    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
  }
});

// ============================================================================
// 11. Invalid Satellite Count
// ============================================================================
test('device-location-sync: rejects negative, float, out-of-bounds, or non-integer satellites with 400', async () => {
  const mock = createMockSupabaseAdmin();
  const badSatellites = [-1, 32768, 4.5, '6', null, true, {}];

  for (const satellites of badSatellites) {
    const req = createRequest({ body: { records: [createValidRecord({ satellites })] } });
    const res = await handleDeviceLocationSync(req, { supabaseAdmin: mock });

    assert.equal(res.status, 400, `Expected 400 for satellites: ${JSON.stringify(satellites)}`);
    const data = await res.json();
    assert.match(data.error, /satellites/i);
  }
});

test('device-location-sync: accepts valid satellite counts including 0 and boundary smallint 32767', async () => {
  const mock = createMockSupabaseAdmin();
  const validSats = [0, 1, 6, 12, 32767];

  for (let i = 0; i < validSats.length; i++) {
    const satellites = validSats[i];
    const req = createRequest({
      body: {
        records: [createValidRecord({
          satellites,
          timestamp: `2026-11-23T06:${String(i).padStart(2, '0')}:00Z`
        })]
      }
    });
    const res = await handleDeviceLocationSync(req, { supabaseAdmin: mock });

    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
  }
});

// ============================================================================
// 12. Duplicate Records and Retry Behavior
// ============================================================================
test('device-location-sync: retrying an identical batch is idempotent and reports duplicates', async () => {
  const mock = createMockSupabaseAdmin();
  const records = [
    createValidRecord({ timestamp: '2026-11-23T03:39:28Z' }),
    createValidRecord({ timestamp: '2026-11-23T03:40:28Z' })
  ];

  // First call: both records are new
  const req1 = createRequest({ body: { records } });
  const res1 = await handleDeviceLocationSync(req1, { supabaseAdmin: mock });
  assert.equal(res1.status, 200);
  const data1 = await res1.json();
  assert.equal(data1.ok, true);
  assert.equal(data1.processed, 2);
  assert.equal(data1.inserted, 2);
  assert.equal(data1.duplicates, 0);

  // Second call (retry): both records already exist in database
  const req2 = createRequest({ body: { records } });
  const res2 = await handleDeviceLocationSync(req2, { supabaseAdmin: mock });
  assert.equal(res2.status, 200);
  const data2 = await res2.json();
  assert.equal(data2.ok, true);
  assert.equal(data2.processed, 2);
  assert.equal(data2.inserted, 0);
  assert.equal(data2.duplicates, 2);
});

test('device-location-sync: handles duplicate timestamps within the same batch safely', async () => {
  const mock = createMockSupabaseAdmin();
  const records = [
    createValidRecord({ timestamp: '2026-11-23T03:39:28Z', latitude: 19.90591 }),
    createValidRecord({ timestamp: '2026-11-23T03:39:28Z', latitude: 19.90592 }), // duplicate timestamp in-batch
    createValidRecord({ timestamp: '2026-11-23T03:40:28Z', latitude: 19.90589 })
  ];

  const req = createRequest({ body: { records } });
  const res = await handleDeviceLocationSync(req, { supabaseAdmin: mock });

  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.processed, 3);
  assert.equal(data.inserted, 2);
  assert.equal(data.duplicates, 1);

  // Database upsert received only deduplicated rows to prevent Postgres multi-row conflict error
  assert.equal(mock.calls.upsertCalls[0].rows.length, 2);
});

// ============================================================================
// 13. Database Insertion Errors
// ============================================================================
test('device-location-sync: returns 500 when database upsert fails without leaking internal details', async () => {
  const mock = createMockSupabaseAdmin({
    insertError: { message: 'connection pool timeout: host pg-master.internal' }
  });

  const req = createRequest();
  const res = await handleDeviceLocationSync(req, { supabaseAdmin: mock });

  assert.equal(res.status, 500);
  const data = await res.json();
  assert.equal(data.error, 'Database error storing location records');
  assert.doesNotMatch(data.error, /pg-master|internal|timeout/i);
});

test('device-location-sync: returns 500 when device query fails without leaking internal details', async () => {
  const mock = createMockSupabaseAdmin({
    deviceError: { message: 'table rj_devices locked by vacuum' }
  });

  const req = createRequest();
  const res = await handleDeviceLocationSync(req, { supabaseAdmin: mock });

  assert.equal(res.status, 500);
  const data = await res.json();
  assert.equal(data.error, 'Internal server error');
  assert.doesNotMatch(data.error, /vacuum|locked/i);
});

// ============================================================================
// 14. OPTIONS and Unsupported HTTP Methods
// ============================================================================
test('device-location-sync: handles CORS OPTIONS preflight request with 200 and headers', async () => {
  const req = new Request('https://test.supabase.co/functions/v1/device-location-sync', {
    method: 'OPTIONS'
  });

  const res = await handleDeviceLocationSync(req);
  assert.equal(res.status, 200);
  const text = await res.text();
  assert.equal(text, 'ok');
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
  assert.equal(res.headers.get('Access-Control-Allow-Methods'), 'POST, OPTIONS');
});

test('device-location-sync: rejects unsupported HTTP methods with 405', async () => {
  const unsupportedMethods = ['GET', 'PUT', 'DELETE', 'PATCH'];

  for (const method of unsupportedMethods) {
    const req = createRequest({ method });
    const res = await handleDeviceLocationSync(req);

    assert.equal(res.status, 405, `Expected 405 for method ${method}`);
    const data = await res.json();
    assert.match(data.error, /method not allowed/i);
  }
});
