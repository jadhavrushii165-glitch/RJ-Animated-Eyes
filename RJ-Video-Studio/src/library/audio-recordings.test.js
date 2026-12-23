import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatAudioDuration,
  formatFileSize,
  getIstDateKey,
  formatIstDateHeader,
  groupRecordingsByDate,
  fetchAudioRecordings,
  getAudioSignedUrl,
  deleteAudioRecording,
  renderAudioCard,
  renderAudioDayGroup,
  renderAudioLibrary
} from './audio-recordings.js';

test('formatAudioDuration: accurately formats durations from milliseconds', () => {
  assert.equal(formatAudioDuration(0), '0s');
  assert.equal(formatAudioDuration(-100), '0s');
  assert.equal(formatAudioDuration(null), '0s');
  assert.equal(formatAudioDuration(undefined), '0s');
  assert.equal(formatAudioDuration(45000), '45s');
  assert.equal(formatAudioDuration(59000), '59s');
  assert.equal(formatAudioDuration(60000), '1m 00s');
  assert.equal(formatAudioDuration(102000), '1m 42s');
  assert.equal(formatAudioDuration(300000), '5m 00s');
  assert.equal(formatAudioDuration(600000), '10m 00s');
});

test('formatFileSize: formats bytes into human-readable B, KB, and MB', () => {
  assert.equal(formatFileSize(0), '0 B');
  assert.equal(formatFileSize(-5), '0 B');
  assert.equal(formatFileSize(null), '0 B');
  assert.equal(formatFileSize(512), '512 B');
  assert.equal(formatFileSize(1024), '1.0 KB');
  assert.equal(formatFileSize(960000), '937.5 KB');
  assert.equal(formatFileSize(4800044), '4.58 MB');
  assert.equal(formatFileSize(52428800), '50.00 MB');
});

test('getIstDateKey: formats date key as YYYY-MM-DD in Asia/Kolkata timezone', () => {
  assert.equal(getIstDateKey(null), '');
  assert.equal(getIstDateKey(undefined), '');
  assert.equal(getIstDateKey('invalid-date'), '');

  // Midday UTC stays same date in IST
  assert.equal(getIstDateKey('2026-11-24T06:00:00Z'), '2026-11-24');

  // 19:00 UTC is 00:30 IST the next day (+5:30)
  assert.equal(getIstDateKey('2026-11-23T19:00:00Z'), '2026-11-24');

  // 18:29 UTC is 23:59 IST the same day
  assert.equal(getIstDateKey('2026-11-23T18:29:00Z'), '2026-11-23');
});

test('formatIstDateHeader: formats date keys and ISO strings into readable IST headers', () => {
  assert.equal(formatIstDateHeader(null), '');
  assert.equal(formatIstDateHeader(''), '');
  assert.equal(formatIstDateHeader('invalid'), '');

  assert.equal(formatIstDateHeader('2026-11-24'), '24 November 2026');
  assert.equal(formatIstDateHeader('2026-01-05'), '5 January 2026');

  // Crossing UTC midnight into IST
  assert.equal(formatIstDateHeader('2026-11-23T19:00:00Z'), '24 November 2026');
});

