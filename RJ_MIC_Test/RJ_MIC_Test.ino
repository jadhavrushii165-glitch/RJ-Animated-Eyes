/*
  RJ_MIC_Test.ino
  Standalone MAX9814 Microphone Diagnostic and Test Sketch for ESP32
  
  Hardware Connections:
    - MAX9814 VDD  -> ESP32 3V3
    - MAX9814 GND  -> ESP32 GND
    - MAX9814 OUT  -> ESP32 GPIO34 (ADC1_CH6)
    - GAIN and AR  -> Left unconnected (Default 60 dB AGC gain)
    - (GPS remains connected on GPIO16/GPIO17)
  
  ADC Configuration:
    - Resolution: 12-bit (0 to 4095)
    - Attenuation: 11 dB (~0V to ~3.1V dynamic range)
    - MAX9814 DC Bias: ~1.25V (~1500 - 1750 ADC counts)
  
  Output:
    - Baud rate: 115200 baud
    - Update rate: ~5 Hz (every 200 ms)
    - Displays: Average, Minimum, Maximum, Peak-to-Peak variation,
      a visual VU-meter text bar, and sound level classification
      (Silence / Speaking / Clapping).
*/

#include <Arduino.h>

// Hardware Pin Definition
static const int MIC_PIN = 34; // GPIO34 (Input-only, ADC1_CH6)
static const uint32_t SERIAL_BAUD = 115200;

// Sampling Window Configuration (5 Hz = 200 ms per window)
static const uint32_t WINDOW_MS = 200;

// Peak-to-Peak Classification Thresholds
static const uint16_t THRESHOLD_SPEAKING = 200;
static const uint16_t THRESHOLD_CLAP = 1200;
static const uint16_t MAX_BAR_AMPLITUDE = 3000;
static const int VU_BAR_WIDTH = 20;

void setup() {
  Serial.begin(SERIAL_BAUD);
  delay(1000);
  
  // Configure ESP32 ADC for GPIO34
  analogReadResolution(12);                    // 12-bit resolution: 0 - 4095
  analogSetPinAttenuation(MIC_PIN, ADC_11db);  // 11 dB attenuation: 0V - ~3.1V range
  
  Serial.println();
  Serial.println("############################################################");
  Serial.println("#            RJ MAX9814 Microphone Standalone Test         #");
  Serial.println("############################################################");
  Serial.printf("# ESP32 Chip Model:     %s Rev %d\n", ESP.getChipModel(), ESP.getChipRevision());
  Serial.printf("# Analog Input Pin:     GPIO%d (ADC1_CH6)\n", MIC_PIN);
  Serial.println("# ADC Resolution:       12-bit (0 - 4095 counts)");
  Serial.println("# ADC Attenuation:      11 dB (0V - ~3.1V range)");
  Serial.println("# Expected DC Bias:     ~1.25V (~1500 - 1750 counts)");
  Serial.printf("# Refresh Rate:         ~5 Hz (%u ms sampling window)\n", WINDOW_MS);
  Serial.println("# Baud Rate:            115200 baud");
  Serial.println("############################################################");
  Serial.println("# Sound Level Guide:");
  Serial.println("#   - SILENCE / QUIET:    Peak-to-Peak < 200");
  Serial.println("#   - SPEAKING / NORMAL:  Peak-to-Peak 200 - 1200");
  Serial.println("#   - CLAP / LOUD SOUND:  Peak-to-Peak > 1200");
  Serial.println("############################################################\n");
  
  // Header line for console
  Serial.println("Timestamp  | Avg (DC) | Min Val  | Max Val  | Pk-Pk Diff | Level Meter           | Sound Classification");
  Serial.println("-----------+----------+----------+----------+------------+-----------------------+---------------------");
}

void loop() {
  uint32_t windowStart = millis();
  uint32_t sampleCount = 0;
  uint64_t sampleSum = 0;
  uint16_t minVal = 4095;
  uint16_t maxVal = 0;
  
  // Sample rapidly across the 200 ms window to capture audio wave peaks and impulses
  while (millis() - windowStart < WINDOW_MS) {
    uint16_t sample = analogRead(MIC_PIN);
    sampleSum += sample;
    sampleCount++;
    
    if (sample < minVal) minVal = sample;
    if (sample > maxVal) maxVal = sample;
    
    // 100 microseconds delay = ~10 kHz sampling frequency
    delayMicroseconds(100);
  }
  
  // Calculate window statistics
  float avgVal = (sampleCount > 0) ? ((float)sampleSum / (float)sampleCount) : 0.0f;
  uint16_t peakToPeak = (maxVal >= minVal) ? (maxVal - minVal) : 0;
  
  // Determine sound classification
  const char* classification;
  if (peakToPeak >= THRESHOLD_CLAP) {
    classification = "*** CLAP / LOUD ***";
  } else if (peakToPeak >= THRESHOLD_SPEAKING) {
    classification = "SPEAKING / NORMAL";
  } else {
    classification = "SILENCE / QUIET";
  }
  
  // Construct VU-meter text bar
  int filledWidth = (int)(((float)peakToPeak / (float)MAX_BAR_AMPLITUDE) * VU_BAR_WIDTH);
  if (filledWidth > VU_BAR_WIDTH) filledWidth = VU_BAR_WIDTH;
  if (filledWidth < 0) filledWidth = 0;
  
  char barBuffer[VU_BAR_WIDTH + 1];
  for (int i = 0; i < filledWidth; i++) {
    barBuffer[i] = '#';
  }
  for (int i = filledWidth; i < VU_BAR_WIDTH; i++) {
    barBuffer[i] = ' ';
  }
  barBuffer[VU_BAR_WIDTH] = '\0';
  
  // Print formatted output line
  uint32_t sec = millis() / 1000;
  uint32_t msFrac = (millis() % 1000) / 100;
  Serial.printf("[%4u.%1us]   |   %4.0f   |   %4u   |   %4u   |    %4u    | [%s] | %s\n",
                sec, msFrac,
                avgVal,
                minVal,
                maxVal,
                peakToPeak,
                barBuffer,
                classification);
}
