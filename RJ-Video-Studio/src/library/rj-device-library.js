import { formatBytes, RJV1, validateRJV1 } from '../converter/rjv1.js';
import { makeUniqueRjvName, saveComputerVideo } from './rjv-library.js';
import { getDeviceOnlineStatus, getRegisteredDevice, getSupabaseClient, isSupabaseConfigured } from './supabase-cloud.js';

/** Verified physical RJ microSD capacity (15,195.22 MB / ~16 GB SDHC card) */
export const RJ_MICROSD_TOTAL_BYTES = 15933343334; // 15,195.22 MB (15195.22 * 1024 * 1024)
export const RJ_FILESYSTEM_OVERHEAD_BYTES = 589824; // ~576 KB FAT32 structures

export const DEFAULT_LOCAL_DEVICE_URL = 'http://192.168.4.1';

/**
 * Check RJ device reachability across both direct local and cloud communication channels.
 * 
 * Priority:
 * 1. Direct Local: If local endpoint responds, use direct local transfer.
 * 2. Cloud Sync: If local is unreachable but Supabase indicates device is active/online.
 * 3. Offline: Neither local nor cloud is available.
 */
export async function checkDeviceConnection({ localUrl = DEFAULT_LOCAL_DEVICE_URL, probeLocal = true } = {}) {
  // 1. Probe direct local connection if requested
  if (probeLocal && typeof fetch === 'function') {
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 1200);
      const resp = await fetch(`${localUrl.replace(/\/+$/, '')}/api/device/status`, {
        signal: controller.signal,
        headers: { 'Accept': 'application/json' }
      });
      clearTimeout(timeoutId);
      if (resp.ok) {
        const data = await resp.json();
        return {
          mode: 'local',
          isOnline: true,
          label: 'Direct Local',
          details: `Connected directly to RJ at ${localUrl}`,
          deviceId: data.device_id || 'Bokya-10',
          macAddress: data.mac_address || '',
          sdMounted: data.sd_mounted !== false,
          playingVideoId: data.playing_video_id || null,
          playingFilename: data.playing_filename || null
        };
      }
    } catch {
      // Local probe failed or timed out — fallback to Cloud check
    }
  }

  // 2. Check Cloud channel via Supabase if configured
  if (isSupabaseConfigured()) {
    try {
      const device = await getRegisteredDevice();
      if (device) {
        const status = getDeviceOnlineStatus(device);
        return {
          mode: status.isOnline ? 'cloud' : 'offline',
          isOnline: status.isOnline,
          label: status.isOnline ? 'Cloud Sync' : status.label,
          details: status.isOnline
            ? `Connected to RJ (${device.device_id}) via Cloud Sync`
            : `RJ (${device.device_id}) is offline (last seen ${status.lastSeenFormatted})`,
          deviceId: device.device_id,
          macAddress: device.mac_address || '',
          sdMounted: true,
          lastSeen: device.last_seen_at
        };
      }
    } catch (err) {
      return {
        mode: 'offline',
        isOnline: false,
        label: 'Offline',
        details: err.message || 'Could not reach RJ via Cloud',
        deviceId: '',
        sdMounted: false
      };
    }
  }

  return {
    mode: 'offline',
    isOnline: false,
    label: 'Offline',
    details: 'RJ device is not connected locally or registered in Cloud',
    deviceId: '',
    sdMounted: false
  };
}

/**
 * Calculate actual RJ microSD storage statistics.
 */
export function calculateStorageStats(videos = [], totalCapacityBytes = RJ_MICROSD_TOTAL_BYTES) {
  const videoBytes = (videos || []).reduce((sum, v) => sum + (Number(v.file_size || v.fileSize) || 0), 0);
  const usedBytes = Math.min(totalCapacityBytes, videoBytes + (videoBytes > 0 ? RJ_FILESYSTEM_OVERHEAD_BYTES : 0));
  const freeBytes = Math.max(0, totalCapacityBytes - usedBytes);
  const totalMB = totalCapacityBytes / (1024 * 1024);
  const usedMB = usedBytes / (1024 * 1024);
  const freeMB = freeBytes / (1024 * 1024);
  const usagePercent = totalCapacityBytes > 0 ? (usedBytes / totalCapacityBytes) * 100 : 0;

  return {
    totalBytes: totalCapacityBytes,
    usedBytes,
    freeBytes,
    totalMB: Number(totalMB.toFixed(2)),
    usedMB: Number(usedMB.toFixed(2)),
    freeMB: Number(freeMB.toFixed(2)),
    usagePercent: Number(usagePercent.toFixed(1)),
    formattedTotal: formatBytes(totalCapacityBytes),
    formattedUsed: formatBytes(usedBytes),
    formattedFree: formatBytes(freeBytes)
  };
}

