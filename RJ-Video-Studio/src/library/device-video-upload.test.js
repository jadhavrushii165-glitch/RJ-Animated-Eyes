import test from 'node:test';
import assert from 'node:assert/strict';
import {
  handleDeviceVideoUpload,
  hashToken,
  isValidFilename,
  generateCandidateFilename
} from '../../supabase/functions/device-video-upload/handler.js';

const VALID_TOKEN = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2';
const VALID_OWNER_ID = 'owner-uuid-1234';
const VALID_DEVICE_ID = 'RJ-Device-01';
const VALID_VIDEO_ID = '0123456789abcdef';

function createValidRjv1Buffer(options = {}) {
  const {
    videoId = VALID_VIDEO_ID,
    fps = 10,
    frameCount = 10,
    durationMs = 1000,
    width = 128,
    height = 64,
    pixelFormat = 1,
    headerSize = 40,
    version = 1,
    magic = 'RJV1'
  } = options;

  const totalSize = 40 + frameCount * 1024;
  const buffer = new ArrayBuffer(totalSize);
  const view = new DataView(buffer);

  for (let i = 0; i < 4; i++) {
    view.setUint8(i, magic.charCodeAt(i));
  }
  view.setUint8(4, version);
  view.setUint8(5, headerSize);
  view.setUint16(6, width, true);
  view.setUint16(8, height, true);
  view.setUint8(10, fps);
  view.setUint8(11, pixelFormat);
  view.setUint32(12, frameCount, true);
  view.setUint32(16, 1024, true);
  view.setUint32(20, durationMs, true);
  view.setUint16(24, 0, true);

  for (let i = 0; i < 8; i++) {
    const byteVal = parseInt(videoId.substr(i * 2, 2), 16) || 0;
    view.setUint8(32 + i, byteVal);
  }

  return buffer;
}

function createMockSupabaseAdmin(options = {}) {
  const {
    deviceResult = {
      data: {
        user_id: VALID_OWNER_ID,
        device_id: VALID_DEVICE_ID,
        status: 'active'
      },
      error: null
    },
    initialVideos = [],
    signedUploadUrlResult = {
      data: { signedUrl: 'https://test.supabase.co/storage/v1/object/upload/sign/rjv-videos/test.rjv?token=signed' },
      error: null
    },
    downloadBuffer = null,
    insertErrorGenerator = null,
    updateError = null
  } = options;

  const storageRemoved = [];
  const insertedVideos = [];
  const updatedVideos = [];
  const videos = [...initialVideos];

  return {
    calls: {
      storageRemoved,
      insertedVideos,
      updatedVideos
    },
    from: (table) => {
      if (table === 'rj_devices') {
        return {
          select: () => {
            const chain = {
              eq: () => chain,
              maybeSingle: async () => deviceResult
            };
            return chain;
          }
        };
      }
      if (table === 'cloud_videos') {
        return {
          select: () => {
            const chain = {
              eqFilters: {},
              eq: (col, val) => {
                chain.eqFilters[col] = val;
                return chain;
              },
              maybeSingle: async () => {
                const found = videos.find((v) => {
                  for (const [k, val] of Object.entries(chain.eqFilters)) {
                    if (v[k] !== val) return false;
                  }
                  return true;
                });
                return { data: found || null, error: null };
              },
              then: (resolve) => {
                const filtered = videos.filter((v) => {
                  for (const [k, val] of Object.entries(chain.eqFilters)) {
                    if (v[k] !== val) return false;
                  }
                  return true;
                });
                resolve({ data: filtered, error: null });
              }
            };
            return chain;
          },
          insert: async (row) => {
            if (insertErrorGenerator) {
              const err = insertErrorGenerator(row);
              if (err) return { error: err };
            }
            if (videos.some((v) => v.owner_id === row.owner_id && v.video_id === row.video_id)) {
              return {
                error: {
                  code: '23505',
                  message: 'duplicate key value violates unique constraint "cloud_videos_pkey"',
                  details: 'Key (owner_id, video_id) already exists.'
                }
              };
            }
            if (videos.some((v) => v.owner_id === row.owner_id && v.filename.toLowerCase() === row.filename.toLowerCase())) {
              return {
                error: {
                  code: '23505',
                  message: 'duplicate key value violates unique constraint "cloud_videos_owner_id_filename_key"',
                  details: 'Key (owner_id, filename) already exists.'
                }
              };
            }
            insertedVideos.push(row);
            videos.push({ ...row });
            return { error: null };
          },
          update: (fields) => {
            const chain = {
              eqFilters: {},
              eq: (col, val) => {
                chain.eqFilters[col] = val;
                return chain;
              },
              select: () => {
                return chain;
              },
              then: (resolve) => {
                if (updateError) {
                  return resolve({ data: null, error: updateError });
                }
                const updated = [];
                for (const v of videos) {
                  let match = true;
                  for (const [k, val] of Object.entries(chain.eqFilters)) {
                    if (v[k] !== val) match = false;
                  }
                  if (match) {
                    Object.assign(v, fields);
                    updated.push({ ...v });
                  }
                }
                updatedVideos.push(...updated);
                resolve({ data: updated, error: null });
              }
            };
            return chain;
          }
        };
      }
      throw new Error(`Unexpected table ${table}`);
    },
    storage: {
      from: (bucket) => {
        if (bucket !== 'rjv-videos') throw new Error(`Unexpected bucket ${bucket}`);
        return {
          createSignedUploadUrl: async () => signedUploadUrlResult,
          download: async () => {
            if (!downloadBuffer) return { data: null, error: new Error('File not found') };
            const blob = new Blob([new Uint8Array(downloadBuffer)]);
            return { data: blob, error: null };
          },
          remove: async (paths) => {
            storageRemoved.push(...paths);
            return { data: null, error: null };
          }
        };
      }
    }
  };
}

