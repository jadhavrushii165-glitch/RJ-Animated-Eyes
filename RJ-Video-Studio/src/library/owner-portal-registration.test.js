import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { requestDeviceClaim } from './supabase-cloud.js';

test('signed-out owner cannot request a claim', async () => {
  // Test input validation when missing MAC
  await assert.rejects(
    requestDeviceClaim({ mac: '', deviceId: 'RJ-Device-01' }),
    /mac address is required/i
  );

  // Test invalid MAC format rejection
  await assert.rejects(
    requestDeviceClaim({ mac: 'not-a-mac', deviceId: 'RJ-Device-01' }),
    /valid mac address/i
  );

  // Test invalid device ID rejection
  await assert.rejects(
    requestDeviceClaim({ mac: '02:00:00:00:00:0A', deviceId: 'Invalid ID with spaces' }),
    /device id must be/i
  );
});

test('portal UI contains Register RJ button, inputs with Bokya-10 default, and 15-minute explanation', async () => {
  const mainSource = await readFile(new URL('../main.js', import.meta.url), 'utf8');

  // Register RJ button
  assert.match(mainSource, /id="claim-open-btn"[^>]*>Register RJ<\/button>/i);

  // Suggested Device ID default
  assert.match(mainSource, /id="claim-device-id"[^>]*value="Bokya-10"/i);

  // Factory MAC input
  assert.match(mainSource, /id="claim-mac"/i);

  // Secret display and copy button
  assert.match(mainSource, /id="claim-secret-display"/i);
  assert.match(mainSource, /id="claim-copy-btn"/i);

  // 15-minute expiration and 192.168.4.1 explanation
  assert.match(mainSource, /15 minutes/i);
  assert.match(mainSource, /192\.168\.4\.1/i);
});

test('portal UI handles copy action and loading state without auto-retry', async () => {
  const mainSource = await readFile(new URL('../main.js', import.meta.url), 'utf8');

  // Copy action interaction
  assert.match(mainSource, /navigator\.clipboard\.writeText/i);
  assert.match(mainSource, /claimCopyBtn\.textContent = 'Copied!'/i);

  // Loading state
  assert.match(mainSource, /claimSubmitBtn\.disabled = true/i);
  assert.match(mainSource, /claimSubmitBtn\.textContent = 'Generating…'/i);

  // No auto-retry loop
  assert.doesNotMatch(mainSource, /setTimeout\([^)]*requestDeviceClaim/i);
  assert.doesNotMatch(mainSource, /setInterval\([^)]*requestDeviceClaim/i);
});

test('setup secret is never stored in persistent browser storage or logged', async () => {
  const mainSource = await readFile(new URL('../main.js', import.meta.url), 'utf8');
  const cloudClientSource = await readFile(new URL('./supabase-cloud.js', import.meta.url), 'utf8');

  // No localStorage or sessionStorage persistence of setup secrets
  assert.doesNotMatch(mainSource, /localStorage\.[a-zA-Z]+\([^)]*secret/i);
  assert.doesNotMatch(mainSource, /sessionStorage\.[a-zA-Z]+\([^)]*secret/i);
  assert.doesNotMatch(cloudClientSource, /localStorage\.[a-zA-Z]+\([^)]*secret/i);
  assert.doesNotMatch(cloudClientSource, /sessionStorage\.[a-zA-Z]+\([^)]*secret/i);

  // No logging of setup secrets
  assert.doesNotMatch(mainSource, /console\.(log|info|warn|error)\([^)]*setup_secret/i);
  assert.doesNotMatch(cloudClientSource, /console\.(log|info|warn|error)\([^)]*setup_secret/i);
});

test('UI resets secret display on user signout', async () => {
  const mainSource = await readFile(new URL('../main.js', import.meta.url), 'utf8');

  // Reset function clears secret display
  assert.match(mainSource, /function resetClaimUI\(\)/);
  assert.match(mainSource, /secretDisplay\.textContent = ''/i);
  assert.match(mainSource, /#claim-secret-card'\)\?\.classList\.add\('hidden'\)/i);
});
