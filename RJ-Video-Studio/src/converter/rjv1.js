import {
  computeContainRect,
  createMonoWorkspace,
  DEFAULT_MONO_PROFILE,
  MONO_FRAME_BYTES,
  MONO_HEIGHT,
  MONO_WIDTH,
  processFrameToMono
} from './monochrome.js';

export const RJV1 = Object.freeze({
  HEADER_SIZE: 40,
  WIDTH: MONO_WIDTH,
  HEIGHT: MONO_HEIGHT,
  FRAME_SIZE: MONO_FRAME_BYTES,
  VERSION: 1,
  PIXEL_FORMAT_MONO_1BPP: 1,
  MAX_FPS: 10,
  MAX_FRAMES: 600,
  MAX_DURATION_SECONDS: 60
});

function waitForSeek(video, time) {
  if (Math.abs(video.currentTime - time) < 0.0005) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const onSeeked = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('The browser could not decode a video frame.'));
    };
    const cleanup = () => {
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
    };
    video.addEventListener('seeked', onSeeked, { once: true });
    video.addEventListener('error', onError, { once: true });
    video.currentTime = time;
  });
}

function renderFitFrame(video, canvas, context) {
  const rect = computeContainRect(video.videoWidth, video.videoHeight, RJV1.WIDTH, RJV1.HEIGHT);
  context.fillStyle = '#000';
  context.fillRect(0, 0, RJV1.WIDTH, RJV1.HEIGHT);
  context.drawImage(video, rect.x, rect.y, rect.width, rect.height);
  return { image: context.getImageData(0, 0, RJV1.WIDTH, RJV1.HEIGHT), contentRect: rect };
}

export function ditherAndPack(imageData, options = {}) {
  const { packed, pixels } = processFrameToMono(
    {
      data: imageData.data,
      pixelFormat: 'rgba',
      width: imageData.width ?? RJV1.WIDTH,
      height: imageData.height ?? RJV1.HEIGHT
    },
    options
  );
  return { packed, pixels };
}

function createHeader({ fps, frameCount, durationMs, videoId }) {
  const header = new ArrayBuffer(RJV1.HEADER_SIZE);
  const view = new DataView(header);
  const bytes = new Uint8Array(header);
  bytes.set([0x52, 0x4a, 0x56, 0x31], 0); // ASCII "RJV1"
  view.setUint8(4, RJV1.VERSION);
  view.setUint8(5, RJV1.HEADER_SIZE);
  view.setUint16(6, RJV1.WIDTH, true);
  view.setUint16(8, RJV1.HEIGHT, true);
  view.setUint8(10, fps);
  view.setUint8(11, RJV1.PIXEL_FORMAT_MONO_1BPP);
  view.setUint32(12, frameCount, true);
  view.setUint32(16, RJV1.FRAME_SIZE, true);
  view.setUint32(20, durationMs, true);
  view.setUint16(24, 0, true); // flags
  // Bytes 26-31 are reserved and remain zero.
  bytes.set(videoId, 32);
  return bytes;
}

export async function convertVideoToRJV1(video, { fps, duration, onProgress = () => {}, onFrame = () => {} }) {
  if (!video.videoWidth || !video.videoHeight) throw new Error('Video metadata is not ready.');
  if (![1, 2, 5, 10].includes(fps)) throw new Error('Choose 1, 2, 5, or 10 FPS.');
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('Video duration is invalid.');

  const safeDuration = Math.min(duration, RJV1.MAX_DURATION_SECONDS);
  const frameCount = Math.min(Math.ceil(safeDuration * fps), RJV1.MAX_FRAMES);
  if (frameCount < 1) throw new Error('The video is too short to convert.');

  const canvas = document.createElement('canvas');
  canvas.width = RJV1.WIDTH;
  canvas.height = RJV1.HEIGHT;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('Canvas is not available in this browser.');

  const videoId = new Uint8Array(8);
  crypto.getRandomValues(videoId);
  const header = createHeader({
    fps,
    frameCount,
    durationMs: Math.round(safeDuration * 1000),
    videoId
  });

  const chunks = [header];
  const originalTime = video.currentTime;
  const workspace = createMonoWorkspace(RJV1.WIDTH, RJV1.HEIGHT);
  try {
    for (let frame = 0; frame < frameCount; frame++) {
      const time = Math.min(frame / fps, Math.max(0, safeDuration - 0.001));
      await waitForSeek(video, time);
      const { image, contentRect } = renderFitFrame(video, canvas, context);
      const { packed, pixels } = ditherAndPack(image, {
        contentRect,
        workspace
      });
      chunks.push(packed);
      onFrame(pixels);
      onProgress(frame + 1, frameCount);
      // Yield to the UI so progress and preview remain responsive.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  } finally {
    try {
      await waitForSeek(video, Math.min(originalTime, Math.max(0, video.duration - 0.001)));
    } catch {
      // Preserve the conversion result even if restoring the preview position fails.
    }
  }

  return new Blob(chunks, { type: 'application/octet-stream' });
}

export function makeOutputName(inputName) {
  const base = inputName.replace(/\.[^.]+$/, '').trim() || 'RJ_Video';
  return `${base}.rjv`;
}

export function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/** Validate an RJV1 file before library import or device transfer. */
export function validateRJV1(input) {
  const bytes = input instanceof Uint8Array ? input : input instanceof ArrayBuffer ? new Uint8Array(input) : null;
  if (!bytes) return { valid: false, error: 'Expected an ArrayBuffer or Uint8Array.' };
  if (bytes.byteLength < RJV1.HEADER_SIZE) return { valid: false, error: 'File is shorter than the RJV1 header.' };
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic !== 'RJV1') return { valid: false, error: 'Invalid RJV1 magic signature.' };
  if (view.getUint8(4) !== RJV1.VERSION) return { valid: false, error: 'Unsupported RJV1 version.' };
  const headerSize = view.getUint8(5);
  const width = view.getUint16(6, true);
  const height = view.getUint16(8, true);
  const fps = view.getUint8(10);
  const pixelFormat = view.getUint8(11);
  const frameCount = view.getUint32(12, true);
  const frameSize = view.getUint32(16, true);
  const durationMs = view.getUint32(20, true);
  if (headerSize !== RJV1.HEADER_SIZE) return { valid: false, error: 'Unsupported RJV1 header size.' };
  if (width !== RJV1.WIDTH || height !== RJV1.HEIGHT) return { valid: false, error: 'RJV1 dimensions must be 128x64.' };
  if (![1, 2, 5, 10].includes(fps)) return { valid: false, error: 'Unsupported RJV1 frame rate.' };
  if (pixelFormat !== RJV1.PIXEL_FORMAT_MONO_1BPP) return { valid: false, error: 'Unsupported RJV1 pixel format.' };
  if (frameCount < 1 || frameCount > RJV1.MAX_FRAMES) return { valid: false, error: 'RJV1 frame count is outside the supported range.' };
  if (frameSize !== RJV1.FRAME_SIZE) return { valid: false, error: 'RJV1 frame size must be 1024 bytes.' };
  if (durationMs < 1 || durationMs > RJV1.MAX_DURATION_SECONDS * 1000) return { valid: false, error: 'RJV1 duration is outside the supported range.' };
  const expectedSize = headerSize + frameCount * frameSize;
  if (bytes.byteLength !== expectedSize) return { valid: false, error: 'RJV1 file length does not match its frame count.' };
  const videoId = Array.from(bytes.subarray(32, 40), (value) => value.toString(16).padStart(2, '0')).join('');
  return { valid: true, headerSize, width, height, fps, frameCount, frameSize, durationMs, videoId, fileSize: bytes.byteLength };
}

