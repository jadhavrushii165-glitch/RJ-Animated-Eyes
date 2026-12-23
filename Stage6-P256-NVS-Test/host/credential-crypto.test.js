import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomUUID } from 'node:crypto';

import {
  CREDENTIAL_RECORD_TYPES,
  MAX_CREDENTIAL_BYTES,
  decryptCredential,
  encryptCredential,
  parseCredentialEnvelope,
  serializeCredentialAad,
} from './credential-crypto.js';

const TEST_KEY = Buffer.alloc(32, 0x91);
const TEST_CREDENTIAL = Buffer.from('test-only synthetic credential bytes');
const TEST_CONTEXT = Object.freeze({
  recordType: CREDENTIAL_RECORD_TYPES.WIFI_CREDENTIALS,
  deviceUuid: randomUUID(),
  generation: 7,
  slotId: 'B',
  requestId: randomUUID(),
  keyId: 0x10203040,
});

// NIST CAVP gcmEncryptExtIV256.rsp, Keylen=256, IVlen=96, Taglen=128.
const NIST_AES_256_GCM_VECTORS = [
  {
    name: 'Group PTlen=0, AADlen=128, Count=0',
    key: '78dc4e0aaf52d935c3c01eea57428f00ca1fd475f5da86a49c8dd73d68c8e223',
    nonce: 'd79cf22d504cc793c3fb6c8a',
    plaintext: '',
    aad: 'b96baa8c1c75a671bfb2d08d06be5f36',
    ciphertext: '',
    tag: '3e5d486aa2e30b22e040b85723a06e76',
  },
  {
    name: 'Group PTlen=128, AADlen=128, Count=0',
    key: '92e11dcdaa866f5ce790fd24501f92509aacf4cb8b1339d50c9c1240935dd08b',
    nonce: 'ac93a1a6145299bde902f21a',
    plaintext: '2d71bcfa914e4ac045b2aa60955fad24',
    aad: '1e0889016f67601c8ebea4943bc23ad6',
    ciphertext: '8995ae2e6df3dbf96fac7b7137bae67f',
    tag: 'eca5aa77d51d4a0a14d9c51e1da474ab',
  },
];

function encryptTestCredential(overrides = {}) {
  return encryptCredential({
    key: TEST_KEY,
    plaintext: TEST_CREDENTIAL,
    ...TEST_CONTEXT,
    ...overrides,
  });
}

function decryptWithExpectedContext(envelope, overrides = {}) {
  return decryptCredential({
    key: TEST_KEY,
    envelope,
    expectedRecordType: TEST_CONTEXT.recordType,
    expectedDeviceUuid: TEST_CONTEXT.deviceUuid,
    expectedGeneration: TEST_CONTEXT.generation,
    slotId: TEST_CONTEXT.slotId,
    requestId: TEST_CONTEXT.requestId,
    keyId: TEST_CONTEXT.keyId,
    ...overrides,
  });
}

function verifyNistVector(vector) {
  const key = Buffer.from(vector.key, 'hex');
  const nonce = Buffer.from(vector.nonce, 'hex');
  const plaintext = Buffer.from(vector.plaintext, 'hex');
  const aad = Buffer.from(vector.aad, 'hex');
  let decrypted;

  try {
    const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    assert.equal(ciphertext.toString('hex'), vector.ciphertext);
    assert.equal(tag.toString('hex'), vector.tag);

    const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
    decipher.setAAD(aad);
    decipher.setAuthTag(Buffer.from(vector.tag, 'hex'));
    decrypted = Buffer.concat([
      decipher.update(Buffer.from(vector.ciphertext, 'hex')),
      decipher.final(),
    ]);
    assert.equal(decrypted.equals(plaintext), true);
  } finally {
    key.fill(0);
    plaintext.fill(0);
    if (decrypted) decrypted.fill(0);
  }
}

test('encrypts and decrypts with the caller-supplied AES-256 key', () => {
  const envelope = encryptTestCredential();
  const parsed = parseCredentialEnvelope(envelope);
  const decrypted = decryptWithExpectedContext(envelope);
  const matches = decrypted.equals(TEST_CREDENTIAL);
  decrypted.fill(0);

  assert.equal(parsed.version, 1);
  assert.equal(parsed.recordType, TEST_CONTEXT.recordType);
  assert.equal(parsed.deviceUuid, TEST_CONTEXT.deviceUuid);
  assert.equal(parsed.generation, TEST_CONTEXT.generation);
  assert.equal(parsed.nonce.length, 12);
  assert.equal(parsed.tag.length, 16);
  assert.equal(matches, true);
  assert.equal(envelope.includes(TEST_CREDENTIAL), false);
});

