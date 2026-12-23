export const MONO_WIDTH = 128;
export const MONO_HEIGHT = 64;
export const MONO_PIXELS = MONO_WIDTH * MONO_HEIGHT;
export const MONO_FRAME_BYTES = 1024;
export const DEFAULT_MONO_PROFILE = 'balanced';

export const MONO_PROFILES = Object.freeze({
  balanced: Object.freeze({
    id: 'balanced',
    ditherMode: 'atkinson',
    serpentine: true,
    ditherStrength: 0.85,
    edgeDamping: 0.8,
    adaptiveWeight: 0.68,
    autoStretch: 0.45,
    maxAutoGain: 1.8,
    brightness: 0,
    contrast: 1.12,
    gamma: 0.96,
    denoiseStrength: 0.38,
    denoiseRange: 34,
    sharpness: 0.5,
    haloMargin: 14,
    chromaBoost: 0.85,
    temporalStability: 0
  }),
  text: Object.freeze({
    id: 'text',
    ditherMode: 'atkinson',
    serpentine: true,
    ditherStrength: 0.4,
    edgeDamping: 0.95,
    adaptiveWeight: 0.92,
    autoStretch: 0.5,
    maxAutoGain: 1.9,
    brightness: 0,
    contrast: 1.2,
    gamma: 0.95,
    denoiseStrength: 0.52,
    denoiseRange: 40,
    sharpness: 0.72,
    haloMargin: 10,
    chromaBoost: 1.15,
    temporalStability: 0
  }),
  high_contrast: Object.freeze({
    id: 'high_contrast',
    ditherMode: 'none',
    serpentine: false,
    ditherStrength: 0,
    edgeDamping: 1,
    adaptiveWeight: 0.96,
    autoStretch: 0.6,
    maxAutoGain: 2.1,
    brightness: 0,
    contrast: 1.28,
    gamma: 1,
    denoiseStrength: 0.45,
    denoiseRange: 36,
    sharpness: 0.68,
    haloMargin: 10,
    chromaBoost: 1.15,
    temporalStability: 0
  }),
  photo: Object.freeze({
    id: 'photo',
    ditherMode: 'floyd_steinberg',
    serpentine: true,
    ditherStrength: 0.94,
    edgeDamping: 0.32,
    adaptiveWeight: 0.22,
    autoStretch: 0.45,
    maxAutoGain: 1.7,
    brightness: 0,
    contrast: 1.08,
    gamma: 0.95,
    denoiseStrength: 0.25,
    denoiseRange: 22,
    sharpness: 0.3,
    haloMargin: 14,
    chromaBoost: 0.5,
    temporalStability: 0
  })
});

export const CONVERSION_CONTROL_RANGES = Object.freeze({
  brightness: Object.freeze({ min: -60, max: 60, step: 2, default: 0 }),
  contrast: Object.freeze({ min: -50, max: 50, step: 5, default: 0 }),
  sharpness: Object.freeze({ min: -50, max: 80, step: 5, default: 0 }),
  ditherStrength: Object.freeze({
    min: 0,
    max: 1,
    step: 0.01,
    default: MONO_PROFILES[DEFAULT_MONO_PROFILE].ditherStrength
  })
});

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

function snapControlValue(value, range) {
  if (!Number.isFinite(value)) return range.default;
  const clamped = clamp(value, range.min, range.max);
  const snapped = Math.round(clamped / range.step) * range.step;
  return Number(clamp(snapped, range.min, range.max).toFixed(4));
}

export function normalizeConversionSettings(settings = {}) {
  const profile = typeof settings?.profile === 'string' && MONO_PROFILES[settings.profile]
    ? settings.profile
    : DEFAULT_MONO_PROFILE;
  const profileDefaultDither = MONO_PROFILES[profile].ditherStrength;
  const rawDither = settings?.ditherStrength;
  return {
    profile,
    brightness: snapControlValue(settings?.brightness, CONVERSION_CONTROL_RANGES.brightness),
    contrast: snapControlValue(settings?.contrast, CONVERSION_CONTROL_RANGES.contrast),
    sharpness: snapControlValue(settings?.sharpness, CONVERSION_CONTROL_RANGES.sharpness),
    ditherStrength: Number.isFinite(rawDither)
      ? snapControlValue(rawDither, CONVERSION_CONTROL_RANGES.ditherStrength)
      : profileDefaultDither
  };
}

export function createConversionSettings(initial = {}) {
  return normalizeConversionSettings(initial);
}