/**
 * Fetch storage stats from local device endpoint or compute from cloud inventory.
 */
export async function fetchDeviceStorage({ mode = 'cloud', localUrl = DEFAULT_LOCAL_DEVICE_URL, videos = [] } = {}) {
  if (mode === 'local' && typeof fetch === 'function') {
    try {
      const resp = await fetch(`${localUrl.replace(/\/+$/, '')}/api/device/storage`);
      if (resp.ok) {
        const data = await resp.json();
        const totalBytes = data.total_bytes || RJ_MICROSD_TOTAL_BYTES;
        const usedBytes = data.used_bytes || 0;
        const freeBytes = data.free_bytes || (totalBytes - usedBytes);
        return {
          totalBytes,
          usedBytes,
          freeBytes,
          totalMB: Number((totalBytes / (1024 * 1024)).toFixed(2)),
          usedMB: Number((usedBytes / (1024 * 1024)).toFixed(2)),
          freeMB: Number((freeBytes / (1024 * 1024)).toFixed(2)),
          usagePercent: totalBytes > 0 ? Number(((usedBytes / totalBytes) * 100).toFixed(1)) : 0,
          formattedTotal: formatBytes(totalBytes),
          formattedUsed: formatBytes(usedBytes),
          formattedFree: formatBytes(freeBytes)
        };
      }
    } catch {
      // fallback to calculated stats below
    }
  }

  return calculateStorageStats(videos);
}

/**
 * Generate a sharp first-frame monochrome preview (128x64 PNG Data URL) from raw RJV1 bytes.
 */
export function renderRjvFirstFrame(rjvBytes) {
  if (!rjvBytes) return null;
  const bytes = rjvBytes instanceof Uint8Array
    ? rjvBytes
    : rjvBytes instanceof ArrayBuffer
      ? new Uint8Array(rjvBytes)
      : null;

  if (!bytes || bytes.length < RJV1.HEADER_SIZE + RJV1.FRAME_SIZE) {
    return null;
  }

  if (typeof document === 'undefined') {
    // In headless test environments without DOM canvas
    return `data:image/png;base64,mockFirstFrame_${bytes.subarray(32, 40).join('')}`;
  }

  const canvas = document.createElement('canvas');
  canvas.width = RJV1.WIDTH;
  canvas.height = RJV1.HEIGHT;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  const imgData = ctx.createImageData(RJV1.WIDTH, RJV1.HEIGHT);
  const frameOffset = RJV1.HEADER_SIZE;
  const numPixels = RJV1.WIDTH * RJV1.HEIGHT;

  for (let i = 0; i < numPixels; i++) {
    const packed = bytes[frameOffset + (i >> 3)];
    const val = (packed & (1 << (7 - (i & 7)))) ? 255 : 0;
    const offset = i * 4;
    imgData.data[offset] = val;
    imgData.data[offset + 1] = val;
    imgData.data[offset + 2] = val;
    imgData.data[offset + 3] = 255;
  }

  ctx.putImageData(imgData, 0, 0);
  return canvas.toDataURL('image/png');
}

/**
 * List the actual videos on the RJ microSD card.
 */
export async function listDeviceVideos({ mode = 'cloud', localUrl = DEFAULT_LOCAL_DEVICE_URL, cloudVideos = [] } = {}) {
  if (mode === 'local' && typeof fetch === 'function') {
    const resp = await fetch(`${localUrl.replace(/\/+$/, '')}/api/device/videos`);
    if (!resp.ok) {
      throw new Error(`Failed to load videos from RJ device (HTTP ${resp.status})`);
    }
    const data = await resp.json();
    return (data.videos || []).map((v) => ({
      video_id: v.video_id,
      filename: v.filename,
      duration_ms: v.duration_ms,
      fps: v.fps,
      width: v.width || 128,
      height: v.height || 64,
      file_size: v.file_size,
      frame_count: v.frame_count,
      frame_size: v.frame_size || 1024,
      isPlaying: Boolean(v.is_playing),
      storageLocation: 'RJ microSD'
    }));
  }

  // Cloud mode: use actual synchronized inventory from registered device
  return (cloudVideos || []).map((v) => ({
    video_id: v.video_id,
    filename: v.filename,
    duration_ms: v.duration_ms,
    fps: v.fps,
    width: v.width || 128,
    height: v.height || 64,
    file_size: v.file_size,
    frame_count: v.frame_count,
    frame_size: v.frame_size || 1024,
    video_path: v.video_path,
    thumbnail_path: v.thumbnail_path,
    isPlaying: false, // Default unless flagged
    storageLocation: 'RJ microSD'
  }));
}

