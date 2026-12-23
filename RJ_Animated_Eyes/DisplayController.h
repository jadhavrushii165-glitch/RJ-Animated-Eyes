#ifndef RJ_DISPLAY_CONTROLLER_H
#define RJ_DISPLAY_CONTROLLER_H

#include <stdint.h>
#include <stddef.h>

namespace rj_display {

static constexpr uint8_t MAX_CELEBRATIONS = 20;
static constexpr size_t MAX_CELEBRATION_NAME_LEN = 40;
static constexpr size_t MAX_PORTAL_MESSAGE_LEN = 240;
static constexpr size_t MAX_UPDATED_AT_LEN = 40;
static constexpr size_t MAX_DISPLAY_SYNC_RESPONSE_BYTES = 4096;

static constexpr uint32_t TRIPLE_TAP_MAX_GAP_MS = 700;
static constexpr uint32_t CELEBRATION_DISMISS_MS = 300000UL;   // 5 minutes
static constexpr uint32_t MESSAGE_INTERRUPT_MS = 60000UL;      // 1 minute
static constexpr uint32_t CELEBRATION_ROTATE_MS = 6000UL;      // 6 seconds per matching event
static constexpr int64_t VALID_EPOCH_THRESHOLD = 1704067200LL; // 2024-01-01T00:00:00Z
static constexpr int64_t IST_OFFSET_SECONDS = 19800LL;         // Asia/Kolkata UTC+05:30

static constexpr uint32_t DISPLAY_CACHE_MAGIC = 0x524A4431UL;   // "RJD1"
static constexpr uint16_t DISPLAY_CACHE_VERSION = 1;
static constexpr uint32_t DISMISS_RECORD_MAGIC = 0x524A4D31UL;  // "RJM1"
static constexpr uint16_t DISMISS_RECORD_VERSION = 1;

static constexpr uint8_t OLED_WRAP_MAX_COLS = 21;
static constexpr uint8_t OLED_MAX_WRAPPED_LINES = 24;

enum class CelebrationType : uint8_t {
  Birthday = 0,
  Anniversary = 1,
  Festival = 2,
  Custom = 3
};

enum class ForegroundMode : uint8_t {
  Eyes = 0,
  PortalMessage = 1,
  Celebration = 2,
  MessageInterrupt = 3
};

enum class ScreenPriorityTarget : uint8_t {
  InteractiveScreen = 1,
  MessageInterrupt = 2,
  Celebration = 3,
  PortalMessage = 4,
  NormalEyes = 5
};

struct CalendarDate {
  uint16_t year = 0;
  uint8_t month = 0;
  uint8_t day = 0;

  bool isValid() const;
  bool operator==(const CalendarDate& other) const {
    return year == other.year && month == other.month && day == other.day;
  }
  bool operator!=(const CalendarDate& other) const {
    return !(*this == other);
  }
};

struct CelebrationItem {
  uint32_t id = 0;
  CalendarDate date{};
  CelebrationType type = CelebrationType::Custom;
  bool enabled = false;
  bool repeatYearly = false;
  char name[MAX_CELEBRATION_NAME_LEN + 1] = {};
};

struct PortalMessageData {
  bool enabled = false;
  char text[MAX_PORTAL_MESSAGE_LEN + 1] = {};
  char updatedAt[MAX_UPDATED_AT_LEN + 1] = {};
};

struct DisplaySyncPayload {
  bool hasServerTime = false;
  char serverTimeIso[MAX_UPDATED_AT_LEN + 1] = {};
  PortalMessageData message{};
  uint8_t celebrationCount = 0;
  CelebrationItem celebrations[MAX_CELEBRATIONS]{};
};

#pragma pack(push, 1)
struct DisplayNvsCache {
  uint32_t magic = DISPLAY_CACHE_MAGIC;
  uint16_t version = DISPLAY_CACHE_VERSION;
  PortalMessageData message{};
  uint8_t celebrationCount = 0;
  CelebrationItem celebrations[MAX_CELEBRATIONS]{};
};

struct DismissalNvsRecord {
  uint32_t magic = DISMISS_RECORD_MAGIC;
  uint16_t version = DISMISS_RECORD_VERSION;
  uint8_t active = 0;
  CalendarDate date{};
  int64_t dismissedUntilEpoch = 0;
  uint32_t reserved = 0;
};
#pragma pack(pop)

struct WrappedLines {
  uint8_t count = 0;
  char lines[OLED_MAX_WRAPPED_LINES][OLED_WRAP_MAX_COLS + 1]{};
};

bool isLeapYear(uint16_t year);
void sanitizeAsciiText(const char* src, char* dst, size_t dstSize);
bool parseIsoDate(const char* dateStr, CalendarDate& outDate);
bool parseCelebrationType(const char* typeStr, CelebrationType& outType);
const char* celebrationTypeLabel(CelebrationType type);
bool doesCelebrationMatchDate(const CelebrationItem& item, const CalendarDate& today);
bool epochToIstDateTime(
  int64_t epochSec,
  CalendarDate& outDate,
  uint8_t& outHour,
  uint8_t& outMin,
  uint8_t& outSec
);
void formatIstDateShort(const CalendarDate& date, char* out, size_t outSize);
void wrapTextLines(const char* text, uint8_t maxCols, WrappedLines& out);
bool parseDisplaySyncJson(const char* json, size_t len, DisplaySyncPayload& out);

class TripleTapDetector {
public:
  void reset();
  void tick(uint32_t nowMs);
  bool registerShortTap(uint32_t nowMs);
  uint8_t currentTapCount() const { return _tapCount; }

private:
  uint8_t _tapCount = 0;
  uint32_t _lastTapAtMs = 0;
};

class DisplayController {
public:
  DisplayController() = default;

