import { createClient } from '@supabase/supabase-js';
import { makeUniqueRjvName } from './rjv-library.js';

const VIDEO_BUCKET = 'rjv-videos';
const THUMBNAIL_BUCKET = 'rjv-thumbnails';

let client;

export function isSupabaseConfigured() {
  return Boolean(import.meta.env?.VITE_SUPABASE_URL && import.meta.env?.VITE_SUPABASE_ANON_KEY);
}

export function getSupabaseClient() {
  if (!isSupabaseConfigured()) {
    throw new Error('Cloud is not configured. Set VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in RJ-Video-Studio/.env.local, then restart Vite.');
  }
  if (!client) {
    client = createClient(
      import.meta.env.VITE_SUPABASE_URL,
      import.meta.env.VITE_SUPABASE_ANON_KEY,
      {
        auth: {
          autoRefreshToken: true,
          persistSession: true,
          detectSessionInUrl: true
        }
      }
    );
  }
  return client;
}

export function validateCloudPassword(password, confirmation) {
  if (!/^[A-Za-z0-9]{8,32}$/.test(password)) {
    throw new Error('Password must be 8–32 characters and contain only letters and numbers.');
  }
  if (password !== confirmation) throw new Error('Password confirmation does not match.');
}

function throwIfError(result, action) {
  if (result.error) {
    throw new Error(`${action}: ${result.error.message}`);
  }
  return result.data;
}

export async function registerCloudAccount(email, password, confirmation) {
  validateCloudPassword(password, confirmation);
  const { data, error } = await getSupabaseClient().auth.signUp({ email, password });
  if (error) throw new Error(`Account registration failed: ${error.message}`);
  return data;
}

export async function signInCloudAccount(email, password) {
  const { data, error } = await getSupabaseClient().auth.signInWithPassword({ email, password });
  if (error) throw new Error(`Sign in failed: ${error.message}`);
  return data;
}

export async function signOutCloudAccount() {
  try {
    await lockMarkers();
  } catch (err) {
    console.warn('[RJ Video Studio] Failed to revoke markers session on signout:', err);
  }
  const { error } = await getSupabaseClient().auth.signOut({ scope: 'local' });
  if (error) throw new Error(`Sign out failed: ${error.message}`);
}

export async function requestDeviceClaim({ mac, deviceId }) {
  if (!mac || typeof mac !== 'string') {
    throw new Error('MAC address is required.');
  }
  const normalizedMac = mac.trim().toUpperCase();
  if (!/^([0-9A-F]{2}:){5}[0-9A-F]{2}$/.test(normalizedMac)) {
    throw new Error('Enter a valid MAC address in uppercase format (e.g. 02:00:00:00:00:0A).');
  }

  const cleanDeviceId = (deviceId || 'Bokya-10').trim();
  if (!/^[A-Za-z0-9-]{1,64}$/.test(cleanDeviceId)) {
    throw new Error('Device ID must be 1–64 letters, numbers, or hyphens.');
  }

  const client = getSupabaseClient();
  const session = (await client.auth.getSession())?.data?.session;
  if (!session?.access_token) {
    throw new Error('Sign in before registering an RJ device.');
  }

  const { data, error } = await client.functions.invoke('device-claim', {
    body: { mac: normalizedMac, device_id: cleanDeviceId }
  });

  if (error) {
    let message = error.message;
    if (error.context && typeof error.context.json === 'function') {
      try {
        const body = await error.context.json();
        if (body?.error) message = body.error;
      } catch {
        // retain original error message
      }
    }
    throw new Error(message || 'Device registration request failed.');
  }

  return data;
}

export const DEVICE_ONLINE_THRESHOLD_MS = 2 * 60 * 1000;

export function formatLastSeen(lastSeen, now = Date.now()) {
  if (!lastSeen) return 'Never';
  const lastSeenMs = typeof lastSeen === 'number' ? lastSeen : new Date(lastSeen).getTime();
  if (Number.isNaN(lastSeenMs)) return 'Never';

  const nowMs = typeof now === 'number' ? now : new Date(now).getTime();
  const diffSec = Math.floor((nowMs - lastSeenMs) / 1000);

  if (diffSec < 0) return 'Just now';
  if (diffSec < 60) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  return new Date(lastSeenMs).toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric'
  });
}

