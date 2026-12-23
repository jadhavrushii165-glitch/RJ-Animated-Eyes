import test from 'node:test';
import assert from 'node:assert/strict';
import {
  handleDeviceAudioUpload,
  hashToken
} from '../../supabase/functions/device-audio-upload/handler.js';

const VALID_TOKEN = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0c1d2e3f4a5b6c7d8e9f0a1b2';
const VALID_OWNER_ID = 'owner-uuid-1234';
const VALID_DEVICE_ID = 'RJ-Device-01';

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
    initialRecordings = [],
    signedUploadUrlResult = {
      data: { signedUrl: 'https://test.supabase.co/storage/v1/object/upload/sign/rj-audio/test.wav?token=signed' },
      error: null
    },
    storageFiles = [],
    insertError = null,
    updateError = null,
    dbDeleteError = null,
    storageDeleteError = null,
    authUserResult = null
  } = options;

  const recordings = [...initialRecordings];
  const insertedRecordings = [];
  const updatedRecordings = [];
  const deletedRecordings = [];
  const removedStorageFiles = [];
  const signedUploadUrlCalls = [];

  return {
    calls: {
      insertedRecordings,
      updatedRecordings,
      deletedRecordings,
      removedStorageFiles,
      signedUploadUrlCalls
    },
    auth: {
      getUser: async (token) => {
        if (authUserResult) return authUserResult;
        if (token === 'valid-user-jwt') {
          return { data: { user: { id: VALID_OWNER_ID } }, error: null };
        }
        if (typeof token === 'string' && token.startsWith('user-jwt-')) {
          return { data: { user: { id: token.replace('user-jwt-', '') } }, error: null };
        }
        return { data: { user: null }, error: new Error('Invalid user session') };
      }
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
      if (table === 'rj_audio_recordings') {
        return {
          select: () => {
            const filter = {};
            const chain = {
              eq: (col, val) => {
                filter[col] = val;
                return chain;
              },
              maybeSingle: async () => {
                const found = recordings.find(r => {
                  for (const [k, v] of Object.entries(filter)) {
                    if (r[k] !== v) return false;
                  }
                  return true;
                });
                return { data: found || null, error: null };
              }
            };
            return chain;
          },
          insert: async (data) => {
            if (insertError) return { error: insertError };
            const row = { id: recordings.length + 1, ...data };
            recordings.push(row);
            insertedRecordings.push(row);
            return { error: null };
          },
          update: (data) => {
            const chain = {
              eq: (col, val) => {
                if (updateError) return Promise.resolve({ error: updateError });
                for (const r of recordings) {
                  if (r[col] === val) {
                    Object.assign(r, data);
                    updatedRecordings.push({ ...r });
                  }
                }
                return Promise.resolve({ error: null });
              }
            };
            return chain;
          },
          delete: () => {
            const chain = {
              eq: (col, val) => {
                if (dbDeleteError) return Promise.resolve({ error: dbDeleteError });
                const idx = recordings.findIndex(r => r[col] === val);
                if (idx !== -1) {
                  deletedRecordings.push(recordings[idx]);
                  recordings.splice(idx, 1);
                }
                return Promise.resolve({ error: null });
              }
            };
            return chain;
          }
        };
      }
      throw new Error(`Unexpected table: ${table}`);
    },
    storage: {
      from: (bucket) => {
        assert.equal(bucket, 'rj-audio');
        return {
          createSignedUploadUrl: async (path, opts) => {
            signedUploadUrlCalls.push({ path, opts });
            return signedUploadUrlResult;
          },
          list: async (folder, opts = {}) => {
            const search = opts.search || '';
            const matching = storageFiles.filter(f => !search || f.name.includes(search));
            return { data: matching, error: null };
          },
          remove: async (paths) => {
            if (storageDeleteError) return { error: storageDeleteError };
            removedStorageFiles.push(...paths);
            return { data: paths, error: null };
          }
        };
      }
    }
  };
}

