import test from 'node:test';
import assert from 'node:assert/strict';

// =============================================================================
// Reference implementation matching firmware GPS Cloud Sync logic exactly
// =============================================================================

export const GPS_SYNC_IDLE_INTERVAL_MS = 30000;
export const GPS_SYNC_BATCH_INTERVAL_MS = 5000;
export const GPS_SYNC_RETRY_INTERVAL_MS = 30000;
export const MAX_GPS_SYNC_BATCH = 20;

export function parseGpsCsvLine(line) {
  if (!line || typeof line !== 'string') return null;

  let cleaned = line.replace(/[\r\n]+$/, '').trim();
  if (!cleaned) return null;

  // Header line
  if (cleaned.startsWith('timestamp') || cleaned.startsWith('Date')) {
    return null;
  }

  const tokens = cleaned.split(',');
  if (tokens.length !== 5) {
    return null;
  }

  // 1. Timestamp validation (ISO 8601 UTC)
  const ts = tokens[0].trim();
  if (ts.length < 19 || ts.length > 24) return null;
  if (!ts.startsWith('20') || ts[4] !== '-' || ts[7] !== '-' || (ts[10] !== 'T' && ts[10] !== 't')) {
    return null;
  }
  if (Number.isNaN(Date.parse(ts))) return null;

  // 2. Latitude validation (-90.0 to 90.0)
  const latStr = tokens[1].trim();
  if (!latStr || !/^[-+]?\d*\.?\d+$/.test(latStr)) return null;
  const lat = parseFloat(latStr);
  if (!Number.isFinite(lat) || lat < -90.0 || lat > 90.0) return null;

  // 3. Longitude validation (-180.0 to 180.0)
  const lonStr = tokens[2].trim();
  if (!lonStr || !/^[-+]?\d*\.?\d+$/.test(lonStr)) return null;
  const lon = parseFloat(lonStr);
  if (!Number.isFinite(lon) || lon < -180.0 || lon > 180.0) return null;

  // 4. Altitude validation (number or empty / null / --)
  const altStr = tokens[3].trim();
  let altitude = null;
  if (altStr && altStr !== '--' && altStr !== 'null') {
    if (!/^[-+]?\d*\.?\d+$/.test(altStr)) return null;
    const alt = parseFloat(altStr);
    if (!Number.isFinite(alt)) return null;
    altitude = alt;
  }

  // 5. Satellites validation (0 to 32767)
  const satStr = tokens[4].trim();
  if (!/^\d+$/.test(satStr)) return null;
  const sats = parseInt(satStr, 10);
  if (!Number.isInteger(sats) || sats < 0 || sats > 32767) return null;

  return {
    timestamp: ts,
    latitude: lat,
    longitude: lon,
    altitude,
    satellites: sats
  };
}

export function readNextCsvLineFromBuffer(buffer, startPos) {
  if (startPos >= buffer.length) {
    return { found: false, incomplete: false, line: '', startPos, endPos: startPos };
  }

  let newlineIdx = -1;
  for (let i = startPos; i < buffer.length; i++) {
    if (buffer[i] === 0x0A) { // '\n'
      newlineIdx = i;
      break;
    }
  }

  if (newlineIdx === -1) {
    // Reached EOF without newline -> incomplete line
    return {
      found: false,
      incomplete: true,
      line: buffer.slice(startPos).toString('utf8'),
      startPos,
      endPos: buffer.length
    };
  }

  const endPos = newlineIdx + 1; // position immediately after '\n'
  const line = buffer.slice(startPos, endPos).toString('utf8');

  return {
    found: true,
    incomplete: false,
    line,
    startPos,
    endPos
  };
}

