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
const VIDEO_ID_REGEX = /^[0-9a-f]{16}$/;
const STORAGE_BUCKET = 'rjv-videos';

const WIDTH = 128;
const HEIGHT = 64;
const FRAME_SIZE = 1024;
const HEADER_SIZE = 40;
const PIXEL_FORMAT = 1;
const VALID_FPS = [1, 2, 5, 10];
const MIN_FRAME_COUNT = 1;
const MAX_FRAME_COUNT = 600;
const MIN_DURATION_MS = 1;
const MAX_DURATION_MS = 60000;
const MIN_FILE_SIZE = HEADER_SIZE + MIN_FRAME_COUNT * FRAME_SIZE; // 1064
const MAX_FILE_SIZE = HEADER_SIZE + MAX_FRAME_COUNT * FRAME_SIZE; // 614440
const MAX_FILENAME_LENGTH = 35;

export function isValidFilename(name) {
  if (typeof name !== 'string') return false;
  const len = name.length;
  if (len < 5 || len > MAX_FILENAME_LENGTH) return false;
  if (!name.toLowerCase().endsWith('.rjv')) return false;
  if (name.includes('/') || name.includes('\\') || name.includes('..')) return false;
  for (let i = 0; i < len; i++) {
    const code = name.charCodeAt(i);
    const char = name[i];
    if (code < 32 || code > 126) return false;
    if (char === ':' || char === '*' || char === '?' || char === '"' || char === '<' || char === '>' || char === '|') {
      return false;
    }
  }
  return true;
}