function makeReserveRequest(bodyOverrides = {}, token = VALID_TOKEN) {
  const headers = new Headers();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  headers.set('Content-Type', 'application/json');

  const defaultBody = {
    action: 'reserve',
    video_id: VALID_VIDEO_ID,
    filename: 'Intro.rjv',
    file_size: 10280,
    frame_count: 10,
    fps: 10,
    duration_ms: 1000
  };

  return new Request('http://localhost/device-video-upload', {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...defaultBody, ...bodyOverrides })
  });
}

function makeCompleteRequest(bodyOverrides = {}, token = VALID_TOKEN) {
  const headers = new Headers();
  if (token) headers.set('Authorization', `Bearer ${token}`);
  headers.set('Content-Type', 'application/json');

  const defaultBody = {
    action: 'complete',
    video_id: VALID_VIDEO_ID
  };

  return new Request('http://localhost/device-video-upload', {
    method: 'POST',
    headers,
    body: JSON.stringify({ ...defaultBody, ...bodyOverrides })
  });
}

// 1. Missing / invalid device token
test('device-video-upload: rejects missing Authorization header with 401', async () => {
  const req = makeReserveRequest({}, null);
  const res = await handleDeviceVideoUpload(req, { supabaseAdmin: createMockSupabaseAdmin() });
  assert.equal(res.status, 401);
  const data = await res.json();
  assert.match(data.error, /Authorization header/i);
});

test('device-video-upload: rejects non-Bearer Authorization with 401', async () => {
  const headers = new Headers({ Authorization: `Basic ${VALID_TOKEN}` });
  const req = new Request('http://localhost/device-video-upload', { method: 'POST', headers, body: '{}' });
  const res = await handleDeviceVideoUpload(req, { supabaseAdmin: createMockSupabaseAdmin() });
  assert.equal(res.status, 401);
});

test('device-video-upload: rejects invalid token formats with 401', async () => {
  const req = makeReserveRequest({}, 'not-a-64-hex-token');
  const res = await handleDeviceVideoUpload(req, { supabaseAdmin: createMockSupabaseAdmin() });
  assert.equal(res.status, 401);
});

// 2. Inactive or unknown device
test('device-video-upload: rejects unknown device with 401', async () => {
  const mock = createMockSupabaseAdmin({ deviceResult: { data: null, error: null } });
  const req = makeReserveRequest();
  const res = await handleDeviceVideoUpload(req, { supabaseAdmin: mock });
  assert.equal(res.status, 401);
  const data = await res.json();
  assert.match(data.error, /Device not found/i);
});

