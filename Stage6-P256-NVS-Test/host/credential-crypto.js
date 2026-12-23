import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import {
  CREDENTIAL_RECORD_TYPES,
  MAX_CREDENTIAL_BYTES,
  normalizeGeneration,
  normalizeRecordType,
  serializeCredentialAad,
  uuidToBytes,
} from './credential-format.js';

export {
  CREDENTIAL_RECORD_TYPES,
  MAX_CREDENTIAL_BYTES,
  serializeCredentialAad,
} from './credential-format.js';

const MAGIC = Buffer.from('RJCE');
const FORMAT_VERSION = 1;
const HEADER_LENGTH = 42;
const TAG_LENGTH = 16;
const NONCE_LENGTH = 12;
const KEY_LENGTH = 32;

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

function toBytes(value, code, label) {
  if (!Buffer.isBuffer(value) && !(value instanceof Uint8Array)) {
    fail(code, `${label} must be a byte array`);
  }
  return Buffer.from(value);
}

function uuidFromBytes(value) {
  const hex = value.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function serializeCredentialEnvelope({
  recordType,
  deviceUuid,
  generation,
  nonce,
  ciphertext,
  tag,
}) {
  const type = normalizeRecordType(recordType);
  const deviceUuidBytes = uuidToBytes(deviceUuid, 'DEVICE_UUID_INVALID', 'Device UUID');
  const recordGeneration = normalizeGeneration(generation);
  const nonceBytes = toBytes(nonce, 'NONCE_TYPE_INVALID', 'GCM nonce');
  const ciphertextBytes = toBytes(ciphertext, 'CIPHERTEXT_TYPE_INVALID', 'Credential ciphertext');
  const tagBytes = toBytes(tag, 'TAG_TYPE_INVALID', 'GCM tag');
  if (nonceBytes.length !== NONCE_LENGTH || tagBytes.length !== TAG_LENGTH ||
      ciphertextBytes.length < 1 || ciphertextBytes.length > MAX_CREDENTIAL_BYTES) {
    fail('ENVELOPE_FIELDS_INVALID', 'Credential envelope fields have invalid lengths');
  }
  const result = Buffer.alloc(HEADER_LENGTH + ciphertextBytes.length + TAG_LENGTH);
  MAGIC.copy(result, 0);
  result.writeUInt8(FORMAT_VERSION, 4);
  result.writeUInt8(type, 5);
  deviceUuidBytes.copy(result, 6);
  result.writeUInt32BE(recordGeneration, 22);
  nonceBytes.copy(result, 26);
  result.writeUInt32BE(ciphertextBytes.length, 38);
  ciphertextBytes.copy(result, HEADER_LENGTH);
  tagBytes.copy(result, HEADER_LENGTH + ciphertextBytes.length);
  return result;
}

function checkEnvelopeInput(value) {
  if (!Buffer.isBuffer(value) && !(value instanceof Uint8Array)) {
    fail('ENVELOPE_TYPE_INVALID', 'Credential envelope must be a byte array');
  }
  if (value.byteLength > HEADER_LENGTH + MAX_CREDENTIAL_BYTES + TAG_LENGTH) {
    fail('ENVELOPE_TOO_LARGE', 'Credential envelope exceeds the maximum size');
  }
  if (value.byteLength < HEADER_LENGTH + 1 + TAG_LENGTH) {
    fail('ENVELOPE_TRUNCATED', 'Credential envelope is truncated');
  }
  return Buffer.from(value);
}

export function parseCredentialEnvelope(value) {
  const envelope = checkEnvelopeInput(value);
  if (!envelope.subarray(0, MAGIC.length).equals(MAGIC)) {
    fail('ENVELOPE_MAGIC_INVALID', 'Credential envelope magic is invalid');
  }
  const version = envelope.readUInt8(4);
  if (version !== FORMAT_VERSION) {
    fail('ENVELOPE_VERSION_UNSUPPORTED', 'Credential envelope version is unsupported');
  }
  const recordType = normalizeRecordType(envelope.readUInt8(5));
  const deviceUuidBytes = envelope.subarray(6, 22);
  const deviceUuid = uuidFromBytes(deviceUuidBytes);
  uuidToBytes(deviceUuid, 'DEVICE_UUID_INVALID', 'Device UUID');
  const generation = normalizeGeneration(envelope.readUInt32BE(22));
  const ciphertextLength = envelope.readUInt32BE(38);
  if (ciphertextLength < 1 || ciphertextLength > MAX_CREDENTIAL_BYTES) {
    fail('CIPHERTEXT_LENGTH_INVALID', 'Credential ciphertext length is invalid');
  }
  const expectedLength = HEADER_LENGTH + ciphertextLength + TAG_LENGTH;
  if (envelope.length !== expectedLength) {
    fail('ENVELOPE_LENGTH_INVALID', 'Credential envelope length does not match its header');
  }
  return {
    version,
    recordType,
    deviceUuid,
    generation,
    nonce: Buffer.from(envelope.subarray(26, 38)),
    ciphertext: Buffer.from(envelope.subarray(HEADER_LENGTH, HEADER_LENGTH + ciphertextLength)),
    tag: Buffer.from(envelope.subarray(HEADER_LENGTH + ciphertextLength)),
  };
}

export function encryptCredential({
  key,
  plaintext,
  recordType,
  deviceUuid,
  generation,
  slotId,
  requestId,
  keyId,
}) {
  const keyBytes = toBytes(key, 'KEY_TYPE_INVALID', 'AES-256 key');
  let plaintextBytes;
  let ciphertext;
  try {
    plaintextBytes = toBytes(plaintext, 'PLAINTEXT_TYPE_INVALID', 'Credential plaintext');
    if (keyBytes.length !== KEY_LENGTH) {
      fail('KEY_LENGTH_INVALID', 'AES-256 key must be exactly 32 bytes');
    }
    if (plaintextBytes.length < 1 || plaintextBytes.length > MAX_CREDENTIAL_BYTES) {
      fail('PLAINTEXT_LENGTH_INVALID', 'Credential plaintext length is invalid');
    }
    const type = normalizeRecordType(recordType);
    uuidToBytes(deviceUuid, 'DEVICE_UUID_INVALID', 'Device UUID');
    const recordGeneration = normalizeGeneration(generation);
    const aad = serializeCredentialAad({
      recordType: type,
      deviceUuid,
      generation: recordGeneration,
      slotId,
      requestId,
      keyId,
    });
    const nonce = randomBytes(NONCE_LENGTH);
    const cipher = createCipheriv('aes-256-gcm', keyBytes, nonce, { authTagLength: TAG_LENGTH });
    cipher.setAAD(aad);
    ciphertext = Buffer.concat([cipher.update(plaintextBytes), cipher.final()]);
    return serializeCredentialEnvelope({
      recordType: type,
      deviceUuid,
      generation: recordGeneration,
      nonce,
      ciphertext,
      tag: cipher.getAuthTag(),
    });
  } finally {
    keyBytes.fill(0);
    if (plaintextBytes) plaintextBytes.fill(0);
    if (ciphertext) ciphertext.fill(0);
  }
}

export function decryptCredential({
  key,
  envelope: encodedEnvelope,
  expectedRecordType,
  expectedDeviceUuid,
  expectedGeneration,
  slotId,
  requestId,
  keyId,
}) {
  const keyBytes = toBytes(key, 'KEY_TYPE_INVALID', 'AES-256 key');
  let record;
  let plaintextChunks = [];
  try {
    if (keyBytes.length !== KEY_LENGTH) {
      fail('KEY_LENGTH_INVALID', 'AES-256 key must be exactly 32 bytes');
    }
    record = parseCredentialEnvelope(encodedEnvelope);
    const expectedType = normalizeRecordType(expectedRecordType);
    const expectedUuid = uuidToBytes(expectedDeviceUuid, 'DEVICE_UUID_INVALID', 'Device UUID');
    const expectedGen = normalizeGeneration(expectedGeneration);
    if (record.recordType !== expectedType ||
        !uuidToBytes(record.deviceUuid, 'DEVICE_UUID_INVALID', 'Device UUID').equals(expectedUuid) ||
        record.generation !== expectedGen) {
      fail('ENVELOPE_CONTEXT_MISMATCH', 'Credential envelope does not match the expected context');
    }
    const aad = serializeCredentialAad({
      version: record.version,
      recordType: record.recordType,
      deviceUuid: record.deviceUuid,
      generation: record.generation,
      slotId,
      requestId,
      keyId,
    });

    const decipher = createDecipheriv('aes-256-gcm', keyBytes, record.nonce, {
      authTagLength: TAG_LENGTH,
    });
    decipher.setAAD(aad);
    decipher.setAuthTag(record.tag);
    try {
      plaintextChunks.push(decipher.update(record.ciphertext));
      plaintextChunks.push(decipher.final());
    } catch {
      fail('ENVELOPE_AUTHENTICATION_FAILED', 'Credential envelope authentication failed');
    }
    return Buffer.concat(plaintextChunks);
  } finally {
    keyBytes.fill(0);
    for (const chunk of plaintextChunks) chunk.fill(0);
  }
}