test('matches NIST AES-256-GCM known-answer vector for empty plaintext and non-empty AAD', () => {
  verifyNistVector(NIST_AES_256_GCM_VECTORS[0]);
});

test('matches NIST AES-256-GCM known-answer vector for non-empty plaintext and AAD', () => {
  verifyNistVector(NIST_AES_256_GCM_VECTORS[1]);
});

test('serializes all RJCE and RJCR AAD fields in the documented canonical byte order', () => {
  const aad = serializeCredentialAad({
    version: 1,
    recordType: CREDENTIAL_RECORD_TYPES.WIFI_CREDENTIALS,
    deviceUuid: '00112233-4455-4677-8899-aabbccddeeff',
    generation: 0x01020304,
    slotId: 'B',
    requestId: 'ffeeddcc-bbaa-4a99-8877-665544332211',
    keyId: 0xa1b2c3d4,
  });

  assert.equal(
    aad.toString('hex'),
    '524a43452d4141442d563100010100112233445546778899aabbccddeeff0102030401ffeeddccbbaa4a998877665544332211a1b2c3d4',
  );
  assert.throws(() => serializeCredentialAad({
    version: 2,
    recordType: CREDENTIAL_RECORD_TYPES.WIFI_CREDENTIALS,
    deviceUuid: '00112233-4455-4677-8899-aabbccddeeff',
    generation: 1,
  }), { code: 'ENVELOPE_VERSION_UNSUPPORTED' });
});

test('rejects a wrong key without returning plaintext', () => {
  const envelope = encryptTestCredential();
  assert.throws(() => decryptWithExpectedContext(envelope, {
    key: Buffer.alloc(32, 0x92),
  }), { code: 'ENVELOPE_AUTHENTICATION_FAILED' });
});

test('rejects modified ciphertext and authentication tag', () => {
  const envelope = encryptTestCredential();
  const changedCiphertext = Buffer.from(envelope);
  changedCiphertext[42] ^= 0x01;
  const changedTag = Buffer.from(envelope);
  changedTag[changedTag.length - 1] ^= 0x01;

  assert.throws(() => decryptWithExpectedContext(changedCiphertext), {
    code: 'ENVELOPE_AUTHENTICATION_FAILED',
  });
  assert.throws(() => decryptWithExpectedContext(changedTag), {
    code: 'ENVELOPE_AUTHENTICATION_FAILED',
  });
});

test('rejects a modified nonce', () => {
  const envelope = encryptTestCredential();
  const changedNonce = Buffer.from(envelope);
  changedNonce[26] ^= 0x01;

  assert.throws(() => decryptWithExpectedContext(changedNonce), {
    code: 'ENVELOPE_AUTHENTICATION_FAILED',
  });
});

test('binds Device UUID, generation, and record type as authenticated context', () => {
  const envelope = encryptTestCredential();
  const changedUuid = Buffer.from(envelope);
  changedUuid[6] ^= 0x01;
  const changedGeneration = Buffer.from(envelope);
  changedGeneration.writeUInt32BE(TEST_CONTEXT.generation + 1, 22);
  const changedType = Buffer.from(envelope);
  changedType[5] = CREDENTIAL_RECORD_TYPES.DEVICE_CREDENTIALS;

  for (const changed of [changedUuid, changedGeneration, changedType]) {
    assert.throws(() => decryptWithExpectedContext(changed), {
      code: 'ENVELOPE_CONTEXT_MISMATCH',
    });
    assert.throws(() => decryptWithExpectedContext(changed, {
      expectedDeviceUuid: parseCredentialEnvelope(changed).deviceUuid,
      expectedGeneration: parseCredentialEnvelope(changed).generation,
      expectedRecordType: parseCredentialEnvelope(changed).recordType,
    }), { code: 'ENVELOPE_AUTHENTICATION_FAILED' });
  }
});

