import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  getDeviceOnlineStatus,
  formatLastSeen,
  DEVICE_ONLINE_THRESHOLD_MS
} from './supabase-cloud.js';

test('device status: Online when last_seen_at is within the last 2 minutes', () => {
  const baseTime = 1731550000000; // Fixed reference timestamp
  const device = {
    device_id: 'RJ-Device-01',
    status: 'active',
    last_seen_at: new Date(baseTime - 30 * 1000).toISOString() // 30s ago
  };

  const status = getDeviceOnlineStatus(device, baseTime);
  assert.strictEqual(status.status, 'online');
  assert.strictEqual(status.label, 'Online');
  assert.strictEqual(status.isOnline, true);
  assert.strictEqual(status.deviceId, 'RJ-Device-01');

  // Exactly at the 2-minute boundary (120,000 ms)
  const boundaryDevice = {
    device_id: 'RJ-Device-01',
    status: 'active',
    last_seen_at: new Date(baseTime - DEVICE_ONLINE_THRESHOLD_MS).toISOString()
  };
  const boundaryStatus = getDeviceOnlineStatus(boundaryDevice, baseTime);
  assert.strictEqual(boundaryStatus.status, 'online');
  assert.strictEqual(boundaryStatus.isOnline, true);
});

test('device status: Offline when last_seen_at is older than 2 minutes', () => {
  const baseTime = 1731550000000;

  // 1 millisecond beyond the 2-minute threshold
  const justExpiredDevice = {
    device_id: 'RJ-Device-01',
    status: 'active',
    last_seen_at: new Date(baseTime - (DEVICE_ONLINE_THRESHOLD_MS + 1)).toISOString()
  };
  const status1 = getDeviceOnlineStatus(justExpiredDevice, baseTime);
  assert.strictEqual(status1.status, 'offline');
  assert.strictEqual(status1.label, 'Offline');
  assert.strictEqual(status1.isOnline, false);

  // 10 minutes ago
  const longAgoDevice = {
    device_id: 'RJ-Device-01',
    status: 'active',
    last_seen_at: new Date(baseTime - 10 * 60 * 1000).toISOString()
  };
  const status2 = getDeviceOnlineStatus(longAgoDevice, baseTime);
  assert.strictEqual(status2.status, 'offline');
  assert.strictEqual(status2.label, 'Offline');
  assert.strictEqual(status2.isOnline, false);
});

test('device status: Offline when last_seen_at is missing or null', () => {
  const baseTime = 1731550000000;

  const nullDevice = {
    device_id: 'RJ-Device-01',
    status: 'active',
    last_seen_at: null
  };
  const status1 = getDeviceOnlineStatus(nullDevice, baseTime);
  assert.strictEqual(status1.status, 'offline');
  assert.strictEqual(status1.label, 'Offline');
  assert.strictEqual(status1.isOnline, false);
  assert.strictEqual(status1.lastSeenFormatted, 'Never');

  const undefinedDevice = {
    device_id: 'RJ-Device-01',
    status: 'pending'
  };
  const status2 = getDeviceOnlineStatus(undefinedDevice, baseTime);
  assert.strictEqual(status2.status, 'offline');
  assert.strictEqual(status2.label, 'Offline');
  assert.strictEqual(status2.isOnline, false);
  assert.strictEqual(status2.lastSeenFormatted, 'Never');
});

test('device status: Revoked device shows as Revoked, not Online', () => {
  const baseTime = 1731550000000;

  // Even if last_seen_at is 5 seconds ago, revoked device must never be marked Online
  const revokedDevice = {
    device_id: 'RJ-Device-01',
    status: 'revoked',
    last_seen_at: new Date(baseTime - 5 * 1000).toISOString()
  };

  const status = getDeviceOnlineStatus(revokedDevice, baseTime);
  assert.strictEqual(status.status, 'revoked');
  assert.strictEqual(status.label, 'Revoked');
  assert.strictEqual(status.isOnline, false);
  assert.strictEqual(status.deviceId, 'RJ-Device-01');
});

test('device status: formatLastSeen formats relative intervals and null values correctly', () => {
  const now = 1731550000000;

  assert.strictEqual(formatLastSeen(null, now), 'Never');
  assert.strictEqual(formatLastSeen(undefined, now), 'Never');
  assert.strictEqual(formatLastSeen('invalid-date', now), 'Never');

  // Just now (< 60s)
  assert.strictEqual(formatLastSeen(new Date(now - 15 * 1000), now), 'Just now');

  // Minutes ago
  assert.strictEqual(formatLastSeen(new Date(now - 5 * 60 * 1000), now), '5m ago');
  assert.strictEqual(formatLastSeen(new Date(now - 45 * 60 * 1000), now), '45m ago');

  // Hours ago
  assert.strictEqual(formatLastSeen(new Date(now - 3 * 3600 * 1000), now), '3h ago');
});

test('security: getRegisteredDevice queries only device_id, status, last_seen_at without credentials', async () => {
  const cloudClientSource = await readFile(new URL('./supabase-cloud.js', import.meta.url), 'utf8');

  // Must select only the required fields
  assert.match(cloudClientSource, /\.select\(['"]device_id,\s*status,\s*last_seen_at['"]\)/);

  // Must not request device_token_hash, setup_secret, password_hash, or other secrets
  const getDeviceBlock = cloudClientSource.slice(
    cloudClientSource.indexOf('export async function getRegisteredDevice()'),
    cloudClientSource.indexOf('export async function listCloudVideos()')
  );
  assert.doesNotMatch(getDeviceBlock, /device_token_hash/i);
  assert.doesNotMatch(getDeviceBlock, /password_hash/i);
  assert.doesNotMatch(getDeviceBlock, /setup_secret/i);
  assert.doesNotMatch(getDeviceBlock, /secret/i);
});

test('polling: portal sets up 30-second interval polling for active cloud view and cleans up on sign-out', async () => {
  const mainSource = await readFile(new URL('../main.js', import.meta.url), 'utf8');

  // Polling interval of 30,000 ms (30 seconds)
  assert.match(mainSource, /setInterval\([\s\S]*?30000\)/);

  // Polling management functions exist
  assert.match(mainSource, /function startDevicePolling\(/);
  assert.match(mainSource, /function stopDevicePolling\(/);
  assert.match(mainSource, /clearInterval\(devicePollingTimer\)/);

  // When user signs out (!user in refreshCloudAccount), polling is stopped and device info is cleared
  const signoutBlock = mainSource.slice(
    mainSource.indexOf('async function refreshCloudAccount('),
    mainSource.indexOf('async function initializeCloud(')
  );
  assert.match(signoutBlock, /if \(!user\) \{[\s\S]*?stopDevicePolling\(\)/);
  assert.match(signoutBlock, /cloud-registered-device'\)[\s\S]*?\.innerHTML = ''/);
});

test('portal UI: displays Device ID, Online/Offline badge, and last seen time with loading state', async () => {
  const mainSource = await readFile(new URL('../main.js', import.meta.url), 'utf8');

  // Loading state displayed while fetching
  assert.match(mainSource, /Checking RJ device status…/);

  // Status renderer displays Device ID, badge, and last seen
  assert.match(mainSource, /function renderDeviceStatus\(/);
  assert.match(mainSource, /RJ Device: \$\{info\.deviceId\}/);
  assert.match(mainSource, /device-status-badge device-status-\$\{info\.status\}/);
  assert.match(mainSource, /Last seen: \$\{info\.lastSeenFormatted\}/);
});