  void reset();
  void loadFromNvs(const DisplayNvsCache& cache, const DismissalNvsRecord* dismissRecord);
  bool isValidNvsCache(const DisplayNvsCache& cache) const;
  bool isValidDismissalRecord(const DismissalNvsRecord& rec) const;
  void exportNvsCache(DisplayNvsCache& outCache) const;
  void exportDismissalRecord(DismissalNvsRecord& outRecord) const;

  // Returns true when persistent dismissal state changed and should be saved to NVS.
  bool applySyncPayload(
    const DisplaySyncPayload& payload,
    bool hasValidTime,
    CalendarDate todayIst,
    int64_t epochSec,
    uint32_t nowMs
  );

  // Periodic tick handling midnight rollover, 5-min dismissal timeout, and 1-min message interrupt.
  // Returns true when persistent dismissal state changed and should be saved to NVS.
  bool update(
    bool hasValidTime,
    CalendarDate todayIst,
    int64_t epochSec,
    uint32_t nowMs
  );

  // Handles a debounced short touch while a celebration is active on the screen.
  // Returns true when triple-tap triggers a 5-minute dismissal (caller should persist NVS dismissal).
  bool handleCelebrationShortTap(
    uint32_t nowMs,
    bool hasValidTime,
    CalendarDate todayIst,
    int64_t epochSec
  );

  void resetTripleTap();
  uint8_t pendingTapCount() const { return _tripleTap.currentTapCount(); }

  ForegroundMode resolveForegroundMode() const;
  ScreenPriorityTarget resolveScreenPriority(bool interactiveScreenActive) const;

  const PortalMessageData& message() const { return _message; }
  uint8_t totalCelebrationCount() const { return _celebrationCount; }
  uint8_t matchingCelebrationCount() const { return _matchingCount; }
  const CelebrationItem* activeCelebration(uint32_t nowMs, uint8_t* outIndex = nullptr) const;
  bool isDismissedActive() const { return _dismissedActive; }
  bool isInterruptActive() const { return _interruptActive; }
  uint32_t interruptRemainingMs(uint32_t nowMs) const;
  uint32_t dismissalRemainingMs(uint32_t nowMs) const;

private:
  void recomputeMatching(CalendarDate todayIst, bool hasValidTime, uint32_t nowMs);
  bool reconcileRestoredDismissal(CalendarDate todayIst, int64_t epochSec, uint32_t nowMs);

  PortalMessageData _message{};
  bool _hasBaselineMessage = false;

  uint8_t _celebrationCount = 0;
  CelebrationItem _celebrations[MAX_CELEBRATIONS]{};

  uint8_t _matchingCount = 0;
  uint8_t _matchingIndices[MAX_CELEBRATIONS]{};
  CalendarDate _lastEvaluatedDate{};
  bool _hasEvaluatedDate = false;
  uint32_t _celebrationShownAtMs = 0;

  bool _dismissedActive = false;
  bool _dismissRestoredPending = false;
  CalendarDate _dismissedDate{};
  uint32_t _dismissedAtMs = 0;
  uint32_t _dismissedDurationMs = CELEBRATION_DISMISS_MS;
  int64_t _dismissedUntilEpoch = 0;

