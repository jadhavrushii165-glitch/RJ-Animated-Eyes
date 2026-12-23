import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import * as supabaseCloud from './supabase-cloud.js';

test('portal library: setDeviceAutoRecord is retired and no longer exported', () => {
  assert.strictEqual(
    typeof supabaseCloud.setDeviceAutoRecord,
    'undefined',
    'setDeviceAutoRecord must no longer be exported by supabase-cloud.js'
  );
  assert.strictEqual(
    typeof supabaseCloud.getRegisteredDevice,
    'function',
    'getRegisteredDevice must continue to be exported'
  );
});

test('contract: main.js and style.css have completely retired automatic recording UI', async () => {
  const mainSource = await readFile(new URL('../main.js', import.meta.url), 'utf8');
  const styleSource = await readFile(new URL('../style.css', import.meta.url), 'utf8');

  // Automatic Recording UI elements must NOT exist in main.js
  assert.ok(!mainSource.includes('id="auto-record-control-card"'), 'auto-record-control-card must be removed');
  assert.ok(!mainSource.includes('id="auto-record-state-badge"'), 'auto-record-state-badge must be removed');
  assert.ok(!mainSource.includes('id="auto-record-toggle-btn"'), 'auto-record-toggle-btn must be removed');
  assert.ok(!mainSource.includes('id="auto-record-sync-status"'), 'auto-record-sync-status must be removed');
  assert.ok(!mainSource.includes('id="library-tab-auto-audio"'), 'library-tab-auto-audio must be removed');
  assert.ok(!mainSource.includes('id="library-auto-audio"'), 'library-auto-audio panel must be removed');
  assert.ok(!mainSource.includes('updateAutoRecordControlUI'), 'updateAutoRecordControlUI must be removed');
  assert.ok(!mainSource.includes('setDeviceAutoRecord'), 'setDeviceAutoRecord calls must be removed');

  // CSS classes for auto recording must NOT exist in style.css
  assert.ok(!styleSource.includes('.auto-record-control-card'), '.auto-record-control-card must be removed');
  assert.ok(!styleSource.includes('.auto-record-badge-active'), '.auto-record-badge-active must be removed');
  assert.ok(!styleSource.includes('.auto-record-badge-disabled'), '.auto-record-badge-disabled must be removed');
  assert.ok(!styleSource.includes('.auto-record-badge-offline'), '.auto-record-badge-offline must be removed');

  // Talk Recording UI MUST remain intact in main.js
  assert.match(mainSource, /id="library-tab-talk-audio"/, 'library-tab-talk-audio must be preserved');
  assert.match(mainSource, /id="library-talk-audio"/, 'library-talk-audio panel must be preserved');
  assert.match(mainSource, /id="talk-audio-header-title"/, 'talk-audio-header-title must be preserved');
  assert.match(mainSource, /id="talk-audio-list"/, 'talk-audio-list must be preserved');
  assert.match(mainSource, /id="talk-audio-refresh-btn"/, 'talk-audio-refresh-btn must be preserved');
});

test('contract: RJ_Animated_Eyes.ino retires automatic recording and preserves Talk Recording', async () => {
  const inoSource = await readFile(new URL('../../../RJ_Animated_Eyes/RJ_Animated_Eyes.ino', import.meta.url), 'utf8');

  // Automatic recording globals, functions, and buffers must NOT exist
  assert.ok(!inoSource.includes('g_autoRecordEnabled'), 'g_autoRecordEnabled must be removed');
  assert.ok(!inoSource.includes('loadAutoRecordSetting'), 'loadAutoRecordSetting must be removed');
  assert.ok(!inoSource.includes('saveAutoRecordSetting'), 'saveAutoRecordSetting must be removed');
  assert.ok(!inoSource.includes('startAutoRecording'), 'startAutoRecording must be removed');
  assert.ok(!inoSource.includes('preTriggerBuffer'), 'preTriggerBuffer must be removed');
  assert.ok(!inoSource.includes('preTriggerHead'), 'preTriggerHead must be removed');
  assert.ok(!inoSource.includes('energyQueue'), 'energyQueue must be removed');
  assert.ok(!inoSource.includes('consecutiveActiveWindows'), 'consecutiveActiveWindows must be removed');
  assert.ok(!inoSource.includes('silenceTimeoutMs'), 'silenceTimeoutMs must be removed');
  assert.ok(!inoSource.includes('"Auto Rec: ON"'), '"Auto Rec: ON" must be removed from menu');
  assert.ok(!inoSource.includes('"Auto Rec: OFF"'), '"Auto Rec: OFF" must be removed from menu');
  assert.ok(!inoSource.includes('set_auto_record'), 'set_auto_record response parsing must be removed');

  // OLED Menu items include Talk, Videos, Photos, Date & Time, Sharing, Wi-Fi Status, Location, Battery, and Back (without Auto Rec)
  assert.match(inoSource, /MENU_ITEM_COUNT\s*=\s*9;/, 'MENU_ITEM_COUNT must match the 9 active menu items');

  // Menu items must preserve Talk at index 0, Videos at index 1, Photos, Date & Time, and Battery without Auto Rec
  assert.match(
    inoSource,
    /"Talk",\s*"Videos",\s*"Photos",\s*"Date & Time",\s*"Sharing",\s*"Wi-Fi Status",\s*"Location",\s*"Battery",\s*"Back"/,
    'Menu items must preserve Talk, Videos, Photos, Date & Time, Sharing, Wi-Fi Status, Location, Battery, and Back without Auto Rec'
  );

  // Heartbeat payload sends empty JSON object
  assert.match(inoSource, /heartbeatPayload\s*=\s*"{}";/, 'Heartbeat payload must send empty JSON');

  // Manual Talk Recording MUST be preserved
  assert.match(inoSource, /void\s+startTalkMode\(\)/, 'startTalkMode must be preserved');
  assert.match(inoSource, /void\s+startTalkRecording\(\)/, 'startTalkRecording must be preserved');
  assert.match(inoSource, /void\s+stopTalkRecording\(\)/, 'stopTalkRecording must be preserved');
  assert.match(inoSource, /void\s+drawTalkScreen\(\)/, 'drawTalkScreen must be preserved');
  assert.match(inoSource, /TALK_B%05lu_%06lu\.wav/, 'TALK filename format must be preserved');
  assert.match(inoSource, /\/RJ_Audio\/Talk\//, '/RJ_Audio/Talk/ directory must be preserved');
  assert.match(inoSource, /600000UL/, 'Talk 10-minute maximum duration limit must be preserved');
});

test('contract: Supabase migration files remain preserved as historical applied artifacts', async () => {
  const migrationSource = await readFile(
    new URL('../../supabase/migrations/202611260001_auto_record_setting.sql', import.meta.url),
    'utf8'
  );
  const hardeningSource = await readFile(
    new URL('../../supabase/migrations/202611260002_rj_devices_update_hardening.sql', import.meta.url),
    'utf8'
  );

  // Both migration files remain intact in the repository
  assert.match(migrationSource, /auto_record_enabled/i);
  assert.match(hardeningSource, /revoke\s+update\s+on\s+public\.rj_devices/i);
});
