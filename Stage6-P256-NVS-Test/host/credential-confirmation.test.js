import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';

import {
  getVerifiedCredentialConfirmationEvidence,
  isVerifiedCredentialConfirmation,
  serializeCredentialConfirmationMessage,
  verifyCredentialConfirmation,
} from './credential-confirmation.js';

const SERVER_KEY_ID = 0xa1b2c3d4;
const SERVER_KEYS = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const TRUSTED_KEYS = new Map([[SERVER_KEY_ID, SERVER_KEYS.publicKey]]);
const CONTEXT = Object.freeze({
  deviceUuid: '00112233-4455-4677-8899-aabbccddeeff',
  slotId: 'B',
  requestId: 'ffeeddcc-bbaa-4a99-8877-665544332211',
  keyId: 0x01020304,
  recordType: 1,
  generation: 0x05060708,
  challenge: Buffer.alloc(32, 0xab),
  recordDigest: Buffer.alloc(32, 0xcd),
});

function createEvidence(context = CONTEXT, serverKeyId = SERVER_KEY_ID, privateKey = SERVER_KEYS.privateKey) {
  const message = serializeCredentialConfirmationMessage({ ...context, serverKeyId });
  return {
    version: 1,
    serverKeyId,
    signature: sign('sha256', message, privateKey),
  };
}

test('serializes confirmation evidence in the documented canonical field order', () => {
  const message = serializeCredentialConfirmationMessage({
    ...CONTEXT,
    serverKeyId: SERVER_KEY_ID,
  });
  const expectedHex =
    '524a43522d434f4e4649524d2d5631000100112233445546778899aabbccddeeff01' +
    'ffeeddccbbaa4a998877665544332211010203040105060708' +
    'ab'.repeat(32) + 'cd'.repeat(32) + 'a1b2c3d4';

  assert.equal(message.length, 127);
  assert.equal(message.toString('hex'), expectedHex);
});

test('verifies a trusted P-256 server signature and returns a context-bound receipt', () => {
  const evidence = createEvidence();
  const receipt = verifyCredentialConfirmation({
    evidence,
    trustedServerKeys: TRUSTED_KEYS,
    expected: CONTEXT,
  });

  assert.equal(isVerifiedCredentialConfirmation(receipt, CONTEXT), true);
  assert.equal(isVerifiedCredentialConfirmation({ ...receipt }, CONTEXT), false);
  assert.deepEqual(getVerifiedCredentialConfirmationEvidence(receipt), evidence);
});

test('rejects unknown signers, malformed signatures, and tampered signed fields', () => {
  const evidence = createEvidence();
  const changedSignature = Buffer.from(evidence.signature);
  changedSignature[changedSignature.length - 1] ^= 0x01;

  assert.throws(() => verifyCredentialConfirmation({
    evidence: { ...evidence, signature: changedSignature },
    trustedServerKeys: TRUSTED_KEYS,
    expected: CONTEXT,
  }), { code: 'CONFIRMATION_INVALID' });
  assert.throws(() => verifyCredentialConfirmation({
    evidence: { ...evidence, serverKeyId: SERVER_KEY_ID + 1 },
    trustedServerKeys: TRUSTED_KEYS,
    expected: CONTEXT,
  }), { code: 'CONFIRMATION_KEY_UNKNOWN' });
  assert.throws(() => verifyCredentialConfirmation({
    evidence: { ...evidence, signature: Buffer.from([0x30, 0x00]) },
    trustedServerKeys: TRUSTED_KEYS,
    expected: CONTEXT,
  }), { code: 'CONFIRMATION_INVALID' });
  assert.throws(() => verifyCredentialConfirmation({
    evidence,
    trustedServerKeys: TRUSTED_KEYS,
    expected: { ...CONTEXT, generation: CONTEXT.generation + 1 },
  }), { code: 'CONFIRMATION_INVALID' });
});

test('rejects non-P-256 trust keys and invalid confirmation context', () => {
  const otherKeys = generateKeyPairSync('ed25519');
  const evidence = createEvidence();

  assert.throws(() => verifyCredentialConfirmation({
    evidence,
    trustedServerKeys: new Map([[SERVER_KEY_ID, otherKeys.publicKey]]),
    expected: CONTEXT,
  }), { code: 'CONFIRMATION_KEY_INVALID' });
  assert.throws(() => serializeCredentialConfirmationMessage({
    ...CONTEXT,
    slotId: 'C',
    serverKeyId: SERVER_KEY_ID,
  }), { code: 'SLOT_ID_INVALID' });
});
