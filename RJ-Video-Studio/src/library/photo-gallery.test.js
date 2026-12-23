import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPhotoStoragePath,
  convertRgbaSourceToXbm,
  createDefaultPhotoConversionSettings,
  deleteDevicePhoto,
  fetchDevicePhotos,
  generatePhotoIdHex,
  isValidJpegFile,
  MAX_DEVICE_PHOTOS,
  PHOTO_BUCKET,
  PHOTO_HEIGHT,
  PHOTO_WIDTH,
  PHOTO_XBM_BYTES,
  sanitizePhotoTitle,
  uploadDevicePhoto
} from './photo-gallery.js';
import { readFile } from 'node:fs/promises';
import { unpackXbmBytes } from '../converter/monochrome.js';

function makeSolidRgba(width, height, r, g, b) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const p = i * 4;
    data[p] = r;
    data[p + 1] = g;
    data[p + 2] = b;
    data[p + 3] = 255;
  }
  return data;
}

test('isValidJpegFile accepts JPG/JPEG MIME or extension and rejects other files', () => {
  assert.equal(isValidJpegFile({ name: 'pic.jpg', type: 'image/jpeg', size: 1200 }), true);
  assert.equal(isValidJpegFile({ name: 'pic.JPEG', type: '', size: 420 }), true);
  assert.equal(isValidJpegFile({ name: 'empty.jpg', type: 'image/jpeg', size: 0 }), false);
  assert.equal(isValidJpegFile({ name: 'video.mp4', type: 'video/mp4', size: 4000 }), false);
  assert.equal(isValidJpegFile({ name: 'graphic.png', type: 'image/png', size: 4000 }), false);
});

test('photo defaults use photo profile and sanitizePhotoTitle cleans extensions and symbols', () => {
  const defaults = createDefaultPhotoConversionSettings();
  assert.equal(defaults.profile, 'photo');
  assert.equal(sanitizePhotoTitle('  Vacation_01.JPEG  '), 'Vacation_01');
  assert.equal(sanitizePhotoTitle('***'), '___');
  assert.equal(sanitizePhotoTitle('   '), 'RJ_Photo');
  assert.match(generatePhotoIdHex(), /^[0-9a-f]{16}$/);
  assert.equal(
    buildPhotoStoragePath('user-1', 'RJ-Device-01', '0123456789abcdef'),
    'user-1/RJ-Device-01/0123456789abcdef.xbm'
  );
  assert.throws(() => buildPhotoStoragePath('user-1', 'RJ-Device-01', 'bad'));
});

test('convertRgbaSourceToXbm preserves portrait and landscape orientation in 128x64 contain XBM', () => {
  // Portrait oriented source (e.g. post-EXIF 600x800): centered horizontally with left/right black bars
  const portraitW = 120;
  const portraitH = 160;
  const portraitRgba = makeSolidRgba(portraitW, portraitH, 240, 240, 240);
  const portraitOut = convertRgbaSourceToXbm(portraitRgba, portraitW, portraitH);

  assert.equal(portraitOut.xbm.byteLength, PHOTO_XBM_BYTES);
  assert.deepEqual(portraitOut.contentRect, { x: 40, y: 0, width: 48, height: 64 });

  const portraitPixels = unpackXbmBytes(portraitOut.xbm, PHOTO_WIDTH, PHOTO_HEIGHT);
  // Black border columns remain strictly off
  assert.equal(portraitPixels[0], 0);
  assert.equal(portraitPixels[39], 0);
  // Center white region is lit
  assert.equal(portraitPixels[32 * PHOTO_WIDTH + 64], 1);

  // Landscape oriented source: centered vertically
  const landW = 320;
  const landH = 80;
  const landRgba = makeSolidRgba(landW, landH, 240, 240, 240);
  const landOut = convertRgbaSourceToXbm(landRgba, landW, landH);
  assert.equal(landOut.xbm.byteLength, PHOTO_XBM_BYTES);
  assert.deepEqual(landOut.contentRect, { x: 0, y: 16, width: 128, height: 32 });

  const landPixels = unpackXbmBytes(landOut.xbm, PHOTO_WIDTH, PHOTO_HEIGHT);
  assert.equal(landPixels[0], 0);
  assert.equal(landPixels[32 * PHOTO_WIDTH + 64], 1);
});

