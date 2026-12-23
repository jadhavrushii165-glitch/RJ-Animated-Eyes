const nodeSupabasePkg = ['@supabase', 'supabase-js'].join('/');
const { createClient } = typeof Deno !== 'undefined'
  ? await import('npm:@supabase/supabase-js@2')
  : await import(nodeSupabasePkg);

export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS'
};

export const MAX_SYNC_PHOTOS = 30;
export const PHOTO_XBM_BYTES = 1024;
export const PHOTO_ID_REGEX = /^[0-9a-f]{16}$/;
export const STORAGE_BUCKET = 'rj-photos';
export const DEFAULT_URL_EXPIRY_SECONDS = 900;

const DEVICE_TOKEN_REGEX = /^[0-9a-f]{64}$/;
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

export function sanitizePhotoTitle(value, maxLength = 40) {
  if (typeof value !== 'string') return 'RJ_Photo';
  const cleaned = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!cleaned) return 'RJ_Photo';
  return cleaned.length <= maxLength ? cleaned : cleaned.slice(0, maxLength).trimEnd();
}

export async function handleDevicePhotoSync(req, deps = {}) {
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

  const requestedLimit = Number(deps.limit) || MAX_SYNC_PHOTOS;
  const limit = Math.min(Math.max(1, requestedLimit), MAX_SYNC_PHOTOS);

  const { data: rows, error: photosError } = await supabaseAdmin
    .from('rj_device_photos')
    .select('photo_id, filename, storage_path, file_size, created_at, updated_at')
    .eq('owner_id', device.user_id)
    .eq('device_id', device.device_id)
    .order('created_at', { ascending: false })
    .order('photo_id', { ascending: true })
    .limit(limit);

  if (photosError) {
    return jsonResponse({ error: 'Failed to retrieve device photos' }, 500);
  }

  const expiresIn = Number(deps.expiresIn) || DEFAULT_URL_EXPIRY_SECONDS;
  const photos = [];

  for (const row of (rows || [])) {
    if (!row || typeof row.photo_id !== 'string' || !PHOTO_ID_REGEX.test(row.photo_id)) {
      continue;
    }
    if (Number(row.file_size) !== PHOTO_XBM_BYTES) {
      continue;
    }

    const expectedPath = `${device.user_id}/${device.device_id}/${row.photo_id}.xbm`;
    if (row.storage_path !== expectedPath) {
      continue;
    }

    const { data: signedData, error: signError } = await supabaseAdmin
      .storage
      .from(STORAGE_BUCKET)
      .createSignedUrl(row.storage_path, expiresIn);

    if (signError || !signedData?.signedUrl) {
      // Fail atomically so the firmware does not treat an unsigned item as deleted on SD.
      return jsonResponse({ error: 'Failed to generate photo download manifest' }, 500);
    }

    photos.push({
      photo_id: row.photo_id,
      filename: sanitizePhotoTitle(row.filename, 40),
      file_size: PHOTO_XBM_BYTES,
      download_url: signedData.signedUrl,
      updated_at: row.updated_at || null
    });
  }

  return jsonResponse({
    ok: true,
    device_id: device.device_id,
    max_photos: MAX_SYNC_PHOTOS,
    photos
  });
}
