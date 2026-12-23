import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  computeContainRect,
  CONVERSION_CONTROL_RANGES,
  createConversionSettings,
  createMonoWorkspace,
  DEFAULT_MONO_PROFILE,
  MONO_FRAME_BYTES,
  MONO_HEIGHT,
  MONO_PIXELS,
  MONO_PROFILES,
  MONO_WIDTH,
  normalizeConversionSettings,
  packMonoPixels,
  packXbmBytes,
  processFrameToMono,
  resampleRgbaLanczosContain,
  resetConversionSettings,
  selectConversionProfile,
  snapshotConversionSettings,
  toMonoProcessorOptions,
  unpackXbmBytes
} from './monochrome.js';
import { ditherAndPack, encodeRgbFrames, validateRJV1 } from './rjv1.js';

const GLYPHS_5X5 = {
  E: [
    '11111',
    '10000',
    '11110',
    '10000',
    '11111'
  ],
  H: [
    '10001',
    '10001',
    '11111',
    '10001',
    '10001'
  ],
  I: [
    '11111',
    '00100',
    '00100',
    '00100',
    '11111'
  ],
  L: [
    '10000',
    '10000',
    '10000',
    '10000',
    '11111'
  ],
  O: [
    '01110',
    '10001',
    '10001',
    '10001',
    '01110'
  ],
  T: [
    '11111',
    '00100',
    '00100',
    '00100',
    '00100'
  ]
};

/** Legacy fixed-128 BT.601 Floyd-Steinberg baseline used to measure regressions/improvements. */
function legacyFixedFloydSteinberg(rgba) {
  const gray = new Float32Array(MONO_PIXELS);
  for (let i = 0; i < MONO_PIXELS; i++) {
    const p = i * 4;
    gray[i] = rgba[p] * 0.299 + rgba[p + 1] * 0.587 + rgba[p + 2] * 0.114;
  }
  const pixels = new Uint8Array(MONO_PIXELS);
  for (let y = 0; y < MONO_HEIGHT; y++) {
    for (let x = 0; x < MONO_WIDTH; x++) {
      const idx = y * MONO_WIDTH + x;
      const oldVal = gray[idx];
      const newVal = oldVal >= 128 ? 255 : 0;
      const err = oldVal - newVal;
      pixels[idx] = newVal === 255 ? 1 : 0;
      if (x + 1 < MONO_WIDTH) gray[idx + 1] += (err * 7) / 16;
      if (y + 1 < MONO_HEIGHT) {
        if (x > 0) gray[idx + MONO_WIDTH - 1] += (err * 3) / 16;
        gray[idx + MONO_WIDTH] += (err * 5) / 16;
        if (x + 1 < MONO_WIDTH) gray[idx + MONO_WIDTH + 1] += err / 16;
      }
    }
  }
  return pixels;
}

function makeRgbaFrame(fillR = 0, fillG = 0, fillB = 0) {
  const rgba = new Uint8ClampedArray(MONO_PIXELS * 4);
  for (let i = 0; i < MONO_PIXELS; i++) {
    const p = i * 4;
    rgba[p] = fillR;
    rgba[p + 1] = fillG;
    rgba[p + 2] = fillB;
    rgba[p + 3] = 255;
  }
  return rgba;
}

function setPixelRgb(rgba, x, y, r, g, b) {
  const p = (y * MONO_WIDTH + x) * 4;
  rgba[p] = r;
  rgba[p + 1] = g;
  rgba[p + 2] = b;
  rgba[p + 3] = 255;
}

function drawTextMask(text, startX, startY) {
  const mask = new Uint8Array(MONO_PIXELS);
  let cursorX = startX;
  for (const ch of text) {
    if (ch === ' ') {
      cursorX += 4;
      continue;
    }
    const glyph = GLYPHS_5X5[ch];
    if (!glyph) continue;
    for (let gy = 0; gy < 5; gy++) {
      for (let gx = 0; gx < 5; gx++) {
        if (glyph[gy][gx] === '1') {
          const x = cursorX + gx;
          const y = startY + gy;
          if (x >= 0 && x < MONO_WIDTH && y >= 0 && y < MONO_HEIGHT) {
            mask[y * MONO_WIDTH + x] = 1;
          }
        }
      }
    }
    cursorX += 6;
  }
  return mask;
}

function measureMaskMetrics(pixels, mask, expectedFgBit, region = { x: 10, y: 40, width: 50, height: 11 }) {
  let fgTotal = 0;
  let fgCorrect = 0;
  let bgTotal = 0;
  let bgCorrect = 0;
  const x1 = region.x + region.width;
  const y1 = region.y + region.height;
  for (let y = region.y; y < y1; y++) {
    for (let x = region.x; x < x1; x++) {
      const idx = y * MONO_WIDTH + x;
      if (mask[idx]) {
        fgTotal++;
        if (pixels[idx] === expectedFgBit) fgCorrect++;
      } else {
        bgTotal++;
        if (pixels[idx] === (expectedFgBit ? 0 : 1)) bgCorrect++;
      }
    }
  }
  return {
    fgRecall: fgCorrect / Math.max(1, fgTotal),
    bgAccuracy: bgCorrect / Math.max(1, bgTotal),
    fgCorrect,
    fgTotal
  };
}