test('device-video-upload: rejects pending or revoked device with 403', async () => {
  for (const status of ['pending', 'revoked']) {
    const mock = createMockSupabaseAdmin({
      deviceResult: { data: { user_id: VALID_OWNER_ID, device_id: VALID_DEVICE_ID, status }, error: null }
    });
    const req = makeReserveRequest();
    const res = await handleDeviceVideoUpload(req, { supabaseAdmin: mock });
    assert.equal(res.status, 403);
    const data = await res.json();
    assert.match(data.error, /not active/i);
  }
});

// 3. Owner isolation
test('device-video-upload: rejects client-supplied user_id or owner_id with 400', async () => {
  for (const forbiddenKey of ['user_id', 'owner_id']) {
    const req = makeReserveRequest({ [forbiddenKey]: 'attacker-uuid' });
    const res = await handleDeviceVideoUpload(req, { supabaseAdmin: createMockSupabaseAdmin() });
    assert.equal(res.status, 400);
    const data = await res.json();
    assert.match(data.error, /must not contain user_id or owner_id/i);
  }
});

test('device-video-upload: derives owner_id exclusively from device record', async () => {
  const mock = createMockSupabaseAdmin();
  const req = makeReserveRequest();
  const res = await handleDeviceVideoUpload(req, { supabaseAdmin: mock });
  assert.equal(res.status, 200);
  assert.equal(mock.calls.insertedVideos[0].owner_id, VALID_OWNER_ID);
});

// 4. Invalid request metadata
test('device-video-upload: rejects invalid video_id format with 400', async () => {
  for (const invalidVid of ['short', '1234567890abcdef1', 'NOT_HEX_01234567', '']) {
    const req = makeReserveRequest({ video_id: invalidVid });
    const res = await handleDeviceVideoUpload(req, { supabaseAdmin: createMockSupabaseAdmin() });
    assert.equal(res.status, 400);
  }
});

test('device-video-upload: rejects invalid filename with 400', async () => {
  for (const invalidName of ['bad/path.rjv', '..\\traversal.rjv', 'noext', 'test.mp4', 'col:on.rjv', 'a'.repeat(36) + '.rjv']) {
    const req = makeReserveRequest({ filename: invalidName });
    const res = await handleDeviceVideoUpload(req, { supabaseAdmin: createMockSupabaseAdmin() });
    assert.equal(res.status, 400);
  }
});

test('device-video-upload: rejects invalid numeric parameters and file_size mismatch with 400', async () => {
  const invalidCases = [
    { fps: 3 },
    { frame_count: 0 },
    { frame_count: 601 },
    { duration_ms: 0 },
    { duration_ms: 60001 },
    { file_size: 10279 }, // expected 10280 for 10 frames
    { file_size: 10281 }
  ];
  for (const badParams of invalidCases) {
    const req = makeReserveRequest(badParams);
    const res = await handleDeviceVideoUpload(req, { supabaseAdmin: createMockSupabaseAdmin() });
    assert.equal(res.status, 400);
  }
});

// 5. Successful new reservation
test('device-video-upload: successfully creates new reservation with signed upload URL', async () => {
  const mock = createMockSupabaseAdmin();
  const req = makeReserveRequest({ filename: 'Blink.rjv' });
  const res = await handleDeviceVideoUpload(req, { supabaseAdmin: mock });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.status, 'uploading');
  assert.equal(data.already_ready, false);
  assert.equal(data.resumed, false);
  assert.equal(data.filename, 'Blink.rjv');
  assert.match(data.upload_url, /token=signed/);

  assert.equal(mock.calls.insertedVideos.length, 1);
  const inserted = mock.calls.insertedVideos[0];
  assert.equal(inserted.owner_id, VALID_OWNER_ID);
  assert.equal(inserted.thumbnail_path, null);
  assert.equal(inserted.status, 'uploading');
  assert.equal(inserted.video_path, `${VALID_OWNER_ID}/${VALID_VIDEO_ID}.rjv`);
});

// 6. Filename collision and maximum filename length
test('device-video-upload: resolves collision and truncates base to guarantee <= 35 chars', async () => {
  const longName35 = 'abcdefghijklmnopqrstuvwxyz01234.rjv'; // exactly 35 chars
  const mock = createMockSupabaseAdmin({
    initialVideos: [
      { owner_id: VALID_OWNER_ID, filename: longName35 }
    ]
  });

  const req = makeReserveRequest({ filename: longName35 });
  const res = await handleDeviceVideoUpload(req, { supabaseAdmin: mock });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.notEqual(data.filename, longName35);
  assert.ok(data.filename.length <= 35, `Expected length <= 35 but was ${data.filename.length}: ${data.filename}`);
  assert.ok(data.filename.endsWith('.rjv'));
  assert.ok(data.filename.includes('_2.rjv'));
});

