import { FFmpeg } from '@ffmpeg/ffmpeg';

let ffmpegInstance;
let loadingPromise;

// Match @ffmpeg/ffmpeg 0.12.15's default core and load ESM in its module worker.
const CORE_VERSION = '0.12.9';
const CORE_BASE = `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${CORE_VERSION}/dist/esm`;
const MAX_DIAGNOSTIC_LINES = 20;
const JAVASCRIPT_MIME_TYPES = new Set([
  'application/javascript',
  'application/ecmascript',
  'text/javascript',
  'text/ecmascript'
]);

export async function getFFmpeg(onLog = () => {}) {
  if (!ffmpegInstance) ffmpegInstance = new FFmpeg();
  const ffmpeg = ffmpegInstance;
  const logHandler = ({ message }) => onLog(message);
  ffmpeg.on('log', logHandler);
  try {
    if (!ffmpeg.loaded) {
      if (!loadingPromise) {
        loadingPromise = (async () => {
          let coreURL;
          let wasmURL;
          try {
            coreURL = await fetchFFmpegAsset(`${CORE_BASE}/ffmpeg-core.js`, 'text/javascript');
            wasmURL = await fetchFFmpegAsset(`${CORE_BASE}/ffmpeg-core.wasm`, 'application/wasm');
            console.info(`[RJ Video Studio] Loading FFmpeg core ${CORE_VERSION} (ES module).`);
            await ffmpeg.load({ coreURL, wasmURL });
            console.info(`[RJ Video Studio] FFmpeg core ${CORE_VERSION} loaded successfully.`);
          } finally {
            if (coreURL) URL.revokeObjectURL(coreURL);
            if (wasmURL) URL.revokeObjectURL(wasmURL);
          }
        })().catch((error) => {
          loadingPromise = null;
          throw error;
        });
      }
      await loadingPromise;
    }
    return ffmpeg;
  } catch (error) {
    throw createFFmpegError('FFmpeg initialization', error);
  } finally {
    ffmpeg.off('log', logHandler);
  }
}

function errorText(error) {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error) || String(error);
  } catch {
    return String(error);
  }
}

export function createFFmpegError(stage, error, logLines = []) {
  const details = logLines.slice(-MAX_DIAGNOSTIC_LINES)
    .map((line) => String(line).slice(0, 500))
    .filter(Boolean);
  const message = [
    `${stage} failed: ${errorText(error)}`,
    ...(details.length ? ['FFmpeg diagnostics:', ...details] : [])
  ].join('\n');
  return new Error(message, { cause: error instanceof Error ? error : undefined });
}

async function fetchFFmpegAsset(url, expectedMimeType) {
  console.info(`[RJ Video Studio] Fetching FFmpeg asset: ${url}`);
  let response;
  try {
    response = await fetch(url);
  } catch (error) {
    throw createFFmpegError(`Fetching FFmpeg asset ${url}`, error);
  }
  if (!response.ok) {
    throw new Error(`Fetching FFmpeg asset ${url} failed with HTTP ${response.status} ${response.statusText}.`);
  }

  const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase() || '';
  const validMimeType = expectedMimeType === 'application/wasm'
    ? contentType === 'application/wasm'
    : JAVASCRIPT_MIME_TYPES.has(contentType);
  if (!validMimeType) {
    throw new Error(`Fetching FFmpeg asset ${url} returned unexpected Content-Type "${contentType || 'missing'}"; expected ${expectedMimeType}.`);
  }

  const bytes = await response.arrayBuffer();
  if (expectedMimeType === 'application/wasm') {
    const header = new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 4));
    if (header.length !== 4 || header[0] !== 0 || header[1] !== 0x61 || header[2] !== 0x73 || header[3] !== 0x6d) {
      throw new Error(`FFmpeg asset ${url} did not contain a valid WebAssembly module.`);
    }
  } else {
    const prefix = new TextDecoder().decode(bytes.slice(0, 512));
    if (/^\s*(?:<!doctype\s+html|<html\b|<head\b|<body\b)/i.test(prefix)) {
      throw new Error(`FFmpeg asset ${url} returned an HTML document instead of JavaScript.`);
    }
  }

  console.info(`[RJ Video Studio] FFmpeg asset fetched: ${url} (${bytes.byteLength} bytes, ${contentType}).`);
  return URL.createObjectURL(new Blob([bytes], { type: expectedMimeType }));
}