export function generateCandidateFilename(rawName, existingSet, initialSuffix = 1) {
  let base = String(rawName || '')
    .trim()
    .replace(/\.rjv$/i, '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '') || 'RJ_Video';

  let suffix = initialSuffix;
  let suffixPart = suffix > 1 ? `_${suffix}` : '';
  let maxBaseLen = MAX_FILENAME_LENGTH - 4 - suffixPart.length;
  let truncatedBase = base.length > maxBaseLen ? base.slice(0, maxBaseLen) : base;
  let candidate = `${truncatedBase}${suffixPart}.rjv`;

  while (existingSet.has(candidate.toLowerCase())) {
    suffix++;
    suffixPart = `_${suffix}`;
    maxBaseLen = MAX_FILENAME_LENGTH - 4 - suffixPart.length;
    truncatedBase = base.length > maxBaseLen ? base.slice(0, maxBaseLen) : base;
    candidate = `${truncatedBase}${suffixPart}.rjv`;
  }

  return candidate;
}

function metadataMatches(record, req) {
  return (
    record.file_size === req.file_size &&
    record.frame_count === req.frame_count &&
    record.fps === req.fps &&
    record.duration_ms === req.duration_ms
  );
}

export async function handleDeviceVideoUpload(req, deps = {}) {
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

  // Resolve device and owner_id exclusively from database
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

  const ownerId = device.user_id;

  let body;
  try {
    body = await req.json();
  } catch {
    return jsonResponse({ error: 'Invalid JSON body' }, 400);
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonResponse({ error: 'Expected JSON object in request body' }, 400);
  }

  // Strictly disallow client-supplied identity fields
  if ('user_id' in body || 'owner_id' in body) {
    return jsonResponse({ error: 'Payload must not contain user_id or owner_id' }, 400);
  }

  const action = body.action;
  if (action === 'reserve') {
    return handleReserve(body, ownerId, supabaseAdmin);
  } else if (action === 'complete') {
    return handleComplete(body, ownerId, supabaseAdmin);
  } else {
    return jsonResponse({ error: "Invalid action. Expected 'reserve' or 'complete'." }, 400);
  }
}

async function handleReserve(body, ownerId, supabaseAdmin) {
  const { video_id, filename, file_size, frame_count, fps, duration_ms } = body;

  if (typeof video_id !== 'string' || !VIDEO_ID_REGEX.test(video_id)) {
    return jsonResponse({ error: 'Invalid video_id: must be 16 lowercase hex characters' }, 400);
  }

  if (!isValidFilename(filename)) {
    return jsonResponse({ error: 'Invalid filename: must be a valid .rjv filename (5-35 chars, no path separators)' }, 400);
  }

  if (!Number.isInteger(file_size) || file_size < MIN_FILE_SIZE || file_size > MAX_FILE_SIZE) {
    return jsonResponse({ error: `Invalid file_size: must be an integer between ${MIN_FILE_SIZE} and ${MAX_FILE_SIZE}` }, 400);
  }

  if (!Number.isInteger(frame_count) || frame_count < MIN_FRAME_COUNT || frame_count > MAX_FRAME_COUNT) {
    return jsonResponse({ error: `Invalid frame_count: must be an integer between ${MIN_FRAME_COUNT} and ${MAX_FRAME_COUNT}` }, 400);
  }

  if (!Number.isInteger(fps) || !VALID_FPS.includes(fps)) {
    return jsonResponse({ error: 'Invalid fps: must be 1, 2, 5, or 10' }, 400);
  }

  if (!Number.isInteger(duration_ms) || duration_ms < MIN_DURATION_MS || duration_ms > MAX_DURATION_MS) {
    return jsonResponse({ error: `Invalid duration_ms: must be an integer between ${MIN_DURATION_MS} and ${MAX_DURATION_MS}` }, 400);
  }

  const expectedFileSize = HEADER_SIZE + frame_count * FRAME_SIZE;
  if (file_size !== expectedFileSize) {
    return jsonResponse({ error: `Invalid file_size: expected ${expectedFileSize} bytes for ${frame_count} frames` }, 400);
  }

  // Check if (ownerId, video_id) record already exists
  const { data: existing, error: queryError } = await supabaseAdmin
    .from('cloud_videos')
    .select('video_id, filename, file_size, frame_count, fps, duration_ms, status, video_path')
    .eq('owner_id', ownerId)
    .eq('video_id', video_id)
    .maybeSingle();

  if (queryError) {
    return jsonResponse({ error: 'Database error querying existing video reservation' }, 500);
  }

  if (existing) {
    if (existing.status === 'ready') {
      if (metadataMatches(existing, body)) {
        return jsonResponse({
          ok: true,
          status: 'ready',
          already_ready: true,
          video_id: existing.video_id,
          filename: existing.filename
        });
      } else {
        return jsonResponse({
          error: 'Conflict: existing video has differing metadata',
          code: 'METADATA_CONFLICT'
        }, 409);
      }
    } else if (existing.status === 'uploading') {
      if (metadataMatches(existing, body)) {
        const { data: uploadData, error: uploadError } = await supabaseAdmin
          .storage
          .from(STORAGE_BUCKET)
          .createSignedUploadUrl(existing.video_path, { upsert: true });

        if (uploadError || !uploadData?.signedUrl) {
          return jsonResponse({ error: 'Failed to generate signed upload URL' }, 500);
        }

        return jsonResponse({
          ok: true,
          status: 'uploading',
          already_ready: false,
          resumed: true,
          video_id: existing.video_id,
          filename: existing.filename,
          upload_url: uploadData.signedUrl
        });
      } else {
        return jsonResponse({
          error: 'Conflict: existing in-progress reservation has differing metadata',
          code: 'METADATA_CONFLICT'
        }, 409);
      }
    }
  }

  // No record exists: resolve filename collision and insert
  const { data: ownerVideos, error: namesError } = await supabaseAdmin
    .from('cloud_videos')
    .select('filename')
    .eq('owner_id', ownerId);

  if (namesError) {
    return jsonResponse({ error: 'Failed to query existing filenames' }, 500);
  }

  const existingFilenames = new Set((ownerVideos || []).map((v) => v.filename.toLowerCase()));
  const videoPath = `${ownerId}/${video_id}.rjv`;
  let candidateFilename = '';
  let insertSuccess = false;
  let suffix = 1;
  const MAX_INSERT_ATTEMPTS = 3;

  for (let attempt = 0; attempt < MAX_INSERT_ATTEMPTS; attempt++) {
    candidateFilename = generateCandidateFilename(filename, existingFilenames, suffix);
    existingFilenames.add(candidateFilename.toLowerCase());

    const { error: insertError } = await supabaseAdmin
      .from('cloud_videos')
      .insert({
        owner_id: ownerId,
        video_id,
        filename: candidateFilename,
        file_size,
        frame_count,
        fps,
        duration_ms,
        width: WIDTH,
        height: HEIGHT,
        frame_size: FRAME_SIZE,
        video_path: videoPath,
        thumbnail_path: null,
        status: 'uploading'
      });

    if (!insertError) {
      insertSuccess = true;
      break;
    }

    if (insertError.code === '23505') {
      // Check if primary key (owner_id, video_id) raced with another simultaneous reservation
      const { data: racedRecord } = await supabaseAdmin
        .from('cloud_videos')
        .select('owner_id, video_id, filename, file_size, frame_count, fps, duration_ms, status, video_path')
        .eq('owner_id', ownerId)
        .eq('video_id', video_id)
        .maybeSingle();

      if (racedRecord) {
        if (metadataMatches(racedRecord, body)) {
          if (racedRecord.status === 'ready') {
            return jsonResponse({
              ok: true,
              status: 'ready',
              already_ready: true,
              video_id: racedRecord.video_id,
              filename: racedRecord.filename
            });
          }
          const { data: racedUploadData, error: racedUploadError } = await supabaseAdmin
            .storage
            .from(STORAGE_BUCKET)
            .createSignedUploadUrl(racedRecord.video_path, { upsert: true });

          if (racedUploadError || !racedUploadData?.signedUrl) {
            return jsonResponse({ error: 'Failed to generate signed upload URL' }, 500);
          }

          return jsonResponse({
            ok: true,
            status: 'uploading',
            already_ready: false,
            resumed: true,
            video_id: racedRecord.video_id,
            filename: racedRecord.filename,
            upload_url: racedUploadData.signedUrl
          });
        } else {
          return jsonResponse({
            error: 'Conflict: existing reservation has differing metadata',
            code: 'METADATA_CONFLICT'
          }, 409);
        }
      }

      // If no record exists for (owner_id, video_id), the 23505 was a filename collision
      // Increment suffix and retry insert with next candidate filename
      suffix++;
      continue;
    }

    return jsonResponse({ error: 'Failed to insert video reservation' }, 500);
  }

  if (!insertSuccess) {
    return jsonResponse({ error: 'Failed to resolve filename collision after multiple attempts' }, 500);
  }

  const { data: uploadData, error: uploadError } = await supabaseAdmin
    .storage
    .from(STORAGE_BUCKET)
    .createSignedUploadUrl(videoPath, { upsert: true });

  if (uploadError || !uploadData?.signedUrl) {
    return jsonResponse({ error: 'Failed to generate signed upload URL' }, 500);
  }

  return jsonResponse({
    ok: true,
    status: 'uploading',
    already_ready: false,
    resumed: false,
    video_id,
    filename: candidateFilename,
    upload_url: uploadData.signedUrl
  });
}

async function handleComplete(body, ownerId, supabaseAdmin) {
  const { video_id } = body;

  if (typeof video_id !== 'string' || !VIDEO_ID_REGEX.test(video_id)) {
    return jsonResponse({ error: 'Invalid video_id: must be 16 lowercase hex characters' }, 400);
  }

  const { data: record, error: findError } = await supabaseAdmin
    .from('cloud_videos')
    .select('owner_id, video_id, filename, file_size, frame_count, fps, duration_ms, status, video_path')
    .eq('owner_id', ownerId)
    .eq('video_id', video_id)
    .maybeSingle();

  if (findError) {
    return jsonResponse({ error: 'Database error searching for video record' }, 500);
  }

  if (!record) {
    return jsonResponse({ error: 'Video reservation not found' }, 404);
  }

  if (record.status === 'ready') {
    return jsonResponse({
      ok: true,
      status: 'ready',
      already_ready: true,
      video_id: record.video_id,
      filename: record.filename
    });
  }

  if (record.status !== 'uploading') {
    return jsonResponse({ error: 'Conflict: video is not in uploading status' }, 409);
  }

  // Download uploaded storage object for validation
  const { data: fileBlob, error: downloadError } = await supabaseAdmin
    .storage
    .from(STORAGE_BUCKET)
    .download(record.video_path);

  if (downloadError || !fileBlob) {
    return jsonResponse({ error: 'Uploaded file not found in storage' }, 400);
  }

  const arrayBuffer = await fileBlob.arrayBuffer();

  // Validate exact file size (cleanup is deferred; do not remove storage object synchronously)
  if (arrayBuffer.byteLength !== record.file_size) {
    return jsonResponse({
      error: `Validation failed: file size mismatch (expected ${record.file_size} bytes, got ${arrayBuffer.byteLength})`
    }, 400);
  }

  if (arrayBuffer.byteLength < HEADER_SIZE) {
    return jsonResponse({ error: 'Validation failed: file smaller than RJV1 header' }, 400);
  }

  const view = new DataView(arrayBuffer);
  const magic = String.fromCharCode(view.getUint8(0), view.getUint8(1), view.getUint8(2), view.getUint8(3));
  if (magic !== 'RJV1') {
    return jsonResponse({ error: 'Validation failed: invalid RJV1 magic signature' }, 400);
  }

  const version = view.getUint8(4);
  if (version !== 1) {
    return jsonResponse({ error: 'Validation failed: unsupported RJV1 version' }, 400);
  }

  const headerSize = view.getUint8(5);
  if (headerSize !== HEADER_SIZE) {
    return jsonResponse({ error: 'Validation failed: invalid header size' }, 400);
  }

  const width = view.getUint16(6, true);
  if (width !== WIDTH) {
    return jsonResponse({ error: `Validation failed: invalid width ${width} (expected ${WIDTH})` }, 400);
  }

  const height = view.getUint16(8, true);
  if (height !== HEIGHT) {
    return jsonResponse({ error: `Validation failed: invalid height ${height} (expected ${HEIGHT})` }, 400);
  }

  const fps = view.getUint8(10);
  if (fps !== record.fps) {
    return jsonResponse({ error: `Validation failed: fps mismatch (expected ${record.fps}, got ${fps})` }, 400);
  }

  const pixelFormat = view.getUint8(11);
  if (pixelFormat !== PIXEL_FORMAT) {
    return jsonResponse({ error: 'Validation failed: invalid pixel format' }, 400);
  }

  const frameCount = view.getUint32(12, true);
  if (frameCount !== record.frame_count) {
    return jsonResponse({ error: `Validation failed: frame count mismatch (expected ${record.frame_count}, got ${frameCount})` }, 400);
  }

  const frameSize = view.getUint32(16, true);
  if (frameSize !== FRAME_SIZE) {
    return jsonResponse({ error: 'Validation failed: invalid frame size' }, 400);
  }

  const durationMs = view.getUint32(20, true);
  if (durationMs !== record.duration_ms) {
    return jsonResponse({ error: `Validation failed: duration mismatch (expected ${record.duration_ms}, got ${durationMs})` }, 400);
  }

  // Video ID in header: 8 bytes at offset 32
  const idBytes = new Uint8Array(arrayBuffer, 32, 8);
  const headerVideoId = Array.from(idBytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  if (headerVideoId.toLowerCase() !== record.video_id.toLowerCase()) {
    return jsonResponse({ error: 'Validation failed: embedded video ID does not match reservation' }, 400);
  }

  // Update status to 'ready' atomically
  const { data: updatedRows, error: updateError } = await supabaseAdmin
    .from('cloud_videos')
    .update({
      status: 'ready',
      updated_at: new Date().toISOString()
    })
    .eq('owner_id', ownerId)
    .eq('video_id', record.video_id)
    .eq('status', 'uploading')
    .select('video_id, filename, status');

  if (updateError) {
    return jsonResponse({ error: 'Database error updating video status' }, 500);
  }

  if (updatedRows && updatedRows.length === 1) {
    return jsonResponse({
      ok: true,
      status: 'ready',
      already_ready: false,
      video_id: record.video_id,
      filename: record.filename
    });
  }

  // Update affected 0 rows: check if another concurrent completion succeeded
  const { data: rechecked } = await supabaseAdmin
    .from('cloud_videos')
    .select('video_id, filename, status')
    .eq('owner_id', ownerId)
    .eq('video_id', record.video_id)
    .maybeSingle();

  if (rechecked && rechecked.status === 'ready') {
    return jsonResponse({
      ok: true,
      status: 'ready',
      already_ready: true,
      video_id: rechecked.video_id,
      filename: rechecked.filename
    });
  }

  return jsonResponse({ error: 'Completion failed: record was no longer in uploading status' }, 409);
}
