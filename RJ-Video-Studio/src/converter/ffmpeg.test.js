import test from 'node:test';
import assert from 'node:assert/strict';
import { createFFmpegError } from './ffmpeg.js';

test('includes the failing FFmpeg stage and diagnostic output in the error message', () => {
  const cause = new Error('Invalid data found when processing input');
  const error = createFFmpegError('Video metadata inspection', cause, [
    'Input #0, mov,mp4,m4a,3gp,3g2,mj2, from source.mp4:',
    'Invalid data found when processing input'
  ]);

  assert.match(error.message, /Video metadata inspection failed: Invalid data found/);
  assert.match(error.message, /FFmpeg diagnostics:/);
  assert.match(error.message, /Input #0/);
  assert.equal(error.cause, cause);
});

test('limits diagnostic output and formats non-Error failures', () => {
  const error = createFFmpegError('Input file writing', 'virtual filesystem is full',
    Array.from({ length: 25 }, (_, index) => `log ${index}`));

  assert.match(error.message, /Input file writing failed: virtual filesystem is full/);
  assert.doesNotMatch(error.message, /log 4\n/);
  assert.match(error.message, /log 24$/);
});