export function getDeviceOnlineStatus(device, now = Date.now()) {
  if (!device) {
    return {
      deviceId: '',
      status: 'unregistered',
      label: 'Unregistered',
      isOnline: false,
      lastSeenFormatted: 'Never'
    };
  }

  const deviceId = device.device_id || '';
  const isRevoked = String(device.status || '').toLowerCase() === 'revoked';
  const nowMs = typeof now === 'number' ? now : new Date(now).getTime();

  let isOnline = false;
  let lastSeenFormatted = 'Never';

  if (device.last_seen_at) {
    const lastSeenMs = new Date(device.last_seen_at).getTime();
    if (!Number.isNaN(lastSeenMs)) {
      const diffMs = nowMs - lastSeenMs;
      if (diffMs <= DEVICE_ONLINE_THRESHOLD_MS && diffMs >= -30000) {
        isOnline = true;
      }
      lastSeenFormatted = formatLastSeen(lastSeenMs, nowMs);
    }
  }

  if (isRevoked) {
    return {
      deviceId,
      status: 'revoked',
      label: 'Revoked',
      isOnline: false,
      lastSeenFormatted
    };
  }

  return {
    deviceId,
    status: isOnline ? 'online' : 'offline',
    label: isOnline ? 'Online' : 'Offline',
    isOnline,
    lastSeenFormatted
  };
}

export async function getRegisteredDevice() {
  const client = getSupabaseClient();
  const result = await client
    .from('rj_devices')
    .select('device_id, status, last_seen_at')
    .maybeSingle();

  return throwIfError(result, 'Could not load the registered RJ device');
}

export async function listCloudVideos() {
  const result = await getSupabaseClient()
    .from('cloud_videos')
    .select('video_id, filename, duration_ms, fps, width, height, file_size, frame_count, frame_size, video_path, thumbnail_path, created_at')
    .eq('status', 'ready')
    .order('created_at', { ascending: false });
  return throwIfError(result, 'Could not load Cloud videos') || [];
}

function rowFromReservation(data) {
  return Array.isArray(data) ? data[0] : data;
}

export async function uploadCloudVideo({ blob, filename, metadata, thumbnail }) {
  if (!(blob instanceof Blob) || !(thumbnail instanceof Blob)) {
    throw new Error('Cloud uploads require both an RJV file and its original-frame thumbnail.');
  }
  const client = getSupabaseClient();
  const reservationResult = await client.rpc('reserve_cloud_video', {
    p_video_id: metadata.videoId,
    p_filename: makeUniqueRjvName(filename, []),
    p_duration_ms: metadata.durationMs,
    p_fps: metadata.fps,
    p_width: metadata.width,
    p_height: metadata.height,
    p_file_size: metadata.fileSize,
    p_frame_count: metadata.frameCount,
    p_frame_size: metadata.frameSize
  });
  const reservation = rowFromReservation(throwIfError(reservationResult, 'Could not reserve a Cloud filename'));
  if (!reservation) throw new Error('Cloud did not return an upload reservation.');

  let videoUploaded = false;
  let thumbnailUploaded = false;
  try {
    const videoResult = await client.storage.from(VIDEO_BUCKET).upload(reservation.video_path, blob, {
      contentType: blob.type || 'application/octet-stream',
      cacheControl: '3600',
      upsert: false
    });
    throwIfError(videoResult, 'Could not upload the RJV file');
    videoUploaded = true;

    const thumbnailResult = await client.storage.from(THUMBNAIL_BUCKET).upload(reservation.thumbnail_path, thumbnail, {
      contentType: 'image/png',
      cacheControl: '3600',
      upsert: false
    });
    throwIfError(thumbnailResult, 'Could not upload the Cloud thumbnail');
    thumbnailUploaded = true;

    const completeResult = await client.rpc('complete_cloud_video', { p_video_id: metadata.videoId });
    throwIfError(completeResult, 'Could not complete the Cloud upload');
    return { ...metadata, filename: reservation.filename, video_path: reservation.video_path, thumbnail_path: reservation.thumbnail_path };
  } catch (error) {
    const cleanupErrors = [];
    if (videoUploaded) {
      const result = await client.storage.from(VIDEO_BUCKET).remove([reservation.video_path]);
      if (result.error) cleanupErrors.push(result.error.message);
    }
    if (thumbnailUploaded) {
      const result = await client.storage.from(THUMBNAIL_BUCKET).remove([reservation.thumbnail_path]);
      if (result.error) cleanupErrors.push(result.error.message);
    }
    const cleanupResult = await client.rpc('delete_cloud_video', { p_video_id: metadata.videoId });
    if (cleanupResult.error) cleanupErrors.push(cleanupResult.error.message);
    if (cleanupErrors.length) {
      throw new Error(`${error.message} Cleanup also failed: ${cleanupErrors.join('; ')}`);
    }
    throw error;
  }
}