test('groupRecordingsByDate: groups and sorts newest day first, and newest recording first within day', () => {
  const recordings = [
    { id: 1, filename: 'REC_OLD_DAY.wav', recorded_at: '2026-11-23T10:00:00Z' },
    { id: 2, filename: 'REC_NEW_DAY_EARLY.wav', recorded_at: '2026-11-24T02:00:00Z' },
    { id: 3, filename: 'REC_NEW_DAY_LATE.wav', recorded_at: '2026-11-24T14:30:00Z' },
    { id: 4, filename: 'REC_CROSS_MIDNIGHT.wav', recorded_at: '2026-11-24T19:00:00Z' } // 00:30 Nov 25 IST
  ];

  const groups = groupRecordingsByDate(recordings);
  assert.equal(groups.length, 3);

  // Group 0: 2026-11-25 (Nov 24 19:00 UTC = Nov 25 IST)
  assert.equal(groups[0].dateKey, '2026-11-25');
  assert.equal(groups[0].dateLabel, '25 November 2026');
  assert.equal(groups[0].recordings.length, 1);
  assert.equal(groups[0].recordings[0].filename, 'REC_CROSS_MIDNIGHT.wav');

  // Group 1: 2026-11-24
  assert.equal(groups[1].dateKey, '2026-11-24');
  assert.equal(groups[1].dateLabel, '24 November 2026');
  assert.equal(groups[1].recordings.length, 2);
  // Within day: newest first (REC_NEW_DAY_LATE before REC_NEW_DAY_EARLY)
  assert.equal(groups[1].recordings[0].filename, 'REC_NEW_DAY_LATE.wav');
  assert.equal(groups[1].recordings[1].filename, 'REC_NEW_DAY_EARLY.wav');

  // Group 2: 2026-11-23
  assert.equal(groups[2].dateKey, '2026-11-23');
  assert.equal(groups[2].dateLabel, '23 November 2026');
  assert.equal(groups[2].recordings.length, 1);
  assert.equal(groups[2].recordings[0].filename, 'REC_OLD_DAY.wav');

  // Empty or invalid input
  assert.deepEqual(groupRecordingsByDate([]), []);
  assert.deepEqual(groupRecordingsByDate(null), []);
});

test('fetchAudioRecordings: validation and error handling', async () => {
  const resNoClient = await fetchAudioRecordings(null, 'automatic');
  assert.ok(resNoClient.error);

  const mockClient = { from: () => {} };
  const resBadType = await fetchAudioRecordings(mockClient, 'music');
  assert.ok(resBadType.error);
});

test('fetchAudioRecordings: queries recordings and handles empty or missing table gracefully', async () => {
  let capturedQuery = {};
  const mockClient = {
    from: (table) => {
      assert.equal(table, 'rj_audio_recordings');
      const chain = {
        select: (cols) => {
          capturedQuery.cols = cols;
          return chain;
        },
        eq: (col, val) => {
          capturedQuery[col] = val;
          return chain;
        },
        order: (col, opts) => {
          capturedQuery.orderCol = col;
          capturedQuery.orderOpts = opts;
          return Promise.resolve({
            data: [
              {
                id: 1,
                filename: 'AUTO_20261124_011000.wav',
                recording_type: 'automatic',
                file_path: 'owner/automatic/AUTO_20261124_011000.wav',
                file_size: 4800044,
                duration_ms: 300000,
                recorded_at: '2026-11-24T01:10:00Z',
                status: 'ready'
              }
            ],
            error: null
          });
        }
      };
      return chain;
    }
  };

  const { data, error } = await fetchAudioRecordings(mockClient, 'automatic');
  assert.equal(error, null);
  assert.equal(data.length, 1);
  assert.equal(data[0].filename, 'AUTO_20261124_011000.wav');
  assert.equal(capturedQuery.recording_type, 'automatic');
  assert.equal(capturedQuery.status, 'ready');
  assert.equal(capturedQuery.orderCol, 'recorded_at');
});

test('fetchAudioRecordings: handles 42P01 table-not-found error without throwing', async () => {
  const mockClientMissingTable = {
    from: () => ({
      select: () => ({
        eq: () => ({
          eq: () => ({
            order: () => Promise.resolve({
              data: null,
              error: { code: '42P01', message: 'relation does not exist' }
            })
          })
        })
      })
    })
  };

  const { data, error } = await fetchAudioRecordings(mockClientMissingTable, 'talk');
  assert.equal(error, null);
  assert.deepEqual(data, []);
});

test('getAudioSignedUrl: calls createSignedUrl and handles null/error', async () => {
  const mockClient = {
    storage: {
      from: (bucket) => {
        assert.equal(bucket, 'rj-audio');
        return {
          createSignedUrl: async (path, expiresIn) => {
            assert.equal(expiresIn, 3600);
            if (path.includes('good_audio')) {
              return { data: { signedUrl: `https://test.supabase.co/${path}?token=abc` }, error: null };
            }
            return { data: null, error: new Error('File not found') };
          }
        };
      }
    }
  };

  const urlValid = await getAudioSignedUrl(mockClient, 'owner/automatic/good_audio.wav');
  assert.ok(urlValid.includes('https://test.supabase.co'));

  const urlInvalid = await getAudioSignedUrl(mockClient, 'owner/automatic/missing.wav');
  assert.equal(urlInvalid, null);

  const urlNull = await getAudioSignedUrl(null, 'any');
  assert.equal(urlNull, null);
});