test('rejects truncated, malformed, oversized, and unsupported-version envelopes', () => {
  const envelope = encryptTestCredential();
  const badMagic = Buffer.from(envelope);
  badMagic[0] ^= 0x01;
  const unsupportedVersion = Buffer.from(envelope);
  unsupportedVersion[4] = 2;
  const unsupportedType = Buffer.from(envelope);
  unsupportedType[5] = 0xff;
  const invalidUuid = Buffer.from(envelope);
  invalidUuid[12] = (invalidUuid[12] & 0x0f) | 0x10;
  const invalidGeneration = Buffer.from(envelope);
  invalidGeneration.writeUInt32BE(0, 22);
  const incorrectLength = Buffer.from(envelope);
  incorrectLength.writeUInt32BE(TEST_CREDENTIAL.length + 1, 38);
  const oversizedLength = Buffer.from(envelope);
  oversizedLength.writeUInt32BE(MAX_CREDENTIAL_BYTES + 1, 38);

  assert.throws(() => parseCredentialEnvelope(envelope.subarray(0, 10)), {
    code: 'ENVELOPE_TRUNCATED',
  });
  assert.throws(() => parseCredentialEnvelope(Buffer.alloc(42 + MAX_CREDENTIAL_BYTES + 17)), {
    code: 'ENVELOPE_TOO_LARGE',
  });
  assert.throws(() => parseCredentialEnvelope(badMagic), { code: 'ENVELOPE_MAGIC_INVALID' });
  assert.throws(() => parseCredentialEnvelope(unsupportedVersion), {
    code: 'ENVELOPE_VERSION_UNSUPPORTED',
  });
  assert.throws(() => parseCredentialEnvelope(unsupportedType), { code: 'RECORD_TYPE_INVALID' });
  assert.throws(() => parseCredentialEnvelope(invalidUuid), { code: 'DEVICE_UUID_INVALID' });
  assert.throws(() => parseCredentialEnvelope(invalidGeneration), { code: 'GENERATION_INVALID' });
  assert.throws(() => parseCredentialEnvelope(incorrectLength), { code: 'ENVELOPE_LENGTH_INVALID' });
  assert.throws(() => parseCredentialEnvelope(oversizedLength), {
    code: 'CIPHERTEXT_LENGTH_INVALID',
  });
  assert.throws(() => parseCredentialEnvelope(Buffer.concat([envelope, Buffer.from([0])])), {
    code: 'ENVELOPE_LENGTH_INVALID',
  });
});

test('rejects empty, oversized, mistyped inputs and invalid keys or metadata', () => {
  assert.throws(() => encryptTestCredential({ plaintext: Buffer.alloc(0) }), {
    code: 'PLAINTEXT_LENGTH_INVALID',
  });
  assert.throws(() => encryptTestCredential({ plaintext: Buffer.alloc(MAX_CREDENTIAL_BYTES + 1) }), {
    code: 'PLAINTEXT_LENGTH_INVALID',
  });
  assert.throws(() => encryptTestCredential({ plaintext: 'not bytes' }), {
    code: 'PLAINTEXT_TYPE_INVALID',
  });
  assert.throws(() => encryptTestCredential({ key: Buffer.alloc(31) }), {
    code: 'KEY_LENGTH_INVALID',
  });
  assert.throws(() => encryptTestCredential({ key: 'not a key' }), {
    code: 'KEY_TYPE_INVALID',
  });
  assert.throws(() => encryptTestCredential({ recordType: 3 }), { code: 'RECORD_TYPE_INVALID' });
  assert.throws(() => encryptTestCredential({ deviceUuid: 'not-a-uuid' }), {
    code: 'DEVICE_UUID_INVALID',
  });
  assert.throws(() => encryptTestCredential({ generation: 0 }), { code: 'GENERATION_INVALID' });
});

test('accepts exact payload and generation maxima and rejects generation overflows', () => {
  const minimum = encryptTestCredential({
    plaintext: Buffer.from([0x42]),
    generation: 1,
  });
  const maximum = encryptTestCredential({
    plaintext: Buffer.alloc(MAX_CREDENTIAL_BYTES, 0x42),
    generation: 0xffffffff,
  });

  assert.equal(parseCredentialEnvelope(minimum).ciphertext.length, 1);
  assert.equal(parseCredentialEnvelope(maximum).ciphertext.length, MAX_CREDENTIAL_BYTES);
  assert.equal(parseCredentialEnvelope(maximum).generation, 0xffffffff);
  for (const generation of [-1, 1.5, 0x100000000, Number.MAX_SAFE_INTEGER]) {
    assert.throws(() => encryptTestCredential({ generation }), {
      code: 'GENERATION_INVALID',
    });
  }
});

test('requires expected metadata when decrypting and rejects context mismatches', () => {
  const envelope = encryptTestCredential();
  assert.throws(() => decryptCredential({ key: TEST_KEY, envelope }), {
    code: 'RECORD_TYPE_INVALID',
  });
  assert.throws(() => decryptWithExpectedContext(envelope, {
    expectedGeneration: TEST_CONTEXT.generation + 1,
  }), { code: 'ENVELOPE_CONTEXT_MISMATCH' });
});

test('uses a fresh nonce for independent encryptions', () => {
  const nonces = new Set();
  for (let index = 0; index < 32; index += 1) {
    nonces.add(parseCredentialEnvelope(encryptTestCredential()).nonce.toString('hex'));
  }
  assert.equal(nonces.size, 32);
});