export async function downloadCloudVideo(video) {
  const result = await getSupabaseClient().storage.from(VIDEO_BUCKET).download(video.video_path);
  return throwIfError(result, 'Could not download the Cloud video');
}

export async function downloadCloudThumbnail(video) {
  const result = await getSupabaseClient().storage.from(THUMBNAIL_BUCKET).download(video.thumbnail_path);
  return throwIfError(result, 'Could not download the Cloud thumbnail');
}

export async function renameCloudVideo(video, filename) {
  const cleanFilename = makeUniqueRjvName(filename, []);
  const result = await getSupabaseClient().rpc('rename_cloud_video', {
    p_video_id: video.video_id,
    p_filename: cleanFilename
  });
  return throwIfError(result, 'Could not rename the Cloud video');
}

export async function deleteCloudVideo(video) {
  const client = getSupabaseClient();
  const videoResult = await client.storage.from(VIDEO_BUCKET).remove([video.video_path]);
  throwIfError(videoResult, 'Could not delete the Cloud video file');
  if (video.thumbnail_path) {
    const thumbnailResult = await client.storage.from(THUMBNAIL_BUCKET).remove([video.thumbnail_path]);
    if (thumbnailResult.error) {
      throw new Error(`The video file was deleted, but its thumbnail could not be deleted: ${thumbnailResult.error.message}`);
    }
  }
  const recordResult = await client.rpc('delete_cloud_video', { p_video_id: video.video_id });
  throwIfError(recordResult, 'Could not delete the Cloud video metadata');
}

export function getDateFilterRange(filterKey, now = new Date()) {
  const nowMs = typeof now === 'number' ? now : (now instanceof Date ? now.getTime() : new Date(now).getTime());
  const nowDate = new Date(nowMs);

  switch (filterKey) {
    case 'today': {
      const todayStart = new Date(nowDate);
      todayStart.setUTCHours(0, 0, 0, 0);
      return { startDate: todayStart.toISOString(), endDate: null };
    }
    case '24h': {
      const past24 = new Date(nowMs - 24 * 60 * 60 * 1000);
      return { startDate: past24.toISOString(), endDate: null };
    }
    case '7d': {
      const past7 = new Date(nowMs - 7 * 24 * 60 * 60 * 1000);
      return { startDate: past7.toISOString(), endDate: null };
    }
    case 'all':
    default:
      return { startDate: null, endDate: null };
  }
}

export function exportLocationHistoryToCsv(records) {
  const header = 'timestamp,latitude,longitude,altitude,satellites';
  if (!records || !Array.isArray(records) || records.length === 0) {
    return header + '\n';
  }

  // Ensure chronological order in CSV export
  const sorted = [...records].sort((a, b) => new Date(a.recorded_at || a.timestamp).getTime() - new Date(b.recorded_at || b.timestamp).getTime());

  const rows = sorted.map((r) => {
    const ts = r.recorded_at || r.timestamp || '';
    const lat = r.latitude !== null && r.latitude !== undefined ? Number(r.latitude).toFixed(5) : '';
    const lon = r.longitude !== null && r.longitude !== undefined ? Number(r.longitude).toFixed(5) : '';
    const alt = r.altitude !== null && r.altitude !== undefined ? Number(r.altitude).toFixed(1) : '';
    const sats = r.satellites !== null && r.satellites !== undefined ? r.satellites : '0';
    return `${ts},${lat},${lon},${alt},${sats}`;
  });

  return [header, ...rows].join('\n') + '\n';
}