export function selectConversionProfile(currentSettings, profileId) {
  const nextProfile = typeof profileId === 'string' && MONO_PROFILES[profileId]
    ? profileId
    : DEFAULT_MONO_PROFILE;
  return normalizeConversionSettings({
    ...currentSettings,
    profile: nextProfile,
    ditherStrength: MONO_PROFILES[nextProfile].ditherStrength
  });
}

export function resetConversionSettings() {
  return normalizeConversionSettings({
    profile: DEFAULT_MONO_PROFILE,
    brightness: CONVERSION_CONTROL_RANGES.brightness.default,
    contrast: CONVERSION_CONTROL_RANGES.contrast.default,
    sharpness: CONVERSION_CONTROL_RANGES.sharpness.default,
    ditherStrength: MONO_PROFILES[DEFAULT_MONO_PROFILE].ditherStrength
  });
}

export function snapshotConversionSettings(settings) {
  return Object.freeze(normalizeConversionSettings(settings));
}

/**
 * Convert UI adjustment settings `{ profile, brightness, contrast, sharpness, ditherStrength }`
 * into clamped DSP engine parameters without breaking direct raw parameter callers.
 */
export function toMonoProcessorOptions(settings = {}) {
  const normalized = normalizeConversionSettings(settings);
  const preset = MONO_PROFILES[normalized.profile];
  return Object.freeze({
    profile: normalized.profile,
    brightness: clamp(preset.brightness + normalized.brightness, -100, 100),
    contrast: clamp(preset.contrast * (1 + normalized.contrast / 100), 0.3, 2.5),
    sharpness: clamp(preset.sharpness + normalized.sharpness / 100, 0, 1.8),
    ditherStrength: normalized.ditherStrength
  });
}

/**
 * Resolve full contain geometry matching FFmpeg's `force_original_aspect_ratio=decrease`
 * and Canvas preview layout inside a 128x64 OLED frame.
 */
export function computeContainRect(
  sourceWidth,
  sourceHeight,
  targetWidth = MONO_WIDTH,
  targetHeight = MONO_HEIGHT
) {
  if (
    !Number.isFinite(sourceWidth) ||
    !Number.isFinite(sourceHeight) ||
    sourceWidth <= 0 ||
    sourceHeight <= 0
  ) {
    return { x: 0, y: 0, width: targetWidth, height: targetHeight };
  }
  const scale = Math.min(targetWidth / sourceWidth, targetHeight / sourceHeight);
  const width = Math.max(1, Math.min(targetWidth, Math.round(sourceWidth * scale)));
  const height = Math.max(1, Math.min(targetHeight, Math.round(sourceHeight * scale)));
  const x = Math.floor((targetWidth - width) / 2);
  const y = Math.floor((targetHeight - height) / 2);
  return { x, y, width, height };
}