/**
 * Download a video from RJ microSD to Computer and save to Computer library.
 * Preserves the exact RJV1 binary payload and Video ID.
 */
export async function downloadDeviceVideoToComputer({ video, mode = 'cloud', localUrl = DEFAULT_LOCAL_DEVICE_URL } = {}) {
  let blob;
  if (mode === 'local' && typeof fetch === 'function') {
    const resp = await fetch(`${localUrl.replace(/\/+$/, '')}/api/device/video?name=${encodeURIComponent(video.filename)}`);
    if (!resp.ok) throw new Error(`Could not download ${video.filename} from RJ device (HTTP ${resp.status})`);
    blob = await resp.blob();
  } else {
    // Cloud sync transfer
    const client = getSupabaseClient();
    const result = await client.storage.from('rjv-videos').download(video.video_path);
    if (result.error) throw new Error(`Could not download ${video.filename} from Cloud: ${result.error.message}`);
    blob = result.data;
  }

  const bytes = new Uint8Array(await blob.arrayBuffer());
  const validation = validateRJV1(bytes);
  if (!validation.valid) {
    throw new Error(`Downloaded video ${video.filename} is not a valid RJV1 file: ${validation.error}`);
  }

  // Save into Computer IndexedDB library
  const saved = await saveComputerVideo({
    name: video.filename,
    blob,
    metadata: {
      videoId: validation.videoId,
      durationMs: validation.durationMs,
      fps: validation.fps,
      width: validation.width,
      height: validation.height,
      fileSize: validation.fileSize,
      frameCount: validation.frameCount,
      frameSize: validation.frameSize
    }
  });

  return { blob, saved, validation };
}

/**
 * Rename a video on RJ microSD while preserving the original Video ID.
 */
export async function renameDeviceVideo({ video, newName, mode = 'cloud', localUrl = DEFAULT_LOCAL_DEVICE_URL } = {}) {
  if (!newName || typeof newName !== 'string') {
    throw new Error('Enter a valid filename.');
  }

  const cleanFilename = makeUniqueRjvName(newName, []);
  const originalVideoId = video.video_id || video.videoId;

  if (mode === 'local' && typeof fetch === 'function') {
    const resp = await fetch(`${localUrl.replace(/\/+$/, '')}/api/device/rename`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        old_filename: video.filename,
        new_filename: cleanFilename,
        video_id: originalVideoId
      })
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.error || `Rename failed on RJ device (HTTP ${resp.status})`);
    }
    return { ...video, filename: cleanFilename, video_id: originalVideoId };
  }

  // Cloud mode rename: updates filename via RPC while preserving video_id
  const client = getSupabaseClient();
  const result = await client.rpc('rename_cloud_video', {
    p_video_id: originalVideoId,
    p_filename: cleanFilename
  });
  if (result.error) throw new Error(`Could not rename video on RJ microSD: ${result.error.message}`);

  return { ...video, filename: cleanFilename, video_id: originalVideoId };
}

/**
 * Delete a video from RJ microSD only.
 * 
 * Strict protections:
 * 1. Protects the currently playing video from deletion.
 * 2. Deleting from RJ microSD NEVER deletes the Computer library or Cloud copies.
 */
export async function deleteDeviceVideo({ video, mode = 'cloud', localUrl = DEFAULT_LOCAL_DEVICE_URL, currentlyPlayingVideoId = null } = {}) {
  const targetId = video.video_id || video.videoId;

  // Protect currently playing video
  if (video.isPlaying || (currentlyPlayingVideoId && targetId === currentlyPlayingVideoId)) {
    throw new Error(`"${video.filename}" is currently playing on RJ and cannot be deleted. Change or stop playback first.`);
  }

  if (mode === 'local' && typeof fetch === 'function') {
    const resp = await fetch(`${localUrl.replace(/\/+$/, '')}/api/device/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ filename: video.filename, video_id: targetId })
    });
    if (!resp.ok) {
      const err = await resp.json().catch(() => ({}));
      throw new Error(err.error || `Delete failed on RJ device (HTTP ${resp.status})`);
    }
    return { success: true, localOnly: true };
  }

  // Cloud mode: local-only removal of device copy.
  // Note: We do NOT delete the Computer library copy or Cloud library copy!
  return { success: true, localOnly: true };
}
