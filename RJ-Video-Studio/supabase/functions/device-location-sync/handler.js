const nodeSupabasePkg = ['@supabase', 'supabase-js'].join('/');
const { createClient } = typeof Deno !== 'undefined'
  ? await import('npm:@supabase/supabase-js@2')
  : await import(nodeSupabasePkg);

export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

export async function hashToken(token) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function getEnv(key) {
  if (typeof Deno !== 'undefined' && Deno?.env?.get) {
    return Deno.env.get(key);
  }
  if (typeof process !== 'undefined' && process.env) {
    return process.env[key];
  }
  return undefined;
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      ...corsHeaders
    }
  });
}

const DEVICE_TOKEN_REGEX = /^[0-9a-f]{64}$/;
const ISO_TIMESTAMP_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const MAX_BATCH_SIZE = 20;
const FORBIDDEN_IDENTITY_KEYS = ['user_id', 'userId', 'device_id', 'deviceId', 'owner_id', 'ownerId'];

export async function handleDeviceLocationSync(req, deps = {}) {
  // 1. CORS Preflight
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  // 2. HTTP Method Check
  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed. Use POST.' }, 405);
  }

  // 3. Authorization Header Extraction & Validation
  const authHeader = req.headers.get('Authorization') || req.headers.get('authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return jsonResponse({ error: 'Unauthorized: Missing or malformed Authorization header' }, 401);
  }

  const rawToken = authHeader.slice(7).trim();
  if (!DEVICE_TOKEN_REGEX.test(rawToken)) {
    return jsonResponse({ error: 'Unauthorized: Invalid device token format' }, 401);
  }

  // 4. Token Hashing & Database Authentication
  const tokenHash = await hashToken(rawToken);

  let supabaseAdmin = deps.supabaseAdmin;
  if (!supabaseAdmin) {
    const supabaseUrl = deps.supabaseUrl || getEnv('SUPABASE_URL');
    const serviceRoleKey = deps.serviceRoleKey || getEnv('SUPABASE_SERVICE_ROLE_KEY');
    if (!supabaseUrl || !serviceRoleKey) {
      return jsonResponse({ error: 'Internal server configuration error' }, 500);
    }
    supabaseAdmin = createClient(supabaseUrl, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false }
    });
  }

  const { data: device, error: deviceError } = await supabaseAdmin
    .from('rj_devices')
    .select('user_id, device_id, status')
    .eq('device_token_hash', tokenHash)
    .maybeSingle();

  if (deviceError) {
    return jsonResponse({ error: 'Internal server error' }, 500);
  }

  if (!device) {
    return jsonResponse({ error: 'Unauthorized: Device not found' }, 401);
  }

  if (device.status !== 'active') {
    return jsonResponse({ error: 'Forbidden: Device is not active' }, 403);
  }

  // 5. Payload Parsing & Schema Validation
  let body;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON payload' }, 400);
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse({ error: 'Payload must be a JSON object' }, 400);
  }

  // Strictly disallow client-supplied identity fields in request payload
  for (const key of FORBIDDEN_IDENTITY_KEYS) {
    if (key in body) {
      return jsonResponse({ error: `Payload must not contain ${key}` }, 400);
    }
  }

  if (!('records' in body) || !Array.isArray(body.records)) {
    return jsonResponse({ error: 'Invalid payload: "records" must be an array' }, 400);
  }

  if (body.records.length === 0) {
    return jsonResponse({ error: 'Batch must contain at least 1 record' }, 400);
  }

  if (body.records.length > MAX_BATCH_SIZE) {
    return jsonResponse({ error: `Batch size exceeds maximum limit of ${MAX_BATCH_SIZE} records` }, 400);
  }

  // 6. Record-by-Record Validation
  const validatedRecords = [];
  for (let i = 0; i < body.records.length; i++) {
    const rec = body.records[i];
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) {
      return jsonResponse({ error: `Record at index ${i} must be a JSON object` }, 400);
    }

    // Disallow identity fields inside individual records
    for (const key of FORBIDDEN_IDENTITY_KEYS) {
      if (key in rec) {
        return jsonResponse({ error: `Record at index ${i} must not contain ${key}` }, 400);
      }
    }

    // Timestamp validation: ISO 8601 with explicit timezone
    if (typeof rec.timestamp !== 'string') {
      return jsonResponse({ error: `Record at index ${i}: timestamp must be an ISO 8601 string` }, 400);
    }
    if (!ISO_TIMESTAMP_REGEX.test(rec.timestamp) || Number.isNaN(Date.parse(rec.timestamp))) {
      return jsonResponse({
        error: `Record at index ${i}: timestamp must be a valid ISO 8601 timestamp with an explicit timezone`
      }, 400);
    }
    const recordedAt = new Date(rec.timestamp).toISOString();

    // Latitude validation: finite number between -90 and 90
    if (typeof rec.latitude !== 'number' || !Number.isFinite(rec.latitude) || rec.latitude < -90.0 || rec.latitude > 90.0) {
      return jsonResponse({ error: `Record at index ${i}: latitude must be a finite number between -90 and 90` }, 400);
    }

    // Longitude validation: finite number between -180 and 180
    if (typeof rec.longitude !== 'number' || !Number.isFinite(rec.longitude) || rec.longitude < -180.0 || rec.longitude > 180.0) {
      return jsonResponse({ error: `Record at index ${i}: longitude must be a finite number between -180 and 180` }, 400);
    }

    // Altitude validation: null or finite number
    let altitude = null;
    if (rec.altitude !== undefined && rec.altitude !== null) {
      if (typeof rec.altitude !== 'number' || !Number.isFinite(rec.altitude)) {
        return jsonResponse({ error: `Record at index ${i}: altitude must be null or a finite number` }, 400);
      }
      altitude = rec.altitude;
    }

    // Satellites validation: non-negative integer within smallint range (0..32767)
    let satellites = 0;
    if (rec.satellites !== undefined) {
      if (typeof rec.satellites !== 'number' || !Number.isInteger(rec.satellites) || rec.satellites < 0 || rec.satellites > 32767) {
        return jsonResponse({ error: `Record at index ${i}: satellites must be a non-negative integer between 0 and 32767` }, 400);
      }
      satellites = rec.satellites;
    }

    validatedRecords.push({
      recorded_at: recordedAt,
      latitude: rec.latitude,
      longitude: rec.longitude,
      altitude,
      satellites
    });
  }

  // 7. Deduplication & Batch Preparation
  // Map unique records by normalized timestamp to handle within-batch duplicates
  const uniqueByTime = new Map();
  let inBatchDuplicates = 0;
  for (const r of validatedRecords) {
    if (uniqueByTime.has(r.recorded_at)) {
      inBatchDuplicates++;
    }
    uniqueByTime.set(r.recorded_at, r);
  }

  const rows = Array.from(uniqueByTime.values()).map((r) => ({
    user_id: device.user_id,
    device_id: device.device_id,
    recorded_at: r.recorded_at,
    latitude: r.latitude,
    longitude: r.longitude,
    altitude: r.altitude,
    satellites: r.satellites
  }));

  // 8. Database Upsert with Duplicate-Ignore Behavior
  const query = supabaseAdmin
    .from('rj_device_locations')
    .upsert(rows, {
      onConflict: 'device_id,recorded_at',
      ignoreDuplicates: true
    });

  let result;
  if (typeof query.select === 'function') {
    result = await query.select('id');
  } else {
    result = await query;
  }

  const { data: insertedRows, error: insertError } = result || {};

  if (insertError) {
    return jsonResponse({ error: 'Database error storing location records' }, 500);
  }

  // 9. Response Formation
  const responseData = {
    ok: true,
    processed: validatedRecords.length
  };

  if (Array.isArray(insertedRows)) {
    const insertedCount = insertedRows.length;
    const dbDuplicates = rows.length - insertedCount;
    responseData.inserted = insertedCount;
    responseData.duplicates = inBatchDuplicates + dbDuplicates;
  }

  return jsonResponse(responseData, 200);
}
