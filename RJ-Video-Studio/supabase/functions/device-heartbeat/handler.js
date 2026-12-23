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

export async function handleDeviceHeartbeat(req, deps = {}) {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed. Use POST.' }, 405);
  }

  // Extract device token from Authorization header: Authorization: Bearer <device_token>
  const authHeader = req.headers.get('Authorization') || req.headers.get('authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return jsonResponse({ error: 'Unauthorized: Missing or malformed Authorization header' }, 401);
  }

  const rawToken = authHeader.slice(7).trim();
  if (!DEVICE_TOKEN_REGEX.test(rawToken)) {
    return jsonResponse({ error: 'Unauthorized: Invalid device token format' }, 401);
  }

  // Hash the device token — never store or log the raw value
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

  // Parse optional body from device: { auto_record: true/false }
  let reportedAutoRecord;
  try {
    const body = await req.json();
    if (typeof body?.auto_record === 'boolean') {
      reportedAutoRecord = body.auto_record;
    }
  } catch {
    // Body is optional or empty
  }

  // Find the device by its token hash and verify it is active
  let device = null;
  let hasSettingsColumns = true;
  const selectResult = await supabaseAdmin
    .from('rj_devices')
    .select('user_id, device_id, status, desired_auto_record, auto_record_enabled')
    .eq('device_token_hash', tokenHash)
    .maybeSingle();

  if (selectResult.error) {
    // Fallback if migration has not been applied yet
    const fallbackResult = await supabaseAdmin
      .from('rj_devices')
      .select('user_id, device_id, status')
      .eq('device_token_hash', tokenHash)
      .maybeSingle();

    if (fallbackResult.error) {
      return jsonResponse({ error: 'Internal server error' }, 500);
    }
    device = fallbackResult.data;
    hasSettingsColumns = false;
  } else {
    device = selectResult.data;
  }

  if (!device) {
    return jsonResponse({ error: 'Unauthorized: Device not found' }, 401);
  }

  if (device.status !== 'active') {
    return jsonResponse({ error: 'Forbidden: Device is not active' }, 403);
  }

  // Build update payload
  const updatePayload = { last_seen_at: new Date().toISOString() };
  if (hasSettingsColumns && typeof reportedAutoRecord === 'boolean') {
    updatePayload.auto_record_enabled = reportedAutoRecord;
    // Clear desired_auto_record when reported matches desired
    if (device.desired_auto_record === reportedAutoRecord) {
      updatePayload.desired_auto_record = null;
    }
  }

  // Update last_seen_at to the current server timestamp (and settings if applicable)
  const { error: updateError } = await supabaseAdmin
    .from('rj_devices')
    .update(updatePayload)
    .eq('user_id', device.user_id);

  if (updateError) {
    return jsonResponse({ error: 'Failed to update heartbeat' }, 500);
  }

  const responseData = { ok: true, device_id: device.device_id };
  if (hasSettingsColumns) {
    if (typeof device.desired_auto_record === 'boolean' && device.desired_auto_record !== reportedAutoRecord) {
      responseData.set_auto_record = device.desired_auto_record;
    } else if (typeof reportedAutoRecord === 'boolean') {
      responseData.auto_record_enabled = reportedAutoRecord;
    }
  }

  return jsonResponse(responseData);
}