function makeRequest(body, options = {}) {
  const {
    method = 'POST',
    token = VALID_TOKEN,
    includeAuth = true,
    headers = {}
  } = options;

  const reqHeaders = new Headers(headers);
  if (includeAuth) {
    reqHeaders.set('Authorization', `Bearer ${token}`);
  }
  if (body !== undefined && method !== 'GET' && method !== 'HEAD') {
    reqHeaders.set('Content-Type', 'application/json');
  }

  return new Request('https://test.supabase.co/functions/v1/device-audio-upload', {
    method,
    headers: reqHeaders,
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined
  });
}

test('device-audio-upload: OPTIONS CORS handling', async () => {
  const req = makeRequest(undefined, { method: 'OPTIONS', includeAuth: false });
  const res = await handleDeviceAudioUpload(req);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('Access-Control-Allow-Origin'), '*');
});

test('device-audio-upload: rejects non-POST methods with 405', async () => {
  const req = makeRequest(undefined, { method: 'GET' });
  const res = await handleDeviceAudioUpload(req);
  assert.equal(res.status, 405);
});

test('device-audio-upload: rejects missing or invalid Authorization header with 401', async () => {
  const reqNoAuth = makeRequest({}, { includeAuth: false });
  const resNoAuth = await handleDeviceAudioUpload(reqNoAuth);
  assert.equal(resNoAuth.status, 401);

  const reqBadToken = makeRequest({}, { token: 'too-short-token' });
  const resBadToken = await handleDeviceAudioUpload(reqBadToken);
  assert.equal(resBadToken.status, 401);
});

test('device-audio-upload: rejects inactive or unverified device', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    deviceResult: {
      data: { user_id: VALID_OWNER_ID, device_id: VALID_DEVICE_ID, status: 'revoked' },
      error: null
    }
  });
  const req = makeRequest({ action: 'reserve' });
  const res = await handleDeviceAudioUpload(req, { supabaseAdmin: mockAdmin });
  assert.equal(res.status, 403);
});

test('device-audio-upload: rejects client-supplied user_id or owner_id with 400', async () => {
  const mockAdmin = createMockSupabaseAdmin();
  const req = makeRequest({ action: 'reserve', user_id: 'spoofed-uuid' });
  const res = await handleDeviceAudioUpload(req, { supabaseAdmin: mockAdmin });
  assert.equal(res.status, 400);
});

test('device-audio-upload reserve: validates recording_type, filename, and file_size', async () => {
  const mockAdmin = createMockSupabaseAdmin();

  // Bad recording_type
  let res = await handleDeviceAudioUpload(makeRequest({
    action: 'reserve',
    recording_type: 'unknown',
    filename: 'AUTO_20261124_011000.wav',
    file_size: 1000
  }), { supabaseAdmin: mockAdmin });
  assert.equal(res.status, 400);

  // Bad filename (not ending in .wav)
  res = await handleDeviceAudioUpload(makeRequest({
    action: 'reserve',
    recording_type: 'automatic',
    filename: 'AUTO_20261124_011000.mp3',
    file_size: 1000
  }), { supabaseAdmin: mockAdmin });
  assert.equal(res.status, 400);

  // Bad file_size (< 45)
  res = await handleDeviceAudioUpload(makeRequest({
    action: 'reserve',
    recording_type: 'automatic',
    filename: 'AUTO_20261124_011000.wav',
    file_size: 40
  }), { supabaseAdmin: mockAdmin });
  assert.equal(res.status, 400);

  // Bad file_size (> 50 MB)
  res = await handleDeviceAudioUpload(makeRequest({
    action: 'reserve',
    recording_type: 'automatic',
    filename: 'AUTO_20261124_011000.wav',
    file_size: 60000000
  }), { supabaseAdmin: mockAdmin });
  assert.equal(res.status, 400);
});

