export const CREDENTIAL_RECORD_TYPES = Object.freeze({
  WIFI_CREDENTIALS: 1,
  DEVICE_CREDENTIALS: 2,
});

export const CREDENTIAL_AAD_VERSION = 1;
export const MAX_CREDENTIAL_BYTES = 4096;
const CREDENTIAL_AAD_DOMAIN = Buffer.from(`RJCE-AAD-V${CREDENTIAL_AAD_VERSION}\0`, 'ascii');
const UUID_V4_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function fail(code, message) {
  const error = new Error(message);
  error.code = code;
  throw error;
}

export function normalizeRecordType(value) {
  if (!Object.values(CREDENTIAL_RECORD_TYPES).includes(value)) {
    fail('RECORD_TYPE_INVALID', 'Credential record type is unsupported');
  }
  return value;
}

export function normalizeGeneration(value) {
  if (!Number.isInteger(value) || value < 1 || value > 0xffffffff) {
    fail('GENERATION_INVALID', 'Credential generation is invalid');
  }
  return value;
}

export function normalizeSlotId(value) {
  if (value !== 'A' && value !== 'B') {
    fail('SLOT_ID_INVALID', 'Credential slot must be A or B');
  }
  return value;
}

export function uuidToBytes(value, code, label) {
  if (typeof value !== 'string' || !UUID_V4_PATTERN.test(value)) {
    fail(code, `${label} must be a UUIDv4`);
  }
  return Buffer.from(value.replaceAll('-', ''), 'hex');
}

export function serializeCredentialAad({
  version = 1,
  recordType,
  deviceUuid,
  generation,
  slotId,
  requestId,
  keyId,
}) {
  if (version !== 1) {
    fail('ENVELOPE_VERSION_UNSUPPORTED', 'Credential envelope version is unsupported');
  }
  const type = normalizeRecordType(recordType);
  const uuidBytes = uuidToBytes(deviceUuid, 'DEVICE_UUID_INVALID', 'Device UUID');
  const recordGeneration = normalizeGeneration(generation);
  const slot = normalizeSlotId(slotId) === 'A' ? 0 : 1;
  const requestIdBytes = uuidToBytes(requestId, 'REQUEST_ID_INVALID', 'Request ID');
  if (!Number.isInteger(keyId) || keyId < 0 || keyId > 0xffffffff) {
    fail('KEY_ID_INVALID', 'Credential key ID is invalid');
  }

  const result = Buffer.alloc(CREDENTIAL_AAD_DOMAIN.length + 43);
  CREDENTIAL_AAD_DOMAIN.copy(result, 0);
  let offset = CREDENTIAL_AAD_DOMAIN.length;
  result.writeUInt8(version, offset++);
  result.writeUInt8(type, offset++);
  uuidBytes.copy(result, offset);
  offset += uuidBytes.length;
  result.writeUInt32BE(recordGeneration, offset);
  offset += 4;
  result.writeUInt8(slot, offset++);
  requestIdBytes.copy(result, offset);
  offset += requestIdBytes.length;
  result.writeUInt32BE(keyId, offset);
  return result;
}
