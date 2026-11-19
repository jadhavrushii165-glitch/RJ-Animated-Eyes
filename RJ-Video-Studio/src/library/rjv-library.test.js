import test from 'node:test';
import assert from 'node:assert/strict';
import { makeUniqueRjvName } from './rjv-library.js';

test('keeps an unused RJV filename and normalizes its extension', () => {
  assert.equal(makeUniqueRjvName('Vacation', []), 'Vacation.rjv');
  assert.equal(makeUniqueRjvName('Vacation.RJV', []), 'Vacation.rjv');
});

test('numbers duplicate filenames without case sensitivity', () => {
  assert.equal(makeUniqueRjvName('Vacation.rjv', ['vacation.RJV']), 'Vacation_2.rjv');
  assert.equal(makeUniqueRjvName('Vacation', ['Vacation.rjv', 'Vacation_2.rjv']), 'Vacation_3.rjv');
});

test('replaces filename characters that are invalid on common filesystems', () => {
  assert.equal(makeUniqueRjvName('  RJ: Eyes?  ', []), 'RJ_ Eyes_.rjv');
  assert.equal(makeUniqueRjvName('', []), 'RJ_Video.rjv');
});