test('uploadDevicePhoto uploads 1024-byte XBM to owner/device path and cleans up storage if metadata insert fails', async () => {
  const storageUploads = [];
  const storageRemovals = [];
  const dbInserts = [];
  let failInsert = false;

  const client = {
    auth: {
      getUser: async () => ({ data: { user: { id: 'owner-uuid-1' } }, error: null })
    },
    storage: {
      from: (bucket) => ({
        upload: async (path, blob, opts) => {
          storageUploads.push({ bucket, path, size: blob.size, opts });
          return { data: { path }, error: null };
        },
        remove: async (paths) => {
          storageRemovals.push({ bucket, paths });
          return { data: [], error: null };
        }
      })
    },
    from: (table) => ({
      insert: (row) => {
        dbInserts.push({ table, row });
        return {
          select: () => ({
            single: async () => {
              if (failInsert) {
                return { data: null, error: { code: '42501', message: 'RLS denied' } };
              }
              return { data: row, error: null };
            }
          })
        };
      }
    })
  };

  const xbm = new Uint8Array(PHOTO_XBM_BYTES).fill(0x55);
  const created = await uploadDevicePhoto(client, {
    device_id: 'RJ-Device-01',
    filename: 'Beach Day.jpg',
    xbmBytes: xbm
  });

  assert.equal(storageUploads.length, 1);
  assert.equal(storageUploads[0].bucket, PHOTO_BUCKET);
  assert.match(storageUploads[0].path, /^owner-uuid-1\/RJ-Device-01\/[0-9a-f]{16}\.xbm$/);
  assert.equal(storageUploads[0].size, 1024);
  assert.equal(dbInserts[0].table, 'rj_device_photos');
  assert.equal(created.filename, 'Beach Day');
  assert.equal(created.file_size, 1024);

  failInsert = true;
  await assert.rejects(
    () => uploadDevicePhoto(client, { device_id: 'RJ-Device-01', filename: 'Fail.jpg', xbmBytes: xbm }),
    /Permission denied/
  );
  assert.equal(storageRemovals.length, 1);
  assert.match(storageRemovals[0].paths[0], /^owner-uuid-1\/RJ-Device-01\/[0-9a-f]{16}\.xbm$/);
  assert.equal(MAX_DEVICE_PHOTOS, 30);
});

test('deleteDevicePhoto removes metadata row before removing storage object and fetchDevicePhotos scopes by owner and device', async () => {
  const operations = [];
  const client = {
    auth: {
      getUser: async () => ({ data: { user: { id: 'owner-uuid-2' } }, error: null })
    },
    from: (table) => ({
      select: () => {
        const filters = {};
        const chain = {
          eq: (col, val) => {
            filters[col] = val;
            return chain;
          },
          order: () => chain,
          then: (resolve) => {
            operations.push({ op: 'select', table, filters });
            return resolve({ data: [{ photo_id: '0123456789abcdef', device_id: filters.device_id }], error: null });
          }
        };
        return chain;
      },
      delete: () => {
        const filters = {};
        const chain = {
          eq: (col, val) => {
            filters[col] = val;
            return chain;
          },
          then: (resolve) => {
            operations.push({ op: 'delete-db', table, filters });
            return resolve({ error: null });
          }
        };
        return chain;
      }
    }),
    storage: {
      from: (bucket) => ({
        remove: async (paths) => {
          operations.push({ op: 'delete-storage', bucket, paths });
          return { data: [], error: null };
        }
      })
    }
  };

  const list = await fetchDevicePhotos(client, 'RJ-Device-01');
  assert.equal(list.length, 1);
  assert.deepEqual(operations[0].filters, { owner_id: 'owner-uuid-2', device_id: 'RJ-Device-01' });

  await deleteDevicePhoto(client, {
    photo_id: '0123456789abcdef',
    device_id: 'RJ-Device-01',
    storage_path: 'owner-uuid-2/RJ-Device-01/0123456789abcdef.xbm'
  });
  assert.equal(operations[1].op, 'delete-db');
  assert.equal(operations[2].op, 'delete-storage');
});

test('UI contract: main.js and style.css wire Photo Gallery tab, multi-JPG upload, photo default profile, and cloud delete', async () => {
  const mainSource = await readFile(new URL('../main.js', import.meta.url), 'utf8');
  const styleSource = await readFile(new URL('../style.css', import.meta.url), 'utf8');

  for (const token of [
    'id="library-tab-photo-gallery"',
    'id="library-photo-gallery"',
    'id="photo-gallery-device-select"',
    'id="photo-gallery-files"',
    'multiple',
    'accept="image/jpeg,.jpg,.jpeg"',
    'id="photo-mono-profile"',
    'id="photo-gallery-upload-btn"',
    'id="photo-gallery-list"',
    'createDefaultPhotoConversionSettings',
    'convertJpegFileToXbm',
    'uploadDevicePhoto',
    'deleteDevicePhoto'
  ]) {
    assert.ok(mainSource.includes(token), `Expected ${token} in main.js`);
  }

  assert.match(styleSource, /\.photo-gallery-list/);
  assert.match(styleSource, /\.photo-original-thumb/);
});
