import { createHash, ECDH, randomBytes, randomUUID } from 'node:crypto';
import { MAX_CREDENTIAL_BYTES, normalizeRecordType } from './credential-format.js';
import {
  getVerifiedCredentialConfirmationEvidence,
  isVerifiedCredentialConfirmation,
  verifyCredentialConfirmation,
} from './credential-confirmation.js';

const IDENTITY_MAGIC = Buffer.from('RJID');
const IDENTITY_VERSION = 1;
const IDENTITY_LENGTH = 4 + 1 + 16 + 65 + 4;
const CREDENTIAL_MAGIC = Buffer.from('RJCR');
const CREDENTIAL_VERSION = 2;
const CREDENTIAL_ALGORITHM_AES_256_GCM = 1;
const CREDENTIAL_HEADER_LENGTH = 46;
const CREDENTIAL_TAG_LENGTH = 16;
const CHECKSUM_LENGTH = 4;
const confirmedRotationSnapshots = new WeakMap();
const trustedInitialRotationSnapshots = new WeakMap();
const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function toBuffer(value, code, label) {
  if (!Buffer.isBuffer(value) && !(value instanceof Uint8Array)) {
    fail(code, `${label} must be a byte array`);
  }
  return Buffer.from(value);
}

function uuidToBytes(value, code, label) {
  if (typeof value !== 'string' || !UUID_V4_PATTERN.test(value)) {
    fail(code, `${label} must be a UUIDv4`);
  }
  return Buffer.from(value.replaceAll('-', ''), 'hex');
}

