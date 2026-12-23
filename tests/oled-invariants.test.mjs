import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const firmwareDir = resolve(__dirname, '..', 'RJ_Animated_Eyes');

test('I2C configuration preserves SH1106 128x64 and 100 kHz clock', () => {
  const ino = fs.readFileSync(resolve(firmwareDir, 'RJ_Animated_Eyes.ino'), 'utf8');
  assert.match(ino, /U8G2_SH1106_128X64_NONAME_F_HW_I2C\s+oled\s*\(/);
  assert.match(ino, /Wire\.begin\(21,\s*22\);/);
  assert.match(ino, /oled\.setI2CAddress\(0x3C\s*<<\s*1\);/);
  assert.match(ino, /oled\.setBusClock\(100000\);/);
  assert.doesNotMatch(ino, /setBusClock\((50000|200000|400000|800000)/);
});

test('all non-eye oled.sendBuffer calls go through sendFullOledBuffer and invalidate cache', () => {
  const ino = fs.readFileSync(resolve(firmwareDir, 'RJ_Animated_Eyes.ino'), 'utf8');

  const lines = ino.split(/\r?\n/);
  const bareSendBufferLines = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].includes('oled.sendBuffer(')) {
      bareSendBufferLines.push({ line: i + 1, text: lines[i].trim() });
    }
  }

  // Only sendFullOledBuffer() helper itself and pre-Face setup() boot clear may call bare oled.sendBuffer()
  assert.equal(bareSendBufferLines.length, 2, `Unexpected bare oled.sendBuffer calls: ${JSON.stringify(bareSendBufferLines)}`);
  assert.ok(ino.includes('void sendFullOledBuffer()'));
  assert.ok(ino.includes('invalidateFaceDisplayCache();'));
  assert.ok(ino.includes('face->MarkFullDisplayInvalid();'));
});

test('Face::Draw integrates OledPartialUpdater safely with bounds check and full fallback', () => {
  const faceCpp = fs.readFileSync(resolve(firmwareDir, 'Face.cpp'), 'utf8');
  const faceH = fs.readFileSync(resolve(firmwareDir, 'Face.h'), 'utf8');

  assert.ok(faceH.includes('OledPartialUpdater _displayUpdater;'));
  assert.ok(faceH.includes('void MarkFullDisplayInvalid();'));
  assert.ok(faceCpp.includes('OledPartialUpdater::Action::SkipNoChange'));
  assert.ok(faceCpp.includes('OledPartialUpdater::Action::PartialRects'));
  assert.ok(faceCpp.includes('OledPartialUpdater::Action::FullBuffer'));
  assert.ok(faceCpp.includes('oled.updateDisplayArea(rect.tx, rect.ty, rect.tw, rect.th);'));
  assert.ok(faceCpp.includes('rect.isWithinDisplay(OledPartialUpdater::TILE_COLS, OledPartialUpdater::TILE_ROWS)'));
  assert.ok(faceCpp.includes('_displayUpdater.CommitSentFrame(frameBuf);'));
});

