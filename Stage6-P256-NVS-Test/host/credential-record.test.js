import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { CREDENTIAL_RECORD_TYPES } from './credential-format.js';
import { decryptCredentialRecord, encryptCredentialRecord } from './credential-record.js';
import { parseCredentialRecord } from './identity-storage.js';

const TEST_KEY = Buffer.alloc(32, 0x37);
const TEST_CREDENTIAL = Buffer.from('synthetic RJ credential for host tests');
const TEST_CONTEXT = Object.freeze({
  deviceUuid: '12345678-1234-4234-8234-123456789abc',
  slotId: 'B',
  requestId: 'abcdefab-cdef-4abc-8def-abcdefabcdef',
  keyId: 0x10203040,
  recordType: CREDENTIAL_RECORD_TYPES.WIFI_CREDENTIALS,
  generation: 2,
});

function createRecord(overrides = {}) {
  return encryptCredentialRecord({
    key: TEST_KEY,
    plaintext: TEST_CREDENTIAL,
    ...TEST_CONTEXT,
    ...overrides,
  });
}

function refreshChecksum(record) {
  let crc = 0xffffffff;
  for (const byte of record.subarray(0, record.length - 4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  record.writeUInt32LE((crc ^ 0xffffffff) >>> 0, record.length - 4);
  return record;
}

test('round-trips an encrypted credential through the RJCR wrapper', () => {
  const record = createRecord();
  const parsed = parseCredentialRecord(record);
  const plaintext = decryptCredentialRecord({
    key: TEST_KEY,
    deviceUuid: TEST_CONTEXT.deviceUuid,
    record,
  });
  const matches = plaintext.equals(TEST_CREDENTIAL);
  plaintext.fill(0);

  assert.equal(parsed.slotId, TEST_CONTEXT.slotId);
  assert.equal(parsed.requestId, TEST_CONTEXT.requestId);
  assert.equal(parsed.keyId, TEST_CONTEXT.keyId);
  assert.equal(parsed.recordType, TEST_CONTEXT.recordType);
  assert.equal(parsed.generation, TEST_CONTEXT.generation);
  assert.equal(record.includes(TEST_CREDENTIAL), false);
  assert.equal(matches, true);
});

test('rejects CRC-recomputed substitutions of every RJCR field bound by GCM', () => {
  const original = createRecord();
  const mutations = [
    { name: 'slot', apply: (record) => { record[5] = 0; } },
    { name: 'record type', apply: (record) => { record[7] = CREDENTIAL_RECORD_TYPES.DEVICE_CREDENTIALS; } },
    { name: 'generation', apply: (record) => { record.writeUInt32LE(3, 8); } },
    { name: 'request ID', apply: (record) => { record[12] ^= 0x01; } },
    { name: 'key ID', apply: (record) => { record.writeUInt32LE(0x10203041, 28); } },
  ];

  for (const mutation of mutations) {
    const changed = Buffer.from(original);
    mutation.apply(changed);
    refreshChecksum(changed);
    assert.doesNotThrow(() => parseCredentialRecord(changed), mutation.name);
    assert.throws(() => decryptCredentialRecord({
      key: TEST_KEY,
      deviceUuid: TEST_CONTEXT.deviceUuid,
      record: changed,
    }), { code: 'ENVELOPE_AUTHENTICATION_FAILED' }, mutation.name);
  }
});

test('rejects a credential replayed under a different device identity', () => {
  const record = createRecord();
  assert.throws(() => decryptCredentialRecord({
    key: TEST_KEY,
    deviceUuid: randomUUID(),
    record,
  }), { code: 'ENVELOPE_AUTHENTICATION_FAILED' });
});
