import test from 'node:test';
import assert from 'node:assert/strict';

// =============================================================================
// Reference implementation matching firmware integer logic exactly
// =============================================================================

function calculateChecksumHex(body) {
  let calc = 0;
  for (let i = 0; i < body.length; i++) {
    calc ^= body.charCodeAt(i);
  }
  return calc.toString(16).padStart(2, '0').toUpperCase();
}

function makeNmea(body) {
  return `$${body}*${calculateChecksumHex(body)}`;
}

function verifyNmeaChecksum(sentence) {
  if (!sentence || sentence[0] !== '$') return false;
  const star = sentence.indexOf('*');
  if (star === -1 || star + 3 > sentence.length) return false;
  
  let calc = 0;
  for (let i = 1; i < star; i++) {
    calc ^= sentence.charCodeAt(i);
  }
  const expected = parseInt(sentence.slice(star + 1, star + 3), 16);
  return calc === expected;
}

function getGpsField(sentence, targetIdx) {
  let cur = 0;
  let p = 0;
  if (sentence[p] === '$') p++;
  while (p < sentence.length && cur < targetIdx) {
    if (sentence[p] === ',' || sentence[p] === '*') cur++;
    p++;
  }
  if (cur !== targetIdx || p >= sentence.length || sentence[p] === '*') return '';
  let out = '';
  while (p < sentence.length && sentence[p] !== ',' && sentence[p] !== '*' && sentence[p] !== '\r' && sentence[p] !== '\n') {
    out += sentence[p++];
  }
  return out;
}

function parseGpsCoordInt(str) {
  if (!str) return null;
  const dot = str.indexOf('.');
  if (dot < 3) return null;
  const minStart = dot - 2;
  const deg = parseInt(str.slice(0, minStart), 10);
  const minVal = parseInt(str.slice(minStart, dot), 10);
  let fracStr = str.slice(dot + 1, dot + 5).padEnd(4, '0');
  const fracVal = parseInt(fracStr, 10);
  const frac = Math.floor(((minVal * 10000) + fracVal) / 6);
  return { deg, frac };
}

function isDigits(str, n) {
  if (!str || str.length < n) return false;
  for (let i = 0; i < n; i++) {
    if (str[i] < '0' || str[i] > '9') return false;
  }
  return true;
}

class GpsHistorySimulator {
  constructor() {
    this.gpsFixValid = false;
    this.gpsTimestampValid = false;
    this.gpsLatDeg = 0;
    this.gpsLatFrac = 0;
    this.gpsLatDir = 'N';
    this.gpsLonDeg = 0;
    this.gpsLonFrac = 0;
    this.gpsLonDir = 'E';
    this.gpsSatellites = 0;
    this.gpsAltStr = '--';
    this.gpsIsoTimestamp = '';
    this.lastGpsRecordTime = 0;
    this.lastLoggedMinute = '';
    
    // System & SD state
    this.sdCardMounted = true;
    this.cloudSyncInProgress = false;
    this.videoPlaying = false;
    this.mockFilesystem = new Map(); // path -> string content
    this.failSdOpen = false;
    this.failSdWrite = false;
  }

