const nodeSupabasePkg = ['@supabase', 'supabase-js'].join('/');
const { createClient } = typeof Deno !== 'undefined'
  ? await import('npm:@supabase/supabase-js@2')
  : await import(nodeSupabasePkg);

export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

export const CANONICAL_UUID_REGEX = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * Constant-time string comparison using fixed-length SHA-256 digests.
 * Avoids timing side-channel attacks on both string length and content.
 */
export async function constantTimeCompare(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') {
    return false;
  }
  const encoder = new TextEncoder();
  const hashA = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(a)));
  const hashB = new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(b)));

  let mismatch = 0;
  for (let i = 0; i < 32; i++) {
    mismatch |= hashA[i] ^ hashB[i];
  }
  return mismatch === 0;
}

export function parseJwtPayload(token) {
  try {
    if (typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    let base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    while (base64.length % 4 !== 0) base64 += '=';
    const json = typeof atob !== 'undefined'
      ? atob(base64)
      : Buffer.from(base64, 'base64').toString('utf8');
    return JSON.parse(json);
  } catch {
    return null;
  }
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

export async function handleMarkersAuth(req, deps = {}) {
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

  // 1. Authenticate user cryptographically against Supabase Auth
  const { data: userData, error: authError } = await supabaseAdmin.auth.getUser(token);
  if (authError || !userData?.user?.id) {
    return jsonResponse({ error: 'Unauthorized: Invalid or expired owner token' }, 401);
  }

  // 2. Extract and validate session_id claim from verified JWT
  const claims = parseJwtPayload(token);
  if (!claims || claims.sub !== userData.user.id) {
    return jsonResponse({ error: 'Unauthorized: Token claims mismatch' }, 401);
  }

  const sessionId = claims.session_id;
  if (!sessionId || typeof sessionId !== 'string' || !CANONICAL_UUID_REGEX.test(sessionId)) {
    return jsonResponse({ error: 'Unauthorized: Valid session_id claim missing from token' }, 401);
  }

  const userId = userData.user.id;

  // 3. Parse and route body action (strictly ignore any body-supplied user_id or session_id)
  let body;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON body' }, 400);
  }

  const action = body?.action || 'unlock';

  if (action === 'unlock') {
    const password = body?.password;
    if (typeof password !== 'string' || password.length === 0) {
      return jsonResponse({ error: 'Password is required' }, 400);
    }

    // Check if account is currently locked out
    const lockoutRes = await supabaseAdmin.rpc('check_markers_lockout', { p_user_id: userId });
    if (lockoutRes.error) {
      return jsonResponse({ error: `Lockout check failed: ${lockoutRes.error.message}` }, 500);
    }
    if (lockoutRes.data?.locked_out) {
      return jsonResponse({
        ok: false,
        error: 'LOCKED_OUT',
        locked_until: lockoutRes.data.locked_until
      }, 403);
    }

    const expectedPassword = deps.expectedPassword !== undefined
      ? deps.expectedPassword
      : getEnv('MARKERS_PASSWORD');

    if (typeof expectedPassword !== 'string' || expectedPassword.length === 0) {
      return jsonResponse({ error: 'Server configuration error: Markers password not configured' }, 500);
    }

    // Constant-time password comparison
    const isValid = await constantTimeCompare(password, expectedPassword);

    // Record attempt atomically via service-role RPC
    const attemptRes = await supabaseAdmin.rpc('record_markers_auth_attempt', {
      p_user_id: userId,
      p_session_id: sessionId,
      p_is_valid: isValid
    });

    if (attemptRes.error) {
      return jsonResponse({ error: `Failed to record auth attempt: ${attemptRes.error.message}` }, 500);
    }

    const result = attemptRes.data;
    const httpStatus = result?.ok ? 200 : (result?.error === 'TOO_MANY_FAILED_ATTEMPTS' || result?.error === 'LOCKED_OUT' ? 403 : 401);
    return jsonResponse(result, httpStatus);
  }

  if (action === 'lock') {
    const revokeRes = await supabaseAdmin.rpc('revoke_markers_session', { p_session_id: sessionId });
    if (revokeRes.error) {
      return jsonResponse({ error: `Failed to revoke session: ${revokeRes.error.message}` }, 500);
    }
    return jsonResponse({ ok: true, locked: true }, 200);
  }

  if (action === 'status') {
    const statusRes = await supabaseAdmin.rpc('get_markers_session_status', {
      p_user_id: userId,
      p_session_id: sessionId
    });
    if (statusRes.error) {
      return jsonResponse({ error: `Status check failed: ${statusRes.error.message}` }, 500);
    }
    return jsonResponse(statusRes.data || { unlocked: false, locked_out: false }, 200);
  }

  return jsonResponse({ error: `Invalid action "${action}". Supported: unlock, lock, status` }, 400);
}
