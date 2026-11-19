import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const cloudClientSource = await readFile(new URL('./supabase-cloud.js', import.meta.url), 'utf8');
const mainSource = await readFile(new URL('../main.js', import.meta.url), 'utf8');

function functionSource(name) {
  const start = mainSource.indexOf(`async function ${name}(`);
  assert.notEqual(start, -1, `Expected source for ${name}`);
  const nextFunction = /\r?\n(?=(?:async )?function )/g;
  nextFunction.lastIndex = start + 1;
  const next = nextFunction.exec(mainSource);
  assert.ok(next, `Expected the end of ${name}`);
  return mainSource.slice(start, next.index);
}

test('signing out explicitly uses Supabase local scope', () => {
  assert.match(cloudClientSource, /auth\.signOut\(\{\s*scope:\s*['"]local['"]\s*\}\)/);
});

test('device registration remains disabled pending physical RJ pairing', () => {
  assert.match(mainSource, /Secure physical RJ device pairing is coming/);
  assert.doesNotMatch(mainSource, /id="cloud-device-form"/);
  assert.doesNotMatch(mainSource, /#cloud-device-form/);
  assert.doesNotMatch(mainSource, /registerCloudDevice/);
  assert.doesNotMatch(cloudClientSource, /export\s+async\s+function\s+registerCloudDevice/);
});

test('Cloud Library access uses the signed-in owner without any registered-device gate', () => {
  assert.doesNotMatch(mainSource, /cloudDevice/);
  assert.match(mainSource, /async function refreshCloudLibrary\(\)\s*\{\s*if \(!cloudUser\) return;/);
  assert.match(mainSource, /uploadButton\.disabled = !cloudUser/);
  assert.match(mainSource, /if \(tabName === 'cloud' && cloudUser\) refreshCloudLibrary\(\)/);
});

test('signed-in owners see and refresh the Cloud Library independently of device status', () => {
  const accountRefresh = functionSource('refreshCloudAccount');
  assert.match(accountRefresh, /if \(!user\)[\s\S]*?return;/);
  assert.match(accountRefresh, /cloud-library-content'\)\.classList\.remove\('hidden'\)/);
  assert.match(accountRefresh, /void refreshCloudDeviceStatus\(user\)/);
  assert.match(accountRefresh, /await refreshCloudLibrary\(\)/);
  assert.doesNotMatch(accountRefresh, /getRegisteredDevice\(\)|if \(!device\)/);
});

test('device registration status is informational and does not control library loading', () => {
  const deviceStatusRefresh = functionSource('refreshCloudDeviceStatus');
  assert.match(deviceStatusRefresh, /getRegisteredDevice\(\)/);
  assert.doesNotMatch(deviceStatusRefresh, /refreshCloudLibrary|cloud-library-content|setCloudStatus/);
  assert.match(deviceStatusRefresh, /Cloud Library access is unaffected/);
});

test('Cloud upload, preview, download, rename, and delete require an owner session but not a device', () => {
  assert.match(mainSource, /function requireCloudOwner\(action\) \{\s*if \(cloudUser\) return true;/);
  for (const action of ['upload', 'preview', 'download', 'rename', 'delete']) {
    assert.match(mainSource, new RegExp(`if \\(!requireCloudOwner\\('${action}'\\)\\) return;`));
  }
});
