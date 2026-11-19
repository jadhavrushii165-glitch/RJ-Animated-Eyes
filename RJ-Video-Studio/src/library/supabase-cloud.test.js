import test from 'node:test';
import assert from 'node:assert/strict';
import { validateCloudPassword } from './supabase-cloud.js';

test('accepts 8–32 character alphanumeric passwords with a matching confirmation', () => {
  assert.doesNotThrow(() => validateCloudPassword('Abcd1234', 'Abcd1234'));
  assert.doesNotThrow(() => validateCloudPassword('A'.repeat(32), 'A'.repeat(32)));
});

test('rejects passwords outside the approved character and length constraints', () => {
  for (const password of ['short7', 'A'.repeat(33), 'space 123', 'punctuation!1']) {
    assert.throws(() => validateCloudPassword(password, password), /8–32 characters/);
  }
});

test('requires password confirmation to match', () => {
  assert.throws(() => validateCloudPassword('Abcd1234', 'Abcd1235'), /confirmation does not match/i);
});