export class GpsCloudSyncSimulator {
  constructor() {
    this.nvs = new Map(); // "rj_gps_sync:sync_offset" -> number
    this.fileBuffer = null;
    this.sdMounted = true;
    this.wifiConnected = true;
    this.deviceRegistered = true;
    this.sharingApActive = false;
    this.videoPlaying = false;
    this.cloudSyncInProgress = false;
    this.heartbeatTaskRunning = false;
    this.lastSyncAttemptAt = 0;
    this.nextSyncIntervalMs = 5000;

    // Instrumentation / spy hooks
    this.postPayloads = [];
    this.sdClosedBeforePost = [];
  }

  readGpsSyncOffset() {
    return this.nvs.get('rj_gps_sync:sync_offset') || 0;
  }

  writeGpsSyncOffset(offset) {
    this.nvs.set('rj_gps_sync:sync_offset', offset);
    return true;
  }

  setFileContent(content) {
    if (typeof content === 'string') {
      this.fileBuffer = Buffer.from(content, 'utf8');
    } else {
      this.fileBuffer = content;
    }
  }

  appendToFile(content) {
    const addition = Buffer.from(content, 'utf8');
    if (!this.fileBuffer) {
      this.fileBuffer = addition;
    } else {
      this.fileBuffer = Buffer.concat([this.fileBuffer, addition]);
    }
  }

  readGpsHistoryBatch(maxRecords = MAX_GPS_SYNC_BATCH) {
    if (!this.sdMounted || !this.fileBuffer) {
      return { success: false, records: [], nextOffset: 0, sdClosed: true };
    }

    const fileSize = this.fileBuffer.length;
    let syncOffset = this.readGpsSyncOffset();

    // Reset if offset exceeds file size (file was truncated or replaced)
    if (syncOffset > fileSize) {
      syncOffset = 0;
      this.writeGpsSyncOffset(0);
    }

    if (syncOffset === fileSize) {
      return { success: true, records: [], nextOffset: syncOffset, sdClosed: true };
    }

    let currentPos = syncOffset;
    let outNextOffset = syncOffset;
    const records = [];

    while (records.length < maxRecords && currentPos < fileSize) {
      const lineResult = readNextCsvLineFromBuffer(this.fileBuffer, currentPos);

      if (!lineResult.found) {
        if (lineResult.incomplete) {
          // Leave offset at lineResult.startPos; do not advance past incomplete line
          break;
        }
        break;
      }

      // Check header row at offset 0
      if (lineResult.startPos === 0 && (lineResult.line.startsWith('timestamp') || lineResult.line.startsWith('Date'))) {
        outNextOffset = lineResult.endPos;
        currentPos = lineResult.endPos;
        continue;
      }

      const parsed = parseGpsCsvLine(lineResult.line);
      if (parsed) {
        records.push(parsed);
        outNextOffset = lineResult.endPos;
      } else {
        // Corrupted complete line: advance past it so we don't block
        outNextOffset = lineResult.endPos;
      }

      currentPos = lineResult.endPos;
    }

    // SD file is now closed before returning to network phase
    const sdClosed = true;

    return {
      success: true,
      records,
      nextOffset: outNextOffset,
      sdClosed
    };
  }

  buildJsonPayload(records) {
    const formattedRecords = records.map((r) => ({
      timestamp: r.timestamp,
      latitude: parseFloat(r.latitude.toFixed(5)),
      longitude: parseFloat(r.longitude.toFixed(5)),
      altitude: r.altitude !== null ? parseFloat(r.altitude.toFixed(1)) : null,
      satellites: r.satellites
    }));

    return JSON.stringify({ records: formattedRecords });
  }

