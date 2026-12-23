#ifndef RJ_BATTERY_MONITOR_H
#define RJ_BATTERY_MONITOR_H

#include <stddef.h>
#include <stdint.h>

namespace rj_battery {

static constexpr uint32_t DEFAULT_ADC_VREF_MV = 1100UL;
static constexpr uint32_t DIVIDER_TOP_OHMS = 100000UL;
static constexpr uint32_t DIVIDER_BOTTOM_OHMS = 100000UL;

static constexpr uint8_t BATTERY_BATCH_SIZE = 16;
static constexpr uint8_t BATTERY_MIN_VALID_SAMPLES = 10;
static constexpr int RAW_ADC_MIN_VALID = 1;
static constexpr int RAW_ADC_MAX_VALID = 4094;
static constexpr uint16_t MAX_TRIMMED_SPREAD_RAW = 900;

static constexpr uint16_t MIN_VALID_BATTERY_MV = 2500;
static constexpr uint16_t MAX_VALID_BATTERY_MV = 4600;
static constexpr uint16_t EMA_SNAP_THRESHOLD_MV = 250;
static constexpr uint32_t DIAGNOSTIC_LOG_INTERVAL_MS = 5000UL;

static constexpr uint8_t MENU_VIEWPORT_ROWS = 3;

enum class BatchRejectionReason : uint8_t {
  None = 0,
  NullCalibrationCallback,
  TooFewValidSamples,
  ExcessiveTrimmedSpread,
  BatteryVoltageTooLow,
  BatteryVoltageTooHigh
};

struct BatteryDiagnostics {
  uint8_t rawSampleCount = 0;
  uint8_t validSampleCount = 0;
  uint8_t driverErrorCount = 0;
  uint8_t railLowCount = 0;
  uint8_t railHighCount = 0;
  uint16_t trimmedSpread = 0;
  uint16_t averagedRaw = 0;
  uint32_t calibratedPinMv = 0;
  uint32_t calculatedBatteryMv = 0;
  BatchRejectionReason rejectionReason = BatchRejectionReason::None;
};

struct BatteryDiagLogState {
  bool initialized = false;
  bool lastValid = false;
  uint32_t lastLoggedAtMs = 0;
};

struct BatteryReading {
  bool valid = false;
  uint16_t voltageMv = 0;
  uint8_t percent = 0;
  uint16_t averagedRaw = 0;
  uint32_t updatedAtMs = 0;
};

typedef uint32_t (*AdcRawToPinMvFn)(uint32_t rawAdc, void* userData);

/**
 * Convert calibrated ADC pin millivolts to battery pack millivolts across the resistor divider.
 */
uint32_t adcMillivoltsToBatteryMillivolts(
  uint32_t adcPinMv,
  uint32_t topOhms = DIVIDER_TOP_OHMS,
  uint32_t bottomOhms = DIVIDER_BOTTOM_OHMS
);

/**
 * Return true when scaled voltage sits inside plausible single-cell Li-ion fault bounds.
 */
bool isPlausibleBatteryVoltageMv(uint32_t batteryMv);

/**
 * Map a single-cell 3.7V Li-ion battery voltage (in mV) onto 0-100% via a piecewise discharge curve.
 */
uint8_t batteryVoltageMvToPercent(uint16_t voltageMv);

/**
 * Compute the first visible row index for the scrolling OLED menu viewport.
 */
uint8_t computeMenuTopItem(
  uint8_t selectedItem,
  uint8_t itemCount,
  uint8_t viewportRows = MENU_VIEWPORT_ROWS
);

/**
 * Compute inner fill bar pixel width (0..maxWidthPx) for valid battery readings, 0 when invalid.
 */
uint8_t computeBatteryFillWidth(const BatteryReading& reading, uint8_t maxWidthPx);

/**
 * Format prominent percentage label (e.g. "84%" or "--%" when invalid).
 */
void formatBatteryPercentText(const BatteryReading& reading, char* outBuf, size_t outSize);

/**
 * Format measured voltage line (e.g. "Voltage: 3.98 V" or "Voltage: --.-- V" when invalid).
 */
void formatBatteryVoltageText(const BatteryReading& reading, char* outBuf, size_t outSize);

/**
 * Return stable ASCII token describing a batch acceptance or rejection reason.
 */
const char* batchRejectionReasonToString(BatchRejectionReason reason);

/**
 * Rate-limit diagnostic emissions to once per interval plus immediate validity transitions.
 */
bool shouldEmitBatteryDiagnosticsLog(
  BatteryDiagLogState& state,
  bool currentValid,
  uint32_t nowMs,
  uint32_t minIntervalMs = DIAGNOSTIC_LOG_INTERVAL_MS
);

/**
 * Format complete batch diagnostics log line including counts, spread, voltages, and rejection reason.
 */
void formatBatteryDiagnosticsLog(
  const BatteryReading& reading,
  const BatteryDiagnostics& diag,
  char* outBuf,
  size_t outSize
);

/**
 * Fixed-memory, non-blocking batch sampler using trimmed outlier rejection and EMA smoothing.
 */
class BatterySampler {
public:
  BatterySampler();

  void reset();
  void discardPendingBatch();

  /**
   * Feed one raw ADC1 reading from a paced, non-blocking sample step.
   * Returns true when a full batch finishes and updates `current()`.
   */
  bool pushRawSample(
    int rawAdc,
    AdcRawToPinMvFn rawToPinMv,
    void* userData,
    uint32_t nowMs,
    uint32_t topOhms = DIVIDER_TOP_OHMS,
    uint32_t bottomOhms = DIVIDER_BOTTOM_OHMS
  );

  const BatteryReading& current() const { return current_; }
  const BatteryDiagnostics& lastDiagnostics() const { return lastDiagnostics_; }
  uint32_t revision() const { return revision_; }
  bool hasCompletedAnyBatch() const { return hasCompletedAnyBatch_; }
  bool hasEverSucceeded() const { return hasEverSucceeded_; }
  uint8_t attemptCountInBatch() const { return attemptCount_; }
  uint8_t validCountInBatch() const { return validCount_; }

private:
  void markInvalid(uint32_t nowMs);

  uint16_t validSamples_[BATTERY_BATCH_SIZE] = {};
  uint8_t attemptCount_ = 0;
  uint8_t validCount_ = 0;
  uint8_t batchDriverErrorCount_ = 0;
  uint8_t batchRailLowCount_ = 0;
  uint8_t batchRailHighCount_ = 0;
  bool hasCompletedAnyBatch_ = false;
  bool hasEverSucceeded_ = false;
  uint32_t revision_ = 0;
  BatteryReading current_{};
  BatteryDiagnostics lastDiagnostics_{};
};

} // namespace rj_battery

#endif