test('device-audio-upload reserve: successfully reserves automatic recording and returns signed upload URL', async () => {
  const mockAdmin = createMockSupabaseAdmin();
  const req = makeRequest({
    action: 'reserve',
    recording_type: 'automatic',
    filename: 'AUTO_20261124_011000.wav',
    file_size: 4800044,
    duration_ms: 300000,
    recorded_at: '2026-11-24T01:10:00.000Z'
  });

  const res = await handleDeviceAudioUpload(req, { supabaseAdmin: mockAdmin });
  assert.equal(res.status, 201);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.status, 'uploading');
  assert.equal(data.file_path, `${VALID_OWNER_ID}/automatic/AUTO_20261124_011000.wav`);
  assert.ok(data.upload_url.includes('signed'));
  assert.equal(mockAdmin.calls.insertedRecordings.length, 1);
  assert.equal(mockAdmin.calls.insertedRecordings[0].status, 'uploading');
  assert.equal(mockAdmin.calls.signedUploadUrlCalls.length, 1);
  assert.deepEqual(mockAdmin.calls.signedUploadUrlCalls[0].opts, { upsert: true });
});

test('device-audio-upload reserve: retrying a reservation when object already exists re-issues signed upload URL with upsert: true', async () => {
  const existingPath = `${VALID_OWNER_ID}/automatic/AUTO_20261124_011000.wav`;
  const mockAdmin = createMockSupabaseAdmin({
    initialRecordings: [{
      id: 10,
      user_id: VALID_OWNER_ID,
      device_id: VALID_DEVICE_ID,
      recording_type: 'automatic',
      filename: 'AUTO_20261124_011000.wav',
      file_path: existingPath,
      file_size: 4800044,
      duration_ms: 300000,
      status: 'uploading'
    }],
    storageFiles: [{
      name: 'AUTO_20261124_011000.wav',
      metadata: { size: 4800044 }
    }]
  });

  const req = makeRequest({
    action: 'reserve',
    recording_type: 'automatic',
    filename: 'AUTO_20261124_011000.wav',
    file_size: 4800044,
    duration_ms: 300000
  });

  const res = await handleDeviceAudioUpload(req, { supabaseAdmin: mockAdmin });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.status, 'uploading');
  assert.equal(data.file_path, existingPath);
  assert.ok(data.upload_url.includes('signed'));

  // Must not insert a duplicate row
  assert.equal(mockAdmin.calls.insertedRecordings.length, 0);

  // Must re-issue signed upload URL with upsert: true so existing storage object does not block retry
  assert.equal(mockAdmin.calls.signedUploadUrlCalls.length, 1);
  assert.equal(mockAdmin.calls.signedUploadUrlCalls[0].path, existingPath);
  assert.deepEqual(mockAdmin.calls.signedUploadUrlCalls[0].opts, { upsert: true });
});

test('device-audio-upload: operations on one recording do not overwrite or delete unrelated recordings', async () => {
  const unrelatedRecording = {
    id: 101,
    user_id: VALID_OWNER_ID,
    device_id: 'Other-Device-99',
    recording_type: 'automatic',
    filename: 'AUTO_UNRELATED.wav',
    file_path: `${VALID_OWNER_ID}/automatic/AUTO_UNRELATED.wav`,
    file_size: 200000,
    status: 'ready'
  };

  const targetRecording = {
    id: 102,
    user_id: VALID_OWNER_ID,
    device_id: VALID_DEVICE_ID,
    recording_type: 'automatic',
    filename: 'AUTO_TARGET.wav',
    file_path: `${VALID_OWNER_ID}/automatic/AUTO_TARGET.wav`,
    file_size: 300000,
    status: 'uploading'
  };

  const mockAdmin = createMockSupabaseAdmin({
    initialRecordings: [unrelatedRecording, targetRecording],
    storageFiles: [
      { name: 'AUTO_UNRELATED.wav', metadata: { size: 200000 } },
      { name: 'AUTO_TARGET.wav', metadata: { size: 300000 } }
    ]
  });

  // Complete target recording
  const completeReq = makeRequest({
    action: 'complete',
    recording_type: 'automatic',
    filename: 'AUTO_TARGET.wav'
  });
  const completeRes = await handleDeviceAudioUpload(completeReq, { supabaseAdmin: mockAdmin });
  assert.equal(completeRes.status, 200);

  // Verify only target was marked ready and unrelated was NOT modified
  assert.equal(mockAdmin.calls.updatedRecordings.length, 1);
  assert.equal(mockAdmin.calls.updatedRecordings[0].id, 102);
  assert.equal(unrelatedRecording.status, 'ready');
  assert.equal(unrelatedRecording.id, 101);

  // Delete target recording as owner
  const deleteReq = makeRequest({
    action: 'delete',
    recording_id: 102,
    file_path: `${VALID_OWNER_ID}/automatic/AUTO_TARGET.wav`
  }, { token: 'valid-user-jwt' });
  const deleteRes = await handleDeviceAudioUpload(deleteReq, { supabaseAdmin: mockAdmin });
  assert.equal(deleteRes.status, 200);

  // Verify only target was deleted from DB and storage
  assert.equal(mockAdmin.calls.deletedRecordings.length, 1);
  assert.equal(mockAdmin.calls.deletedRecordings[0].id, 102);
  assert.equal(mockAdmin.calls.removedStorageFiles.length, 1);
  assert.equal(mockAdmin.calls.removedStorageFiles[0], `${VALID_OWNER_ID}/automatic/AUTO_TARGET.wav`);
});