function deterministicNoise(x, y, amplitude) {
  const h = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
  const frac = h - Math.floor(h);
  return (frac * 2 - 1) * amplitude;
}

test('preserves thin softened subtitle strokes better than legacy global threshold', () => {
  const rgba = makeRgbaFrame(40, 40, 40);
  const textMask = drawTextMask('HELLO', 18, 52);

  // Add mild background variation plus softened (anti-aliased / downscaled) 1-px strokes peaking at 118
  for (let y = 0; y < MONO_HEIGHT; y++) {
    for (let x = 0; x < MONO_WIDTH; x++) {
      const idx = y * MONO_WIDTH + x;
      if (textMask[idx]) {
        setPixelRgb(rgba, x, y, 118, 118, 118);
      } else {
        const bg = 36 + Math.round(deterministicNoise(x, y, 8));
        setPixelRgb(rgba, x, y, bg, bg, bg);
      }
    }
  }

  const legacyPixels = legacyFixedFloydSteinberg(rgba);
  const improved = processFrameToMono({ data: rgba, pixelFormat: 'rgba' }, { profile: 'text' });

  const region = { x: 16, y: 50, width: 35, height: 9 };
  const legacyStats = measureMaskMetrics(legacyPixels, textMask, 1, region);
  const improvedStats = measureMaskMetrics(improved.pixels, textMask, 1, region);
  const legacySeparation = legacyStats.fgRecall + legacyStats.bgAccuracy - 1;
  const improvedSeparation = improvedStats.fgRecall + improvedStats.bgAccuracy - 1;

  assert.ok(improvedStats.fgRecall >= 0.9, `Expected improved recall >= 0.90, got ${improvedStats.fgRecall}`);
  assert.ok(improvedStats.bgAccuracy >= 0.95, `Expected clean background >= 0.95, got ${improvedStats.bgAccuracy}`);
  assert.ok(
    improvedSeparation > legacySeparation + 0.25,
    `Expected stronger net separation (${improvedSeparation.toFixed(2)}) vs legacy (${legacySeparation.toFixed(2)})`
  );
});

test('preserves dark text on bright backgrounds', () => {
  const rgba = makeRgbaFrame(215, 215, 215);
  const textMask = drawTextMask('TITLE', 18, 28);

  // Dark-gray ink at luma 135 sits above fixed 128 threshold; legacy renders faint broken halftone.
  for (let y = 0; y < MONO_HEIGHT; y++) {
    for (let x = 0; x < MONO_WIDTH; x++) {
      const idx = y * MONO_WIDTH + x;
      if (textMask[idx]) {
        setPixelRgb(rgba, x, y, 135, 135, 135);
      }
    }
  }

  const legacyPixels = legacyFixedFloydSteinberg(rgba);
  const improved = processFrameToMono({ data: rgba, pixelFormat: 'rgba' }, { profile: 'balanced' });

  const region = { x: 16, y: 26, width: 35, height: 9 };
  const legacyStats = measureMaskMetrics(legacyPixels, textMask, 0, region);
  const improvedStats = measureMaskMetrics(improved.pixels, textMask, 0, region);

  assert.ok(improvedStats.fgRecall >= 0.85, `Expected dark-on-bright recall >= 0.85, got ${improvedStats.fgRecall}`);
  assert.ok(improvedStats.bgAccuracy >= 0.88, `Expected bright bg preservation >= 0.88, got ${improvedStats.bgAccuracy}`);
  assert.ok(
    improvedStats.fgRecall > legacyStats.fgRecall + 0.2,
    `Expected sharper dark stroke recall (${improvedStats.fgRecall.toFixed(2)}) vs legacy (${legacyStats.fgRecall.toFixed(2)})`
  );
});

test('preserves bright text on dark compressed backgrounds', () => {
  const rgba = makeRgbaFrame(24, 24, 24);
  const textMask = drawTextMask('HELLO', 16, 48);

  for (let y = 0; y < MONO_HEIGHT; y++) {
    for (let x = 0; x < MONO_WIDTH; x++) {
      const idx = y * MONO_WIDTH + x;
      if (textMask[idx]) {
        setPixelRgb(rgba, x, y, 112, 112, 112);
      }
    }
  }

  const legacyPixels = legacyFixedFloydSteinberg(rgba);
  const improved = processFrameToMono({ data: rgba, pixelFormat: 'rgba' }, { profile: 'balanced' });

  const region = { x: 14, y: 46, width: 35, height: 9 };
  const legacyStats = measureMaskMetrics(legacyPixels, textMask, 1, region);
  const improvedStats = measureMaskMetrics(improved.pixels, textMask, 1, region);

  assert.ok(improvedStats.fgRecall >= 0.9, `Expected bright-on-dark recall >= 0.90, got ${improvedStats.fgRecall}`);
  assert.ok(improvedStats.bgAccuracy >= 0.92, `Expected dark bg preservation >= 0.92, got ${improvedStats.bgAccuracy}`);
  assert.ok(
    improvedStats.fgRecall > legacyStats.fgRecall + 0.2,
    `Expected stronger bright stroke recall (${improvedStats.fgRecall.toFixed(2)}) vs legacy (${legacyStats.fgRecall.toFixed(2)})`
  );
});

