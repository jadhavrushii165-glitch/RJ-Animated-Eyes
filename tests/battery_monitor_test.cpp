#include <cassert>
#include <cstdio>
#include <cstring>

#include "../RJ_Animated_Eyes/BatteryMonitor.h"

using namespace rj_battery;

namespace {

// Linear mock calibration mapping 0..4095 -> 0..3100 mV pin voltage (~typical ESP32 12 dB span)
static uint32_t mockLinearPinCalibrationMv(uint32_t rawAdc, void*) {
  return (rawAdc * 3100UL) / 4095UL;
}

static uint32_t batteryMvToMockRaw(uint32_t batteryMv) {
  const uint32_t pinMv = batteryMv / 2UL; // 100k + 100k 1:2 divider
  return (pinMv * 4095UL + 1550UL) / 3100UL;
}

static void feedBatch(
  BatterySampler& sampler,
  const int* samples,
  size_t count,
  uint32_t startMs = 1000,
  uint32_t stepMs = 50
) {
  bool completed = false;
  for (size_t i = 0; i < count; ++i) {
    completed = sampler.pushRawSample(
      samples[i],
      mockLinearPinCalibrationMv,
      nullptr,
      startMs + static_cast<uint32_t>(i) * stepMs
    );
  }
  assert(completed);
}

static void testDividerScalingAndDischargeCurve() {
  // 100k + 100k divider doubles calibrated pin millivolts accurately
  assert(adcMillivoltsToBatteryMillivolts(0) == 0);
  assert(adcMillivoltsToBatteryMillivolts(1500) == 3000);
  assert(adcMillivoltsToBatteryMillivolts(1850) == 3700);
  assert(adcMillivoltsToBatteryMillivolts(2100) == 4200);
  assert(adcMillivoltsToBatteryMillivolts(1500, 100000, 0) == 0);

  // Custom piecewise linear voltage-to-percentage breakpoints & clamping (3300 mV -> 0%, 3700 mV -> 100%)
  assert(batteryVoltageMvToPercent(0) == 0);
  assert(batteryVoltageMvToPercent(2500) == 0);
  assert(batteryVoltageMvToPercent(2900) == 0);
  assert(batteryVoltageMvToPercent(3299) == 0);
  assert(batteryVoltageMvToPercent(3300) == 0);
  assert(batteryVoltageMvToPercent(3400) == 20);
  assert(batteryVoltageMvToPercent(3500) == 40);
  assert(batteryVoltageMvToPercent(3550) == 60);
  assert(batteryVoltageMvToPercent(3600) == 80);
  assert(batteryVoltageMvToPercent(3700) == 100);
  assert(batteryVoltageMvToPercent(3701) == 100);
  assert(batteryVoltageMvToPercent(4200) == 100);
  assert(batteryVoltageMvToPercent(4600) == 100);

  // Piecewise linear interpolation across every segment
  assert(batteryVoltageMvToPercent(3325) == 5);
  assert(batteryVoltageMvToPercent(3350) == 10);
  assert(batteryVoltageMvToPercent(3375) == 15);
  assert(batteryVoltageMvToPercent(3425) == 25);
  assert(batteryVoltageMvToPercent(3450) == 30);
  assert(batteryVoltageMvToPercent(3470) == 34);
  assert(batteryVoltageMvToPercent(3475) == 35);
  assert(batteryVoltageMvToPercent(3510) == 44);
  assert(batteryVoltageMvToPercent(3525) == 50);
  assert(batteryVoltageMvToPercent(3540) == 56);
  assert(batteryVoltageMvToPercent(3560) == 64);
  assert(batteryVoltageMvToPercent(3575) == 70);
  assert(batteryVoltageMvToPercent(3590) == 76);
  assert(batteryVoltageMvToPercent(3625) == 85);
  assert(batteryVoltageMvToPercent(3650) == 90);
  assert(batteryVoltageMvToPercent(3675) == 95);
  assert(batteryVoltageMvToPercent(3695) == 99);

  uint8_t prev = 0;
  for (uint16_t mv = 3000; mv <= 4300; ++mv) {
    const uint8_t pct = batteryVoltageMvToPercent(mv);
    assert(pct >= prev);
    assert(pct <= 100);
    prev = pct;
  }

  // Plausibility bounds guard against missing/shorted/boost-faulted inputs
  assert(!isPlausibleBatteryVoltageMv(0));
  assert(!isPlausibleBatteryVoltageMv(2499));
  assert(isPlausibleBatteryVoltageMv(2500));
  assert(isPlausibleBatteryVoltageMv(3700));
  assert(isPlausibleBatteryVoltageMv(4200));
  assert(isPlausibleBatteryVoltageMv(4600));
  assert(!isPlausibleBatteryVoltageMv(4601));
  assert(!isPlausibleBatteryVoltageMv(6200));

  std::printf("[PASS] Voltage divider math & single-cell Li-ion discharge curve\n");
}

static void testNoiseTrimmingSmoothingAndValidReading() {
  BatterySampler sampler;
  assert(!sampler.current().valid);
  assert(sampler.current().percent == 0);
  assert(!sampler.hasCompletedAnyBatch());

  // Nominal ~3550 mV (~60%) with un-capacitored noise: 2 low glitches + 2 high spikes inside 16 samples
  const int baseRaw = static_cast<int>(batteryMvToMockRaw(3550));
  int noisyBatch[BATTERY_BATCH_SIZE] = {
    baseRaw, baseRaw + 5, 120, baseRaw - 6,
    baseRaw + 3, 3950, baseRaw - 2, baseRaw + 4,
    baseRaw - 4, baseRaw + 1, 95, baseRaw,
    baseRaw - 3, 4050, baseRaw + 2, baseRaw - 1
  };

  for (size_t i = 0; i < BATTERY_BATCH_SIZE - 1; ++i) {
    const bool done = sampler.pushRawSample(noisyBatch[i], mockLinearPinCalibrationMv, nullptr, 100 + i);
    assert(!done);
  }
  assert(sampler.pushRawSample(noisyBatch[BATTERY_BATCH_SIZE - 1], mockLinearPinCalibrationMv, nullptr, 200));

  assert(sampler.hasCompletedAnyBatch());
  assert(sampler.current().valid);
  // Outliers dropped cleanly, reading tracks ~3550 mV (~60%) without jumping to spikes
  assert(sampler.current().voltageMv >= 3535 && sampler.current().voltageMv <= 3565);
  assert(sampler.current().percent >= 56 && sampler.current().percent <= 64);
  assert(sampler.revision() == 1);

  // EMA smoothing gently tracks a small step down (3500 mV -> blended toward ~3536 mV)
  const int stepDownRaw = static_cast<int>(batteryMvToMockRaw(3500));
  int batchStep[BATTERY_BATCH_SIZE];
  for (size_t i = 0; i < BATTERY_BATCH_SIZE; ++i) batchStep[i] = stepDownRaw;
  const uint16_t beforeMv = sampler.current().voltageMv;
  feedBatch(sampler, batchStep, BATTERY_BATCH_SIZE, 1000);
  assert(sampler.current().valid);
  assert(sampler.current().voltageMv < beforeMv);
  assert(sampler.current().voltageMv > 3500); // smoothed rather than jumping immediately

  // Large legitimate step (>= 250 mV, e.g. plugging in charger 4180 mV -> clamped 100%) snaps cleanly
  const int stepChargeRaw = static_cast<int>(batteryMvToMockRaw(4180));
  int batchCharge[BATTERY_BATCH_SIZE];
  for (size_t i = 0; i < BATTERY_BATCH_SIZE; ++i) batchCharge[i] = stepChargeRaw;
  feedBatch(sampler, batchCharge, BATTERY_BATCH_SIZE, 2000);
  assert(sampler.current().valid);
  assert(sampler.current().voltageMv >= 4165 && sampler.current().voltageMv <= 4195);
  assert(sampler.current().percent == 100);

  std::printf("[PASS] Noise rejection (no 100nF cap), trimmed mean & EMA smoothing\n");
}

static void testInvalidReadingsNeverShow100PercentAndRecordingRetainsReading() {
  // 1) ADC driver failure (-1) must stay invalid and NEVER show 100%
  {
    BatterySampler s;
    int errBatch[BATTERY_BATCH_SIZE];
    for (size_t i = 0; i < BATTERY_BATCH_SIZE; ++i) errBatch[i] = -1;
    feedBatch(s, errBatch, BATTERY_BATCH_SIZE, 500);
    assert(s.hasCompletedAnyBatch());
    assert(!s.current().valid);
    assert(s.current().voltageMv == 0);
    assert(s.current().percent == 0);
  }

  // 2) Floating / 3.3V-saturated rail (4095 or 4094 -> 6.2V battery) must NEVER clamp to 100%
  {
    BatterySampler s;
    int saturatedRail[BATTERY_BATCH_SIZE];
    for (size_t i = 0; i < BATTERY_BATCH_SIZE; ++i) saturatedRail[i] = 4095;
    feedBatch(s, saturatedRail, BATTERY_BATCH_SIZE, 600);
    assert(!s.current().valid);
    assert(s.current().percent == 0);

    int overVoltageNearMax[BATTERY_BATCH_SIZE];
    for (size_t i = 0; i < BATTERY_BATCH_SIZE; ++i) overVoltageNearMax[i] = 4090;
    feedBatch(s, overVoltageNearMax, BATTERY_BATCH_SIZE, 700);
    assert(!s.current().valid);
    assert(s.current().voltageMv == 0);
    assert(s.current().percent == 0);
  }

  // 3) Grounded / open-low rail (0 or < 2.5V battery) must be invalid
  {
    BatterySampler s;
    int zeroRail[BATTERY_BATCH_SIZE];
    for (size_t i = 0; i < BATTERY_BATCH_SIZE; ++i) zeroRail[i] = 0;
    feedBatch(s, zeroRail, BATTERY_BATCH_SIZE, 800);
    assert(!s.current().valid);

    const int deadRaw = static_cast<int>(batteryMvToMockRaw(1900));
    int underVolt[BATTERY_BATCH_SIZE];
    for (size_t i = 0; i < BATTERY_BATCH_SIZE; ++i) underVolt[i] = deadRaw;
    feedBatch(s, underVolt, BATTERY_BATCH_SIZE, 900);
    assert(!s.current().valid);
    assert(s.current().percent == 0);
  }

  // 4) Unstable wide-swing floating EMI across middle band is rejected safely
  {
    BatterySampler s;
    int wildFloating[BATTERY_BATCH_SIZE] = {
      1100, 3500, 1200, 3400, 1300, 3300, 1400, 3200,
      1150, 3450, 1250, 3350, 1350, 3250, 1450, 3150
    };
    feedBatch(s, wildFloating, BATTERY_BATCH_SIZE, 1000);
    assert(!s.current().valid);
    assert(s.current().percent == 0);
  }

  // 5) Recording pause via discardPendingBatch retains last valid reading cleanly, then subsequent fault clears it
  {
    BatterySampler s;
    const int okRaw = static_cast<int>(batteryMvToMockRaw(3950));
    int okBatch[BATTERY_BATCH_SIZE];
    for (size_t i = 0; i < BATTERY_BATCH_SIZE; ++i) okBatch[i] = okRaw;
    feedBatch(s, okBatch, BATTERY_BATCH_SIZE, 1100);
    assert(s.current().valid);
    const uint16_t savedMv = s.current().voltageMv;
    const uint8_t savedPct = s.current().percent;

    // Halfway into next batch, audio recording starts -> pending samples discarded without corrupting saved reading
    assert(!s.pushRawSample(okRaw, mockLinearPinCalibrationMv, nullptr, 1200));
    assert(s.attemptCountInBatch() == 1);
    s.discardPendingBatch();
    assert(s.attemptCountInBatch() == 0);
    assert(s.current().valid);
    assert(s.current().voltageMv == savedMv);
    assert(s.current().percent == savedPct);

    // If hardware ADC later fails while idle, valid drops false instead of keeping stale reading
    int failBatch[BATTERY_BATCH_SIZE];
    for (size_t i = 0; i < BATTERY_BATCH_SIZE; ++i) failBatch[i] = -1;
    feedBatch(s, failBatch, BATTERY_BATCH_SIZE, 2000);
    assert(!s.current().valid);
    assert(s.current().percent == 0);
  }

  std::printf("[PASS] Invalid ADC safety (no false 100%%) & recording retention\n");
}

static void testFormattingGaugeAndMenuViewport() {
  char pct[16];
  char volt[32];

  BatteryReading invalidReading{};
  formatBatteryPercentText(invalidReading, pct, sizeof(pct));
  formatBatteryVoltageText(invalidReading, volt, sizeof(volt));
  assert(strcmp(pct, "--%") == 0);
  assert(strcmp(volt, "Voltage: --.-- V") == 0);
  assert(computeBatteryFillWidth(invalidReading, 36) == 0);

  BatteryReading lowReading{};
  lowReading.valid = true;
  lowReading.voltageMv = 3386; // rounds to 3.39 V
  lowReading.percent = 1;
  formatBatteryPercentText(lowReading, pct, sizeof(pct));
  formatBatteryVoltageText(lowReading, volt, sizeof(volt));
  assert(strcmp(pct, "1%") == 0);
  assert(strcmp(volt, "Voltage: 3.39 V") == 0);
  assert(computeBatteryFillWidth(lowReading, 36) == 2); // minimum visible sliver for >0%

  BatteryReading fullReading{};
  fullReading.valid = true;
  fullReading.voltageMv = 4200;
  fullReading.percent = 100;
  formatBatteryPercentText(fullReading, pct, sizeof(pct));
  formatBatteryVoltageText(fullReading, volt, sizeof(volt));
  assert(strcmp(pct, "100%") == 0);
  assert(strcmp(volt, "Voltage: 4.20 V") == 0);
  assert(computeBatteryFillWidth(fullReading, 36) == 36);

  // Menu viewport with 8 items (7 originals + Battery) and 3-row viewport
  assert(computeMenuTopItem(0, 8, 3) == 0);
  assert(computeMenuTopItem(1, 8, 3) == 0);
  assert(computeMenuTopItem(2, 8, 3) == 0);
  assert(computeMenuTopItem(3, 8, 3) == 1);
  assert(computeMenuTopItem(4, 8, 3) == 2);
  assert(computeMenuTopItem(5, 8, 3) == 3);
  assert(computeMenuTopItem(6, 8, 3) == 4); // Battery centered/visible in bottom slot [4,5,6]
  assert(computeMenuTopItem(7, 8, 3) == 5); // Back visible in bottom slot [5,6,7]
  assert(computeMenuTopItem(99, 8, 3) == 5);

  std::printf("[PASS] UI text formatting, gauge width & 8-item menu viewport\n");
}

static void testInitialInvalidRecoveryDiagnosticsAndAllRejectionReasons() {
  // 1) Initial invalid batches do not permanently suppress faster recovery: hasEverSucceeded stays false until a valid batch passes
  BatterySampler s;
  assert(!s.hasCompletedAnyBatch());
  assert(!s.hasEverSucceeded());

  // Batch 1: too few valid samples (all zeros)
  int zeroBatch[BATTERY_BATCH_SIZE];
  for (size_t i = 0; i < BATTERY_BATCH_SIZE; ++i) zeroBatch[i] = 0;
  feedBatch(s, zeroBatch, BATTERY_BATCH_SIZE, 100);
  assert(s.hasCompletedAnyBatch());
  assert(!s.hasEverSucceeded());
  assert(!s.current().valid);
  assert(s.lastDiagnostics().rawSampleCount == BATTERY_BATCH_SIZE);
  assert(s.lastDiagnostics().validSampleCount == 0);
  assert(s.lastDiagnostics().railLowCount == BATTERY_BATCH_SIZE);
  assert(s.lastDiagnostics().railHighCount == 0);
  assert(s.lastDiagnostics().driverErrorCount == 0);
  assert(s.lastDiagnostics().rejectionReason == BatchRejectionReason::TooFewValidSamples);

  // Batch 2: still ramping below 2500 mV (e.g. 1000 mV pin -> 2000 mV battery)
  const int rampLowRaw = static_cast<int>(batteryMvToMockRaw(2000));
  int rampBatch[BATTERY_BATCH_SIZE];
  for (size_t i = 0; i < BATTERY_BATCH_SIZE; ++i) rampBatch[i] = rampLowRaw;
  feedBatch(s, rampBatch, BATTERY_BATCH_SIZE, 1000);
  assert(!s.hasEverSucceeded());
  assert(!s.current().valid);
  assert(s.lastDiagnostics().rawSampleCount == BATTERY_BATCH_SIZE);
  assert(s.lastDiagnostics().validSampleCount == BATTERY_BATCH_SIZE);
  assert(s.lastDiagnostics().trimmedSpread == 0);
  assert(s.lastDiagnostics().averagedRaw == static_cast<uint16_t>(rampLowRaw));
  assert(s.lastDiagnostics().calibratedPinMv >= 995 && s.lastDiagnostics().calibratedPinMv <= 1005);
  assert(s.lastDiagnostics().calculatedBatteryMv >= 1990 && s.lastDiagnostics().calculatedBatteryMv <= 2010);
  assert(s.lastDiagnostics().rejectionReason == BatchRejectionReason::BatteryVoltageTooLow);

  // Batch 3: settles cleanly at 2.00 V pin -> 4.00 V battery -> valid reading obtained
  const int validRaw = static_cast<int>(batteryMvToMockRaw(4000));
  int validBatch[BATTERY_BATCH_SIZE];
  for (size_t i = 0; i < BATTERY_BATCH_SIZE; ++i) validBatch[i] = validRaw;
  feedBatch(s, validBatch, BATTERY_BATCH_SIZE, 2000);
  assert(s.hasEverSucceeded());
  assert(s.current().valid);
  assert(s.current().voltageMv >= 3990 && s.current().voltageMv <= 4010);
  assert(s.lastDiagnostics().rejectionReason == BatchRejectionReason::None);
  assert(s.lastDiagnostics().calibratedPinMv >= 1995 && s.lastDiagnostics().calibratedPinMv <= 2005);
  assert(s.lastDiagnostics().calculatedBatteryMv >= 3990 && s.lastDiagnostics().calculatedBatteryMv <= 4010);

  // Verify remaining rejection reasons individually
  // ExcessiveTrimmedSpread
  {
    BatterySampler sSpread;
    int spreadBatch[BATTERY_BATCH_SIZE] = {
      1100, 3500, 1200, 3400, 1300, 3300, 1400, 3200,
      1150, 3450, 1250, 3350, 1350, 3250, 1450, 3150
    };
    feedBatch(sSpread, spreadBatch, BATTERY_BATCH_SIZE, 100);
    assert(!sSpread.current().valid);
    assert(sSpread.lastDiagnostics().validSampleCount == BATTERY_BATCH_SIZE);
    assert(sSpread.lastDiagnostics().trimmedSpread > MAX_TRIMMED_SPREAD_RAW);
    assert(sSpread.lastDiagnostics().rejectionReason == BatchRejectionReason::ExcessiveTrimmedSpread);
  }

  // BatteryVoltageTooHigh (> 4600 mV)
  {
    BatterySampler sHigh;
    const int highRaw = static_cast<int>(batteryMvToMockRaw(4900));
    int highBatch[BATTERY_BATCH_SIZE];
    for (size_t i = 0; i < BATTERY_BATCH_SIZE; ++i) highBatch[i] = highRaw;
    feedBatch(sHigh, highBatch, BATTERY_BATCH_SIZE, 100);
    assert(!sHigh.current().valid);
    assert(sHigh.lastDiagnostics().calculatedBatteryMv > MAX_VALID_BATTERY_MV);
    assert(sHigh.lastDiagnostics().rejectionReason == BatchRejectionReason::BatteryVoltageTooHigh);
  }

  // TooFewValidSamples mixed rails + driver errors (-1, 0, 4095)
  {
    BatterySampler sMix;
    int mixBatch[BATTERY_BATCH_SIZE] = {
      -1, -1, 0, 0, 4095, 4095, 4095, 2500,
      2500, 2500, 2500, 2500, 2500, 2500, 2500, 2500
    }; // only 9 valid (< 10)
    feedBatch(sMix, mixBatch, BATTERY_BATCH_SIZE, 100);
    assert(!sMix.current().valid);
    assert(sMix.lastDiagnostics().validSampleCount == 9);
    assert(sMix.lastDiagnostics().driverErrorCount == 2);
    assert(sMix.lastDiagnostics().railLowCount == 2);
    assert(sMix.lastDiagnostics().railHighCount == 3);
    assert(sMix.lastDiagnostics().rejectionReason == BatchRejectionReason::TooFewValidSamples);
  }

  // Null calibration callback
  {
    BatterySampler sNull;
    assert(sNull.pushRawSample(2500, nullptr, nullptr, 100));
    assert(!sNull.current().valid);
    assert(sNull.lastDiagnostics().rejectionReason == BatchRejectionReason::NullCalibrationCallback);
  }

  // Diagnostic rate limiter: initial log + 5s periodic + immediate transition emission + formatter output
  {
    BatteryDiagLogState logState{};
    assert(shouldEmitBatteryDiagnosticsLog(logState, false, 1000));   // initial state
    assert(!shouldEmitBatteryDiagnosticsLog(logState, false, 3000));  // < 5s, unchanged
    assert(shouldEmitBatteryDiagnosticsLog(logState, true, 3100));    // immediate invalid -> valid transition
    assert(!shouldEmitBatteryDiagnosticsLog(logState, true, 7900));   // < 5s since transition
    assert(shouldEmitBatteryDiagnosticsLog(logState, true, 8100));    // >= 5s periodic (8100 - 3100 = 5000)
    assert(shouldEmitBatteryDiagnosticsLog(logState, false, 8500));   // immediate valid -> invalid transition

    char logBuf[160];
    formatBatteryDiagnosticsLog(s.current(), s.lastDiagnostics(), logBuf, sizeof(logBuf));
    assert(strstr(logBuf, "[BAT-DIAG] state=VALID ") == logBuf);
    assert(strstr(logBuf, "rawCount=16 validCount=16 ") != nullptr);
    assert(strstr(logBuf, "reason=none ") != nullptr);
  }

  std::printf("[PASS] Invalid initial recovery, diagnostic fields, rate-limiter & rejection reasons\n");
}

} // namespace

int main() {
  testDividerScalingAndDischargeCurve();
  testNoiseTrimmingSmoothingAndValidReading();
  testInvalidReadingsNeverShow100PercentAndRecordingRetainsReading();
  testFormattingGaugeAndMenuViewport();
  testInitialInvalidRecoveryDiagnosticsAndAllRejectionReasons();
  std::printf("ALL_BATTERY_MONITOR_TESTS_PASSED (5 suites)\n");
  return 0;
}