test('device-audio-upload reserve: idempotent handling when already ready', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    initialRecordings: [{
      user_id: VALID_OWNER_ID,
      device_id: VALID_DEVICE_ID,
      recording_type: 'talk',
      filename: 'TALK_20261124_012000.wav',
      file_path: `${VALID_OWNER_ID}/talk/TALK_20261124_012000.wav`,
      file_size: 960044,
      status: 'ready'
    }]
  });

  const req = makeRequest({
    action: 'reserve',
    recording_type: 'talk',
    filename: 'TALK_20261124_012000.wav',
    file_size: 960044
  });

  const res = await handleDeviceAudioUpload(req, { supabaseAdmin: mockAdmin });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.status, 'ready');
  assert.equal(data.already_ready, true);
});

test('device-audio-upload complete: verifies storage object existence and size before marking ready', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    initialRecordings: [{
      id: 42,
      user_id: VALID_OWNER_ID,
      device_id: VALID_DEVICE_ID,
      recording_type: 'automatic',
      filename: 'AUTO_20261124_011000.wav',
      file_path: `${VALID_OWNER_ID}/automatic/AUTO_20261124_011000.wav`,
      file_size: 4800044,
      status: 'uploading'
    }],
    storageFiles: [{
      name: 'AUTO_20261124_011000.wav',
      metadata: { size: 4800044 }
    }]
  });

  const req = makeRequest({
    action: 'complete',
    recording_type: 'automatic',
    filename: 'AUTO_20261124_011000.wav'
  });

  const res = await handleDeviceAudioUpload(req, { supabaseAdmin: mockAdmin });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.status, 'ready');
  assert.equal(mockAdmin.calls.updatedRecordings[0].status, 'ready');
});

test('device-audio-upload complete: rejects when object is missing in storage or size mismatches', async () => {
  // Missing object
  const mockAdminMissing = createMockSupabaseAdmin({
    initialRecordings: [{
      id: 42,
      user_id: VALID_OWNER_ID,
      device_id: VALID_DEVICE_ID,
      recording_type: 'automatic',
      filename: 'AUTO_20261124_011000.wav',
      file_size: 4800044,
      status: 'uploading'
    }],
    storageFiles: [] // Empty storage
  });

  let res = await handleDeviceAudioUpload(makeRequest({
    action: 'complete',
    recording_type: 'automatic',
    filename: 'AUTO_20261124_011000.wav'
  }), { supabaseAdmin: mockAdminMissing });
  assert.equal(res.status, 400);

  // Size mismatch
  const mockAdminMismatch = createMockSupabaseAdmin({
    initialRecordings: [{
      id: 42,
      user_id: VALID_OWNER_ID,
      device_id: VALID_DEVICE_ID,
      recording_type: 'automatic',
      filename: 'AUTO_20261124_011000.wav',
      file_size: 4800044,
      status: 'uploading'
    }],
    storageFiles: [{
      name: 'AUTO_20261124_011000.wav',
      metadata: { size: 100 } // Truncated!
    }]
  });

  res = await handleDeviceAudioUpload(makeRequest({
    action: 'complete',
    recording_type: 'automatic',
    filename: 'AUTO_20261124_011000.wav'
  }), { supabaseAdmin: mockAdminMismatch });
  assert.equal(res.status, 400);
  const data = await res.json();
  assert.equal(data.code, 'SIZE_MISMATCH');
});