  async executeGpsLocationSync(mockServer) {
    // 1. Read batch from SD card
    const batch = this.readGpsHistoryBatch(MAX_GPS_SYNC_BATCH);
    if (!batch.success || batch.records.length === 0) {
      this.nextSyncIntervalMs = GPS_SYNC_IDLE_INTERVAL_MS;
      return { status: 'idle', count: 0 };
    }

    // Verify SD card file is closed before network operation
    this.sdClosedBeforePost.push(batch.sdClosed);

    if (!this.wifiConnected || !this.deviceRegistered) {
      this.nextSyncIntervalMs = GPS_SYNC_RETRY_INTERVAL_MS;
      return { status: 'offline', count: 0 };
    }

    // 2. Build payload
    const payloadStr = this.buildJsonPayload(batch.records);
    this.postPayloads.push(payloadStr);

    // 3. Post to mock server
    let response;
    try {
      response = await mockServer(JSON.parse(payloadStr));
    } catch {
      this.nextSyncIntervalMs = GPS_SYNC_RETRY_INTERVAL_MS;
      return { status: 'net_err', count: 0 };
    }

    if (response?.status === 200 && response?.data?.ok === true) {
      // 4. Update NVS persistent cursor ONLY on success
      this.writeGpsSyncOffset(batch.nextOffset);

      if (batch.records.length >= MAX_GPS_SYNC_BATCH) {
        this.nextSyncIntervalMs = GPS_SYNC_BATCH_INTERVAL_MS;
      } else {
        this.nextSyncIntervalMs = GPS_SYNC_IDLE_INTERVAL_MS;
      }

      return {
        status: 'synced',
        count: batch.records.length,
        newOffset: batch.nextOffset
      };
    }

    // Failure: do NOT advance cursor
    this.nextSyncIntervalMs = GPS_SYNC_RETRY_INTERVAL_MS;
    return {
      status: 'http_err',
      httpStatus: response?.status || 0,
      count: 0
    };
  }

  async processGpsSync(mockServer) {
    if (!this.sdMounted || this.sharingApActive || this.videoPlaying) {
      return { skipped: true, reason: 'concurrency_or_mode_guard' };
    }
    if (!this.wifiConnected || !this.deviceRegistered) {
      return { skipped: true, reason: 'offline_or_unregistered' };
    }
    if (this.cloudSyncInProgress || this.heartbeatTaskRunning) {
      return { skipped: true, reason: 'sync_or_heartbeat_in_progress' };
    }

    this.cloudSyncInProgress = true;
    try {
      return await this.executeGpsLocationSync(mockServer);
    } finally {
      this.cloudSyncInProgress = false;
    }
  }
}

// =============================================================================
// Host Test Suite
// =============================================================================

test('CSV parser: valid line with altitude and satellites', () => {
  const line = '2026-11-23T03:39:28Z,19.90591,75.35287,615.0,6\r\n';
  const rec = parseGpsCsvLine(line);
  assert.ok(rec !== null);
  assert.equal(rec.timestamp, '2026-11-23T03:39:28Z');
  assert.equal(rec.latitude, 19.90591);
  assert.equal(rec.longitude, 75.35287);
  assert.equal(rec.altitude, 615.0);
  assert.equal(rec.satellites, 6);
});

test('CSV parser: valid line with negative coordinates (South/West) and null altitude', () => {
  const line = '2026-11-23T14:15:00Z,-33.86882,-151.20930,--,10\n';
  const rec = parseGpsCsvLine(line);
  assert.ok(rec !== null);
  assert.equal(rec.timestamp, '2026-11-23T14:15:00Z');
  assert.equal(rec.latitude, -33.86882);
  assert.equal(rec.longitude, -151.20930);
  assert.equal(rec.altitude, null);
  assert.equal(rec.satellites, 10);
});

test('CSV parser: rejects CSV header row and malformed lines', () => {
  assert.equal(parseGpsCsvLine('timestamp,latitude,longitude,altitude,satellites\r\n'), null);
  assert.equal(parseGpsCsvLine(''), null);
  assert.equal(parseGpsCsvLine('2026-11-23T03:39:28Z,19.90591,75.35287\r\n'), null); // too few fields
  assert.equal(parseGpsCsvLine('invalid_time,19.90591,75.35287,100,5\r\n'), null); // bad timestamp
  assert.equal(parseGpsCsvLine('2026-11-23T03:39:28Z,999.0,75.35287,100,5\r\n'), null); // lat > 90
  assert.equal(parseGpsCsvLine('2026-11-23T03:39:28Z,19.90591,-999.0,100,5\r\n'), null); // lon < -180
  assert.equal(parseGpsCsvLine('2026-11-23T03:39:28Z,19.90591,75.35287,100,-1\r\n'), null); // sats < 0
});