export async function fetchLocationHistory(options = {}) {
  const {
    client = getSupabaseClient(),
    deviceId = null,
    startDate = null,
    endDate = null,
    limit = 500,
    ascending = true
  } = options;

  let targetDeviceId = deviceId;
  if (!targetDeviceId) {
    const deviceResult = await client
      .from('rj_devices')
      .select('device_id, status')
      .maybeSingle();

    if (deviceResult.error) {
      throw new Error(`Could not load registered device: ${deviceResult.error.message}`);
    }

    if (!deviceResult.data || !deviceResult.data.device_id) {
      return [];
    }

    targetDeviceId = deviceResult.data.device_id;
  }

  // Query database in descending order so applying the limit captures the most recent records
  let query = client
    .from('rj_device_locations')
    .select('id, device_id, recorded_at, latitude, longitude, altitude, satellites, created_at')
    .eq('device_id', targetDeviceId)
    .order('recorded_at', { ascending: false });

  if (startDate) {
    const startIso = typeof startDate === 'string' ? startDate : new Date(startDate).toISOString();
    query = query.gte('recorded_at', startIso);
  }

  if (endDate) {
    const endIso = typeof endDate === 'string' ? endDate : new Date(endDate).toISOString();
    query = query.lte('recorded_at', endIso);
  }

  if (typeof limit === 'number' && limit > 0) {
    query = query.limit(limit);
  }

  const result = await query;

  if (result.error) {
    const errCode = result.error.code;
    const errMsg = result.error.message || '';
    if (errCode === '42P01' || /relation.*rj_device_locations.*does not exist|could not find the table/i.test(errMsg)) {
      console.warn('[RJ Video Studio] rj_device_locations table is not yet migrated or available:', errMsg);
      return [];
    }
    throw new Error(`Could not load location history: ${result.error.message}`);
  }

  const records = result.data || [];

  // Sort retrieved records chronologically (oldest to newest among the latest records) by default
  if (ascending) {
    return records.sort((a, b) => new Date(a.recorded_at).getTime() - new Date(b.recorded_at).getTime());
  }

  return records;
}

export const fetchMarkersHistory = fetchLocationHistory;
export const exportMarkersToCsv = exportLocationHistoryToCsv;

export async function unlockMarkers(password, client = getSupabaseClient()) {
  if (!password || typeof password !== 'string') {
    throw new Error('Markers password is required.');
  }

  const { data, error } = await client.functions.invoke('markers-auth', {
    body: { action: 'unlock', password }
  });

  if (error) {
    let message = error.message;
    if (error.context && typeof error.context.json === 'function') {
      try {
        const body = await error.context.json();
        if (body?.error) message = body.error;
        if (body?.attempts_remaining !== undefined) {
          message = `Incorrect password. ${body.attempts_remaining} attempt${body.attempts_remaining === 1 ? '' : 's'} remaining.`;
        }
        if (body?.locked_until) {
          message = `Account locked due to failed attempts. Try again after ${body.locked_until}.`;
        }
      } catch {
        // retain original error message
      }
    }
    throw new Error(message || 'Failed to unlock Markers.');
  }

  return data;
}

export async function lockMarkers(client = getSupabaseClient()) {
  try {
    const { data, error } = await client.functions.invoke('markers-auth', {
      body: { action: 'lock' }
    });
    if (error) {
      console.warn('[RJ Video Studio] Lock markers warning:', error.message);
    }
    return data || { ok: true, locked: true };
  } catch (err) {
    console.warn('[RJ Video Studio] Lock markers call failed:', err.message);
    return { ok: true, locked: true };
  }
}

export async function getMarkersAuthStatus(client = getSupabaseClient()) {
  try {
    const { data, error } = await client.functions.invoke('markers-auth', {
      body: { action: 'status' }
    });
    if (error) {
      return { unlocked: false, locked_out: false };
    }
    return data || { unlocked: false, locked_out: false };
  } catch {
    return { unlocked: false, locked_out: false };
  }
}