  parseNmeaSentence(sentence) {
    if (!verifyNmeaChecksum(sentence)) return false;
    const type = getGpsField(sentence, 0);

    if (type.includes('GGA')) {
      const fixStr = getGpsField(sentence, 6);
      const satsStr = getGpsField(sentence, 7);
      const latStr = getGpsField(sentence, 2);
      const latDir = getGpsField(sentence, 3);
      const lonStr = getGpsField(sentence, 4);
      const lonDir = getGpsField(sentence, 5);
      const altStr = getGpsField(sentence, 9);

      const fixQuality = parseInt(fixStr, 10) || 0;
      this.gpsSatellites = parseInt(satsStr, 10) || 0;
      if (altStr) this.gpsAltStr = altStr;

      if (fixQuality > 0 && latStr && lonStr) {
        const lat = parseGpsCoordInt(latStr);
        const lon = parseGpsCoordInt(lonStr);
        if (lat && lon) {
          this.gpsLatDeg = lat.deg;
          this.gpsLatFrac = lat.frac;
          this.gpsLatDir = latDir === 'S' ? 'S' : 'N';
          this.gpsLonDeg = lon.deg;
          this.gpsLonFrac = lon.frac;
          this.gpsLonDir = lonDir === 'W' ? 'W' : 'E';
          this.gpsFixValid = true;
        }
      }
      return true;
    } else if (type.includes('RMC')) {
      const timeStr = getGpsField(sentence, 1);
      const status = getGpsField(sentence, 2);
      const latStr = getGpsField(sentence, 3);
      const latDir = getGpsField(sentence, 4);
      const lonStr = getGpsField(sentence, 5);
      const lonDir = getGpsField(sentence, 6);
      const dateStr = getGpsField(sentence, 9);

      if (status === 'A') {
        this.gpsFixValid = true;
        if (latStr && lonStr) {
          const lat = parseGpsCoordInt(latStr);
          const lon = parseGpsCoordInt(lonStr);
          if (lat && lon) {
            this.gpsLatDeg = lat.deg;
            this.gpsLatFrac = lat.frac;
            this.gpsLatDir = latDir === 'S' ? 'S' : 'N';
            this.gpsLonDeg = lon.deg;
            this.gpsLonFrac = lon.frac;
            this.gpsLonDir = lonDir === 'W' ? 'W' : 'E';
          }
        }
        if (isDigits(dateStr, 6) && isDigits(timeStr, 6)) {
          this.gpsIsoTimestamp = `20${dateStr[4]}${dateStr[5]}-${dateStr[2]}${dateStr[3]}-${dateStr[0]}${dateStr[1]}T${timeStr[0]}${timeStr[1]}:${timeStr[2]}${timeStr[3]}:${timeStr[4]}${timeStr[5]}Z`;
          this.gpsTimestampValid = true;
        }
      } else if (status === 'V') {
        this.gpsFixValid = false;
        this.gpsTimestampValid = false;
      }
      return true;
    }
    return false;
  }

  processGpsLocationHistory(currentMillis) {
    // 1. Validation gates
    if (!this.gpsFixValid || !this.gpsTimestampValid) return false;
    if (this.lastGpsRecordTime !== 0 && (currentMillis - this.lastGpsRecordTime) < 60000) return false;
    if (Math.abs(this.gpsLatDeg) > 90 || Math.abs(this.gpsLonDeg) > 180) return false;
    if (this.gpsIsoTimestamp && this.lastLoggedMinute && this.gpsIsoTimestamp.startsWith(this.lastLoggedMinute)) return false;

    // 2. Hardware / concurrency gates
    if (!this.sdCardMounted || this.cloudSyncInProgress || this.videoPlaying) return false;
    if (this.failSdOpen) return false;

    const path = '/gps_history.csv';
    let content = this.mockFilesystem.get(path) || '';
    const fileSize = content.length;

    let toAppend = '';
    if (fileSize === 0) {
      toAppend += 'timestamp,latitude,longitude,altitude,satellites\r\n';
    }

    const latSign = (this.gpsLatDir === 'S') ? '-' : '';
    const lonSign = (this.gpsLonDir === 'W') ? '-' : '';
    const altVal = (this.gpsAltStr && this.gpsAltStr !== '--') ? this.gpsAltStr : '0.0';

    toAppend += `${this.gpsIsoTimestamp},${latSign}${Math.abs(this.gpsLatDeg)}.${String(this.gpsLatFrac).padStart(5, '0')},${lonSign}${Math.abs(this.gpsLonDeg)}.${String(this.gpsLonFrac).padStart(5, '0')},${altVal},${this.gpsSatellites}\r\n`;

    if (this.failSdWrite) return false;

    this.mockFilesystem.set(path, content + toAppend);
    this.lastGpsRecordTime = currentMillis;
    this.lastLoggedMinute = this.gpsIsoTimestamp.slice(0, 16);
    return true;
  }
}

// =============================================================================
// Test Suite
// =============================================================================

test('verifyNmeaChecksum validates valid sentences and rejects corrupted ones', () => {
  const validSentence = makeNmea('GPRMC,143000.00,A,1831.2258,N,07351.4044,E,0.05,24.3,221126,,,A');
  assert.equal(verifyNmeaChecksum(validSentence), true);

  const corruptedSentence = validSentence.slice(0, -1) + '0';
  assert.equal(verifyNmeaChecksum(corruptedSentence), false);

  const noStar = '$GPRMC,143000.00,A,1831.2258,N,07351.4044,E,0.05,24.3,221126,,,A';
  assert.equal(verifyNmeaChecksum(noStar), false);
});