test('Phase 3 NTP, Date & Time menu, and display-sync invariants hold in firmware', () => {
  const ino = fs.readFileSync(resolve(firmwareDir, 'RJ_Animated_Eyes.ino'), 'utf8');

  // Unified IST NTP config with zero legacy configTime calls
  assert.doesNotMatch(ino, /\bconfigTime\s*\(/);
  assert.match(ino, /configTzTime\(\s*RJ_TZ_IST\s*,/);
  assert.match(ino, /RJ_TZ_IST\s*=\s*"IST-5:30"/);

  // Talk audio timestamps must stay UTC (gmtime_r preserved)
  assert.ok(ino.includes('gmtime_r(&nowTime, &timeinfo);'));

  // Menu contains Date & Time and handles DateTime screen cleanly
  assert.ok(ino.includes('"Date & Time"'));
  assert.ok(ino.includes('ScreenMode::DateTime'));
  assert.ok(ino.includes('void drawDateTimeScreen()'));

  // Display sync uses device-display-sync under heartbeatMux/cloudSyncInProgress without leaking token
  assert.ok(ino.includes('functions/v1/device-display-sync'));
  assert.ok(ino.includes('displaySyncTaskRunning'));
  assert.ok(ino.includes('cloudSyncInProgress'));
  assert.ok(ino.includes('readStoredDeviceToken(token)'));
  assert.doesNotMatch(ino, /Serial\.print[^\n;]*token\.c_str\(\)/);
  assert.doesNotMatch(ino, /Serial\.print[^\n;]*authHeader/);
  assert.doesNotMatch(ino, /Serial\.print[^\n;]*retryAuth/);
  assert.doesNotMatch(ino, /service_role/i);

  // Display sync must defer before holding cloudSyncInProgress if NTP time isn't valid yet
  const processDisplayIdx = ino.indexOf('static void processDisplaySync() {');
  const processDisplayEnd = ino.indexOf('static void drawDateTimeScreen()', processDisplayIdx);
  assert.ok(processDisplayIdx > 0 && processDisplayEnd > processDisplayIdx);
  const processDisplayBody = ino.slice(processDisplayIdx, processDisplayEnd);
  const epochCheckIdx = processDisplayBody.indexOf('VALID_EPOCH_THRESHOLD');
  const muxEnterIdx = processDisplayBody.indexOf('taskENTER_CRITICAL(&heartbeatMux)');
  assert.ok(epochCheckIdx > 0 && muxEnterIdx > epochCheckIdx, 'processDisplaySync must defer NTP check before acquiring heartbeatMux');

  const execDisplayIdx = ino.indexOf('static void executeDisplaySync() {');
  const execDisplayEnd = ino.indexOf('static void runDisplaySyncTask(', execDisplayIdx);
  assert.ok(execDisplayIdx > 0 && execDisplayEnd > execDisplayIdx);
  const execDisplayBody = ino.slice(execDisplayIdx, execDisplayEnd);
  assert.ok(!execDisplayBody.includes('waitForNtpSyncIfNeeded'), 'executeDisplaySync must not wait 15s for NTP while holding cloudSyncInProgress');
  assert.ok(execDisplayBody.includes('useBuiltinCACertBundle()'), 'executeDisplaySync must preserve CA-bundle TLS validation');
  assert.ok(execDisplayBody.includes('retryAuth'), 'executeDisplaySync should retry once on transient network errors');
  assert.ok(execDisplayBody.includes('secureClient.lastError('), 'executeDisplaySync should log detailed TLS error diagnostics');
  const loopClientIdx = execDisplayBody.indexOf('for (uint8_t attempt');
  const secureClientDeclIdx = execDisplayBody.indexOf('NetworkClientSecure secureClient;');
  assert.ok(loopClientIdx > 0 && secureClientDeclIdx > loopClientIdx, 'executeDisplaySync must allocate fresh TLS/HTTP clients per attempt');
  assert.ok(ino.includes('WiFi.setSleep(false);'), 'station Wi-Fi configuration should disable modem sleep for reliable TLS');
  assert.ok(!processDisplayBody.includes('xTaskCreatePinnedToCore'), 'display sync task must not pin to Core 0 where IDLE0/Wi-Fi/8kHz ADC run');
  assert.ok(processDisplayBody.includes('xTaskCreate('), 'display sync task must use unpinned FreeRTOS scheduling');
  assert.ok(execDisplayBody.includes('retryYieldSliceMs'), 'display sync retries must slice backoff waits cleanly');
  assert.ok(execDisplayBody.includes('WiFi.status() == WL_CONNECTED'), 'display sync retry backoff must exit cleanly if Wi-Fi drops');
  assert.ok(execDisplayBody.includes('vTaskDelay('), 'display sync retries must yield CPU via vTaskDelay');
  assert.doesNotMatch(ino, /esp_task_wdt_(delete|deinit|reset)/, 'task watchdog must not be weakened or disabled');

  const reconnectIdx = ino.indexOf('static void processStationReconnect() {');
  const reconnectEnd = ino.indexOf('static void failStationConnection(', reconnectIdx);
  assert.ok(reconnectIdx > 0 && reconnectEnd > reconnectIdx);
  const reconnectBody = ino.slice(reconnectIdx, reconnectEnd);
  assert.ok(reconnectBody.includes('lastVerifiedActiveSlot'), 'connected station loop must cache active_slot instead of polling NVS every pass');

  const loopIdx = ino.indexOf('void loop() {');
  assert.ok(loopIdx > 0);
  const loopBody = ino.slice(loopIdx);
  assert.ok(loopBody.includes('vTaskDelay(pdMS_TO_TICKS(1))'), 'loop() should yield 1 ms when idle on static non-Eyes screens');
  assert.ok(loopBody.includes('!audioRecordingActive') && loopBody.includes('!videoPlaying'), 'loop() idle yield must never throttle audio recording or video playback');

  // Celebration renderer displays ONLY bold centered text + partial-updated fireworks without blocking delays
  const celebHelperIdx = ino.indexOf('static void selectCelebrationFont(');
  const celebHelperEnd = ino.indexOf('static void drawPortalMessageScreen(', celebHelperIdx);
  assert.ok(celebHelperIdx > 0 && celebHelperEnd > celebHelperIdx);
  const celebSection = ino.slice(celebHelperIdx, celebHelperEnd);
  assert.ok(celebSection.includes('u8g2_font_helvB12_tr'));
  assert.ok(celebSection.includes('u8g2_font_helvB10_tr'));
  assert.ok(celebSection.includes('u8g2_font_helvB08_tr'));
  assert.ok(celebSection.includes('u8g2_font_6x13B_tr'));
  assert.ok(celebSection.includes('celebrationOledUpdater.PlanNextFrame'));
  assert.ok(celebSection.includes('oled.updateDisplayArea('));
  assert.ok(celebSection.includes('sendFullOledBuffer()'));
  assert.ok(!celebSection.includes('celebrationTypeLabel'));
  assert.ok(!celebSection.includes('3x:Snooze'));
  assert.ok(!celebSection.includes('formatIstDateShort'));
  assert.doesNotMatch(celebSection, /\bdelay\s*\(/);
  assert.ok(ino.includes('appendEllipsisToLine'));

  // Minimal Date & Time screen displays centered bold time + larger bold date without clutter labels
  const drawDtIdx = ino.indexOf('static void drawDateTimeScreen() {');
  const drawDtEnd = ino.indexOf('static void appendEllipsisToLine(', drawDtIdx);
  assert.ok(drawDtIdx > 0 && drawDtEnd > drawDtIdx);
  const drawDtBody = ino.slice(drawDtIdx, drawDtEnd);
  assert.ok(drawDtBody.includes('u8g2_font_helvB14_tr'));
  assert.ok(drawDtBody.includes('u8g2_font_helvB10_tr'));
  assert.ok(drawDtBody.includes('oled.getStrWidth(timeBuf)'));
  assert.ok(drawDtBody.includes('oled.getStrWidth(dateBuf)'));
  assert.ok(drawDtBody.includes('sendFullOledBuffer()'));
  assert.ok(!drawDtBody.includes('Date & Time (IST)'));
  assert.ok(!drawDtBody.includes('"Date:'));
  assert.ok(!drawDtBody.includes('"Time:'));
  assert.ok(!drawDtBody.includes('"Sync:'));
  assert.ok(!drawDtBody.includes('Tap or Hold: Back'));

  // Display sync polling interval must be 90 seconds while heartbeat stays 60 seconds
  assert.ok(ino.includes('DISPLAY_SYNC_INTERVAL_MS = 90000;'));
  assert.ok(ino.includes('HEARTBEAT_INTERVAL_MS = 60000;'));

  // Stale rendered celebration/message buffers must clear on mode transitions & disabled messages
  const fgIdx = ino.indexOf('static void processForegroundDisplay() {');
  const fgEnd = ino.indexOf('void setup() {', fgIdx);
  assert.ok(fgIdx > 0 && fgEnd > fgIdx);
  const fgBody = ino.slice(fgIdx, fgEnd);
  assert.ok(fgBody.includes('clearRenderedCelebrationState()'));
  assert.ok(fgBody.includes('clearRenderedMessageState()'));
  const clearBeforeInteractive = fgBody.indexOf('clearRenderedMessageState();');
  const interactiveGuardIdx = fgBody.indexOf('if (screenMode != ScreenMode::Normal)');
  assert.ok(clearBeforeInteractive > 0 && interactiveGuardIdx > clearBeforeInteractive, 'disabled message state must clear before returning early on interactive screens');
  assert.ok(fgBody.includes('invalidateFaceDisplayCache();'), 'disabling active message must invalidate face OLED cache');

  const displayControllerCpp = fs.readFileSync(resolve(firmwareDir, 'DisplayController.cpp'), 'utf8');
  assert.match(displayControllerCpp, /if \(!outMsg\.enabled\)\s*\{\s*outMsg\.text\[0\] = '\\0';\s*outMsg\.updatedAt\[0\] = '\\0';/);
});

test('device registration state is cached in RAM and sync loops check interval timers before registration', () => {
  const ino = fs.readFileSync(resolve(firmwareDir, 'RJ_Animated_Eyes.ino'), 'utf8');

  // 1. RAM registration cache & lifecycle helpers
  const authStart = ino.indexOf('static portMUX_TYPE authCacheMux =');
  const authEnd = ino.indexOf('static void handleConfigurationPage()', authStart);
  assert.ok(authStart > 0 && authEnd > authStart);
  const authSection = ino.slice(authStart, authEnd);

  assert.ok(authSection.includes('static bool deviceRegistrationCacheInitialized = false;'));
  assert.ok(authSection.includes('static bool cachedDeviceRegistered = false;'));
  assert.ok(authSection.includes('static void updateDeviceRegistrationCache(bool registered)'));
  assert.ok(authSection.includes('static bool refreshDeviceRegistrationCache('));
  assert.ok(authSection.includes('static void initDeviceRegistrationCache()'));

  // isDeviceRegistered(nullptr) must return RAM cache when initialized without touching Preferences
  const regFnStart = authSection.indexOf('static bool isDeviceRegistered(');
  const regFnEnd = authSection.indexOf('static bool readStoredDeviceToken(', regFnStart);
  assert.ok(regFnStart > 0 && regFnEnd > regFnStart);
  const isRegBody = authSection.slice(regFnStart, regFnEnd);
  assert.ok(isRegBody.includes('if (outDeviceId == nullptr)'), 'fast path must guard on outDeviceId == nullptr');
  assert.ok(isRegBody.includes('return registered;'));
  assert.ok(!isRegBody.includes('Preferences'), 'isDeviceRegistered must delegate NVS reads to refreshDeviceRegistrationCache');

  // saveDeviceRegistration and readStoredDeviceToken must keep cached state synced
  const tokenFnEnd = authSection.indexOf('static bool saveDeviceRegistration(', regFnEnd);
  const readTokenBody = authSection.slice(regFnEnd, tokenFnEnd);
  assert.ok(readTokenBody.includes('updateDeviceRegistrationCache(false);'));
  assert.ok(readTokenBody.includes('updateDeviceRegistrationCache(valid);'));

  const saveRegBody = authSection.slice(tokenFnEnd);
  assert.ok(saveRegBody.includes('updateDeviceRegistrationCache(true);'));

  // setup() initializes cache safely at boot
  const setupStart = ino.indexOf('void setup() {');
  const loopStart = ino.indexOf('void loop() {', setupStart);
  assert.ok(setupStart > 0 && loopStart > setupStart);
  const setupBody = ino.slice(setupStart, loopStart);
  assert.ok(setupBody.includes('initDeviceRegistrationCache();'), 'setup() must initialize cached registration state at boot');

  // 2. Interval timers must execute before isDeviceRegistered() in periodic sync functions
  const assertIntervalBeforeReg = (fnHeader, intervalToken) => {
    const fnIdx = ino.indexOf(fnHeader);
    assert.ok(fnIdx > 0, `Missing ${fnHeader}`);
    const muxIdx = ino.indexOf('taskENTER_CRITICAL(&heartbeatMux);', fnIdx);
    assert.ok(muxIdx > fnIdx, `Missing heartbeatMux guard in ${fnHeader}`);
    const body = ino.slice(fnIdx, muxIdx);
    const timerIdx = body.indexOf(intervalToken);
    const regCallIdx = body.indexOf('isDeviceRegistered()');
    assert.ok(timerIdx > 0, `Missing interval check ${intervalToken} in ${fnHeader}`);
    assert.ok(regCallIdx > 0, `Missing isDeviceRegistered() in ${fnHeader}`);
    assert.ok(timerIdx < regCallIdx, `${fnHeader} must check ${intervalToken} before isDeviceRegistered()`);
  };

  assertIntervalBeforeReg('static void processHeartbeat() {', 'HEARTBEAT_INTERVAL_MS');
  assertIntervalBeforeReg('static void processVideoSync() {', 'VIDEO_SYNC_INTERVAL_MS');
  assertIntervalBeforeReg('static void processGpsSync() {', 'nextGpsSyncIntervalMs');
  assertIntervalBeforeReg('static void processDisplaySync() {', 'DISPLAY_SYNC_INTERVAL_MS');

  // 3. Preserve unpinned task architecture across all workers
  assert.doesNotMatch(ino, /\bxTaskCreatePinnedToCore\b/, 'all FreeRTOS worker tasks must remain unpinned in this stage');
});

test('Battery feature preserves existing menu items, legacy ADC1 API, audio safety, and partial OLED updates', () => {
  const ino = fs.readFileSync(resolve(firmwareDir, 'RJ_Animated_Eyes.ino'), 'utf8');

  // 1. All 7 original menu items + Battery remain intact + Photos added (9 total)
  const expectedMenuItems = [
    '"Talk"',
    '"Videos"',
    '"Photos"',
    '"Date & Time"',
    '"Sharing"',
    '"Wi-Fi Status"',
    '"Location"',
    '"Battery"',
    '"Back"'
  ];
  const menuStart = ino.indexOf('static const char* const MENU_ITEMS[] = {');
  const menuEnd = ino.indexOf('static constexpr uint8_t MENU_ITEM_COUNT = 9;', menuStart);
  assert.ok(menuStart > 0 && menuEnd > menuStart, 'MENU_ITEMS and MENU_ITEM_COUNT = 9 must exist');
  const menuBlock = ino.slice(menuStart, menuEnd);
  let lastIdx = -1;
  for (const label of expectedMenuItems) {
    const idx = menuBlock.indexOf(label);
    assert.ok(idx > lastIdx, `Missing or out-of-order menu item: ${label}`);
    lastIdx = idx;
  }
  assert.ok(ino.includes('ScreenMode::Battery'));
  assert.ok(ino.includes('MENU_IDX_BATTERY'));

  // 2. Uses GPIO35 (ADC1_CHANNEL_7) on legacy driver/adc.h + esp_adc_cal.h without mixing oneshot/analogRead
  assert.ok(ino.includes('#include <driver/adc.h>'));
  assert.ok(ino.includes('#include <esp_adc_cal.h>'));
  assert.ok(ino.includes('BATTERY_ADC_PIN = 35'));
  assert.ok(ino.includes('BATTERY_ADC_CHANNEL = ADC1_CHANNEL_7'));
  assert.ok(ino.includes('adc1_config_channel_atten(BATTERY_ADC_CHANNEL, ADC_ATTEN_DB_12)'));
  assert.ok(ino.includes('esp_adc_cal_characterize('));
  assert.ok(ino.includes('esp_adc_cal_raw_to_voltage('));
  assert.doesNotMatch(ino, /\banalogRead(MilliVolts|Resolution)?\s*\(/);
  assert.doesNotMatch(ino, /\badc_oneshot_/);
  assert.doesNotMatch(ino, /\badc2_/);

  // 3. Preserves audio recording by skipping ADC1 battery reads when recording is active
  const batProcStart = ino.indexOf('static void processBatteryMonitor() {');
  const batProcEnd = ino.indexOf('static void flushBatteryOledBuffer(', batProcStart);
  assert.ok(batProcStart > 0 && batProcEnd > batProcStart);
  const batProcBody = ino.slice(batProcStart, batProcEnd);
  const guardIdx = batProcBody.indexOf('if (audioRecordingActive || talkRecordingActive)');
  const readIdx = batProcBody.indexOf('adc1_get_raw(BATTERY_ADC_CHANNEL)');
  assert.ok(guardIdx > 0 && readIdx > guardIdx, 'processBatteryMonitor must skip ADC1 reads during audio recording');
  assert.ok(batProcBody.includes('batterySampler.hasEverSucceeded()'), 'processBatteryMonitor must keep faster recovery cadence until first valid batch');
  assert.ok(batProcBody.includes('maybeLogBatteryDiagnostics('), 'processBatteryMonitor must emit rate-limited diagnostics');
  assert.doesNotMatch(batProcBody, /\bdelay\s*\(/);

  // 4. Battery screen uses OledPartialUpdater for non-full incremental updates and invalidates cache safely
  assert.ok(ino.includes('static OledPartialUpdater batteryOledUpdater;'));
  const sendFullIdx = ino.indexOf('static inline void sendFullOledBuffer() {');
  const sendFullEnd = ino.indexOf('static void drawMenu() {', sendFullIdx);
  const sendFullBody = ino.slice(sendFullIdx, sendFullEnd);
  assert.ok(sendFullBody.includes('batteryOledUpdater.Invalidate();'));

  const flushBatIdx = ino.indexOf('static void flushBatteryOledBuffer(bool forceFullSync) {');
  const flushBatEnd = ino.indexOf('static void drawBatteryScreen(', flushBatIdx);
  const flushBatBody = ino.slice(flushBatIdx, flushBatEnd);
  assert.ok(flushBatBody.includes('batteryOledUpdater.PlanNextFrame(frameBuf)'));
  assert.ok(flushBatBody.includes('OledPartialUpdater::Action::SkipNoChange'));
  assert.ok(flushBatBody.includes('oled.updateDisplayArea('));
  assert.ok(flushBatBody.includes('batteryOledUpdater.CommitSentFrame(frameBuf)'));
});

test('Photo Gallery preserves SD pins, FreeRTOS unpinned sync, audio/SD locks, XBM draw, and OLED cache invalidation', () => {
  const ino = fs.readFileSync(resolve(firmwareDir, 'RJ_Animated_Eyes.ino'), 'utf8');

  // Actual SD SPI wiring remains untouched
  assert.ok(ino.includes('SD_CS_PIN = 13'));
  assert.ok(ino.includes('SD_SCK_PIN = 18'));
  assert.ok(ino.includes('SD_MISO_PIN = 19'));
  assert.ok(ino.includes('SD_MOSI_PIN = 23'));

  // ScreenMode + menu entry + U8g2 drawXBM + sendFullOledBuffer
  assert.ok(ino.includes('#include "PhotoGallery.h"'));
  assert.ok(ino.includes('ScreenMode::PhotoGallery'));
  assert.ok(ino.includes('ScreenMode::PhotoError'));
  assert.ok(ino.includes('MENU_IDX_PHOTOS'));
  assert.ok(ino.includes('oled.drawXBM(0, 0, rj_photo::PHOTO_WIDTH, rj_photo::PHOTO_HEIGHT, photoXbmBuffer);'));
  assert.ok(ino.includes('functions/v1/device-photo-sync'));

  // processPhotoSync defers NTP before heartbeatMux, checks interval before registration, and uses unpinned xTaskCreate
  const procStart = ino.indexOf('static void processPhotoSync() {');
  assert.ok(procStart > 0);
  const procBody = ino.slice(procStart);
  const epochIdx = procBody.indexOf('VALID_EPOCH_THRESHOLD');
  const intervalIdx = procBody.indexOf('PHOTO_SYNC_INTERVAL_MS');
  const regIdx = procBody.indexOf('isDeviceRegistered()');
  const muxIdx = procBody.indexOf('taskENTER_CRITICAL(&heartbeatMux);');
  assert.ok(epochIdx > 0 && intervalIdx > epochIdx && regIdx > intervalIdx && muxIdx > regIdx);
  assert.ok(procBody.includes('xTaskCreate('));
  assert.doesNotMatch(ino, /\bxTaskCreatePinnedToCore\b/);

  // SD mutex must never be held during HTTPS downloads
  const dlStart = ino.indexOf('static bool downloadPhotoBytesToBuffer(');
  const dlEnd = ino.indexOf('static bool writePhotoAtomicToSd(', dlStart);
  assert.ok(dlStart > 0 && dlEnd > dlStart);
  const dlBody = ino.slice(dlStart, dlEnd);
  assert.ok(!dlBody.includes('takeSdLock'));
  assert.ok(!dlBody.includes('SD.open'));

  const writeEnd = ino.indexOf('static void executePhotoSync()', dlEnd);
  assert.ok(writeEnd > dlEnd);
  const writeBody = ino.slice(dlEnd, writeEnd);
  assert.ok(writeBody.includes('takeSdLock(') && writeBody.includes('releaseSdLock()'));
  assert.ok(writeBody.includes('audioRecordingActive || talkRecordingActive'));
});