// 7. Concurrent (owner_id, video_id) insertion race
test('device-video-upload: handles concurrent PK collision by fetching record and resuming', async () => {
  let attempted = false;
  const racedRow = {
    owner_id: VALID_OWNER_ID,
    video_id: VALID_VIDEO_ID,
    filename: 'Raced.rjv',
    file_size: 10280,
    frame_count: 10,
    fps: 10,
    duration_ms: 1000,
    status: 'uploading',
    video_path: `${VALID_OWNER_ID}/${VALID_VIDEO_ID}.rjv`
  };

  const mock = createMockSupabaseAdmin({
    insertErrorGenerator: () => {
      if (!attempted) {
        attempted = true;
        // Simulate raced insert by pushing row directly
        mock.from('cloud_videos')._pushed = racedRow;
        return { code: '23505', message: 'duplicate key value violates unique constraint "cloud_videos_pkey"' };
      }
      return null;
    }
  });

  // Provide raced record on query
  const originalFrom = mock.from;
  mock.from = (table) => {
    const handler = originalFrom(table);
    if (table === 'cloud_videos') {
      const origSelect = handler.select;
      handler.select = () => {
        const chain = origSelect();
        const origMaybeSingle = chain.maybeSingle;
        chain.maybeSingle = async () => {
          if (attempted) return { data: racedRow, error: null };
          return origMaybeSingle();
        };
        return chain;
      };
    }
    return handler;
  };

  const req = makeReserveRequest({ filename: 'Raced.rjv' });
  const res = await handleDeviceVideoUpload(req, { supabaseAdmin: mock });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.resumed, true);
  assert.equal(data.filename, 'Raced.rjv');
});

// 8. Concurrent filename uniqueness race
test('device-video-upload: handles concurrent filename collision error 23505 by retrying next suffix', async () => {
  let insertAttempts = 0;
  const mock = createMockSupabaseAdmin({
    insertErrorGenerator: (row) => {
      insertAttempts++;
      if (insertAttempts === 1) {
        return { code: '23505', message: 'Key (owner_id, filename) already exists.' };
      }
      return null;
    }
  });

  const req = makeReserveRequest({ filename: 'RaceName.rjv' });
  const res = await handleDeviceVideoUpload(req, { supabaseAdmin: mock });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(insertAttempts, 2);
  assert.equal(data.filename, 'RaceName_2.rjv');
});

// 9. Matching uploading reservation retry
test('device-video-upload: returns existing uploading reservation with fresh signed URL', async () => {
  const existingUploading = {
    owner_id: VALID_OWNER_ID,
    video_id: VALID_VIDEO_ID,
    filename: 'InFlight.rjv',
    file_size: 10280,
    frame_count: 10,
    fps: 10,
    duration_ms: 1000,
    status: 'uploading',
    video_path: `${VALID_OWNER_ID}/${VALID_VIDEO_ID}.rjv`
  };

  const mock = createMockSupabaseAdmin({ initialVideos: [existingUploading] });
  const req = makeReserveRequest({ filename: 'InFlight.rjv' });
  const res = await handleDeviceVideoUpload(req, { supabaseAdmin: mock });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.status, 'uploading');
  assert.equal(data.resumed, true);
  assert.equal(data.filename, 'InFlight.rjv');
  assert.match(data.upload_url, /token=signed/);
});

// 10. Metadata conflict for an existing reservation
test('device-video-upload: returns 409 METADATA_CONFLICT when uploading reservation has differing metadata', async () => {
  const existingUploading = {
    owner_id: VALID_OWNER_ID,
    video_id: VALID_VIDEO_ID,
    filename: 'InFlight.rjv',
    file_size: 10280,
    frame_count: 10,
    fps: 10,
    duration_ms: 1000,
    status: 'uploading',
    video_path: `${VALID_OWNER_ID}/${VALID_VIDEO_ID}.rjv`
  };

  const mock = createMockSupabaseAdmin({ initialVideos: [existingUploading] });
  // Request different fps
  const req = makeReserveRequest({ fps: 5 });
  const res = await handleDeviceVideoUpload(req, { supabaseAdmin: mock });
  assert.equal(res.status, 409);
  const data = await res.json();
  assert.equal(data.code, 'METADATA_CONFLICT');
});