async function encodeRawFrames(rawFrames, pixelFormat, channels, {
  fps,
  durationMs,
  sourceWidth,
  sourceHeight,
  monoOptions,
  profile = monoOptions?.profile ?? DEFAULT_MONO_PROFILE,
  onProgress = () => {},
  onFrame = () => {}
}) {
  if (!(rawFrames instanceof Uint8Array)) {
    throw new Error(`Expected ${pixelFormat} frame bytes.`);
  }
  const pixelsPerFrame = RJV1.WIDTH * RJV1.HEIGHT;
  const bytesPerFrame = pixelsPerFrame * channels;
  if (!rawFrames.length || rawFrames.length % bytesPerFrame !== 0) {
    throw new Error('Decoded frame data is incomplete.');
  }
  if (![1, 2, 5, 10].includes(fps)) {
    throw new Error('Choose 1, 2, 5, or 10 FPS.');
  }
  const frameCount = rawFrames.length / bytesPerFrame;
  if (frameCount > RJV1.MAX_FRAMES) {
    throw new Error('The decoded video exceeds 600 frames.');
  }

  const videoId = new Uint8Array(8);
  crypto.getRandomValues(videoId);
  const header = createHeader({
    fps,
    frameCount,
    durationMs: Math.max(1, Math.min(60000, Math.round(durationMs))),
    videoId
  });
  const output = new Uint8Array(RJV1.HEADER_SIZE + frameCount * RJV1.FRAME_SIZE);
  output.set(header, 0);

  const contentRect = sourceWidth && sourceHeight
    ? computeContainRect(sourceWidth, sourceHeight, RJV1.WIDTH, RJV1.HEIGHT)
    : undefined;
  const workspace = createMonoWorkspace(RJV1.WIDTH, RJV1.HEIGHT);

  for (let frame = 0; frame < frameCount; frame++) {
    const frameStart = frame * bytesPerFrame;
    const frameBytes = rawFrames.subarray(frameStart, frameStart + bytesPerFrame);
    const { packed, pixels } = processFrameToMono(
      {
        data: frameBytes,
        pixelFormat,
        width: RJV1.WIDTH,
        height: RJV1.HEIGHT
      },
      {
        ...monoOptions,
        profile,
        contentRect,
        workspace
      }
    );
    output.set(packed, RJV1.HEADER_SIZE + frame * RJV1.FRAME_SIZE);
    onFrame(pixels);
    onProgress(frame + 1, frameCount);
    if (frame % 8 === 7) await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return new Blob([output], { type: 'application/octet-stream' });
}

/** Pack FFmpeg's 24-bit RGB raw frames into an RJV1 file through the monochrome pipeline. */
export async function encodeRgbFrames(rgbFrames, options) {
  return encodeRawFrames(rgbFrames, 'rgb24', 3, options);
}

/** Pack FFmpeg's 8-bit grayscale raw frames into an RJV1 file through the monochrome pipeline. */
export async function encodeGrayFrames(grayFrames, options) {
  return encodeRawFrames(grayFrames, 'gray', 1, options);
}
