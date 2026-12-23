import {
  decryptCredential,
  encryptCredential,
  parseCredentialEnvelope,
  serializeCredentialEnvelope,
} from './credential-crypto.js';
import {
  parseCredentialRecord,
  serializeCredentialRecord,
} from './identity-storage.js';

export function encryptCredentialRecord(context) {
  const envelope = encryptCredential(context);
  try {
    const parsed = parseCredentialEnvelope(envelope);
    return serializeCredentialRecord({
      slotId: context.slotId,
      requestId: context.requestId,
      keyId: context.keyId,
      recordType: parsed.recordType,
      generation: parsed.generation,
      nonce: parsed.nonce,
      ciphertext: parsed.ciphertext,
      tag: parsed.tag,
    });
  } finally {
    envelope.fill(0);
  }
}

export function decryptCredentialRecord({ key, deviceUuid, record }) {
  const wrapper = parseCredentialRecord(record);
  const envelope = serializeCredentialEnvelope({
    recordType: wrapper.recordType,
    deviceUuid,
    generation: wrapper.generation,
    nonce: wrapper.nonce,
    ciphertext: wrapper.ciphertext,
    tag: wrapper.tag,
  });
  try {
    return decryptCredential({
      key,
      envelope,
      expectedRecordType: wrapper.recordType,
      expectedDeviceUuid: deviceUuid,
      expectedGeneration: wrapper.generation,
      slotId: wrapper.slotId,
      requestId: wrapper.requestId,
      keyId: wrapper.keyId,
    });
  } finally {
    envelope.fill(0);
  }
}