test('device-audio-upload delete: rejects device tokens attempting delete with 403', async () => {
  const mockAdmin = createMockSupabaseAdmin();
  const req = makeRequest({
    action: 'delete',
    recording_id: 1,
    file_path: 'owner/automatic/REC.wav'
  }, { token: VALID_TOKEN }); // 64-hex device token

  const res = await handleDeviceAudioUpload(req, { supabaseAdmin: mockAdmin });
  assert.equal(res.status, 403);
  const data = await res.json();
  assert.ok(data.error.includes('Devices cannot delete'));
});

test('device-audio-upload user token: rejects non-delete actions with 400', async () => {
  const mockAdmin = createMockSupabaseAdmin();
  const req = makeRequest({
    action: 'reserve',
    recording_type: 'automatic',
    filename: 'TEST.wav',
    file_size: 100000
  }, { token: 'valid-user-jwt' });

  const res = await handleDeviceAudioUpload(req, { supabaseAdmin: mockAdmin });
  assert.equal(res.status, 400);
  const data = await res.json();
  assert.ok(data.error.includes("Expected 'delete'"));
});

test('device-audio-upload user token: rejects invalid user token with 401', async () => {
  const mockAdmin = createMockSupabaseAdmin();
  const req = makeRequest({
    action: 'delete',
    recording_id: 1,
    file_path: 'owner/automatic/REC.wav'
  }, { token: 'invalid-jwt-token' });

  const res = await handleDeviceAudioUpload(req, { supabaseAdmin: mockAdmin });
  assert.equal(res.status, 401);
});

test('device-audio-upload delete: validates required parameters', async () => {
  const mockAdmin = createMockSupabaseAdmin();

  // Missing file_path
  let res = await handleDeviceAudioUpload(makeRequest({
    action: 'delete',
    recording_id: 1
  }, { token: 'valid-user-jwt' }), { supabaseAdmin: mockAdmin });
  assert.equal(res.status, 400);

  // Missing recording_id
  res = await handleDeviceAudioUpload(makeRequest({
    action: 'delete',
    file_path: 'some/path.wav'
  }, { token: 'valid-user-jwt' }), { supabaseAdmin: mockAdmin });
  assert.equal(res.status, 400);
});

test('device-audio-upload delete: returns 404 when recording does not exist', async () => {
  const mockAdmin = createMockSupabaseAdmin({ initialRecordings: [] });
  const req = makeRequest({
    action: 'delete',
    recording_id: 999,
    file_path: `${VALID_OWNER_ID}/automatic/missing.wav`
  }, { token: 'valid-user-jwt' });

  const res = await handleDeviceAudioUpload(req, { supabaseAdmin: mockAdmin });
  assert.equal(res.status, 404);
});

test('device-audio-upload delete: rejects when user does not own recording with 403', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    initialRecordings: [{
      id: 5,
      user_id: 'different-user-id',
      file_path: 'different-user-id/automatic/REC.wav',
      filename: 'REC.wav',
      status: 'ready'
    }]
  });

  const req = makeRequest({
    action: 'delete',
    recording_id: 5,
    file_path: 'different-user-id/automatic/REC.wav'
  }, { token: 'valid-user-jwt' }); // Authenticates as VALID_OWNER_ID

  const res = await handleDeviceAudioUpload(req, { supabaseAdmin: mockAdmin });
  assert.equal(res.status, 403);
  const data = await res.json();
  assert.ok(data.error.includes('permission'));
});

