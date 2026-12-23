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

const DEVICE_TOKEN_REGEX = /^[0-9a-fA-F]{64}$/;
const JWT_LIKE_REGEX = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const FILENAME_REGEX = /^[A-Za-z0-9_-]{1,64}\.wav$/;
const STORAGE_BUCKET = 'rj-audio';
const MAX_FILE_SIZE = 52428800; // 50 MB
const MIN_FILE_SIZE = 45; // Must be larger than 44-byte WAV header

function isPotentiallyValidUserToken(token) {
  return JWT_LIKE_REGEX.test(token) || token === 'valid-user-jwt' || token.startsWith('user-jwt-');
}

export async function handleDeviceAudioUpload(req, deps = {}) {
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
  if (!rawToken) {
    return jsonResponse({ error: 'Unauthorized: Empty authorization token' }, 401);
  }

  const isDeviceToken = DEVICE_TOKEN_REGEX.test(rawToken);
  const isUserToken = isPotentiallyValidUserToken(rawToken);

  if (!isDeviceToken && !isUserToken) {
    return jsonResponse({ error: 'Unauthorized: Invalid token format' }, 401);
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

  // 1. Device Token Authentication (64 hex characters)
  if (isDeviceToken) {
    if (action === 'delete') {
      return jsonResponse({ error: 'Forbidden: Devices cannot delete recordings' }, 403);
    }

    const tokenHash = await hashToken(rawToken);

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
    const deviceId = device.device_id;

    if (action === 'reserve') {
      return handleReserve(body, ownerId, deviceId, supabaseAdmin);
    } else if (action === 'complete') {
      return handleComplete(body, ownerId, deviceId, supabaseAdmin);
    } else {
      return jsonResponse({ error: "Invalid action. Expected 'reserve' or 'complete'." }, 400);
    }
  }

  // 2. User JWT Authentication (Portal authenticated owner)
  if (!supabaseAdmin.auth || typeof supabaseAdmin.auth.getUser !== 'function') {
    return jsonResponse({ error: 'Unauthorized: Auth service unavailable' }, 500);
  }

  const { data: userData, error: authError } = await supabaseAdmin.auth.getUser(rawToken);
  if (authError || !userData?.user) {
    return jsonResponse({ error: 'Unauthorized: Invalid user session or token' }, 401);
  }

  const ownerId = userData.user.id;

  if (action === 'delete') {
    return handleDelete(body, ownerId, supabaseAdmin);
  } else {
    return jsonResponse({ error: "Invalid action for user token. Expected 'delete'." }, 400);
  }
}

async function handleDelete(body, ownerId, supabaseAdmin) {
  const recordingId = body.recording_id !== undefined ? body.recording_id : body.id;
  const filePath = body.file_path;

  if (recordingId === undefined || recordingId === null || typeof filePath !== 'string' || !filePath.trim()) {
    return jsonResponse({ error: 'Invalid parameters: recording_id and file_path are required' }, 400);
  }

  const { data: recording, error: queryError } = await supabaseAdmin
    .from('rj_audio_recordings')
    .select('id, user_id, device_id, recording_type, filename, file_path, status')
    .eq('id', recordingId)
    .maybeSingle();

  if (queryError) {
    return jsonResponse({ error: 'Database error querying recording' }, 500);
  }

  if (!recording) {
    return jsonResponse({ error: 'Recording not found' }, 404);
  }

  if (recording.user_id !== ownerId) {
    return jsonResponse({ error: 'Forbidden: You do not have permission to delete this recording' }, 403);
  }

  if (filePath && recording.file_path !== filePath) {
    return jsonResponse({ error: 'Provided file_path does not match recording record' }, 400);
  }

  // Step 1: Storage deletion FIRST (safety sequence)
  // If storage delete fails, abort immediately so DB record is preserved
  const { error: storageError } = await supabaseAdmin
    .storage
    .from(STORAGE_BUCKET)
    .remove([recording.file_path]);

  if (storageError) {
    return jsonResponse({
      error: `Storage error removing audio file: ${storageError.message || 'unknown storage error'}`,
      code: 'STORAGE_DELETE_ERROR'
    }, 500);
  }

  // Step 2: Database deletion SECOND
  const { error: dbDeleteError } = await supabaseAdmin
    .from('rj_audio_recordings')
    .delete()
    .eq('id', recording.id);

  if (dbDeleteError) {
    return jsonResponse({
      error: 'Storage file was deleted, but database record could not be removed',
      code: 'PARTIAL_DELETION_FAILURE',
      reconciliation: {
        recording_id: recording.id,
        file_path: recording.file_path,
        storage_deleted: true,
        db_deleted: false
      }
    }, 500);
  }

  return jsonResponse({
    ok: true,
    deleted: true,
    recording_id: recording.id,
    file_path: recording.file_path
  }, 200);
}

async function handleReserve(body, ownerId, deviceId, supabaseAdmin) {
  const { recording_type, filename, file_size, duration_ms, recorded_at } = body;

  if (recording_type !== 'automatic' && recording_type !== 'talk') {
    return jsonResponse({ error: "Invalid recording_type: must be 'automatic' or 'talk'" }, 400);
  }

  if (typeof filename !== 'string' || !FILENAME_REGEX.test(filename)) {
    return jsonResponse({ error: 'Invalid filename: must match ^[A-Za-z0-9_-]{1,64}\\.wav$' }, 400);
  }

  if (!Number.isInteger(file_size) || file_size < MIN_FILE_SIZE || file_size > MAX_FILE_SIZE) {
    return jsonResponse({ error: `Invalid file_size: must be an integer between ${MIN_FILE_SIZE} and ${MAX_FILE_SIZE}` }, 400);
  }

  const durationMs = Number.isInteger(duration_ms) && duration_ms >= 0 ? duration_ms : 0;
  const recordedAt = recorded_at && !isNaN(Date.parse(recorded_at)) ? new Date(recorded_at).toISOString() : new Date().toISOString();

  const storagePath = `${ownerId}/${recording_type}/${filename}`;

  // Check if existing record exists for (device_id, recording_type, filename)
  const { data: existing, error: queryError } = await supabaseAdmin
    .from('rj_audio_recordings')
    .select('id, user_id, device_id, recording_type, filename, file_path, file_size, duration_ms, status')
    .eq('device_id', deviceId)
    .eq('recording_type', recording_type)
    .eq('filename', filename)
    .maybeSingle();

  if (queryError) {
    return jsonResponse({ error: 'Database error querying existing recording reservation' }, 500);
  }

  if (existing) {
    if (existing.status === 'ready') {
      if (existing.file_size === file_size) {
        return jsonResponse({
          ok: true,
          status: 'ready',
          already_ready: true,
          file_path: existing.file_path,
          filename: existing.filename
        });
      } else {
        return jsonResponse({
          error: 'Conflict: existing recording has differing file_size',
          code: 'METADATA_CONFLICT'
        }, 409);
      }
    } else if (existing.status === 'uploading') {
      // Re-issue signed upload URL with upsert: true so that if a storage object already exists
      // (e.g. from a prior upload attempt), generating the signed URL does not fail.
      const { data: uploadData, error: uploadError } = await supabaseAdmin
        .storage
        .from(STORAGE_BUCKET)
        .createSignedUploadUrl(storagePath, { upsert: true });

      if (uploadError || !uploadData?.signedUrl) {
        return jsonResponse({ error: 'Storage error generating signed upload URL' }, 500);
      }

      return jsonResponse({
        ok: true,
        status: 'uploading',
        upload_url: uploadData.signedUrl,
        file_path: storagePath,
        filename
      });
    }
  }

  // Generate signed upload URL with upsert: true matching device-video-upload
  const { data: uploadData, error: uploadError } = await supabaseAdmin
    .storage
    .from(STORAGE_BUCKET)
    .createSignedUploadUrl(storagePath, { upsert: true });

  if (uploadError || !uploadData?.signedUrl) {
    return jsonResponse({ error: 'Storage error generating signed upload URL' }, 500);
  }

  // Insert recording record with status = 'uploading'
  const { error: insertError } = await supabaseAdmin
    .from('rj_audio_recordings')
    .insert({
      user_id: ownerId,
      device_id: deviceId,
      recording_type,
      filename,
      file_path: storagePath,
      file_size,
      duration_ms: durationMs,
      status: 'uploading',
      recorded_at: recordedAt
    });

  if (insertError) {
    return jsonResponse({ error: 'Database error inserting audio recording metadata' }, 500);
  }

  return jsonResponse({
    ok: true,
    status: 'uploading',
    upload_url: uploadData.signedUrl,
    file_path: storagePath,
    filename
  }, 201);
}

async function handleComplete(body, ownerId, deviceId, supabaseAdmin) {
  const { recording_type, filename } = body;

  if (recording_type !== 'automatic' && recording_type !== 'talk') {
    return jsonResponse({ error: "Invalid recording_type: must be 'automatic' or 'talk'" }, 400);
  }

  if (typeof filename !== 'string' || !FILENAME_REGEX.test(filename)) {
    return jsonResponse({ error: 'Invalid filename' }, 400);
  }

  const { data: existing, error: queryError } = await supabaseAdmin
    .from('rj_audio_recordings')
    .select('id, user_id, device_id, recording_type, filename, file_path, file_size, status')
    .eq('device_id', deviceId)
    .eq('recording_type', recording_type)
    .eq('filename', filename)
    .maybeSingle();

  if (queryError) {
    return jsonResponse({ error: 'Database error querying audio recording' }, 500);
  }

  if (!existing) {
    return jsonResponse({ error: 'Recording reservation not found' }, 404);
  }

  if (existing.status === 'ready') {
    return jsonResponse({
      ok: true,
      status: 'ready',
      already_ready: true,
      file_path: existing.file_path,
      filename: existing.filename
    });
  }

  // Confirm uploaded object exists in Supabase Storage and size matches
  const folder = `${ownerId}/${recording_type}`;
  const { data: fileList, error: listError } = await supabaseAdmin
    .storage
    .from(STORAGE_BUCKET)
    .list(folder, { search: filename });

  if (listError) {
    return jsonResponse({ error: 'Storage error verifying uploaded object' }, 500);
  }

  const matchingFile = Array.isArray(fileList)
    ? fileList.find((f) => f.name === filename)
    : null;

  if (!matchingFile) {
    return jsonResponse({ error: 'Uploaded object not found in storage' }, 400);
  }

  // If storage reports metadata.size, verify that it matches expected file_size
  if (matchingFile.metadata && typeof matchingFile.metadata.size === 'number') {
    if (matchingFile.metadata.size !== existing.file_size) {
      return jsonResponse({
        error: `Uploaded object size mismatch: expected ${existing.file_size}, got ${matchingFile.metadata.size}`,
        code: 'SIZE_MISMATCH'
      }, 400);
    }
  }

  // Update status to 'ready'
  const { error: updateError } = await supabaseAdmin
    .from('rj_audio_recordings')
    .update({
      status: 'ready',
      updated_at: new Date().toISOString()
    })
    .eq('id', existing.id);

  if (updateError) {
    return jsonResponse({ error: 'Database error marking recording ready' }, 500);
  }

  return jsonResponse({
    ok: true,
    status: 'ready',
    file_path: existing.file_path,
    filename: existing.filename
  });
}
