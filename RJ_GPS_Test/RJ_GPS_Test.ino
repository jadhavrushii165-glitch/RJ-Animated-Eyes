/*
  RJ_GPS_Test.ino
  Standalone NEO-6M GPS Diagnostic and Test Sketch for ESP32
  
  Hardware Connections:
    - GPS VCC -> ESP32 3V3
    - GPS GND -> ESP32 GND
    - GPS TX  -> ESP32 GPIO16 (RX2)
    - GPS RX  -> ESP32 GPIO17 (TX2)
  
  UART Configuration:
    - Serial (USB Debug): 115200 baud
    - Serial2 (NEO-6M GPS): 9600 baud, 8N1, RX=GPIO16, TX=GPIO17
  
  Dependency Status:
    - TinyGPSPlus: NOT installed in the environment.
    - This sketch implements a robust, zero-dependency NMEA parser
      supporting GGA and RMC sentences, with full NMEA-0183 checksum
      validation and hardware diagnostics.
*/

#include <Arduino.h>

// Pin definitions for ESP32 UART2
static const int GPS_RX_PIN = 16; // Connected to GPS TX
static const int GPS_TX_PIN = 17; // Connected to GPS RX
static const uint32_t GPS_BAUD = 9600;
static const uint32_t DEBUG_BAUD = 115200;

// Data structure to hold decoded GPS state
struct GPSData {
  bool fixValid = false;
  float latitude = 0.0f;
  char latDir = 'N';
  float longitude = 0.0f;
  char lonDir = 'E';
  int satellites = 0;
  float altitudeMeters = 0.0f;
  float speedKmh = 0.0f;
  char utcTime[16] = {0};
  char utcDate[16] = {0};
  uint32_t lastFixTimestamp = 0;
};

// Data structure for hardware diagnostics and parser statistics
struct GPSDiagnostics {
  uint32_t totalBytesReceived = 0;
  uint32_t sentencesParsed = 0;
  uint32_t checksumErrors = 0;
  uint32_t lastByteMillis = 0;
  char lastRawNMEA[128] = {0};
};

GPSData gps;
GPSDiagnostics diag;

// NMEA sentence assembly buffer
static char nmeaBuf[128];
static size_t nmeaIdx = 0;

// Timer for periodic status output
static uint32_t lastReportMillis = 0;
static const uint32_t REPORT_INTERVAL_MS = 1000;

// ============================================================================
// Helper: Extract nth field (0-indexed) from CSV/NMEA string safely
// ============================================================================
bool getNmeaField(const char* sentence, int targetIndex, char* outBuf, size_t maxLen) {
  if (!sentence || !outBuf || maxLen == 0) return false;
  
  int currentIndex = 0;
  const char* p = sentence;
  if (*p == '$') p++; // Skip leading '$'
  
  while (*p && currentIndex < targetIndex) {
    if (*p == ',' || *p == '*') {
      currentIndex++;
    }
    p++;
  }
  
  if (currentIndex != targetIndex || !*p || *p == '*') {
    outBuf[0] = '\0';
    return false;
  }
  
  size_t i = 0;
  while (*p && *p != ',' && *p != '*' && *p != '\r' && *p != '\n' && (i < maxLen - 1)) {
    outBuf[i++] = *p++;
  }
  outBuf[i] = '\0';
  return (i > 0);
}

// ============================================================================
// Helper: Verify NMEA-0183 8-bit XOR checksum
// ============================================================================
bool verifyNmeaChecksum(const char* sentence) {
  if (sentence[0] != '$') return false;
  const char* star = strchr(sentence, '*');
  if (!star) return false;
  
  uint8_t calculated = 0;
  for (const char* p = sentence + 1; p < star; p++) {
    calculated ^= (uint8_t)(*p);
  }
  
  char hexStr[3] = { star[1], star[2], '\0' };
  char* endPtr = nullptr;
  long expected = strtol(hexStr, &endPtr, 16);
  if (endPtr != hexStr + 2) return false;
  
  return (calculated == (uint8_t)expected);
}

// ============================================================================
// Helper: Convert NMEA ddmm.mmmm / dddmm.mmmm to decimal degrees
// ============================================================================
float parseNmeaCoordinate(const char* rawStr) {
  if (!rawStr || !*rawStr) return 0.0f;
  float raw = atof(rawStr);
  int deg = (int)(raw / 100.0f);
  float minutes = raw - (deg * 100.0f);
  return (float)deg + (minutes / 60.0f);
}