function captureFFmpegLogs(ffmpeg, stage) {
  const messages = [];
  const handler = ({ message }) => {
    const text = String(message);
    messages.push(text);
    console.info(`[RJ Video Studio] ${stage}: ${text}`);
  };
  ffmpeg.on('log', handler);
  return {
    messages,
    stop: () => ffmpeg.off('log', handler)
  };
}

const CONTAIN_SCALE_FILTER = 'scale=128:64:flags=lanczos+accurate_rnd+full_chroma_inp:force_original_aspect_ratio=decrease,pad=128:64:(ow-iw)/2:(oh-ih)/2:black';

function parseDuration(logText, probeError, logLines) {
  const match = logText.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!match) {
    const reason = probeError || new Error('FFmpeg did not report a video duration or supported video stream.');
    throw createFFmpegError('Video metadata inspection', reason, logLines);
  }
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

function parseDimensions(logText) {
  const videoLine = logText.split('\n').find((line) => /\bVideo:\s*/i.test(line));
  if (!videoLine) return { width: null, height: null };
  const match =
    videoLine.match(/,\s*(\d{2,5})x(\d{2,5})(?:[\s,[\]]|$)/) ||
    videoLine.match(/\b(\d{2,5})x(\d{2,5})\b/);
  if (!match) return { width: null, height: null };
  return { width: Number(match[1]), height: Number(match[2]) };
}

async function removeIfPresent(ffmpeg, name) {
  try { await ffmpeg.deleteFile(name); } catch { /* File did not exist. */ }
}

export async function inspectVideoWithFFmpeg(file, onStatus = () => {}) {
  console.info(`[RJ Video Studio] Initializing inspection for ${file.name} (${file.size} bytes).`);
  const ffmpeg = await getFFmpeg((message) => {
    console.info(`[RJ Video Studio] FFmpeg initialization: ${message}`);
  });
  onStatus('Loading video into the local decoder…');
  const extension = file.name.match(/\.([a-z0-9]{1,8})$/i)?.[1]?.toLowerCase() || 'video';
  const inputName = `source.${extension}`;
  const previewName = 'rj-preview.png';
  await removeIfPresent(ffmpeg, inputName);
  await removeIfPresent(ffmpeg, previewName);
  let inputBytes;
  try {
    inputBytes = new Uint8Array(await file.arrayBuffer());
  } catch (error) {
    throw createFFmpegError(`Reading input file ${file.name}`, error);
  }
  console.info(`[RJ Video Studio] Writing ${inputBytes.byteLength} bytes to FFmpeg as ${inputName}.`);
  try {
    await ffmpeg.writeFile(inputName, inputBytes);
    console.info(`[RJ Video Studio] Input file ${inputName} written successfully.`);
  } catch (error) {
    throw createFFmpegError(`Writing input file ${inputName}`, error);
  }

  let probeLog = '';
  let probeError = null;
  const metadataLogs = captureFFmpegLogs(ffmpeg, 'Video metadata inspection');
  console.info(`[RJ Video Studio] Inspecting metadata for ${inputName}.`);
  try {
    await ffmpeg.exec(['-i', inputName]);
  } catch (error) {
    // FFmpeg exits non-zero when no output target is supplied; its log still has stream metadata.
    probeError = error;
    console.info(`[RJ Video Studio] Metadata probe exited without an output target: ${errorText(error)}`);
  } finally {
    metadataLogs.stop();
  }
  probeLog = metadataLogs.messages.join('\n');
  const duration = parseDuration(probeLog, probeError, metadataLogs.messages);
  const { width, height } = parseDimensions(probeLog);
  console.info(`[RJ Video Studio] Video metadata inspected: duration ${duration} seconds${width && height ? `, ${width}x${height}` : ''}.`);
  onStatus('Creating the first-frame preview…');
  const previewLogs = captureFFmpegLogs(ffmpeg, 'First-frame extraction');
  console.info(`[RJ Video Studio] Extracting the first frame from ${inputName}.`);
  try {
    const previewCode = await ffmpeg.exec([
      '-y', '-i', inputName, '-frames:v', '1',
      '-vf', CONTAIN_SCALE_FILTER,
      '-f', 'image2', previewName
    ]);
    if (previewCode !== 0) {
      throw createFFmpegError('First-frame extraction', new Error(`FFmpeg exited with code ${previewCode}.`), previewLogs.messages);
    }
    const previewBytes = await ffmpeg.readFile(previewName);
    console.info(`[RJ Video Studio] First-frame extraction succeeded (${previewBytes.byteLength} bytes).`);
    const previewBlob = new Blob([previewBytes], { type: 'image/png' });
    const previewUrl = URL.createObjectURL(previewBlob);
    return { ffmpeg, inputName, duration, width, height, previewUrl };
  } catch (error) {
    if (error.message?.startsWith('First-frame extraction failed:')) throw error;
    throw createFFmpegError('First-frame extraction', error, previewLogs.messages);
  } finally {
    previewLogs.stop();
    await removeIfPresent(ffmpeg, previewName);
  }
}