test('recovers low-contrast and equiluminant colored text via chroma contrast', () => {
  // Equiluminant yellow text [205, 178, 0] on cyan background [0, 198, 220] (both Y ~ 160)
  const rgba = makeRgbaFrame(0, 198, 220);
  const textMask = drawTextMask('HOT', 20, 48);
  for (let y = 0; y < MONO_HEIGHT; y++) {
    for (let x = 0; x < MONO_WIDTH; x++) {
      if (textMask[y * MONO_WIDTH + x]) {
        setPixelRgb(rgba, x, y, 205, 178, 0);
      }
    }
  }

  const legacyPixels = legacyFixedFloydSteinberg(rgba);
  const colorAware = processFrameToMono({ data: rgba, pixelFormat: 'rgba' }, { profile: 'text' });

  const region = { x: 19, y: 47, width: 19, height: 7 };
  const legacyStats = measureMaskMetrics(legacyPixels, textMask, 1, region);
  const improvedStats = measureMaskMetrics(colorAware.pixels, textMask, 1, region);

  const legacySeparation = Math.abs(legacyStats.fgRecall - (1 - legacyStats.bgAccuracy));
  const improvedSeparation = Math.abs(improvedStats.fgRecall - (1 - improvedStats.bgAccuracy));

  assert.ok(
    improvedSeparation > legacySeparation + 0.35,
    `Expected strong chroma separation gain: improved=${improvedSeparation.toFixed(2)} vs legacy=${legacySeparation.toFixed(2)}`
  );
  assert.ok(improvedStats.fgRecall >= 0.75, `Expected yellow stroke recall >= 0.75, got ${improvedStats.fgRecall}`);
});

test('suppresses background noise without obscuring captions', () => {
  const rgba = makeRgbaFrame(42, 42, 42);
  const textMask = drawTextMask('TITLE', 18, 24);
  for (let y = 0; y < MONO_HEIGHT; y++) {
    for (let x = 0; x < MONO_WIDTH; x++) {
      const idx = y * MONO_WIDTH + x;
      const grain = Math.round(deterministicNoise(x, y, 24));
      if (textMask[idx]) {
        const val = Math.max(0, Math.min(255, 200 + Math.round(grain * 0.5)));
        setPixelRgb(rgba, x, y, val, val, val);
      } else {
        const val = Math.max(0, Math.min(255, 42 + grain));
        setPixelRgb(rgba, x, y, val, val, val);
      }
    }
  }

  const legacyPixels = legacyFixedFloydSteinberg(rgba);
  const improved = processFrameToMono({ data: rgba, pixelFormat: 'rgba' }, { profile: 'text' });
  const highContrast = processFrameToMono({ data: rgba, pixelFormat: 'rgba' }, { profile: 'high_contrast' });
  const region = { x: 16, y: 22, width: 35, height: 9 };
  const legacyStats = measureMaskMetrics(legacyPixels, textMask, 1, region);
  const stats = measureMaskMetrics(improved.pixels, textMask, 1, region);
  const hcStats = measureMaskMetrics(highContrast.pixels, textMask, 1, region);

  assert.ok(stats.fgRecall >= 0.9, `Expected noisy text recall >= 0.90, got ${stats.fgRecall}`);
  assert.ok(stats.bgAccuracy >= 0.92, `Expected suppressed background noise accuracy >= 0.92, got ${stats.bgAccuracy}`);
  assert.ok(hcStats.bgAccuracy >= 0.93, `Expected high_contrast clean background >= 0.93, got ${hcStats.bgAccuracy}`);
  assert.ok(
    stats.bgAccuracy >= legacyStats.bgAccuracy,
    `Expected cleaner background (${stats.bgAccuracy.toFixed(2)}) than legacy FS (${legacyStats.bgAccuracy.toFixed(2)})`
  );
});

test('preserves fine edges and 1-px eye/grid details', () => {
  const rgba = makeRgbaFrame(20, 20, 20);
  // Draw two 1-px separated vertical bars and a thin 1-px hollow box around (60, 20)
  for (let y = 20; y < 34; y++) {
    setPixelRgb(rgba, 60, y, 195, 195, 195);
    setPixelRgb(rgba, 62, y, 195, 195, 195);
  }
  for (let x = 70; x <= 78; x++) {
    setPixelRgb(rgba, x, 20, 190, 190, 190);
    setPixelRgb(rgba, x, 28, 190, 190, 190);
  }
  for (let y = 20; y <= 28; y++) {
    setPixelRgb(rgba, 70, y, 190, 190, 190);
    setPixelRgb(rgba, 78, y, 190, 190, 190);
  }

  const res = processFrameToMono({ data: rgba, pixelFormat: 'rgba' }, { profile: 'high_contrast' });
  let barLeft = 0;
  let gapMiddle = 0;
  let barRight = 0;
  for (let y = 21; y < 33; y++) {
    barLeft += res.pixels[y * MONO_WIDTH + 60];
    gapMiddle += res.pixels[y * MONO_WIDTH + 61];
    barRight += res.pixels[y * MONO_WIDTH + 62];
  }
  assert.ok(barLeft >= 10, `Expected left 1-px bar preserved (${barLeft}/12)`);
  assert.equal(gapMiddle, 0, 'Expected 1-px dark gap between bars to stay unbridged');
  assert.ok(barRight >= 10, `Expected right 1-px bar preserved (${barRight}/12)`);
  assert.equal(res.pixels[24 * MONO_WIDTH + 74], 0, 'Expected hollow interior to remain dark');
});