function uuidFromBytes(value) {
  const hex = value.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function appendChecksum(bytes) {
  const result = Buffer.alloc(bytes.length + CHECKSUM_LENGTH);
  bytes.copy(result);
  result.writeUInt32LE(crc32(bytes), bytes.length);
  return result;
}

function verifyChecksum(bytes, code) {
  const content = bytes.subarray(0, bytes.length - CHECKSUM_LENGTH);
  const actual = bytes.readUInt32LE(bytes.length - CHECKSUM_LENGTH);
  if (actual !== crc32(content)) {
    fail(code, 'Record checksum does not match');
  }
  return content;
}

function normalizePublicKey(value) {
  const bytes = toBuffer(value, 'PUBLIC_KEY_ENCODING_INVALID', 'Public key');
  let point;
  if (bytes.length === 64) {
    point = Buffer.concat([Buffer.from([0x04]), bytes]);
  } else if (bytes.length === 65 && bytes[0] === 0x04) {
    point = bytes;
  } else {
    fail('PUBLIC_KEY_ENCODING_INVALID', 'Expected 64-byte X||Y or 65-byte uncompressed SEC1');
  }

  try {
    return Buffer.from(ECDH.convertKey(point, 'prime256v1', undefined, undefined, 'uncompressed'));
  } catch {
    fail('PUBLIC_KEY_POINT_INVALID', 'Public key is not a valid P-256 point');
  }
}

export function serializeP256PublicKey(value) {
  return normalizePublicKey(value);
}

export function validateP256PublicKey(value) {
  try {
    normalizePublicKey(value);
    return true;
  } catch {
    return false;
  }
}

export function generateDeviceUuid() {
  return randomUUID();
}

export function serializeIdentityRecord({ deviceUuid, publicKey }) {
  const uuidBytes = uuidToBytes(deviceUuid, 'IDENTITY_UUID_INVALID', 'Device UUID');
  const canonicalPoint = normalizePublicKey(publicKey);
  const body = Buffer.alloc(IDENTITY_LENGTH - CHECKSUM_LENGTH);
  IDENTITY_MAGIC.copy(body, 0);
  body.writeUInt8(IDENTITY_VERSION, 4);
  uuidBytes.copy(body, 5);
  canonicalPoint.copy(body, 21);
  return appendChecksum(body);
}

export function parseIdentityRecord(value) {
  const bytes = toBuffer(value, 'IDENTITY_RECORD_INVALID', 'Identity record');
  if (bytes.length !== IDENTITY_LENGTH) {
    fail('IDENTITY_LENGTH_INVALID', 'Identity record has an invalid length');
  }
  if (!bytes.subarray(0, 4).equals(IDENTITY_MAGIC)) {
    fail('IDENTITY_MAGIC_INVALID', 'Identity record magic is invalid');
  }
  if (bytes.readUInt8(4) !== IDENTITY_VERSION) {
    fail('IDENTITY_VERSION_UNSUPPORTED', 'Identity record version is unsupported');
  }
  const body = verifyChecksum(bytes, 'IDENTITY_CHECKSUM_INVALID');
  const uuidBytes = body.subarray(5, 21);
  const deviceUuid = uuidFromBytes(uuidBytes);
  uuidToBytes(deviceUuid, 'IDENTITY_UUID_INVALID', 'Device UUID');
  const publicKey = normalizePublicKey(body.subarray(21, 86));
  return { version: IDENTITY_VERSION, deviceUuid, publicKey };
}

function validateCredentialFields(record) {
  if (!record || typeof record !== 'object') {
    fail('CREDENTIAL_RECORD_INVALID', 'Credential record must be an object');
  }
  if (record.slotId !== 'A' && record.slotId !== 'B') {
    fail('CREDENTIAL_SLOT_INVALID', 'Credential slot must be A or B');
  }
  const recordType = normalizeRecordType(record.recordType);
  if (!Number.isInteger(record.generation) || record.generation < 1 || record.generation > 0xffffffff) {
    fail('CREDENTIAL_GENERATION_INVALID', 'Credential generation is invalid');
  }
  const requestId = uuidToBytes(record.requestId, 'CREDENTIAL_REQUEST_ID_INVALID', 'Request ID');
  if (!Number.isInteger(record.keyId) || record.keyId < 0 || record.keyId > 0xffffffff) {
    fail('CREDENTIAL_KEY_ID_INVALID', 'Credential key ID is invalid');
  }
  const nonce = toBuffer(record.nonce, 'CREDENTIAL_NONCE_INVALID', 'Credential nonce');
  const ciphertext = toBuffer(record.ciphertext, 'CREDENTIAL_CIPHERTEXT_INVALID', 'Credential ciphertext');
  const tag = toBuffer(record.tag, 'CREDENTIAL_TAG_INVALID', 'Credential tag');
  if (nonce.length !== 12 || tag.length !== CREDENTIAL_TAG_LENGTH ||
      ciphertext.length < 1 || ciphertext.length > MAX_CREDENTIAL_BYTES) {
    fail('CREDENTIAL_ENVELOPE_INVALID', 'Credential envelope lengths are invalid');
  }
  return { recordType, requestId, nonce, ciphertext, tag };
}

export function serializeCredentialRecord(record) {
  const { recordType, requestId, nonce, ciphertext, tag } = validateCredentialFields(record);
  const body = Buffer.alloc(CREDENTIAL_HEADER_LENGTH + ciphertext.length + tag.length);
  CREDENTIAL_MAGIC.copy(body, 0);
  body.writeUInt8(CREDENTIAL_VERSION, 4);
  body.writeUInt8(record.slotId === 'A' ? 0 : 1, 5);
  body.writeUInt8(CREDENTIAL_ALGORITHM_AES_256_GCM, 6);
  body.writeUInt8(recordType, 7);
  body.writeUInt32LE(record.generation, 8);
  requestId.copy(body, 12);
  body.writeUInt32LE(record.keyId, 28);
  nonce.copy(body, 32);
  body.writeUInt16LE(ciphertext.length, 44);
  ciphertext.copy(body, CREDENTIAL_HEADER_LENGTH);
  tag.copy(body, CREDENTIAL_HEADER_LENGTH + ciphertext.length);
  return appendChecksum(body);
}

export function parseCredentialRecord(value) {
  const bytes = toBuffer(value, 'CREDENTIAL_RECORD_INVALID', 'Credential record');
  if (bytes.length < CREDENTIAL_HEADER_LENGTH + 1 + CREDENTIAL_TAG_LENGTH + CHECKSUM_LENGTH) {
    fail('CREDENTIAL_LENGTH_INVALID', 'Credential record is truncated');
  }
  if (!bytes.subarray(0, 4).equals(CREDENTIAL_MAGIC)) {
    fail('CREDENTIAL_MAGIC_INVALID', 'Credential record magic is invalid');
  }
  if (bytes.readUInt8(4) !== CREDENTIAL_VERSION) {
    fail('CREDENTIAL_VERSION_UNSUPPORTED', 'Credential record version is unsupported');
  }
  const slot = bytes.readUInt8(5);
  if (slot !== 0 && slot !== 1) {
    fail('CREDENTIAL_SLOT_INVALID', 'Credential slot is invalid');
  }
  if (bytes.readUInt8(6) !== CREDENTIAL_ALGORITHM_AES_256_GCM) {
    fail('CREDENTIAL_ALGORITHM_UNSUPPORTED', 'Credential envelope algorithm is unsupported');
  }
  const recordType = normalizeRecordType(bytes.readUInt8(7));
  const ciphertextLength = bytes.readUInt16LE(44);
  const expectedLength = CREDENTIAL_HEADER_LENGTH + ciphertextLength +
    CREDENTIAL_TAG_LENGTH + CHECKSUM_LENGTH;
  if (ciphertextLength < 1 || ciphertextLength > MAX_CREDENTIAL_BYTES ||
      bytes.length !== expectedLength) {
    fail('CREDENTIAL_LENGTH_INVALID', 'Credential record length does not match its header');
  }
  const body = verifyChecksum(bytes, 'CREDENTIAL_CHECKSUM_INVALID');
  const requestId = uuidFromBytes(body.subarray(12, 28));
  uuidToBytes(requestId, 'CREDENTIAL_REQUEST_ID_INVALID', 'Request ID');
  const generation = body.readUInt32LE(8);
  if (generation === 0) {
    fail('CREDENTIAL_GENERATION_INVALID', 'Credential generation is invalid');
  }
  return {
    version: CREDENTIAL_VERSION,
    slotId: slot === 0 ? 'A' : 'B',
    algorithm: 'AES-256-GCM',
    recordType,
    generation,
    requestId,
    keyId: body.readUInt32LE(28),
    nonce: Buffer.from(body.subarray(32, 44)),
    ciphertext: Buffer.from(body.subarray(CREDENTIAL_HEADER_LENGTH, CREDENTIAL_HEADER_LENGTH + ciphertextLength)),
    tag: Buffer.from(body.subarray(CREDENTIAL_HEADER_LENGTH + ciphertextLength)),
  };
}

function copyState(state) {
  const pending = state.pending;
  const copySlot = (value) => Buffer.isBuffer(value) ? Buffer.from(value) : value;
  const activeEvidence = state.activeConfirmationEvidence;
  const copy = {
    activeSlot: state.activeSlot,
    deviceUuid: state.deviceUuid,
    slots: {
      A: copySlot(state.slots.A),
      B: copySlot(state.slots.B),
    },
    pending: pending === null ? null : pending && typeof pending === 'object'
      ? {
        slotId: pending.slotId,
        requestId: pending.requestId,
        stage: pending.stage,
        challenge: Buffer.isBuffer(pending.challenge) ? Buffer.from(pending.challenge) : pending.challenge,
        record: Buffer.isBuffer(pending.record) ? Buffer.from(pending.record) : pending.record,
      }
      : pending,
    activeConfirmationEvidence: activeEvidence === null
      ? null
      : activeEvidence && typeof activeEvidence === 'object'
        ? {
          challenge: copySlot(activeEvidence.challenge),
          evidence: activeEvidence.evidence && typeof activeEvidence.evidence === 'object'
            ? {
              version: activeEvidence.evidence.version,
              serverKeyId: activeEvidence.evidence.serverKeyId,
              signature: copySlot(activeEvidence.evidence.signature),
            }
            : activeEvidence.evidence,
        }
        : activeEvidence,
    lastCommittedRequestId: state.lastCommittedRequestId,
  };
  const trustedInitial = trustedInitialRotationSnapshots.get(state);
  if (trustedInitial) trustedInitialRotationSnapshots.set(copy, trustedInitial);
  return copy;
}

function activeRecord(state) {
  if (!state || (state.activeSlot !== 'A' && state.activeSlot !== 'B') ||
      !state.slots || !Buffer.isBuffer(state.slots[state.activeSlot])) {
    fail('ROTATION_STATE_INVALID', 'Active credential slot is invalid');
  }
  const record = parseCredentialRecord(state.slots[state.activeSlot]);
  if (record.slotId !== state.activeSlot) {
    fail('ROTATION_STATE_INVALID', 'Active record does not match its slot');
  }
  return record;
}

function validateRotationState(state) {
  uuidToBytes(state?.deviceUuid, 'ROTATION_STATE_INVALID', 'Device UUID');
  const record = activeRecord(state);
  if (!state.slots || !Object.hasOwn(state.slots, 'A') || !Object.hasOwn(state.slots, 'B')) {
    fail('ROTATION_STATE_INVALID', 'Credential slots are invalid');
  }
  if (state.lastCommittedRequestId !== null) {
    uuidToBytes(state.lastCommittedRequestId, 'ROTATION_STATE_INVALID', 'Last committed request ID');
    if (record.requestId !== state.lastCommittedRequestId) {
      fail('ROTATION_STATE_INVALID', 'Active record does not match the last committed request');
    }
  }
  if (state.pending !== null) {
    const pending = state.pending;
    if (!pending || (pending.slotId !== 'A' && pending.slotId !== 'B') ||
        pending.slotId === state.activeSlot ||
        !['staged', 'verified', 'confirmed'].includes(pending.stage) ||
        !Buffer.isBuffer(pending.challenge) || pending.challenge.length !== 32) {
      fail('ROTATION_STATE_INVALID', 'Pending rotation metadata is invalid');
    }
    uuidToBytes(pending.requestId, 'ROTATION_STATE_INVALID', 'Pending request ID');
    const staged = parseCredentialRecord(pending.record);
    if (staged.slotId !== pending.slotId || staged.requestId !== pending.requestId ||
        !Buffer.isBuffer(state.slots[pending.slotId]) ||
        !state.slots[pending.slotId].equals(pending.record)) {
      fail('ROTATION_STATE_INVALID', 'Pending record does not match its slot');
    }
    if (staged.generation !== record.generation + 1) {
      fail('ROTATION_STATE_INVALID', 'Pending generation is not the next generation');
    }
  }
  return record;
}

function otherSlot(slotId) {
  return slotId === 'A' ? 'B' : 'A';
}

function markConfirmedRotation(state, receipt) {
  const snapshot = copyState(state);
  Object.freeze(state.pending);
  Object.freeze(state.slots);
  Object.freeze(state);
  confirmedRotationSnapshots.set(state, { snapshot, receipt });
  return state;
}

function isUnmodifiedConfirmedRotation(state) {
  const confirmed = confirmedRotationSnapshots.get(state);
  const snapshot = confirmed?.snapshot;
  if (!snapshot || state.activeSlot !== snapshot.activeSlot ||
      state.deviceUuid !== snapshot.deviceUuid ||
      state.lastCommittedRequestId !== snapshot.lastCommittedRequestId ||
      !state.pending || !snapshot.pending ||
      state.pending.slotId !== snapshot.pending.slotId ||
      state.pending.requestId !== snapshot.pending.requestId ||
      state.pending.stage !== snapshot.pending.stage ||
      !state.pending.challenge.equals(snapshot.pending.challenge) ||
      !state.pending.record.equals(snapshot.pending.record) ||
      !sameActiveConfirmationEvidence(
        state.activeConfirmationEvidence,
        snapshot.activeConfirmationEvidence,
      )) {
    return false;
  }
  for (const slotId of ['A', 'B']) {
    const current = state.slots[slotId];
    const saved = snapshot.slots[slotId];
    if (current === null ? saved !== null : !Buffer.isBuffer(current) || !current.equals(saved)) {
      return false;
    }
  }
  return true;
}

function sameActiveConfirmationEvidence(left, right) {
  if (left === null || right === null) return left === right;
  return Boolean(left && right &&
    Buffer.isBuffer(left.challenge) &&
    Buffer.isBuffer(right.challenge) &&
    left.challenge.equals(right.challenge) &&
    left.evidence?.version === right.evidence?.version &&
    left.evidence?.serverKeyId === right.evidence?.serverKeyId &&
    Buffer.isBuffer(left.evidence?.signature) &&
    Buffer.isBuffer(right.evidence?.signature) &&
    left.evidence.signature.equals(right.evidence.signature));
}

function matchesTrustedInitialRotation(state) {
  const snapshot = trustedInitialRotationSnapshots.get(state);
  return Boolean(snapshot &&
    state.activeSlot === snapshot.activeSlot &&
    state.deviceUuid === snapshot.deviceUuid &&
    Buffer.isBuffer(state.slots?.[snapshot.activeSlot]) &&
    state.slots[snapshot.activeSlot].equals(snapshot.activeRecord));
}

function commitConfirmedRotation(state, requestId) {
  const confirmed = confirmedRotationSnapshots.get(state);
  if (!confirmed) fail('ROTATION_NOT_CONFIRMED', 'New credentials must be confirmed before activation');
  const next = copyState(state);
  next.activeSlot = next.pending.slotId;
  next.lastCommittedRequestId = requestId;
  next.activeConfirmationEvidence = {
    challenge: Buffer.from(next.pending.challenge),
    evidence: getVerifiedCredentialConfirmationEvidence(confirmed.receipt),
  };
  next.pending = null;
  return next;
}

export function createCredentialRotationState(activeSlot, activeRecordBytes, { deviceUuid } = {}) {
  uuidToBytes(deviceUuid, 'ROTATION_STATE_INVALID', 'Device UUID');
  const active = parseCredentialRecord(activeRecordBytes);
  if (active.slotId !== activeSlot) {
    fail('ROTATION_STATE_INVALID', 'Initial record does not match its active slot');
  }
  const state = {
    activeSlot,
    deviceUuid,
    slots: {
      A: activeSlot === 'A' ? Buffer.from(activeRecordBytes) : null,
      B: activeSlot === 'B' ? Buffer.from(activeRecordBytes) : null,
    },
    pending: null,
    activeConfirmationEvidence: null,
    lastCommittedRequestId: null,
  };
  trustedInitialRotationSnapshots.set(state, {
    activeSlot,
    deviceUuid,
    activeRecord: Buffer.from(activeRecordBytes),
  });
  return state;
}

export function beginCredentialRotation(state, nextRecordBytes) {
  const active = validateRotationState(state);
  const nextRecord = parseCredentialRecord(nextRecordBytes);
  const requestId = nextRecord.requestId;
  if (state.pending !== null) {
    if (state.pending.requestId === requestId && state.pending.record.equals(nextRecordBytes)) {
      return copyState(state);
    }
    fail('ROTATION_CONFLICT', 'A different credential rotation is already pending');
  }
  if (state.lastCommittedRequestId === requestId) {
    const committed = state.slots[state.activeSlot];
    if (committed.equals(nextRecordBytes)) return copyState(state);
    fail('ROTATION_CONFLICT', 'Request ID was already committed with different data');
  }
  const slotId = otherSlot(state.activeSlot);
  if (nextRecord.slotId !== slotId || nextRecord.generation !== active.generation + 1) {
    fail('ROTATION_RECORD_INVALID', 'New record must target the inactive slot and next generation');
  }
  const next = copyState(state);
  next.slots[slotId] = Buffer.from(nextRecordBytes);
  next.pending = {
    slotId,
    requestId,
    stage: 'staged',
    challenge: randomBytes(32),
    record: Buffer.from(nextRecordBytes),
  };
  return next;
}

export function verifyCredentialRotation(state, requestId, readBackBytes) {
  validateRotationState(state);
  const readBack = toBuffer(readBackBytes, 'ROTATION_READBACK_INVALID', 'Readback');
  if (state.pending === null) {
    if (state.lastCommittedRequestId === requestId) return copyState(state);
    fail('ROTATION_NOT_PENDING', 'No matching credential rotation is pending');
  }
  if (state.pending.requestId !== requestId) {
    fail('ROTATION_REQUEST_MISMATCH', 'Request ID does not match the pending rotation');
  }
  if (!state.pending.record.equals(readBack)) {
    fail('ROTATION_READBACK_MISMATCH', 'Staged credential record did not read back identically');
  }
  if (state.pending.stage !== 'staged') return copyState(state);
  const next = copyState(state);
  next.pending.stage = 'verified';
  return next;
}

export function getCredentialConfirmationContext(state, requestId) {
  validateRotationState(state);
  if (state.pending === null || state.pending.requestId !== requestId) {
    fail('ROTATION_NOT_PENDING', 'No matching credential rotation is pending');
  }
  if (!['verified', 'confirmed'].includes(state.pending.stage)) {
    fail('ROTATION_NOT_VERIFIED', 'New credentials must be read back before confirmation');
  }
  const record = parseCredentialRecord(state.pending.record);
  return {
    deviceUuid: state.deviceUuid,
    slotId: state.pending.slotId,
    requestId: state.pending.requestId,
    keyId: record.keyId,
    recordType: record.recordType,
    generation: record.generation,
    challenge: Buffer.from(state.pending.challenge),
    recordDigest: createHash('sha256').update(state.pending.record).digest(),
  };
}

export function confirmCredentialRotation(state, requestId, confirmationReceipt) {
  validateRotationState(state);
  if (state.pending === null || state.pending.requestId !== requestId) {
    if (state.lastCommittedRequestId === requestId) return copyState(state);
    fail('ROTATION_NOT_PENDING', 'No matching credential rotation is pending');
  }
  if (state.pending.stage === 'confirmed' && isUnmodifiedConfirmedRotation(state)) {
    return state;
  }
  if (!['verified', 'confirmed'].includes(state.pending.stage)) {
    fail('ROTATION_NOT_VERIFIED', 'New credentials must be read back before confirmation');
  }
  const confirmationContext = getCredentialConfirmationContext(state, requestId);
  if (!isVerifiedCredentialConfirmation(confirmationReceipt, confirmationContext)) {
    fail('ROTATION_CONFIRMATION_INVALID', 'A valid signed confirmation is required');
  }
  const next = copyState(state);
  next.pending.stage = 'confirmed';
  return markConfirmedRotation(next, confirmationReceipt);
}

export function commitCredentialRotation(state, requestId) {
  validateRotationState(state);
  if (state.pending === null) {
    if (state.lastCommittedRequestId === requestId) return copyState(state);
    fail('ROTATION_NOT_PENDING', 'No matching credential rotation is pending');
  }
  if (state.pending.requestId !== requestId) {
    fail('ROTATION_REQUEST_MISMATCH', 'Request ID does not match the pending rotation');
  }
  if (state.pending.stage !== 'confirmed' || !isUnmodifiedConfirmedRotation(state)) {
    fail('ROTATION_NOT_CONFIRMED', 'New credentials must be confirmed before activation');
  }
  return commitConfirmedRotation(state, requestId);
}

export function recoverCredentialRotation(state, { trustedServerKeys } = {}) {
  uuidToBytes(state?.deviceUuid, 'ROTATION_STATE_INVALID', 'Device UUID');
  const active = activeRecord(state);
  if (state.pending && state.pending.slotId === state.activeSlot) {
    fail('ROTATION_STATE_INVALID', 'Pending candidate cannot already be the active slot');
  }
  if (state.activeConfirmationEvidence !== null) {
    try {
      const activeEvidence = state.activeConfirmationEvidence;
      if (!activeEvidence || !Buffer.isBuffer(activeEvidence.challenge) ||
          activeEvidence.challenge.length !== 32) {
        fail('ROTATION_ACTIVE_CONFIRMATION_INVALID', 'Active confirmation evidence is malformed');
      }
      const receipt = verifyCredentialConfirmation({
        evidence: activeEvidence.evidence,
        trustedServerKeys,
        expected: {
          deviceUuid: state.deviceUuid,
          slotId: state.activeSlot,
          requestId: active.requestId,
          keyId: active.keyId,
          recordType: active.recordType,
          generation: active.generation,
          challenge: activeEvidence.challenge,
          recordDigest: createHash('sha256').update(state.slots[state.activeSlot]).digest(),
        },
      });
      if (!receipt) fail('ROTATION_ACTIVE_CONFIRMATION_INVALID', 'Active confirmation is invalid');
    } catch {
      fail('ROTATION_ACTIVE_CONFIRMATION_INVALID', 'Active credential confirmation is not trusted');
    }
  } else if (!matchesTrustedInitialRotation(state)) {
    fail('ROTATION_ACTIVE_UNTRUSTED', 'Active credential has no trusted confirmation evidence');
  }
  if (state.lastCommittedRequestId !== null) {
    uuidToBytes(state.lastCommittedRequestId, 'ROTATION_STATE_INVALID', 'Last committed request ID');
    if (active.requestId !== state.lastCommittedRequestId) {
      fail('ROTATION_STATE_INVALID', 'Active record does not match the last committed request');
    }
  }
  const next = copyState(state);
  if (state.pending === null) return next;

  const pending = state.pending;
  let isRecoverable = pending &&
    (pending.slotId === 'A' || pending.slotId === 'B') &&
    pending.slotId !== state.activeSlot &&
    ['staged', 'verified', 'confirmed'].includes(pending.stage) &&
    typeof pending.requestId === 'string' &&
    Buffer.isBuffer(pending.challenge) &&
    pending.challenge.length === 32 &&
    Buffer.isBuffer(pending.record) &&
    Buffer.isBuffer(state.slots[pending.slotId]);

  if (isRecoverable) {
    try {
      const record = parseCredentialRecord(pending.record);
      isRecoverable = record.slotId === pending.slotId &&
        record.requestId === pending.requestId &&
        record.generation === active.generation + 1 &&
        state.slots[pending.slotId].equals(pending.record);
    } catch {
      isRecoverable = false;
    }
  }

  if (!isRecoverable) {
    next.slots[otherSlot(state.activeSlot)] = null;
    next.pending = null;
    return next;
  }

  if (pending.stage === 'confirmed') {
    next.pending.stage = 'verified';
    return next;
  }
  next.slots[pending.slotId] = null;
  next.pending = null;
  return next;
}

export function withVerifiedEncryptedStorage({ encryptedStorage, operation }) {
  if (!encryptedStorage || encryptedStorage.securityState !== 'verified-encrypted-ready') {
    return { status: 'unavailable', reason: 'encrypted-storage-not-verified' };
  }
  if (typeof operation !== 'function') {
    fail('STORAGE_OPERATION_INVALID', 'Storage operation must be a function');
  }
  return { status: 'ok', value: operation(encryptedStorage) };
}
