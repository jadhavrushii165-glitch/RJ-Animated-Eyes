import { createPublicKey, verify as verifySignature } from 'node:crypto';
import {
  normalizeGeneration,
  normalizeRecordType,
  normalizeSlotId,
  uuidToBytes,
} from './credential-format.js';

const CONFIRMATION_VERSION = 1;
const CONFIRMATION_DOMAIN = Buffer.from('RJCR-CONFIRM-V1\0', 'ascii');
const SIGNATURE_LENGTH_MIN = 8;
const SIGNATURE_LENGTH_MAX = 72;
const verifiedConfirmations = new WeakMap();
const P256_ORDER = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');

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

function normalizeUint32(value, code, label) {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    fail(code, `${label} is invalid`);
  }
  return value;
}

function canonicalSignature(bytes) {
  if (bytes.length < SIGNATURE_LENGTH_MIN || bytes.length > SIGNATURE_LENGTH_MAX ||
      bytes[0] !== 0x30 || bytes[1] !== bytes.length - 2) {
    return false;
  }
  let offset = 2;
  const integers = [];
  for (let index = 0; index < 2; index += 1) {
    if (bytes[offset] !== 0x02) return false;
    const length = bytes[offset + 1];
    if (length < 1 || length > 33 || offset + 2 + length > bytes.length) return false;
    const first = bytes[offset + 2];
    if ((first & 0x80) !== 0 ||
        (length > 1 && first === 0 && (bytes[offset + 3] & 0x80) === 0)) {
      return false;
    }
    let value = 0n;
    for (const byte of bytes.subarray(offset + 2, offset + 2 + length)) {
      value = (value << 8n) | BigInt(byte);
    }
    if (value === 0n || value >= P256_ORDER) return false;
    integers.push(value);
    offset += 2 + length;
  }
  return offset === bytes.length && integers.length === 2;
}

function confirmationMessage(fields, serverKeyId) {
  if (!fields || typeof fields !== 'object') {
    fail('CONFIRMATION_FIELDS_INVALID', 'Confirmation fields must be an object');
  }
  const deviceUuid = uuidToBytes(fields.deviceUuid, 'DEVICE_UUID_INVALID', 'Device UUID');
  const slot = normalizeSlotId(fields.slotId) === 'A' ? 0 : 1;
  const requestId = uuidToBytes(fields.requestId, 'REQUEST_ID_INVALID', 'Request ID');
  const keyId = normalizeUint32(fields.keyId, 'KEY_ID_INVALID', 'Credential key ID');
  const recordType = normalizeRecordType(fields.recordType);
  const generation = normalizeGeneration(fields.generation);
  const challenge = toBytes(fields.challenge, 'CHALLENGE_INVALID', 'Rotation challenge');
  const recordDigest = toBytes(fields.recordDigest, 'RECORD_DIGEST_INVALID', 'Credential record digest');
  const normalizedServerKeyId = normalizeUint32(serverKeyId, 'SERVER_KEY_ID_INVALID', 'Server key ID');
  if (challenge.length !== 32 || recordDigest.length !== 32) {
    fail('CONFIRMATION_FIELDS_INVALID', 'Challenge and record digest must be 32 bytes');
  }

  const result = Buffer.alloc(CONFIRMATION_DOMAIN.length + 111);
  CONFIRMATION_DOMAIN.copy(result);
  let offset = CONFIRMATION_DOMAIN.length;
  result.writeUInt8(CONFIRMATION_VERSION, offset++);
  deviceUuid.copy(result, offset);
  offset += deviceUuid.length;
  result.writeUInt8(slot, offset++);
  requestId.copy(result, offset);
  offset += requestId.length;
  result.writeUInt32BE(keyId, offset);
  offset += 4;
  result.writeUInt8(recordType, offset++);
  result.writeUInt32BE(generation, offset);
  offset += 4;
  challenge.copy(result, offset);
  offset += challenge.length;
  recordDigest.copy(result, offset);
  offset += recordDigest.length;
  result.writeUInt32BE(normalizedServerKeyId, offset);
  return result;
}

function trustedP256PublicKey(value) {
  let key;
  try {
    key = value?.type === 'public' && value?.asymmetricKeyType === 'ec'
      ? value
      : createPublicKey(value);
  } catch {
    fail('CONFIRMATION_KEY_INVALID', 'Trusted server key is invalid');
  }
  if (key.asymmetricKeyType !== 'ec' ||
      key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    fail('CONFIRMATION_KEY_INVALID', 'Trusted server key must be P-256');
  }
  return key;
}

export function serializeCredentialConfirmationMessage(fields) {
  return confirmationMessage(fields, fields?.serverKeyId);
}

export function verifyCredentialConfirmation({ evidence, trustedServerKeys, expected }) {
  if (!evidence || evidence.version !== CONFIRMATION_VERSION ||
      !(trustedServerKeys instanceof Map)) {
    fail('CONFIRMATION_INVALID', 'Credential confirmation evidence is invalid');
  }
  const serverKeyId = normalizeUint32(
    evidence.serverKeyId,
    'CONFIRMATION_INVALID',
    'Server key ID',
  );
  const publicKeyValue = trustedServerKeys.get(serverKeyId);
  if (!publicKeyValue) {
    fail('CONFIRMATION_KEY_UNKNOWN', 'Credential confirmation signer is not trusted');
  }
  const signature = toBytes(evidence.signature, 'CONFIRMATION_INVALID', 'Confirmation signature');
  if (!canonicalSignature(signature)) {
    fail('CONFIRMATION_INVALID', 'Credential confirmation signature is malformed');
  }
  const message = confirmationMessage(expected, serverKeyId);
  let valid = false;
  try {
    valid = verifySignature('sha256', message, trustedP256PublicKey(publicKeyValue), signature);
  } catch (error) {
    if (error?.code === 'CONFIRMATION_KEY_INVALID') throw error;
  }
  if (!valid) fail('CONFIRMATION_INVALID', 'Credential confirmation signature is invalid');

  const receipt = Object.freeze({});
  verifiedConfirmations.set(receipt, {
    message,
    serverKeyId,
    signature: Buffer.from(signature),
  });
  return receipt;
}

export function getVerifiedCredentialConfirmationEvidence(receipt) {
  const verified = receipt && verifiedConfirmations.get(receipt);
  if (!verified) fail('CONFIRMATION_INVALID', 'Credential confirmation has not been verified');
  return {
    version: CONFIRMATION_VERSION,
    serverKeyId: verified.serverKeyId,
    signature: Buffer.from(verified.signature),
  };
}

export function isVerifiedCredentialConfirmation(receipt, expected) {
  const verified = receipt && verifiedConfirmations.get(receipt);
  if (!verified) return false;
  try {
    return confirmationMessage(expected, verified.serverKeyId).equals(verified.message);
  } catch {
    return false;
  }
}