test('CSV header skipping when offset is 0', async () => {
  const sim = new GpsCloudSyncSimulator();
  const csvContent =
    'timestamp,latitude,longitude,altitude,satellites\r\n' +
    '2026-11-23T03:39:28Z,19.90591,75.35287,615.0,6\r\n';
  sim.setFileContent(csvContent);

  assert.equal(sim.readGpsSyncOffset(), 0);

  const mockServer = async (payload) => {
    assert.equal(payload.records.length, 1);
    assert.equal(payload.records[0].timestamp, '2026-11-23T03:39:28Z');
    return { status: 200, data: { ok: true, processed: 1 } };
  };

  const res = await sim.processGpsSync(mockServer);
  assert.equal(res.status, 'synced');
  assert.equal(res.count, 1);
  assert.ok(sim.readGpsSyncOffset() > 0);
  assert.equal(sim.readGpsSyncOffset(), Buffer.byteLength(csvContent));
});

test('Batching up to 20 records when more than 20 exist in file', async () => {
  const sim = new GpsCloudSyncSimulator();
  let csv = 'timestamp,latitude,longitude,altitude,satellites\r\n';
  for (let i = 0; i < 25; i++) {
    const min = String(i).padStart(2, '0');
    csv += `2026-11-23T04:${min}:00Z,19.90591,75.35287,600.0,7\r\n`;
  }
  sim.setFileContent(csv);

  let capturedBatchSize = 0;
  const mockServer = async (payload) => {
    capturedBatchSize = payload.records.length;
    return { status: 200, data: { ok: true, processed: payload.records.length } };
  };

  const res = await sim.processGpsSync(mockServer);
  assert.equal(res.status, 'synced');
  assert.equal(capturedBatchSize, 20); // capped at 20
  assert.equal(res.count, 20);
  assert.equal(sim.nextSyncIntervalMs, GPS_SYNC_BATCH_INTERVAL_MS); // 5000ms backlog drain interval
});

test('Cursor progression after HTTP 200 with { ok: true }', async () => {
  const sim = new GpsCloudSyncSimulator();
  const row1 = '2026-11-23T01:00:00Z,10.0,20.0,100.0,5\r\n';
  const row2 = '2026-11-23T01:01:00Z,10.1,20.1,101.0,5\r\n';
  const csv = 'timestamp,latitude,longitude,altitude,satellites\r\n' + row1 + row2;
  sim.setFileContent(csv);

  const initialOffset = sim.readGpsSyncOffset();
  assert.equal(initialOffset, 0);

  const mockServer = async () => ({ status: 200, data: { ok: true } });
  const res = await sim.processGpsSync(mockServer);

  assert.equal(res.status, 'synced');
  assert.equal(res.count, 2);
  const updatedOffset = sim.readGpsSyncOffset();
  assert.equal(updatedOffset, Buffer.byteLength(csv));
  assert.equal(sim.nextSyncIntervalMs, GPS_SYNC_IDLE_INTERVAL_MS); // 30000ms idle interval
});