// 11. Already-ready reservation
test('device-video-upload: returns already_ready when existing record is ready with matching metadata', async () => {
  const existingReady = {
    owner_id: VALID_OWNER_ID,
    video_id: VALID_VIDEO_ID,
    filename: 'Finished.rjv',
    file_size: 10280,
    frame_count: 10,
    fps: 10,
    duration_ms: 1000,
    status: 'ready',
    video_path: `${VALID_OWNER_ID}/${VALID_VIDEO_ID}.rjv`
  };

  const mock = createMockSupabaseAdmin({ initialVideos: [existingReady] });
  const req = makeReserveRequest({ filename: 'Finished.rjv' });
  const res = await handleDeviceVideoUpload(req, { supabaseAdmin: mock });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.status, 'ready');
  assert.equal(data.already_ready, true);
  assert.equal(data.filename, 'Finished.rjv');
});

test('device-video-upload: returns 409 METADATA_CONFLICT when ready record has differing metadata', async () => {
  const existingReady = {
    owner_id: VALID_OWNER_ID,
    video_id: VALID_VIDEO_ID,
    filename: 'Finished.rjv',
    file_size: 10280,
    frame_count: 10,
    fps: 10,
    duration_ms: 1000,
    status: 'ready',
    video_path: `${VALID_OWNER_ID}/${VALID_VIDEO_ID}.rjv`
  };

  const mock = createMockSupabaseAdmin({ initialVideos: [existingReady] });
  const req = makeReserveRequest({ duration_ms: 2000 });
  const res = await handleDeviceVideoUpload(req, { supabaseAdmin: mock });
  assert.equal(res.status, 409);
  const data = await res.json();
  assert.equal(data.code, 'METADATA_CONFLICT');
});

// 12. Valid RJV1 completion
test('device-video-upload: complete action validates binary RJV1 header and sets status ready', async () => {
  const existingUploading = {
    owner_id: VALID_OWNER_ID,
    video_id: VALID_VIDEO_ID,
    filename: 'CompleteMe.rjv',
    file_size: 10280,
    frame_count: 10,
    fps: 10,
    duration_ms: 1000,
    status: 'uploading',
    video_path: `${VALID_OWNER_ID}/${VALID_VIDEO_ID}.rjv`
  };

  const validBuffer = createValidRjv1Buffer();
  const mock = createMockSupabaseAdmin({
    initialVideos: [existingUploading],
    downloadBuffer: validBuffer
  });

  const req = makeCompleteRequest();
  const res = await handleDeviceVideoUpload(req, { supabaseAdmin: mock });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.status, 'ready');
  assert.equal(data.already_ready, false);
  assert.equal(data.video_id, VALID_VIDEO_ID);
  assert.equal(data.filename, 'CompleteMe.rjv');

  assert.equal(mock.calls.updatedVideos.length, 1);
  assert.equal(mock.calls.updatedVideos[0].status, 'ready');
  assert.equal(mock.calls.storageRemoved.length, 0);
});

// 13. Invalid magic / version / header size / dimensions / pixel format
test('device-video-upload: complete rejects invalid header fields and defers storage cleanup', async () => {
  const existingUploading = {
    owner_id: VALID_OWNER_ID,
    video_id: VALID_VIDEO_ID,
    filename: 'BadHeader.rjv',
    file_size: 10280,
    frame_count: 10,
    fps: 10,
    duration_ms: 1000,
    status: 'uploading',
    video_path: `${VALID_OWNER_ID}/${VALID_VIDEO_ID}.rjv`
  };

  const badVariants = [
    { magic: 'BAD!' },
    { version: 2 },
    { headerSize: 41 },
    { width: 64 },
    { height: 128 },
    { pixelFormat: 0 }
  ];

  for (const variant of badVariants) {
    const invalidBuffer = createValidRjv1Buffer(variant);
    const mock = createMockSupabaseAdmin({
      initialVideos: [{ ...existingUploading }],
      downloadBuffer: invalidBuffer
    });

    const req = makeCompleteRequest();
    const res = await handleDeviceVideoUpload(req, { supabaseAdmin: mock });
    assert.equal(res.status, 400);
    const data = await res.json();
    assert.match(data.error, /Validation failed/i);
    // Deferred cleanup: do not delete storage objects synchronously during validation failures
    assert.equal(mock.calls.storageRemoved.length, 0);
  }
});