async function decodeRawFramesWithFFmpeg({ ffmpeg, inputName, fps, pixelFormat = 'rgb24', onProgress = () => {} }) {
  const isRgb = pixelFormat === 'rgb24';
  const channels = isRgb ? 3 : 1;
  const frameByteSize = 128 * 64 * channels;
  const outputName = isRgb ? 'rj-frames.rgb' : 'rj-frames.gray';
  const stageLabel = isRgb ? 'RGB frame decoding' : 'Grayscale frame decoding';
  await removeIfPresent(ffmpeg, outputName);
  onProgress(0, 'Decoding frames with FFmpeg…');
  const progressHandler = ({ progress }) => {
    if (Number.isFinite(progress)) onProgress(Math.max(0, Math.min(0.99, progress)), 'Decoding frames with FFmpeg…');
  };
  ffmpeg.on('progress', progressHandler);
  const logs = captureFFmpegLogs(ffmpeg, stageLabel);
  try {
    console.info(`[RJ Video Studio] Decoding ${inputName} at ${fps} FPS into ${pixelFormat} frames.`);
    let code;
    try {
      code = await ffmpeg.exec([
        '-y', '-i', inputName, '-t', '60',
        '-vf', `fps=${fps},${CONTAIN_SCALE_FILTER},format=${pixelFormat}`,
        '-frames:v', '600', '-f', 'rawvideo', '-pix_fmt', pixelFormat, outputName
      ]);
    } catch (error) {
      throw createFFmpegError(stageLabel, error, logs.messages);
    }
    if (code !== 0) {
      throw createFFmpegError(stageLabel, new Error(`FFmpeg exited with code ${code}.`), logs.messages);
    }
    let frames;
    try {
      frames = await ffmpeg.readFile(outputName);
    } catch (error) {
      throw createFFmpegError('Reading decoded frame data', error, logs.messages);
    } finally {
      // Release WASM MEMFS buffer immediately before downstream processing allocates anything else.
      await removeIfPresent(ffmpeg, outputName);
    }
    if (!frames.length || frames.length % frameByteSize !== 0) {
      throw createFFmpegError(
        'Validating decoded frame data',
        new Error(`FFmpeg returned ${frames.length} bytes, which is not a non-empty multiple of ${frameByteSize} bytes.`),
        logs.messages
      );
    }
    console.info(`[RJ Video Studio] Decoded ${frames.length / frameByteSize} ${pixelFormat} frames (${frames.length} bytes).`);
    onProgress(1, 'Frame decoding complete');
    return frames;
  } finally {
    ffmpeg.off('progress', progressHandler);
    logs.stop();
    await removeIfPresent(ffmpeg, outputName);
  }
}

export async function decodeRgbFramesWithFFmpeg(ffmpeg, inputName, fps, onProgress = () => {}) {
  return decodeRawFramesWithFFmpeg({ ffmpeg, inputName, fps, pixelFormat: 'rgb24', onProgress });
}

export async function decodeGrayFramesWithFFmpeg(ffmpeg, inputName, fps, onProgress = () => {}) {
  return decodeRawFramesWithFFmpeg({ ffmpeg, inputName, fps, pixelFormat: 'gray', onProgress });
}
