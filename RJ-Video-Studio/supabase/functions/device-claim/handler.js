const nodeSupabasePkg = ['@supabase', 'supabase-js'].join('/');
const { createClient } = typeof Deno !== 'undefined'
  ? await import('npm:@supabase/supabase-js@2')
  : await import(nodeSupabasePkg);

const CANONICAL_MAC_REGEX = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/;
const DEVICE_ID_REGEX = /^[A-Za-z0-9-]{1,64}$/;
const ALPHANUMERIC = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

export function isValidMacAddress(mac) {
  return typeof mac === 'string' && CANONICAL_MAC_REGEX.test(mac);
}

export function isValidDeviceId(id) {
  return typeof id === 'string' && DEVICE_ID_REGEX.test(id);
}

export function generateSetupSecret(length = 32) {
  const bytes = new Uint8Array(length * 2);
  let secret = '';
  while (secret.length < length) {
    crypto.getRandomValues(bytes);
    for (let i = 0; i < bytes.length && secret.length < length; i++) {
      const byte = bytes[i];
      // 62 * 4 = 248. Reject >= 248 to avoid modulo bias
      if (byte < 248) {
        secret += ALPHANUMERIC[byte % 62];
      }
    }
  }
  return secret;
}

export async function hashSecret(secret) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(secret));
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

export async function handleDeviceClaim(req, deps = {}) {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed. Use POST.' }, 405);
  }

  const authHeader = req.headers.get('Authorization') || req.headers.get('authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return jsonResponse({ error: 'Unauthorized: Missing or malformed Authorization header' }, 401);
  }
  const token = authHeader.slice(7).trim();
  if (!token) {
    return jsonResponse({ error: 'Unauthorized: Missing token in Authorization header' }, 401);
  }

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

  const { data: userData, error: authError } = await supabaseAdmin.auth.getUser(token);
  if (authError || !userData?.user?.id) {
    return jsonResponse({ error: 'Unauthorized: Invalid or expired owner session' }, 401);
  }
  const ownerId = userData.user.id;

  let body;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON payload' }, 400);
  }

  if (!body || typeof body !== 'object') {
    return jsonResponse({ error: 'Invalid JSON payload. Object expected.' }, 400);
  }

  const mac = body.mac || body.mac_address;
  const deviceId = body.device_id || body.deviceId;

  if (!isValidMacAddress(mac)) {
    return jsonResponse({
      error: 'Invalid MAC address format. Expected canonical uppercase colon-separated format (e.g. 02:00:00:00:00:0A).'
    }, 400);
  }

  if (!isValidDeviceId(deviceId)) {
    return jsonResponse({
      error: 'Invalid device_id. Must be 1–64 alphanumeric characters or hyphens.'
    }, 400);
  }

  const { data: existingDevices, error: deviceCheckError } = await supabaseAdmin
    .from('rj_devices')
    .select('user_id, status')
    .eq('mac_address', mac);

  if (deviceCheckError) {
    return jsonResponse({ error: 'Could not verify device registration status' }, 500);
  }

  if (existingDevices && existingDevices.length > 0) {
    const deviceRecord = existingDevices[0];
    if (deviceRecord.user_id === ownerId) {
      return jsonResponse({
        error: 'This device is already registered to your account. Re-pairing is not yet supported.'
      }, 409);
    } else {
      return jsonResponse({
        error: 'This device is already registered to another owner.'
      }, 409);
    }
  }

  const nowIso = new Date().toISOString();
  await supabaseAdmin
    .from('rj_device_claims')
    .delete()
    .lte('expires_at', nowIso);

  const { data: existingClaims, error: claimsCheckError } = await supabaseAdmin
    .from('rj_device_claims')
    .select('owner_id, expires_at')
    .eq('mac_address', mac);

  if (claimsCheckError) {
    return jsonResponse({ error: 'Could not check existing claims' }, 500);
  }

  if (existingClaims && existingClaims.length > 0) {
    const claim = existingClaims[0];
    if (claim.owner_id !== ownerId) {
      return jsonResponse({
        error: 'An active registration claim for this device already exists under another account.'
      }, 409);
    }
  }

  await supabaseAdmin
    .from('rj_device_claims')
    .delete()
    .eq('owner_id', ownerId);

  const setupSecret = generateSetupSecret(32);
  const passwordHash = await hashSecret(setupSecret);
  const createdAt = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();

  const { error: insertError } = await supabaseAdmin
    .from('rj_device_claims')
    .insert({
      owner_id: ownerId,
      mac_address: mac,
      password_hash: passwordHash,
      device_id: deviceId,
      created_at: createdAt,
      expires_at: expiresAt
    });

  if (insertError) {
    if (insertError.code === '23505' || String(insertError.message).includes('unique constraint')) {
      return jsonResponse({
        error: 'A conflict occurred while creating the claim. Please retry.'
      }, 409);
    }
    return jsonResponse({ error: 'Failed to create device claim.' }, 500);
  }

  return jsonResponse({
    device_id: deviceId,
    mac_address: mac,
    setup_secret: setupSecret,
    expires_at: expiresAt
  }, 200);
}