test('renderAudioCard: formats and renders automatic recording card with audio tag, download, and delete buttons', () => {
  const recording = {
    id: 10,
    filename: 'AUTO_20261124_011000.wav',
    recording_type: 'automatic',
    file_path: 'owner/automatic/AUTO_20261124_011000.wav',
    file_size: 4800044,
    duration_ms: 300000,
    recorded_at: '2026-11-23T17:00:00Z', // 10:30 PM IST
    status: 'ready'
  };
  const signedUrl = 'https://supabase.co/signed/AUTO_20261124_011000.wav';

  const html = renderAudioCard(recording, signedUrl);
  assert.ok(html.includes('AUTO_20261124_011000.wav'));
  assert.ok(html.includes('Automatic'));
  assert.ok(html.includes('audio-badge-auto'));
  assert.ok(html.includes('23 Nov 2026, 10:30 PM')); // IST formatted
  assert.ok(html.includes('5m 00s'));
  assert.ok(html.includes('4.58 MB'));
  assert.ok(html.includes('<audio controls preload="none" class="audio-player" src="https://supabase.co/signed/AUTO_20261124_011000.wav"></audio>'));
  assert.ok(html.includes('Download WAV'));
  assert.ok(html.includes('audio-delete-btn'));
  assert.ok(html.includes('Delete'));
});

test('renderAudioCard: formats talk recording card with talk badge and handles missing signed URL', () => {
  const recording = {
    id: 11,
    filename: 'TALK_20261124_012000.wav',
    recording_type: 'talk',
    file_path: 'owner/talk/TALK_20261124_012000.wav',
    file_size: 960044,
    duration_ms: 60000,
    recorded_at: '2026-11-23T17:30:00Z', // 11:00 PM IST
    status: 'ready'
  };

  const html = renderAudioCard(recording, '');
  assert.ok(html.includes('TALK_20261124_012000.wav'));
  assert.ok(html.includes('Talk'));
  assert.ok(html.includes('audio-badge-talk'));
  assert.ok(html.includes('1m 00s'));
  assert.ok(html.includes('937.5 KB'));
  assert.ok(html.includes('Audio playback unavailable'));
  assert.ok(html.includes('audio-delete-btn'));
});

test('renderAudioDayGroup: renders date header, count badge, and cards container', () => {
  const group = {
    dateKey: '2026-11-24',
    dateLabel: '24 November 2026',
    recordings: [
      { id: 1, filename: 'REC1.wav', recording_type: 'automatic', file_path: 'p1.wav', duration_ms: 10000, file_size: 1000, recorded_at: '2026-11-24T10:00:00Z' },
      { id: 2, filename: 'REC2.wav', recording_type: 'automatic', file_path: 'p2.wav', duration_ms: 20000, file_size: 2000, recorded_at: '2026-11-24T11:00:00Z' }
    ]
  };

  // Expanded
  const htmlExpanded = renderAudioDayGroup(group, { 'p1.wav': 'https://url1', 'p2.wav': 'https://url2' }, false);
  assert.ok(htmlExpanded.includes('24 November 2026'));
  assert.ok(htmlExpanded.includes('2 recordings'));
  assert.ok(htmlExpanded.includes('aria-expanded="true"'));
  assert.ok(!htmlExpanded.includes('audio-day-recordings hidden'));
  assert.ok(htmlExpanded.includes('REC1.wav'));
  assert.ok(htmlExpanded.includes('REC2.wav'));

  // Collapsed
  const htmlCollapsed = renderAudioDayGroup(group, {}, true);
  assert.ok(htmlCollapsed.includes('aria-expanded="false"'));
  assert.ok(htmlCollapsed.includes('audio-day-group collapsed'));
  assert.ok(htmlCollapsed.includes('audio-day-recordings hidden'));
});