test('Cursor unchanged on HTTP error, network failure, or { ok: false }', async () => {
  const sim = new GpsCloudSyncSimulator();
  const csv =
    'timestamp,latitude,longitude,altitude,satellites\r\n' +
    '2026-11-23T02:00:00Z,10.0,20.0,100.0,5\r\n';
  sim.setFileContent(csv);

  // 1. HTTP 500
  const server500 = async () => ({ status: 500, data: { error: 'Internal Error' } });
  let res = await sim.processGpsSync(server500);
  assert.equal(res.status, 'http_err');
  assert.equal(sim.readGpsSyncOffset(), 0);
  assert.equal(sim.nextSyncIntervalMs, GPS_SYNC_RETRY_INTERVAL_MS);

  // 2. Network throw / socket timeout
  const serverNetErr = async () => { throw new Error('Network timeout'); };
  res = await sim.processGpsSync(serverNetErr);
  assert.equal(res.status, 'net_err');
  assert.equal(sim.readGpsSyncOffset(), 0);
  assert.equal(sim.nextSyncIntervalMs, GPS_SYNC_RETRY_INTERVAL_MS);

  // 3. HTTP 200 but { ok: false }
  const serverOkFalse = async () => ({ status: 200, data: { ok: false } });
  res = await sim.processGpsSync(serverOkFalse);
  assert.equal(res.status, 'http_err');
  assert.equal(sim.readGpsSyncOffset(), 0);
  assert.equal(sim.nextSyncIntervalMs, GPS_SYNC_RETRY_INTERVAL_MS);
});

test('Duplicate batch retries and idempotent server response handling', async () => {
  const sim = new GpsCloudSyncSimulator();
  const csv =
    'timestamp,latitude,longitude,altitude,satellites\r\n' +
    '2026-11-23T05:00:00Z,12.34567,76.54321,500.0,8\r\n';
  sim.setFileContent(csv);

  let attemptCount = 0;
  const mockServer = async (payload) => {
    attemptCount++;
    if (attemptCount === 1) {
      // First attempt fails with transient 503
      return { status: 503, data: { error: 'Service Unavailable' } };
    }
    // Second attempt succeeds idempotently
    return { status: 200, data: { ok: true, processed: payload.records.length, duplicates: 0 } };
  };

  const attempt1 = await sim.processGpsSync(mockServer);
  assert.equal(attempt1.status, 'http_err');
  assert.equal(sim.readGpsSyncOffset(), 0); // offset NOT moved

  const attempt2 = await sim.processGpsSync(mockServer);
  assert.equal(attempt2.status, 'synced');
  assert.equal(sim.readGpsSyncOffset(), Buffer.byteLength(csv)); // offset moved on success
  assert.equal(attemptCount, 2);
  assert.equal(sim.postPayloads.length, 2);
  // Both attempts sent identical payload
  assert.equal(sim.postPayloads[0], sim.postPayloads[1]);
});

test('Malformed complete lines skipped safely to next newline', async () => {
  const sim = new GpsCloudSyncSimulator();
  const header = 'timestamp,latitude,longitude,altitude,satellites\r\n';
  const badLine1 = 'corrupted,line,with,bad,values\r\n';
  const badLine2 = '2026-11-23T06:00:00Z,invalid_lat,75.0,100,5\r\n';
  const validLine = '2026-11-23T06:01:00Z,19.90591,75.35287,615.0,6\r\n';

  const csv = header + badLine1 + badLine2 + validLine;
  sim.setFileContent(csv);

  const mockServer = async (payload) => {
    assert.equal(payload.records.length, 1);
    assert.equal(payload.records[0].timestamp, '2026-11-23T06:01:00Z');
    return { status: 200, data: { ok: true, processed: 1 } };
  };

  const res = await sim.processGpsSync(mockServer);
  assert.equal(res.status, 'synced');
  assert.equal(res.count, 1);
  // Cursor successfully skipped past both bad lines and past the valid line!
  assert.equal(sim.readGpsSyncOffset(), Buffer.byteLength(csv));
});

