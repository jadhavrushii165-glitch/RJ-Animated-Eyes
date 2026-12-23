import {
  computeContainRect,
  createConversionSettings,
  createMonoWorkspace,
  MONO_FRAME_BYTES,
  MONO_HEIGHT,
  MONO_WIDTH,
  packXbmBytes,
  processFrameToMono,
  resampleRgbaLanczosContain,
  toMonoProcessorOptions,
  unpackXbmBytes
} from '../converter/monochrome.js';
import { formatDisplaySupabaseError } from './display-controls.js';

export const PHOTO_WIDTH = MONO_WIDTH;
export const PHOTO_HEIGHT = MONO_HEIGHT;
export const PHOTO_XBM_BYTES = MONO_FRAME_BYTES;
export const PHOTO_BUCKET = 'rj-photos';
export const MAX_DEVICE_PHOTOS = 30;
export const PHOTO_TITLE_MAX_LENGTH = 80;

const PHOTO_ID_REGEX = /^[0-9a-f]{16}$/;
const JPEG_NAME_REGEX = /\.(jpe?g)$/i;

export function createDefaultPhotoConversionSettings() {
  return createConversionSettings({ profile: 'photo' });
}

export function isValidJpegFile(file) {
  if (!file || typeof file !== 'object') return false;
  if (typeof file.size === 'number' && file.size <= 0) return false;
  const mime = String(file.type || '').toLowerCase();
  const name = String(file.name || '');
  return mime === 'image/jpeg' || mime === 'image/jpg' || JPEG_NAME_REGEX.test(name);
}

export function sanitizePhotoTitle(name) {
  const stripped = String(name || '')
    .trim()
    .replace(/\.(jpe?g|xbm)$/i, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!stripped) return 'RJ_Photo';
  return stripped.length <= PHOTO_TITLE_MAX_LENGTH
    ? stripped
    : stripped.slice(0, PHOTO_TITLE_MAX_LENGTH).trimEnd();
}

export function generatePhotoIdHex() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function buildPhotoStoragePath(ownerId, deviceId, photoId) {
  const cleanOwner = String(ownerId || '').trim();
  const cleanDevice = String(deviceId || '').trim();
  const cleanId = String(photoId || '').trim().toLowerCase();
  if (!cleanOwner || !cleanDevice || !PHOTO_ID_REGEX.test(cleanId)) {
    throw new Error('Invalid owner, device, or photo ID for photo storage path.');
  }
  return `${cleanOwner}/${cleanDevice}/${cleanId}.xbm`;
}

/**
 * Convert an arbitrary RGBA frame (e.g., already oriented JPG image data) to a
 * contain-fitted 128x64 monochrome preview and raw 1,024-byte LSB-first XBM buffer.
 */
export function convertRgbaSourceToXbm(
  rgbaData,
  sourceWidth,
  sourceHeight,
  conversionSettings = createDefaultPhotoConversionSettings(),
  workspace = null
) {
  if (!rgbaData || !sourceWidth || !sourceHeight) {
    throw new Error('Expected valid image pixels and dimensions.');
  }
  const activeWorkspace = workspace || createMonoWorkspace(PHOTO_WIDTH, PHOTO_HEIGHT);
  const { data: resampled, contentRect } = resampleRgbaLanczosContain(
    rgbaData,
    sourceWidth,
    sourceHeight,
    PHOTO_WIDTH,
    PHOTO_HEIGHT
  );
  const monoOptions = toMonoProcessorOptions(conversionSettings);
  const { pixels } = processFrameToMono(
    {
      data: resampled,
      pixelFormat: 'rgba',
      width: PHOTO_WIDTH,
      height: PHOTO_HEIGHT
    },
    {
      ...monoOptions,
      contentRect,
      workspace: activeWorkspace
    }
  );
  const xbm = packXbmBytes(pixels, PHOTO_WIDTH, PHOTO_HEIGHT);
  return { xbm, pixels, contentRect };
}

/**
 * Decode a JPG/JPEG File in the browser honoring EXIF orientation, downscale with
 * Lanczos contain-fit, and return 1,024-byte XBM + preview pixels.
 */