test('maintains tonal progression across smooth gradients and face-like shading', () => {
  const rgba = makeRgbaFrame(10, 10, 10);
  const cx = 64;
  const cy = 32;
  for (let y = 0; y < MONO_HEIGHT; y++) {
    for (let x = 0; x < MONO_WIDTH; x++) {
      const dx = (x - cx) / 28;
      const dy = (y - cy) / 24;
      const r2 = dx * dx + dy * dy;
      if (r2 <= 1) {
        const nz = Math.sqrt(1 - r2);
        const shade = Math.round(35 + 205 * Math.pow(Math.max(0, 0.7 * nz - 0.35 * dx - 0.25 * dy), 0.9));
        setPixelRgb(rgba, x, y, shade, shade, shade);
      }
    }
  }

  const balanced = processFrameToMono({ data: rgba, pixelFormat: 'rgba' }, { profile: 'balanced' });
  const photo = processFrameToMono({ data: rgba, pixelFormat: 'rgba' }, { profile: 'photo' });

  for (const result of [balanced, photo]) {
    let litOn = 0;
    let litCount = 0;
    let shadowOn = 0;
    let shadowCount = 0;
    for (let y = 18; y < 46; y++) {
      for (let x = 44; x < 84; x++) {
        const dx = (x - cx) / 28;
        const dy = (y - cy) / 24;
        if (dx * dx + dy * dy <= 0.7) {
          const bit = result.pixels[y * MONO_WIDTH + x];
          if (x < 60) {
            litCount++;
            litOn += bit;
          } else if (x > 68) {
            shadowCount++;
            shadowOn += bit;
          }
        }
      }
    }
    const litDensity = litOn / litCount;
    const shadowDensity = shadowOn / shadowCount;
    assert.ok(litDensity > shadowDensity + 0.25, `Expected lit sphere density (${litDensity}) > shadow (${shadowDensity})`);
    assert.ok(shadowDensity > 0.02 && litDensity < 0.99, 'Expected intermediate halftone shading on face-like gradients');
  }
});

test('keeps letterbox/pillarbox padding strictly black without error leakage', () => {
  // Simulate 16:9 (1920x1080) inside 128x64 -> 114x64 active centered at x=7..120
  const rect = computeContainRect(1920, 1080, MONO_WIDTH, MONO_HEIGHT);
  assert.deepEqual(rect, { x: 7, y: 0, width: 114, height: 64 });

  const rgba = makeRgbaFrame(0, 0, 0);
  // Fill active area right up to boundaries with mid-gray that generates high quantization residuals
  for (let y = rect.y; y < rect.y + rect.height; y++) {
    for (let x = rect.x; x < rect.x + rect.width; x++) {
      setPixelRgb(rgba, x, y, 127, 127, 127);
    }
  }

  for (const profile of Object.keys(MONO_PROFILES)) {
    const res = processFrameToMono({ data: rgba, pixelFormat: 'rgba' }, { profile, contentRect: rect });
    for (let y = 0; y < MONO_HEIGHT; y++) {
      for (let x = 0; x < MONO_WIDTH; x++) {
        if (x < rect.x || x >= rect.x + rect.width || y < rect.y || y >= rect.y + rect.height) {
          assert.equal(res.pixels[y * MONO_WIDTH + x], 0, `Leak into padding at (${x},${y}) in ${profile}`);
        }
      }
    }
    // Leftmost 7 columns stay inside first byte per row (bits 7..1 should be 0)
    for (let y = 0; y < MONO_HEIGHT; y++) {
      assert.equal(res.packed[y * 16] & 0xfe, 0, `Expected padding bits 7..1 to be 0 on row ${y}`);
    }
  }
});