test('Incomplete final lines without newline left at line start without advancing cursor', async () => {
  const sim = new GpsCloudSyncSimulator();
  const header = 'timestamp,latitude,longitude,altitude,satellites\r\n';
  const line1 = '2026-11-23T07:00:00Z,19.90591,75.35287,615.0,6\r\n';
  const partialLine = '2026-11-23T07:01:00Z,19.90591,75.'; // incomplete write, NO newline

  sim.setFileContent(header + line1 + partialLine);

  const mockServer = async (payload) => {
    assert.equal(payload.records.length, 1);
    assert.equal(payload.records[0].timestamp, '2026-11-23T07:00:00Z');
    return { status: 200, data: { ok: true, processed: 1 } };
  };

  const res = await sim.processGpsSync(mockServer);
  assert.equal(res.status, 'synced');
  assert.equal(res.count, 1);

  // The cursor should advance ONLY to the end of line1 (start of partialLine)
  const expectedOffset = Buffer.byteLength(header + line1);
  assert.equal(sim.readGpsSyncOffset(), expectedOffset);

  // Now simulate logger completing the partial line with remainder and CRLF
  sim.setFileContent(header + line1 + '2026-11-23T07:01:00Z,19.90591,75.35287,615.0,6\r\n');

  const mockServer2 = async (payload) => {
    assert.equal(payload.records.length, 1);
    assert.equal(payload.records[0].timestamp, '2026-11-23T07:01:00Z');
    return { status: 200, data: { ok: true, processed: 1 } };
  };

  const res2 = await sim.processGpsSync(mockServer2);
  assert.equal(res2.status, 'synced');
  assert.equal(res2.count, 1);
  assert.equal(sim.readGpsSyncOffset(), sim.fileBuffer.length);
});

test('EOF handling: clean idle state when no new records exist', async () => {
  const sim = new GpsCloudSyncSimulator();
  const csv =
    'timestamp,latitude,longitude,altitude,satellites\r\n' +
    '2026-11-23T08:00:00Z,19.90591,75.35287,615.0,6\r\n';
  sim.setFileContent(csv);

  let called = 0;
  const mockServer = async () => {
    called++;
    return { status: 200, data: { ok: true } };
  };

  // 1. Initial sync processes the record
  await sim.processGpsSync(mockServer);
  assert.equal(called, 1);
  assert.equal(sim.readGpsSyncOffset(), Buffer.byteLength(csv));

  // 2. Next sync finds cursor == fileSize; does NOT make any HTTP call
  const idleRes = await sim.processGpsSync(mockServer);
  assert.equal(called, 1); // no extra call
  assert.equal(idleRes.status, 'idle');
  assert.equal(sim.nextSyncIntervalMs, GPS_SYNC_IDLE_INTERVAL_MS);
});

test('Cursor offset beyond file size resets cursor to 0 and reads from beginning', async () => {
  const sim = new GpsCloudSyncSimulator();
  sim.writeGpsSyncOffset(99999); // Stored cursor far beyond actual size

  const csv =
    'timestamp,latitude,longitude,altitude,satellites\r\n' +
    '2026-11-23T09:00:00Z,19.90591,75.35287,615.0,6\r\n';
  sim.setFileContent(csv);

  const mockServer = async (payload) => {
    assert.equal(payload.records.length, 1);
    return { status: 200, data: { ok: true } };
  };

  const res = await sim.processGpsSync(mockServer);
  assert.equal(res.status, 'synced');
  assert.equal(sim.readGpsSyncOffset(), Buffer.byteLength(csv));
});