// ============================================================================
// Parse verified NMEA sentences (GGA and RMC)
// ============================================================================
void processNmeaSentence(const char* sentence) {
  // Store raw sentence for diagnostic inspection
  strncpy(diag.lastRawNMEA, sentence, sizeof(diag.lastRawNMEA) - 1);
  diag.lastRawNMEA[sizeof(diag.lastRawNMEA) - 1] = '\0';
  
  // Verify checksum
  if (!verifyNmeaChecksum(sentence)) {
    diag.checksumErrors++;
    return;
  }
  diag.sentencesParsed++;
  
  char typeField[16];
  if (!getNmeaField(sentence, 0, typeField, sizeof(typeField))) return;
  
  // --- Decode GGA Sentence (Fix quality, Satellites, Altitude, Coordinates) ---
  if (strstr(typeField, "GGA") != nullptr) {
    char fixQualityStr[4];
    char satsStr[8];
    char altStr[16];
    char latStr[16];
    char latDirStr[4];
    char lonStr[16];
    char lonDirStr[4];
    char timeStr[16];
    
    getNmeaField(sentence, 1, timeStr, sizeof(timeStr));
    getNmeaField(sentence, 2, latStr, sizeof(latStr));
    getNmeaField(sentence, 3, latDirStr, sizeof(latDirStr));
    getNmeaField(sentence, 4, lonStr, sizeof(lonStr));
    getNmeaField(sentence, 5, lonDirStr, sizeof(lonDirStr));
    getNmeaField(sentence, 6, fixQualityStr, sizeof(fixQualityStr));
    getNmeaField(sentence, 7, satsStr, sizeof(satsStr));
    getNmeaField(sentence, 9, altStr, sizeof(altStr));
    
    int fixQuality = atoi(fixQualityStr);
    int sats = atoi(satsStr);
    gps.satellites = sats;
    
    if (fixQuality > 0 && latStr[0] != '\0' && lonStr[0] != '\0') {
      gps.fixValid = true;
      gps.latitude = parseNmeaCoordinate(latStr);
      gps.latDir = (latDirStr[0] == 'S') ? 'S' : 'N';
      gps.longitude = parseNmeaCoordinate(lonStr);
      gps.lonDir = (lonDirStr[0] == 'W') ? 'W' : 'E';
      gps.altitudeMeters = atof(altStr);
      gps.lastFixTimestamp = millis();
    } else {
      if (millis() - gps.lastFixTimestamp > 2500) {
        gps.fixValid = false;
      }
    }
    
    if (timeStr[0] != '\0') {
      strncpy(gps.utcTime, timeStr, sizeof(gps.utcTime) - 1);
    }
  }
  // --- Decode RMC Sentence (Fix validity, Speed in km/h, Date) ---
  else if (strstr(typeField, "RMC") != nullptr) {
    char statusStr[4];
    char speedKnotsStr[16];
    char dateStr[16];
    
    getNmeaField(sentence, 2, statusStr, sizeof(statusStr));
    getNmeaField(sentence, 7, speedKnotsStr, sizeof(speedKnotsStr));
    getNmeaField(sentence, 9, dateStr, sizeof(dateStr));
    
    if (statusStr[0] == 'A') { // 'A' = Valid
      gps.fixValid = true;
      float knots = atof(speedKnotsStr);
      gps.speedKmh = knots * 1.852f; // 1 knot = 1.852 km/h
      gps.lastFixTimestamp = millis();
    } else if (statusStr[0] == 'V') { // 'V' = Receiver Warning / No fix
      if (millis() - gps.lastFixTimestamp > 2500) {
        gps.fixValid = false;
        gps.speedKmh = 0.0f;
      }
    }
    
    if (dateStr[0] != '\0') {
      strncpy(gps.utcDate, dateStr, sizeof(gps.utcDate) - 1);
    }
  }
}