test('device-audio-upload delete: rejects when file_path does not match recording with 400', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    initialRecordings: [{
      id: 6,
      user_id: VALID_OWNER_ID,
      file_path: `${VALID_OWNER_ID}/automatic/CORRECT.wav`,
      filename: 'CORRECT.wav',
      status: 'ready'
    }]
  });

  const req = makeRequest({
    action: 'delete',
    recording_id: 6,
    file_path: `${VALID_OWNER_ID}/automatic/WRONG.wav`
  }, { token: 'valid-user-jwt' });

  const res = await handleDeviceAudioUpload(req, { supabaseAdmin: mockAdmin });
  assert.equal(res.status, 400);
  const data = await res.json();
  assert.ok(data.error.includes('does not match'));
});

test('device-audio-upload delete: preserves DB record when storage deletion fails (500 STORAGE_DELETE_ERROR)', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    initialRecordings: [{
      id: 7,
      user_id: VALID_OWNER_ID,
      file_path: `${VALID_OWNER_ID}/automatic/REC_7.wav`,
      filename: 'REC_7.wav',
      status: 'ready'
    }],
    storageDeleteError: new Error('S3 connection timeout')
  });

  const req = makeRequest({
    action: 'delete',
    recording_id: 7,
    file_path: `${VALID_OWNER_ID}/automatic/REC_7.wav`
  }, { token: 'valid-user-jwt' });

  const res = await handleDeviceAudioUpload(req, { supabaseAdmin: mockAdmin });
  assert.equal(res.status, 500);
  const data = await res.json();
  assert.equal(data.code, 'STORAGE_DELETE_ERROR');

  // Verify DB record was NOT deleted
  assert.equal(mockAdmin.calls.deletedRecordings.length, 0);
});

test('device-audio-upload delete: returns 500 PARTIAL_DELETION_FAILURE when DB delete fails after storage deletion', async () => {
  const mockAdmin = createMockSupabaseAdmin({
    initialRecordings: [{
      id: 8,
      user_id: VALID_OWNER_ID,
      file_path: `${VALID_OWNER_ID}/automatic/REC_8.wav`,
      filename: 'REC_8.wav',
      status: 'ready'
    }],
    dbDeleteError: new Error('Postgres deadlock')
  });

  const req = makeRequest({
    action: 'delete',
    recording_id: 8,
    file_path: `${VALID_OWNER_ID}/automatic/REC_8.wav`
  }, { token: 'valid-user-jwt' });

  const res = await handleDeviceAudioUpload(req, { supabaseAdmin: mockAdmin });
  assert.equal(res.status, 500);
  const data = await res.json();
  assert.equal(data.code, 'PARTIAL_DELETION_FAILURE');
  assert.ok(data.reconciliation);
  assert.equal(data.reconciliation.storage_deleted, true);
  assert.equal(data.reconciliation.db_deleted, false);

  // Verify storage remove WAS called
  assert.ok(mockAdmin.calls.removedStorageFiles.includes(`${VALID_OWNER_ID}/automatic/REC_8.wav`));
});

test('device-audio-upload delete: successfully deletes storage object and database record', async () => {
  const targetPath = `${VALID_OWNER_ID}/automatic/REC_GOOD.wav`;
  const mockAdmin = createMockSupabaseAdmin({
    initialRecordings: [{
      id: 9,
      user_id: VALID_OWNER_ID,
      file_path: targetPath,
      filename: 'REC_GOOD.wav',
      status: 'ready'
    }]
  });

  const req = makeRequest({
    action: 'delete',
    recording_id: 9,
    file_path: targetPath
  }, { token: 'valid-user-jwt' });

  const res = await handleDeviceAudioUpload(req, { supabaseAdmin: mockAdmin });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.deleted, true);
  assert.equal(data.recording_id, 9);
  assert.equal(data.file_path, targetPath);

  // Verify storage object was removed
  assert.ok(mockAdmin.calls.removedStorageFiles.includes(targetPath));
  // Verify database record was deleted
  assert.equal(mockAdmin.calls.deletedRecordings.length, 1);
  assert.equal(mockAdmin.calls.deletedRecordings[0].id, 9);
});

