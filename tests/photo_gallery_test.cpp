#include <cassert>
#include <cstdio>
#include <cstring>

#include "../RJ_Animated_Eyes/PhotoGallery.h"

using namespace rj_photo;

int main() {
  // 1. Hex ID and XBM filename validation
  char normId[PHOTO_ID_LEN + 1] = {};
  assert(isValidPhotoIdHex16("0123456789abcdef"));
  assert(normalizePhotoIdLowerHex16("0123456789ABCDEF", normId, sizeof(normId)));
  assert(strcmp(normId, "0123456789abcdef") == 0);
  assert(!isValidPhotoIdHex16("0123456789abcde"));   // too short
  assert(!isValidPhotoIdHex16("0123456789abcdef0")); // too long
  assert(!isValidPhotoIdHex16("0123456789abcdeg"));  // non-hex

  assert(isValidPhotoXbmFilename("AABBCCDDEEFF0011.xbm", normId, sizeof(normId)));
  assert(strcmp(normId, "aabbccddeeff0011") == 0);
  assert(!isValidPhotoXbmFilename("../aabbccddeeff0011.xbm"));
  assert(!isValidPhotoXbmFilename("aabbccddeeff0011.tmp"));
  assert(!isValidPhotoXbmFilename("aabbccddeeff0011.rjv"));

  // 2. Deterministic SD paths in /photos/<id>.xbm (.tmp/.bak)
  char path[PHOTO_PATH_MAX_LEN] = {};
  assert(buildPhotoSdPath("0123456789ABCDEF", path, sizeof(path)));
  assert(strcmp(path, "/photos/0123456789abcdef.xbm") == 0);
  assert(buildPhotoTempPath("0123456789ABCDEF", path, sizeof(path)));
  assert(strcmp(path, "/photos/0123456789abcdef.tmp") == 0);
  assert(buildPhotoBackupPath("0123456789ABCDEF", path, sizeof(path)));
  assert(strcmp(path, "/photos/0123456789abcdef.bak") == 0);
  assert(!buildPhotoSdPath("bad", path, sizeof(path)));

  // 3. Manifest item validation enforces exact 1024-byte size + HTTPS URL (up to 1023 chars) + duplicate check
  assert(MAX_PHOTO_SYNC_RESPONSE_BYTES >= 36864U);
  assert(validateManifestPhotoEntry("0123456789abcdef", 1024, "https://example.supabase.co/storage/v1/obj", normId, sizeof(normId)));
  char longUrl[900] = "https://example.supabase.co/storage/v1/object/sign/rj-photos/";
  size_t uLen = strlen(longUrl);
  memset(longUrl + uLen, 'a', 800 - uLen);
  longUrl[800] = '\0';
  assert(validateManifestPhotoEntry("0123456789abcdef", 1024, longUrl, normId, sizeof(normId)));
  assert(!validateManifestPhotoEntry("0123456789abcdef", 1023, "https://example.supabase.co/storage/v1/obj", normId, sizeof(normId)));
  assert(!validateManifestPhotoEntry("0123456789abcdef", 1024, "http://insecure.example.com/a.xbm", normId, sizeof(normId)));

  // 4. Authoritative deletion & duplicate detection
  char manifest[2][PHOTO_ID_LEN + 1] = {};
  strcpy(manifest[0], "0123456789abcdef");
  strcpy(manifest[1], "fedcba9876543210");
  assert(isPhotoIdInManifest(manifest, 2, "0123456789ABCDEF"));
  assert(!isPhotoIdInManifest(manifest, 2, "1111222233334444"));

  assert(!shouldDeleteLocalPhotoXbm("0123456789abcdef.xbm", manifest, 2, true));
  assert(shouldDeleteLocalPhotoXbm("1111222233334444.xbm", manifest, 2, true));
  assert(shouldDeleteLocalPhotoXbm("0123456789abcdef.xbm", manifest, 0, true));
  assert(!shouldDeleteLocalPhotoXbm("1111222233334444.xbm", manifest, 0, false));
  assert(!shouldDeleteLocalPhotoXbm("keepme.tmp", manifest, 0, true));

  // 5. Navigation wrap, sorting, and corner index badge formatting
  assert(nextPhotoIndex(0, 3) == 1);
  assert(nextPhotoIndex(2, 3) == 0);
  assert(nextPhotoIndex(0, 0) == 0);

  LocalPhotoEntry entries[3] = {};
  strcpy(entries[0].photoId, "ffffffffffffffff");
  strcpy(entries[1].photoId, "0000000000000001");
  strcpy(entries[2].photoId, "8888888888888888");
  sortLocalPhotoEntries(entries, 3);
  assert(strcmp(entries[0].photoId, "0000000000000001") == 0);
  assert(strcmp(entries[1].photoId, "8888888888888888") == 0);
  assert(strcmp(entries[2].photoId, "ffffffffffffffff") == 0);

  char badge[16] = {};
  formatPhotoIndexBadge(1, 5, badge, sizeof(badge));
  assert(strcmp(badge, "2/5") == 0);
  formatPhotoIndexBadge(0, 0, badge, sizeof(badge));
  assert(strcmp(badge, "0/0") == 0);

  printf("All PhotoGallery C++ host unit tests PASSED.\n");
  return 0;
}
