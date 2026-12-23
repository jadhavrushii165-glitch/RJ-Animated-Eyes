#include "PhotoGallery.h"

#include <cstdio>
#include <cstring>

namespace rj_photo {

namespace {

char toLowerHex(char c) {
  if (c >= 'A' && c <= 'F') {
    return static_cast<char>(c - 'A' + 'a');
  }
  return c;
}

bool isHexChar(char c) {
  return (c >= '0' && c <= '9') ||
         (c >= 'a' && c <= 'f') ||
         (c >= 'A' && c <= 'F');
}

bool asciiEqualsIgnoreCase(const char* a, const char* b) {
  if (a == nullptr || b == nullptr) return false;
  while (*a != '\0' && *b != '\0') {
    if (toLowerHex(*a) != toLowerHex(*b)) {
      return false;
    }
    ++a;
    ++b;
  }
  return *a == '\0' && *b == '\0';
}

} // namespace

bool isValidPhotoIdHex16(const char* id) {
  if (id == nullptr || strlen(id) != PHOTO_ID_LEN) {
    return false;
  }
  for (size_t i = 0; i < PHOTO_ID_LEN; ++i) {
    if (!isHexChar(id[i])) {
      return false;
    }
  }
  return true;
}

bool normalizePhotoIdLowerHex16(const char* src, char* outId, size_t outSize) {
  if (outId == nullptr || outSize < PHOTO_ID_LEN + 1U || !isValidPhotoIdHex16(src)) {
    if (outId != nullptr && outSize > 0) {
      outId[0] = '\0';
    }
    return false;
  }
  for (size_t i = 0; i < PHOTO_ID_LEN; ++i) {
    outId[i] = toLowerHex(src[i]);
  }
  outId[PHOTO_ID_LEN] = '\0';
  return true;
}

bool isValidPhotoXbmFilename(const char* baseName, char* outPhotoId, size_t outIdSize) {
  if (baseName == nullptr) return false;
  if (strchr(baseName, '/') != nullptr || strchr(baseName, '\\') != nullptr) return false;
  const size_t len = strlen(baseName);
  if (len != PHOTO_ID_LEN + 4U) return false;
  if (!asciiEqualsIgnoreCase(baseName + PHOTO_ID_LEN, ".xbm")) return false;

  char candidateId[PHOTO_ID_LEN + 1] = {};
  memcpy(candidateId, baseName, PHOTO_ID_LEN);
  candidateId[PHOTO_ID_LEN] = '\0';
  if (!isValidPhotoIdHex16(candidateId)) return false;

  if (outPhotoId != nullptr) {
    return normalizePhotoIdLowerHex16(candidateId, outPhotoId, outIdSize);
  }
  return true;
}

bool buildPhotoSdPath(const char* photoId, char* outPath, size_t outSize) {
  char normId[PHOTO_ID_LEN + 1] = {};
  if (outPath == nullptr || outSize == 0 || !normalizePhotoIdLowerHex16(photoId, normId, sizeof(normId))) {
    if (outPath != nullptr && outSize > 0) outPath[0] = '\0';
    return false;
  }
  const int written = snprintf(outPath, outSize, "%s/%s.xbm", PHOTO_DIR, normId);
  return written > 0 && static_cast<size_t>(written) < outSize;
}

bool buildPhotoTempPath(const char* photoId, char* outPath, size_t outSize) {
  char normId[PHOTO_ID_LEN + 1] = {};
  if (outPath == nullptr || outSize == 0 || !normalizePhotoIdLowerHex16(photoId, normId, sizeof(normId))) {
    if (outPath != nullptr && outSize > 0) outPath[0] = '\0';
    return false;
  }
  const int written = snprintf(outPath, outSize, "%s/%s.tmp", PHOTO_DIR, normId);
  return written > 0 && static_cast<size_t>(written) < outSize;
}

bool buildPhotoBackupPath(const char* photoId, char* outPath, size_t outSize) {
  char normId[PHOTO_ID_LEN + 1] = {};
  if (outPath == nullptr || outSize == 0 || !normalizePhotoIdLowerHex16(photoId, normId, sizeof(normId))) {
    if (outPath != nullptr && outSize > 0) outPath[0] = '\0';
    return false;
  }
  const int written = snprintf(outPath, outSize, "%s/%s.bak", PHOTO_DIR, normId);
  return written > 0 && static_cast<size_t>(written) < outSize;
}

bool isValidPhotoHttpsUrl(const char* url) {
  if (url == nullptr) return false;
  const size_t len = strlen(url);
  if (len < 10U || len >= PHOTO_URL_MAX_LEN) return false;
  return strncmp(url, "https://", 8) == 0;
}

bool validateManifestPhotoEntry(
  const char* rawId,
  uint32_t fileSize,
  const char* rawUrl,
  char* outIdLower,
  size_t outIdSize
) {
  if (fileSize != PHOTO_XBM_BYTES) return false;
  if (!isValidPhotoHttpsUrl(rawUrl)) return false;
  return normalizePhotoIdLowerHex16(rawId, outIdLower, outIdSize);
}

bool isPhotoIdInManifest(
  const char manifestIds[][PHOTO_ID_LEN + 1],
  uint8_t manifestCount,
  const char* photoId
) {
  char normTarget[PHOTO_ID_LEN + 1] = {};
  if (manifestIds == nullptr || !normalizePhotoIdLowerHex16(photoId, normTarget, sizeof(normTarget))) {
    return false;
  }
  const uint8_t capped = (manifestCount > MAX_PHOTOS) ? MAX_PHOTOS : manifestCount;
  for (uint8_t i = 0; i < capped; ++i) {
    if (asciiEqualsIgnoreCase(manifestIds[i], normTarget)) {
      return true;
    }
  }
  return false;
}

bool shouldDeleteLocalPhotoXbm(
  const char* baseName,
  const char manifestIds[][PHOTO_ID_LEN + 1],
  uint8_t manifestCount,
  bool manifestValid
) {
  if (!manifestValid) return false;
  char photoId[PHOTO_ID_LEN + 1] = {};
  if (!isValidPhotoXbmFilename(baseName, photoId, sizeof(photoId))) {
    return false;
  }
  if (manifestCount == 0) {
    return true;
  }
  return !isPhotoIdInManifest(manifestIds, manifestCount, photoId);
}

uint8_t nextPhotoIndex(uint8_t currentIndex, uint8_t photoCount) {
  if (photoCount == 0) return 0;
  return static_cast<uint8_t>((static_cast<uint16_t>(currentIndex) + 1U) % photoCount);
}

void sortLocalPhotoEntries(LocalPhotoEntry* entries, uint8_t count) {
  if (entries == nullptr || count < 2) return;
  for (uint8_t i = 1; i < count; ++i) {
    const LocalPhotoEntry key = entries[i];
    int16_t j = static_cast<int16_t>(i) - 1;
    while (j >= 0 && strcmp(entries[j].photoId, key.photoId) > 0) {
      entries[j + 1] = entries[j];
      --j;
    }
    entries[j + 1] = key;
  }
}

void formatPhotoIndexBadge(uint8_t currentIndex, uint8_t photoCount, char* outBuf, size_t outSize) {
  if (outBuf == nullptr || outSize == 0) return;
  if (photoCount == 0) {
    snprintf(outBuf, outSize, "0/0");
    return;
  }
  const uint8_t safeIndex = (currentIndex < photoCount) ? currentIndex : static_cast<uint8_t>(photoCount - 1U);
  snprintf(
    outBuf,
    outSize,
    "%u/%u",
    static_cast<unsigned int>(safeIndex + 1U),
    static_cast<unsigned int>(photoCount)
  );
}

} // namespace rj_photo