// 14. FPS, frame count, duration, file-size and video-ID mismatches
test('device-video-upload: complete rejects metadata mismatches with reservation', async () => {
  const existingUploading = {
    owner_id: VALID_OWNER_ID,
    video_id: VALID_VIDEO_ID,
    filename: 'Mismatch.rjv',
    file_size: 10280,
    frame_count: 10,
    fps: 10,
    duration_ms: 1000,
    status: 'uploading',
    video_path: `${VALID_OWNER_ID}/${VALID_VIDEO_ID}.rjv`
  };

  const mismatchVariants = [
    { fps: 5 },
    { frameCount: 5 },
    { durationMs: 2000 },
    { videoId: 'ffffffffffffffff' }
  ];

  for (const variant of mismatchVariants) {
    const invalidBuffer = createValidRjv1Buffer(variant);
    const mock = createMockSupabaseAdmin({
      initialVideos: [{ ...existingUploading }],
      downloadBuffer: invalidBuffer
    });

    const req = makeCompleteRequest();
    const res = await handleDeviceVideoUpload(req, { supabaseAdmin: mock });
    assert.equal(res.status, 400);
    const data = await res.json();
    assert.match(data.error, /Validation failed/i);
    // Deferred cleanup: do not delete storage objects synchronously during validation failures
    assert.equal(mock.calls.storageRemoved.length, 0);
  }
});

// 15. Deferred cleanup: invalid object is not deleted synchronously
test('device-video-upload: complete defers storage cleanup and preserves storage object on validation failure', async () => {
  const existingUploading = {
    owner_id: VALID_OWNER_ID,
    video_id: VALID_VIDEO_ID,
    filename: 'WrongSize.rjv',
    file_size: 10280,
    frame_count: 10,
    fps: 10,
    duration_ms: 1000,
    status: 'uploading',
    video_path: `${VALID_OWNER_ID}/${VALID_VIDEO_ID}.rjv`
  };

  const truncatedBuffer = new ArrayBuffer(5000);
  const mock = createMockSupabaseAdmin({
    initialVideos: [existingUploading],
    downloadBuffer: truncatedBuffer
  });

  const req = makeCompleteRequest();
  const res = await handleDeviceVideoUpload(req, { supabaseAdmin: mock });
  assert.equal(res.status, 400);
  // Storage file must NOT be deleted immediately so in-flight retries are not corrupted
  assert.equal(mock.calls.storageRemoved.length, 0);
});

// 16. Idempotent completion
test('device-video-upload: complete action is idempotent when record is already ready', async () => {
  const existingReady = {
    owner_id: VALID_OWNER_ID,
    video_id: VALID_VIDEO_ID,
    filename: 'AlreadyReady.rjv',
    file_size: 10280,
    frame_count: 10,
    fps: 10,
    duration_ms: 1000,
    status: 'ready',
    video_path: `${VALID_OWNER_ID}/${VALID_VIDEO_ID}.rjv`
  };

  const mock = createMockSupabaseAdmin({
    initialVideos: [existingReady]
  });

  const req = makeCompleteRequest();
  const res = await handleDeviceVideoUpload(req, { supabaseAdmin: mock });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.status, 'ready');
  assert.equal(data.already_ready, true);
  assert.equal(data.video_id, VALID_VIDEO_ID);
  assert.equal(data.filename, 'AlreadyReady.rjv');
  assert.equal(mock.calls.updatedVideos.length, 0);
});