test('renderAudioLibrary: renders multiple day groups and handles empty array', () => {
  assert.equal(renderAudioLibrary([]), '');
  assert.equal(renderAudioLibrary(null), '');

  const recordings = [
    { id: 1, filename: 'REC_A.wav', recording_type: 'automatic', file_path: 'a.wav', duration_ms: 5000, file_size: 500, recorded_at: '2026-11-24T10:00:00Z' },
    { id: 2, filename: 'REC_B.wav', recording_type: 'automatic', file_path: 'b.wav', duration_ms: 6000, file_size: 600, recorded_at: '2026-11-23T10:00:00Z' }
  ];

  const html = renderAudioLibrary(recordings, { 'a.wav': 'http://a', 'b.wav': 'http://b' }, { '2026-11-23': true });
  assert.ok(html.includes('24 November 2026'));
  assert.ok(html.includes('23 November 2026'));
  // 2026-11-23 is collapsed per collapsedMap
  assert.ok(html.includes('data-date-key="2026-11-23"'));
  assert.ok(html.includes('audio-day-group collapsed" data-date-key="2026-11-23"'));
});

test('deleteAudioRecording: handles validation, auth check, and invokes Edge Function', async () => {
  // Missing client or invalid parameters
  const resNoClient = await deleteAudioRecording(null, { id: 1, file_path: 'p.wav' });
  assert.equal(resNoClient.success, false);

  const resNoRec = await deleteAudioRecording({}, null);
  assert.equal(resNoRec.success, false);

  // Unauthenticated user
  const mockClientUnauth = {
    auth: {
      getUser: async () => ({ data: { user: null }, error: new Error('Not signed in') })
    }
  };
  const resUnauth = await deleteAudioRecording(mockClientUnauth, { id: 1, file_path: 'p.wav' });
  assert.equal(resUnauth.success, false);
  assert.ok(resUnauth.error.message.includes('must be signed in'));

  // Owner mismatch
  const mockClientOtherUser = {
    auth: {
      getUser: async () => ({ data: { user: { id: 'user-1' } }, error: null })
    }
  };
  const resOwnerMismatch = await deleteAudioRecording(mockClientOtherUser, {
    id: 1,
    user_id: 'user-2', // Different owner
    file_path: 'p.wav'
  });
  assert.equal(resOwnerMismatch.success, false);
  assert.ok(resOwnerMismatch.error.message.includes('do not have permission'));

  // Successful deletion
  let capturedPayload = null;
  const mockClientSuccess = {
    auth: {
      getUser: async () => ({ data: { user: { id: 'user-1' } }, error: null })
    },
    functions: {
      invoke: async (functionName, options) => {
        assert.equal(functionName, 'device-audio-upload');
        capturedPayload = options.body;
        return {
          data: { ok: true, deleted: true, recording_id: 1 },
          error: null
        };
      }
    }
  };

  const resSuccess = await deleteAudioRecording(mockClientSuccess, {
    id: 1,
    user_id: 'user-1',
    file_path: 'user-1/automatic/REC.wav'
  });
  assert.equal(resSuccess.success, true);
  assert.equal(capturedPayload.action, 'delete');
  assert.equal(capturedPayload.recording_id, 1);
  assert.equal(capturedPayload.file_path, 'user-1/automatic/REC.wav');

  // Partial failure from edge function
  const mockClientPartial = {
    auth: {
      getUser: async () => ({ data: { user: { id: 'user-1' } }, error: null })
    },
    functions: {
      invoke: async () => ({
        data: {
          code: 'PARTIAL_DELETION_FAILURE',
          error: 'Storage file was deleted, but database record could not be removed',
          reconciliation: { recording_id: 2, file_path: 'p2.wav', storage_deleted: true, db_deleted: false }
        },
        error: null
      })
    }
  };

  const resPartial = await deleteAudioRecording(mockClientPartial, { id: 2, file_path: 'p2.wav' });
  assert.equal(resPartial.success, false);
  assert.equal(resPartial.partialFailure, true);
  assert.equal(resPartial.reconciliation.storage_deleted, true);
});