export async function convertJpegFileToXbm(file, conversionSettings = createDefaultPhotoConversionSettings(), {
  captureContainSource,
  workspace = null
} = {}) {
  if (!isValidJpegFile(file)) {
    throw new Error(`"${file?.name || 'File'}" is not a valid JPG/JPEG image.`);
  }

  let bitmap = null;
  let objectUrl = null;
  try {
    let source = null;
    let sourceWidth = 0;
    let sourceHeight = 0;

    if (typeof createImageBitmap === 'function') {
      try {
        bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      } catch {
        bitmap = await createImageBitmap(file);
      }
      source = bitmap;
      sourceWidth = bitmap.width;
      sourceHeight = bitmap.height;
    } else {
      objectUrl = URL.createObjectURL(file);
      const image = new Image();
      await new Promise((resolve, reject) => {
        image.addEventListener('load', resolve, { once: true });
        image.addEventListener('error', () => reject(new Error(`Could not decode "${file.name}".`)), { once: true });
        image.src = objectUrl;
      });
      source = image;
      sourceWidth = image.naturalWidth;
      sourceHeight = image.naturalHeight;
    }

    if (!sourceWidth || !sourceHeight) {
      throw new Error(`"${file.name}" has invalid image dimensions.`);
    }

    const drawRect = computeContainRect(sourceWidth, sourceHeight, PHOTO_WIDTH, PHOTO_HEIGHT);
    let capturedData;
    let capturedWidth;
    let capturedHeight;

    if (typeof captureContainSource === 'function') {
      const captured = captureContainSource(source, sourceWidth, sourceHeight, drawRect);
      if (!captured) throw new Error(`Could not read pixels from "${file.name}".`);
      capturedData = captured.data;
      capturedWidth = captured.width;
      capturedHeight = captured.height;
    } else {
      const canvas = document.createElement('canvas');
      canvas.width = sourceWidth;
      canvas.height = sourceHeight;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('Canvas 2D context is unavailable.');
      ctx.drawImage(source, 0, 0, sourceWidth, sourceHeight);
      capturedData = ctx.getImageData(0, 0, sourceWidth, sourceHeight).data;
      capturedWidth = sourceWidth;
      capturedHeight = sourceHeight;
    }

    return {
      ...convertRgbaSourceToXbm(capturedData, capturedWidth, capturedHeight, conversionSettings, workspace),
      sourceWidth,
      sourceHeight
    };
  } finally {
    if (bitmap && typeof bitmap.close === 'function') bitmap.close();
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  }
}

export function renderXbmToCanvas(xbmBytes, canvas) {
  if (!canvas) return null;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  const pixels = unpackXbmBytes(xbmBytes, PHOTO_WIDTH, PHOTO_HEIGHT);
  const imageData = ctx.createImageData(PHOTO_WIDTH, PHOTO_HEIGHT);
  for (let i = 0; i < pixels.length; i++) {
    const val = pixels[i] ? 255 : 0;
    const p = i * 4;
    imageData.data[p] = val;
    imageData.data[p + 1] = val;
    imageData.data[p + 2] = val;
    imageData.data[p + 3] = 255;
  }
  ctx.putImageData(imageData, 0, 0);
  return canvas;
}

async function getAuthenticatedOwner(client) {
  if (!client || typeof client.from !== 'function' || !client.auth) {
    throw new Error('Supabase client is not configured.');
  }
  if (typeof client.auth.getUser === 'function') {
    const { data, error } = await client.auth.getUser();
    if (!error && data?.user?.id) return data.user;
  }
  if (typeof client.auth.getSession === 'function') {
    const { data, error } = await client.auth.getSession();
    if (!error && data?.session?.user?.id) return data.session.user;
  }
  throw new Error('Sign in to manage RJ Photo Gallery.');
}

export async function fetchDevicePhotos(client, deviceId) {
  const cleanDeviceId = typeof deviceId === 'string' ? deviceId.trim() : '';
  if (!cleanDeviceId) return [];

  const user = await getAuthenticatedOwner(client);
  const { data, error } = await client
    .from('rj_device_photos')
    .select('photo_id, owner_id, device_id, filename, storage_path, file_size, width, height, created_at, updated_at')
    .eq('owner_id', user.id)
    .eq('device_id', cleanDeviceId)
    .order('created_at', { ascending: false })
    .order('photo_id', { ascending: true });

  if (error) {
    throw new Error(formatDisplaySupabaseError(error, 'load photo gallery'));
  }
  return data || [];
}

