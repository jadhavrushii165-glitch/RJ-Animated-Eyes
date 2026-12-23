import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { CREDENTIAL_RECORD_TYPES } from './credential-format.js';
import {
  serializeCredentialConfirmationMessage,
  verifyCredentialConfirmation,
} from './credential-confirmation.js';

import {
  beginCredentialRotation,
  commitCredentialRotation,
  confirmCredentialRotation,
  createCredentialRotationState,
  generateDeviceUuid,
  getCredentialConfirmationContext,
  parseCredentialRecord,
  parseIdentityRecord,
  recoverCredentialRotation,
  serializeCredentialRecord,
  serializeIdentityRecord,
  serializeP256PublicKey,
  validateP256PublicKey,
  verifyCredentialRotation,
  withVerifiedEncryptedStorage,
} from './identity-storage.js';

const TEST_SERVER_KEY_ID = 0x30303030;
const TEST_SERVER_KEYS = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const TRUSTED_SERVER_KEYS = new Map([[TEST_SERVER_KEY_ID, TEST_SERVER_KEYS.publicKey]]);

function testPublicKey() {
  const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = pair.publicKey.export({ format: 'der', type: 'spki' });
  return Buffer.from(spki.subarray(-65));
}

function testCredentialRecord(slotId, generation, requestId = randomUUID(), recordType = CREDENTIAL_RECORD_TYPES.WIFI_CREDENTIALS) {
  return serializeCredentialRecord({
    slotId,
    recordType,
    generation,
    requestId,
    keyId: 7,
    nonce: Buffer.alloc(12, generation),
    ciphertext: Buffer.from([0xa3, 0x17, generation & 0xff]),
    tag: Buffer.alloc(16, 0x5c),
  });
}

function initialRotation() {
  const active = testCredentialRecord('A', 1);
  return {
    state: createCredentialRotationState('A', active, { deviceUuid: randomUUID() }),
    active,
  };
}