  bool _interruptActive = false;
  bool _interruptFromCooldown = false;
  uint32_t _interruptStartedAtMs = 0;

  TripleTapDetector _tripleTap;
};

static constexpr uint8_t CELEBRATION_MAX_DISPLAY_LINES = 3;
static constexpr uint16_t OLED_SCREEN_WIDTH = 128;
static constexpr uint16_t OLED_SCREEN_HEIGHT = 64;

static constexpr uint32_t FIREWORK_CYCLE_MS = 3000UL;
static constexpr uint32_t FIREWORK_FRAME_INTERVAL_MS = 100UL;
static constexpr uint32_t FIREWORK_LAUNCH_MS = 500UL;
static constexpr uint32_t FIREWORK_BURST_END_MS = 1400UL;
static constexpr uint32_t FIREWORK_FADE_END_MS = 1800UL;
static constexpr uint8_t FIREWORK_MAX_POINTS = 48;
static constexpr uint8_t FIREWORK_PRESET_COUNT = 6;
static constexpr uint8_t FIREWORK_IDLE_STEP = 18;

enum class CelebrationFontTier : uint8_t {
  HelvB12 = 0,
  HelvB10 = 1,
  HelvB08 = 2,
  Fixed6x13B = 3
};

struct PixelRect {
  int16_t x0 = 0;
  int16_t y0 = 0;
  int16_t x1 = -1;
  int16_t y1 = -1;

  bool isValid() const { return x0 <= x1 && y0 <= y1; }
  bool contains(int16_t x, int16_t y) const {
    return isValid() && x >= x0 && x <= x1 && y >= y0 && y <= y1;
  }
};

struct CelebrationTextLayout {
  CelebrationFontTier fontTier = CelebrationFontTier::HelvB12;
  uint8_t lineCount = 0;
  char lines[CELEBRATION_MAX_DISPLAY_LINES][MAX_CELEBRATION_NAME_LEN + 1]{};
  int16_t lineX[CELEBRATION_MAX_DISPLAY_LINES]{};
  int16_t lineBaselineY[CELEBRATION_MAX_DISPLAY_LINES]{};
  uint16_t lineWidths[CELEBRATION_MAX_DISPLAY_LINES]{};
  PixelRect safeTextBox{};
  bool truncated = false;
};

using CelebrationMeasureWidthFn = uint16_t (*)(CelebrationFontTier tier, const char* text, void* ctx);

CelebrationTextLayout planCelebrationTextLayout(
  const char* rawName,
  CelebrationMeasureWidthFn measureWidthFn,
  void* measureCtx
);

enum class FireworkPhase : uint8_t {
  Inactive = 0,
  Launch = 1,
  Burst = 2,
  Fade = 3,
  Idle = 4
};

enum class FireworkPattern : uint8_t {
  Starburst8 = 0,
  Crossette = 1,
  RingCracker = 2,
  WillowCascade = 3
};

struct FireworkPoint {
  int16_t x = 0;
  int16_t y = 0;
};

struct FireworkFramePoints {
  FireworkPhase phase = FireworkPhase::Inactive;
  FireworkPattern pattern = FireworkPattern::Starburst8;
  uint8_t slotIndex = 0;
  uint32_t cycleIndex = 0;
  uint16_t cycleElapsedMs = 0;
  uint8_t pointCount = 0;
  FireworkPoint points[FIREWORK_MAX_POINTS]{};
};

class FireworkAnimator {
public:
  void reset();
  void start(uint32_t nowMs);
  bool tick(uint32_t nowMs, bool celebrationActive);
  void markRendered(uint32_t nowMs);
  void computeFramePoints(uint32_t nowMs, const PixelRect& textSafeBox, FireworkFramePoints& out) const;

  bool isActive() const { return _active; }
  uint32_t cycleIndex() const { return _cycleIndex; }
  uint16_t currentCycleElapsedMs(uint32_t nowMs) const;
  FireworkPhase phaseForElapsedMs(uint16_t elapsedMs) const;
  FireworkPattern patternForCycle(uint32_t cycleIdx) const;

private:
  void normalizeElapsed(uint32_t nowMs, uint32_t& outCycleIdx, uint16_t& outElapsedMs) const;

  bool _active = false;
  uint32_t _cycleStartMs = 0;
  uint32_t _cycleIndex = 0;
  bool _hasRendered = false;
  uint32_t _lastRenderedCycle = 0;
  uint8_t _lastRenderedStep = 0;
  uint32_t _lastRenderedAtMs = 0;
};

} // namespace rj_display

#endif