test('produces valid 0/1 pixels, 1024-byte MSB-first bitmaps across all profiles, and exact RJV1 frames', async () => {
  const frameRgb = new Uint8Array(MONO_PIXELS * 3);
  for (let y = 0; y < MONO_HEIGHT; y++) {
    for (let x = 0; x < MONO_WIDTH; x++) {
      const i = (y * MONO_WIDTH + x) * 3;
      const val = ((x + y) * 3) & 255;
      frameRgb[i] = val;
      frameRgb[i + 1] = val;
      frameRgb[i + 2] = (val + 40) & 255;
    }
  }

  for (const profile of ['balanced', 'text', 'high_contrast', 'photo']) {
    const res = processFrameToMono({ data: frameRgb, pixelFormat: 'rgb24' }, { profile });
    assert.equal(res.profile, profile);
    assert.equal(res.pixels.length, MONO_PIXELS);
    assert.equal(res.packed.length, MONO_FRAME_BYTES);
    for (let i = 0; i < MONO_PIXELS; i++) {
      const bit = res.pixels[i];
      assert.ok(bit === 0 || bit === 1, `Invalid pixel value ${bit}`);
      const packedBit = (res.packed[i >> 3] >> (7 - (i & 7))) & 1;
      assert.equal(packedBit, bit, `Bit packing mismatch at index ${i}`);
    }
  }

  assert.equal(DEFAULT_MONO_PROFILE, 'balanced');

  const twoFrames = new Uint8Array(MONO_PIXELS * 3 * 2);
  twoFrames.set(frameRgb, 0);
  twoFrames.set(frameRgb, MONO_PIXELS * 3);
  const blob = await encodeRgbFrames(twoFrames, {
    fps: 5,
    durationMs: 400,
    sourceWidth: 1920,
    sourceHeight: 1080
  });
  assert.equal(blob.size, 40 + 2 * MONO_FRAME_BYTES);
  const validated = validateRJV1(new Uint8Array(await blob.arrayBuffer()));
  assert.equal(validated.valid, true);
  assert.equal(validated.frameCount, 2);
  assert.equal(validated.frameSize, MONO_FRAME_BYTES);
});

test('repeated runs are bit-for-bit identical without temporal smoothing and stabilize flicker when enabled', () => {
  const rgba = makeRgbaFrame(35, 35, 35);
  const mask = drawTextMask('HI', 40, 28);
  for (let y = 0; y < MONO_HEIGHT; y++) {
    for (let x = 0; x < MONO_WIDTH; x++) {
      if (mask[y * MONO_WIDTH + x]) setPixelRgb(rgba, x, y, 210, 210, 210);
      else setPixelRgb(rgba, x, y, 80 + Math.round(deterministicNoise(x, y, 20)), 80, 80);
    }
  }

  const run1 = processFrameToMono({ data: rgba, pixelFormat: 'rgba' }, { profile: 'balanced', temporalStability: 0 });
  const run2 = processFrameToMono({ data: rgba, pixelFormat: 'rgba' }, { profile: 'balanced', temporalStability: 0 });
  assert.deepEqual(run1.packed, run2.packed);
  assert.deepEqual(run1.pixels, run2.pixels);

  const compat = ditherAndPack({ data: rgba });
  assert.deepEqual(compat.packed, run1.packed);

  // Temporal stabilization test: frame 2 adds small temporal jitter vs frame 1
  const frame2 = new Uint8ClampedArray(rgba);
  for (let y = 0; y < MONO_HEIGHT; y++) {
    for (let x = 0; x < MONO_WIDTH; x++) {
      if (!mask[y * MONO_WIDTH + x]) {
        const idx = (y * MONO_WIDTH + x) * 4;
        const delta = Math.round(deterministicNoise(x + 7, y + 11, 10));
        frame2[idx] = Math.max(0, Math.min(255, frame2[idx] + delta));
      }
    }
  }

  const unstabilized1 = processFrameToMono({ data: rgba, pixelFormat: 'rgba' }, { profile: 'balanced', temporalStability: 0 });
  const unstabilized2 = processFrameToMono({ data: frame2, pixelFormat: 'rgba' }, { profile: 'balanced', temporalStability: 0 });
  const ws = createMonoWorkspace();
  const stabilized1 = processFrameToMono({ data: rgba, pixelFormat: 'rgba' }, { profile: 'balanced', temporalStability: 0.55, workspace: ws });
  const stabilized2 = processFrameToMono({ data: frame2, pixelFormat: 'rgba' }, { profile: 'balanced', temporalStability: 0.55, workspace: ws });

  let rawDiff = 0;
  let stabDiff = 0;
  for (let i = 0; i < MONO_PIXELS; i++) {
    if (unstabilized1.pixels[i] !== unstabilized2.pixels[i]) rawDiff++;
    if (stabilized1.pixels[i] !== stabilized2.pixels[i]) stabDiff++;
  }
  assert.ok(stabDiff <= rawDiff, `Expected temporal stability flips (${stabDiff}) <= unstabilized (${rawDiff})`);
});

test('default conversion settings use balanced profile, neutral tuning, and preserve default output', () => {
  const settings = createConversionSettings();
  assert.deepEqual(settings, {
    profile: 'balanced',
    brightness: 0,
    contrast: 0,
    sharpness: 0,
    ditherStrength: MONO_PROFILES.balanced.ditherStrength
  });
  assert.equal(CONVERSION_CONTROL_RANGES.brightness.default, 0);
  assert.equal(CONVERSION_CONTROL_RANGES.contrast.default, 0);
  assert.equal(CONVERSION_CONTROL_RANGES.sharpness.default, 0);

  const rgba = makeRgbaFrame(95, 95, 95);
  for (let y = 10; y < 54; y++) {
    for (let x = 20; x < 108; x++) {
      const v = Math.round((x / 128) * 200);
      setPixelRgb(rgba, x, y, v, v, v);
    }
  }
  const directDefault = processFrameToMono({ data: rgba, pixelFormat: 'rgba' }, { profile: 'balanced' });
  const mappedDefault = processFrameToMono({ data: rgba, pixelFormat: 'rgba' }, toMonoProcessorOptions(settings));
  assert.deepEqual(mappedDefault.packed, directDefault.packed);
});