export function sanitizeContentRect(rect, frameWidth = MONO_WIDTH, frameHeight = MONO_HEIGHT) {
  if (!rect) return { x: 0, y: 0, width: frameWidth, height: frameHeight };
  const x0 = clamp(Math.floor(rect.x || 0), 0, frameWidth - 1);
  const y0 = clamp(Math.floor(rect.y || 0), 0, frameHeight - 1);
  const x1 = clamp(Math.round((rect.x || 0) + (rect.width ?? frameWidth)), x0 + 1, frameWidth);
  const y1 = clamp(Math.round((rect.y || 0) + (rect.height ?? frameHeight)), y0 + 1, frameHeight);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

export function resolveMonoOptions(options = {}) {
  const profileKey = typeof options.profile === 'string' && MONO_PROFILES[options.profile]
    ? options.profile
    : DEFAULT_MONO_PROFILE;
  const preset = MONO_PROFILES[profileKey];
  const ditherStrength = clamp(options.ditherStrength ?? preset.ditherStrength, 0, 1);
  let ditherMode = options.ditherMode ?? preset.ditherMode;
  if (ditherMode === 'none' && ditherStrength > 0 && options.ditherMode === undefined) {
    ditherMode = 'atkinson';
  }
  return {
    ...preset,
    ...options,
    profile: profileKey,
    ditherMode,
    ditherStrength
  };
}

/**
 * Reusable typed-array scratchpad to prevent per-frame heap churn during multi-frame exports.
 */
export function createMonoWorkspace(width = MONO_WIDTH, height = MONO_HEIGHT) {
  const pixelCount = width * height;
  const strideW = width + 1;
  const strideH = height + 1;
  return {
    width,
    height,
    histogram: new Uint32Array(256),
    luma: new Float32Array(pixelCount),
    denoised: new Float32Array(pixelCount),
    enhanced: new Float32Array(pixelCount),
    work: new Float32Array(pixelCount),
    edgeMap: new Float32Array(pixelCount),
    localThresh: new Float32Array(pixelCount),
    contrastConf: new Float32Array(pixelCount),
    integralSum: new Float64Array(strideW * strideH),
    integralSqSum: new Float64Array(strideW * strideH),
    prevEnhanced: new Float32Array(pixelCount),
    hasPrevFrame: false
  };
}

function lumaAtRgb(data, offset) {
  return data[offset] * 0.2126 + data[offset + 1] * 0.7152 + data[offset + 2] * 0.0722;
}

function extractEnhancedLuma(data, pixelFormat, width, rect, chromaBoost, luma) {
  const stride = pixelFormat === 'rgba' ? 4 : pixelFormat === 'rgb24' ? 3 : 1;
  const x0 = rect.x;
  const y0 = rect.y;
  const x1 = x0 + rect.width;
  const y1 = y0 + rect.height;

  if (stride === 1) {
    for (let y = y0; y < y1; y++) {
      const rowOffset = y * width;
      for (let x = x0; x < x1; x++) {
        luma[rowOffset + x] = data[rowOffset + x];
      }
    }
    return;
  }

  for (let y = y0; y < y1; y++) {
    const rowOffset = y * width;
    const upY = y > y0 ? y - 1 : y;
    const downY = y + 1 < y1 ? y + 1 : y;
    for (let x = x0; x < x1; x++) {
      const idx = rowOffset + x;
      const p = idx * stride;
      const r = data[p];
      const g = data[p + 1];
      const b = data[p + 2];
      let yVal = lumaAtRgb(data, p);

      if (chromaBoost > 0) {
        let nr = 0;
        let ng = 0;
        let nb = 0;
        let nCount = 0;
        const wy0 = y > y0 + 1 ? y - 2 : y0;
        const wy1 = y + 2 < y1 ? y + 2 : y1 - 1;
        const wx0 = x > x0 + 1 ? x - 2 : x0;
        const wx1 = x + 2 < x1 ? x + 2 : x1 - 1;
        for (let ny = wy0; ny <= wy1; ny++) {
          const nRow = ny * width;
          for (let nx = wx0; nx <= wx1; nx++) {
            const np = (nRow + nx) * stride;
            nr += data[np];
            ng += data[np + 1];
            nb += data[np + 2];
            nCount++;
          }
        }
        nr /= nCount;
        ng /= nCount;
        nb /= nCount;

        const dr = r - nr;
        const dg = g - ng;
        const db = b - nb;
        const colorContrast = Math.sqrt((dr * dr + dg * dg + db * db) / 3);
        const dY = dr * 0.2126 + dg * 0.7152 + db * 0.0722;

        if (colorContrast > 10 && Math.abs(dY) < 42) {
          const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
          const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
          const satC = maxC - minC;

          const maxN = nr > ng ? (nr > nb ? nr : nb) : (ng > nb ? ng : nb);
          const minN = nr < ng ? (nr < nb ? nr : nb) : (ng < nb ? ng : nb);
          const satN = maxN - minN;

          const equilumWeight = 1 - Math.abs(dY) / 42;
          const chromaSignal =
            0.48 * (dr - db) +
            0.3 * (maxC - maxN) +
            0.22 * (satC - satN);
          const nudge = clamp(chromaSignal * chromaBoost * 0.34 * equilumWeight, -64, 64);
          yVal = clamp(yVal + nudge, 0, 255);
        }
      }

      luma[idx] = yVal;
    }
  }
}

function applyTonalEnhancement(luma, width, rect, settings, histogram) {
  const x0 = rect.x;
  const y0 = rect.y;
  const x1 = x0 + rect.width;
  const y1 = y0 + rect.height;
  const activeCount = rect.width * rect.height;

  histogram.fill(0);
  for (let y = y0; y < y1; y++) {
    const rowOffset = y * width;
    for (let x = x0; x < x1; x++) {
      const bin = clamp(Math.round(luma[rowOffset + x]), 0, 255);
      histogram[bin]++;
    }
  }

  let pLow = 0;
  let pHigh = 255;
  if (settings.autoStretch > 0 && activeCount > 0) {
    // Keep narrow 0.2% extremes so sparse white/black subtitle strokes still count in scene range.
    const lowTarget = Math.max(1, Math.floor(activeCount * 0.002));
    const highTarget = Math.min(activeCount, Math.ceil(activeCount * 0.998));
    let cumulative = 0;
    let foundLow = false;
    for (let bin = 0; bin < 256; bin++) {
      cumulative += histogram[bin];
      if (!foundLow && cumulative >= lowTarget) {
        pLow = bin;
        foundLow = true;
      }
      if (cumulative >= highTarget) {
        pHigh = bin;
        break;
      }
    }
  }

  const span = pHigh - pLow;
  const stretchGain = span >= 20 ? Math.min(settings.maxAutoGain, 240 / span) : 1;
  const stretchBlend = span >= 20 ? clamp(settings.autoStretch, 0, 1) : 0;
  const mid = (pLow + pHigh) * 0.5;
  const targetMid = mid + 0.3 * (128 - mid);
  const contrast = settings.contrast;
  const brightness = settings.brightness;
  const gamma = settings.gamma;

  for (let y = y0; y < y1; y++) {
    const rowOffset = y * width;
    for (let x = x0; x < x1; x++) {
      const idx = rowOffset + x;
      let val = luma[idx];
      if (stretchBlend > 0) {
        const stretched = clamp((val - mid) * stretchGain + targetMid, 0, 255);
        val = val + stretchBlend * (stretched - val);
      }
      val = (val - 128) * contrast + 128 + brightness;
      val = clamp(val, 0, 255);
      if (gamma !== 1 && val > 0 && val < 255) {
        val = 255 * Math.pow(val / 255, gamma);
      }
      luma[idx] = clamp(val, 0, 255);
    }
  }
}

function applyDenoiseAndSharpen(luma, denoised, enhanced, edgeMap, width, rect, settings) {
  const x0 = rect.x;
  const y0 = rect.y;
  const x1 = x0 + rect.width;
  const y1 = y0 + rect.height;
  const maxX = x1 - 1;
  const maxY = y1 - 1;

  const denoiseStrength = clamp(settings.denoiseStrength, 0, 1);
  const denoiseRange = Math.max(4, settings.denoiseRange);

  if (denoiseStrength > 0) {
    for (let y = y0; y < y1; y++) {
      const rowOffset = y * width;
      const ym = y > y0 ? y - 1 : y;
      const yp = y < maxY ? y + 1 : y;
      for (let x = x0; x < x1; x++) {
        const xm = x > x0 ? x - 1 : x;
        const xp = x < maxX ? x + 1 : x;
        const idx = rowOffset + x;
        const center = luma[idx];

        let sum = center;
        let weightSum = 1;
        const twoSigmaSq = 2 * denoiseRange * denoiseRange;
        for (let ny = ym; ny <= yp; ny++) {
          const nRow = ny * width;
          for (let nx = xm; nx <= xp; nx++) {
            if (nx === x && ny === y) continue;
            const nVal = luma[nRow + nx];
            const diff = nVal - center;
            const weight = Math.exp(-(diff * diff) / twoSigmaSq);
            if (weight > 0.02) {
              sum += nVal * weight;
              weightSum += weight;
            }
          }
        }
        const filtered = sum / weightSum;
        denoised[idx] = center + denoiseStrength * (filtered - center);
      }
    }
  } else {
    for (let y = y0; y < y1; y++) {
      const rowOffset = y * width;
      for (let x = x0; x < x1; x++) {
        const idx = rowOffset + x;
        denoised[idx] = luma[idx];
      }
    }
  }

  const sharpAmount = Math.max(0, settings.sharpness);
  const haloMargin = Math.max(0, settings.haloMargin);

  for (let y = y0; y < y1; y++) {
    const rowOffset = y * width;
    const ym = y > y0 ? y - 1 : y;
    const yp = y < maxY ? y + 1 : y;
    for (let x = x0; x < x1; x++) {
      const xm = x > x0 ? x - 1 : x;
      const xp = x < maxX ? x + 1 : x;
      const idx = rowOffset + x;

      const c = denoised[idx];
      const n = denoised[ym * width + x];
      const s = denoised[yp * width + x];
      const w = denoised[rowOffset + xm];
      const e = denoised[rowOffset + xp];
      const nw = denoised[ym * width + xm];
      const ne = denoised[ym * width + xp];
      const sw = denoised[yp * width + xm];
      const se = denoised[yp * width + xp];

      const min3 = Math.min(c, n, s, w, e, nw, ne, sw, se);
      const max3 = Math.max(c, n, s, w, e, nw, ne, sw, se);
      const localSpan = max3 - min3;

      edgeMap[idx] = clamp((localSpan - 16) / 64, 0, 1);

      if (sharpAmount > 0) {
        const blur = (4 * c + 2 * (n + s + w + e) + (nw + ne + sw + se)) / 16;
        const detail = c - blur;
        if (Math.abs(detail) > 4) {
          const cored = detail - Math.sign(detail) * 4;
          const boosted = c + sharpAmount * cored;
          enhanced[idx] = clamp(
            boosted,
            Math.max(0, min3 - haloMargin),
            Math.min(255, max3 + haloMargin)
          );
          continue;
        }
      }
      enhanced[idx] = c;
    }
  }
}

function applyTemporalStabilization(enhanced, prevEnhanced, hasPrevFrame, width, rect, stability) {
  const x0 = rect.x;
  const y0 = rect.y;
  const x1 = x0 + rect.width;
  const y1 = y0 + rect.height;

  if (!hasPrevFrame || stability <= 0) {
    for (let y = y0; y < y1; y++) {
      const rowOffset = y * width;
      for (let x = x0; x < x1; x++) {
        const idx = rowOffset + x;
        prevEnhanced[idx] = enhanced[idx];
      }
    }
    return;
  }

  const blendCap = clamp(stability, 0, 0.65);
  const motionGate = 18;
  for (let y = y0; y < y1; y++) {
    const rowOffset = y * width;
    for (let x = x0; x < x1; x++) {
      const idx = rowOffset + x;
      const cur = enhanced[idx];
      const prev = prevEnhanced[idx];
      const delta = Math.abs(cur - prev);
      if (delta < motionGate) {
        const weight = blendCap * (1 - delta / motionGate);
        enhanced[idx] = cur + weight * (prev - cur);
      }
      prevEnhanced[idx] = enhanced[idx];
    }
  }
}

function computeLocalStats(enhanced, integralSum, integralSqSum, localThresh, contrastConf, width, height, rect) {
  const strideW = width + 1;
  integralSum.fill(0);
  integralSqSum.fill(0);

  const x0 = rect.x;
  const y0 = rect.y;
  const x1 = x0 + rect.width;
  const y1 = y0 + rect.height;

  for (let y = y0; y < y1; y++) {
    let rowSum = 0;
    let rowSqSum = 0;
    const rowOffset = y * width;
    const iRow = (y + 1) * strideW;
    const iPrev = y * strideW;
    for (let x = x0; x < x1; x++) {
      const v = enhanced[rowOffset + x];
      rowSum += v;
      rowSqSum += v * v;
      integralSum[iRow + x + 1] = integralSum[iPrev + x + 1] + rowSum;
      integralSqSum[iRow + x + 1] = integralSqSum[iPrev + x + 1] + rowSqSum;
    }
  }

  const radius = 4;
  const flatFloor = 12;
  const contrastSpan = 28;

  for (let y = y0; y < y1; y++) {
    const wy0 = Math.max(y0, y - radius);
    const wy1 = Math.min(y1 - 1, y + radius);
    const rowOffset = y * width;
    for (let x = x0; x < x1; x++) {
      const wx0 = Math.max(x0, x - radius);
      const wx1 = Math.min(x1 - 1, x + radius);
      const area = (wx1 - wx0 + 1) * (wy1 - wy0 + 1);

      const sum =
        integralSum[(wy1 + 1) * strideW + (wx1 + 1)] -
        integralSum[wy0 * strideW + (wx1 + 1)] -
        integralSum[(wy1 + 1) * strideW + wx0] +
        integralSum[wy0 * strideW + wx0];

      const sqSum =
        integralSqSum[(wy1 + 1) * strideW + (wx1 + 1)] -
        integralSqSum[wy0 * strideW + (wx1 + 1)] -
        integralSqSum[(wy1 + 1) * strideW + wx0] +
        integralSqSum[wy0 * strideW + wx0];

      const mean = sum / area;
      const variance = Math.max(0, sqSum / area - mean * mean);
      const stdDev = Math.sqrt(variance);
      const conf = clamp((stdDev - flatFloor) / (contrastSpan - flatFloor), 0, 1);

      const idx = rowOffset + x;
      contrastConf[idx] = conf;
      localThresh[idx] = 128 + conf * (mean - 128);
    }
  }
}

function addClampedError(work, edgeMap, idx, delta, edgeDamping) {
  const damped = delta * (1 - 0.55 * edgeDamping * edgeMap[idx]);
  work[idx] = clamp(work[idx] + damped, 0, 255);
}

function binarizeAndDither(enhanced, work, edgeMap, localThresh, contrastConf, width, height, rect, settings) {
  const x0 = rect.x;
  const y0 = rect.y;
  const x1 = x0 + rect.width;
  const y1 = y0 + rect.height;

  const pixels = new Uint8Array(width * height);
  for (let y = y0; y < y1; y++) {
    const rowOffset = y * width;
    for (let x = x0; x < x1; x++) {
      const idx = rowOffset + x;
      work[idx] = enhanced[idx];
    }
  }

  const mode = settings.ditherMode;
  const adaptiveWeight = clamp(settings.adaptiveWeight, 0, 1);
  const ditherStrength = clamp(settings.ditherStrength, 0, 1);
  const edgeDamping = clamp(settings.edgeDamping, 0, 1);
  const serpentine = Boolean(settings.serpentine);

  for (let y = y0; y < y1; y++) {
    const rowOffset = y * width;
    const dir = serpentine && ((y - y0) & 1) === 1 ? -1 : 1;
    const startX = dir === 1 ? x0 : x1 - 1;

    for (let x = startX; dir === 1 ? x < x1 : x >= x0; x += dir) {
      const idx = rowOffset + x;
      const edge = edgeMap[idx];
      const conf = contrastConf[idx];
      const localSignal = edge > conf ? edge : conf;
      const adaptBlend = clamp(adaptiveWeight * (0.3 + 0.7 * localSignal), 0, 1);
      const threshold = 128 + adaptBlend * (localThresh[idx] - 128);

      const oldVal = clamp(work[idx], 0, 255);
      const newVal = oldVal >= threshold ? 255 : 0;
      pixels[idx] = newVal === 255 ? 1 : 0;

      if (mode === 'none' || ditherStrength <= 0) continue;

      const spread = ditherStrength * (1 - edgeDamping * edge);
      if (spread <= 0.01) continue;

      const error = clamp(oldVal - newVal, -127, 127) * spread;

      if (mode === 'atkinson') {
        const eighth = error / 8;
        const xNext = x + dir;
        const xNext2 = x + 2 * dir;
        const xPrev = x - dir;
        if (xNext >= x0 && xNext < x1) {
          addClampedError(work, edgeMap, rowOffset + xNext, eighth, edgeDamping);
        }
        if (xNext2 >= x0 && xNext2 < x1) {
          addClampedError(work, edgeMap, rowOffset + xNext2, eighth, edgeDamping);
        }
        if (y + 1 < y1) {
          const nextRow = (y + 1) * width;
          if (xPrev >= x0 && xPrev < x1) {
            addClampedError(work, edgeMap, nextRow + xPrev, eighth, edgeDamping);
          }
          addClampedError(work, edgeMap, nextRow + x, eighth, edgeDamping);
          if (xNext >= x0 && xNext < x1) {
            addClampedError(work, edgeMap, nextRow + xNext, eighth, edgeDamping);
          }
        }
        if (y + 2 < y1) {
          addClampedError(work, edgeMap, (y + 2) * width + x, eighth, edgeDamping);
        }
      } else {
        const xNext = x + dir;
        const xPrev = x - dir;
        if (xNext >= x0 && xNext < x1) {
          addClampedError(work, edgeMap, rowOffset + xNext, (error * 7) / 16, edgeDamping);
        }
        if (y + 1 < y1) {
          const nextRow = (y + 1) * width;
          if (xPrev >= x0 && xPrev < x1) {
            addClampedError(work, edgeMap, nextRow + xPrev, (error * 3) / 16, edgeDamping);
          }
          addClampedError(work, edgeMap, nextRow + x, (error * 5) / 16, edgeDamping);
          if (xNext >= x0 && xNext < x1) {
            addClampedError(work, edgeMap, nextRow + xNext, error / 16, edgeDamping);
          }
        }
      }
    }
  }

  return pixels;
}

export function packMonoPixels(pixels) {
  const packed = new Uint8Array(MONO_FRAME_BYTES);
  for (let i = 0; i < pixels.length; i++) {
    if (pixels[i]) packed[i >> 3] |= 1 << (7 - (i & 7));
  }
  return packed;
}

/**
 * Pack 8,192 binary 128x64 pixels into a raw 1,024-byte LSB-first XBM bitmap
 * compatible with U8g2 `oled.drawXBM(0, 0, 128, 64, buffer)`.
 */
export function packXbmBytes(pixels, width = MONO_WIDTH, height = MONO_HEIGHT) {
  if (!pixels || width !== MONO_WIDTH || height !== MONO_HEIGHT || pixels.length !== MONO_PIXELS) {
    throw new Error(`XBM encoder expects ${MONO_WIDTH}x${MONO_HEIGHT} (${MONO_PIXELS}) pixels.`);
  }
  const xbm = new Uint8Array(MONO_FRAME_BYTES);
  for (let i = 0; i < MONO_PIXELS; i++) {
    if (pixels[i]) xbm[i >> 3] |= 1 << (i & 7);
  }
  return xbm;
}

/**
 * Unpack a raw 1,024-byte LSB-first XBM bitmap back into 8,192 binary 0/1 pixels.
 */
export function unpackXbmBytes(xbmBytes, width = MONO_WIDTH, height = MONO_HEIGHT) {
  if (!(xbmBytes instanceof Uint8Array) || width !== MONO_WIDTH || height !== MONO_HEIGHT || xbmBytes.byteLength !== MONO_FRAME_BYTES) {
    throw new Error(`XBM decoder expects a ${MONO_FRAME_BYTES}-byte buffer for ${MONO_WIDTH}x${MONO_HEIGHT}.`);
  }
  const pixels = new Uint8Array(MONO_PIXELS);
  for (let i = 0; i < MONO_PIXELS; i++) {
    pixels[i] = (xbmBytes[i >> 3] & (1 << (i & 7))) ? 1 : 0;
  }
  return pixels;
}

/**
 * Convert a single 128x64 raw pixel frame (`gray`, `rgb24`, or `rgba`) to 1-bpp packed
 * bitmap bytes and expanded pixel values using the improved RJ monochrome pipeline.
 */
export function processFrameToMono(frameInput, options = {}) {
  const data = frameInput?.data ?? frameInput;
  if (!data || typeof data.length !== 'number') {
    throw new Error('Expected frame pixel data.');
  }

  const width = options.width ?? frameInput?.width ?? MONO_WIDTH;
  const height = options.height ?? frameInput?.height ?? MONO_HEIGHT;
  if (width !== MONO_WIDTH || height !== MONO_HEIGHT) {
    throw new Error(`Monochrome processor expects ${MONO_WIDTH}x${MONO_HEIGHT} frames.`);
  }

  const expectedPixels = width * height;
  const pixelFormat = options.pixelFormat ?? frameInput?.pixelFormat ?? (
    data.length === expectedPixels * 4 ? 'rgba'
      : data.length === expectedPixels * 3 ? 'rgb24'
        : data.length === expectedPixels ? 'gray'
          : null
  );
  if (!pixelFormat) {
    throw new Error(`Unsupported pixel buffer length ${data.length} for ${width}x${height}.`);
  }

  const settings = resolveMonoOptions(options);
  const contentRect = options.contentRect
    ? sanitizeContentRect(options.contentRect, width, height)
    : options.sourceWidth && options.sourceHeight
      ? computeContainRect(options.sourceWidth, options.sourceHeight, width, height)
      : { x: 0, y: 0, width, height };

  const workspace = options.workspace ?? createMonoWorkspace(width, height);

  extractEnhancedLuma(data, pixelFormat, width, contentRect, settings.chromaBoost, workspace.luma);
  applyTonalEnhancement(workspace.luma, width, contentRect, settings, workspace.histogram);
  applyDenoiseAndSharpen(
    workspace.luma,
    workspace.denoised,
    workspace.enhanced,
    workspace.edgeMap,
    width,
    contentRect,
    settings
  );

  if (settings.temporalStability > 0) {
    applyTemporalStabilization(
      workspace.enhanced,
      workspace.prevEnhanced,
      workspace.hasPrevFrame,
      width,
      contentRect,
      settings.temporalStability
    );
    workspace.hasPrevFrame = true;
  } else {
    workspace.hasPrevFrame = false;
  }

  computeLocalStats(
    workspace.enhanced,
    workspace.integralSum,
    workspace.integralSqSum,
    workspace.localThresh,
    workspace.contrastConf,
    width,
    height,
    contentRect
  );

  const pixels = binarizeAndDither(
    workspace.enhanced,
    workspace.work,
    workspace.edgeMap,
    workspace.localThresh,
    workspace.contrastConf,
    width,
    height,
    contentRect,
    settings
  );
  const packed = packMonoPixels(pixels);

  return { packed, pixels, contentRect, profile: settings.profile };
}

function lanczosKernel(x, lobes = 3) {
  const ax = Math.abs(x);
  if (ax < 1e-6) return 1;
  if (ax >= lobes) return 0;
  const pix = Math.PI * x;
  return (Math.sin(pix) / pix) * (Math.sin(pix / lobes) / (pix / lobes));
}

/**
 * Pure-JS separable Lanczos-3 contain resampler (`srcWidth x srcHeight` RGBA -> `128x64` RGBA
 * with strict black padding outside the contain rectangle). Shared between preview verification
 * tests and the browser preview downscaling path.
 */
export function resampleRgbaLanczosContain(
  srcRgba,
  srcWidth,
  srcHeight,
  destWidth = MONO_WIDTH,
  destHeight = MONO_HEIGHT,
  options = {}
) {
  if (!srcRgba || srcWidth < 1 || srcHeight < 1) {
    throw new Error('Expected non-empty source RGBA frame for resampling.');
  }
  const rect = options.targetRect
    ? sanitizeContentRect(options.targetRect, destWidth, destHeight)
    : computeContainRect(srcWidth, srcHeight, destWidth, destHeight);

  const out = options.outputBuffer instanceof Uint8ClampedArray && options.outputBuffer.length === destWidth * destHeight * 4
    ? options.outputBuffer
    : new Uint8ClampedArray(destWidth * destHeight * 4);

  // Fill whole frame with opaque black padding first
  for (let i = 0; i < destWidth * destHeight; i++) {
    const p = i * 4;
    out[p] = 0;
    out[p + 1] = 0;
    out[p + 2] = 0;
    out[p + 3] = 255;
  }

  // Exact 1:1 copy fast-path (e.g. FFmpeg-extracted 128x64 fallback PNG)
  if (
    srcWidth === destWidth &&
    srcHeight === destHeight &&
    rect.x === 0 &&
    rect.y === 0 &&
    rect.width === destWidth &&
    rect.height === destHeight
  ) {
    out.set(srcRgba.subarray(0, destWidth * destHeight * 4));
    return { data: out, contentRect: rect };
  }

  const lobes = 3;
  const scaleX = srcWidth / rect.width;
  const scaleY = srcHeight / rect.height;
  const filterScaleX = Math.max(1, scaleX);
  const filterScaleY = Math.max(1, scaleY);
  const supportX = lobes * filterScaleX;
  const supportY = lobes * filterScaleY;

  const horizSize = rect.width * srcHeight * 3;
  const horiz = options.tempBuffer instanceof Float32Array && options.tempBuffer.length >= horizSize
    ? options.tempBuffer
    : new Float32Array(horizSize);

  // Pass 1: Horizontal Lanczos resampling (srcWidth x srcHeight -> rect.width x srcHeight)
  for (let ox = 0; ox < rect.width; ox++) {
    const srcCenter = (ox + 0.5) * scaleX - 0.5;
    const startX = Math.max(0, Math.floor(srcCenter - supportX));
    const endX = Math.min(srcWidth - 1, Math.ceil(srcCenter + supportX));

    for (let sy = 0; sy < srcHeight; sy++) {
      const srcRowOffset = sy * srcWidth;
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let wSum = 0;
      for (let ix = startX; ix <= endX; ix++) {
        const w = lanczosKernel((srcCenter - ix) / filterScaleX, lobes);
        const p = (srcRowOffset + ix) * 4;
        rSum += srcRgba[p] * w;
        gSum += srcRgba[p + 1] * w;
        bSum += srcRgba[p + 2] * w;
        wSum += w;
      }
      const invW = wSum > 1e-6 ? 1 / wSum : 1;
      const hIdx = (sy * rect.width + ox) * 3;
      horiz[hIdx] = rSum * invW;
      horiz[hIdx + 1] = gSum * invW;
      horiz[hIdx + 2] = bSum * invW;
    }
  }

  // Pass 2: Vertical Lanczos resampling (rect.width x srcHeight -> rect.width x rect.height inside rect)
  for (let oy = 0; oy < rect.height; oy++) {
    const srcCenter = (oy + 0.5) * scaleY - 0.5;
    const startY = Math.max(0, Math.floor(srcCenter - supportY));
    const endY = Math.min(srcHeight - 1, Math.ceil(srcCenter + supportY));
    const destRow = (rect.y + oy) * destWidth;

    for (let ox = 0; ox < rect.width; ox++) {
      let rSum = 0;
      let gSum = 0;
      let bSum = 0;
      let wSum = 0;
      for (let iy = startY; iy <= endY; iy++) {
        const w = lanczosKernel((srcCenter - iy) / filterScaleY, lobes);
        const hIdx = (iy * rect.width + ox) * 3;
        rSum += horiz[hIdx] * w;
        gSum += horiz[hIdx + 1] * w;
        bSum += horiz[hIdx + 2] * w;
        wSum += w;
      }
      const invW = wSum > 1e-6 ? 1 / wSum : 1;
      const p = (destRow + rect.x + ox) * 4;
      out[p] = clamp(Math.round(rSum * invW), 0, 255);
      out[p + 1] = clamp(Math.round(gSum * invW), 0, 255);
      out[p + 2] = clamp(Math.round(bSum * invW), 0, 255);
      out[p + 3] = 255;
    }
  }

  return { data: out, contentRect: rect };
}