test('parseGpsCoordInt converts NMEA coordinate to degree and 5-decimal fraction', () => {
  const coord = parseGpsCoordInt('1831.2258');
  assert.equal(coord.deg, 18);
  assert.equal(coord.frac, 52043); // 18.52043

  const lon = parseGpsCoordInt('07351.4044');
  assert.equal(lon.deg, 73);
  assert.equal(lon.frac, 85674); // 73.85674
});

test('RMC and GGA sentences correctly populate state, timestamp, and satellite count', () => {
  const sim = new GpsHistorySimulator();
  
  // Feed RMC with valid fix
  sim.parseNmeaSentence(makeNmea('GPRMC,143000.00,A,1831.2258,N,07351.4044,E,0.05,24.3,221126,,,A'));
  assert.equal(sim.gpsFixValid, true);
  assert.equal(sim.gpsTimestampValid, true);
  assert.equal(sim.gpsIsoTimestamp, '2026-11-22T14:30:00Z');
  assert.equal(sim.gpsLatDeg, 18);
  assert.equal(sim.gpsLatFrac, 52043);
  assert.equal(sim.gpsLonDeg, 73);
  assert.equal(sim.gpsLonFrac, 85674);

  // Feed GGA with altitude and 8 satellites
  sim.parseNmeaSentence(makeNmea('GPGGA,143000.00,1831.2258,N,07351.4044,E,1,08,1.2,560.2,M,-62.0,M,,'));
  assert.equal(sim.gpsSatellites, 8);
  assert.equal(sim.gpsAltStr, '560.2');
});

test('Location record is recorded once every minute and avoids duplicate writes', () => {
  const sim = new GpsHistorySimulator();
  sim.parseNmeaSentence(makeNmea('GPRMC,143000.00,A,1831.2258,N,07351.4044,E,0.05,24.3,221126,,,A'));
  sim.gpsSatellites = 7;
  sim.gpsAltStr = '560.2';

  // First record at t = 1000ms
  const recorded1 = sim.processGpsLocationHistory(1000);
  assert.equal(recorded1, true);

  const fileContent = sim.mockFilesystem.get('/gps_history.csv');
  assert.ok(fileContent.startsWith('timestamp,latitude,longitude,altitude,satellites\r\n'));
  assert.ok(fileContent.includes('2026-11-22T14:30:00Z,18.52043,73.85674,560.2,7\r\n'));

  // Immediate retry at t = 2000ms (same minute, < 60s) -> must be rejected
  const recordedTooSoon = sim.processGpsLocationHistory(2000);
  assert.equal(recordedTooSoon, false);

  // Retry at t = 60500ms but with same minute timestamp -> must be rejected
  const recordedSameMinute = sim.processGpsLocationHistory(60500);
  assert.equal(recordedSameMinute, false);

  // New minute arrives at t = 61000ms
  sim.gpsIsoTimestamp = '2026-11-22T14:31:00Z';
  const recorded2 = sim.processGpsLocationHistory(61000);
  assert.equal(recorded2, true);

  const lines = sim.mockFilesystem.get('/gps_history.csv').trim().split('\r\n');
  assert.equal(lines.length, 3); // Header + 2 rows
  assert.equal(lines[1], '2026-11-22T14:30:00Z,18.52043,73.85674,560.2,7');
  assert.equal(lines[2], '2026-11-22T14:31:00Z,18.52043,73.85674,560.2,7');
});

test('Rejects recording when GPS fix is invalid or void and restores on valid RMC', () => {
  const sim = new GpsHistorySimulator();
  // First, valid fix
  sim.parseNmeaSentence(makeNmea('GPRMC,143000.00,A,1831.2258,N,07351.4044,E,0.05,24.3,221126,,,A'));
  assert.equal(sim.gpsFixValid, true);
  assert.equal(sim.gpsTimestampValid, true);

  // RMC with status 'V' (void/invalid) clears both fix and timestamp validity
  sim.parseNmeaSentence(makeNmea('GPRMC,143001.00,V,1831.2258,N,07351.4044,E,0.05,24.3,221126,,,A'));
  assert.equal(sim.gpsFixValid, false);
  assert.equal(sim.gpsTimestampValid, false);
  
  const recorded = sim.processGpsLocationHistory(1000);
  assert.equal(recorded, false);
  assert.equal(sim.mockFilesystem.has('/gps_history.csv'), false);

  // New valid RMC sentence restores both fix and timestamp validity
  sim.parseNmeaSentence(makeNmea('GPRMC,143002.00,A,1831.2258,N,07351.4044,E,0.05,24.3,221126,,,A'));
  assert.equal(sim.gpsFixValid, true);
  assert.equal(sim.gpsTimestampValid, true);
  const recordedAfterRecovery = sim.processGpsLocationHistory(2000);
  assert.equal(recordedAfterRecovery, true);
  assert.equal(sim.mockFilesystem.has('/gps_history.csv'), true);
});