test('profile selection, clamping, and reset restore exact expected defaults', () => {
  let settings = createConversionSettings({ brightness: 18, contrast: -15 });
  settings = selectConversionProfile(settings, 'text');
  assert.equal(settings.profile, 'text');
  assert.equal(settings.ditherStrength, MONO_PROFILES.text.ditherStrength);
  assert.equal(settings.brightness, 18);

  settings = selectConversionProfile(settings, 'high_contrast');
  assert.equal(settings.profile, 'high_contrast');
  assert.equal(settings.ditherStrength, 0);

  // Adjusting ditherStrength > 0 under high_contrast should activate edge-damped dithering cleanly
  const hcWithDither = normalizeConversionSettings({ ...settings, ditherStrength: 0.45 });
  const mappedHc = toMonoProcessorOptions(hcWithDither);
  assert.equal(mappedHc.ditherStrength, 0.45);

  settings = selectConversionProfile(settings, 'photo');
  assert.equal(settings.profile, 'photo');
  assert.equal(settings.ditherStrength, MONO_PROFILES.photo.ditherStrength);

  // Clamping & fallback
  const clamped = normalizeConversionSettings({
    profile: 'nonexistent',
    brightness: 999,
    contrast: -999,
    sharpness: 500,
    ditherStrength: 4
  });
  assert.deepEqual(clamped, {
    profile: 'balanced',
    brightness: CONVERSION_CONTROL_RANGES.brightness.max,
    contrast: CONVERSION_CONTROL_RANGES.contrast.min,
    sharpness: CONVERSION_CONTROL_RANGES.sharpness.max,
    ditherStrength: CONVERSION_CONTROL_RANGES.ditherStrength.max
  });

  // Reset restores every field to initial factory default
  const reset = resetConversionSettings();
  assert.deepEqual(reset, createConversionSettings());
});

test('brightness, contrast, sharpness, and dither strength propagate predictably to output pixels', () => {
  // 1. Brightness changes output pixel white density
  const darkGradient = makeRgbaFrame(0, 0, 0);
  for (let y = 0; y < MONO_HEIGHT; y++) {
    for (let x = 0; x < MONO_WIDTH; x++) {
      const v = Math.round(50 + (x / MONO_WIDTH) * 90);
      setPixelRgb(darkGradient, x, y, v, v, v);
    }
  }
  const sumWhite = (pixels) => pixels.reduce((acc, bit) => acc + bit, 0);
  const brightLow = processFrameToMono(
    { data: darkGradient, pixelFormat: 'rgba' },
    toMonoProcessorOptions({ profile: 'photo', brightness: -40 })
  );
  const brightHigh = processFrameToMono(
    { data: darkGradient, pixelFormat: 'rgba' },
    toMonoProcessorOptions({ profile: 'photo', brightness: 40 })
  );
  assert.ok(sumWhite(brightHigh.pixels) > sumWhite(brightLow.pixels) + 1000, 'Expected higher brightness to raise white pixel count');

  // 2. Contrast separates mid-gray dark vs light bands cleanly without dimming highlights
  const bands = makeRgbaFrame(128, 128, 128);
  for (let y = 0; y < MONO_HEIGHT; y++) {
    for (let x = 0; x < 64; x++) setPixelRgb(bands, x, y, 108, 108, 108);
    for (let x = 64; x < 128; x++) setPixelRgb(bands, x, y, 148, 148, 148);
  }
  const contrastLow = processFrameToMono(
    { data: bands, pixelFormat: 'rgba' },
    toMonoProcessorOptions({ profile: 'photo', contrast: -50, ditherStrength: 0.85 })
  );
  const contrastHigh = processFrameToMono(
    { data: bands, pixelFormat: 'rgba' },
    toMonoProcessorOptions({ profile: 'balanced', contrast: 50, ditherStrength: 0.85 })
  );
  const leftWhiteLow = contrastLow.pixels.slice(0, 128).filter((_, idx) => idx < 64).reduce((a, b) => a + b, 0);
  const rightWhiteLow = contrastLow.pixels.slice(0, 128).filter((_, idx) => idx >= 64).reduce((a, b) => a + b, 0);
  const leftWhiteHigh = contrastHigh.pixels.slice(0, 128).filter((_, idx) => idx < 64).reduce((a, b) => a + b, 0);
  const rightWhiteHigh = contrastHigh.pixels.slice(0, 128).filter((_, idx) => idx >= 64).reduce((a, b) => a + b, 0);
  assert.ok(leftWhiteHigh <= 3, `Expected left dark band almost solid black, got ${leftWhiteHigh}/64 white`);
  assert.ok(rightWhiteHigh >= 61, `Expected right light band almost solid white, got ${rightWhiteHigh}/64 white`);
  assert.ok(rightWhiteHigh - leftWhiteHigh > rightWhiteLow - leftWhiteLow);
  assert.ok(toMonoProcessorOptions({ contrast: 50 }).contrast > toMonoProcessorOptions({ contrast: -50 }).contrast);

  // 3. Sharpness enhances faint 1-px white line over dark midtone
  const faintLine = makeRgbaFrame(108, 108, 108);
  for (let x = 20; x < 108; x++) {
    setPixelRgb(faintLine, x, 32, 134, 134, 134);
  }
  const sharpSoft = processFrameToMono(
    { data: faintLine, pixelFormat: 'rgba' },
    toMonoProcessorOptions({ profile: 'photo', sharpness: -30, ditherStrength: 0 })
  );
  const sharpBoost = processFrameToMono(
    { data: faintLine, pixelFormat: 'rgba' },
    toMonoProcessorOptions({ profile: 'text', sharpness: 80, ditherStrength: 0 })
  );
  let softLineCount = 0;
  let boostLineCount = 0;
  for (let x = 20; x < 108; x++) {
    softLineCount += sharpSoft.pixels[32 * MONO_WIDTH + x];
    boostLineCount += sharpBoost.pixels[32 * MONO_WIDTH + x];
  }
  assert.ok(boostLineCount >= softLineCount, `Expected boosted sharpness line count (${boostLineCount}) >= softened (${softLineCount})`);

  // 4. Dither strength switches crisp threshold (0%) vs textured halftone (100%)
  const smoothMid = makeRgbaFrame(165, 165, 165);
  const noDither = processFrameToMono(
    { data: smoothMid, pixelFormat: 'rgba' },
    toMonoProcessorOptions({ profile: 'balanced', ditherStrength: 0 })
  );
  const fullDither = processFrameToMono(
    { data: smoothMid, pixelFormat: 'rgba' },
    toMonoProcessorOptions({ profile: 'balanced', ditherStrength: 1 })
  );
  const noDitherBlacks = noDither.pixels.filter((v) => v === 0).length;
  const fullDitherBlacks = fullDither.pixels.filter((v) => v === 0).length;
  assert.equal(noDitherBlacks, 0, 'Expected 0% dither on uniform 165 gray to render solid white without dots');
  assert.ok(fullDitherBlacks > 500, `Expected 100% dither on 165 gray to render halftone pattern, got ${fullDitherBlacks} black dots`);

  // Raising ditherStrength on high_contrast activates dithering cleanly instead of leaving it disabled
  const hcDithered = processFrameToMono(
    { data: smoothMid, pixelFormat: 'rgba' },
    toMonoProcessorOptions({ profile: 'high_contrast', ditherStrength: 0.9 })
  );
  assert.ok(hcDithered.pixels.filter((v) => v === 0).length > 100, 'Expected high_contrast with ditherStrength=0.9 to dither midtones');
});