// 17. Two simultaneous completion requests
test('device-video-upload: handles race between simultaneous complete requests idempotently', async () => {
  const existingUploading = {
    owner_id: VALID_OWNER_ID,
    video_id: VALID_VIDEO_ID,
    filename: 'Concurrent.rjv',
    file_size: 10280,
    frame_count: 10,
    fps: 10,
    duration_ms: 1000,
    status: 'uploading',
    video_path: `${VALID_OWNER_ID}/${VALID_VIDEO_ID}.rjv`
  };

  const validBuffer = createValidRjv1Buffer();
  const mock = createMockSupabaseAdmin({
    initialVideos: [existingUploading],
    downloadBuffer: validBuffer
  });

  // First complete request succeeds and transitions to ready
  const req1 = makeCompleteRequest();
  const res1 = await handleDeviceVideoUpload(req1, { supabaseAdmin: mock });
  assert.equal(res1.status, 200);
  const data1 = await res1.json();
  assert.equal(data1.already_ready, false);

  // Second complete request arrives and sees ready -> returns already_ready: true
  const req2 = makeCompleteRequest();
  const res2 = await handleDeviceVideoUpload(req2, { supabaseAdmin: mock });
  assert.equal(res2.status, 200);
  const data2 = await res2.json();
  assert.equal(data2.already_ready, true);
});

