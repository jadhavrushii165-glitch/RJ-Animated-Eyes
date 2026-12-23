const nodeSupabasePkg = ['@supabase', 'supabase-js'].join('/');
const { createClient } = typeof Deno !== 'undefined'
  ? await import('npm:@supabase/supabase-js@2')
  : await import(nodeSupabasePkg);

export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

export const MAX_CELEBRATIONS = 20;
export const MAX_MESSAGE_LENGTH = 240;
export const MAX_NAME_LENGTH = 40;
export const MAX_RESPONSE_BYTES = 4096;

const DEVICE_TOKEN_REGEX = /^[0-9a-f]{64}$/;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const VALID_CELEBRATION_TYPES = new Set(['birthday', 'anniversary', 'festival', 'custom']);
const textEncoder = new TextEncoder();

export async function hashToken(token) {
  const digest = await crypto.subtle.digest('SHA-256', textEncoder.encode(token));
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

/**
 * Normalize control whitespace and keep printable ASCII for U8g2 OLED fonts.
 */
export function sanitizeDisplayText(value, maxLength) {
  if (typeof value !== 'string') return '';
  const collapsed = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (collapsed.length <= maxLength) return collapsed;
  return collapsed.slice(0, maxLength).trimEnd();
}

export async function handleDeviceDisplaySync(req, deps = {}) {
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

  const rawToken = authHeader.slice(7).trim();
  if (!DEVICE_TOKEN_REGEX.test(rawToken)) {
    return jsonResponse({ error: 'Unauthorized: Invalid device token format' }, 401);
  }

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

  // Strictly resolve device_id and owner user_id from verified token hash (ignore any request body).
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

  const { data: messageRow, error: messageError } = await supabaseAdmin
    .from('rj_device_messages')
    .select('message_text, enabled, updated_at')
    .eq('device_id', device.device_id)
    .eq('user_id', device.user_id)
    .maybeSingle();

  if (messageError) {
    return jsonResponse({ error: 'Failed to retrieve device display message' }, 500);
  }

  const rawEnabled = Boolean(messageRow?.enabled);
  const cleanMessageText = rawEnabled
    ? sanitizeDisplayText(messageRow?.message_text || '', MAX_MESSAGE_LENGTH)
    : '';
  const message = {
    enabled: rawEnabled && cleanMessageText.length > 0,
    text: rawEnabled && cleanMessageText.length > 0 ? cleanMessageText : '',
    updated_at: messageRow?.updated_at || null
  };

  const limit = Math.min(
    Math.max(1, Number(deps.limit) || MAX_CELEBRATIONS),
    MAX_CELEBRATIONS
  );

  const { data: celebrationRows, error: celebrationsError } = await supabaseAdmin
    .from('rj_device_celebrations')
    .select('id, name, celebration_date, celebration_type, enabled, repeat_yearly')
    .eq('device_id', device.device_id)
    .eq('user_id', device.user_id)
    .eq('enabled', true)
    .order('celebration_date', { ascending: true })
    .order('id', { ascending: true })
    .limit(limit);

  if (celebrationsError) {
    return jsonResponse({ error: 'Failed to retrieve device celebrations' }, 500);
  }

  const celebrations = [];
  for (const row of (celebrationRows || [])) {
    if (!row || row.enabled !== true) continue;
    const cleanName = sanitizeDisplayText(row.name || '', MAX_NAME_LENGTH);
    const cleanDate = typeof row.celebration_date === 'string' ? row.celebration_date.trim() : '';
    const cleanType = typeof row.celebration_type === 'string' ? row.celebration_type.trim() : '';
    if (!cleanName || !ISO_DATE_REGEX.test(cleanDate) || !VALID_CELEBRATION_TYPES.has(cleanType)) {
      continue;
    }
    celebrations.push({
      id: row.id,
      name: cleanName,
      date: cleanDate,
      type: cleanType,
      enabled: true,
      repeat_yearly: Boolean(row.repeat_yearly)
    });
  }

  const nowDate = deps.now ? new Date(deps.now()) : new Date();
  const maxBytes = Math.max(512, Number(deps.maxResponseBytes) || MAX_RESPONSE_BYTES);
  const responseData = {
    ok: true,
    device_id: device.device_id,
    server_time_iso: nowDate.toISOString(),
    message,
    celebrations
  };

  while (
    textEncoder.encode(JSON.stringify(responseData)).length > maxBytes &&
    responseData.celebrations.length > 0
  ) {
    responseData.celebrations.pop();
    responseData.celebrations_truncated = true;
  }

  return jsonResponse(responseData);
}