// ============================================================================
// Print diagnostic status report to Serial Monitor
// ============================================================================
void printDiagnosticReport() {
  uint32_t now = millis();
  bool dataArriving = (diag.lastByteMillis > 0 && (now - diag.lastByteMillis < 2000));
  
  Serial.println("\n============================================================");
  Serial.println("              RJ NEO-6M GPS Diagnostic Monitor              ");
  Serial.println("============================================================");
  
  // Hardware & Communication Diagnostics
  Serial.println("[HARDWARE & UART2 STATUS]");
  Serial.printf("  Configured Port:      UART2 (RX: GPIO%d, TX: GPIO%d) @ %u baud\n", GPS_RX_PIN, GPS_TX_PIN, GPS_BAUD);
  Serial.printf("  Total Bytes Received: %u\n", diag.totalBytesReceived);
  Serial.printf("  NMEA Sentences Parsed:%u\n", diag.sentencesParsed);
  Serial.printf("  Checksum Errors:      %u\n", diag.checksumErrors);
  
  if (diag.totalBytesReceived == 0) {
    Serial.println("  Module State:         OFFLINE / NO DATA RECEIVED");
    Serial.println("  Troubleshooting:");
    Serial.println("    1. Confirm NEO-6M VCC is connected to ESP32 3V3 (or 5V if module has 3.3V LDO).");
    Serial.println("    2. Confirm NEO-6M GND is connected to ESP32 GND.");
    Serial.println("    3. Confirm NEO-6M TX connects to ESP32 GPIO16 (RX2).");
    Serial.println("    4. Confirm NEO-6M RX connects to ESP32 GPIO17 (TX2).");
    Serial.println("    5. Check if NEO-6M red power LED is illuminated.");
  } else if (!dataArriving) {
    Serial.printf("  Module State:         STALLED (Last byte %u ms ago)\n", (now - diag.lastByteMillis));
  } else {
    Serial.println("  Module State:         ACTIVE (Streaming NMEA data)");
  }
  
  if (diag.lastRawNMEA[0] != '\0') {
    Serial.printf("  Last Raw NMEA:        %s\n", diag.lastRawNMEA);
  }
  
  // GPS Fix & Navigation Telemetry
  Serial.println("\n[GPS FIX & TELEMETRY]");
  if (gps.fixValid) {
    Serial.println("  Fix Validity:         *** VALID 2D/3D FIX ACQUIRED ***");
    Serial.printf("  Satellites in Use:    %d\n", gps.satellites);
    Serial.printf("  Latitude:             %.6f deg %c\n", gps.latitude, gps.latDir);
    Serial.printf("  Longitude:            %.6f deg %c\n", gps.longitude, gps.lonDir);
    Serial.printf("  Altitude:             %.2f metres\n", gps.altitudeMeters);
    Serial.printf("  Ground Speed:         %.2f km/h\n", gps.speedKmh);
    if (gps.utcTime[0] != '\0') {
      Serial.printf("  UTC Time (raw):       %s\n", gps.utcTime);
    }
  } else {
    Serial.println("  Fix Validity:         NO FIX (Searching for satellites...)");
    Serial.printf("  Satellites Tracked:   %d\n", gps.satellites);
    Serial.println("  Notice:               NEO-6M requires clear view of open sky.");
    Serial.println("                        Indoor reception is usually blocked.");
    Serial.println("                        Cold start acquisition typically takes 1-5 minutes.");
    Serial.println("                        Module LED blinks once per second when fix is locked.");
  }
  Serial.println("============================================================");
}

// ============================================================================
// Arduino Setup
// ============================================================================
void setup() {
  // Initialize USB debug serial port
  Serial.begin(DEBUG_BAUD);
  delay(1000);
  
  Serial.println();
  Serial.println("############################################################");
  Serial.println("#              RJ NEO-6M GPS Standalone Test               #");
  Serial.println("############################################################");
  Serial.printf("# ESP32 Chip Model:     %s Rev %d\n", ESP.getChipModel(), ESP.getChipRevision());
  Serial.printf("# ESP32 CPU Frequency:  %u MHz\n", ESP.getCpuFreqMHz());
  Serial.printf("# UART2 Configuration:  RX=GPIO%d, TX=GPIO%d @ %u baud\n", GPS_RX_PIN, GPS_TX_PIN, GPS_BAUD);
  Serial.println("# TinyGPSPlus Library:  NOT INSTALLED (Using built-in parser)");
  Serial.println("############################################################\n");
  
  // Initialize ESP32 hardware UART2 for NEO-6M
  Serial2.begin(GPS_BAUD, SERIAL_8N1, GPS_RX_PIN, GPS_TX_PIN);
  Serial.println("[SETUP] Serial2 initialized. Waiting for GPS data stream...\n");
}

// ============================================================================
// Arduino Main Loop
// ============================================================================
void loop() {
  // Read incoming characters from NEO-6M GPS on Serial2
  while (Serial2.available() > 0) {
    char c = (char)Serial2.read();
    diag.totalBytesReceived++;
    diag.lastByteMillis = millis();
    
    if (c == '$') {
      // Start of new NMEA sentence
      nmeaIdx = 0;
      nmeaBuf[nmeaIdx++] = c;
    } else if (nmeaIdx > 0) {
      if (c == '\r' || c == '\n') {
        // End of sentence reached
        nmeaBuf[nmeaIdx] = '\0';
        if (nmeaIdx > 6) { // Minimum NMEA sentence length (e.g. $GPGGA*..)
          processNmeaSentence(nmeaBuf);
        }
        nmeaIdx = 0;
      } else if (nmeaIdx < sizeof(nmeaBuf) - 1) {
        nmeaBuf[nmeaIdx++] = c;
      } else {
        // Overflow protection: discard malformed sentence
        nmeaIdx = 0;
      }
    }
  }
  
  // Periodic diagnostic report
  if (millis() - lastReportMillis >= REPORT_INTERVAL_MS) {
    lastReportMillis = millis();
    printDiagnosticReport();
  }
}