test('resampleRgbaLanczosContain preserves contain padding, uniform tones, and 1:1 passthrough', () => {
  // 256x144 (16:9) uniform mid-gray source -> should center inside x=7..120 with zero leakage into padding
  const srcW = 256;
  const srcH = 144;
  const src = new Uint8ClampedArray(srcW * srcH * 4);
  for (let i = 0; i < srcW * srcH; i++) {
    const p = i * 4;
    src[p] = 175;
    src[p + 1] = 175;
    src[p + 2] = 175;
    src[p + 3] = 255;
  }
  const { data: resampled, contentRect } = resampleRgbaLanczosContain(src, srcW, srcH, MONO_WIDTH, MONO_HEIGHT);
  assert.deepEqual(contentRect, { x: 7, y: 0, width: 114, height: 64 });

  // Strict zero padding outside contain rect, exact preserved flat luminance inside interior
  for (let y = 0; y < MONO_HEIGHT; y++) {
    for (let x = 0; x < MONO_WIDTH; x++) {
      const p = (y * MONO_WIDTH + x) * 4;
      if (x < contentRect.x || x >= contentRect.x + contentRect.width) {
        assert.equal(resampled[p], 0);
        assert.equal(resampled[p + 3], 255);
      } else {
        assert.equal(resampled[p], 175);
      }
    }
  }

  // Exact 1:1 passthrough
  const exact = makeRgbaFrame(90, 120, 150);
  const passthrough = resampleRgbaLanczosContain(exact, MONO_WIDTH, MONO_HEIGHT);
  assert.equal(passthrough.data[0], 90);
  assert.equal(passthrough.data[1], 120);
  assert.equal(passthrough.data[2], 150);
});

