#include "BatteryMonitor.h"

#include <stdio.h>
#include <string.h>

namespace rj_battery {

namespace {

struct DischargeCurvePoint {
  uint16_t voltageMv;
  uint8_t percent;
};

// Custom piecewise linear battery voltage-to-percentage curve ordered ascending by voltage.
// Isolated here so calibration/curve adjustments stay decoupled from ADC sampling and diagnostics.
static const DischargeCurvePoint LIION_DISCHARGE_CURVE[] = {
  { 3300,   0 },
  { 3400,  20 },
  { 3500,  40 },
  { 3550,  60 },
  { 3600,  80 },
  { 3700, 100 }
};

void insertionSortU16(uint16_t* values, uint8_t count) {
  for (uint8_t i = 1; i < count; ++i) {
    const uint16_t key = values[i];
    int16_t j = static_cast<int16_t>(i) - 1;
    while (j >= 0 && values[j] > key) {
      values[j + 1] = values[j];
      --j;
    }
    values[j + 1] = key;
  }
}

uint16_t absDiffU16(uint16_t a, uint16_t b) {
  return (a >= b) ? static_cast<uint16_t>(a - b) : static_cast<uint16_t>(b - a);
}

} // namespace

uint32_t adcMillivoltsToBatteryMillivolts(
  uint32_t adcPinMv,
  uint32_t topOhms,
  uint32_t bottomOhms
) {
  if (bottomOhms == 0) return 0;
  const uint64_t totalOhms = static_cast<uint64_t>(topOhms) + static_cast<uint64_t>(bottomOhms);
  const uint64_t scaled = static_cast<uint64_t>(adcPinMv) * totalOhms;
  return static_cast<uint32_t>((scaled + (bottomOhms / 2U)) / bottomOhms);
}

bool isPlausibleBatteryVoltageMv(uint32_t batteryMv) {
  return batteryMv >= MIN_VALID_BATTERY_MV && batteryMv <= MAX_VALID_BATTERY_MV;
}

uint8_t batteryVoltageMvToPercent(uint16_t voltageMv) {
  const size_t count = sizeof(LIION_DISCHARGE_CURVE) / sizeof(LIION_DISCHARGE_CURVE[0]);
  if (voltageMv <= LIION_DISCHARGE_CURVE[0].voltageMv) {
    return LIION_DISCHARGE_CURVE[0].percent;
  }
  if (voltageMv >= LIION_DISCHARGE_CURVE[count - 1].voltageMv) {
    return LIION_DISCHARGE_CURVE[count - 1].percent;
  }

  for (size_t i = 1; i < count; ++i) {
    const DischargeCurvePoint& lo = LIION_DISCHARGE_CURVE[i - 1];
    const DischargeCurvePoint& hi = LIION_DISCHARGE_CURVE[i];
    if (voltageMv <= hi.voltageMv) {
      const uint32_t spanMv = static_cast<uint32_t>(hi.voltageMv - lo.voltageMv);
      const uint32_t spanPct = static_cast<uint32_t>(hi.percent - lo.percent);
      const uint32_t offsetMv = static_cast<uint32_t>(voltageMv - lo.voltageMv);
      const uint32_t interpolated = static_cast<uint32_t>(lo.percent) +
        ((offsetMv * spanPct) + (spanMv / 2U)) / spanMv;
      return static_cast<uint8_t>((interpolated > 100U) ? 100U : interpolated);
    }
  }

  return 100;
}

uint8_t computeMenuTopItem(uint8_t selectedItem, uint8_t itemCount, uint8_t viewportRows) {
  if (itemCount <= viewportRows || viewportRows == 0) {
    return 0;
  }
  uint8_t clampedSelected = (selectedItem < itemCount) ? selectedItem : static_cast<uint8_t>(itemCount - 1U);
  if (clampedSelected < viewportRows) {
    return 0;
  }
  const uint8_t candidate = static_cast<uint8_t>(clampedSelected - (viewportRows - 1U));
  const uint8_t maxTop = static_cast<uint8_t>(itemCount - viewportRows);
  return (candidate > maxTop) ? maxTop : candidate;
}

uint8_t computeBatteryFillWidth(const BatteryReading& reading, uint8_t maxWidthPx) {
  if (!reading.valid || maxWidthPx == 0 || reading.percent == 0) {
    return 0;
  }
  const uint8_t pct = (reading.percent > 100) ? 100 : reading.percent;
  uint16_t width = (static_cast<uint16_t>(pct) * static_cast<uint16_t>(maxWidthPx) + 50U) / 100U;
  if (width < 2U && maxWidthPx >= 2U) {
    width = 2U;
  }
  if (width > maxWidthPx) {
    width = maxWidthPx;
  }
  return static_cast<uint8_t>(width);
}

void formatBatteryPercentText(const BatteryReading& reading, char* outBuf, size_t outSize) {
  if (outBuf == nullptr || outSize == 0) return;
  if (!reading.valid) {
    snprintf(outBuf, outSize, "--%%");
    return;
  }
  const uint8_t pct = (reading.percent > 100) ? 100 : reading.percent;
  snprintf(outBuf, outSize, "%u%%", static_cast<unsigned int>(pct));
}

void formatBatteryVoltageText(const BatteryReading& reading, char* outBuf, size_t outSize) {
  if (outBuf == nullptr || outSize == 0) return;
  if (!reading.valid) {
    snprintf(outBuf, outSize, "Voltage: --.-- V");
    return;
  }
  const uint32_t centiVolts = (static_cast<uint32_t>(reading.voltageMv) + 5U) / 10U;
  snprintf(
    outBuf,
    outSize,
    "Voltage: %u.%02u V",
    static_cast<unsigned int>(centiVolts / 100U),
    static_cast<unsigned int>(centiVolts % 100U)
  );
}

const char* batchRejectionReasonToString(BatchRejectionReason reason) {
  switch (reason) {
    case BatchRejectionReason::None:
      return "none";
    case BatchRejectionReason::NullCalibrationCallback:
      return "null_calibration_callback";
    case BatchRejectionReason::TooFewValidSamples:
      return "too_few_valid_samples";
    case BatchRejectionReason::ExcessiveTrimmedSpread:
      return "excessive_trimmed_spread";
    case BatchRejectionReason::BatteryVoltageTooLow:
      return "battery_voltage_too_low";
    case BatchRejectionReason::BatteryVoltageTooHigh:
      return "battery_voltage_too_high";
    default:
      return "unknown";
  }
}

bool shouldEmitBatteryDiagnosticsLog(
  BatteryDiagLogState& state,
  bool currentValid,
  uint32_t nowMs,
  uint32_t minIntervalMs
) {
  if (!state.initialized) {
    state.initialized = true;
    state.lastValid = currentValid;
    state.lastLoggedAtMs = nowMs;
    return true;
  }

  if (currentValid != state.lastValid) {
    state.lastValid = currentValid;
    state.lastLoggedAtMs = nowMs;
    return true;
  }

  if (static_cast<uint32_t>(nowMs - state.lastLoggedAtMs) >= minIntervalMs) {
    state.lastLoggedAtMs = nowMs;
    return true;
  }

  return false;
}

void formatBatteryDiagnosticsLog(
  const BatteryReading& reading,
  const BatteryDiagnostics& diag,
  char* outBuf,
  size_t outSize
) {
  if (outBuf == nullptr || outSize == 0) return;
  snprintf(
    outBuf,
    outSize,
    "[BAT-DIAG] state=%s rawCount=%u validCount=%u spread=%u avgRaw=%u pinMv=%lu batMv=%lu pct=%u reason=%s low=%u high=%u err=%u",
    reading.valid ? "VALID" : "INVALID",
    static_cast<unsigned int>(diag.rawSampleCount),
    static_cast<unsigned int>(diag.validSampleCount),
    static_cast<unsigned int>(diag.trimmedSpread),
    static_cast<unsigned int>(diag.averagedRaw),
    static_cast<unsigned long>(diag.calibratedPinMv),
    static_cast<unsigned long>(diag.calculatedBatteryMv),
    static_cast<unsigned int>(reading.percent),
    batchRejectionReasonToString(diag.rejectionReason),
    static_cast<unsigned int>(diag.railLowCount),
    static_cast<unsigned int>(diag.railHighCount),
    static_cast<unsigned int>(diag.driverErrorCount)
  );
}

BatterySampler::BatterySampler() {
  reset();
}

void BatterySampler::reset() {
  memset(validSamples_, 0, sizeof(validSamples_));
  attemptCount_ = 0;
  validCount_ = 0;
  batchDriverErrorCount_ = 0;
  batchRailLowCount_ = 0;
  batchRailHighCount_ = 0;
  hasCompletedAnyBatch_ = false;
  hasEverSucceeded_ = false;
  revision_ = 0;
  current_ = BatteryReading{};
  lastDiagnostics_ = BatteryDiagnostics{};
}

void BatterySampler::discardPendingBatch() {
  memset(validSamples_, 0, sizeof(validSamples_));
  attemptCount_ = 0;
  validCount_ = 0;
  batchDriverErrorCount_ = 0;
  batchRailLowCount_ = 0;
  batchRailHighCount_ = 0;
}

void BatterySampler::markInvalid(uint32_t nowMs) {
  current_.valid = false;
  current_.voltageMv = 0;
  current_.percent = 0;
  current_.averagedRaw = 0;
  current_.updatedAtMs = nowMs;
  hasCompletedAnyBatch_ = true;
  ++revision_;
}

bool BatterySampler::pushRawSample(
  int rawAdc,
  AdcRawToPinMvFn rawToPinMv,
  void* userData,
  uint32_t nowMs,
  uint32_t topOhms,
  uint32_t bottomOhms
) {
  if (rawToPinMv == nullptr) {
    BatteryDiagnostics diag{};
    diag.rawSampleCount = static_cast<uint8_t>(attemptCount_ + 1U);
    diag.validSampleCount = validCount_;
    diag.driverErrorCount = batchDriverErrorCount_;
    diag.railLowCount = batchRailLowCount_;
    diag.railHighCount = batchRailHighCount_;
    diag.rejectionReason = BatchRejectionReason::NullCalibrationCallback;
    lastDiagnostics_ = diag;
    discardPendingBatch();
    markInvalid(nowMs);
    return true;
  }

  if (rawAdc < 0) {
    if (batchDriverErrorCount_ < 255) ++batchDriverErrorCount_;
  } else if (rawAdc < RAW_ADC_MIN_VALID) {
    if (batchRailLowCount_ < 255) ++batchRailLowCount_;
  } else if (rawAdc > RAW_ADC_MAX_VALID) {
    if (batchRailHighCount_ < 255) ++batchRailHighCount_;
  } else if (validCount_ < BATTERY_BATCH_SIZE) {
    validSamples_[validCount_++] = static_cast<uint16_t>(rawAdc);
  }
  ++attemptCount_;

  if (attemptCount_ < BATTERY_BATCH_SIZE) {
    return false;
  }

  BatteryDiagnostics diag{};
  diag.rawSampleCount = attemptCount_;
  diag.validSampleCount = validCount_;
  diag.driverErrorCount = batchDriverErrorCount_;
  diag.railLowCount = batchRailLowCount_;
  diag.railHighCount = batchRailHighCount_;

  const uint8_t count = validCount_;
  uint16_t batch[BATTERY_BATCH_SIZE] = {};
  if (count > 0) {
    memcpy(batch, validSamples_, static_cast<size_t>(count) * sizeof(uint16_t));
  }
  discardPendingBatch();

  if (count < BATTERY_MIN_VALID_SAMPLES) {
    diag.rejectionReason = BatchRejectionReason::TooFewValidSamples;
    lastDiagnostics_ = diag;
    markInvalid(nowMs);
    return true;
  }

  insertionSortU16(batch, count);

  const uint8_t trimEachEnd = static_cast<uint8_t>(count / 4U);
  const uint8_t startIdx = trimEachEnd;
  const uint8_t endIdx = static_cast<uint8_t>(count - trimEachEnd);
  if (endIdx <= startIdx) {
    diag.rejectionReason = BatchRejectionReason::TooFewValidSamples;
    lastDiagnostics_ = diag;
    markInvalid(nowMs);
    return true;
  }

  const uint16_t spread = static_cast<uint16_t>(batch[endIdx - 1U] - batch[startIdx]);
  diag.trimmedSpread = spread;
  if (spread > MAX_TRIMMED_SPREAD_RAW) {
    diag.rejectionReason = BatchRejectionReason::ExcessiveTrimmedSpread;
    lastDiagnostics_ = diag;
    markInvalid(nowMs);
    return true;
  }

  uint32_t rawSum = 0;
  const uint8_t usedCount = static_cast<uint8_t>(endIdx - startIdx);
  for (uint8_t i = startIdx; i < endIdx; ++i) {
    rawSum += batch[i];
  }
  const uint16_t averagedRaw = static_cast<uint16_t>((rawSum + (usedCount / 2U)) / usedCount);

  const uint32_t pinMv = rawToPinMv(averagedRaw, userData);
  const uint32_t batteryMv32 = adcMillivoltsToBatteryMillivolts(pinMv, topOhms, bottomOhms);
  diag.averagedRaw = averagedRaw;
  diag.calibratedPinMv = pinMv;
  diag.calculatedBatteryMv = batteryMv32;

  if (batteryMv32 < MIN_VALID_BATTERY_MV) {
    diag.rejectionReason = BatchRejectionReason::BatteryVoltageTooLow;
    lastDiagnostics_ = diag;
    markInvalid(nowMs);
    return true;
  }
  if (batteryMv32 > MAX_VALID_BATTERY_MV) {
    diag.rejectionReason = BatchRejectionReason::BatteryVoltageTooHigh;
    lastDiagnostics_ = diag;
    markInvalid(nowMs);
    return true;
  }

  const uint16_t measuredMv = static_cast<uint16_t>(batteryMv32);
  uint16_t smoothedMv = measuredMv;
  if (current_.valid && absDiffU16(measuredMv, current_.voltageMv) < EMA_SNAP_THRESHOLD_MV) {
    smoothedMv = static_cast<uint16_t>(
      (static_cast<uint32_t>(current_.voltageMv) * 3U + static_cast<uint32_t>(measuredMv) + 2U) / 4U
    );
  }

  diag.rejectionReason = BatchRejectionReason::None;
  lastDiagnostics_ = diag;

  current_.valid = true;
  current_.voltageMv = smoothedMv;
  current_.percent = batteryVoltageMvToPercent(smoothedMv);
  current_.averagedRaw = averagedRaw;
  current_.updatedAtMs = nowMs;
  hasCompletedAnyBatch_ = true;
  hasEverSucceeded_ = true;
  ++revision_;
  return true;
}

} // namespace rj_battery