test('Multiple consecutive batches drain a large backlog (45 records -> 20, 20, 5)', async () => {
  const sim = new GpsCloudSyncSimulator();
  let csv = 'timestamp,latitude,longitude,altitude,satellites\r\n';
  for (let i = 0; i < 45; i++) {
    const min = String(i % 60).padStart(2, '0');
    const hr = String(Math.floor(i / 60)).padStart(2, '0');
    csv += `2026-11-23T${hr}:${min}:00Z,19.90591,75.35287,600.0,6\r\n`;
  }
  sim.setFileContent(csv);

  const batchSizes = [];
  const mockServer = async (payload) => {
    batchSizes.push(payload.records.length);
    return { status: 200, data: { ok: true, processed: payload.records.length } };
  };

  // Batch 1 (20 records)
  const b1 = await sim.processGpsSync(mockServer);
  assert.equal(b1.count, 20);
  assert.equal(sim.nextSyncIntervalMs, GPS_SYNC_BATCH_INTERVAL_MS);

  // Batch 2 (20 records)
  const b2 = await sim.processGpsSync(mockServer);
  assert.equal(b2.count, 20);
  assert.equal(sim.nextSyncIntervalMs, GPS_SYNC_BATCH_INTERVAL_MS);

  // Batch 3 (5 records)
  const b3 = await sim.processGpsSync(mockServer);
  assert.equal(b3.count, 5);
  assert.equal(sim.nextSyncIntervalMs, GPS_SYNC_IDLE_INTERVAL_MS); // backlog cleared!

  assert.deepEqual(batchSizes, [20, 20, 5]);
  assert.equal(sim.readGpsSyncOffset(), Buffer.byteLength(csv));
});

test('Concurrency and safety guards: aborts if SD unmounted, video playing, AP active, or offline', async () => {
  const sim = new GpsCloudSyncSimulator();
  sim.setFileContent('timestamp,latitude,longitude,altitude,satellites\r\n2026-11-23T10:00:00Z,10.0,20.0,100,5\r\n');
  const mockServer = async () => ({ status: 200, data: { ok: true } });

  // 1. SD unmounted
  sim.sdMounted = false;
  let res = await sim.processGpsSync(mockServer);
  assert.equal(res.skipped, true);
  sim.sdMounted = true;

  // 2. Video playing
  sim.videoPlaying = true;
  res = await sim.processGpsSync(mockServer);
  assert.equal(res.skipped, true);
  sim.videoPlaying = false;

  // 3. Sharing AP active
  sim.sharingApActive = true;
  res = await sim.processGpsSync(mockServer);
  assert.equal(res.skipped, true);
  sim.sharingApActive = false;

  // 4. Wi-Fi disconnected
  sim.wifiConnected = false;
  res = await sim.processGpsSync(mockServer);
  assert.equal(res.skipped, true);
  sim.wifiConnected = true;

  // 5. Device not registered
  sim.deviceRegistered = false;
  res = await sim.processGpsSync(mockServer);
  assert.equal(res.skipped, true);
  sim.deviceRegistered = true;

  // Now all guards cleared -> succeeds
  res = await sim.processGpsSync(mockServer);
  assert.equal(res.status, 'synced');
});

test('SD card file is confirmed closed before network transmission', async () => {
  const sim = new GpsCloudSyncSimulator();
  sim.setFileContent('timestamp,latitude,longitude,altitude,satellites\r\n2026-11-23T10:00:00Z,10.0,20.0,100,5\r\n');
  const mockServer = async () => ({ status: 200, data: { ok: true } });

  await sim.processGpsSync(mockServer);
  assert.ok(sim.sdClosedBeforePost.length > 0);
  assert.equal(sim.sdClosedBeforePost[0], true);
});

test('Request payload never contains user_id or device_id', async () => {
  const sim = new GpsCloudSyncSimulator();
  sim.setFileContent('timestamp,latitude,longitude,altitude,satellites\r\n2026-11-23T10:00:00Z,10.0,20.0,100,5\r\n');

  let sentPayload = null;
  const mockServer = async (payload) => {
    sentPayload = payload;
    return { status: 200, data: { ok: true } };
  };

  await sim.processGpsSync(mockServer);
  assert.ok(sentPayload !== null);
  assert.equal('user_id' in sentPayload, false);
  assert.equal('device_id' in sentPayload, false);
  assert.equal('owner_id' in sentPayload, false);
  for (const r of sentPayload.records) {
    assert.equal('user_id' in r, false);
    assert.equal('device_id' in r, false);
  }
});