test('preview and export share identical monochrome options contract and frozen export snapshot isolation', async () => {
  let authoritativeSettings = createConversionSettings({
    profile: 'text',
    brightness: 12,
    contrast: 20,
    sharpness: 30,
    ditherStrength: 0.35
  });
  const frozenSnapshot = snapshotConversionSettings(authoritativeSettings);
  const frozenOptions = toMonoProcessorOptions(frozenSnapshot);
  assert.equal(Object.isFrozen(frozenSnapshot), true);
  assert.equal(Object.isFrozen(frozenOptions), true);

  // Build identical 128x64 source pixel frame (`rgb24` and `rgba`) representing resized frame input
  const rgbFrame = new Uint8Array(MONO_PIXELS * 3);
  const rgbaFrame = new Uint8ClampedArray(MONO_PIXELS * 4);
  for (let y = 0; y < MONO_HEIGHT; y++) {
    for (let x = 0; x < MONO_WIDTH; x++) {
      const idx = y * MONO_WIDTH + x;
      const val = (x >= 30 && x < 90 && y >= 24 && y < 38) ? 185 : 55;
      rgbFrame[idx * 3] = val;
      rgbFrame[idx * 3 + 1] = val;
      rgbFrame[idx * 3 + 2] = val;
      rgbaFrame[idx * 4] = val;
      rgbaFrame[idx * 4 + 1] = val;
      rgbaFrame[idx * 4 + 2] = val;
      rgbaFrame[idx * 4 + 3] = 255;
    }
  }

  // Preview frame processing
  const contentRect = computeContainRect(1920, 1080, MONO_WIDTH, MONO_HEIGHT);
  const previewResult = ditherAndPack(
    { data: rgbaFrame, width: MONO_WIDTH, height: MONO_HEIGHT },
    { ...frozenOptions, contentRect }
  );

  // Simulate two-frame export where user mutates authoritative UI settings mid-export (during frame 1 progress)
  const twoFramesRgb = new Uint8Array(rgbFrame.length * 2);
  twoFramesRgb.set(rgbFrame, 0);
  twoFramesRgb.set(rgbFrame, rgbFrame.length);

  const exportedBlob = await encodeRgbFrames(twoFramesRgb, {
    fps: 5,
    durationMs: 400,
    sourceWidth: 1920,
    sourceHeight: 1080,
    profile: frozenSnapshot.profile,
    monoOptions: frozenOptions,
    onProgress: () => {
      authoritativeSettings = resetConversionSettings();
    }
  });

  const exportedBytes = new Uint8Array(await exportedBlob.arrayBuffer());
  const validation = validateRJV1(exportedBytes);
  assert.equal(validation.valid, true);
  assert.equal(validation.frameCount, 2);

  // Both frames in the exported RJV1 must match the preview result using the frozen snapshot (not reset mid-export!)
  const frame0Bytes = exportedBytes.subarray(40, 40 + MONO_FRAME_BYTES);
  const frame1Bytes = exportedBytes.subarray(40 + MONO_FRAME_BYTES, 40 + 2 * MONO_FRAME_BYTES);
  assert.deepEqual(frame0Bytes, previewResult.packed);
  assert.deepEqual(frame1Bytes, previewResult.packed);
});

test('UI contract: main.js and style.css wire conversion controls, readouts, preview refresh, and export snapshots', async () => {
  const mainSource = await readFile(new URL('../main.js', import.meta.url), 'utf8');
  const styleSource = await readFile(new URL('../style.css', import.meta.url), 'utf8');

  for (const id of [
    'id="mono-profile"',
    'id="mono-brightness"',
    'id="mono-contrast"',
    'id="mono-sharpness"',
    'id="mono-dither"',
    'id="mono-reset"',
    'id="mono-brightness-value"',
    'id="mono-contrast-value"',
    'id="mono-sharpness-value"',
    'id="mono-dither-value"'
  ]) {
    assert.ok(mainSource.includes(id), `Expected ${id} in main.js`);
  }

  for (const symbol of [
    'createConversionSettings',
    'selectConversionProfile',
    'resetConversionSettings',
    'snapshotConversionSettings',
    'toMonoProcessorOptions',
    'resampleRgbaLanczosContain',
    'refreshActiveOledPreview'
  ]) {
    assert.ok(mainSource.includes(symbol), `Expected ${symbol} integration in main.js`);
  }

  assert.match(styleSource, /\.mono-controls-grid/);
  assert.match(styleSource, /\.mono-slider/);
});

test('LSB-first packXbmBytes encodes 128x64 (1,024 bytes) for U8g2 drawXBM without altering MSB-first RJV1 packMonoPixels', () => {
  const pixels = new Uint8Array(MONO_PIXELS);
  // Set top-left pixel (x=0, y=0) -> byte 0 bit 0 in XBM (0x01), bit 7 in RJV1 bitmap (0x80)
  pixels[0] = 1;
  // Set (x=7, y=0) -> byte 0 bit 7 in XBM (0x80), bit 0 in RJV1 bitmap (0x01)
  pixels[7] = 1;
  // Set (x=1, y=0) -> byte 0 bit 1 (0x02) -> combined byte 0 = 0x83
  pixels[1] = 1;
  // Set bottom-right pixel (x=127, y=63) -> last byte (1023) bit 7 (0x80)
  pixels[MONO_PIXELS - 1] = 1;

  const xbm = packXbmBytes(pixels, MONO_WIDTH, MONO_HEIGHT);
  assert.equal(xbm.byteLength, 1024);
  assert.equal(xbm[0], 0x83);
  assert.equal(xbm[1023], 0x80);

  // Confirm RJV1 video MSB-first packer still encodes the same top row byte differently (0xC1)
  const rjvPacked = packMonoPixels(pixels);
  assert.equal(rjvPacked.byteLength, 1024);
  assert.equal(rjvPacked[0], 0xC1);

  // Roundtrip decode preserves all pixels accurately
  const roundtrip = unpackXbmBytes(xbm, MONO_WIDTH, MONO_HEIGHT);
  assert.deepEqual(roundtrip, pixels);
});