test('Validates coordinate range limits and permits valid equator / prime meridian 0.0 coordinates', () => {
  const sim = new GpsHistorySimulator();
  sim.gpsFixValid = true;
  sim.gpsTimestampValid = true;
  sim.gpsIsoTimestamp = '2026-11-22T14:30:00Z';
  sim.gpsLatDeg = 0;
  sim.gpsLatFrac = 0;
  sim.gpsLonDeg = 0;
  sim.gpsLonFrac = 0;

  // Legitimate (0.00000, 0.00000) coordinate with valid fix is recorded
  const recorded = sim.processGpsLocationHistory(1000);
  assert.equal(recorded, true);
  assert.equal(sim.mockFilesystem.has('/gps_history.csv'), true);

  // Out of range latitude (> 90) is rejected
  sim.gpsLatDeg = 95;
  const outOfRangeLat = sim.processGpsLocationHistory(70000);
  assert.equal(outOfRangeLat, false);

  // Out of range longitude (> 180) is rejected
  sim.gpsLatDeg = 45;
  sim.gpsLonDeg = 185;
  const outOfRangeLon = sim.processGpsLocationHistory(140000);
  assert.equal(outOfRangeLon, false);
});

test('Coordinates in Southern and Western hemispheres have negative signs', () => {
  const sim = new GpsHistorySimulator();
  sim.gpsFixValid = true;
  sim.gpsTimestampValid = true;
  sim.gpsIsoTimestamp = '2026-11-22T14:30:00Z';
  sim.gpsLatDeg = 33;
  sim.gpsLatFrac = 86880;
  sim.gpsLatDir = 'S'; // Southern hemisphere -> -33.86880
  sim.gpsLonDeg = 151;
  sim.gpsLonFrac = 20930;
  sim.gpsLonDir = 'W'; // Western hemisphere -> -151.20930
  sim.gpsSatellites = 6;
  sim.gpsAltStr = '45.0';

  const recorded = sim.processGpsLocationHistory(1000);
  assert.equal(recorded, true);

  const fileContent = sim.mockFilesystem.get('/gps_history.csv');
  assert.ok(fileContent.includes('-33.86880,-151.20930,45.0,6\r\n'));
});

test('Defers SD write when cloud sync or video playback is active', () => {
  const sim = new GpsHistorySimulator();
  sim.parseNmeaSentence(makeNmea('GPRMC,143000.00,A,1831.2258,N,07351.4044,E,0.05,24.3,221126,,,A'));

  // Cloud sync active
  sim.cloudSyncInProgress = true;
  assert.equal(sim.processGpsLocationHistory(1000), false);
  assert.equal(sim.mockFilesystem.has('/gps_history.csv'), false);

  // Cloud sync finishes, but video is playing
  sim.cloudSyncInProgress = false;
  sim.videoPlaying = true;
  assert.equal(sim.processGpsLocationHistory(1000), false);
  assert.equal(sim.mockFilesystem.has('/gps_history.csv'), false);

  // Both idle -> write succeeds
  sim.videoPlaying = false;
  assert.equal(sim.processGpsLocationHistory(1000), true);
  assert.equal(sim.mockFilesystem.has('/gps_history.csv'), true);
});

test('Handles SD write failures and unmounted card safely without throwing', () => {
  const sim = new GpsHistorySimulator();
  sim.parseNmeaSentence(makeNmea('GPRMC,143000.00,A,1831.2258,N,07351.4044,E,0.05,24.3,221126,,,A'));

  // Card unmounted
  sim.sdCardMounted = false;
  assert.doesNotThrow(() => {
    assert.equal(sim.processGpsLocationHistory(1000), false);
  });

  // Card mounted but open fails
  sim.sdCardMounted = true;
  sim.failSdOpen = true;
  assert.doesNotThrow(() => {
    assert.equal(sim.processGpsLocationHistory(1000), false);
  });

  // Open succeeds but write fails
  sim.failSdOpen = false;
  sim.failSdWrite = true;
  assert.doesNotThrow(() => {
    assert.equal(sim.processGpsLocationHistory(1000), false);
  });
});
