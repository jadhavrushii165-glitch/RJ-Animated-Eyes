const nodeSupabasePkg = ['@supabase', 'supabase-js'].join('/');
const { createClient } = typeof Deno !== 'undefined'
  ? await import('npm:@supabase/supabase-js@2')
  : await import(nodeSupabasePkg);

const CANONICAL_MAC_REGEX = /^([0-9A-F]{2}:){5}[0-9A-F]{2}$/;
const DEVICE_ID_REGEX = /^[A-Za-z0-9-]{1,64}$/;
const SETUP_SECRET_REGEX = /^[A-Za-z0-9]{32}$/;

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

export function isValidSetupSecret(secret) {
  return typeof secret === 'string' && SETUP_SECRET_REGEX.test(secret);
}

export function generateDeviceToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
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

export async function handleDeviceEnroll(req, deps = {}) {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }

  if (req.method !== 'POST') {
    return jsonResponse({ error: 'Method not allowed. Use POST.' }, 405);
  }

  // Extract setup secret from Authorization header: Authorization: Bearer <setup_secret>
  const authHeader = req.headers.get('Authorization') || req.headers.get('authorization');
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return jsonResponse({ error: 'Unauthorized: Missing or malformed Authorization header' }, 401);
  }

  const headerSecret = authHeader.slice(7).trim();
  if (!isValidSetupSecret(headerSecret)) {
    return jsonResponse({ error: 'Unauthorized: Invalid setup secret format' }, 401);
  }

  // Parse JSON request body
  let body;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON payload' }, 400);
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse({ error: 'Invalid JSON payload. Object expected.' }, 400);
  }

  // Explicitly disallow client-supplied user_id or owner_id
  if (
    body.user_id !== undefined ||
    body.userId !== undefined ||
    body.owner_id !== undefined ||
    body.ownerId !== undefined
  ) {
    return jsonResponse({ error: 'Invalid payload: user_id or owner_id must not be provided.' }, 400);
  }

  // If setup_secret is also provided in the body, it must match the Authorization header
  const bodySecret = body.setup_secret ?? body.setupSecret;
  if (bodySecret !== undefined && bodySecret !== headerSecret) {
    return jsonResponse({ error: 'Unauthorized: Setup secret mismatch between header and body.' }, 401);
  }

  const mac = body.mac || body.mac_address;
  const deviceId = body.device_id || body.deviceId;

  if (!isValidMacAddress(mac)) {
    return jsonResponse({
      error: 'Invalid MAC address format. Expected canonical uppercase colon-separated format (e.g. D8:BF:C0:9B:6F:B8).'
    }, 400);
  }

  if (!isValidDeviceId(deviceId)) {
    return jsonResponse({
      error: 'Invalid device_id. Must be 1–64 alphanumeric characters or hyphens.'
    }, 400);
  }

  // Generate 32-byte cryptographically secure device bearer token
  const rawDeviceToken = deps.generateToken ? deps.generateToken() : generateDeviceToken();
  const secretHash = await hashSecret(headerSecret);
  const tokenHash = await hashSecret(rawDeviceToken);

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

  // Atomically verify claim, consume claim, and register device via database RPC
  const { data, error } = await supabaseAdmin.rpc('enroll_rj_device', {
    p_mac: mac,
    p_device_id: deviceId,
    p_setup_secret_hash: secretHash,
    p_device_token_hash: tokenHash
  });

  if (error) {
    const msg = String(error.message || '');
    if (
      msg.includes('CLAIM_NOT_FOUND') ||
      msg.includes('CLAIM_EXPIRED') ||
      msg.includes('INVALID_SECRET') ||
      msg.includes('DEVICE_ID_MISMATCH')
    ) {
      // Generic authentication error prevents leaking whether MAC or secret was valid
      return jsonResponse({ error: 'Invalid or expired setup credentials' }, 401);
    }

    if (
      msg.includes('DEVICE_ALREADY_REGISTERED') ||
      msg.includes('OWNER_ALREADY_HAS_ACTIVE_DEVICE') ||
      msg.includes('OWNER_ALREADY_HAS_REGISTERED_DEVICE') ||
      msg.includes('OWNER_DEVICE_REVOKED') ||
      msg.includes('INVALID_OWNER_DEVICE_STATE') ||
      msg.includes('DEVICE_ID_ALREADY_IN_USE') ||
      msg.includes('TOKEN_HASH_ALREADY_IN_USE') ||
      error.code === '23505' ||
      msg.includes('unique constraint')
    ) {
      return jsonResponse({ error: 'Device or identifier already registered' }, 409);
    }

    return jsonResponse({ error: 'Failed to enroll device' }, 500);
  }

  // Return the raw device token once to the physical device.
  // The raw token is stored in ESP32 NVS; only its SHA-256 hash is in the database.
  return jsonResponse({
    device_token: rawDeviceToken,
    device_id: deviceId,
    mac_address: mac,
    status: 'active'
  }, 200);
}
