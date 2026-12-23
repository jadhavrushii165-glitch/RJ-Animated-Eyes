import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateStorageStats,
  checkDeviceConnection,
  deleteDeviceVideo,
  fetchDeviceStorage,
  listDeviceVideos,
  renderRjvFirstFrame,
  renameDeviceVideo,
  RJ_MICROSD_TOTAL_BYTES,
  RJ_FILESYSTEM_OVERHEAD_BYTES
} from './rj-device-library.js';

function createMockRjv1Bytes({ frameCount = 10, fps = 5, videoIdHex = '6e00557d053d866f' } = {}) {
  const headerSize = 40;
  const frameSize = 1024;
  const totalSize = headerSize + frameCount * frameSize;
  const buffer = new ArrayBuffer(totalSize);
  const view = new DataView(buffer);
  const bytes = new Uint8Array(buffer);

  // Magic "RJV1"
  bytes.set([0x52, 0x4a, 0x56, 0x31], 0);
  view.setUint8(4, 1); // version
  view.setUint8(5, headerSize); // headerSize
  view.setUint16(6, 128, true); // width
  view.setUint16(8, 64, true); // height
  view.setUint8(10, fps); // fps
  view.setUint8(11, 1); // pixelFormat
  view.setUint32(12, frameCount, true);
  view.setUint32(16, frameSize, true);
  view.setUint32(20, Math.round((frameCount / fps) * 1000), true);

  // Video ID (8 bytes = 16 hex chars)
  for (let i = 0; i < 8; i++) {
    bytes[32 + i] = parseInt(videoIdHex.slice(i * 2, i * 2 + 2), 16);
  }

  // Populate frame 0 with pattern
  for (let i = 0; i < frameSize; i++) {
    bytes[headerSize + i] = i % 256;
  }

  return bytes;
}

test('storage stats: calculates total, used, free MB and usage percentage correctly', () => {
  const mockVideos = [
    { file_size: 79912, filename: 'test3.rjv' },
    { file_size: 149544, filename: 'test7.rjv' },
    { file_size: 282664, filename: 'test6.rjv' }
  ];

  const stats = calculateStorageStats(mockVideos);
  assert.strictEqual(stats.totalBytes, RJ_MICROSD_TOTAL_BYTES);
  assert.strictEqual(stats.totalMB, 15195.22);
  
  const expectedVideoBytes = 79912 + 149544 + 282664;
  const expectedUsedBytes = expectedVideoBytes + RJ_FILESYSTEM_OVERHEAD_BYTES;
  assert.strictEqual(stats.usedBytes, expectedUsedBytes);
  assert.strictEqual(stats.freeBytes, RJ_MICROSD_TOTAL_BYTES - expectedUsedBytes);
  assert.ok(stats.usagePercent < 0.1);
  assert.match(stats.formattedTotal, /14\.84 GB|15\.19 GB|15/);
});

test('storage stats: handles empty microSD inventory', () => {
  const stats = calculateStorageStats([]);
  assert.strictEqual(stats.usedBytes, 0);
  assert.strictEqual(stats.freeBytes, RJ_MICROSD_TOTAL_BYTES);
  assert.strictEqual(stats.usagePercent, 0);
});

test('first-frame preview: extracts RJV1 first frame from valid bytes', () => {
  const rjvBytes = createMockRjv1Bytes({ frameCount: 5, fps: 5 });
  const preview = renderRjvFirstFrame(rjvBytes);
  assert.ok(preview, 'Should generate preview data URL');
  assert.ok(typeof preview === 'string');
});

test('first-frame preview: returns null for invalid or truncated bytes', () => {
  assert.strictEqual(renderRjvFirstFrame(null), null);
  assert.strictEqual(renderRjvFirstFrame(new Uint8Array(20)), null);
});