function nextRotation(state) {
  const active = parseCredentialRecord(state.slots[state.activeSlot]);
  const record = testCredentialRecord(
    state.activeSlot === 'A' ? 'B' : 'A',
    active.generation + 1,
  );
  return { record, requestId: parseCredentialRecord(record).requestId };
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

function signedConfirmation(context, overrides = {}) {
  const fields = {
    ...context,
    ...overrides,
    serverKeyId: TEST_SERVER_KEY_ID,
  };
  return {
    version: 1,
    serverKeyId: TEST_SERVER_KEY_ID,
    signature: sign(
      'sha256',
      serializeCredentialConfirmationMessage(fields),
      TEST_SERVER_KEYS.privateKey,
    ),
  };
}

function verifiedConfirmation(context, evidence = signedConfirmation(context)) {
  return verifyCredentialConfirmation({
    evidence,
    trustedServerKeys: TRUSTED_SERVER_KEYS,
    expected: context,
  });
}

function confirmRotation(state, requestId, evidence) {
  const context = getCredentialConfirmationContext(state, requestId);
  return confirmCredentialRotation(
    state,
    requestId,
    verifiedConfirmation(context, evidence),
  );
}

test('serializes valid raw and uncompressed P-256 public keys canonically', () => {
  const sec1 = testPublicKey();
  const fromSec1 = serializeP256PublicKey(sec1);
  const fromCoordinates = serializeP256PublicKey(sec1.subarray(1));

  assert.equal(fromSec1.length, 65);
  assert.equal(fromSec1[0], 0x04);
  assert.deepEqual(fromCoordinates, fromSec1);
  assert.equal(validateP256PublicKey(fromSec1), true);
  assert.equal(validateP256PublicKey(fromSec1.subarray(1)), true);
});

test('rejects malformed, compressed, and off-curve P-256 public-key encodings', () => {
  const valid = testPublicKey();
  const offCurve = Buffer.concat([Buffer.from([0x04]), Buffer.alloc(64)]);

  assert.equal(validateP256PublicKey(Buffer.concat([Buffer.from([0x02]), valid.subarray(1, 33)])), false);
  assert.equal(validateP256PublicKey(offCurve), false);
  assert.equal(validateP256PublicKey(valid.subarray(0, 64)), false);
  assert.throws(() => serializeP256PublicKey(valid.subarray(0, 63)), {
    code: 'PUBLIC_KEY_ENCODING_INVALID',
  });
  assert.throws(() => serializeP256PublicKey(offCurve), {
    code: 'PUBLIC_KEY_POINT_INVALID',
  });
});

test('generates unique UUIDv4 values and round-trips the permanent identity record', () => {
  const ids = new Set(Array.from({ length: 256 }, () => generateDeviceUuid()));
  assert.equal(ids.size, 256);
  for (const id of ids) {
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  }

  const deviceUuid = generateDeviceUuid();
  const publicKey = testPublicKey();
  const parsed = parseIdentityRecord(serializeIdentityRecord({ deviceUuid, publicKey }));
  assert.equal(parsed.deviceUuid, deviceUuid);
  assert.deepEqual(parsed.publicKey, publicKey);
});

test('rejects invalid UUIDs in identity records', () => {
  assert.throws(() => serializeIdentityRecord({
    deviceUuid: 'not-a-uuid',
    publicKey: testPublicKey(),
  }), { code: 'IDENTITY_UUID_INVALID' });
  assert.throws(() => serializeIdentityRecord({
    deviceUuid: 'aaaaaaaa-aaaa-1aaa-8aaa-aaaaaaaaaaaa',
    publicKey: testPublicKey(),
  }), { code: 'IDENTITY_UUID_INVALID' });
});

test('rejects corrupted, truncated, and unsupported identity records', () => {
  const record = serializeIdentityRecord({
    deviceUuid: generateDeviceUuid(),
    publicKey: testPublicKey(),
  });
  const corrupted = Buffer.from(record);
  corrupted[23] ^= 0x01;
  const unsupported = Buffer.from(record);
  unsupported[4] = 3;

  assert.throws(() => parseIdentityRecord(corrupted), {
    code: 'IDENTITY_CHECKSUM_INVALID',
  });
  assert.throws(() => parseIdentityRecord(record.subarray(0, record.length - 1)), {
    code: 'IDENTITY_LENGTH_INVALID',
  });
  assert.throws(() => parseIdentityRecord(unsupported), {
    code: 'IDENTITY_VERSION_UNSUPPORTED',
  });
});

test('serializes and validates a versioned opaque credential envelope', () => {
  const encoded = testCredentialRecord('B', 2);
  const parsed = parseCredentialRecord(encoded);

  assert.equal(parsed.version, 2);
  assert.equal(parsed.slotId, 'B');
  assert.equal(parsed.algorithm, 'AES-256-GCM');
  assert.equal(parsed.recordType, CREDENTIAL_RECORD_TYPES.WIFI_CREDENTIALS);
  assert.equal(parsed.generation, 2);
  assert.equal(parsed.nonce.length, 12);
  assert.equal(parsed.ciphertext.length, 3);
  assert.equal(parsed.tag.length, 16);
});

test('rejects corrupted, truncated, unsupported, or malformed credential records', () => {
  const record = testCredentialRecord('B', 2);
  const corrupted = Buffer.from(record);
  corrupted[46] ^= 0x01;
  const unsupported = Buffer.from(record);
  unsupported[4] = 3;
  refreshChecksum(unsupported);
  const legacyVersion = Buffer.from(record);
  legacyVersion[4] = 1;
  refreshChecksum(legacyVersion);

  assert.throws(() => parseCredentialRecord(corrupted), {
    code: 'CREDENTIAL_CHECKSUM_INVALID',
  });
  assert.throws(() => parseCredentialRecord(record.subarray(0, record.length - 1)), {
    code: 'CREDENTIAL_LENGTH_INVALID',
  });
  assert.throws(() => parseCredentialRecord(unsupported), {
    code: 'CREDENTIAL_VERSION_UNSUPPORTED',
  });
  assert.throws(() => parseCredentialRecord(legacyVersion), {
    code: 'CREDENTIAL_VERSION_UNSUPPORTED',
  });
  assert.throws(() => serializeCredentialRecord({
    slotId: 'A',
    recordType: CREDENTIAL_RECORD_TYPES.WIFI_CREDENTIALS,
    generation: 1,
    requestId: randomUUID(),
    keyId: 1,
    nonce: Buffer.alloc(11),
    ciphertext: Buffer.from([0x44]),
    tag: Buffer.alloc(16),
  }), { code: 'CREDENTIAL_ENVELOPE_INVALID' });
});

test('shows wrapper metadata is only CRC-checked, not cryptographically authenticated', () => {
  const original = testCredentialRecord('B', 2);
  const cases = [
    {
      name: 'slot',
      mutate: (record) => { record[5] = 0; },
      verify: (parsed) => parsed.slotId === 'A',
    },
    {
      name: 'generation',
      mutate: (record) => { record.writeUInt32LE(3, 8); },
      verify: (parsed) => parsed.generation === 3,
    },
    {
      name: 'record type',
      mutate: (record) => { record[7] = CREDENTIAL_RECORD_TYPES.DEVICE_CREDENTIALS; },
      verify: (parsed) => parsed.recordType === CREDENTIAL_RECORD_TYPES.DEVICE_CREDENTIALS,
    },
    {
      name: 'request ID',
      mutate: (record) => { record[12] ^= 0x01; },
      verify: (parsed, originalParsed) => parsed.requestId !== originalParsed.requestId,
    },
    {
      name: 'key ID',
      mutate: (record) => { record.writeUInt32LE(8, 28); },
      verify: (parsed) => parsed.keyId === 8,
    },
  ];
  const originalParsed = parseCredentialRecord(original);

  for (const metadataCase of cases) {
    const changed = Buffer.from(original);
    metadataCase.mutate(changed);
    refreshChecksum(changed);
    assert.equal(metadataCase.verify(parseCredentialRecord(changed), originalParsed), true, metadataCase.name);
  }
});

test('rotation checks slot and generation shape but accepts unauthenticated request and key IDs', () => {
  const { state } = initialRotation();
  const validNext = nextRotation(state);
  const changedSlot = Buffer.from(validNext.record);
  changedSlot[5] = 0;
  refreshChecksum(changedSlot);
  const changedGeneration = Buffer.from(validNext.record);
  changedGeneration.writeUInt32LE(3, 8);
  refreshChecksum(changedGeneration);

  assert.throws(() => beginCredentialRotation(state, changedSlot), {
    code: 'ROTATION_RECORD_INVALID',
  });
  assert.throws(() => beginCredentialRotation(state, changedGeneration), {
    code: 'ROTATION_RECORD_INVALID',
  });

  const changedRequestId = Buffer.from(validNext.record);
  changedRequestId[12] ^= 0x01;
  refreshChecksum(changedRequestId);
  const changedKeyId = Buffer.from(validNext.record);
  changedKeyId.writeUInt32LE(8, 28);
  refreshChecksum(changedKeyId);
  assert.equal(beginCredentialRotation(state, changedRequestId).pending.stage, 'staged');
  assert.equal(beginCredentialRotation(state, changedKeyId).pending.stage, 'staged');
});

test('keeps old credentials active until the new credential is confirmed', () => {
  const { state, active } = initialRotation();
  const next = nextRotation(state);
  const staged = beginCredentialRotation(state, next.record);
  const verified = verifyCredentialRotation(staged, next.requestId, next.record);

  assert.equal(staged.activeSlot, 'A');
  assert.deepEqual(staged.slots.A, active);
  assert.equal(verified.activeSlot, 'A');
  assert.throws(() => confirmCredentialRotation(verified, next.requestId, true), {
    code: 'ROTATION_CONFIRMATION_INVALID',
  });
  assert.equal(verified.activeSlot, 'A');
  assert.throws(() => commitCredentialRotation(verified, next.requestId), {
    code: 'ROTATION_NOT_CONFIRMED',
  });

  const confirmed = confirmRotation(verified, next.requestId);
  assert.equal(confirmed.activeSlot, 'A');
  assert.equal(commitCredentialRotation(confirmed, next.requestId).activeSlot, 'B');
});

test('recovers power loss at each rotation stage without activating unconfirmed credentials', () => {
  const { state } = initialRotation();
  const next = nextRotation(state);
  const staged = beginCredentialRotation(state, next.record);
  const verified = verifyCredentialRotation(staged, next.requestId, next.record);
  const confirmationContext = getCredentialConfirmationContext(verified, next.requestId);
  const evidence = signedConfirmation(confirmationContext);
  const confirmed = confirmRotation(verified, next.requestId, evidence);
  const committed = commitCredentialRotation(confirmed, next.requestId);

  assert.equal(recoverCredentialRotation(state).activeSlot, 'A');
  assert.equal(recoverCredentialRotation(staged).activeSlot, 'A');
  assert.equal(recoverCredentialRotation(verified).activeSlot, 'A');
  const recoveredConfirmed = recoverCredentialRotation(confirmed);
  assert.equal(recoveredConfirmed.activeSlot, 'A');
  assert.equal(recoveredConfirmed.pending.stage, 'verified');
  assert.equal(recoverCredentialRotation(committed, {
    trustedServerKeys: TRUSTED_SERVER_KEYS,
  }).activeSlot, 'B');
  const recoveredContext = getCredentialConfirmationContext(recoveredConfirmed, next.requestId);
  const recoveredReceipt = verifiedConfirmation(recoveredContext, evidence);
  const revalidated = confirmCredentialRotation(
    recoveredConfirmed,
    next.requestId,
    recoveredReceipt,
  );
  assert.equal(commitCredentialRotation(revalidated, next.requestId).activeSlot, 'B');
});

test('requires confirmation again after recovery of a possibly forged confirmation marker', () => {
  const { state } = initialRotation();
  const next = nextRotation(state);
  const staged = beginCredentialRotation(state, next.record);
  const verified = verifyCredentialRotation(staged, next.requestId, next.record);
  verified.pending.stage = 'confirmed';
  const forgedConfirmed = verified;
  assert.throws(() => commitCredentialRotation(forgedConfirmed, next.requestId), {
    code: 'ROTATION_NOT_CONFIRMED',
  });
  const recovered = recoverCredentialRotation(forgedConfirmed);

  assert.equal(recovered.activeSlot, 'A');
  assert.equal(recovered.pending.stage, 'verified');
  assert.throws(() => commitCredentialRotation(recovered, next.requestId), {
    code: 'ROTATION_NOT_CONFIRMED',
  });
  const revalidated = confirmRotation(recovered, next.requestId);
  assert.equal(commitCredentialRotation(revalidated, next.requestId).activeSlot, 'B');
});

test('rejects confirmation snapshots modified after the confirmation transition', () => {
  const { state } = initialRotation();
  const next = nextRotation(state);
  const staged = beginCredentialRotation(state, next.record);
  const verified = verifyCredentialRotation(staged, next.requestId, next.record);
  const confirmed = confirmRotation(verified, next.requestId);

  for (const record of [confirmed.slots.B, confirmed.pending.record]) {
    record[28] ^= 0x01;
    refreshChecksum(record);
  }
  assert.throws(() => commitCredentialRotation(confirmed, next.requestId), {
    code: 'ROTATION_NOT_CONFIRMED',
  });
  assert.equal(confirmed.activeSlot, 'A');
});

test('rejects replayed confirmation receipts for another rotation context', () => {
  const first = initialRotation();
  const firstNext = nextRotation(first.state);
  const firstVerified = verifyCredentialRotation(
    beginCredentialRotation(first.state, firstNext.record),
    firstNext.requestId,
    firstNext.record,
  );
  const firstContext = getCredentialConfirmationContext(firstVerified, firstNext.requestId);
  const receipt = verifiedConfirmation(firstContext);

  const second = initialRotation();
  const secondNext = nextRotation(second.state);
  const secondVerified = verifyCredentialRotation(
    beginCredentialRotation(second.state, secondNext.record),
    secondNext.requestId,
    secondNext.record,
  );
  assert.throws(() => confirmCredentialRotation(
    secondVerified,
    secondNext.requestId,
    receipt,
  ), { code: 'ROTATION_CONFIRMATION_INVALID' });
});

test('fails closed on forged active-slot snapshots or missing/tampered durable evidence', () => {
  const { state } = initialRotation();
  const next = nextRotation(state);
  const staged = beginCredentialRotation(state, next.record);
  const verified = verifyCredentialRotation(staged, next.requestId, next.record);
  const confirmed = confirmRotation(verified, next.requestId);
  const committed = commitCredentialRotation(confirmed, next.requestId);

  const forgedActive = {
    ...staged,
    activeSlot: 'B',
    pending: null,
    lastCommittedRequestId: null,
    activeConfirmationEvidence: null,
  };
  assert.throws(() => recoverCredentialRotation(forgedActive), {
    code: 'ROTATION_ACTIVE_UNTRUSTED',
  });
  assert.throws(() => recoverCredentialRotation({
    ...committed,
    activeConfirmationEvidence: null,
  }), { code: 'ROTATION_ACTIVE_UNTRUSTED' });

  const tamperedEvidence = {
    ...committed.activeConfirmationEvidence,
    evidence: {
      ...committed.activeConfirmationEvidence.evidence,
      signature: Buffer.from(committed.activeConfirmationEvidence.evidence.signature),
    },
  };
  tamperedEvidence.evidence.signature[0] ^= 0x01;
  assert.throws(() => recoverCredentialRotation({
    ...committed,
    activeConfirmationEvidence: tamperedEvidence,
  }, { trustedServerKeys: TRUSTED_SERVER_KEYS }), {
    code: 'ROTATION_ACTIVE_CONFIRMATION_INVALID',
  });
});

test('discards partial inactive-slot writes while preserving the active credential', () => {
  const { state, active } = initialRotation();
  const next = nextRotation(state);
  const missingSlotWrite = beginCredentialRotation(state, next.record);
  missingSlotWrite.slots.B = undefined;
  const interrupted = beginCredentialRotation(state, next.record);
  interrupted.slots.B = interrupted.slots.B.subarray(0, interrupted.slots.B.length - 2);
  const recoveries = [missingSlotWrite, interrupted].map(recoverCredentialRotation);

  for (const recovered of recoveries) {
    assert.equal(recovered.activeSlot, 'A');
    assert.deepEqual(recovered.slots.A, active);
    assert.equal(recovered.slots.B, null);
    assert.equal(recovered.pending, null);
  }
});

test('ignores a completed inactive-slot write if power fails before the pending marker', () => {
  const { state, active } = initialRotation();
  const next = nextRotation(state);
  state.slots.B = next.record;
  const writeCompleted = state;
  const recovered = recoverCredentialRotation(writeCompleted);

  assert.equal(recovered.activeSlot, 'A');
  assert.deepEqual(recovered.slots.A, active);
  assert.equal(recovered.pending, null);
});

test('makes repeated rotation requests idempotent and resumes incomplete requests safely', () => {
  const { state } = initialRotation();
  const next = nextRotation(state);
  const staged = beginCredentialRotation(state, next.record);

  assert.deepEqual(beginCredentialRotation(staged, next.record), staged);
  const conflicting = Buffer.from(next.record);
  conflicting[32] ^= 0x01;
  refreshChecksum(conflicting);
  assert.throws(() => beginCredentialRotation(staged, conflicting), {
    code: 'ROTATION_CONFLICT',
  });

  const recovered = recoverCredentialRotation(staged);
  assert.equal(recovered.activeSlot, 'A');
  const retried = beginCredentialRotation(recovered, next.record);
  const verified = verifyCredentialRotation(retried, next.requestId, next.record);
  const confirmed = confirmRotation(verified, next.requestId);
  const committed = commitCredentialRotation(confirmed, next.requestId);
  assert.deepEqual(commitCredentialRotation(committed, next.requestId), committed);
});

test('requires exact staged readback and recovers malformed pending metadata safely', () => {
  const { state } = initialRotation();
  const next = nextRotation(state);
  const staged = beginCredentialRotation(state, next.record);
  const alteredReadback = Buffer.from(next.record);
  alteredReadback[46] ^= 0x01;

  assert.throws(() => verifyCredentialRotation(staged, next.requestId, alteredReadback), {
    code: 'ROTATION_READBACK_MISMATCH',
  });
  const inconsistentActiveSlot = {
    ...staged,
    activeSlot: 'B',
  };
  assert.throws(() => recoverCredentialRotation(inconsistentActiveSlot), {
    code: 'ROTATION_STATE_INVALID',
  });
  assert.equal(inconsistentActiveSlot.activeSlot, 'B');
});

test('fails closed when verified encrypted storage is unavailable or unknown', () => {
  let accesses = 0;
  const plaintextFallback = { read: () => { accesses += 1; } };
  const operation = () => { accesses += 1; };

  assert.deepEqual(withVerifiedEncryptedStorage({
    encryptedStorage: { securityState: 'unavailable' },
    operation,
    plaintextFallback,
  }), { status: 'unavailable', reason: 'encrypted-storage-not-verified' });
  assert.deepEqual(withVerifiedEncryptedStorage({
    encryptedStorage: { securityState: 'unknown' },
    operation,
    plaintextFallback,
  }), { status: 'unavailable', reason: 'encrypted-storage-not-verified' });
  assert.equal(accesses, 0);
});

test('runs a credential operation only through explicitly verified encrypted storage', () => {
  const adapter = { securityState: 'verified-encrypted-ready' };
  const result = withVerifiedEncryptedStorage({
    encryptedStorage: adapter,
    operation: (storage) => storage === adapter ? 'mock-result' : 'wrong-adapter',
  });

  assert.deepEqual(result, { status: 'ok', value: 'mock-result' });
});