export async function uploadDevicePhoto(client, { device_id, filename, xbmBytes }) {
  const cleanDeviceId = typeof device_id === 'string' ? device_id.trim() : '';
  if (!cleanDeviceId) {
    throw new Error('Select a registered RJ device first.');
  }
  if (!(xbmBytes instanceof Uint8Array) || xbmBytes.byteLength !== PHOTO_XBM_BYTES) {
    throw new Error(`Converted photo must be exactly ${PHOTO_XBM_BYTES} bytes.`);
  }

  const user = await getAuthenticatedOwner(client);
  const photoId = generatePhotoIdHex();
  const cleanTitle = sanitizePhotoTitle(filename);
  const storagePath = buildPhotoStoragePath(user.id, cleanDeviceId, photoId);
  const payloadBlob = new Blob([xbmBytes], { type: 'application/octet-stream' });

  const uploadResult = await client.storage.from(PHOTO_BUCKET).upload(storagePath, payloadBlob, {
    contentType: 'application/octet-stream',
    cacheControl: '3600',
    upsert: false
  });
  if (uploadResult?.error) {
    throw new Error(`Could not upload converted photo binary: ${uploadResult.error.message}`);
  }

  const { data, error } = await client
    .from('rj_device_photos')
    .insert({
      photo_id: photoId,
      owner_id: user.id,
      device_id: cleanDeviceId,
      filename: cleanTitle,
      storage_path: storagePath,
      file_size: PHOTO_XBM_BYTES,
      width: PHOTO_WIDTH,
      height: PHOTO_HEIGHT
    })
    .select('photo_id, owner_id, device_id, filename, storage_path, file_size, width, height, created_at, updated_at')
    .single();

  if (error) {
    await client.storage.from(PHOTO_BUCKET).remove([storagePath]).catch(() => {});
    throw new Error(formatDisplaySupabaseError(error, 'save photo metadata'));
  }

  return data;
}

export async function downloadDevicePhotoXbm(client, storagePath) {
  if (!storagePath || typeof storagePath !== 'string') {
    throw new Error('Missing photo storage path.');
  }
  const result = await client.storage.from(PHOTO_BUCKET).download(storagePath);
  if (result?.error) {
    throw new Error(`Could not download photo: ${result.error.message}`);
  }
  const bytes = new Uint8Array(await result.data.arrayBuffer());
  if (bytes.byteLength !== PHOTO_XBM_BYTES) {
    throw new Error(`Invalid photo binary size (${bytes.byteLength} bytes).`);
  }
  return bytes;
}

export async function deleteDevicePhoto(client, { photo_id, device_id, storage_path }) {
  const cleanPhotoId = typeof photo_id === 'string' ? photo_id.trim().toLowerCase() : '';
  const cleanDeviceId = typeof device_id === 'string' ? device_id.trim() : '';
  if (!PHOTO_ID_REGEX.test(cleanPhotoId) || !cleanDeviceId) {
    throw new Error('Missing valid photo or device identifier.');
  }

  const user = await getAuthenticatedOwner(client);
  const { error: dbError } = await client
    .from('rj_device_photos')
    .delete()
    .eq('photo_id', cleanPhotoId)
    .eq('device_id', cleanDeviceId)
    .eq('owner_id', user.id);

  if (dbError) {
    throw new Error(formatDisplaySupabaseError(dbError, 'delete photo'));
  }

  const cleanPath = storage_path || buildPhotoStoragePath(user.id, cleanDeviceId, cleanPhotoId);
  const { error: storageError } = await client.storage.from(PHOTO_BUCKET).remove([cleanPath]);
  if (storageError) {
    throw new Error(`Photo record was removed, but storage cleanup failed: ${storageError.message}`);
  }
  return { deleted: true, photo_id: cleanPhotoId, device_id: cleanDeviceId };
}