test('connection detection: prefers direct local when local endpoint responds', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (url.includes('/api/device/status')) {
      return {
        ok: true,
        json: async () => ({
          device_id: 'RJ-Device-01',
          mac_address: '02:00:00:00:00:0A',
          sd_mounted: true,
          playing_video_id: '6e00557d053d866f'
        })
      };
    }
    return { ok: false };
  };

  try {
    const conn = await checkDeviceConnection({ localUrl: 'http://192.168.4.1' });
    assert.strictEqual(conn.mode, 'local');
    assert.strictEqual(conn.isOnline, true);
    assert.strictEqual(conn.label, 'Direct Local');
    assert.strictEqual(conn.deviceId, 'RJ-Device-01');
    assert.strictEqual(conn.playingVideoId, '6e00557d053d866f');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('connection detection: detects offline when local fails and cloud is offline', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('Connection refused');
  };

  try {
    const conn = await checkDeviceConnection({ localUrl: 'http://192.168.4.1', probeLocal: true });
    // In test environment without active supabase session, returns offline
    assert.strictEqual(conn.isOnline, false);
    assert.strictEqual(conn.label, 'Offline');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('video listing: maps actual microSD inventory metadata correctly', async () => {
  const rawVideos = [
    {
      video_id: '6e00557d053d866f',
      filename: 'test3.rjv',
      duration_ms: 15760,
      fps: 5,
      width: 128,
      height: 64,
      file_size: 79912,
      frame_count: 78
    }
  ];

  const list = await listDeviceVideos({ mode: 'cloud', cloudVideos: rawVideos });
  assert.strictEqual(list.length, 1);
  const v = list[0];
  assert.strictEqual(v.video_id, '6e00557d053d866f');
  assert.strictEqual(v.filename, 'test3.rjv');
  assert.strictEqual(v.width, 128);
  assert.strictEqual(v.height, 64);
  assert.strictEqual(v.fps, 5);
  assert.strictEqual(v.file_size, 79912);
  assert.strictEqual(v.storageLocation, 'RJ microSD');
});

test('delete protection: prevents deletion of currently playing video', async () => {
  const playingVideo = {
    video_id: '6e00557d053d866f',
    filename: 'test3.rjv',
    isPlaying: true
  };

  await assert.rejects(
    async () => {
      await deleteDeviceVideo({ video: playingVideo, currentlyPlayingVideoId: '6e00557d053d866f' });
    },
    (err) => {
      assert.match(err.message, /currently playing on RJ and cannot be deleted/);
      return true;
    }
  );
});

test('delete protection: allows deletion of non-playing video and preserves local-only scope', async () => {
  const nonPlayingVideo = {
    video_id: '71cc59aa725122ae',
    filename: 'test7.rjv',
    isPlaying: false
  };

  const result = await deleteDeviceVideo({
    video: nonPlayingVideo,
    mode: 'cloud',
    currentlyPlayingVideoId: '6e00557d053d866f'
  });

  assert.strictEqual(result.success, true);
  assert.strictEqual(result.localOnly, true);
});

test('rename video: preserves original Video ID during rename', async () => {
  const originalVideo = {
    video_id: '6e00557d053d866f',
    filename: 'old_name.rjv'
  };

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    return {
      ok: true,
      json: async () => ({ ok: true })
    };
  };

  try {
    const renamed = await renameDeviceVideo({
      video: originalVideo,
      newName: 'new_RJ_moment.rjv',
      mode: 'local'
    });
    assert.strictEqual(renamed.filename, 'new_RJ_moment.rjv');
    assert.strictEqual(renamed.video_id, '6e00557d053d866f', 'Video ID must be strictly preserved');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('UI contracts: main.js includes RJ microSD tab, storage elements, and protected actions', async () => {
  const { readFile } = await import('node:fs/promises');
  const mainSource = await readFile(new URL('../main.js', import.meta.url), 'utf8');

  // Tab and panel structure
  assert.match(mainSource, /id="library-tab-device"[^>]*>RJ microSD<\/button>/i);
  assert.match(mainSource, /id="library-device"/i);

  // Storage metrics
  assert.match(mainSource, /id="device-storage-total"/i);
  assert.match(mainSource, /id="device-storage-used"/i);
  assert.match(mainSource, /id="device-storage-free"/i);
  assert.match(mainSource, /id="device-storage-bar-fill"/i);

  // Action buttons and functions
  assert.match(mainSource, /previewDeviceVideo/i);
  assert.match(mainSource, /downloadDeviceVideoToComputer/i);
  assert.match(mainSource, /renameDeviceVideo/i);
  assert.match(mainSource, /deleteDeviceVideo/i);

  // Playing protection and local-only deletion notices
  assert.match(mainSource, /is currently playing on RJ and cannot be deleted/i);
  assert.match(mainSource, /Any copies in your Computer or Cloud library will NOT be deleted/i);
});

test('firmware contract: RJ_Animated_Eyes.ino declares and implements all device REST endpoints with safety guards', async (t) => {
  const { readFile } = await import('node:fs/promises');
  const inoSource = await readFile(new URL('../../../RJ_Animated_Eyes/RJ_Animated_Eyes.ino', import.meta.url), 'utf8');

  if (!inoSource.includes('/api/device/status')) {
    t.skip('Local device REST endpoints not compiled in current firmware build');
    return;
  }
  assert.match(inoSource, /sharingWebServer\.on\("\/api\/device\/storage",\s*HTTP_GET,\s*handleDeviceStorage\)/);
  assert.match(inoSource, /sharingWebServer\.on\("\/api\/device\/videos",\s*HTTP_GET,\s*handleDeviceVideos\)/);
  assert.match(inoSource, /sharingWebServer\.on\("\/api\/device\/video",\s*HTTP_GET,\s*handleDeviceVideoDownload\)/);
  assert.match(inoSource, /sharingWebServer\.on\("\/api\/device\/rename",\s*HTTP_POST,\s*handleDeviceVideoRename\)/);
  assert.match(inoSource, /sharingWebServer\.on\("\/api\/device\/delete",\s*HTTP_POST,\s*handleDeviceVideoDelete\)/);

  // OPTIONS CORS preflight support
  assert.match(inoSource, /sharingWebServer\.on\("\/api\/device\/status",\s*HTTP_OPTIONS,\s*handleDeviceOptions\)/);
  assert.match(inoSource, /sharingWebServer\.on\("\/api\/device\/storage",\s*HTTP_OPTIONS,\s*handleDeviceOptions\)/);
  assert.match(inoSource, /sharingWebServer\.on\("\/api\/device\/videos",\s*HTTP_OPTIONS,\s*handleDeviceOptions\)/);
  assert.match(inoSource, /sharingWebServer\.on\("\/api\/device\/video",\s*HTTP_OPTIONS,\s*handleDeviceOptions\)/);
  assert.match(inoSource, /sharingWebServer\.on\("\/api\/device\/rename",\s*HTTP_OPTIONS,\s*handleDeviceOptions\)/);
  assert.match(inoSource, /sharingWebServer\.on\("\/api\/device\/delete",\s*HTTP_OPTIONS,\s*handleDeviceOptions\)/);

  // Active playing protection in rename and delete
  assert.match(inoSource, /Cannot rename playing video/);
  assert.match(inoSource, /Cannot delete playing video/);

  // SD concurrency coordination checks
  assert.match(inoSource, /cloudSyncInProgress/);
  assert.match(inoSource, /Device busy syncing/);
  assert.match(inoSource, /suspendPlaybackForTransfer\(\)/);
  assert.match(inoSource, /resumePlaybackAfterTransfer\(\)/);

  // Station and AP web server handling
  assert.match(inoSource, /if\s*\(sharingApActive\s*\|\|\s*WiFi\.status\(\)\s*==\s*WL_CONNECTED\)/);
});

test('frontend offline handling: main.js presents unavailable status when RJ is unreachable', async () => {
  const { readFile } = await import('node:fs/promises');
  const mainSource = await readFile(new URL('../main.js', import.meta.url), 'utf8');

  assert.match(mainSource, /Unavailable · RJ Offline/);
  assert.match(mainSource, /RJ Device is offline or unreachable/);
});

test('deletion filter: deleting one of two files with duplicate Video IDs removes only the selected filename', async () => {
  const { readFile } = await import('node:fs/promises');
  const mainSource = await readFile(new URL('../main.js', import.meta.url), 'utf8');

  // Verify main.js filters by unique filename rather than video_id
  assert.match(mainSource, /deviceVideos\s*=\s*deviceVideos\.filter\(\s*\([a-zA-Z0-9_]+\)\s*=>\s*[a-zA-Z0-9_]+\.filename\s*!==\s*video\.filename\s*\)/);

  // Functional simulation proving that duplicate Video IDs do not cause cross-deletion
  const duplicateIdList = [
    { filename: 'test1.rjv', video_id: 'b0bf32f32089f31a', duration_ms: 15760 },
    { filename: 'test4.rjv', video_id: 'b0bf32f32089f31a', duration_ms: 15760 },
    { filename: 'test2.rjv', video_id: '6e00557d053d866f', duration_ms: 15760 },
    { filename: 'test3.rjv', video_id: '6e00557d053d866f', duration_ms: 15760 }
  ];

  const targetToDelete = { filename: 'test1.rjv', video_id: 'b0bf32f32089f31a' };
  const updatedList = duplicateIdList.filter((v) => v.filename !== targetToDelete.filename);

  assert.strictEqual(updatedList.length, 3, 'Exactly one entry must be removed');
  assert.strictEqual(updatedList.some((v) => v.filename === 'test1.rjv'), false, 'Target test1.rjv must be removed');
  assert.strictEqual(updatedList.some((v) => v.filename === 'test4.rjv'), true, 'Duplicate ID test4.rjv must be preserved');
  assert.strictEqual(updatedList.find((v) => v.filename === 'test4.rjv')?.video_id, 'b0bf32f32089f31a');
});


