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
const STORAGE_BUCKET = 'rjv-videos';
const DEFAULT_URL_EXPIRY_SECONDS = 900; // 15 minutes
const MAX_SYNC_VIDEOS = 50;

export async function handleDeviceVideoSync(req, deps = {}) {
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

  // Find the device by its token hash and verify it is active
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

  // Query ready videos belonging to this device's owner (capped at MAX_SYNC_VIDEOS)
  const limit = deps.limit || MAX_SYNC_VIDEOS;
  const { data: videos, error: videosError } = await supabaseAdmin
    .from('cloud_videos')
    .select('video_id, filename, file_size, fps, duration_ms, video_path')
    .eq('owner_id', device.user_id)
    .eq('status', 'ready')
    .order('created_at', { ascending: false })
    .limit(limit);

  if (videosError) {
    return jsonResponse({ error: 'Failed to retrieve cloud videos' }, 500);
  }

  const expiresIn = deps.expiresIn || DEFAULT_URL_EXPIRY_SECONDS;
  const items = [];

  for (const video of (videos || [])) {
    const { data: signedData, error: signError } = await supabaseAdmin
      .storage
      .from(STORAGE_BUCKET)
      .createSignedUrl(video.video_path, expiresIn);

    if (signError || !signedData?.signedUrl) {
      console.error(`device-video-sync: Failed to generate signed URL for video_id=${video.video_id}`);
      continue;
    }

    items.push({
      video_id: video.video_id,
      filename: video.filename,
      file_size: video.file_size,
      fps: video.fps,
      duration_ms: video.duration_ms,
      download_url: signedData.signedUrl
    });
  }

  return jsonResponse({
    ok: true,
    device_id: device.device_id,
    videos: items
  });
}
