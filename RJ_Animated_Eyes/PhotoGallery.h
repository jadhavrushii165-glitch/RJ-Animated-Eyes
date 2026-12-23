#ifndef RJ_PHOTO_GALLERY_H
#define RJ_PHOTO_GALLERY_H

#include <stddef.h>
#include <stdint.h>

namespace rj_photo {

static constexpr uint16_t PHOTO_WIDTH = 128;
static constexpr uint16_t PHOTO_HEIGHT = 64;
static constexpr size_t PHOTO_XBM_BYTES = 1024;
static constexpr uint8_t MAX_PHOTOS = 30;
static constexpr size_t PHOTO_ID_LEN = 16;
static constexpr size_t PHOTO_TITLE_MAX_LEN = 40;
static constexpr size_t PHOTO_PATH_MAX_LEN = 36;
static constexpr size_t PHOTO_URL_MAX_LEN = 1024;
static constexpr uint32_t PHOTO_SYNC_INTERVAL_MS = 90000UL;
static constexpr size_t MAX_PHOTO_SYNC_RESPONSE_BYTES = 36864U;
static constexpr uint32_t PHOTO_INDEX_OVERLAY_MS = 1200UL;
static constexpr const char* PHOTO_DIR = "/photos";

struct LocalPhotoEntry {
  char photoId[PHOTO_ID_LEN + 1] = {};
  char path[PHOTO_PATH_MAX_LEN] = {};
};

bool isValidPhotoIdHex16(const char* id);
bool normalizePhotoIdLowerHex16(const char* src, char* outId, size_t outSize);
bool isValidPhotoXbmFilename(const char* baseName, char* outPhotoId = nullptr, size_t outIdSize = 0);

bool buildPhotoSdPath(const char* photoId, char* outPath, size_t outSize);
bool buildPhotoTempPath(const char* photoId, char* outPath, size_t outSize);
bool buildPhotoBackupPath(const char* photoId, char* outPath, size_t outSize);

bool isValidPhotoHttpsUrl(const char* url);
bool validateManifestPhotoEntry(
  const char* rawId,
  uint32_t fileSize,
  const char* rawUrl,
  char* outIdLower,
  size_t outIdSize
);

bool isPhotoIdInManifest(
  const char manifestIds[][PHOTO_ID_LEN + 1],
  uint8_t manifestCount,
  const char* photoId
);

bool shouldDeleteLocalPhotoXbm(
  const char* baseName,
  const char manifestIds[][PHOTO_ID_LEN + 1],
  uint8_t manifestCount,
  bool manifestValid
);

uint8_t nextPhotoIndex(uint8_t currentIndex, uint8_t photoCount);
void sortLocalPhotoEntries(LocalPhotoEntry* entries, uint8_t count);
void formatPhotoIndexBadge(uint8_t currentIndex, uint8_t photoCount, char* outBuf, size_t outSize);

} // namespace rj_photo

#endif // RJ_PHOTO_GALLERY_H