// 18. Simultaneous reservation requests for the same video
test('device-video-upload: safely handles simultaneous reservation requests arriving at nearly the same time for the same video', async () => {
  const mock = createMockSupabaseAdmin({
    initialVideos: []
  });

  const req1 = makeReserveRequest({ filename: 'Simultaneous.rjv' });
  const req2 = makeReserveRequest({ filename: 'Simultaneous.rjv' });

  // Both requests arrive concurrently
  const [res1, res2] = await Promise.all([
    handleDeviceVideoUpload(req1, { supabaseAdmin: mock }),
    handleDeviceVideoUpload(req2, { supabaseAdmin: mock })
  ]);

  assert.equal(res1.status, 200);
  assert.equal(res2.status, 200);

  const data1 = await res1.json();
  const data2 = await res2.json();

  assert.equal(data1.ok, true);
  assert.equal(data2.ok, true);
  assert.equal(data1.video_id, VALID_VIDEO_ID);
  assert.equal(data2.video_id, VALID_VIDEO_ID);
  assert.match(data1.upload_url, /^https:\/\//);
  assert.match(data2.upload_url, /^https:\/\//);

  // Exactly one database row was inserted
  assert.equal(mock.calls.insertedVideos.length, 1);
  assert.equal(mock.calls.insertedVideos[0].video_id, VALID_VIDEO_ID);
});

// 19. Simultaneous reservation request with conflicting metadata
test('device-video-upload: rejects simultaneous reservation request when metadata conflicts with initial reservation', async () => {
  const mock = createMockSupabaseAdmin({
    initialVideos: []
  });

  const req1 = makeReserveRequest({ filename: 'ConflictRace.rjv', fps: 10, file_size: 10280, frame_count: 10 });
  const res1 = await handleDeviceVideoUpload(req1, { supabaseAdmin: mock });
  assert.equal(res1.status, 200);

  // Second reservation request arrives for same video_id with different fps
  const req2 = makeReserveRequest({ filename: 'ConflictRace.rjv', fps: 5, file_size: 10280, frame_count: 10 });
  const res2 = await handleDeviceVideoUpload(req2, { supabaseAdmin: mock });
  assert.equal(res2.status, 409);
  const data2 = await res2.json();
  assert.equal(data2.code, 'METADATA_CONFLICT');
});

// 20. Repeated completion requests are idempotent and do not duplicate records
test('device-video-upload: repeated completion requests are idempotent and do not create duplicate records', async () => {
  const existingUploading = {
    owner_id: VALID_OWNER_ID,
    video_id: VALID_VIDEO_ID,
    filename: 'RepeatedComplete.rjv',
    file_size: 10280,
    frame_count: 10,
    fps: 10,
    duration_ms: 1000,
    status: 'uploading',
    video_path: `${VALID_OWNER_ID}/${VALID_VIDEO_ID}.rjv`
  };

  const validBuffer = createValidRjv1Buffer();
  const mock = createMockSupabaseAdmin({
    initialVideos: [existingUploading],
    downloadBuffer: validBuffer
  });

  // Initial completion
  const res1 = await handleDeviceVideoUpload(makeCompleteRequest(), { supabaseAdmin: mock });
  assert.equal(res1.status, 200);
  const data1 = await res1.json();
  assert.equal(data1.status, 'ready');
  assert.equal(data1.already_ready, false);

  // Repeat 1
  const res2 = await handleDeviceVideoUpload(makeCompleteRequest(), { supabaseAdmin: mock });
  assert.equal(res2.status, 200);
  const data2 = await res2.json();
  assert.equal(data2.status, 'ready');
  assert.equal(data2.already_ready, true);

  // Repeat 2
  const res3 = await handleDeviceVideoUpload(makeCompleteRequest(), { supabaseAdmin: mock });
  assert.equal(res3.status, 200);
  const data3 = await res3.json();
  assert.equal(data3.status, 'ready');
  assert.equal(data3.already_ready, true);

  // Verify status is ready and no duplicate records
  assert.equal(mock.calls.updatedVideos.length, 1);
  assert.equal(mock.calls.updatedVideos[0].status, 'ready');
});

// 21. Concurrent completion requests via Promise.all resolve idempotently
test('device-video-upload: concurrent completion requests via Promise.all resolve idempotently', async () => {
  const existingUploading = {
    owner_id: VALID_OWNER_ID,
    video_id: VALID_VIDEO_ID,
    filename: 'PromiseAllComplete.rjv',
    file_size: 10280,
    frame_count: 10,
    fps: 10,
    duration_ms: 1000,
    status: 'uploading',
    video_path: `${VALID_OWNER_ID}/${VALID_VIDEO_ID}.rjv`
  };

  const validBuffer = createValidRjv1Buffer();
  const mock = createMockSupabaseAdmin({
    initialVideos: [existingUploading],
    downloadBuffer: validBuffer
  });

  const [res1, res2] = await Promise.all([
    handleDeviceVideoUpload(makeCompleteRequest(), { supabaseAdmin: mock }),
    handleDeviceVideoUpload(makeCompleteRequest(), { supabaseAdmin: mock })
  ]);

  assert.equal(res1.status, 200);
  assert.equal(res2.status, 200);

  const data1 = await res1.json();
  const data2 = await res2.json();

  assert.equal(data1.ok, true);
  assert.equal(data2.ok, true);
  assert.equal(data1.status, 'ready');
  assert.equal(data2.status, 'ready');

  // One was the transitioner, the other was already_ready
  const alreadyReadyFlags = [data1.already_ready, data2.already_ready].sort();
  assert.deepEqual(alreadyReadyFlags, [false, true]);
});

// 22. Deferred cleanup preserves storage object so upload can be retried and completed
test('device-video-upload: deferred cleanup preserves storage object so upload can be retried and completed', async () => {
  const existingUploading = {
    owner_id: VALID_OWNER_ID,
    video_id: VALID_VIDEO_ID,
    filename: 'RetryAfterFail.rjv',
    file_size: 10280,
    frame_count: 10,
    fps: 10,
    duration_ms: 1000,
    status: 'uploading',
    video_path: `${VALID_OWNER_ID}/${VALID_VIDEO_ID}.rjv`
  };

  // Attempt 1: Incomplete / wrong size buffer uploaded
  const wrongSizeBuffer = new ArrayBuffer(5000);
  let currentBuffer = wrongSizeBuffer;

  const mock = createMockSupabaseAdmin({
    initialVideos: [existingUploading]
  });

  // Dynamic download buffer
  const origFrom = mock.from;
  mock.storage = {
    from: () => ({
      createSignedUploadUrl: async () => ({
        data: { signedUrl: 'https://test.supabase.co/storage/v1/object/upload/sign/rjv-videos/test.rjv?token=signed' },
        error: null
      }),
      download: async () => ({
        data: { arrayBuffer: async () => currentBuffer },
        error: null
      }),
      remove: async (paths) => {
        mock.calls.storageRemoved.push(...paths);
        return { data: null, error: null };
      }
    })
  };

  // Attempt 1 fails validation
  const res1 = await handleDeviceVideoUpload(makeCompleteRequest(), { supabaseAdmin: mock });
  assert.equal(res1.status, 400);
  // Storage was NOT removed
  assert.equal(mock.calls.storageRemoved.length, 0);

  // Client retries upload with valid complete file
  currentBuffer = createValidRjv1Buffer();

  // Attempt 2 completes successfully
  const res2 = await handleDeviceVideoUpload(makeCompleteRequest(), { supabaseAdmin: mock });
  assert.equal(res2.status, 200);
  const data2 = await res2.json();
  assert.equal(data2.status, 'ready');
  assert.equal(data2.already_ready, false);
});
