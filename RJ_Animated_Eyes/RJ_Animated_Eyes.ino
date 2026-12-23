
/***************************************************************
 * RJ Animated Eyes
 *
 * Based on esp32-eyes by Alastair Aitchison / Playful Technology
 * and work by Luis Llamas. Original AGPL-3.0 notices are retained
 * in the upstream source files. See LICENSE.
 *
 * RJ modifications:
 * - SH1106 128x64 display, SDA 21 / SCL 22
 * - TTP223 touch input on GPIO 4 with debounce
 * - Eight-expression touch cycle
 * - Manual expression selection
 * - Random idle gaze and automatic blinking retained
 ***************************************************************/

#include <Arduino.h>
#include <Wire.h>
#include <SPI.h>
#include <FS.h>
#include <SD.h>
#include <U8g2lib.h>
#include <WiFi.h>
#include <WebServer.h>
#include <Preferences.h>
#include <HTTPClient.h>
#include <NetworkClientSecure.h>
#include <esp_sntp.h>
#include <esp_system.h>
#include <esp_heap_caps.h>
#include "esp_mac.h"
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <freertos/semphr.h>
#include <esp_timer.h>
#include <string.h>
#include <errno.h>
#include <time.h>
#include <cJSON.h>
#include "Face.h"
#include "DisplayController.h"
#include "BatteryMonitor.h"
#include "PhotoGallery.h"

// Hardware: ESP32 DevKit + 1.3-inch SH1106 128x64 OLED + microSD
// SDA = GPIO21, SCL = GPIO22, TTP223 OUT = GPIO4
// microSD (VSPI): CS = GPIO13, SCK = GPIO18, MISO = GPIO19, MOSI = GPIO23
U8G2_SH1106_128X64_NONAME_F_HW_I2C oled(
  U8G2_R0,
  U8X8_PIN_NONE
);

#include <driver/adc.h>
#include <esp_adc_cal.h>

static constexpr uint8_t TOUCH_PIN = 4;
static constexpr uint8_t GPS_RX_PIN = 16;
static constexpr uint8_t GPS_TX_PIN = 17;
static constexpr uint32_t GPS_BAUD = 9600;
static constexpr uint8_t MIC_PIN = 34;
static constexpr uint8_t BATTERY_ADC_PIN = 35;
static constexpr adc1_channel_t BATTERY_ADC_CHANNEL = ADC1_CHANNEL_7;
static constexpr uint8_t SD_CS_PIN = 13;
static constexpr uint8_t SD_SCK_PIN = 18;
static constexpr uint8_t SD_MISO_PIN = 19;
static constexpr uint8_t SD_MOSI_PIN = 23;
static constexpr uint32_t SD_SPI_FREQ_HZ = 4000000;
static constexpr const char* RJV_VIDEO_DIR = "/videos";
static constexpr uint8_t RJV1_VERSION = 1;
static constexpr uint8_t RJV1_HEADER_SIZE = 40;
static constexpr uint16_t RJV1_WIDTH = 128;
static constexpr uint16_t RJV1_HEIGHT = 64;
static constexpr uint8_t RJV1_PIXEL_FORMAT_MONO_1BPP = 1;
static constexpr uint32_t RJV1_FRAME_SIZE = 1024;
static constexpr uint32_t RJV1_MAX_FRAMES = 600;
static constexpr uint32_t RJV1_MAX_DURATION_MS = 60000;

#pragma pack(push, 1)
struct Rjv1Header {
  char magic[4];          // Offset 0:  "RJV1"
  uint8_t version;        // Offset 4:  1
  uint8_t headerSize;     // Offset 5:  40
  uint16_t width;         // Offset 6:  128 (little-endian)
  uint16_t height;        // Offset 8:  64  (little-endian)
  uint8_t fps;            // Offset 10: 1, 2, 5, or 10
  uint8_t pixelFormat;    // Offset 11: 1 (mono 1bpp)
  uint32_t frameCount;    // Offset 12: 1..600 (little-endian)
  uint32_t frameSize;     // Offset 16: 1024 (little-endian)
  uint32_t durationMs;    // Offset 20: 1..60000 (little-endian)
  uint16_t flags;         // Offset 24: 0 (little-endian)
  uint8_t reserved[6];    // Offset 26: 0
  uint8_t videoId[8];     // Offset 32: 8-byte unique ID
};
#pragma pack(pop)

struct GpsSyncRecord {
  char timestamp[25];
  double latitude;
  double longitude;
  float altitude;
  bool hasAltitude;
  int16_t satellites;
};

static_assert(sizeof(Rjv1Header) == 40, "Rjv1Header must be exactly 40 bytes");

static bool sdCardMounted = false;
static SPIClass sdSPI(VSPI);
static constexpr uint32_t TOUCH_DEBOUNCE_MS = 35;
static constexpr uint32_t TOUCH_LONG_PRESS_MS = 700;
static constexpr uint32_t SHARING_ERROR_MS = 1500;
static constexpr uint32_t VIDEO_ERROR_MS = 2000;
static constexpr uint32_t WIFI_CONNECT_TIMEOUT_MS = 30000;
static constexpr uint32_t CONNECTING_UPDATE_MS = 350;
static constexpr uint32_t WIFI_STATUS_REFRESH_MS = 500;
static constexpr uint32_t WIFI_RECONNECT_INTERVAL_MS = 40000;
static constexpr uint8_t MAX_WIFI_SLOTS = 5;
static constexpr uint32_t WIFI_SCAN_TIMEOUT_MS = 10000;
static constexpr uint16_t DISPLAY_WIDTH = 128;
static constexpr uint16_t DISPLAY_HEIGHT = 64;
static constexpr uint16_t EYE_SIZE = 40;
static constexpr size_t SHARING_PASSWORD_LENGTH = 16;
static constexpr size_t WIFI_SSID_MAX_LENGTH = 32;
static constexpr size_t WIFI_PASSWORD_MAX_LENGTH = 63;
static constexpr size_t SETUP_SECRET_LENGTH = 32;
static constexpr size_t DEVICE_TOKEN_LENGTH = 64;
static constexpr size_t DEVICE_ID_MAX_LENGTH = 64;
static constexpr uint32_t HTTPS_DIAGNOSTIC_TIME_SYNC_TIMEOUT_MS = 15000;
static constexpr uint32_t HEARTBEAT_INTERVAL_MS = 60000;
static constexpr uint32_t DISPLAY_SYNC_INTERVAL_MS = 90000;
static constexpr uint32_t NTP_RETRY_INTERVAL_MS = 60000;
static constexpr const char* RJ_TZ_IST = "IST-5:30";
#define SUPABASE_ROOT_URL "https://pgniycoxfqrpslxtzlmv.supabase.co/"

enum class ConfigurationNotice : uint8_t {
  None,
  Forgotten,
  ForgetFailed,
  ForgetBusy,
  StationClearFailed,
  StorageFull
};

Face* face = nullptr;
static char factoryBaseMacAddress[18] = {};

enum class ScreenMode : uint8_t {
  Normal,
  Menu,
  Sharing,
  SharingError,
  WifiConnecting,
  WifiFailed,
  WifiStatus,
  ConnectedStatus,
  VideoPlaying,
  VideoError,
  Location,
  Talk,
  DateTime,
  Battery,
  PhotoGallery,
  PhotoError
};

enum class TouchEvent : uint8_t {
  None,
  ShortPress,
  LongPress
};

enum class WifiSetupStatus : uint8_t {
  Ready,
  Connecting,
  Failed,
  SaveFailed
};

enum class AudioSyncResult : uint8_t {
  Success,
  ConflictRecovered,
  Quarantined,
  NetworkError,
  Failed
};

enum class DirSyncResult : uint8_t {
  NoFiles,
  ProgressMade,
  FailedWithRetry,
  NetworkError
};

static void clearSensitiveString(String& value) {
  for (size_t i = 0; i < value.length(); ++i) {
    value.setCharAt(i, '\0');
  }
  value.remove(0);
}

class SharingWebServer : public WebServer {
public:
  using WebServer::WebServer;

  void clearRequestArguments() {
    if (_currentArgs != nullptr) {
      for (int i = 0; i < _currentArgCount; ++i) {
        clearSensitiveString(_currentArgs[i].key);
        clearSensitiveString(_currentArgs[i].value);
      }
    }
    _parseArguments("");
  }
};

static SharingWebServer sharingWebServer(80);
static WifiSetupStatus wifiSetupStatus = WifiSetupStatus::Ready;
static bool stationConnectPending = false;
static char pendingWifiSsid[WIFI_SSID_MAX_LENGTH + 1] = {};
static char pendingWifiPassword[WIFI_PASSWORD_MAX_LENGTH + 1] = {};
static uint32_t stationConnectStartedAt = 0;
static uint32_t sharingStartedAt = 0;
static bool sharingApActive = false;
static uint32_t connectingStatusUpdatedAt = 0;
static uint8_t connectingDots = 3;
static uint8_t selectedWifiStatusItem = 0;
static bool wifiStatusReconnectPending = false;
static uint32_t wifiStatusReconnectStartedAt = 0;
static uint32_t wifiStatusRefreshAt = 0;
static ConfigurationNotice configurationNotice = ConfigurationNotice::None;
// httpsDiagnostic removed

enum class EnrollmentState : uint8_t {
  Idle,
  InProgress,
  Success,
  Error
};

static EnrollmentState enrollmentState = EnrollmentState::Idle;
static char enrollmentErrorMessage[160] = {};
static portMUX_TYPE enrollmentMux = portMUX_INITIALIZER_UNLOCKED;
static char taskSetupSecret[SETUP_SECRET_LENGTH + 1] = {};
static char taskDeviceId[DEVICE_ID_MAX_LENGTH + 1] = {};
static TaskHandle_t enrollmentTaskHandle = nullptr;

static portMUX_TYPE heartbeatMux = portMUX_INITIALIZER_UNLOCKED;
static volatile bool heartbeatTaskRunning = false;
static volatile bool audioSyncTaskRunning = false;
static uint32_t lastHeartbeatAttemptAt = 0;

static void drawSharingScreen();
static void drawWifiStatusScreen();
static bool startStationConnection(const String& ssid, const String& password);
static bool isStationAttemptPending();
static bool readSavedSlotCredentials(
  Preferences& preferences,
  uint8_t slot,
  String& ssid,
  String& password
);

static bool connectToSavedSlot(uint8_t slot);
static bool startSavedWiFiConnection();
static void startManualWifiReconnect();
static void updateWifiStatusScreen();
static void processStationConnection();

static void runEnrollmentTask(void* parameter);
static void handleEnrollmentSubmit();
static void handleEnrollmentStatus();
static void executeHeartbeat();
static void executeTlsContextDiagnostic(const char* callerContext);
static void runHeartbeatTask(void* parameter);
static void processHeartbeat();
static uint32_t lastAutoReconnectAttemptAt = 0;
static uint8_t autoReconnectFailCount = 0;
static uint8_t currentAttemptSlot = 0;
static bool attemptWifiReconnect(bool forceSaved = false);
static void processStationReconnect();

static uint8_t candidateSlots[MAX_WIFI_SLOTS] = {};
static uint8_t candidateCount = 0;
static uint8_t candidateIndex = 0;
static bool autoScanActive = false;
static uint32_t autoScanStartedAt = 0;
static bool webScanRunning = false;
static uint32_t webScanStartedAt = 0;

static void handleScanStart();
static void handleScanResult();
static void handleSavedNetworks();
static void handleForgetSlot();
static void handleChangePassword();
static void populateCandidatesFromScan(int networkCount);
static void populateDirectFallbackCandidates();
static void drawLocationScreen();
static void processGPS();
static void processMicrophone();
static void processGpsLocationHistory();
static void processAudioRecording();
static void processAudioSync();
static void startTalkMode();
static void drawTalkScreen();
static void startTalkRecording();
static void stopTalkRecording();
static void stopTalkRecording(bool isFailure);
static void sendJson(int code, const char* json);
static void sendJsonError(int code, const char* msg);
static bool forgetSavedSlot(uint8_t slot);
static bool updateSavedSlotPassword(uint8_t slot, const String& newPassword, bool& outReconnecting);
static String jsonEscape(const String& value);
static bool initSDCard();
static void sdPrintStorageInfo();
static bool sdValidateRjvFile(const char* path, Rjv1Header* outHeader = nullptr);
static void startVideoMode();
static void stopVideoPlayback();
static void processVideoPlayback();
static void playNextVideo();
static bool playVideoByIndex(uint8_t index, uint32_t startFrame = 0);
static uint8_t populateVideoPlaylist();
static void executeVideoSync();
static void processVideoSync();
static void executeGpsLocationSync();
static void processGpsSync();
static void ensureIstTimezoneApplied();
static bool ensureIstNtpConfigured(bool forceRetry = false);
static bool waitForNtpSyncIfNeeded(time_t* outTime, uint32_t maxWaitMs = HTTPS_DIAGNOSTIC_TIME_SYNC_TIMEOUT_MS);
static void processIstNtpSync();
static void drawDateTimeScreen();
static void initBatteryMonitorAdc();
static void processBatteryMonitor();
static void drawBatteryScreen(bool forceFullSync);
static void updateBatteryScreenIfNeeded();
static void enterForegroundMode();
static void handleForegroundShortPress();
static void displayControllerResetTripleTap();
static void processDisplaySync();
static void processForegroundDisplay();
static void processPhotoSync();
static void startPhotoGalleryMode();
static void playNextOrRefreshPhoto();
static void exitPhotoGalleryToMenu();
static void processPhotoGalleryOverlay();
static portMUX_TYPE photoSyncMux = portMUX_INITIALIZER_UNLOCKED;
static volatile bool photoSyncTaskRunning = false;
static bool photoSyncInitialPending = true;
static uint32_t lastPhotoSyncAttemptAt = 0;
static volatile bool photoInventoryUpdated = false;
static portMUX_TYPE ntpMux = portMUX_INITIALIZER_UNLOCKED;
static bool ntpConfigured = false;
static uint32_t lastNtpAttemptAtMs = 0;
static portMUX_TYPE displaySyncMux = portMUX_INITIALIZER_UNLOCKED;
static volatile bool displaySyncTaskRunning = false;
static bool displaySyncInitialPending = true;
static volatile bool cloudSyncInProgress = false;
static volatile bool videoSyncInitialPending = true;
static bool videoPlaying = false;

static const char CONFIGURATION_PAGE[] PROGMEM = R"HTML( <!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>RJ Wi-Fi & Device Setup</title><style> body{font:16px system-ui,sans-serif;max-width:28rem;margin:2rem auto;padding:0 1rem;color:#202124}h2{margin-top:1.6rem}label{display:block;margin:1rem 0 .35rem}input{box-sizing:border-box;width:100%;padding:.7rem;font:inherit}button{margin-top:1.2rem;padding:.7rem 1rem;font:inherit;cursor:pointer}.notice{padding:.75rem;background:#eef5ff;border-radius:.4rem}code{background:#f0f0f0;padding:.2rem .4rem;border-radius:.25rem;font-family:monospace}.status-badge{padding:.6rem .75rem;border-radius:.4rem;margin:1rem 0;font-weight:600}.status-ok{background:#e6f4ea;color:#137333}.status-ok-text{color:#137333;font-weight:600}.status-warn{background:#fef7e0;color:#b06000}.status-err{background:#fce8e6;color:#c5221f}.field-desc{font-size:.875rem;color:#555;margin-top:.25rem}.card{border:1px solid #dadce0;border-radius:.4rem;padding:.75rem;margin:.6rem 0;background:#fafafa}.card-title{font-weight:600;display:flex;justify-content:space-between;align-items:center}.card-actions{margin-top:.6rem;display:flex;gap:.5rem;flex-wrap:wrap}.btn-sm{padding:.35rem .6rem;font-size:.85rem;margin:0;cursor:pointer}.btn-danger{background:#d93025;color:#fff;border:none;border-radius:.25rem}.btn-secondary{background:#f1f3f4;color:#202124;border:1px solid #dadce0;border-radius:.25rem}.scan-table{width:100%;border-collapse:collapse;margin-top:.6rem}.scan-row{border-bottom:1px solid #eee;cursor:pointer}.scan-row:hover{background:#f1f3f4}.scan-cell{padding:.5rem .4rem;font-size:.9rem}.tag{font-size:.75rem;padding:.2rem .4rem;border-radius:.25rem;font-weight:600}.tag-open{background:#e6f4ea;color:#137333}.tag-sec{background:#f1f3f4;color:#5f6368}</style></head><body><h1>RJ Setup</h1><p class="notice">{{NOTICE}}</p>{{ENROLLMENT_SECTION}}<section><h2>Saved Networks</h2><div id="saved-networks-container">{{SAVED_WIFI}}</div><div id="saved-notice"></div></section><section><h2>Scan Available Wi-Fi</h2><button type="button" id="scan-btn" onclick="startScan()">Scan Nearby Networks</button><div id="scan-status" class="field-desc"></div><div id="scan-results"></div></section><section><h2>Add / Change Wi-Fi</h2><div id="storage-alert"></div><form method="post" action="/configure" autocomplete="off" id="wifi-form"><label for="ssid">Wi-Fi network name (SSID)</label><input id="ssid" name="ssid" type="text" maxlength="32" required placeholder="Enter SSID"><label for="password">Wi-Fi password</label><input id="password" name="password" type="password" maxlength="63" autocomplete="new-password" placeholder="Blank for open"><p class="field-desc">Blank for open,or 8-63 chars.</p><button type="submit" id="connect-btn">Connect &amp;Save</button></form></section><section><h2>Forget All Saved Wi-Fi</h2><form method="post" action="/forget" onsubmit="return confirm('Forget all saved Wi-Fi?');"><button type="submit" class="btn-sm btn-danger" style="margin-top:.5rem">Forget All Saved Networks</button></form></section>
<script>
function $(s){return document.getElementById(s)}function esc(s){var e=document.createElement("div");return e.textContent=s,e.innerHTML}function ajax(s,e,n,a,r){var t=new XMLHttpRequest;t.open(s,e,!0),n&&t.setRequestHeader("Content-Type","application/x-www-form-urlencoded"),t.onload=function(){a(t)},t.onerror=r||function(){},t.send(n)}function submitEnroll(s){s.preventDefault();var e=$("enroll-btn"),n=$("enroll-status-container"),a=$("device_id").value.trim(),r=$("setup_secret").value.trim();if(!a||!r){n.innerHTML='<div class="status-badge status-err">ID and Secret required.</div>';return}e.disabled=!0,n.innerHTML='<div class="status-badge status-warn">Enrolling...</div>',ajax("POST","/enroll","device_id="+encodeURIComponent(a)+"&setup_secret="+encodeURIComponent(r),function(t){if(t.status===202)n.innerHTML='<div class="status-badge status-warn">Enrolling. Contacting server...</div>',pollEnrollStatus();else{e.disabled=!1;try{var o=JSON.parse(t.responseText);n.innerHTML='<div class="status-badge status-err">'+esc(o.error||"Failed ("+t.status+")")+"</div>"}catch{n.innerHTML='<div class="status-badge status-err">Failed ('+t.status+")</div>"}}},function(){e.disabled=!1,n.innerHTML='<div class="status-badge status-err">Network error.</div>'})}function pollEnrollStatus(){var s=setInterval(function(){ajax("GET","/enroll-status",null,function(e){if(e.status===200)try{var n=JSON.parse(e.responseText),a=$("enroll-status-container"),r=$("enroll-btn");if(n.status==="success"){clearInterval(s),a.innerHTML='<div class="status-badge status-ok">Enrolled! RJ registered with Cloud.</div>';var t=$("enroll-form");t&&(t.style.display="none")}else n.status==="error"&&(clearInterval(s),r.disabled=!1,a.innerHTML='<div class="status-badge status-err">'+esc(n.message||"Enroll failed.")+"</div>")}catch{}})},1e3)}function loadSavedNetworks(){ajax("GET","/saved-networks",null,function(s){if(s.status===200)try{renderSavedNetworks(JSON.parse(s.responseText))}catch{}})}var savedWifiList=[];function renderSavedNetworks(s){savedWifiList=s.networks||[];var e=$("saved-networks-container"),n=$("storage-alert");if(!s.networks||s.networks.length===0){e.innerHTML="<p>No Wi-Fi network saved.</p>",n.innerHTML="";return}for(var a='<p class="field-desc">Saved '+s.count+" of "+s.max+" networks:</p>",r=0;r<s.networks.length;r++){var t=s.networks[r];a+='<div class="card" id="slot-'+t.slot+'"><div class="card-title"><span><span class="tag tag-sec" style="margin-right:.4rem">Slot '+(t.slot+1)+"</span><strong>"+esc(t.ssid)+"</strong>",t.connected&&(a+=' <span class="tag tag-open">Connected</span>'),t.preferred&&(a+=' <span class="tag tag-sec">Preferred</span>'),a+='</span></div><div class="card-actions"><button type="button" class="btn-sm btn-secondary" onclick="togglePassForm('+t.slot+')">Change Password</button><button type="button" class="btn-sm btn-danger" onclick="forgetSlot('+t.slot+')">Forget</button></div><div id="pass-box-'+t.slot+'" style="display:none;margin-top:.6rem;padding-top:.6rem;border-top:1px dashed #ccc"><label style="margin:0 0 .3rem;font-size:.85rem">New password for <b>'+esc(t.ssid)+'</b>:</label><input type="password" id="new-pass-'+t.slot+'" maxlength="63" placeholder="Blank for open, or 8-63 chars" style="padding:.4rem;font-size:.9rem"><div style="margin-top:.4rem;display:flex;gap:.5rem"><button type="button" class="btn-sm" onclick="saveNewPass('+t.slot+')">Update Password</button><button type="button" class="btn-sm btn-secondary" onclick="togglePassForm('+t.slot+')">Cancel</button></div></div></div>'}e.innerHTML=a,n.innerHTML=s.count>=s.max?'<div class="status-badge status-warn">Storage full ('+s.count+"/"+s.max+"). Forget one to add new.</div>":""}function togglePassForm(s){var e=$("pass-box-"+s);e&&(e.style.display=e.style.display==="none"?"block":"none")}function saveNewPass(s){var e=$("new-pass-"+s),n=e?e.value:"";if(n.length!==0&&(n.length<8||n.length>63)){alert("Password must be blank or 8-63 chars.");return}var a=$("saved-notice");a.innerHTML='<div class="status-badge status-warn">Updating password...</div>',ajax("POST","/change-password","slot="+s+"&password="+encodeURIComponent(n),function(r){try{var t=JSON.parse(r.responseText);a.innerHTML='<div class="status-badge status-'+(t.status==="success"?"ok":"err")+'">'+esc(t.message||"Updated")+"</div>",t.status==="success"&&loadSavedNetworks()}catch{a.innerHTML='<div class="status-badge status-err">Error.</div>'}},function(){a.innerHTML='<div class="status-badge status-err">Network error.</div>'})}function forgetSlot(s){for(var e=null,n=0;n<savedWifiList.length;n++)if(savedWifiList[n].slot===s){e=savedWifiList[n];break}var a=e?e.ssid:"Slot "+(s+1);if(confirm('Forget "'+a+'"?')){var r=$("saved-notice");r.innerHTML='<div class="status-badge status-warn">Removing...</div>',ajax("POST","/forget-network","slot="+s,function(t){try{var o=JSON.parse(t.responseText);r.innerHTML='<div class="status-badge status-'+(o.status==="success"?"ok":"err")+'">'+esc(o.message||"Done")+"</div>",o.status==="success"&&loadSavedNetworks()}catch{r.innerHTML='<div class="status-badge status-err">Error.</div>'}},function(){r.innerHTML='<div class="status-badge status-err">Network error.</div>'})}}function selectNetwork(s){$("ssid").value=s;var e=$("password");e.value="",e.focus(),$("wifi-form").scrollIntoView({behavior:"smooth"})}var scanPoller=null;function startScan(){var s=$("scan-btn"),e=$("scan-status"),n=$("scan-results");s.disabled=!0,e.textContent="Scanning...",n.innerHTML="",ajax("POST","/scan",null,function(a){if(a.status===200)pollScanResult();else{s.disabled=!1;try{e.textContent=JSON.parse(a.responseText).message||"Scan error"}catch{e.textContent="Scan error"}}},function(){s.disabled=!1,e.textContent="Network error"})}function pollScanResult(){scanPoller&&clearInterval(scanPoller),scanPoller=setInterval(function(){ajax("GET","/scan-result",null,function(s){if(s.status===200)try{var e=JSON.parse(s.responseText);e.status==="complete"?(clearInterval(scanPoller),scanPoller=null,$("scan-btn").disabled=!1,$("scan-status").textContent="Scan complete. Click to select:",renderScanResults(e.networks)):(e.status==="error"||e.status==="idle")&&(clearInterval(scanPoller),scanPoller=null,$("scan-btn").disabled=!1,$("scan-status").textContent=e.message||"Scan stopped")}catch{}})},1e3)}var scannedWifiList=[];function renderScanResults(s){scannedWifiList=s||[];var e=$("scan-results");if(!s||s.length===0){e.innerHTML='<p class="field-desc">No networks found.</p>';return}for(var n='<table class="scan-table"><tbody>',a=0;a<s.length;a++){var r=s[a];n+='<tr class="scan-row" onclick="selectScannedNetwork('+a+')"><td class="scan-cell"><strong>'+esc(r.ssid)+'</strong></td><td class="scan-cell" style="text-align:right">'+r.rssi+' dBm</td><td class="scan-cell" style="text-align:right"><span class="tag tag-'+(r.secure?"sec":"open")+'">'+(r.secure?"Secured":"Open")+"</span></td></tr>"}e.innerHTML=n+"</tbody></table>"}function selectScannedNetwork(s){scannedWifiList[s]&&selectNetwork(scannedWifiList[s].ssid)}window.addEventListener("DOMContentLoaded",loadSavedNetworks);
</script>
</body></html>)HTML";

static void sendSetupStatusPage(int status, const char* title, const char* message) {
  char buf[384];
  snprintf(buf, sizeof(buf),
    "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\">"
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">"
    "<title>RJ Setup</title><body><h1>%s</h1><p>%s</p>"
    "<a href=\"/\">Return to setup</a></body></html>",
    title, message);
  sharingWebServer.sendHeader("Cache-Control", "no-store");
  sharingWebServer.send(status, "text/html; charset=utf-8", buf);
}

static void sendJson(int code, const char* json) {
  sharingWebServer.sendHeader("Cache-Control", "no-store");
  sharingWebServer.send(code, "application/json", json);
}

static void sendJsonError(int code, const char* msg) {
  char buf[128];
  snprintf(buf, sizeof(buf), "{\"status\":\"error\",\"message\":\"%s\"}", msg);
  sendJson(code, buf);
}

static bool isValidWifiCredentials(const String& ssid, const String& password) {
  const size_t ssidLength = ssid.length();
  const size_t passwordLength = password.length();
  return ssidLength > 0 &&
    ssidLength <= WIFI_SSID_MAX_LENGTH &&
    memchr(ssid.c_str(), '\0', ssidLength) == nullptr &&
    (passwordLength == 0 ||
      (passwordLength >= 8 && passwordLength <= WIFI_PASSWORD_MAX_LENGTH &&
        memchr(password.c_str(), '\0', passwordLength) == nullptr));
}

static bool readSavedSlotCredentials(
  Preferences& preferences,
  uint8_t slot,
  String& ssid,
  String& password
) {
  if (slot >= MAX_WIFI_SLOTS) {
    return false;
  }
  char ssidKey[8];
  char passwordKey[12];
  snprintf(ssidKey, sizeof(ssidKey), "ssid%u",
    static_cast<unsigned int>(slot));
  snprintf(passwordKey, sizeof(passwordKey), "password%u",
    static_cast<unsigned int>(slot));
  if (!preferences.isKey(ssidKey)) {
    return false;
  }
  ssid = preferences.getString(ssidKey, String());
  password = preferences.getString(passwordKey, String());
  return isValidWifiCredentials(ssid, password);
}

static String escapeHtml(const String& value) {
  String escaped;
  escaped.reserve(value.length());
  for (size_t i = 0; i < value.length(); ++i) {
    switch (value[i]) {
      case '&': escaped += F("&amp;"); break;
      case '<': escaped += F("&lt;"); break;
      case '>': escaped += F("&gt;"); break;
      case '"': escaped += F("&quot;"); break;
      case '\'': escaped += F("&#39;"); break;
      default: escaped += value[i]; break;
    }
  }
  return escaped;
}

static bool isStationAttemptPending() {
  return stationConnectPending;
}

static bool isValidHexChar(char c) {
  return (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f');
}

static bool isValidDeviceToken(const char* token) {
  if (token == nullptr) return false;
  size_t len = 0;
  while (token[len] != '\0') {
    if (!isValidHexChar(token[len])) return false;
    len++;
    if (len > DEVICE_TOKEN_LENGTH) return false;
  }
  return len == DEVICE_TOKEN_LENGTH;
}

static bool isValidDeviceIdChar(char c) {
  return (c >= 'a' && c <= 'z') ||
         (c >= 'A' && c <= 'Z') ||
         (c >= '0' && c <= '9') ||
         (c == '-');
}

static bool isValidDeviceId(const char* deviceId) {
  if (deviceId == nullptr) return false;
  size_t len = 0;
  while (deviceId[len] != '\0') {
    if (!isValidDeviceIdChar(deviceId[len])) return false;
    len++;
    if (len > DEVICE_ID_MAX_LENGTH) return false;
  }
  return len >= 1 && len <= DEVICE_ID_MAX_LENGTH;
}

static bool isValidSetupSecret(const char* secret) {
  if (secret == nullptr) return false;
  size_t len = 0;
  while (secret[len] != '\0') {
    char c = secret[len];
    const bool isAlphaNum = (c >= 'a' && c <= 'z') ||
                            (c >= 'A' && c <= 'Z') ||
                            (c >= '0' && c <= '9');
    if (!isAlphaNum) return false;
    len++;
    if (len > SETUP_SECRET_LENGTH) return false;
  }
  return len == SETUP_SECRET_LENGTH;
}

static bool extractJsonStringField(
  const String& json,
  const char* fieldName,
  char* outVal,
  size_t maxLen
) {
  if (outVal == nullptr || maxLen == 0 || fieldName == nullptr) return false;
  outVal[0] = '\0';

  String key = String("\"") + fieldName + "\"";
  int keyPos = json.indexOf(key);
  if (keyPos < 0) return false;

  int colonPos = json.indexOf(':', keyPos + key.length());
  if (colonPos < 0) return false;

  for (int i = keyPos + key.length(); i < colonPos; ++i) {
    char c = json.charAt(i);
    if (c != ' ' && c != '\t' && c != '\r' && c != '\n') return false;
  }

  int openQuote = json.indexOf('"', colonPos + 1);
  if (openQuote < 0) return false;

  for (int i = colonPos + 1; i < openQuote; ++i) {
    char c = json.charAt(i);
    if (c != ' ' && c != '\t' && c != '\r' && c != '\n') return false;
  }

  int closeQuote = -1;
  for (int i = openQuote + 1; i < (int)json.length(); ++i) {
    if (json.charAt(i) == '"' && json.charAt(i - 1) != '\\') {
      closeQuote = i;
      break;
    }
  }
  if (closeQuote < 0) return false;

  size_t valLen = closeQuote - (openQuote + 1);
  if (valLen >= maxLen) return false;

  for (size_t i = 0; i < valLen; ++i) {
    outVal[i] = json.charAt(openQuote + 1 + i);
  }
  outVal[valLen] = '\0';
  return true;
}

static portMUX_TYPE authCacheMux = portMUX_INITIALIZER_UNLOCKED;
static bool deviceRegistrationCacheInitialized = false;
static bool cachedDeviceRegistered = false;

static void updateDeviceRegistrationCache(bool registered) {
  taskENTER_CRITICAL(&authCacheMux);
  cachedDeviceRegistered = registered;
  deviceRegistrationCacheInitialized = true;
  taskEXIT_CRITICAL(&authCacheMux);
}

static bool refreshDeviceRegistrationCache(String* outDeviceId = nullptr) {
  Preferences authPrefs;
  if (!authPrefs.begin("rj_auth", true)) {
    updateDeviceRegistrationCache(false);
    return false;
  }
  if (!authPrefs.isKey("device_token")) {
    authPrefs.end();
    updateDeviceRegistrationCache(false);
    return false;
  }
  String storedToken = authPrefs.getString("device_token", String());
  const bool valid = isValidDeviceToken(storedToken.c_str());
  if (valid && outDeviceId != nullptr && authPrefs.isKey("device_id")) {
    *outDeviceId = authPrefs.getString("device_id", String());
  }
  clearSensitiveString(storedToken);
  authPrefs.end();
  updateDeviceRegistrationCache(valid);
  return valid;
}

static void initDeviceRegistrationCache() {
  refreshDeviceRegistrationCache();
}

static bool isDeviceRegistered(String* outDeviceId = nullptr) {
  if (outDeviceId == nullptr) {
    taskENTER_CRITICAL(&authCacheMux);
    const bool initialized = deviceRegistrationCacheInitialized;
    const bool registered = cachedDeviceRegistered;
    taskEXIT_CRITICAL(&authCacheMux);
    if (initialized) {
      return registered;
    }
  }
  return refreshDeviceRegistrationCache(outDeviceId);
}

static bool readStoredDeviceToken(String& outToken) {
  Preferences authPrefs;
  if (!authPrefs.begin("rj_auth", true)) {
    updateDeviceRegistrationCache(false);
    return false;
  }
  if (!authPrefs.isKey("device_token")) {
    authPrefs.end();
    updateDeviceRegistrationCache(false);
    return false;
  }
  outToken = authPrefs.getString("device_token", String());
  authPrefs.end();
  const bool valid = isValidDeviceToken(outToken.c_str());
  updateDeviceRegistrationCache(valid);
  return valid;
}

static bool saveDeviceRegistration(const char* token, const char* deviceId) {
  if (!isValidDeviceToken(token) || !isValidDeviceId(deviceId)) {
    return false;
  }

  if (isDeviceRegistered()) {
    return false;
  }

  Preferences authPrefs;
  if (!authPrefs.begin("rj_auth", false)) {
    return false;
  }

  if (authPrefs.isKey("device_token")) {
    String existing = authPrefs.getString("device_token", String());
    if (isValidDeviceToken(existing.c_str())) {
      clearSensitiveString(existing);
      authPrefs.end();
      updateDeviceRegistrationCache(true);
      return false;
    }
    clearSensitiveString(existing);
  }

  const size_t tokenBytes = authPrefs.putString("device_token", token);
  const size_t idBytes = authPrefs.putString("device_id", deviceId);

  String verifyToken = authPrefs.getString("device_token", String());
  String verifyId = authPrefs.getString("device_id", String());
  authPrefs.end();

  const bool verified = (tokenBytes > 0 && idBytes > 0) &&
                        (verifyToken.equals(token)) &&
                        (verifyId.equals(deviceId));

  clearSensitiveString(verifyToken);
  clearSensitiveString(verifyId);
  if (verified) {
    updateDeviceRegistrationCache(true);
  }
  return verified;
}

static void handleConfigurationPage() {
  String page = FPSTR(CONFIGURATION_PAGE);

  String notice;
  switch (configurationNotice) {
    case ConfigurationNotice::Forgotten:
      notice = "Saved Wi-Fi was forgotten. RJ will not reconnect to it.";
      break;
    case ConfigurationNotice::ForgetFailed:
      notice = "Could not forget saved Wi-Fi. Please retry.";
      break;
    case ConfigurationNotice::ForgetBusy:
      notice = "A Wi-Fi connection is in progress. Wait and retry.";
      break;
    case ConfigurationNotice::StationClearFailed:
      notice = "Could not clear station settings. Saved Wi-Fi was not changed.";
      break;
    case ConfigurationNotice::StorageFull:
      notice = "All five Wi-Fi network slots are full. Forget a network to save a new one.";
      break;
    case ConfigurationNotice::None:
      break;
  }
  configurationNotice = ConfigurationNotice::None;

  String registeredDeviceId;
  const bool registered = isDeviceRegistered(&registeredDeviceId);

  String enrollmentSection = "<section id=\"enrollment-section\"><h2>Device Registration</h2>"
    "<p>Factory MAC: <code>" + String(factoryBaseMacAddress) + "</code></p>";

  if (registered) {
    enrollmentSection += "<div class=\"status-badge status-ok\">RJ is registered with Cloud. Device ID: <code>" +
      registeredDeviceId + "</code></div><p class=\"field-desc\">Device token stored in hardware NVS.</p></section>";
  } else if (WiFi.status() != WL_CONNECTED) {
    enrollmentSection += "<div class=\"status-badge status-warn\">Wi-Fi Connection Required</div>"
      "<p class=\"field-desc\">Connect to Wi-Fi below first. Refresh page once connected to enroll.</p></section>";
  } else {
    enrollmentSection += "<p>Wi-Fi: <span class=\"status-ok-text\">Connected (" +
      WiFi.localIP().toString() + ")</span></p><div id=\"enroll-status-container\"></div>"
      "<form id=\"enroll-form\" onsubmit=\"submitEnroll(event)\">"
      "<label for=\"device_id\">Device ID</label>"
      "<input id=\"device_id\" name=\"device_id\" type=\"text\" maxlength=\"64\" value=\"Bokya-10\" required pattern=\"[A-Za-z0-9\\-]{1,64}\">"
      "<p class=\"field-desc\">Must match Device ID used in Owner Portal.</p>"
      "<label for=\"setup_secret\">One-Time Setup Secret</label>"
      "<input id=\"setup_secret\" name=\"setup_secret\" type=\"password\" maxlength=\"32\" required pattern=\"[A-Za-z0-9]{32}\" autocomplete=\"off\" placeholder=\"32-character secret\">"
      "<p class=\"field-desc\">Received from RJ Video Studio Owner Portal.</p>"
      "<button id=\"enroll-btn\" type=\"submit\">Enroll RJ Device</button></form></section>";
  }
  clearSensitiveString(registeredDeviceId);

  page.replace("{{SAVED_WIFI}}", "<p class=\"field-desc\">Loading saved networks...</p>");
  page.replace("{{NOTICE}}", notice);
  page.replace("{{ENROLLMENT_SECTION}}", enrollmentSection);
  sharingWebServer.sendHeader("Cache-Control", "no-store");
  sharingWebServer.send(200, "text/html; charset=utf-8", page);
}

static void handleConfigurationSubmit() {
  const bool hasSsid = sharingWebServer.hasArg("ssid");
  const bool hasPassword = sharingWebServer.hasArg("password");
  String ssid = hasSsid ? sharingWebServer.arg("ssid") : String();
  String password = hasPassword ? sharingWebServer.arg("password") : String();
  const bool valid = hasSsid && hasPassword &&
    isValidWifiCredentials(ssid, password);
  int responseStatus = 400;
  const char* responseTitle = "Check submitted values";
  const char* responseMsg = "Enter an SSID of 1-32 bytes and a password that is blank or 8-63 characters.";

  if (valid) {
    if (isStationAttemptPending()) {
      responseStatus = 409;
      responseTitle = "Connection in progress";
      responseMsg = "Wait for result on RJ display before submitting another network.";
    } else {
      Preferences preferences;
      bool storageFull = false;
      if (preferences.begin("rj_wifi", true)) {
        bool alreadySaved = false;
        uint8_t count = 0;
        for (uint8_t s = 0; s < MAX_WIFI_SLOTS; ++s) {
          char sKey[8];
          snprintf(sKey, sizeof(sKey), "ssid%u", s);
          if (preferences.isKey(sKey)) {
            String sSsid = preferences.getString(sKey, String());
            if (sSsid.equals(ssid)) {
              alreadySaved = true;
            }
            clearSensitiveString(sSsid);
            count++;
          }
        }
        preferences.end();
        if (!alreadySaved && count >= MAX_WIFI_SLOTS) {
          storageFull = true;
        }
      }

      if (storageFull) {
        responseStatus = 409;
        responseTitle = "Wi-Fi Storage Full";
        responseMsg = "All 5 slots in use. Forget an existing network first.";
      } else if (startStationConnection(ssid, password)) {
        responseStatus = 202;
        responseTitle = "Connection started";
        responseMsg = "RJ is attempting to connect. Result appears on display.";
      } else {
        responseStatus = 503;
        responseTitle = "Could not start connection";
        responseMsg = "Setup access point is still available. Please retry.";
      }
    }
  }
  clearSensitiveString(ssid);
  clearSensitiveString(password);
  sharingWebServer.clearRequestArguments();

  sendSetupStatusPage(responseStatus, responseTitle, responseMsg);
}

static bool removePreferenceKey(Preferences& preferences, const char* key) {
  return !preferences.isKey(key) || preferences.remove(key);
}

static bool forgetSavedWiFiCredentials() {
  Preferences preferences;
  if (!preferences.begin("rj_wifi", false)) {
    return false;
  }

  bool removed = true;
  if (preferences.isKey("configured")) {
    removed = preferences.putBool("configured", false) > 0;
  }
  if (removed) {
    removed = removePreferenceKey(preferences, "active_slot");
  }

  static const char* const credentialKeys[] = {
    "ssid",
    "password",
    "ssid0",
    "password0",
    "ssid1",
    "password1",
    "ssid2",
    "password2",
    "ssid3",
    "password3",
    "ssid4",
    "password4",
    "configured"
  };
  for (size_t i = 0; removed &&
       i < sizeof(credentialKeys) / sizeof(credentialKeys[0]); ++i) {
    removed = removePreferenceKey(preferences, credentialKeys[i]);
  }

  preferences.end();
  return removed;
}

static String jsonEscape(const String& value) {
  String escaped;
  escaped.reserve(value.length() + 8);
  for (size_t i = 0; i < value.length(); ++i) {
    char c = value[i];
    switch (c) {
      case '"': escaped += "\\\""; break;
      case '\\': escaped += "\\\\"; break;
      case '\b': escaped += "\\b"; break;
      case '\f': escaped += "\\f"; break;
      case '\n': escaped += "\\n"; break;
      case '\r': escaped += "\\r"; break;
      case '\t': escaped += "\\t"; break;
      default:
        if (static_cast<uint8_t>(c) < 0x20) {
          char buf[8];
          snprintf(buf, sizeof(buf), "\\u%04x", static_cast<unsigned int>(c));
          escaped += buf;
        } else {
          escaped += c;
        }
        break;
    }
  }
  return escaped;
}

static bool forgetSavedSlot(uint8_t slot) {
  if (slot >= MAX_WIFI_SLOTS) {
    return false;
  }
  Preferences preferences;
  if (!preferences.begin("rj_wifi", false)) {
    return false;
  }

  uint8_t count = 0;
  for (uint8_t s = 0; s < MAX_WIFI_SLOTS; ++s) {
    char sKey[8];
    snprintf(sKey, sizeof(sKey), "ssid%u", s);
    if (preferences.isKey(sKey)) {
      count++;
    } else {
      break;
    }
  }

  if (slot >= count) {
    preferences.end();
    return false;
  }

  char deletedSsidKey[8];
  snprintf(deletedSsidKey, sizeof(deletedSsidKey), "ssid%u", slot);
  String deletedSsid = preferences.getString(deletedSsidKey, String());
  const bool wasConnectedToThis = (WiFi.status() == WL_CONNECTED &&
                                   WiFi.SSID().equals(deletedSsid));
  clearSensitiveString(deletedSsid);

  for (uint8_t s = slot; s + 1 < count; ++s) {
    char srcSsidKey[8], srcPassKey[12];
    char dstSsidKey[8], dstPassKey[12];
    snprintf(srcSsidKey, sizeof(srcSsidKey), "ssid%u", s + 1);
    snprintf(srcPassKey, sizeof(srcPassKey), "password%u", s + 1);
    snprintf(dstSsidKey, sizeof(dstSsidKey), "ssid%u", s);
    snprintf(dstPassKey, sizeof(dstPassKey), "password%u", s);

    String nextSsid = preferences.getString(srcSsidKey, String());
    String nextPass = preferences.getString(srcPassKey, String());
    preferences.putString(dstSsidKey, nextSsid);
    preferences.putString(dstPassKey, nextPass);
    clearSensitiveString(nextSsid);
    clearSensitiveString(nextPass);
  }

  char lastSsidKey[8], lastPassKey[12];
  snprintf(lastSsidKey, sizeof(lastSsidKey), "ssid%u", count - 1);
  snprintf(lastPassKey, sizeof(lastPassKey), "password%u", count - 1);
  removePreferenceKey(preferences, lastSsidKey);
  removePreferenceKey(preferences, lastPassKey);

  removePreferenceKey(preferences, "configured");
  removePreferenceKey(preferences, "ssid");
  removePreferenceKey(preferences, "password");

  const uint8_t newCount = count - 1;
  if (preferences.isKey("active_slot")) {
    uint8_t activeSlot = preferences.getUChar("active_slot", 0xFF);
    if (newCount == 0) {
      removePreferenceKey(preferences, "active_slot");
    } else if (activeSlot == slot) {
      preferences.putUChar("active_slot", 0);
    } else if (activeSlot > slot && activeSlot < count) {
      preferences.putUChar("active_slot", activeSlot - 1);
    } else if (activeSlot >= newCount) {
      preferences.putUChar("active_slot", 0);
    }
  }

  preferences.end();

  if (wasConnectedToThis) {
    WiFi.disconnect(false, true);
    if (sharingApActive) {
      WiFi.mode(WIFI_AP_STA);
    }
  }

  candidateCount = 0;
  candidateIndex = 0;
  return true;
}

static bool updateSavedSlotPassword(uint8_t slot, const String& newPassword, bool& outReconnecting) {
  outReconnecting = false;
  if (slot >= MAX_WIFI_SLOTS) {
    return false;
  }
  const size_t passLen = newPassword.length();
  if (passLen != 0 && (passLen < 8 || passLen > WIFI_PASSWORD_MAX_LENGTH)) {
    return false;
  }
  if (memchr(newPassword.c_str(), '\0', passLen) != nullptr) {
    return false;
  }

  Preferences preferences;
  if (!preferences.begin("rj_wifi", false)) {
    return false;
  }

  char ssidKey[8];
  snprintf(ssidKey, sizeof(ssidKey), "ssid%u", slot);
  if (!preferences.isKey(ssidKey)) {
    preferences.end();
    return false;
  }
  String ssid = preferences.getString(ssidKey, String());
  if (ssid.length() == 0 || ssid.length() > WIFI_SSID_MAX_LENGTH) {
    clearSensitiveString(ssid);
    preferences.end();
    return false;
  }

  char passKey[12];
  snprintf(passKey, sizeof(passKey), "password%u", slot);
  const size_t written = preferences.putString(passKey, newPassword);
  String verifyPass = preferences.getString(passKey, String());
  const bool verified = (written >= 0) && verifyPass.equals(newPassword);
  clearSensitiveString(verifyPass);

  if (!verified) {
    clearSensitiveString(ssid);
    preferences.end();
    return false;
  }

  preferences.end();

  if (WiFi.status() == WL_CONNECTED && WiFi.SSID().equals(ssid)) {
    outReconnecting = true;
    currentAttemptSlot = slot;
    WiFi.disconnect(false, false);
    if (newPassword.length() == 0) {
      WiFi.begin(ssid.c_str());
    } else {
      WiFi.begin(ssid.c_str(), newPassword.c_str());
    }
    wifiStatusReconnectPending = true;
    wifiStatusReconnectStartedAt = millis();
  }

  clearSensitiveString(ssid);
  return true;
}

static void handleScanStart() {
  if (stationConnectPending || enrollmentState == EnrollmentState::InProgress) {
    sendJson(409, "{\"status\":\"busy\",\"message\":\"Wi-Fi is currently busy connecting or enrolling.\"}");
    return;
  }

  if (webScanRunning) {
    sendJson(200, "{\"status\":\"scanning\",\"message\":\"Scan already in progress.\"}");
    return;
  }

  if (wifiStatusReconnectPending) {
    wifiStatusReconnectPending = false;
    if (WiFi.status() != WL_CONNECTED) {
      WiFi.disconnect(false, false);
    }
  }

  if (autoScanActive) {
    autoScanActive = false;
    int16_t currentScan = WiFi.scanComplete();
    if (currentScan == WIFI_SCAN_RUNNING) {
      webScanRunning = true;
      webScanStartedAt = millis();
      sendJson(200, "{\"status\":\"scanning\"}");
      return;
    } else {
      WiFi.scanDelete();
    }
  }

  if (sharingApActive && WiFi.getMode() != WIFI_AP_STA) {
    WiFi.mode(WIFI_AP_STA);
  }

  if (WiFi.status() != WL_CONNECTED) {
    WiFi.disconnect(false, false);
  }

  if (WiFi.scanComplete() >= 0) {
    WiFi.scanDelete();
  }

  int16_t res = WiFi.scanNetworks(true, false);
  if (res == WIFI_SCAN_FAILED) {
    if (WiFi.scanComplete() == WIFI_SCAN_RUNNING) {
      webScanRunning = true;
      webScanStartedAt = millis();
      sendJson(200, "{\"status\":\"scanning\"}");
      return;
    }
    sendJsonError(500, "Failed to start Wi-Fi scan. Please retry.");
    return;
  }

  webScanRunning = true;
  webScanStartedAt = millis();
  sendJson(200, "{\"status\":\"scanning\"}");
}

static void handleScanResult() {
  if (!webScanRunning) {
    sendJson(200, "{\"status\":\"idle\"}");
    return;
  }

  int16_t count = WiFi.scanComplete();
  if (count == WIFI_SCAN_RUNNING) {
    if ((uint32_t)(millis() - webScanStartedAt) >= WIFI_SCAN_TIMEOUT_MS) {
      WiFi.scanDelete();
      webScanRunning = false;
      lastAutoReconnectAttemptAt = millis();
      sendJsonError(200, "Wi-Fi scan timed out.");
      return;
    }
    sendJson(200, "{\"status\":\"scanning\"}");
    return;
  }

  if (count == WIFI_SCAN_FAILED) {
    WiFi.scanDelete();
    webScanRunning = false;
    lastAutoReconnectAttemptAt = millis();
    sendJsonError(200, "Wi-Fi scan failed.");
    return;
  }

  String json = "{\"status\":\"complete\",\"networks\":[";
  bool first = true;
  for (int16_t i = 0; i < count; ++i) {
    String scannedSsid = WiFi.SSID(i);
    if (scannedSsid.length() == 0) continue;

    bool duplicate = false;
    for (int16_t j = 0; j < i; ++j) {
      if (WiFi.SSID(j).equals(scannedSsid)) {
        duplicate = true;
        break;
      }
    }
    if (duplicate) continue;

    if (!first) json += ",";
    first = false;
    json += "{\"ssid\":\"";
    json += jsonEscape(scannedSsid);
    json += "\",\"rssi\":";
    json += String(WiFi.RSSI(i));
    json += ",\"secure\":";
    json += (WiFi.encryptionType(i) != WIFI_AUTH_OPEN) ? "true" : "false";
    json += "}";
  }
  json += "]}";

  WiFi.scanDelete();
  webScanRunning = false;
  lastAutoReconnectAttemptAt = millis();
  sendJson(200, json.c_str());
}

static void handleSavedNetworks() {
  Preferences preferences;
  if (!preferences.begin("rj_wifi", true)) {
    sharingWebServer.sendHeader("Cache-Control", "no-store");
    sharingWebServer.send(503, "application/json",
      "{\"status\":\"error\",\"message\":\"Could not read saved networks.\"}");
    return;
  }

  const bool isConnected = (WiFi.status() == WL_CONNECTED);
  const String currentSsid = isConnected ? WiFi.SSID() : String();

  uint8_t activeSlot = 0xFF;
  if (preferences.isKey("active_slot")) {
    activeSlot = preferences.getUChar("active_slot", 0xFF);
  }

  String json = "{\"count\":";
  uint8_t count = 0;
  String items = "";
  for (uint8_t s = 0; s < MAX_WIFI_SLOTS; ++s) {
    char ssidKey[8];
    snprintf(ssidKey, sizeof(ssidKey), "ssid%u", s);
    if (!preferences.isKey(ssidKey)) {
      continue;
    }
    String ssid = preferences.getString(ssidKey, String());
    if (ssid.length() == 0 || ssid.length() > WIFI_SSID_MAX_LENGTH) {
      clearSensitiveString(ssid);
      continue;
    }

    if (count > 0) items += ",";
    items += "{\"slot\":";
    items += String(s);
    items += ",\"ssid\":\"";
    items += jsonEscape(ssid);
    items += "\",\"connected\":";
    items += (isConnected && ssid.equals(currentSsid)) ? "true" : "false";
    const bool isPreferred = (activeSlot == s) || (activeSlot >= MAX_WIFI_SLOTS && s == 0);
    items += ",\"preferred\":";
    items += isPreferred ? "true" : "false";
    items += "}";
    count++;
    clearSensitiveString(ssid);
  }

  if (count == 0 && preferences.getBool("configured", false)) {
    String legacySsid = preferences.getString("ssid", String());
    if (legacySsid.length() > 0 && legacySsid.length() <= WIFI_SSID_MAX_LENGTH) {
      items += "{\"slot\":0,\"ssid\":\"";
      items += jsonEscape(legacySsid);
      items += "\",\"connected\":";
      items += (isConnected && legacySsid.equals(currentSsid)) ? "true" : "false";
      items += ",\"preferred\":true}";
      count = 1;
    }
    clearSensitiveString(legacySsid);
  }

  preferences.end();

  json += String(count);
  json += ",\"max\":";
  json += String(MAX_WIFI_SLOTS);
  json += ",\"networks\":[";
  json += items;
  json += "]}";

  sendJson(200, json.c_str());
}

static void handleForgetSlot() {
  if (stationConnectPending) {
    sendJsonError(409, "Wi-Fi is currently busy connecting. Wait and retry.");
    return;
  }

  if (wifiStatusReconnectPending) {
    wifiStatusReconnectPending = false;
    if (WiFi.status() != WL_CONNECTED) {
      WiFi.disconnect(false, false);
    }
  }

  if (!sharingWebServer.hasArg("slot")) {
    sharingWebServer.clearRequestArguments();
    sendJsonError(400, "Missing slot parameter.");
    return;
  }

  int slot = sharingWebServer.arg("slot").toInt();
  if (slot < 0 || slot >= MAX_WIFI_SLOTS) {
    sendJsonError(400, "Invalid slot index.");
    return;
  }

  if (!forgetSavedSlot(static_cast<uint8_t>(slot))) {
    sendJsonError(500, "Could not forget the selected network.");
    return;
  }

  sendJson(200, "{\"status\":\"success\",\"message\":\"Network forgotten.\"}");
}

static void handleChangePassword() {
  if (!sharingWebServer.hasArg("slot") || !sharingWebServer.hasArg("password")) {
    sharingWebServer.clearRequestArguments();
    sendJsonError(400, "Missing slot or password parameter.");
    return;
  }

  int slot = sharingWebServer.arg("slot").toInt();
  String newPass = sharingWebServer.arg("password");
  sharingWebServer.clearRequestArguments();

  if (slot < 0 || slot >= MAX_WIFI_SLOTS) {
    clearSensitiveString(newPass);
    sendJsonError(400, "Invalid slot index.");
    return;
  }

  if (newPass.length() != 0 && (newPass.length() < 8 || newPass.length() > WIFI_PASSWORD_MAX_LENGTH)) {
    clearSensitiveString(newPass);
    sendJsonError(400, "Password must be blank or 8-63 characters.");
    return;
  }

  bool reconnecting = false;
  const bool ok = updateSavedSlotPassword(static_cast<uint8_t>(slot), newPass, reconnecting);
  clearSensitiveString(newPass);

  if (!ok) {
    sendJsonError(500, "Failed to update password.");
    return;
  }

  char buf[128];
  snprintf(buf, sizeof(buf), "{\"status\":\"success\",\"reconnecting\":%s,\"message\":\"%s\"}",
    reconnecting ? "true" : "false",
    reconnecting ? "Password updated. Reconnecting to network..." : "Password updated successfully.");
  sendJson(200, buf);
}

static bool clearForgottenStationConfiguration() {
  WiFi.setAutoReconnect(false);
  if (!WiFi.mode(WIFI_AP_STA)) {
    return false;
  }

  const bool wasConnected = WiFi.status() == WL_CONNECTED;
  const bool disconnected = WiFi.disconnect(false, true);
  if (wasConnected && !disconnected) {
    return false;
  }
  return WiFi.mode(sharingApActive ? WIFI_AP_STA : WIFI_OFF);
}

static void handleForgetWiFi() {
  sharingWebServer.clearRequestArguments();
  if (stationConnectPending || wifiStatusReconnectPending) {
    configurationNotice = ConfigurationNotice::ForgetBusy;
  } else if (!clearForgottenStationConfiguration()) {
    configurationNotice = ConfigurationNotice::StationClearFailed;
  } else if (!forgetSavedWiFiCredentials()) {
    configurationNotice = ConfigurationNotice::ForgetFailed;
  } else {
    configurationNotice = ConfigurationNotice::Forgotten;
  }

  sharingWebServer.sendHeader("Cache-Control", "no-store");
  sharingWebServer.sendHeader("Location", "/", true);
  sharingWebServer.send(303, "text/plain", "Returning to setup");
}

static void handleConfigurationNotFound() {
  sendSetupStatusPage(404, "Page not found", "The requested page was not found.");
}

static void failEnrollment(const char* msg, char* sec = nullptr) {
  if (sec) memset(sec, 0, SETUP_SECRET_LENGTH + 1);
  taskENTER_CRITICAL(&enrollmentMux);
  enrollmentState = EnrollmentState::Error;
  strncpy(enrollmentErrorMessage, msg, sizeof(enrollmentErrorMessage) - 1);
  enrollmentErrorMessage[sizeof(enrollmentErrorMessage) - 1] = '\0';
  enrollmentTaskHandle = nullptr;
  taskEXIT_CRITICAL(&enrollmentMux);
  vTaskDelete(nullptr);
}

static void runEnrollmentTask(void*) {
  char localSecret[SETUP_SECRET_LENGTH + 1] = {};
  char localDeviceId[DEVICE_ID_MAX_LENGTH + 1] = {};

  taskENTER_CRITICAL(&enrollmentMux);
  memcpy(localSecret, taskSetupSecret, sizeof(localSecret));
  memcpy(localDeviceId, taskDeviceId, sizeof(localDeviceId));
  memset(taskSetupSecret, 0, sizeof(taskSetupSecret));
  memset(taskDeviceId, 0, sizeof(taskDeviceId));
  taskEXIT_CRITICAL(&enrollmentMux);

  if (isDeviceRegistered()) {
    failEnrollment("Device is already registered", localSecret);
    return;
  }

  if (WiFi.status() != WL_CONNECTED) {
    failEnrollment("Wi-Fi is not connected", localSecret);
    return;
  }

  time_t synchronizedTime = 0;
  if (!waitForNtpSyncIfNeeded(&synchronizedTime, HTTPS_DIAGNOSTIC_TIME_SYNC_TIMEOUT_MS)) {
    failEnrollment("SNTP time sync failed. Check internet access.", localSecret);
    return;
  }

  NetworkClientSecure secureClient;
  secureClient.useBuiltinCACertBundle();
  secureClient.setHandshakeTimeout(10);

  HTTPClient http;
  http.setConnectTimeout(10000);
  http.setTimeout(10000);
  http.setFollowRedirects(HTTPC_DISABLE_FOLLOW_REDIRECTS);

  if (!http.begin(secureClient, SUPABASE_ROOT_URL "functions/v1/device-enroll")) {
    failEnrollment("Could not initialize HTTPS client", localSecret);
    return;
  }

  String authHeader = String("Bearer ") + localSecret;
  http.addHeader("Authorization", authHeader);
  clearSensitiveString(authHeader);
  http.addHeader("Content-Type", "application/json");

  String requestBody = "{\"mac\":\"";
  requestBody += factoryBaseMacAddress;
  requestBody += "\",\"device_id\":\"";
  requestBody += localDeviceId;
  requestBody += "\"}";

  const int httpStatus = http.POST(requestBody);
  memset(localSecret, 0, sizeof(localSecret));

  if (httpStatus <= 0) {
    char errMsg[80];
    snprintf(errMsg, sizeof(errMsg), "Network or TLS error during enrollment (%d)", httpStatus);
    http.end();
    secureClient.stop();
    failEnrollment(errMsg);
    return;
  }

  String responseBody = http.getString();
  http.end();
  secureClient.stop();

  if (httpStatus != 200) {
    char serverErr[128] = {};
    const bool hasErr = extractJsonStringField(responseBody, "error", serverErr, sizeof(serverErr));
    clearSensitiveString(responseBody);

    char errMsg[160];
    if (hasErr && serverErr[0] != '\0') {
      snprintf(errMsg, sizeof(errMsg), "Enrollment failed (%d): %s", httpStatus, serverErr);
    } else if (httpStatus == 401) {
      snprintf(errMsg, sizeof(errMsg), "Setup secret is invalid or expired (%d)", httpStatus);
    } else if (httpStatus == 404) {
      snprintf(errMsg, sizeof(errMsg), "Claim not found or expired (%d)", httpStatus);
    } else if (httpStatus == 409) {
      snprintf(errMsg, sizeof(errMsg), "Registration conflict (%d)", httpStatus);
    } else {
      snprintf(errMsg, sizeof(errMsg), "Server error (HTTP %d)", httpStatus);
    }

    failEnrollment(errMsg);
    return;
  }

  char parsedToken[DEVICE_TOKEN_LENGTH + 1] = {};
  char parsedDeviceId[DEVICE_ID_MAX_LENGTH + 1] = {};
  char parsedMac[32] = {};
  char parsedStatus[32] = {};

  const bool tokenFound = extractJsonStringField(responseBody, "device_token", parsedToken, sizeof(parsedToken));
  const bool devIdFound = extractJsonStringField(responseBody, "device_id", parsedDeviceId, sizeof(parsedDeviceId));
  const bool macFound = extractJsonStringField(responseBody, "mac_address", parsedMac, sizeof(parsedMac));
  const bool statusFound = extractJsonStringField(responseBody, "status", parsedStatus, sizeof(parsedStatus));
  clearSensitiveString(responseBody);

  const bool valid = tokenFound && devIdFound && macFound && statusFound &&
                     isValidDeviceToken(parsedToken) &&
                     (strcmp(parsedDeviceId, localDeviceId) == 0) &&
                     (strcasecmp(parsedMac, factoryBaseMacAddress) == 0) &&
                     (strcmp(parsedStatus, "active") == 0);

  if (!valid) {
    memset(parsedToken, 0, sizeof(parsedToken));
    failEnrollment("Invalid server response format");
    return;
  }

  const bool saved = saveDeviceRegistration(parsedToken, localDeviceId);
  memset(parsedToken, 0, sizeof(parsedToken));

  taskENTER_CRITICAL(&enrollmentMux);
  if (saved) {
    enrollmentState = EnrollmentState::Success;
    enrollmentErrorMessage[0] = '\0';
  } else {
    enrollmentState = EnrollmentState::Error;
    strncpy(enrollmentErrorMessage, "Saving token failed. Check status and retry.", sizeof(enrollmentErrorMessage) - 1);
  }
  enrollmentTaskHandle = nullptr;
  taskEXIT_CRITICAL(&enrollmentMux);

  vTaskDelete(nullptr);
}

static void handleEnrollmentSubmit() {
  if (isDeviceRegistered()) {
    sharingWebServer.sendHeader("Cache-Control", "no-store");
    sharingWebServer.send(409, "application/json", "{\"error\":\"Device is already registered\"}");
    sharingWebServer.clearRequestArguments();
    return;
  }

  if (WiFi.status() != WL_CONNECTED) {
    sharingWebServer.sendHeader("Cache-Control", "no-store");
    sharingWebServer.send(400, "application/json", "{\"error\":\"Wi-Fi connection required before enrollment\"}");
    sharingWebServer.clearRequestArguments();
    return;
  }

  const bool hasDeviceId = sharingWebServer.hasArg("device_id");
  const bool hasSecret = sharingWebServer.hasArg("setup_secret");
  String deviceId = hasDeviceId ? sharingWebServer.arg("device_id") : String();
  String secret = hasSecret ? sharingWebServer.arg("setup_secret") : String();
  deviceId.trim();
  secret.trim();

  const bool validId = isValidDeviceId(deviceId.c_str());
  const bool validSecret = isValidSetupSecret(secret.c_str());

  if (!validId || !validSecret) {
    sharingWebServer.sendHeader("Cache-Control", "no-store");
    sharingWebServer.send(400, "application/json", "{\"error\":\"Invalid Device ID or Setup Secret format\"}");
    clearSensitiveString(deviceId);
    clearSensitiveString(secret);
    sharingWebServer.clearRequestArguments();
    return;
  }

  taskENTER_CRITICAL(&enrollmentMux);
  if (enrollmentState == EnrollmentState::InProgress) {
    taskEXIT_CRITICAL(&enrollmentMux);
    sharingWebServer.sendHeader("Cache-Control", "no-store");
    sharingWebServer.send(409, "application/json", "{\"error\":\"Enrollment already in progress\"}");
    clearSensitiveString(deviceId);
    clearSensitiveString(secret);
    sharingWebServer.clearRequestArguments();
    return;
  }

  enrollmentState = EnrollmentState::InProgress;
  enrollmentErrorMessage[0] = '\0';
  memset(taskSetupSecret, 0, sizeof(taskSetupSecret));
  memset(taskDeviceId, 0, sizeof(taskDeviceId));
  strncpy(taskSetupSecret, secret.c_str(), sizeof(taskSetupSecret) - 1);
  strncpy(taskDeviceId, deviceId.c_str(), sizeof(taskDeviceId) - 1);
  taskEXIT_CRITICAL(&enrollmentMux);

  sharingStartedAt = millis();

  clearSensitiveString(deviceId);
  clearSensitiveString(secret);
  sharingWebServer.clearRequestArguments();

  BaseType_t taskCreated = xTaskCreate(
    runEnrollmentTask,
    "rj_enroll",
    8192,
    nullptr,
    1,
    &enrollmentTaskHandle
  );

  if (taskCreated != pdPASS) {
    taskENTER_CRITICAL(&enrollmentMux);
    enrollmentState = EnrollmentState::Error;
    strncpy(enrollmentErrorMessage, "Could not start enrollment worker task", sizeof(enrollmentErrorMessage) - 1);
    memset(taskSetupSecret, 0, sizeof(taskSetupSecret));
    memset(taskDeviceId, 0, sizeof(taskDeviceId));
    taskEXIT_CRITICAL(&enrollmentMux);

    sharingWebServer.sendHeader("Cache-Control", "no-store");
    sharingWebServer.send(500, "application/json", "{\"error\":\"Could not start worker task\"}");
    return;
  }

  sharingWebServer.sendHeader("Cache-Control", "no-store");
  sharingWebServer.send(202, "application/json", "{\"status\":\"in_progress\"}");
}

static void handleEnrollmentStatus() {
  EnrollmentState state;
  char errBuf[160] = {};

  taskENTER_CRITICAL(&enrollmentMux);
  state = enrollmentState;
  if (state == EnrollmentState::Error) {
    strncpy(errBuf, enrollmentErrorMessage, sizeof(errBuf) - 1);
    errBuf[sizeof(errBuf) - 1] = '\0';
  }
  taskEXIT_CRITICAL(&enrollmentMux);

  if (state == EnrollmentState::InProgress) {
    sendJson(200, "{\"status\":\"in_progress\"}");
  } else if (state == EnrollmentState::Success) {
    sendJson(200, "{\"status\":\"success\"}");
  } else if (state == EnrollmentState::Error) {
    char buf[256];
    snprintf(buf, sizeof(buf), "{\"status\":\"error\",\"message\":\"%s\"}", errBuf);
    sendJson(200, buf);
  } else {
    sendJson(200, "{\"status\":\"idle\"}");
  }
}

static ScreenMode screenMode = ScreenMode::Normal;
static uint8_t selectedMenuItem = 0;
static const char* const MENU_ITEMS[] = {
  "Talk",
  "Videos",
  "Photos",
  "Date & Time",
  "Sharing",
  "Wi-Fi Status",
  "Location",
  "Battery",
  "Back"
};
static constexpr uint8_t MENU_ITEM_COUNT = 9;
static constexpr uint8_t MENU_IDX_TALK = 0;
static constexpr uint8_t MENU_IDX_VIDEOS = 1;
static constexpr uint8_t MENU_IDX_PHOTOS = 2;
static constexpr uint8_t MENU_IDX_DATETIME = 3;
static constexpr uint8_t MENU_IDX_SHARING = 4;
static constexpr uint8_t MENU_IDX_WIFI_STATUS = 5;
static constexpr uint8_t MENU_IDX_LOCATION = 6;
static constexpr uint8_t MENU_IDX_BATTERY = 7;
static constexpr uint8_t MENU_IDX_BACK = 8;
static char sharingApSsid[32] = {};
static char sharingApPassword[SHARING_PASSWORD_LENGTH + 1] = {};
static uint32_t sharingErrorAt = 0;

// Natural -> Happy -> Glee -> Furious -> Sleepy ->
// Skeptic -> Annoyed -> Worried -> Natural.
static void showExpression(uint8_t index) {
  if (face == nullptr) return;

  switch (index % 8) {
    case 0: face->Expression.GoTo_Normal();  break;
    case 1: face->Expression.GoTo_Happy();   break;
    case 2: face->Expression.GoTo_Glee();    break;
    case 3: face->Expression.GoTo_Furious(); break;
    case 4: face->Expression.GoTo_Sleepy();  break;
    case 5: face->Expression.GoTo_Skeptic(); break;
    case 6: face->Expression.GoTo_Annoyed(); break;
    case 7: face->Expression.GoTo_Worried(); break;
  }
}

static uint8_t currentExpression = 0;
static bool lastRawTouch = false;
static bool stableTouch = false;
static uint32_t rawChangeAt = 0;
static uint32_t touchPressedAt = 0;
static bool touchLongPressHandled = true;
static bool videoTouchPending = false;
static unsigned long videoTouchStartedAt = 0;

static OledPartialUpdater celebrationOledUpdater;
static OledPartialUpdater batteryOledUpdater;

static inline void invalidateFaceDisplayCache() {
  if (face != nullptr) {
    face->MarkFullDisplayInvalid();
  }
}

static inline void sendFullOledBuffer() {
  oled.sendBuffer();
  invalidateFaceDisplayCache();
  celebrationOledUpdater.Invalidate();
  batteryOledUpdater.Invalidate();
}

static void drawMenu() {
  oled.clearBuffer();
  oled.setFont(u8g2_font_6x12_tf);
  oled.drawStr(4, 12, "RJ Menu");

  const uint8_t topItem = rj_battery::computeMenuTopItem(selectedMenuItem, MENU_ITEM_COUNT, 3);
  for (uint8_t slot = 0; slot < 3; ++slot) {
    const uint8_t itemIndex = topItem + slot;
    if (itemIndex >= MENU_ITEM_COUNT) break;

    const int16_t boxY = 14 + slot * 17;
    const int16_t textY = 26 + slot * 17;

    if (itemIndex == selectedMenuItem) {
      oled.drawFrame(2, boxY, 124, 15);
    }
    oled.drawStr(6, textY, MENU_ITEMS[itemIndex]);
  }

  sendFullOledBuffer();
}

static void drawWifiStatusScreen() {
  const wl_status_t wifiStatus = WiFi.status();
  const bool connected = wifiStatus == WL_CONNECTED;
  const bool connecting = wifiStatusReconnectPending || stationConnectPending;

  oled.clearBuffer();
  oled.setFont(u8g2_font_5x8_tf);
  oled.drawStr(0, 8, "Wi-Fi Status");
  oled.drawStr(0, 18, connected ? "CONNECTED" :
    (connecting ? "CONNECTING" : "DISCONNECTED"));

  if (connected) {
    const String ssid = WiFi.SSID();
    const String firstSsidLine = ssid.substring(0, 14);
    oled.drawStr(0, 28, "SSID:");
    oled.drawStr(30, 28, firstSsidLine.c_str());
    if (ssid.length() > 14) {
      const String secondSsidLine = ssid.substring(14, WIFI_SSID_MAX_LENGTH);
      oled.drawStr(30, 37, secondSsidLine.c_str());
    }

    const String ipAddress = WiFi.localIP().toString();
    oled.drawStr(0, 46, "IP:");
    oled.drawStr(15, 46, ipAddress.c_str());
  } else {
    oled.drawStr(0, 28, "SSID: --");
    oled.drawStr(0, 46, "IP: --");
  }

  if (selectedWifiStatusItem == 0) {
    oled.drawFrame(1, 49, 69, 15);
  } else {
    oled.drawFrame(76, 49, 51, 15);
  }
  oled.drawStr(5, 60, "Reconnect");
  oled.drawStr(83, 60, "Back");
  sendFullOledBuffer();
  wifiStatusRefreshAt = millis();
}

static void drawSharingScreen() {
  oled.clearBuffer();
  oled.setFont(u8g2_font_5x8_tf);
  oled.drawStr(0, 8, "Sharing AP");
  oled.drawStr(0, 18, sharingApSsid);
  oled.drawStr(0, 28, "No password");
  oled.drawStr(0, 38, "Open: 192.168.4.1");

  const char* status = "Wi-Fi: Ready";
  if (WiFi.status() == WL_CONNECTED) {
    status = "Wi-Fi: Connected";
  } else if (wifiSetupStatus == WifiSetupStatus::Connecting) {
    status = "Wi-Fi: Connecting";
  } else if (wifiSetupStatus == WifiSetupStatus::Failed) {
    status = "Wi-Fi failed; retry";
  } else if (wifiSetupStatus == WifiSetupStatus::SaveFailed) {
    status = "Save failed; retry";
  }
  oled.drawStr(0, 48, status);

  if (isDeviceRegistered()) {
    oled.drawStr(0, 58, "Enrolled | Hold exit");
  } else {
    oled.drawStr(0, 58, "Hold to exit");
  }
  sendFullOledBuffer();
}

static void drawConnectingStatus() {
  oled.clearBuffer();
  oled.setFont(u8g2_font_6x12_tf);
  oled.drawStr(15, 28, "CONNECTING");
  static const char* const dots[] = {"", ".", "..", "..."};
  oled.drawStr(76, 28, dots[connectingDots]);
  oled.drawStr(33, 48, "Please wait");
  sendFullOledBuffer();
}

static void drawConnectionFailedStatus() {
  oled.clearBuffer();
  oled.setFont(u8g2_font_6x12_tf);
  oled.drawStr(12, 27, "CONNECTION FAILED");
  oled.drawStr(34, 47, "Please retry");
  sendFullOledBuffer();
}



static void drawSharingError() {
  oled.clearBuffer();
  oled.setFont(u8g2_font_6x12_tf);
  oled.drawStr(15, 28, "AP start failed");
  oled.drawStr(16, 46, "Returning to menu");
  sendFullOledBuffer();
}

static void clearSharingPassword() {
  volatile char* password = sharingApPassword;
  for (size_t i = 0; i < sizeof(sharingApPassword); ++i) {
    password[i] = '\0';
  }
}

static void clearPendingWifiCredentials() {
  volatile char* ssid = pendingWifiSsid;
  volatile char* password = pendingWifiPassword;
  for (size_t i = 0; i < sizeof(pendingWifiSsid); ++i) {
    ssid[i] = '\0';
  }
  for (size_t i = 0; i < sizeof(pendingWifiPassword); ++i) {
    password[i] = '\0';
  }
}

static void stopSharingAp(bool keepStation) {
  sharingWebServer.stop();
  if (webScanRunning) {
    WiFi.scanDelete();
    webScanRunning = false;
  }
  if (stationConnectPending) {
    WiFi.setAutoReconnect(false);
    WiFi.disconnect(false, true);
    stationConnectPending = false;
    clearPendingWifiCredentials();
  }
  const bool stationConnected = (WiFi.status() == WL_CONNECTED);
  if (keepStation || stationConnected) {
    WiFi.softAPdisconnect(false);
    WiFi.mode(WIFI_STA);
    WiFi.setSleep(false);
    WiFi.setAutoReconnect(true);
  } else {
    WiFi.softAPdisconnect(true);
    WiFi.mode(WIFI_OFF);
  }
  sharingApActive = false;
  wifiSetupStatus = WifiSetupStatus::Ready;
  clearSharingPassword();
  if (!keepStation && !stationConnected) {
    startSavedWiFiConnection();
  }
}

static bool startSharingAp() {
  if (sharingApActive) return true;

  WiFi.persistent(false);
  if (!WiFi.mode(WIFI_AP_STA)) {
    if (!WiFi.mode(WIFI_AP)) {
      WiFi.mode(WIFI_OFF);
      clearSharingPassword();
      return false;
    }
  }

  const uint32_t macSuffix =
    static_cast<uint32_t>(ESP.getEfuseMac() & 0xFFFFULL);
  snprintf(
    sharingApSsid,
    sizeof(sharingApSsid),
    "RJ-Sharing-%04lX",
    static_cast<unsigned long>(macSuffix)
  );

  const IPAddress setupAddress(192, 168, 4, 1);
  const IPAddress subnet(255, 255, 255, 0);
  if (!WiFi.softAPConfig(setupAddress, setupAddress, subnet) ||
      !WiFi.softAP(
        sharingApSsid,
        nullptr,
        1,
        0,
        4,
        false,
        WIFI_AUTH_OPEN
      )) {
    stopSharingAp(false);
    return false;
  }

  sharingApActive = true;
  wifiSetupStatus = WifiSetupStatus::Ready;
  sharingStartedAt = millis();
  sharingWebServer.begin();
  return true;
}

static bool startStationConnection(const String& ssid, const String& password) {
  if (!sharingApActive || stationConnectPending) {
    return false;
  }
  if (!WiFi.mode(WIFI_AP_STA)) {
    wifiSetupStatus = WifiSetupStatus::Failed;
    screenMode = ScreenMode::WifiFailed;
    drawConnectionFailedStatus();
    return false;
  }

  ssid.toCharArray(pendingWifiSsid, sizeof(pendingWifiSsid));
  password.toCharArray(pendingWifiPassword, sizeof(pendingWifiPassword));
  stationConnectStartedAt = millis();
  stationConnectPending = true;
  wifiSetupStatus = WifiSetupStatus::Connecting;
  WiFi.persistent(false);
  WiFi.setSleep(false);
  WiFi.setAutoReconnect(true);
  if (password.length() == 0) {
    WiFi.begin(pendingWifiSsid);
  } else {
    WiFi.begin(pendingWifiSsid, pendingWifiPassword);
  }
  screenMode = ScreenMode::WifiConnecting;
  connectingDots = 3;
  connectingStatusUpdatedAt = millis();
  drawConnectingStatus();
  return true;
}

static bool savePendingWifiCredentials() {
  Preferences preferences;
  if (!preferences.begin("rj_wifi", false)) {
    return false;
  }

  int existingSlot = -1;
  uint8_t count = 0;
  for (uint8_t s = 0; s < MAX_WIFI_SLOTS; ++s) {
    char sKey[8];
    snprintf(sKey, sizeof(sKey), "ssid%u", s);
    if (preferences.isKey(sKey)) {
      String stored = preferences.getString(sKey, String());
      if (stored.equals(pendingWifiSsid)) {
        existingSlot = s;
      }
      clearSensitiveString(stored);
      count++;
    } else {
      break;
    }
  }

  uint8_t targetSlot = 0;
  if (existingSlot >= 0) {
    targetSlot = static_cast<uint8_t>(existingSlot);
  } else {
    if (count >= MAX_WIFI_SLOTS) {
      preferences.end();
      return false;
    }
    targetSlot = count;
  }

  char ssidKey[8];
  char passwordKey[12];
  snprintf(ssidKey, sizeof(ssidKey), "ssid%u",
    static_cast<unsigned int>(targetSlot));
  snprintf(passwordKey, sizeof(passwordKey), "password%u",
    static_cast<unsigned int>(targetSlot));

  const size_t ssidBytes =
    preferences.putString(ssidKey, pendingWifiSsid);
  const size_t passwordBytes =
    preferences.putString(passwordKey, pendingWifiPassword);
  String storedSsid = preferences.getString(ssidKey, String());
  String storedPassword = preferences.getString(passwordKey, String());
  const bool verified = ssidBytes > 0 &&
    (passwordBytes > 0 || pendingWifiPassword[0] == '\0') &&
    storedSsid.equals(pendingWifiSsid) &&
    storedPassword.equals(pendingWifiPassword);
  clearSensitiveString(storedSsid);
  clearSensitiveString(storedPassword);

  const bool saved = verified &&
    preferences.putUChar("active_slot", targetSlot) > 0 &&
    preferences.getUChar("active_slot", 0xFF) == targetSlot;

  if (saved) {
    removePreferenceKey(preferences, "configured");
    removePreferenceKey(preferences, "ssid");
    removePreferenceKey(preferences, "password");
  }

  preferences.end();
  return saved;
}

static bool connectToSavedSlot(uint8_t slot) {
  Preferences preferences;
  if (!preferences.begin("rj_wifi", true)) {
    Serial.println("Wi-Fi Preferences read failed");
    return false;
  }

  String ssid;
  String password;
  bool configured = false;
  if (slot < MAX_WIFI_SLOTS) {
    configured = readSavedSlotCredentials(preferences, slot, ssid, password);
  }
  if (!configured && preferences.getBool("configured", false)) {
    ssid = preferences.getString("ssid", String());
    password = preferences.getString("password", String());
    configured = isValidWifiCredentials(ssid, password);
  }
  preferences.end();

  bool started = false;
  if (configured && isValidWifiCredentials(ssid, password)) {
    WiFi.persistent(false);
    const wifi_mode_t mode = sharingApActive ? WIFI_AP_STA : WIFI_STA;
    if (WiFi.mode(mode)) {
      WiFi.setSleep(false);
      WiFi.setAutoReconnect(true);
      if (password.length() == 0) {
        WiFi.begin(ssid.c_str());
      } else {
        WiFi.begin(ssid.c_str(), password.c_str());
      }
      started = true;
      wifiStatusReconnectPending = started;
      wifiStatusReconnectStartedAt = millis();
      if (slot < MAX_WIFI_SLOTS) {
        Serial.printf("Connecting to Wi-Fi slot %u (%s)...\n",
          static_cast<unsigned int>(slot), ssid.c_str());
      } else {
        Serial.printf("Connecting to legacy Wi-Fi (%s)...\n", ssid.c_str());
      }
    } else {
      Serial.println("Wi-Fi station mode could not start");
    }
  } else {
    Serial.printf("Saved Wi-Fi credentials for slot %u are invalid or unconfigured\n",
      static_cast<unsigned int>(slot));
  }

  clearSensitiveString(ssid);
  clearSensitiveString(password);
  return started;
}

static void populateDirectFallbackCandidates() {
  Preferences preferences;
  if (!preferences.begin("rj_wifi", true)) {
    candidateCount = 0;
    candidateIndex = 0;
    return;
  }

  bool slotValid[MAX_WIFI_SLOTS] = {};
  for (uint8_t s = 0; s < MAX_WIFI_SLOTS; ++s) {
    String dummySsid, dummyPass;
    if (readSavedSlotCredentials(preferences, s, dummySsid, dummyPass)) {
      slotValid[s] = true;
    }
    clearSensitiveString(dummySsid);
    clearSensitiveString(dummyPass);
  }

  const uint8_t activeSlot = preferences.isKey("active_slot")
    ? preferences.getUChar("active_slot", 0xFF)
    : 0xFF;
  preferences.end();

  candidateCount = 0;
  if (activeSlot < MAX_WIFI_SLOTS && slotValid[activeSlot]) {
    candidateSlots[candidateCount++] = activeSlot;
    slotValid[activeSlot] = false;
  }
  for (uint8_t s = 0; s < MAX_WIFI_SLOTS; ++s) {
    if (slotValid[s]) {
      candidateSlots[candidateCount++] = s;
    }
  }
  candidateIndex = 0;
}

struct ScannedMatch {
  uint8_t slot;
  int32_t rssi;
};

static void populateCandidatesFromScan(int networkCount) {
  Preferences preferences;
  if (!preferences.begin("rj_wifi", true)) {
    populateDirectFallbackCandidates();
    return;
  }

  String savedSsids[MAX_WIFI_SLOTS];
  bool slotValid[MAX_WIFI_SLOTS] = {};
  uint8_t totalSaved = 0;

  for (uint8_t s = 0; s < MAX_WIFI_SLOTS; ++s) {
    String dummyPass;
    if (readSavedSlotCredentials(preferences, s, savedSsids[s], dummyPass)) {
      slotValid[s] = true;
      totalSaved++;
    }
    clearSensitiveString(dummyPass);
  }

  const uint8_t activeSlot = preferences.isKey("active_slot")
    ? preferences.getUChar("active_slot", 0xFF)
    : 0xFF;
  preferences.end();

  if (totalSaved == 0) {
    candidateCount = 0;
    candidateIndex = 0;
    return;
  }

  ScannedMatch matches[MAX_WIFI_SLOTS];
  uint8_t matchCount = 0;
  bool slotMatched[MAX_WIFI_SLOTS] = {};

  for (int i = 0; i < networkCount; ++i) {
    String scanSsid = WiFi.SSID(i);
    int32_t scanRssi = WiFi.RSSI(i);

    for (uint8_t s = 0; s < MAX_WIFI_SLOTS; ++s) {
      if (slotValid[s] && scanSsid.equals(savedSsids[s])) {
        if (!slotMatched[s]) {
          matches[matchCount].slot = s;
          matches[matchCount].rssi = scanRssi;
          slotMatched[s] = true;
          matchCount++;
        } else {
          for (uint8_t m = 0; m < matchCount; ++m) {
            if (matches[m].slot == s && scanRssi > matches[m].rssi) {
              matches[m].rssi = scanRssi;
              break;
            }
          }
        }
      }
    }
    clearSensitiveString(scanSsid);
  }

  for (uint8_t i = 0; i < matchCount; ++i) {
    for (uint8_t j = i + 1; j < matchCount; ++j) {
      if (matches[j].rssi > matches[i].rssi) {
        ScannedMatch tmp = matches[i];
        matches[i] = matches[j];
        matches[j] = tmp;
      }
    }
  }

  candidateCount = 0;
  for (uint8_t i = 0; i < matchCount; ++i) {
    candidateSlots[candidateCount++] = matches[i].slot;
  }

  if (activeSlot < MAX_WIFI_SLOTS && slotValid[activeSlot] && !slotMatched[activeSlot]) {
    candidateSlots[candidateCount++] = activeSlot;
    slotMatched[activeSlot] = true;
  }
  for (uint8_t s = 0; s < MAX_WIFI_SLOTS; ++s) {
    if (slotValid[s] && !slotMatched[s]) {
      candidateSlots[candidateCount++] = s;
      slotMatched[s] = true;
    }
  }

  candidateIndex = 0;
  for (uint8_t s = 0; s < MAX_WIFI_SLOTS; ++s) {
    clearSensitiveString(savedSsids[s]);
  }
}

static bool startSavedWiFiConnection() {
  populateDirectFallbackCandidates();
  if (candidateCount > 0) {
    candidateIndex = 0;
    uint8_t slot = candidateSlots[candidateIndex++];
    currentAttemptSlot = slot;
    autoReconnectFailCount = 1;
    return connectToSavedSlot(slot);
  }
  return connectToSavedSlot(0xFF);
}

static bool attemptWifiReconnect(bool forceSaved) {
  bool started = false;
  const String currentSsid = WiFi.SSID();
  const wifi_mode_t mode = sharingApActive ? WIFI_AP_STA : WIFI_STA;
  if (!forceSaved && currentSsid.length() > 0 && WiFi.mode(mode)) {
    WiFi.setSleep(false);
    started = WiFi.reconnect();
  }
  if (!started) {
    started = connectToSavedSlot(currentAttemptSlot);
  }

  wifiStatusReconnectPending = started;
  if (started) {
    wifiStatusReconnectStartedAt = millis();
  }
  return started;
}

static void startManualWifiReconnect() {
  if (stationConnectPending || wifiStatusReconnectPending) {
    drawWifiStatusScreen();
    return;
  }

  if (WiFi.status() == WL_CONNECTED) {
    drawWifiStatusScreen();
    return;
  }

  populateDirectFallbackCandidates();
  if (candidateCount > 0) {
    candidateIndex = 0;
    uint8_t slot = candidateSlots[candidateIndex++];
    currentAttemptSlot = slot;
    connectToSavedSlot(slot);
  } else {
    attemptWifiReconnect(false);
  }
  drawWifiStatusScreen();
}

static void processStationReconnect() {
  static uint8_t lastVerifiedActiveSlot = 0xFF;

  if (WiFi.status() == WL_CONNECTED) {
    lastAutoReconnectAttemptAt = 0;
    autoReconnectFailCount = 0;
    candidateCount = 0;
    candidateIndex = 0;
    if (autoScanActive) {
      WiFi.scanDelete();
      autoScanActive = false;
    }
    if (currentAttemptSlot < MAX_WIFI_SLOTS &&
        lastVerifiedActiveSlot != currentAttemptSlot) {
      Preferences prefs;
      if (prefs.begin("rj_wifi", false)) {
        if (prefs.getUChar("active_slot", 0xFF) != currentAttemptSlot) {
          prefs.putUChar("active_slot", currentAttemptSlot);
        }
        prefs.end();
        lastVerifiedActiveSlot = currentAttemptSlot;
      }
    }
    return;
  }

  lastVerifiedActiveSlot = 0xFF;

  if (stationConnectPending || wifiStatusReconnectPending ||
      enrollmentState == EnrollmentState::InProgress || webScanRunning) {
    return;
  }

  const uint32_t now = millis();

  if (autoScanActive) {
    int16_t scanRes = WiFi.scanComplete();
    if (scanRes == WIFI_SCAN_RUNNING) {
      if ((uint32_t)(now - autoScanStartedAt) >= WIFI_SCAN_TIMEOUT_MS) {
        WiFi.scanDelete();
        autoScanActive = false;
        populateDirectFallbackCandidates();
      } else {
        return;
      }
    } else if (scanRes == WIFI_SCAN_FAILED) {
      WiFi.scanDelete();
      autoScanActive = false;
      populateDirectFallbackCandidates();
    } else {
      populateCandidatesFromScan(scanRes);
      WiFi.scanDelete();
      autoScanActive = false;
    }

    if (candidateCount > 0 && candidateIndex < candidateCount) {
      const uint8_t slot = candidateSlots[candidateIndex++];
      currentAttemptSlot = slot;
      connectToSavedSlot(slot);
    } else {
      candidateCount = 0;
      candidateIndex = 0;
      lastAutoReconnectAttemptAt = now;
    }
    return;
  }

  if (candidateCount > 0) {
    if (candidateIndex < candidateCount) {
      const uint8_t slot = candidateSlots[candidateIndex++];
      currentAttemptSlot = slot;
      connectToSavedSlot(slot);
      return;
    }
    candidateCount = 0;
    candidateIndex = 0;
    lastAutoReconnectAttemptAt = now;
    return;
  }

  if (lastAutoReconnectAttemptAt != 0 &&
      (uint32_t)(now - lastAutoReconnectAttemptAt) < WIFI_RECONNECT_INTERVAL_MS) {
    return;
  }

  lastAutoReconnectAttemptAt = now;

  Preferences preferences;
  if (!preferences.begin("rj_wifi", true)) {
    return;
  }
  bool hasAny = false;
  for (uint8_t s = 0; s < MAX_WIFI_SLOTS; ++s) {
    String dummySsid, dummyPass;
    if (readSavedSlotCredentials(preferences, s, dummySsid, dummyPass)) {
      hasAny = true;
      clearSensitiveString(dummySsid);
      clearSensitiveString(dummyPass);
      break;
    }
    clearSensitiveString(dummySsid);
    clearSensitiveString(dummyPass);
  }
  if (!hasAny && preferences.getBool("configured", false)) {
    hasAny = true;
  }
  preferences.end();

  if (!hasAny) {
    return;
  }

  int16_t scanStart = WiFi.scanNetworks(true, true);
  if (scanStart == WIFI_SCAN_FAILED) {
    populateDirectFallbackCandidates();
    if (candidateCount > 0 && candidateIndex < candidateCount) {
      const uint8_t slot = candidateSlots[candidateIndex++];
      currentAttemptSlot = slot;
      connectToSavedSlot(slot);
    } else {
      candidateCount = 0;
      candidateIndex = 0;
      lastAutoReconnectAttemptAt = now;
    }
  } else {
    autoScanActive = true;
    autoScanStartedAt = now;
  }
}

static void updateWifiStatusScreen() {
  const uint32_t now = millis();
  if (wifiStatusReconnectPending) {
    if (WiFi.status() == WL_CONNECTED) {
      wifiStatusReconnectPending = false;
      candidateCount = 0;
      candidateIndex = 0;
      if (screenMode == ScreenMode::Sharing) {
        drawSharingScreen();
      }
    } else if ((uint32_t)(now - wifiStatusReconnectStartedAt) >=
               WIFI_CONNECT_TIMEOUT_MS) {
      wifiStatusReconnectPending = false;
      if (screenMode == ScreenMode::Sharing) {
        drawSharingScreen();
      }
    }
  }

  if (screenMode == ScreenMode::WifiStatus &&
      (uint32_t)(now - wifiStatusRefreshAt) >= WIFI_STATUS_REFRESH_MS) {
    drawWifiStatusScreen();
  }
}

static void failStationConnection(WifiSetupStatus status) {
  WiFi.setAutoReconnect(false);
  WiFi.disconnect(false, true);
  stationConnectPending = false;
  clearPendingWifiCredentials();
  wifiSetupStatus = status;
  if (status == WifiSetupStatus::SaveFailed) {
    Serial.println("Wi-Fi credential save failed");
  } else {
    Serial.println("Wi-Fi connection failed");
  }
  if (sharingApActive) {
    screenMode = ScreenMode::Sharing;
    drawSharingScreen();
  } else {
    screenMode = ScreenMode::WifiFailed;
    drawConnectionFailedStatus();
  }
}

static void processStationConnection() {
  if (!stationConnectPending) return;

  const IPAddress noAddress(0, 0, 0, 0);
  if (WiFi.status() == WL_CONNECTED && WiFi.localIP() != noAddress) {
    if (!savePendingWifiCredentials()) {
      failStationConnection(WifiSetupStatus::SaveFailed);
      return;
    }

    stationConnectPending = false;
    clearPendingWifiCredentials();
    videoSyncInitialPending = true;
    displaySyncInitialPending = true;
    wifiSetupStatus = WifiSetupStatus::Ready;
    if (screenMode == ScreenMode::WifiConnecting || sharingApActive) {
      screenMode = ScreenMode::Sharing;
      drawSharingScreen();
    }
    Serial.println("Wi-Fi connected and credentials saved");
    return;
  }

  if ((uint32_t)(millis() - stationConnectStartedAt) >=
      WIFI_CONNECT_TIMEOUT_MS) {
    failStationConnection(WifiSetupStatus::Failed);
  }
}

// HttpsDiagnostic removed

static void executeHeartbeat() {
  String token;
  if (!readStoredDeviceToken(token)) {
    clearSensitiveString(token);
    return;
  }

  if (WiFi.status() != WL_CONNECTED) {
    clearSensitiveString(token);
    return;
  }

  time_t synchronizedTime = 0;
  if (!waitForNtpSyncIfNeeded(&synchronizedTime, HTTPS_DIAGNOSTIC_TIME_SYNC_TIMEOUT_MS)) {
    Serial.println("HB: SNTP time sync failed; cannot validate TLS certificate");
    clearSensitiveString(token);
    return;
  }

  NetworkClientSecure secureClient;
  secureClient.useBuiltinCACertBundle();
  secureClient.setHandshakeTimeout(10);

  HTTPClient http;
  http.setConnectTimeout(10000);
  http.setTimeout(10000);
  http.setFollowRedirects(HTTPC_DISABLE_FOLLOW_REDIRECTS);

  if (!http.begin(secureClient, SUPABASE_ROOT_URL "functions/v1/device-heartbeat")) {
    Serial.println("HB: could not initialize HTTPS connection");
    clearSensitiveString(token);
    http.end();
    secureClient.stop();
    return;
  }

  String authHeader = String("Bearer ") + token;
  http.addHeader("Authorization", authHeader);
  clearSensitiveString(authHeader);
  http.addHeader("Content-Type", "application/json");

  const char* heartbeatPayload = "{}";
  int httpStatus = http.POST(reinterpret_cast<uint8_t*>(const_cast<char*>(heartbeatPayload)), strlen(heartbeatPayload));

  if (httpStatus <= 0) {
    char tlsErrBuf[64] = {};
    const int tlsErrCode = secureClient.lastError(tlsErrBuf, sizeof(tlsErrBuf));
    tlsErrBuf[sizeof(tlsErrBuf) - 1] = '\0';
    if (tlsErrCode != 0 && tlsErrBuf[0] != '\0') {
      Serial.printf("HB: attempt 1 net/TLS error (code %d: %s, TLS: %d %s), retrying in 1s...\n",
                    httpStatus, http.errorToString(httpStatus).c_str(), tlsErrCode, tlsErrBuf);
    } else {
      Serial.printf("HB: attempt 1 net/TLS error (code %d: %s), retrying in 1s...\n",
                    httpStatus, http.errorToString(httpStatus).c_str());
    }

    http.end();
    secureClient.stop();

    vTaskDelay(pdMS_TO_TICKS(1000));

    secureClient.useBuiltinCACertBundle();
    secureClient.setHandshakeTimeout(10);
    http.setConnectTimeout(10000);
    http.setTimeout(10000);
    http.setFollowRedirects(HTTPC_DISABLE_FOLLOW_REDIRECTS);

    if (http.begin(secureClient, SUPABASE_ROOT_URL "functions/v1/device-heartbeat")) {
      String retryAuthHeader = String("Bearer ") + token;
      http.addHeader("Authorization", retryAuthHeader);
      clearSensitiveString(retryAuthHeader);
      http.addHeader("Content-Type", "application/json");

      httpStatus = http.POST(reinterpret_cast<uint8_t*>(const_cast<char*>(heartbeatPayload)), strlen(heartbeatPayload));
      if (httpStatus <= 0) {
        tlsErrBuf[0] = '\0';
        const int retryTlsErr = secureClient.lastError(tlsErrBuf, sizeof(tlsErrBuf));
        tlsErrBuf[sizeof(tlsErrBuf) - 1] = '\0';
        if (retryTlsErr != 0 && tlsErrBuf[0] != '\0') {
          Serial.printf("HB: retry network or TLS error (code %d: %s, TLS: %d %s)\n",
                        httpStatus, http.errorToString(httpStatus).c_str(), retryTlsErr, tlsErrBuf);
        } else {
          Serial.printf("HB: retry network or TLS error (code %d: %s)\n",
                        httpStatus, http.errorToString(httpStatus).c_str());
        }
      }
    } else {
      Serial.println("HB: retry could not initialize HTTPS connection");
    }
  }

  clearSensitiveString(token);

  if (httpStatus == 200) {
    Serial.println("HB: success (HTTP 200)");
  } else if (httpStatus > 0) {
    Serial.printf("HB: server returned HTTP %d\n", httpStatus);
  }

  if (httpStatus > 0) {
    String responseBody = http.getString();
    clearSensitiveString(responseBody);
  }

  http.end();
  secureClient.stop();
}

static void executeTlsContextDiagnostic(const char* callerContext) {
  const char* taskName = pcTaskGetName(nullptr);
  const uint32_t nowMs = millis();
  const uint32_t freeHeap = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
  const uint32_t largestBlock = heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
  const UBaseType_t stackHwm = uxTaskGetStackHighWaterMark(nullptr);

  Serial.printf("[TLS-DIAG] [%s] Starting probe on task '%s' at %lu ms\n",
                callerContext, taskName ? taskName : "unknown", (unsigned long)nowMs);
  Serial.printf("[TLS-DIAG] [%s] Pre-connect: FreeHeap=%u, LargestBlock=%u, StackHWM=%u bytes\n",
                callerContext, (unsigned int)freeHeap, (unsigned int)largestBlock, (unsigned int)stackHwm);

  NetworkClientSecure secureClient;
  secureClient.useBuiltinCACertBundle();
  secureClient.setHandshakeTimeout(10);

  HTTPClient http;
  http.setConnectTimeout(10000);
  http.setTimeout(10000);
  http.setFollowRedirects(HTTPC_DISABLE_FOLLOW_REDIRECTS);

  const uint32_t startMs = millis();
  if (!http.begin(secureClient, SUPABASE_ROOT_URL "auth/v1/health")) {
    Serial.printf("[TLS-DIAG] [%s] HTTP begin failed\n", callerContext);
    http.end();
    secureClient.stop();
    return;
  }

  int httpStatus = http.GET();
  const uint32_t elapsedMs = millis() - startMs;

  char tlsErrBuf[64] = {};
  int tlsErrCode = 0;
  if (httpStatus <= 0) {
    tlsErrCode = secureClient.lastError(tlsErrBuf, sizeof(tlsErrBuf));
    tlsErrBuf[sizeof(tlsErrBuf) - 1] = '\0';
  }

  bool handshakeCompleted = (httpStatus > 0);
  const uint32_t postFreeHeap = heap_caps_get_free_size(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
  const uint32_t postLargestBlock = heap_caps_get_largest_free_block(MALLOC_CAP_INTERNAL | MALLOC_CAP_8BIT);
  const UBaseType_t postStackHwm = uxTaskGetStackHighWaterMark(nullptr);

  Serial.printf("[TLS-DIAG] [%s] Probe finished in %u ms: httpStatus=%d, handshakeOk=%s, tlsErr=%d (%s)\n",
                callerContext, (unsigned int)elapsedMs, httpStatus,
                handshakeCompleted ? "true" : "false", tlsErrCode, tlsErrBuf[0] ? tlsErrBuf : "none");
  Serial.printf("[TLS-DIAG] [%s] Post-connect: FreeHeap=%u, LargestBlock=%u, StackHWM=%u bytes\n",
                callerContext, (unsigned int)postFreeHeap, (unsigned int)postLargestBlock, (unsigned int)postStackHwm);

  http.end();
  secureClient.stop();
}

static void runHeartbeatTask(void*) {
  static uint8_t heartbeatDiagRuns = 0;
  if (heartbeatDiagRuns < 2) {
    heartbeatDiagRuns++;
    executeTlsContextDiagnostic("rj_heartbeat");
  }

  executeHeartbeat();

  taskENTER_CRITICAL(&heartbeatMux);
  heartbeatTaskRunning = false;
  taskEXIT_CRITICAL(&heartbeatMux);

  vTaskDelete(nullptr);
}

static void processHeartbeat() {
  const uint32_t now = millis();

  if (lastHeartbeatAttemptAt != 0 &&
      (uint32_t)(now - lastHeartbeatAttemptAt) < HEARTBEAT_INTERVAL_MS) {
    return;
  }

  if (WiFi.status() != WL_CONNECTED) {
    return;
  }

  if (!isDeviceRegistered()) {
    return;
  }

  taskENTER_CRITICAL(&heartbeatMux);
  if (heartbeatTaskRunning || cloudSyncInProgress) {
    taskEXIT_CRITICAL(&heartbeatMux);
    lastHeartbeatAttemptAt = now;
    return;
  }
  heartbeatTaskRunning = true;
  taskEXIT_CRITICAL(&heartbeatMux);

  lastHeartbeatAttemptAt = now;

  if (xTaskCreate(
        runHeartbeatTask,
        "rj_heartbeat",
        8192,
        nullptr,
        1,
        nullptr
      ) != pdPASS) {
    taskENTER_CRITICAL(&heartbeatMux);
    heartbeatTaskRunning = false;
    taskEXIT_CRITICAL(&heartbeatMux);
    Serial.println("HB: could not start worker task");
  }
}

static TouchEvent updateTouch() {
  TouchEvent event = TouchEvent::None;
  const uint32_t now = millis();
  const bool raw = (digitalRead(TOUCH_PIN) == HIGH);

  if (raw != lastRawTouch) {
    lastRawTouch = raw;
    rawChangeAt = now;
  }

  if ((uint32_t)(now - rawChangeAt) >= TOUCH_DEBOUNCE_MS &&
      raw != stableTouch) {
    stableTouch = raw;

    if (stableTouch) {
      touchPressedAt = now;
      touchLongPressHandled = false;
    } else if (!touchLongPressHandled) {
      touchLongPressHandled = true;
      event = TouchEvent::ShortPress;
    }
  }

  if (stableTouch && !touchLongPressHandled &&
      (uint32_t)(now - touchPressedAt) >= TOUCH_LONG_PRESS_MS) {
    touchLongPressHandled = true;
    event = TouchEvent::LongPress;
  }

  return event;
}

// =============================================================================
// GPS & Microphone Hardware Integration (Optimized Integer / Burst)
// =============================================================================

static bool gpsFixValid = false;
static int16_t gpsLatDeg = 0;
static uint32_t gpsLatFrac = 0;
static char gpsLatDir = 'N';
static int16_t gpsLonDeg = 0;
static uint32_t gpsLonFrac = 0;
static char gpsLonDir = 'E';
static int gpsSatellites = 0;
static char gpsAltStr[8] = "--";
static uint32_t gpsLastFixTimestamp = 0;

static bool gpsTimestampValid = false;
static char gpsIsoTimestamp[21] = {};
static uint32_t lastGpsRecordTime = 0;
static char lastLoggedMinute[17] = {};
static const char GPS_HISTORY_FILE[] = "/gps_history.csv";

static char gpsNmeaBuf[84];
static uint8_t gpsNmeaIdx = 0;

static inline bool isGpsDigits(const char* str, size_t n) {
  if (!str) return false;
  for (size_t i = 0; i < n; i++) {
    if (str[i] < '0' || str[i] > '9') return false;
  }
  return true;
}

static bool getGpsField(const char* s, int idx, char* out, size_t maxLen) {
  int cur = 0;
  const char* p = s;
  if (*p == '$') p++;
  while (*p && cur < idx) {
    if (*p == ',' || *p == '*') cur++;
    p++;
  }
  if (cur != idx || !*p || *p == '*') {
    out[0] = '\0';
    return false;
  }
  size_t i = 0;
  while (*p && *p != ',' && *p != '*' && *p != '\r' && *p != '\n' && (i < maxLen - 1)) {
    out[i++] = *p++;
  }
  out[i] = '\0';
  return (i > 0);
}

static bool parseGpsCoordInt(const char* str, int16_t* outDeg, uint32_t* outFrac) {
  if (!str || !*str) return false;
  const char* dot = strchr(str, '.');
  if (!dot || (dot - str < 3)) return false;
  const char* minStart = dot - 2;
  int16_t deg = 0;
  for (const char* p = str; p < minStart; p++) {
    if (*p >= '0' && *p <= '9') deg = (deg * 10) + (*p - '0');
  }
  uint32_t minVal = (minStart[0] - '0') * 10 + (minStart[1] - '0');
  uint32_t fracVal = 0;
  int mult = 1000;
  for (const char* p = dot + 1; *p >= '0' && *p <= '9' && mult > 0; p++) {
    fracVal += (*p - '0') * mult;
    mult /= 10;
  }
  *outDeg = deg;
  *outFrac = ((minVal * 10000) + fracVal) / 6;
  return true;
}

static void parseNmeaSentence(const char* sentence) {
  if (sentence[0] != '$') return;
  const char* star = strchr(sentence, '*');
  if (!star) return;

  uint8_t calc = 0;
  for (const char* p = sentence + 1; p < star; p++) {
    calc ^= (uint8_t)(*p);
  }
  char hexStr[3] = { star[1], star[2], '\0' };
  if ((uint8_t)strtol(hexStr, nullptr, 16) != calc) return;

  char type[8];
  if (!getGpsField(sentence, 0, type, sizeof(type))) return;

  if (strstr(type, "GGA") != nullptr) {
    char fixStr[4], satsStr[6], latStr[12], latDirStr[3], lonStr[12], lonDirStr[3];
    getGpsField(sentence, 2, latStr, sizeof(latStr));
    getGpsField(sentence, 3, latDirStr, sizeof(latDirStr));
    getGpsField(sentence, 4, lonStr, sizeof(lonStr));
    getGpsField(sentence, 5, lonDirStr, sizeof(lonDirStr));
    getGpsField(sentence, 6, fixStr, sizeof(fixStr));
    getGpsField(sentence, 7, satsStr, sizeof(satsStr));
    getGpsField(sentence, 9, gpsAltStr, sizeof(gpsAltStr));

    int fixQuality = atoi(fixStr);
    gpsSatellites = atoi(satsStr);

    if (fixQuality > 0 && latStr[0] != '\0' && lonStr[0] != '\0') {
      parseGpsCoordInt(latStr, &gpsLatDeg, &gpsLatFrac);
      gpsLatDir = (latDirStr[0] == 'S') ? 'S' : 'N';
      parseGpsCoordInt(lonStr, &gpsLonDeg, &gpsLonFrac);
      gpsLonDir = (lonDirStr[0] == 'W') ? 'W' : 'E';
      gpsFixValid = true;
      gpsLastFixTimestamp = millis();
    } else if (millis() - gpsLastFixTimestamp > 3000) {
      gpsFixValid = false;
      gpsTimestampValid = false;
    }
  } else if (strstr(type, "RMC") != nullptr) {
    char timeStr[12], statusStr[4], latStr[12], latDirStr[3], lonStr[12], lonDirStr[3], dateStr[8];
    getGpsField(sentence, 1, timeStr, sizeof(timeStr));
    getGpsField(sentence, 2, statusStr, sizeof(statusStr));
    getGpsField(sentence, 3, latStr, sizeof(latStr));
    getGpsField(sentence, 4, latDirStr, sizeof(latDirStr));
    getGpsField(sentence, 5, lonStr, sizeof(lonStr));
    getGpsField(sentence, 6, lonDirStr, sizeof(lonDirStr));
    getGpsField(sentence, 9, dateStr, sizeof(dateStr));

    if (statusStr[0] == 'A') {
      gpsFixValid = true;
      gpsLastFixTimestamp = millis();
      if (latStr[0] != '\0' && lonStr[0] != '\0') {
        parseGpsCoordInt(latStr, &gpsLatDeg, &gpsLatFrac);
        gpsLatDir = (latDirStr[0] == 'S') ? 'S' : 'N';
        parseGpsCoordInt(lonStr, &gpsLonDeg, &gpsLonFrac);
        gpsLonDir = (lonDirStr[0] == 'W') ? 'W' : 'E';
      }
      if (isGpsDigits(dateStr, 6) && isGpsDigits(timeStr, 6)) {
        snprintf(gpsIsoTimestamp, sizeof(gpsIsoTimestamp),
                 "20%c%c-%c%c-%c%cT%c%c:%c%c:%c%cZ",
                 dateStr[4], dateStr[5],
                 dateStr[2], dateStr[3],
                 dateStr[0], dateStr[1],
                 timeStr[0], timeStr[1],
                 timeStr[2], timeStr[3],
                 timeStr[4], timeStr[5]);
        gpsTimestampValid = true;
      }
    } else if (statusStr[0] == 'V') {
      gpsFixValid = false;
      gpsTimestampValid = false;
    }
  }
}

static void processGPS() {
  while (Serial2.available() > 0) {
    char c = (char)Serial2.read();
    if (c == '$') {
      gpsNmeaIdx = 0;
      gpsNmeaBuf[gpsNmeaIdx++] = c;
    } else if (gpsNmeaIdx > 0) {
      if (c == '\r' || c == '\n') {
        gpsNmeaBuf[gpsNmeaIdx] = '\0';
        if (gpsNmeaIdx > 6) {
          parseNmeaSentence(gpsNmeaBuf);
        }
        gpsNmeaIdx = 0;
      } else if (gpsNmeaIdx < sizeof(gpsNmeaBuf) - 1) {
        gpsNmeaBuf[gpsNmeaIdx++] = c;
      } else {
        gpsNmeaIdx = 0;
      }
    }
  }

  if (gpsFixValid && (millis() - gpsLastFixTimestamp > 3000)) {
    gpsFixValid = false;
    gpsTimestampValid = false;
  }
}

static void drawLocationScreen() {
  oled.clearBuffer();
  oled.setFont(u8g2_font_6x12_tf);
  oled.drawStr(4, 12, "GPS Location");

  oled.setFont(u8g2_font_5x8_tf);
  char buf[32];
  if (gpsFixValid) {
    snprintf(buf, sizeof(buf), "Fix: YES  Sats: %d", gpsSatellites);
    oled.drawStr(4, 24, buf);
    snprintf(buf, sizeof(buf), "Lat: %d.%05u %c", gpsLatDeg, gpsLatFrac, gpsLatDir);
    oled.drawStr(4, 35, buf);
    snprintf(buf, sizeof(buf), "Lon: %d.%05u %c", gpsLonDeg, gpsLonFrac, gpsLonDir);
    oled.drawStr(4, 46, buf);
    snprintf(buf, sizeof(buf), "Alt: %sm", gpsAltStr[0] ? gpsAltStr : "0");
    oled.drawStr(4, 57, buf);
  } else {
    oled.drawStr(4, 25, "Status: SEARCHING...");
    snprintf(buf, sizeof(buf), "Sats tracked: %d", gpsSatellites);
    oled.drawStr(4, 37, buf);
    oled.drawStr(4, 49, "No fix available");
    oled.drawStr(4, 61, "Tap to exit");
  }
  sendFullOledBuffer();
}

static SemaphoreHandle_t sdMutex = nullptr;

static inline bool takeSdLock(TickType_t waitTicks = portMAX_DELAY) {
  if (sdMutex == nullptr) return true;
  return (xSemaphoreTakeRecursive(sdMutex, waitTicks) == pdTRUE);
}

static inline void releaseSdLock() {
  if (sdMutex != nullptr) {
    xSemaphoreGiveRecursive(sdMutex);
  }
}

static constexpr uint32_t AUDIO_SAMPLE_RATE = 8000;
static constexpr uint16_t STREAM_BUFFER_SAMPLES = 8192; // 16384 bytes = 1024 ms (~1.0s)

enum class AudioType : uint8_t {
  None,
  Talk
};

static int16_t streamBuffer[STREAM_BUFFER_SAMPLES];
static volatile uint16_t streamHead = 0;
static volatile uint16_t streamTail = 0;
static volatile uint32_t streamOverflowCount = 0;

static volatile bool audioRecordingActive = false;
static volatile AudioType audioRecordingType = AudioType::None;
static volatile bool talkRecordingActive = false;
static portMUX_TYPE audioMux = portMUX_INITIALIZER_UNLOCKED;

static volatile int32_t dcBiasFixed = 1445 << 8;
static volatile uint16_t audioLastEnergy = 0;
static uint32_t audioEnergySum = 0;
static uint16_t audioWindowSamples = 0;

static uint32_t talkRecordingStartedAt = 0;
static uint32_t lastTalkUpdate = 0;
static uint32_t totalPcmBytesWritten = 0;
static uint8_t sdConsecutiveFailures = 0;

static File activeAudioFile;
static char audioFilePath[80] = {};

static bool isAudioRecordingOrFileActive() {
  if (audioRecordingActive || talkRecordingActive) {
    return true;
  }
  if (takeSdLock(pdMS_TO_TICKS(50))) {
    bool hasActiveFile = (bool)activeAudioFile;
    releaseSdLock();
    return hasActiveFile;
  }
  return true;
}

// -------------------------------------------------------------
// Audio Recording Persistent Boot Counter & Sequence Management
// -------------------------------------------------------------
static uint32_t g_bootCount = 0;
static uint32_t g_bootAudioSeq = 0;
static bool g_bootCounterValid = false;

static bool incrementBootCounter(uint32_t& outCount) {
  Preferences prefs;
  if (!prefs.begin("rj_audio", false)) {
    Serial.println("[AUDIO] Failed to open NVS namespace rj_audio");
    return false;
  }
  uint32_t count = prefs.getUInt("boot_count", 0);
  count++;
  if (count == 0) {
    count = 1; // Guard against 32-bit overflow
  }
  size_t written = prefs.putUInt("boot_count", count);
  prefs.end();
  if (written == 0) {
    Serial.println("[AUDIO] Failed to write boot_count to NVS");
    return false;
  }
  outCount = count;
  return true;
}

static void initBootCounter() {
  if (incrementBootCounter(g_bootCount)) {
    g_bootCounterValid = true;
    g_bootAudioSeq = 0;
    Serial.printf("[AUDIO] Persistent boot counter initialized: %lu\n", (unsigned long)g_bootCount);
  } else {
    g_bootCounterValid = false;
    Serial.println("[AUDIO] ERROR: Failed to initialize persistent boot counter. New recordings disabled.");
  }
}

static esp_timer_handle_t audioTimerHandle = nullptr;

static uint16_t micPeakToPeak = 0;
static uint16_t micAvg = 1445;

static void IRAM_ATTR audioSampleTimerCallback(void* arg) {
  int raw = adc1_get_raw(ADC1_CHANNEL_6);
  if (raw < 0) return;

  // Dynamic DC bias tracking (exponential moving average in 24.8 fixed point)
  // Time constant: ~128 samples (16 ms)
  dcBiasFixed += ((((int32_t)raw) << 8) - dcBiasFixed) >> 7;
  int32_t acVal = (int32_t)raw - (dcBiasFixed >> 8);

  // Energy tracking across sliding 50ms window (400 samples at 8 kHz)
  // Average absolute deviation from DC baseline eliminates susceptibility to single-sample impulse spikes
  uint32_t absDev = (acVal >= 0) ? static_cast<uint32_t>(acVal) : static_cast<uint32_t>(-acVal);
  audioEnergySum += absDev;
  audioWindowSamples++;
  if (audioWindowSamples >= 400) {
    uint16_t windowEnergy = static_cast<uint16_t>(audioEnergySum / 400);
    audioEnergySum = 0;
    audioWindowSamples = 0;

    portENTER_CRITICAL(&audioMux);
    audioLastEnergy = windowEnergy;
    portEXIT_CRITICAL(&audioMux);
  }

  // Safe scaling and signed 16-bit saturation clamp
  // 12x gain preserves speech volume without integer overflow
  int32_t scaled = acVal * 12;
  if (scaled > 32767) scaled = 32767;
  else if (scaled < -32768) scaled = -32768;
  int16_t pcmSample = static_cast<int16_t>(scaled);

  portENTER_CRITICAL(&audioMux);
  if (audioRecordingActive) {
    uint16_t nextHead = (streamHead + 1) % STREAM_BUFFER_SAMPLES;
    if (nextHead != streamTail) {
      streamBuffer[streamHead] = pcmSample;
      streamHead = nextHead;
    } else {
      streamOverflowCount++;
    }
  }
  portEXIT_CRITICAL(&audioMux);
}

static void writeWavHeader(File& f) {
  uint8_t header[44];
  header[0] = 'R'; header[1] = 'I'; header[2] = 'F'; header[3] = 'F';
  uint32_t fileSizeMinus8 = 36;
  memcpy(&header[4], &fileSizeMinus8, 4);
  header[8] = 'W'; header[9] = 'A'; header[10] = 'V'; header[11] = 'E';
  header[12] = 'f'; header[13] = 'm'; header[14] = 't'; header[15] = ' ';
  uint32_t subchunk1Size = 16;
  memcpy(&header[16], &subchunk1Size, 4);
  uint16_t audioFormat = 1; // PCM
  memcpy(&header[20], &audioFormat, 2);
  uint16_t numChannels = 1; // Mono
  memcpy(&header[22], &numChannels, 2);
  uint32_t sampleRate = 8000;
  memcpy(&header[24], &sampleRate, 4);
  uint32_t byteRate = 8000 * 1 * 2; // 16000 bytes/sec
  memcpy(&header[28], &byteRate, 4);
  uint16_t blockAlign = 2; // 1 * 2
  memcpy(&header[32], &blockAlign, 2);
  uint16_t bitsPerSample = 16; // 16-bit
  memcpy(&header[34], &bitsPerSample, 2);
  header[36] = 'd'; header[37] = 'a'; header[38] = 't'; header[39] = 'a';
  uint32_t subchunk2Size = 0;
  memcpy(&header[40], &subchunk2Size, 4);

  f.write(header, 44);
}

static bool finalizeWavHeader(File& f, uint32_t pcmBytes) {
  if (!f) return false;
  uint32_t riffSize = pcmBytes + 36;
  if (!f.seek(4)) return false;
  if (f.write(reinterpret_cast<const uint8_t*>(&riffSize), 4) != 4) return false;
  if (!f.seek(40)) return false;
  if (f.write(reinterpret_cast<const uint8_t*>(&pcmBytes), 4) != 4) return false;
  f.flush();
  return true;
}

enum class AudioFinalizeResult : uint8_t {
  CompleteSuccess,
  DegradedPartialDrain,
  LockTimeout,
  WriteErrorNoHeader,
  NoData
};

static AudioFinalizeResult stopAudioFile(bool flushRemaining = true) {
  if (!activeAudioFile) {
    audioRecordingActive = false;
    return AudioFinalizeResult::NoData;
  }

  // Attempt to acquire SD mutex with a 1000ms timeout for finalization.
  // CRITICAL: If the lock cannot be obtained, NEVER call activeAudioFile.close(),
  // write(), seek(), or flush() without holding sdMutex.
  if (!takeSdLock(pdMS_TO_TICKS(1000))) {
    Serial.println("[AUDIO] ERROR: Failed to acquire SD lock for finalization. Skipped unlocked operations.");
    return AudioFinalizeResult::LockTimeout;
  }

  bool drainHadErrors = false;

  if (flushRemaining) {
    // Bound drain to the maximum possible capacity of the 8192-sample buffer (34 chunks max)
    // to prevent any possibility of an uncontrolled infinite loop.
    constexpr uint8_t MAX_DRAIN_CHUNKS = 34;
    uint8_t drainChunks = 0;

    while (drainChunks < MAX_DRAIN_CHUNKS) {
      portENTER_CRITICAL(&audioMux);
      uint16_t head = streamHead;
      uint16_t tail = streamTail;
      portEXIT_CRITICAL(&audioMux);

      if (head == tail) {
        break;
      }

      int16_t chunk[256];
      uint16_t count = 0;
      uint16_t readIndex = tail;
      while (readIndex != head && count < 256) {
        chunk[count++] = streamBuffer[readIndex];
        readIndex = (readIndex + 1) % STREAM_BUFFER_SAMPLES;
      }

      if (count > 0) {
        const size_t bytesToWrite = count * sizeof(int16_t);
        size_t written = activeAudioFile.write(reinterpret_cast<const uint8_t*>(chunk), bytesToWrite);
        if (written == bytesToWrite) {
          portENTER_CRITICAL(&audioMux);
          streamTail = readIndex;
          portEXIT_CRITICAL(&audioMux);
          totalPcmBytesWritten += written;
          drainChunks++;
        } else if (written > 0 && (written % sizeof(int16_t) == 0)) {
          uint16_t samplesWritten = static_cast<uint16_t>(written / sizeof(int16_t));
          portENTER_CRITICAL(&audioMux);
          streamTail = (tail + samplesWritten) % STREAM_BUFFER_SAMPLES;
          portEXIT_CRITICAL(&audioMux);
          totalPcmBytesWritten += written;
          drainHadErrors = true;
          break;
        } else {
          // Write failed (0 bytes) or odd unaligned byte count: stop flushing immediately
          drainHadErrors = true;
          break;
        }
      } else {
        break;
      }
    }

    portENTER_CRITICAL(&audioMux);
    if (streamHead != streamTail) {
      drainHadErrors = true;
    }
    portEXIT_CRITICAL(&audioMux);
  } else {
    drainHadErrors = true;
  }

  bool headerFinalized = false;
  if (totalPcmBytesWritten >= 2 && (totalPcmBytesWritten % sizeof(int16_t) == 0)) {
    headerFinalized = finalizeWavHeader(activeAudioFile, totalPcmBytesWritten);
  }
  activeAudioFile.close();
  releaseSdLock();

  if (headerFinalized) {
    Serial.printf("[AUDIO] File finalized: %s (%u bytes)\n", audioFilePath, (unsigned int)(totalPcmBytesWritten + 44));
    return drainHadErrors ? AudioFinalizeResult::DegradedPartialDrain : AudioFinalizeResult::CompleteSuccess;
  } else {
    Serial.printf("[AUDIO] File closed unfinalized: %s (%u bytes written)\n", audioFilePath, (unsigned int)totalPcmBytesWritten);
    return AudioFinalizeResult::WriteErrorNoHeader;
  }
}

static void drawTalkScreen() {
  oled.clearBuffer();
  oled.setFont(u8g2_font_6x12_tf);
  oled.drawStr(48, 12, "Talk");
  oled.drawHLine(0, 16, 128);

  if (!talkRecordingActive) {
    oled.setFont(u8g2_font_6x12_tf);
    oled.drawStr(18, 36, "Click to Speak");
    oled.setFont(u8g2_font_5x8_tf);
    oled.drawStr(8, 56, "Touch: Start | Hold: Exit");
  } else {
    oled.setFont(u8g2_font_6x12_tf);
    oled.drawStr(24, 34, "Recording...");
    oled.setFont(u8g2_font_5x8_tf);
    char buf[32];
    uint32_t elapsedSec = (millis() - talkRecordingStartedAt) / 1000;
    snprintf(buf, sizeof(buf), "Time: %02u:%02u / 10:00", (unsigned int)(elapsedSec / 60), (unsigned int)(elapsedSec % 60));
    oled.drawStr(14, 48, buf);
    oled.drawStr(8, 58, "Touch: Stop  | Hold: Save&Exit");
  }

  sendFullOledBuffer();
}

static void startTalkMode() {
  screenMode = ScreenMode::Talk;
  talkRecordingActive = false;
  drawTalkScreen();
}

static void startTalkRecording() {
  if (!sdCardMounted) {
    Serial.println("[TALK] Cannot record: SD card not mounted");
    return;
  }
  if (!g_bootCounterValid) {
    Serial.println("[TALK] Cannot record: persistent boot counter invalid");
    return;
  }

  if (!takeSdLock(pdMS_TO_TICKS(1000))) {
    Serial.println("[TALK] Could not obtain SD lock");
    return;
  }

  // Safely resolve any orphaned activeAudioFile from a previous timed-out session
  if (activeAudioFile) {
    Serial.printf("[TALK] Resolving orphaned audio file handle for: %s\n", audioFilePath);
    if (totalPcmBytesWritten >= 2 && (totalPcmBytesWritten % sizeof(int16_t) == 0)) {
      bool finalized = finalizeWavHeader(activeAudioFile, totalPcmBytesWritten);
      activeAudioFile.close();
      if (finalized) {
        Serial.printf("[TALK] Recovered and finalized previous unfinalized recording: %s (%u valid bytes PCM)\n",
                      audioFilePath, (unsigned int)totalPcmBytesWritten);
      } else {
        Serial.printf("[TALK] Closed previous unfinalized recording (header write failed): %s (%u bytes PCM)\n",
                      audioFilePath, (unsigned int)totalPcmBytesWritten);
      }
    } else {
      activeAudioFile.close();
      Serial.printf("[TALK] Closed empty/invalid previous audio file: %s (%u bytes written)\n",
                    audioFilePath, (unsigned int)totalPcmBytesWritten);
    }
    totalPcmBytesWritten = 0;

    if (activeAudioFile) {
      Serial.println("[TALK] ERROR: Failed to close orphaned audio file handle. Aborting new recording.");
      releaseSdLock();
      return;
    }
  }

  char filename[32];
  do {
    if (g_bootAudioSeq >= 999999) {
      uint32_t newBoot = 0;
      if (incrementBootCounter(newBoot)) {
        g_bootCount = newBoot;
        g_bootAudioSeq = 0;
        Serial.printf("[AUDIO] Boot sequence rollover: new boot count %lu\n", (unsigned long)g_bootCount);
      } else {
        Serial.println("[TALK] Sequence rollover failed to update NVS boot counter");
        releaseSdLock();
        return;
      }
    }
    g_bootAudioSeq++;
    snprintf(filename, sizeof(filename), "TALK_B%05lu_%06lu.wav", (unsigned long)g_bootCount, (unsigned long)g_bootAudioSeq);
    snprintf(audioFilePath, sizeof(audioFilePath), "/RJ_Audio/Talk/%s", filename);
  } while (SD.exists(audioFilePath));

  activeAudioFile = SD.open(audioFilePath, FILE_WRITE);
  if (!activeAudioFile) {
    releaseSdLock();
    Serial.printf("[TALK] Failed to open %s for write\n", audioFilePath);
    return;
  }

  writeWavHeader(activeAudioFile);
  audioRecordingType = AudioType::Talk;
  talkRecordingActive = true;
  releaseSdLock();

  totalPcmBytesWritten = 0;
  sdConsecutiveFailures = 0;
  talkRecordingStartedAt = millis();
  lastTalkUpdate = talkRecordingStartedAt;

  // Draw initial Talk recording screen BEFORE activating audio sampling.
  // Rendering the screen first prevents accumulating a ~1,600-sample backlog
  // in streamBuffer during the ~190ms I2C OLED transmission.
  drawTalkScreen();

  portENTER_CRITICAL(&audioMux);
  streamHead = 0;
  streamTail = 0;
  streamOverflowCount = 0;
  audioRecordingActive = true;
  portEXIT_CRITICAL(&audioMux);

  Serial.printf("[TALK] Recording started: %s\n", audioFilePath);
}

static void stopTalkRecording(bool isFailure) {
  if (!talkRecordingActive) return;

  Serial.println("[TALK] Stopping recording...");

  portENTER_CRITICAL(&audioMux);
  audioRecordingActive = false;
  audioRecordingType = AudioType::None;
  uint32_t overflowCount = streamOverflowCount;
  portEXIT_CRITICAL(&audioMux);
  talkRecordingActive = false;

  const AudioFinalizeResult result = stopAudioFile(!isFailure);

  if (result == AudioFinalizeResult::LockTimeout) {
    Serial.printf("[TALK] Recording finalization FAILED (SD lock timeout): %s (%u bytes unfinalized, %lu dropped samples)\n",
                  audioFilePath, (unsigned int)totalPcmBytesWritten, (unsigned long)overflowCount);
  } else if (result == AudioFinalizeResult::WriteErrorNoHeader || result == AudioFinalizeResult::NoData) {
    if (result == AudioFinalizeResult::WriteErrorNoHeader && totalPcmBytesWritten >= 2) {
      Serial.printf("[TALK] Recording FAILED (header finalization write error): %s (%u bytes unfinalized PCM, %lu dropped samples)\n",
                    audioFilePath, (unsigned int)totalPcmBytesWritten, (unsigned long)overflowCount);
    } else {
      Serial.printf("[TALK] Recording FAILED (no valid audio written): %s (%u bytes, %lu dropped samples)\n",
                    audioFilePath, (unsigned int)totalPcmBytesWritten, (unsigned long)overflowCount);
    }
  } else if (result == AudioFinalizeResult::DegradedPartialDrain || isFailure || overflowCount > 0) {
    Serial.printf("[TALK] Recording finalized DEGRADED: %s (%u valid bytes PCM, %lu dropped samples%s)\n",
                  audioFilePath, (unsigned int)totalPcmBytesWritten, (unsigned long)overflowCount,
                  isFailure ? ", write error halted recording" : (result == AudioFinalizeResult::DegradedPartialDrain ? ", partial drain" : ""));
  } else {
    Serial.printf("[TALK] Recording successfully completed: %s (%u bytes PCM, 0 dropped samples - COMPLETE)\n",
                  audioFilePath, (unsigned int)totalPcmBytesWritten);
  }
}

static void stopTalkRecording() {
  stopTalkRecording(false);
}

static void processAudioRecording() {
  // Stream audio to SD card if active
  if (audioRecordingActive && activeAudioFile) {
    // Process at most 2 chunks (512 bytes each = 1024 bytes total = 64 ms audio) per loop iteration.
    // This bounds execution time to ~6-15 ms, preventing loop starvation and allowing touch polling
    // and Talk timer updates to run between batches.
    constexpr uint8_t MAX_CHUNKS_PER_INVOCATION = 2;
    constexpr uint8_t MAX_CONSECUTIVE_SD_FAILURES = 3;
    uint8_t chunksProcessed = 0;

    while (chunksProcessed < MAX_CHUNKS_PER_INVOCATION) {
      portENTER_CRITICAL(&audioMux);
      uint16_t head = streamHead;
      uint16_t tail = streamTail;
      portEXIT_CRITICAL(&audioMux);

      uint16_t available = (head >= tail) ? (head - tail) : (STREAM_BUFFER_SAMPLES - tail + head);

      if (available < 256) {
        break;
      }

      int16_t chunk[256];
      uint16_t readIndex = tail;
      for (int i = 0; i < 256; ++i) {
        chunk[i] = streamBuffer[readIndex];
        readIndex = (readIndex + 1) % STREAM_BUFFER_SAMPLES;
      }

      if (takeSdLock(pdMS_TO_TICKS(50))) {
        const size_t bytesToWrite = sizeof(chunk); // 512 bytes
        size_t written = activeAudioFile.write(reinterpret_cast<const uint8_t*>(chunk), bytesToWrite);
        releaseSdLock();

        if (written == bytesToWrite) {
          portENTER_CRITICAL(&audioMux);
          streamTail = readIndex;
          portEXIT_CRITICAL(&audioMux);
          totalPcmBytesWritten += written;
          chunksProcessed++;
          sdConsecutiveFailures = 0;
        } else if (written > 0 && (written % sizeof(int16_t) == 0)) {
          uint16_t samplesWritten = static_cast<uint16_t>(written / sizeof(int16_t));
          portENTER_CRITICAL(&audioMux);
          streamTail = (tail + samplesWritten) % STREAM_BUFFER_SAMPLES;
          portEXIT_CRITICAL(&audioMux);
          totalPcmBytesWritten += written;
          Serial.printf("[TALK] Partial SD write: %u of %u bytes\n", (unsigned int)written, (unsigned int)bytesToWrite);
          sdConsecutiveFailures++;
          break;
        } else {
          // Failure: written == 0 OR odd byte count (unaligned 16-bit PCM)
          if (written > 0 && (written % sizeof(int16_t) != 0)) {
            Serial.printf("[TALK] Fatal unaligned SD write: %u bytes (odd byte count). Halting audio writes.\n", (unsigned int)written);
            sdConsecutiveFailures = MAX_CONSECUTIVE_SD_FAILURES;
          } else {
            Serial.println("[TALK] SD write failed (0 bytes written)");
            sdConsecutiveFailures++;
          }
          break;
        }
      } else {
        // SD lock acquisition timed out
        sdConsecutiveFailures++;
        break;
      }
    }

    if (sdConsecutiveFailures >= MAX_CONSECUTIVE_SD_FAILURES) {
      Serial.println("[TALK] Exceeded maximum SD write failures. Stopping recording to preserve valid audio.");
      sdConsecutiveFailures = 0;
      stopTalkRecording(true);
      drawTalkScreen();
      return;
    }

    uint32_t now = millis();
    if (audioRecordingType == AudioType::Talk) {
      // Talk 10-minute maximum limit (600,000 ms = 9,600,000 PCM bytes)
      if ((uint32_t)(now - talkRecordingStartedAt) >= 600000UL || totalPcmBytesWritten >= 9600000UL) {
        Serial.println("[TALK] 10-minute limit reached. Auto-stopping.");
        sdConsecutiveFailures = 0;
        stopTalkRecording(false);
        drawTalkScreen();
        return;
      }
    }
  }
}

static bool initAudioEngine() {
  dcBiasFixed = 1445 << 8;
  audioEnergySum = 0;
  audioWindowSamples = 0;
  audioLastEnergy = 0;
  streamHead = 0;
  streamTail = 0;

  esp_timer_create_args_t timerArgs = {};
  timerArgs.callback = &audioSampleTimerCallback;
  timerArgs.name = "rj_audio_8k";
  timerArgs.dispatch_method = ESP_TIMER_TASK;

  esp_err_t err = esp_timer_create(&timerArgs, &audioTimerHandle);
  if (err != ESP_OK) {
    Serial.printf("[AUDIO] esp_timer_create failed: %d\n", err);
    return false;
  }

  err = esp_timer_start_periodic(audioTimerHandle, 125);
  if (err != ESP_OK) {
    Serial.printf("[AUDIO] esp_timer_start_periodic failed: %d\n", err);
    return false;
  }

  Serial.println("[AUDIO] 8 kHz audio engine started successfully");
  return true;
}

static void processMicrophone() {
  micAvg = static_cast<uint16_t>(dcBiasFixed >> 8);
  micPeakToPeak = audioLastEnergy;
}

static constexpr uint32_t AUDIO_SYNC_IDLE_INTERVAL_MS = 30000;
static constexpr uint32_t AUDIO_SYNC_BUSY_INTERVAL_MS = 5000;
static constexpr uint32_t AUDIO_SYNC_RETRY_INTERVAL_MS = 60000;
static uint32_t lastAudioSyncAttemptAt = 0;
static uint32_t nextAudioSyncIntervalMs = 5000;

class SafeChunkedSdStream : public Stream {
public:
  enum class AbortReason : uint8_t {
    None,
    LockTimeout,
    ReadError,
    TalkInterrupted
  };

private:
  File& _file;
  size_t _fileSize;
  size_t _bytesRead;
  bool _aborted;
  AbortReason _abortReason;

public:
  SafeChunkedSdStream(File& file, size_t fileSize)
    : _file(file), _fileSize(fileSize), _bytesRead(0), _aborted(false), _abortReason(AbortReason::None) {}

  int available() override {
    if (_aborted) {
      return -1;
    }
    if (audioRecordingActive || talkRecordingActive) {
      _aborted = true;
      _abortReason = AbortReason::TalkInterrupted;
      return -1;
    }
    if (!_file || _bytesRead >= _fileSize) {
      return 0;
    }
    return static_cast<int>(_fileSize - _bytesRead);
  }

  int read() override {
    if (_aborted || !_file || _bytesRead >= _fileSize) {
      return -1;
    }
    if (audioRecordingActive || talkRecordingActive) {
      _aborted = true;
      _abortReason = AbortReason::TalkInterrupted;
      return -1;
    }
    if (!takeSdLock(pdMS_TO_TICKS(100))) {
      _aborted = true;
      _abortReason = AbortReason::LockTimeout;
      return -1;
    }
    int b = _file.read();
    releaseSdLock();
    if (b >= 0) {
      _bytesRead++;
    } else {
      _aborted = true;
      _abortReason = AbortReason::ReadError;
    }
    return b;
  }

  int peek() override {
    if (_aborted || !_file || _bytesRead >= _fileSize) {
      return -1;
    }
    if (audioRecordingActive || talkRecordingActive) {
      _aborted = true;
      _abortReason = AbortReason::TalkInterrupted;
      return -1;
    }
    if (!takeSdLock(pdMS_TO_TICKS(100))) {
      return -1;
    }
    int b = _file.peek();
    releaseSdLock();
    return b;
  }

  void flush() override {}

  size_t write(uint8_t) override { return 0; }

  size_t readBytes(char *buffer, size_t length) override {
    if (_aborted || !_file || _bytesRead >= _fileSize || length == 0) {
      return 0;
    }

    if (audioRecordingActive || talkRecordingActive) {
      Serial.println("[AUDIO-SYNC] Aborting SD chunked read: Talk recording active");
      _aborted = true;
      _abortReason = AbortReason::TalkInterrupted;
      return 0;
    }

    size_t toRead = length;
    if (toRead > 1024) {
      toRead = 1024;
    }
    if (_bytesRead + toRead > _fileSize) {
      toRead = _fileSize - _bytesRead;
    }

    if (videoPlaying) {
      vTaskDelay(pdMS_TO_TICKS(10));
    }

    if (!takeSdLock(pdMS_TO_TICKS(200))) {
      Serial.println("[AUDIO-SYNC] SD lock timeout during chunked read");
      _aborted = true;
      _abortReason = AbortReason::LockTimeout;
      return 0;
    }

    size_t actualRead = _file.read(reinterpret_cast<uint8_t*>(buffer), toRead);
    int readErr = errno;
    releaseSdLock();

    if (actualRead > 0) {
      _bytesRead += actualRead;
    } else if (toRead > 0) {
      if (_bytesRead < _fileSize) {
        char errText[64];
        strncpy(errText, strerror(readErr), sizeof(errText) - 1);
        errText[sizeof(errText) - 1] = '\0';
        Serial.printf("[AUDIO-SYNC] SD read failed at offset %u: requested %u bytes (read %u of %u bytes from SD, errno %d: %s)\n",
                      (unsigned int)_bytesRead, (unsigned int)toRead,
                      (unsigned int)_bytesRead, (unsigned int)_fileSize,
                      readErr, errText);
      }
      _aborted = true;
      _abortReason = AbortReason::ReadError;
    }

    vTaskDelay(pdMS_TO_TICKS(1));

    return actualRead;
  }

  size_t getBytesRead() const {
    return _bytesRead;
  }

  bool isAborted() const {
    return _aborted;
  }

  AbortReason getAbortReason() const {
    return _abortReason;
  }

  const char* getAbortReasonString() const {
    switch (_abortReason) {
      case AbortReason::LockTimeout:     return "SD lock timeout";
      case AbortReason::ReadError:       return "local SD read failure";
      case AbortReason::TalkInterrupted: return "Talk recording started";
      default:                           return "local SD stream abort";
    }
  }
};

static bool quarantineAudioFile(const char* fullPath, const char* filename, const char* reason) {
  size_t fullLen = strlen(fullPath);
  if (fullLen < 5 || strcasecmp(fullPath + fullLen - 4, ".wav") != 0) {
    Serial.printf("[AUDIO-SYNC] Quarantine aborted: invalid source path %s\n", fullPath);
    return false;
  }

  size_t stemLen = fullLen - 4;
  char destPath[96];
  if (stemLen + 8 >= sizeof(destPath)) {
    Serial.printf("[AUDIO-SYNC] Quarantine failed for %s: path too long\n", filename);
    return false;
  }

  if (!takeSdLock(pdMS_TO_TICKS(500))) {
    Serial.printf("[AUDIO-SYNC] Quarantine failed for %s: SD lock timeout\n", filename);
    return false;
  }

  if (!SD.exists(fullPath)) {
    Serial.printf("[AUDIO-SYNC] Quarantine failed for %s: source file does not exist\n", filename);
    releaseSdLock();
    return false;
  }

  bool foundDest = false;
  for (uint8_t suffix = 0; suffix <= 9; suffix++) {
    if (suffix == 0) {
      snprintf(destPath, sizeof(destPath), "%.*s.err", (int)stemLen, fullPath);
    } else {
      snprintf(destPath, sizeof(destPath), "%.*s.err%u", (int)stemLen, fullPath, (unsigned int)suffix);
    }

    if (!SD.exists(destPath)) {
      foundDest = true;
      break;
    }
  }

  if (!foundDest) {
    Serial.printf("[AUDIO-SYNC] Quarantine failed for %s: destination exists and suffix limit reached\n", filename);
    releaseSdLock();
    return false;
  }

  bool renamed = SD.rename(fullPath, destPath);
  releaseSdLock();

  if (renamed) {
    Serial.printf("[AUDIO-SYNC] Quarantined permanent failure: %s -> %s (Reason: %s)\n",
                  filename, destPath, reason);
    return true;
  } else {
    Serial.printf("[AUDIO-SYNC] Quarantine failed for %s: SD.rename failed to %s (Reason: %s)\n",
                  filename, destPath, reason);
    return false;
  }
}

static bool sendAudioEndpointRequest(
  const char* jsonPayload,
  const String& token,
  const char* actionName,
  int& outHttpStatus,
  String& outResponse
) {
  const uint8_t maxAttempts = 3;
  const uint32_t retryDelaysMs[2] = { 2000, 4000 };

  outHttpStatus = -1;
  outResponse = "";

  for (uint8_t attempt = 1; attempt <= maxAttempts; attempt++) {
    NetworkClientSecure secureClient;
    secureClient.useBuiltinCACertBundle();
    secureClient.setHandshakeTimeout(10);

    HTTPClient http;
    configureSyncHttp(http);

    if (!http.begin(secureClient, SUPABASE_ROOT_URL "functions/v1/device-audio-upload")) {
      Serial.printf("[AUDIO-SYNC] %s: HTTP begin failed (attempt %u/%u)\n", actionName, attempt, maxAttempts);
      http.end();
      secureClient.stop();
      outHttpStatus = -1;
    } else {
      String authHeader = String("Bearer ") + token;
      http.addHeader("Authorization", authHeader);
      clearSensitiveString(authHeader);
      http.addHeader("Content-Type", "application/json");

      outHttpStatus = http.POST(reinterpret_cast<uint8_t*>(const_cast<char*>(jsonPayload)), strlen(jsonPayload));

      if (outHttpStatus > 0) {
        outResponse = http.getString();
        http.end();
        secureClient.stop();
        return true;
      }

      char tlsErrBuf[64] = {};
      const int tlsErrCode = secureClient.lastError(tlsErrBuf, sizeof(tlsErrBuf));
      tlsErrBuf[sizeof(tlsErrBuf) - 1] = '\0';

      if (attempt < maxAttempts) {
        if (tlsErrCode != 0 && tlsErrBuf[0] != '\0') {
          Serial.printf("[AUDIO-SYNC] %s: attempt %u/%u net/TLS error (code %d: %s, TLS: %d %s), retrying in %us...\n",
                        actionName, attempt, maxAttempts, outHttpStatus, http.errorToString(outHttpStatus).c_str(),
                        tlsErrCode, tlsErrBuf, (unsigned int)(retryDelaysMs[attempt - 1] / 1000));
        } else {
          Serial.printf("[AUDIO-SYNC] %s: attempt %u/%u net/TLS error (code %d: %s), retrying in %us...\n",
                        actionName, attempt, maxAttempts, outHttpStatus, http.errorToString(outHttpStatus).c_str(),
                        (unsigned int)(retryDelaysMs[attempt - 1] / 1000));
        }
      } else {
        if (tlsErrCode != 0 && tlsErrBuf[0] != '\0') {
          Serial.printf("[AUDIO-SYNC] %s: final attempt %u/%u failed (code %d: %s, TLS: %d %s)\n",
                        actionName, attempt, maxAttempts, outHttpStatus, http.errorToString(outHttpStatus).c_str(),
                        tlsErrCode, tlsErrBuf);
        } else {
          Serial.printf("[AUDIO-SYNC] %s: final attempt %u/%u failed (code %d: %s)\n",
                        actionName, attempt, maxAttempts, outHttpStatus, http.errorToString(outHttpStatus).c_str());
        }
      }

      http.end();
      secureClient.stop();
    }

    if (attempt < maxAttempts) {
      vTaskDelay(pdMS_TO_TICKS(retryDelaysMs[attempt - 1]));
    }
  }

  return false;
}

static bool deleteLocalAudioFile(const char* fullPath) {
  if (!takeSdLock(pdMS_TO_TICKS(1000))) {
    Serial.printf("[AUDIO-SYNC] Failed to acquire SD lock for deletion: %s\n", fullPath);
    return false;
  }
  if (audioRecordingActive || talkRecordingActive) {
    releaseSdLock();
    Serial.printf("[AUDIO-SYNC] Deferring local removal: Talk recording active: %s\n", fullPath);
    return false;
  }
  const bool removed = SD.remove(fullPath);
  releaseSdLock();
  if (!removed) {
    Serial.printf("[AUDIO-SYNC] Failed to remove local file: %s\n", fullPath);
    return false;
  }
  return true;
}

static AudioSyncResult reserveAudioUpload(
  const char* fullPath,
  const char* filename,
  const char* recordingType,
  uint32_t fileSize,
  const String& token,
  String& outUploadUrl,
  bool& outAlreadyReady
) {
  outAlreadyReady = false;
  outUploadUrl = "";

  uint32_t durationMs = (fileSize >= 44) ? ((fileSize - 44) / 16) : 0;

  char recordedAt[32] = {};
  if (strncmp(filename, "TALK_20", 7) == 0) {
    const char* p = strchr(filename, '_') + 1;
    if (strlen(p) >= 15 && p[8] == '_') {
      snprintf(recordedAt, sizeof(recordedAt), "%.4s-%.2s-%.2sT%.2s:%.2s:%.2s.000Z",
               p, p + 4, p + 6, p + 9, p + 11, p + 13);
    }
  }
  if (recordedAt[0] == '\0') {
    if (gpsIsoTimestamp[0] == '2') {
      snprintf(recordedAt, sizeof(recordedAt), "%s", gpsIsoTimestamp);
    } else {
      time_t nowTime = time(nullptr);
      if (nowTime >= 1704067200) {
        struct tm timeinfo;
        gmtime_r(&nowTime, &timeinfo);
        strftime(recordedAt, sizeof(recordedAt), "%Y-%m-%dT%H:%M:%SZ", &timeinfo);
      } else {
        snprintf(recordedAt, sizeof(recordedAt), "2026-01-01T00:00:00.000Z");
      }
    }
  }

  char reservePayload[256];
  snprintf(reservePayload, sizeof(reservePayload),
           "{\"action\":\"reserve\",\"recording_type\":\"%s\",\"filename\":\"%s\",\"file_size\":%u,\"duration_ms\":%u,\"recorded_at\":\"%s\"}",
           recordingType, filename, (unsigned int)fileSize, (unsigned int)durationMs, recordedAt);

  Serial.printf("[AUDIO-SYNC] Reserving: %s (%s, %u bytes)\n", filename, recordingType, (unsigned int)fileSize);

  int httpStatus = 0;
  String response;
  sendAudioEndpointRequest(reservePayload, token, "Reserve", httpStatus, response);

  if (httpStatus <= 0) {
    return AudioSyncResult::NetworkError;
  }

  if (httpStatus != 200 && httpStatus != 201) {
    if (httpStatus == 409) {
      cJSON* errRoot = cJSON_Parse(response.c_str());
      bool isMetadataConflict = false;
      if (errRoot != nullptr) {
        cJSON* codeItem = cJSON_GetObjectItemCaseSensitive(errRoot, "code");
        if (codeItem != nullptr && cJSON_IsString(codeItem) && codeItem->valuestring != nullptr) {
          if (strcmp(codeItem->valuestring, "METADATA_CONFLICT") == 0) {
            isMetadataConflict = true;
          }
        }
        cJSON_Delete(errRoot);
      }

      if (isMetadataConflict) {
        Serial.printf("[AUDIO-SYNC] Reserve rejected HTTP 409 for %s: METADATA_CONFLICT\n", filename);

        size_t nameLen = strlen(filename);
        uint8_t revision = 0;
        size_t stemLen = (nameLen > 4) ? (nameLen - 4) : nameLen;

        if (nameLen >= 7 && filename[nameLen - 7] == '_' && filename[nameLen - 6] == 'R' &&
            filename[nameLen - 5] >= '0' && filename[nameLen - 5] <= '9') {
          revision = filename[nameLen - 5] - '0';
          stemLen = nameLen - 7;
        }

        if (revision >= 2) {
          Serial.printf("[AUDIO-SYNC] Conflict recovery limit reached (max 2) for %s. Quarantining.\n", filename);
          if (quarantineAudioFile(fullPath, filename, "HTTP 409 METADATA_CONFLICT: recovery limit exhausted (_R2)")) {
            return AudioSyncResult::Quarantined;
          }
          return AudioSyncResult::Failed;
        }

        uint8_t nextRevision = revision + 1;
        char newFilename[64];
        snprintf(newFilename, sizeof(newFilename), "%.*s_R%u.wav", (int)stemLen, filename, (unsigned int)nextRevision);

        const char* lastSlash = strrchr(fullPath, '/');
        char newFullPath[96];
        if (lastSlash != nullptr) {
          size_t dirLen = lastSlash - fullPath;
          snprintf(newFullPath, sizeof(newFullPath), "%.*s/%s", (int)dirLen, fullPath, newFilename);
        } else {
          snprintf(newFullPath, sizeof(newFullPath), "%s", newFilename);
        }

        if (!takeSdLock(pdMS_TO_TICKS(500))) {
          Serial.println("[AUDIO-SYNC] Conflict recovery: failed to acquire SD lock");
          return AudioSyncResult::Failed;
        }

        if (SD.exists(newFullPath)) {
          Serial.printf("[AUDIO-SYNC] Conflict recovery: destination %s already exists\n", newFullPath);
          releaseSdLock();
          return AudioSyncResult::Failed;
        }

        bool renamed = SD.rename(fullPath, newFullPath);
        if (!renamed) {
          Serial.printf("[AUDIO-SYNC] Conflict recovery: SD.rename failed for %s -> %s\n", fullPath, newFullPath);
          releaseSdLock();
          return AudioSyncResult::Failed;
        }

        File verifyFile = SD.open(newFullPath, FILE_READ);
        uint32_t verifiedSize = verifyFile ? verifyFile.size() : 0;
        if (verifyFile) {
          verifyFile.close();
        }
        releaseSdLock();

        if (verifiedSize != fileSize) {
          Serial.printf("[AUDIO-SYNC] Conflict recovery: size mismatch on %s (%u != %u)\n",
                        newFullPath, (unsigned int)verifiedSize, (unsigned int)fileSize);
          return AudioSyncResult::Failed;
        }

        Serial.printf("[AUDIO-SYNC] Conflict recovery: renamed %s to %s (size verified: %u bytes)\n",
                      fullPath, newFullPath, (unsigned int)verifiedSize);
        return AudioSyncResult::ConflictRecovered;
      }
    }

    if (httpStatus == 400) {
      cJSON* errRoot = cJSON_Parse(response.c_str());
      bool isPermanent400 = false;
      char reasonBuf[64] = "HTTP 400: Invalid metadata";
      if (errRoot != nullptr) {
        cJSON* errItem = cJSON_GetObjectItemCaseSensitive(errRoot, "error");
        if (errItem != nullptr && cJSON_IsString(errItem) && errItem->valuestring != nullptr) {
          const char* msg = errItem->valuestring;
          if (strstr(msg, "Invalid filename") != nullptr ||
              strstr(msg, "Invalid file_size") != nullptr ||
              strstr(msg, "Invalid recording_type") != nullptr ||
              strstr(msg, "Payload must not contain user_id") != nullptr) {
            isPermanent400 = true;
            snprintf(reasonBuf, sizeof(reasonBuf), "HTTP 400: %.*s", 50, msg);
          }
        }
        cJSON_Delete(errRoot);
      }

      if (isPermanent400) {
        Serial.printf("[AUDIO-SYNC] Reserve rejected HTTP 400 for %s: %s\n", filename, response.c_str());
        if (quarantineAudioFile(fullPath, filename, reasonBuf)) {
          return AudioSyncResult::Quarantined;
        }
        return AudioSyncResult::Failed;
      }
    }

    Serial.printf("[AUDIO-SYNC] Reserve rejected HTTP %d for %s: %s\n", httpStatus, filename, response.c_str());
    if (httpStatus >= 500) {
      return AudioSyncResult::NetworkError;
    }
    return AudioSyncResult::Failed;
  }

  cJSON* root = cJSON_Parse(response.c_str());
  if (root == nullptr) {
    return AudioSyncResult::Failed;
  }

  cJSON* alreadyReadyItem = cJSON_GetObjectItemCaseSensitive(root, "already_ready");
  if (cJSON_IsTrue(alreadyReadyItem)) {
    cJSON_Delete(root);
    outAlreadyReady = true;
    return AudioSyncResult::Success;
  }

  cJSON* uploadUrlItem = cJSON_GetObjectItemCaseSensitive(root, "upload_url");
  if (!cJSON_IsString(uploadUrlItem) || uploadUrlItem->valuestring == nullptr) {
    Serial.println("[AUDIO-SYNC] Reserve missing upload_url");
    cJSON_Delete(root);
    return AudioSyncResult::Failed;
  }

  outUploadUrl = String(uploadUrlItem->valuestring);
  cJSON_Delete(root);
  return AudioSyncResult::Success;
}

static AudioSyncResult streamAudioPayload(
  const char* fullPath,
  const char* filename,
  uint32_t fileSize,
  const String& uploadUrl
) {
  if (audioRecordingActive || talkRecordingActive) {
    Serial.printf("[AUDIO-SYNC] Aborting upload of %s before PUT: Talk recording active\n", filename);
    return AudioSyncResult::Failed;
  }

  takeSdLock();
  File localFile = SD.open(fullPath, FILE_READ);
  releaseSdLock();
  if (!localFile) {
    return AudioSyncResult::Failed;
  }

  SafeChunkedSdStream chunkedStream(localFile, fileSize);
  NetworkClientSecure secureClient;
  secureClient.useBuiltinCACertBundle();
  secureClient.setHandshakeTimeout(10);

  HTTPClient uploadHttp;
  configureSyncHttp(uploadHttp);

  if (!uploadHttp.begin(secureClient, uploadUrl)) {
    takeSdLock();
    localFile.close();
    releaseSdLock();
    secureClient.stop();
    return AudioSyncResult::NetworkError;
  }

  uploadHttp.addHeader("Content-Type", "audio/wav");
  int putStatus = uploadHttp.sendRequest("PUT", &chunkedStream, fileSize);
  uint32_t bytesRead = chunkedStream.getBytesRead();
  bool sdAborted = chunkedStream.isAborted();

  char tlsErrBuf[64] = {};
  int tlsErrCode = 0;
  if (putStatus <= 0) {
    tlsErrCode = secureClient.lastError(tlsErrBuf, sizeof(tlsErrBuf));
    tlsErrBuf[sizeof(tlsErrBuf) - 1] = '\0';
  }

  takeSdLock();
  localFile.close();
  releaseSdLock();
  uploadHttp.end();
  secureClient.stop();

  if ((putStatus != 200 && putStatus != 201) || bytesRead != fileSize || sdAborted) {
    const char* failureType = sdAborted ? chunkedStream.getAbortReasonString() : "transport/payload failure";
    if (tlsErrCode != 0 && tlsErrBuf[0] != '\0') {
      Serial.printf("[AUDIO-SYNC] Upload failed HTTP %d (%s) for %s (read %u of %u bytes from SD, sd_aborted=%s, type=%s, TLS: %d %s)\n",
                    putStatus, uploadHttp.errorToString(putStatus).c_str(), filename,
                    (unsigned int)bytesRead, (unsigned int)fileSize,
                    sdAborted ? "true" : "false", failureType, tlsErrCode, tlsErrBuf);
    } else {
      Serial.printf("[AUDIO-SYNC] Upload failed HTTP %d (%s) for %s (read %u of %u bytes from SD, sd_aborted=%s, type=%s)\n",
                    putStatus, uploadHttp.errorToString(putStatus).c_str(), filename,
                    (unsigned int)bytesRead, (unsigned int)fileSize,
                    sdAborted ? "true" : "false", failureType);
    }
    if (putStatus <= 0 || putStatus >= 500) {
      return AudioSyncResult::NetworkError;
    }
    return AudioSyncResult::Failed;
  }

  return AudioSyncResult::Success;
}

static AudioSyncResult completeAudioUpload(
  const char* recordingType,
  const char* filename,
  const String& token
) {
  char completePayload[192];
  snprintf(completePayload, sizeof(completePayload),
           "{\"action\":\"complete\",\"recording_type\":\"%s\",\"filename\":\"%s\"}",
           recordingType, filename);

  int httpStatus = 0;
  String response;
  sendAudioEndpointRequest(completePayload, token, "Complete", httpStatus, response);

  if (httpStatus <= 0) {
    return AudioSyncResult::NetworkError;
  }

  if (httpStatus != 200 && httpStatus != 201) {
    Serial.printf("[AUDIO-SYNC] Complete failed HTTP %d for %s: %s\n", httpStatus, filename, response.c_str());
    if (httpStatus >= 500) {
      return AudioSyncResult::NetworkError;
    }
    return AudioSyncResult::Failed;
  }

  cJSON* root = cJSON_Parse(response.c_str());
  bool ok = false;
  if (root != nullptr) {
    cJSON* okItem = cJSON_GetObjectItemCaseSensitive(root, "ok");
    if (cJSON_IsTrue(okItem)) {
      ok = true;
    }
    cJSON_Delete(root);
  }

  return ok ? AudioSyncResult::Success : AudioSyncResult::Failed;
}

static AudioSyncResult uploadSingleAudioFile(
  const char* fullPath,
  const char* filename,
  const char* recordingType,
  uint32_t fileSize
) {
  String token;
  if (!readStoredDeviceToken(token)) {
    clearSensitiveString(token);
    Serial.println("[AUDIO-SYNC] No device token stored");
    return AudioSyncResult::Failed;
  }

  String uploadUrl;
  bool alreadyReady = false;
  AudioSyncResult reserveResult = reserveAudioUpload(
    fullPath, filename, recordingType, fileSize, token, uploadUrl, alreadyReady
  );

  if (reserveResult != AudioSyncResult::Success) {
    clearSensitiveString(token);
    return reserveResult;
  }

  if (alreadyReady) {
    clearSensitiveString(token);
    Serial.printf("[AUDIO-SYNC] File already ready in cloud: %s. Removing local copy.\n", fullPath);
    if (!deleteLocalAudioFile(fullPath)) {
      return AudioSyncResult::Failed;
    }
    return AudioSyncResult::Success;
  }

  if (audioRecordingActive || talkRecordingActive) {
    Serial.printf("[AUDIO-SYNC] Aborting upload of %s before PUT: Talk recording active\n", filename);
    clearSensitiveString(token);
    return AudioSyncResult::Failed;
  }

  AudioSyncResult streamResult = streamAudioPayload(fullPath, filename, fileSize, uploadUrl);
  if (streamResult != AudioSyncResult::Success) {
    clearSensitiveString(token);
    return streamResult;
  }

  if (audioRecordingActive || talkRecordingActive) {
    Serial.printf("[AUDIO-SYNC] Aborting completion for %s: Talk recording active\n", filename);
    clearSensitiveString(token);
    return AudioSyncResult::Failed;
  }

  AudioSyncResult completeResult = completeAudioUpload(recordingType, filename, token);
  clearSensitiveString(token);

  if (completeResult == AudioSyncResult::Success) {
    Serial.printf("[AUDIO-SYNC] Successfully verified and completed upload for %s (%s, %u bytes). Deleting local file.\n",
                  fullPath, recordingType, (unsigned int)fileSize);
    if (!deleteLocalAudioFile(fullPath)) {
      return AudioSyncResult::Failed;
    }
    return AudioSyncResult::Success;
  }

  return completeResult;
}

static bool isFilenameInList(const char* name, const char list[4][32], uint8_t count) {
  for (uint8_t i = 0; i < count; i++) {
    if (strncmp(name, list[i], 32) == 0) return true;
  }
  return false;
}

static DirSyncResult scanAndSyncAudioDirectory(const char* dirPath, const char* recordingType) {
  char failedFiles[4][32] = {};
  uint8_t failedCount = 0;

  while (failedCount < 4) {
    if (isAudioRecordingOrFileActive() || videoPlaying || screenMode == ScreenMode::VideoPlaying) {
      return (failedCount > 0) ? DirSyncResult::FailedWithRetry : DirSyncResult::NoFiles;
    }

    if (!takeSdLock(pdMS_TO_TICKS(100))) {
      return (failedCount > 0) ? DirSyncResult::FailedWithRetry : DirSyncResult::NoFiles;
    }

    if (!SD.exists(dirPath)) {
      releaseSdLock();
      return (failedCount > 0) ? DirSyncResult::FailedWithRetry : DirSyncResult::NoFiles;
    }

    File dir = SD.open(dirPath);
    if (!dir) {
      releaseSdLock();
      return (failedCount > 0) ? DirSyncResult::FailedWithRetry : DirSyncResult::NoFiles;
    }

    char targetFilename[64] = {};
    uint32_t targetFileSize = 0;
    bool foundCandidate = false;

    File file = dir.openNextFile();
    while (file) {
      if (!file.isDirectory()) {
        const char* rawName = file.name();
        const char* slash = strrchr(rawName, '/');
        const char* baseName = slash ? (slash + 1) : rawName;
        size_t nameLen = strlen(baseName);

        if (nameLen > 4 && strcasecmp(baseName + nameLen - 4, ".wav") == 0 && nameLen < 64) {
          if (!isFilenameInList(baseName, failedFiles, failedCount)) {
            // Safety check: Never upload or touch the currently active recording handle/file
            if (activeAudioFile) {
              char candPath[96];
              snprintf(candPath, sizeof(candPath), "%s/%s", dirPath, baseName);
              if (strcmp(candPath, audioFilePath) == 0) {
                Serial.printf("[AUDIO-SYNC] Skipping currently active recording: %s\n", baseName);
                if (failedCount < 4) {
                  strncpy(failedFiles[failedCount], baseName, sizeof(failedFiles[failedCount]) - 1);
                  failedFiles[failedCount][sizeof(failedFiles[failedCount]) - 1] = '\0';
                  failedCount++;
                }
                file.close();
                file = dir.openNextFile();
                continue;
              }
            }

            // Validate candidate WAV file before selecting for upload
            uint32_t candidateSize = file.size();
            if (candidateSize < 44) {
              Serial.printf("[AUDIO-SYNC] Skipping invalid WAV %s: size %u < 44 bytes\n",
                            baseName, (unsigned int)candidateSize);
              if (failedCount < 4) {
                strncpy(failedFiles[failedCount], baseName, sizeof(failedFiles[failedCount]) - 1);
                failedFiles[failedCount][sizeof(failedFiles[failedCount]) - 1] = '\0';
                failedCount++;
              }
              file.close();
              file = dir.openNextFile();
              continue;
            }

            uint8_t wavHeader[44];
            size_t bytesRead = file.read(wavHeader, 44);
            if (bytesRead != 44) {
              Serial.printf("[AUDIO-SYNC] Skipping invalid WAV %s: header read %u of 44 bytes\n",
                            baseName, (unsigned int)bytesRead);
              if (failedCount < 4) {
                strncpy(failedFiles[failedCount], baseName, sizeof(failedFiles[failedCount]) - 1);
                failedFiles[failedCount][sizeof(failedFiles[failedCount]) - 1] = '\0';
                failedCount++;
              }
              file.close();
              file = dir.openNextFile();
              continue;
            }

            if (memcmp(&wavHeader[0], "RIFF", 4) != 0) {
              Serial.printf("[AUDIO-SYNC] Skipping invalid WAV %s: missing 'RIFF' signature\n", baseName);
              if (failedCount < 4) {
                strncpy(failedFiles[failedCount], baseName, sizeof(failedFiles[failedCount]) - 1);
                failedFiles[failedCount][sizeof(failedFiles[failedCount]) - 1] = '\0';
                failedCount++;
              }
              file.close();
              file = dir.openNextFile();
              continue;
            }

            if (memcmp(&wavHeader[8], "WAVE", 4) != 0) {
              Serial.printf("[AUDIO-SYNC] Skipping invalid WAV %s: missing 'WAVE' signature\n", baseName);
              if (failedCount < 4) {
                strncpy(failedFiles[failedCount], baseName, sizeof(failedFiles[failedCount]) - 1);
                failedFiles[failedCount][sizeof(failedFiles[failedCount]) - 1] = '\0';
                failedCount++;
              }
              file.close();
              file = dir.openNextFile();
              continue;
            }

            uint32_t declaredPcmSize = 0;
            memcpy(&declaredPcmSize, &wavHeader[40], 4);

            if (declaredPcmSize == 0) {
              Serial.printf("[AUDIO-SYNC] Skipping unfinalized WAV %s: declared PCM data size is 0\n", baseName);
              if (failedCount < 4) {
                strncpy(failedFiles[failedCount], baseName, sizeof(failedFiles[failedCount]) - 1);
                failedFiles[failedCount][sizeof(failedFiles[failedCount]) - 1] = '\0';
                failedCount++;
              }
              file.close();
              file = dir.openNextFile();
              continue;
            }

            if ((declaredPcmSize % sizeof(int16_t)) != 0) {
              Serial.printf("[AUDIO-SYNC] Skipping invalid WAV %s: declared PCM size %u not 16-bit aligned\n",
                            baseName, (unsigned int)declaredPcmSize);
              if (failedCount < 4) {
                strncpy(failedFiles[failedCount], baseName, sizeof(failedFiles[failedCount]) - 1);
                failedFiles[failedCount][sizeof(failedFiles[failedCount]) - 1] = '\0';
                failedCount++;
              }
              file.close();
              file = dir.openNextFile();
              continue;
            }

            const uint32_t availablePayload = candidateSize - 44;
            if (declaredPcmSize > availablePayload) {
              Serial.printf("[AUDIO-SYNC] Skipping truncated WAV %s: declared PCM size %u > payload %u\n",
                            baseName, (unsigned int)declaredPcmSize, (unsigned int)availablePayload);
              if (failedCount < 4) {
                strncpy(failedFiles[failedCount], baseName, sizeof(failedFiles[failedCount]) - 1);
                failedFiles[failedCount][sizeof(failedFiles[failedCount]) - 1] = '\0';
                failedCount++;
              }
              file.close();
              file = dir.openNextFile();
              continue;
            }

            // Valid finalized WAV file candidate found
            memcpy(targetFilename, baseName, nameLen);
            targetFilename[nameLen] = '\0';
            targetFileSize = candidateSize;
            foundCandidate = true;
            file.close();
            break;
          }
        }
      }
      file.close();
      file = dir.openNextFile();
    }
    dir.close();
    releaseSdLock();

    if (!foundCandidate) {
      return (failedCount > 0) ? DirSyncResult::FailedWithRetry : DirSyncResult::NoFiles;
    }

    if (isAudioRecordingOrFileActive() || videoPlaying || screenMode == ScreenMode::VideoPlaying) {
      return (failedCount > 0) ? DirSyncResult::FailedWithRetry : DirSyncResult::NoFiles;
    }

    char fullPath[96];
    snprintf(fullPath, sizeof(fullPath), "%s/%s", dirPath, targetFilename);

    AudioSyncResult result = uploadSingleAudioFile(fullPath, targetFilename, recordingType, targetFileSize);

    if (result == AudioSyncResult::Success || result == AudioSyncResult::ConflictRecovered || result == AudioSyncResult::Quarantined) {
      return DirSyncResult::ProgressMade;
    } else if (result == AudioSyncResult::NetworkError) {
      return DirSyncResult::NetworkError;
    } else {
      if (failedCount < 4) {
        strncpy(failedFiles[failedCount], targetFilename, sizeof(failedFiles[failedCount]) - 1);
        failedFiles[failedCount][sizeof(failedFiles[failedCount]) - 1] = '\0';
        failedCount++;
      }
    }
  }

  return DirSyncResult::FailedWithRetry;
}

static void runAudioSyncTask(void*) {
  if (isAudioRecordingOrFileActive() || videoPlaying || screenMode == ScreenMode::VideoPlaying) {
    taskENTER_CRITICAL(&heartbeatMux);
    cloudSyncInProgress = false;
    audioSyncTaskRunning = false;
    taskEXIT_CRITICAL(&heartbeatMux);
    vTaskDelete(nullptr);
    return;
  }

  static uint8_t audioDiagRuns = 0;
  if (audioDiagRuns < 2) {
    audioDiagRuns++;
    executeTlsContextDiagnostic("rj_audio_sync");
  }

  // Scan and sync User-initiated Talk recordings
  DirSyncResult talkResult = scanAndSyncAudioDirectory("/RJ_Audio/Talk", "talk");

  if (talkResult == DirSyncResult::ProgressMade) {
    nextAudioSyncIntervalMs = AUDIO_SYNC_BUSY_INTERVAL_MS;
  } else if (talkResult == DirSyncResult::NetworkError || talkResult == DirSyncResult::FailedWithRetry) {
    nextAudioSyncIntervalMs = AUDIO_SYNC_RETRY_INTERVAL_MS;
  } else {
    nextAudioSyncIntervalMs = AUDIO_SYNC_IDLE_INTERVAL_MS;
  }

  lastAudioSyncAttemptAt = millis();

  taskENTER_CRITICAL(&heartbeatMux);
  cloudSyncInProgress = false;
  audioSyncTaskRunning = false;
  taskEXIT_CRITICAL(&heartbeatMux);

  vTaskDelete(nullptr);
}

static void processAudioSync() {
  uint32_t now = millis();
  if ((uint32_t)(now - lastAudioSyncAttemptAt) < nextAudioSyncIntervalMs) {
    return;
  }

  if (WiFi.status() != WL_CONNECTED ||
      stationConnectPending ||
      wifiStatusReconnectPending ||
      isAudioRecordingOrFileActive() ||
      videoPlaying ||
      screenMode == ScreenMode::VideoPlaying ||
      !sdCardMounted) {
    nextAudioSyncIntervalMs = AUDIO_SYNC_IDLE_INTERVAL_MS;
    return;
  }

  taskENTER_CRITICAL(&heartbeatMux);
  if (heartbeatTaskRunning || cloudSyncInProgress || audioSyncTaskRunning) {
    taskEXIT_CRITICAL(&heartbeatMux);
    return;
  }
  audioSyncTaskRunning = true;
  cloudSyncInProgress = true;
  taskEXIT_CRITICAL(&heartbeatMux);

  lastAudioSyncAttemptAt = now;

  if (xTaskCreate(
        runAudioSyncTask,
        "rj_audio_sync",
        12288,
        nullptr,
        1,
        nullptr
      ) != pdPASS) {
    taskENTER_CRITICAL(&heartbeatMux);
    cloudSyncInProgress = false;
    audioSyncTaskRunning = false;
    taskEXIT_CRITICAL(&heartbeatMux);
    Serial.println("[AUDIO-SYNC] could not start worker task");
    nextAudioSyncIntervalMs = AUDIO_SYNC_IDLE_INTERVAL_MS;
  }
}

static void processGpsLocationHistory() {
  if (audioRecordingActive) {
    return;
  }
  if (!gpsFixValid || !gpsTimestampValid) {
    return;
  }
  const uint32_t now = millis();
  if (lastGpsRecordTime != 0 && (uint32_t)(now - lastGpsRecordTime) < 60000UL) {
    return;
  }
  if (abs(gpsLatDeg) > 90 || abs(gpsLonDeg) > 180) {
    return;
  }
  if (gpsIsoTimestamp[0] != '\0' && lastLoggedMinute[0] != '\0' &&
      strncmp(gpsIsoTimestamp, lastLoggedMinute, 16) == 0) {
    return;
  }
  if (!sdCardMounted || cloudSyncInProgress || videoPlaying) {
    return;
  }

  if (!takeSdLock(pdMS_TO_TICKS(50))) {
    return;
  }

  File f = SD.open(GPS_HISTORY_FILE, FILE_APPEND);
  if (!f) {
    releaseSdLock();
    return;
  }

  if (f.size() == 0) {
    f.print("timestamp,latitude,longitude,altitude,satellites\r\n");
  }

  char rowBuf[96];
  const char* altVal = (gpsAltStr[0] != '\0' && strcmp(gpsAltStr, "--") != 0) ? gpsAltStr : "0.0";
  snprintf(rowBuf, sizeof(rowBuf), "%s,%s%d.%05u,%s%d.%05u,%s,%d\r\n",
           gpsIsoTimestamp,
           (gpsLatDir == 'S') ? "-" : "", abs(gpsLatDeg), gpsLatFrac,
           (gpsLonDir == 'W') ? "-" : "", abs(gpsLonDeg), gpsLonFrac,
           altVal,
           gpsSatellites);

  const size_t written = f.print(rowBuf);
  f.flush();
  f.close();
  releaseSdLock();

  if (written > 0) {
    lastGpsRecordTime = now;
    strncpy(lastLoggedMinute, gpsIsoTimestamp, 16);
    lastLoggedMinute[16] = '\0';
    Serial.printf("[GPS-LOG] Saved: %s", rowBuf);
  }
}

static void handleTouchEvent(TouchEvent event) {
  if (event == TouchEvent::None) return;

  if (screenMode == ScreenMode::Talk) {
    if (event == TouchEvent::ShortPress) {
      if (!talkRecordingActive) {
        startTalkRecording();
      } else {
        stopTalkRecording();
        drawTalkScreen();
      }
    } else if (event == TouchEvent::LongPress) {
      if (talkRecordingActive) {
        stopTalkRecording();
      }
      screenMode = ScreenMode::Menu;
      drawMenu();
    }
    return;
  }

  if (screenMode == ScreenMode::VideoPlaying) {
    if (event == TouchEvent::ShortPress) {
      playNextVideo();
    } else if (event == TouchEvent::LongPress) {
      stopVideoPlayback();
      videoTouchPending = false;
      videoTouchStartedAt = 0;
      screenMode = ScreenMode::Menu;
      oled.begin();
      invalidateFaceDisplayCache();
      drawMenu();
    }
    return;
  }

  if (screenMode == ScreenMode::VideoError) {
    screenMode = ScreenMode::Menu;
    drawMenu();
    return;
  }

  if (screenMode == ScreenMode::PhotoGallery) {
    if (event == TouchEvent::ShortPress) {
      playNextOrRefreshPhoto();
    } else if (event == TouchEvent::LongPress) {
      exitPhotoGalleryToMenu();
    }
    return;
  }

  if (screenMode == ScreenMode::PhotoError) {
    screenMode = ScreenMode::Menu;
    drawMenu();
    return;
  }

  if (screenMode == ScreenMode::Location) {
    screenMode = ScreenMode::Menu;
    drawMenu();
    return;
  }

  if (screenMode == ScreenMode::DateTime) {
    screenMode = ScreenMode::Menu;
    drawMenu();
    return;
  }

  if (screenMode == ScreenMode::Battery) {
    screenMode = ScreenMode::Menu;
    drawMenu();
    return;
  }

  if (screenMode == ScreenMode::WifiStatus) {
    if (event == TouchEvent::ShortPress) {
      selectedWifiStatusItem = (selectedWifiStatusItem + 1) % 2;
      drawWifiStatusScreen();
    } else if (selectedWifiStatusItem == 0) {
      startManualWifiReconnect();
    } else {
      screenMode = ScreenMode::Menu;
      drawMenu();
    }
    return;
  }

  if (screenMode == ScreenMode::ConnectedStatus) {
    if (event == TouchEvent::ShortPress) {
      currentExpression = (currentExpression + 1) % 8;
      enterForegroundMode();
    } else {
      screenMode = ScreenMode::Menu;
      selectedMenuItem = 0;
      drawMenu();
    }
    return;
  }

  if (screenMode == ScreenMode::Normal) {
    if (event == TouchEvent::LongPress) {
      displayControllerResetTripleTap();
      screenMode = ScreenMode::Menu;
      selectedMenuItem = 0;
      drawMenu();
    } else {
      handleForegroundShortPress();
    }
    return;
  }

  if (screenMode == ScreenMode::Sharing ||
      screenMode == ScreenMode::WifiConnecting ||
      screenMode == ScreenMode::WifiFailed) {
    if (event == TouchEvent::LongPress) {
      stopSharingAp(false);
      screenMode = ScreenMode::Menu;
      drawMenu();
    } else if (event == TouchEvent::ShortPress) {
      if (screenMode != ScreenMode::Sharing) {
        screenMode = ScreenMode::Sharing;
      }
      drawSharingScreen();
    }
    return;
  }

  if (screenMode != ScreenMode::Menu) return;

  if (event == TouchEvent::ShortPress) {
    selectedMenuItem = (selectedMenuItem + 1) % MENU_ITEM_COUNT;
    drawMenu();
  } else if (selectedMenuItem == MENU_IDX_TALK) {
    startTalkMode();
  } else if (selectedMenuItem == MENU_IDX_VIDEOS) {
    startVideoMode();
  } else if (selectedMenuItem == MENU_IDX_PHOTOS) {
    startPhotoGalleryMode();
  } else if (selectedMenuItem == MENU_IDX_DATETIME) {
    screenMode = ScreenMode::DateTime;
    drawDateTimeScreen();
  } else if (selectedMenuItem == MENU_IDX_SHARING) {
    if (startSharingAp()) {
      screenMode = ScreenMode::Sharing;
      drawSharingScreen();
    } else {
      screenMode = ScreenMode::SharingError;
      sharingErrorAt = millis();
      drawSharingError();
    }
  } else if (selectedMenuItem == MENU_IDX_WIFI_STATUS) {
    screenMode = ScreenMode::WifiStatus;
    selectedWifiStatusItem = 0;
    drawWifiStatusScreen();
  } else if (selectedMenuItem == MENU_IDX_LOCATION) {
    screenMode = ScreenMode::Location;
    drawLocationScreen();
  } else if (selectedMenuItem == MENU_IDX_BATTERY) {
    screenMode = ScreenMode::Battery;
    drawBatteryScreen(true);
  } else {
    if (sharingApActive) {
      stopSharingAp(false);
    }
    enterForegroundMode();
  }
}

static bool initSDCard() {
  sdCardMounted = false;

  pinMode(SD_CS_PIN, OUTPUT);
  digitalWrite(SD_CS_PIN, HIGH);

  sdSPI.begin(SD_SCK_PIN, SD_MISO_PIN, SD_MOSI_PIN, SD_CS_PIN);

  if (!SD.begin(SD_CS_PIN, sdSPI, SD_SPI_FREQ_HZ)) {
    Serial.println("microSD card mount failed or no card detected");
    return false;
  }

  const uint8_t cardType = SD.cardType();
  if (cardType == CARD_NONE) {
    Serial.println("microSD card not detected (CARD_NONE)");
    return false;
  }

  sdCardMounted = true;

  takeSdLock();
  if (!SD.exists("/RJ_Audio")) {
    SD.mkdir("/RJ_Audio");
  }
  if (!SD.exists("/RJ_Audio/Talk")) {
    SD.mkdir("/RJ_Audio/Talk");
  }
  if (!SD.exists(rj_photo::PHOTO_DIR)) {
    SD.mkdir(rj_photo::PHOTO_DIR);
  }
  releaseSdLock();

  const char* typeStr = "UNKNOWN";
  switch (cardType) {
    case CARD_MMC:
      typeStr = "MMC";
      break;
    case CARD_SD:
      typeStr = "SDSC";
      break;
    case CARD_SDHC:
      typeStr = "SDHC/SDXC";
      break;
    default:
      typeStr = "UNKNOWN";
      break;
  }

  const uint64_t cardSizeBytes = SD.cardSize();
  const uint32_t cardSizeMB = static_cast<uint32_t>(cardSizeBytes / (1024ULL * 1024ULL));
  Serial.printf("microSD mounted successfully: Type %s, Capacity %u MB\n", typeStr, cardSizeMB);
  return true;
}

static void sdPrintStorageInfo() {
  if (!sdCardMounted) {
    Serial.println("microSD storage info unavailable: Card is not mounted");
    return;
  }

  uint64_t totalBytes = SD.totalBytes();
  uint64_t usedBytes = SD.usedBytes();

  if (totalBytes == 0) {
    totalBytes = SD.cardSize();
  }

  if (totalBytes == 0) {
    Serial.println("microSD storage info unavailable: Total capacity could not be determined");
    return;
  }

  if (usedBytes > totalBytes) {
    usedBytes = totalBytes;
  }

  const uint64_t freeBytes = totalBytes - usedBytes;
  const uint32_t totalMB = (uint32_t)(totalBytes / (1024 * 1024));
  const uint32_t usedMB = (uint32_t)(usedBytes / (1024 * 1024));
  const uint32_t freeMB = (uint32_t)(freeBytes / (1024 * 1024));
  const uint32_t usagePercent = (totalBytes > 0)
    ? (uint32_t)((usedBytes * 100) / totalBytes)
    : 0;

  Serial.println("--- microSD Storage Information ---");
  Serial.printf("  Total Space: %u MB\n", totalMB);
  Serial.printf("  Used Space:  %u MB\n", usedMB);
  Serial.printf("  Free Space:  %u MB\n", freeMB);
  Serial.printf("  Usage:       %u%%\n", usagePercent);
  Serial.println("-----------------------------------");
}

static bool sdValidateRjvFile(const char* path, Rjv1Header* outHeader) {
  if (!sdCardMounted || path == nullptr) {
    return false;
  }

  File file = SD.open(path, FILE_READ);
  if (!file) {
    return false;
  }

  if (file.isDirectory()) {
    file.close();
    return false;
  }

  const uint64_t actualSize = static_cast<uint64_t>(file.size());
  if (actualSize < sizeof(Rjv1Header)) {
    file.close();
    return false;
  }

  Rjv1Header header = {};
  const size_t bytesRead = file.read(reinterpret_cast<uint8_t*>(&header), sizeof(Rjv1Header));
  file.close();

  if (bytesRead != sizeof(Rjv1Header)) {
    return false;
  }

  if (memcmp(header.magic, "RJV1", 4) != 0) {
    return false;
  }

  if (header.version != RJV1_VERSION ||
      header.headerSize != RJV1_HEADER_SIZE ||
      header.width != RJV1_WIDTH ||
      header.height != RJV1_HEIGHT ||
      header.pixelFormat != RJV1_PIXEL_FORMAT_MONO_1BPP ||
      header.frameSize != RJV1_FRAME_SIZE) {
    return false;
  }

  if (header.fps != 1 && header.fps != 2 && header.fps != 5 && header.fps != 10) {
    return false;
  }

  if (header.frameCount < 1 || header.frameCount > RJV1_MAX_FRAMES) {
    return false;
  }

  if (header.durationMs < 1 || header.durationMs > RJV1_MAX_DURATION_MS) {
    return false;
  }

  if (header.flags != 0) {
    return false;
  }

  const uint64_t expectedSize = static_cast<uint64_t>(header.headerSize) +
    (static_cast<uint64_t>(header.frameCount) * static_cast<uint64_t>(header.frameSize));

  if (actualSize != expectedSize) {
    return false;
  }

  if (outHeader != nullptr) {
    *outHeader = header;
  }

  return true;
}

static constexpr size_t MAX_VIDEO_NAME_LEN = 36;

// =============================================================================
// RJV1 Video Playback System
// =============================================================================
static constexpr uint8_t MAX_VIDEO_PLAYLIST = 16;
static char videoPlaylist[MAX_VIDEO_PLAYLIST][MAX_VIDEO_NAME_LEN] = {};
static uint8_t videoPlaylistCount = 0;
static uint8_t videoPlaylistIndex = 0;

struct CachedLocalVideo {
  char name[MAX_VIDEO_NAME_LEN];
  uint8_t videoId[8];
  uint32_t fileSize;
};
static CachedLocalVideo cachedLocalVideos[MAX_VIDEO_PLAYLIST] = {};

static uint8_t videoFrameBuffer[RJV1_FRAME_SIZE] = {};
static File activeVideoFile;
static Rjv1Header activeVideoHeader = {};
static uint32_t activeVideoCurrentFrame = 0;
static uint32_t videoFrameIntervalMs = 100;
static uint32_t nextFrameDueAt = 0;
static uint32_t videoErrorAt = 0;
static bool videoPlaybackSuspendedForSync = false;
static char suspendedVideoName[MAX_VIDEO_NAME_LEN] = {};
static uint32_t suspendedVideoFrame = 0;

static uint8_t populateVideoPlaylist() {
  videoPlaylistCount = 0;
  memset(cachedLocalVideos, 0, sizeof(cachedLocalVideos));
  if (!sdCardMounted) {
    return 0;
  }

  if (!SD.exists(RJV_VIDEO_DIR)) {
    Serial.printf("Video playlist: %s directory not found\n", RJV_VIDEO_DIR);
    return 0;
  }

  File dir = SD.open(RJV_VIDEO_DIR);
  if (!dir || !dir.isDirectory()) {
    if (dir) dir.close();
    return 0;
  }

  static constexpr uint8_t MAX_CANDIDATE_VIDEOS = 32;
  char candidateNames[MAX_CANDIDATE_VIDEOS][MAX_VIDEO_NAME_LEN];
  uint8_t candidateCount = 0;

  File file = dir.openNextFile();
  while (file && candidateCount < MAX_CANDIDATE_VIDEOS) {
    if (!file.isDirectory()) {
      const char* rawName = file.name();
      const char* baseName = strrchr(rawName, '/');
      baseName = (baseName != nullptr) ? (baseName + 1) : rawName;
      const size_t nameLen = strlen(baseName);
      if (nameLen >= 4 && strcasecmp(baseName + nameLen - 4, ".rjv") == 0) {
        snprintf(candidateNames[candidateCount], MAX_VIDEO_NAME_LEN, "%s", baseName);
        candidateCount++;
      }
    }
    file.close();
    file = dir.openNextFile();
  }
  if (file) {
    file.close();
  }
  dir.close();

  for (uint8_t i = 0; i < candidateCount && videoPlaylistCount < MAX_VIDEO_PLAYLIST; i++) {
    char fullPath[128];
    snprintf(fullPath, sizeof(fullPath), "%s/%s", RJV_VIDEO_DIR, candidateNames[i]);
    Rjv1Header header = {};
    if (sdValidateRjvFile(fullPath, &header)) {
      snprintf(videoPlaylist[videoPlaylistCount], MAX_VIDEO_NAME_LEN, "%s", candidateNames[i]);
      snprintf(cachedLocalVideos[videoPlaylistCount].name, MAX_VIDEO_NAME_LEN, "%s", candidateNames[i]);
      memcpy(cachedLocalVideos[videoPlaylistCount].videoId, header.videoId, 8);
      cachedLocalVideos[videoPlaylistCount].fileSize = 40 + (header.frameCount * RJV1_FRAME_SIZE);
      videoPlaylistCount++;
    }
  }

  return videoPlaylistCount;
}

static void stopVideoPlayback() {
  if (activeVideoFile) {
    activeVideoFile.close();
  }
  videoPlaying = false;
  videoTouchPending = false;
}

static bool playVideoByIndex(uint8_t index, uint32_t startFrame) {
  if (!sdCardMounted || index >= videoPlaylistCount) {
    return false;
  }

  if (activeVideoFile) {
    activeVideoFile.close();
  }

  char fullPath[128];
  snprintf(fullPath, sizeof(fullPath), "%s/%s", RJV_VIDEO_DIR, videoPlaylist[index]);

  activeVideoFile = SD.open(fullPath, FILE_READ);
  if (!activeVideoFile) {
    Serial.printf("Video playback: Failed to open %s\n", fullPath);
    stopVideoPlayback();
    return false;
  }

  const size_t bytesRead = activeVideoFile.read(reinterpret_cast<uint8_t*>(&activeVideoHeader), sizeof(Rjv1Header));
  if (bytesRead != sizeof(Rjv1Header)) {
    Serial.println("Video playback: Incomplete header read");
    stopVideoPlayback();
    return false;
  }

  if (activeVideoHeader.fps != 1 && activeVideoHeader.fps != 2 &&
      activeVideoHeader.fps != 5 && activeVideoHeader.fps != 10) {
    activeVideoHeader.fps = 10;
  }

  videoFrameIntervalMs = 1000 / activeVideoHeader.fps;
  videoTouchPending = false;

  uint32_t targetFrame = startFrame;
  if (targetFrame >= activeVideoHeader.frameCount) {
    targetFrame = 0;
  }

  if (targetFrame > 0) {
    const uint32_t frameOffset = sizeof(Rjv1Header) + (targetFrame * RJV1_FRAME_SIZE);
    if (!activeVideoFile.seek(frameOffset)) {
      Serial.printf("Video playback: Seek to frame %u failed, falling back to frame 0\n",
                    static_cast<unsigned int>(targetFrame));
      targetFrame = 0;
      if (!activeVideoFile.seek(sizeof(Rjv1Header))) {
        Serial.println("Video playback: Seek to initial frame failed");
        stopVideoPlayback();
        return false;
      }
    }
  }

  const size_t frameBytes = activeVideoFile.read(videoFrameBuffer, RJV1_FRAME_SIZE);
  if (frameBytes != RJV1_FRAME_SIZE) {
    Serial.println("Video playback: Failed to read frame");
    stopVideoPlayback();
    return false;
  }

  oled.begin();
  oled.clearBuffer();
  oled.drawBitmap(0, 0, 16, 64, videoFrameBuffer);
  sendFullOledBuffer();

  activeVideoCurrentFrame = targetFrame + 1;
  nextFrameDueAt = millis() + videoFrameIntervalMs;
  videoPlaying = true;

  Serial.printf("Video playback started: %s (%u FPS, %u frames, frame %u)\n",
    videoPlaylist[index],
    static_cast<unsigned int>(activeVideoHeader.fps),
    static_cast<unsigned int>(activeVideoHeader.frameCount),
    static_cast<unsigned int>(targetFrame));

  return true;
}

static void playNextVideo() {
  if (videoPlaylistCount == 0) {
    stopVideoPlayback();
    enterForegroundMode();
    return;
  }

  videoPlaylistIndex = (videoPlaylistIndex + 1) % videoPlaylistCount;
  if (!playVideoByIndex(videoPlaylistIndex)) {
    stopVideoPlayback();
    enterForegroundMode();
  }
}

static void startVideoMode() {
  bool isSyncing = false;
  taskENTER_CRITICAL(&heartbeatMux);
  isSyncing = cloudSyncInProgress;
  taskEXIT_CRITICAL(&heartbeatMux);

  if (isSyncing) {
    oled.clearBuffer();
    oled.setFont(u8g2_font_6x12_tf);
    oled.drawStr(26, 28, "Cloud Sync");
    oled.drawStr(16, 46, "In Progress...");
    sendFullOledBuffer();
    screenMode = ScreenMode::VideoError;
    videoErrorAt = millis();
    return;
  }

  if (!sdCardMounted) {
    oled.clearBuffer();
    oled.setFont(u8g2_font_6x12_tf);
    oled.drawStr(12, 28, "microSD Card");
    oled.drawStr(22, 46, "Not Detected");
    sendFullOledBuffer();
    screenMode = ScreenMode::VideoError;
    videoErrorAt = millis();
    return;
  }

  if (!SD.exists(RJV_VIDEO_DIR)) {
    oled.clearBuffer();
    oled.setFont(u8g2_font_6x12_tf);
    oled.drawStr(22, 28, "/videos Folder");
    oled.drawStr(37, 46, "Not Found");
    sendFullOledBuffer();
    screenMode = ScreenMode::VideoError;
    videoErrorAt = millis();
    return;
  }

  populateVideoPlaylist();

  if (videoPlaylistCount == 0) {
    oled.clearBuffer();
    oled.setFont(u8g2_font_6x12_tf);
    oled.drawStr(16, 28, "No RJV Videos");
    oled.drawStr(16, 46, "Returning to menu");
    sendFullOledBuffer();
    screenMode = ScreenMode::VideoError;
    videoErrorAt = millis();
    return;
  }

  videoPlaylistIndex = 0;
  if (playVideoByIndex(0)) {
    screenMode = ScreenMode::VideoPlaying;
  } else {
    enterForegroundMode();
  }
}

static void processVideoPlayback() {
  if (audioRecordingActive || !videoPlaying || !activeVideoFile) {
    return;
  }

  const uint32_t now = millis();

  if ((int32_t)(now - nextFrameDueAt) >= 0) {
    if (activeVideoCurrentFrame >= activeVideoHeader.frameCount) {
      if (!activeVideoFile.seek(sizeof(Rjv1Header))) {
        Serial.println("Video playback: Loop seek failed");
        stopVideoPlayback();
        enterForegroundMode();
        return;
      }
      activeVideoCurrentFrame = 0;
    }

    const size_t bytesRead = activeVideoFile.read(videoFrameBuffer, RJV1_FRAME_SIZE);
    if (bytesRead != RJV1_FRAME_SIZE) {
      Serial.println("Video playback: Frame read error");
      stopVideoPlayback();
      enterForegroundMode();
      return;
    }

    oled.clearBuffer();
    oled.drawBitmap(0, 0, 16, 64, videoFrameBuffer);
    sendFullOledBuffer();

    activeVideoCurrentFrame++;
    nextFrameDueAt += videoFrameIntervalMs;

    if ((int32_t)(now - nextFrameDueAt) > static_cast<int32_t>(videoFrameIntervalMs * 2)) {
      nextFrameDueAt = now + videoFrameIntervalMs;
    }
  }
}

// =============================================================================
// Cloud Video Synchronization System
// =============================================================================
static constexpr uint32_t VIDEO_SYNC_INTERVAL_MS = 900000; // 15 minutes
static constexpr uint8_t MAX_CLOUD_SYNC_INVENTORY = 50;
static constexpr uint32_t MIN_RJV1_SYNC_FILE_SIZE = 1064;    // 40 header + 1 * 1024
static constexpr uint32_t MAX_RJV1_SYNC_FILE_SIZE = 614440;  // 40 header + 600 * 1024
static constexpr size_t MAX_RJV1_SYNC_RESPONSE_SIZE = 32768; // 32 KB maximum response

static uint32_t lastVideoSyncAttemptAt = 0;

struct CloudVideoItem {
  char videoId[17];
  char filename[MAX_VIDEO_NAME_LEN];
  uint32_t fileSize;
  String downloadUrl;
};

static bool isValidSyncHex16(const char* s) {
  if (s == nullptr) return false;
  if (strlen(s) != 16) return false;
  for (size_t i = 0; i < 16; ++i) {
    const char c = s[i];
    const bool isHex = (c >= '0' && c <= '9') ||
                       (c >= 'a' && c <= 'f') ||
                       (c >= 'A' && c <= 'F');
    if (!isHex) return false;
  }
  return true;
}

static bool isValidSyncFilename(const char* name) {
  if (name == nullptr) return false;
  const size_t len = strlen(name);
  if (len < 5 || len > 35) return false;
  if (strcasecmp(name + len - 4, ".rjv") != 0) return false;
  if (strchr(name, '/') != nullptr || strchr(name, '\\') != nullptr) return false;
  if (strstr(name, "..") != nullptr) return false;
  for (size_t i = 0; i < len; ++i) {
    const char c = name[i];
    if (c == ':' || c == '*' || c == '?' || c == '"' || c == '<' || c == '>' || c == '|') {
      return false;
    }
    if (static_cast<unsigned char>(c) < 32 || static_cast<unsigned char>(c) > 126) {
      return false;
    }
  }
  return true;
}

static bool isValidSyncFileSize(uint32_t size) {
  return size >= MIN_RJV1_SYNC_FILE_SIZE && size <= MAX_RJV1_SYNC_FILE_SIZE;
}

static bool isValidSyncHttpsUrl(const char* url) {
  if (url == nullptr) return false;
  const size_t len = strlen(url);
  if (len < 10 || len > 1024) return false;
  return strncmp(url, "https://", 8) == 0;
}

static bool isMatchingCachedLocalVideo(
  const char* filename,
  const char* cloudVideoId,
  uint32_t cloudFileSize
) {
  for (uint8_t i = 0; i < videoPlaylistCount; ++i) {
    if (strcasecmp(cachedLocalVideos[i].name, filename) == 0) {
      char localHexId[17] = {};
      for (size_t b = 0; b < 8; ++b) {
        snprintf(localHexId + (b * 2), 3, "%02x", cachedLocalVideos[i].videoId[b]);
      }
      if (strcasecmp(localHexId, cloudVideoId) == 0 &&
          cachedLocalVideos[i].fileSize == cloudFileSize) {
        return true;
      }
      return false;
    }
  }
  return false;
}

static void formatHex16(const uint8_t* inBytes, char* outHex) {
  static const char hexChars[] = "0123456789abcdef";
  for (uint8_t b = 0; b < 8; ++b) {
    outHex[b * 2] = hexChars[(inBytes[b] >> 4) & 0x0F];
    outHex[(b * 2) + 1] = hexChars[inBytes[b] & 0x0F];
  }
  outHex[16] = '\0';
}

static void configureSyncHttp(HTTPClient& http) {
  http.setConnectTimeout(10000);
  http.setTimeout(15000);
  http.setFollowRedirects(HTTPC_DISABLE_FOLLOW_REDIRECTS);
}

static bool isLocalVideoMatching(
  const char* filename,
  const char* cloudVideoId,
  uint32_t cloudFileSize
) {
  char fullPath[128];
  snprintf(fullPath, sizeof(fullPath), "%s/%s", RJV_VIDEO_DIR, filename);

  if (!SD.exists(fullPath)) {
    return false;
  }

  Rjv1Header localHeader = {};
  if (!sdValidateRjvFile(fullPath, &localHeader)) {
    return false;
  }

  char localHexId[17] = {};
  formatHex16(localHeader.videoId, localHexId);

  const uint32_t actualLocalSize = 40 + (localHeader.frameCount * RJV1_FRAME_SIZE);
  if (strcasecmp(localHexId, cloudVideoId) != 0) {
    return false;
  }
  if (actualLocalSize != cloudFileSize) {
    return false;
  }

  return true;
}

static void drawCloudSyncScreen(const char* detail) {
  oled.clearBuffer();
  oled.setFont(u8g2_font_6x12_tf);
  oled.drawStr(32, 24, "Cloud Sync");
  oled.drawStr(24, 42, "Downloading...");
  if (detail != nullptr && detail[0] != '\0') {
    oled.drawStr(16, 58, detail);
  }
  sendFullOledBuffer();
}

static bool downloadCloudVideoFile(
  NetworkClientSecure& secureClient,
  const String& url,
  uint32_t expectedSize,
  const char* tmpPath
) {
  HTTPClient downloadHttp;
  configureSyncHttp(downloadHttp);

  if (!downloadHttp.begin(secureClient, url)) {
    Serial.println("Sync: GET init fail");
    return false;
  }

  const int httpStatus = downloadHttp.GET();
  if (httpStatus != 200) {
    Serial.printf("Sync: GET %d\n", httpStatus);
    downloadHttp.end();
    return false;
  }

  const int contentLength = downloadHttp.getSize();
  if (contentLength != static_cast<int>(expectedSize)) {
    Serial.printf("Sync: len %d != %u\n", contentLength, (unsigned)expectedSize);
    downloadHttp.end();
    return false;
  }

  File tmpFile = SD.open(tmpPath, FILE_WRITE);
  if (!tmpFile) {
    Serial.printf("Sync: open %s fail\n", tmpPath);
    downloadHttp.end();
    return false;
  }

  WiFiClient* stream = downloadHttp.getStreamPtr();
  if (stream == nullptr) {
    Serial.println("Sync: null stream");
    tmpFile.close();
    downloadHttp.end();
    return false;
  }

  static constexpr size_t STREAM_BUFFER_SIZE = 512;
  uint8_t buffer[STREAM_BUFFER_SIZE];
  uint32_t totalBytesWritten = 0;
  uint32_t lastDataAt = millis();
  bool writeError = false;

  while ((downloadHttp.connected() || stream->available() > 0) && (totalBytesWritten < expectedSize)) {
    const size_t availableBytes = stream->available();
    if (availableBytes > 0) {
      size_t bytesToRead = (availableBytes > STREAM_BUFFER_SIZE) ? STREAM_BUFFER_SIZE : availableBytes;
      if (totalBytesWritten + bytesToRead > expectedSize) {
        bytesToRead = expectedSize - totalBytesWritten;
      }
      const int bytesRead = stream->readBytes(buffer, bytesToRead);
      if (bytesRead > 0) {
        const size_t written = tmpFile.write(buffer, bytesRead);
        if (written != static_cast<size_t>(bytesRead)) {
          Serial.println("Sync: SD write err");
          writeError = true;
          break;
        }
        totalBytesWritten += written;
        lastDataAt = millis();
      }
    } else {
      if ((uint32_t)(millis() - lastDataAt) > 10000) {
        Serial.println("Sync: stream timeout");
        break;
      }
      vTaskDelay(pdMS_TO_TICKS(5));
    }
    yield();
  }

  tmpFile.flush();
  tmpFile.close();
  downloadHttp.end();

  if (writeError || totalBytesWritten != expectedSize) {
    Serial.printf("Sync: incomplete download (%u of %u bytes)\n",
      static_cast<unsigned int>(totalBytesWritten),
      static_cast<unsigned int>(expectedSize));
    if (SD.exists(tmpPath)) {
      SD.remove(tmpPath);
    }
    return false;
  }

  return true;
}

static void suspendPlaybackForTransfer() {
  if (videoPlaying) {
    Serial.println("Sync: pause play");
    if (!videoPlaybackSuspendedForSync) {
      videoPlaybackSuspendedForSync = true;
      if (videoPlaylistIndex < videoPlaylistCount) {
        snprintf(suspendedVideoName, sizeof(suspendedVideoName), "%s", videoPlaylist[videoPlaylistIndex]);
      } else {
        suspendedVideoName[0] = '\0';
      }
      suspendedVideoFrame = activeVideoCurrentFrame;
    }
    stopVideoPlayback();
    screenMode = ScreenMode::Normal;
  }
}

static bool uploadCloudVideoFile(
  NetworkClientSecure& secureClient,
  const String& uploadUrl,
  const char* filePath,
  uint32_t expectedSize
) {
  File localFile = SD.open(filePath, FILE_READ);
  if (!localFile) {
    return false;
  }

  HTTPClient uploadHttp;
  configureSyncHttp(uploadHttp);

  if (!uploadHttp.begin(secureClient, uploadUrl)) {
    localFile.close();
    return false;
  }

  uploadHttp.addHeader("Content-Type", "application/octet-stream");

  const int httpStatus = uploadHttp.sendRequest("PUT", &localFile, expectedSize);

  const uint32_t bytesRead = localFile.position();
  localFile.close();
  uploadHttp.end();

  return (httpStatus == 200 || httpStatus == 201) && (bytesRead == expectedSize);
}

static int postDeviceVideoUpload(
  NetworkClientSecure& secureClient,
  const char* jsonPayload,
  String& outResponse
) {
  String token;
  if (!readStoredDeviceToken(token)) {
    clearSensitiveString(token);
    return -1;
  }

  HTTPClient http;
  configureSyncHttp(http);

  if (!http.begin(secureClient, SUPABASE_ROOT_URL "functions/v1/device-video-upload")) {
    clearSensitiveString(token);
    return -1;
  }

  http.addHeader("Authorization", String("Bearer ") + token);
  clearSensitiveString(token);
  http.addHeader("Content-Type", "application/json");

  const int httpStatus = http.POST(reinterpret_cast<uint8_t*>(const_cast<char*>(jsonPayload)), strlen(jsonPayload));

  if (httpStatus > 0) {
    outResponse = http.getString();
  }

  http.end();
  return httpStatus;
}

static bool isVideoIdInCloudInventory(cJSON* videosArray, const char* hexVideoId) {
  if (videosArray == nullptr || !cJSON_IsArray(videosArray) || hexVideoId == nullptr) {
    return false;
  }
  const int count = cJSON_GetArraySize(videosArray);
  for (int i = 0; i < count; ++i) {
    cJSON* item = cJSON_GetArrayItem(videosArray, i);
    if (!cJSON_IsObject(item)) continue;
    cJSON* vid = cJSON_GetObjectItemCaseSensitive(item, "video_id");
    if (cJSON_IsString(vid) && vid->valuestring != nullptr) {
      if (strcasecmp(vid->valuestring, hexVideoId) == 0) {
        return true;
      }
    }
  }
  return false;
}

static bool applyCanonicalFilename(
  uint8_t playlistIdx,
  char* currentFilename,
  const char* canonicalName,
  char* fullPath,
  size_t fullPathLen
) {
  if (currentFilename == nullptr || canonicalName == nullptr || strcmp(currentFilename, canonicalName) == 0) {
    return true;
  }

  char targetPath[96];
  snprintf(targetPath, sizeof(targetPath), "%s/%s", RJV_VIDEO_DIR, canonicalName);

  if (!SD.exists(fullPath) || SD.exists(targetPath) || !SD.rename(fullPath, targetPath)) {
    return false;
  }

  Serial.printf("Sync: %s\n", canonicalName);
  if (strcmp(suspendedVideoName, currentFilename) == 0) {
    snprintf(suspendedVideoName, sizeof(suspendedVideoName), "%s", canonicalName);
  }
  snprintf(cachedLocalVideos[playlistIdx].name, MAX_VIDEO_NAME_LEN, "%s", canonicalName);
  snprintf(videoPlaylist[playlistIdx], MAX_VIDEO_NAME_LEN, "%s", canonicalName);
  snprintf(currentFilename, MAX_VIDEO_NAME_LEN, "%s", canonicalName);
  if (fullPath != nullptr && fullPathLen > 0) {
    snprintf(fullPath, fullPathLen, "%s", targetPath);
  }
  return true;
}

static void executeVideoSync() {
  if (audioRecordingActive) {
    return;
  }
  String token;
  if (!readStoredDeviceToken(token)) {
    clearSensitiveString(token);
    return;
  }

  if (WiFi.status() != WL_CONNECTED) {
    clearSensitiveString(token);
    return;
  }

  time_t synchronizedTime = 0;
  if (!waitForNtpSyncIfNeeded(&synchronizedTime, HTTPS_DIAGNOSTIC_TIME_SYNC_TIMEOUT_MS)) {
    Serial.println("Sync: SNTP fail");
    clearSensitiveString(token);
    return;
  }

  NetworkClientSecure secureClient;
  secureClient.useBuiltinCACertBundle();
  secureClient.setHandshakeTimeout(10);

  HTTPClient http;
  configureSyncHttp(http);

  if (!http.begin(secureClient, SUPABASE_ROOT_URL "functions/v1/device-video-sync")) {
    Serial.println("Sync: HTTPS fail");
    clearSensitiveString(token);
    http.end();
    secureClient.stop();
    return;
  }

  http.addHeader("Authorization", String("Bearer ") + token);
  clearSensitiveString(token);
  http.addHeader("Content-Type", "application/json");

  const int httpStatus = http.POST("{}");
  if (httpStatus <= 0) {
    Serial.printf("Sync: net err %d\n", httpStatus);
    http.end();
    secureClient.stop();
    return;
  }

  if (httpStatus != 200) {
    Serial.printf("Sync: HTTP %d\n", httpStatus);
    http.end();
    secureClient.stop();
    return;
  }

  const int declaredSize = http.getSize();
  if (declaredSize > static_cast<int>(MAX_RJV1_SYNC_RESPONSE_SIZE)) {
    Serial.printf("Sync: declared Content-Length (%d B) exceeds %u limit\n",
      declaredSize, static_cast<unsigned int>(MAX_RJV1_SYNC_RESPONSE_SIZE));
    http.end();
    secureClient.stop();
    return;
  }

  String responsePayload = http.getString();
  http.end();

  if (responsePayload.length() == 0 ||
      (declaredSize > 0 && responsePayload.length() != static_cast<size_t>(declaredSize))) {
    Serial.println("Sync: read err");
    clearSensitiveString(responsePayload);
    secureClient.stop();
    return;
  }

  cJSON* root = cJSON_Parse(responsePayload.c_str());
  clearSensitiveString(responsePayload);

  if (root == nullptr) {
    Serial.println("Sync: JSON err");
    secureClient.stop();
    return;
  }

  cJSON* okItem = cJSON_GetObjectItemCaseSensitive(root, "ok");
  if (!cJSON_IsTrue(okItem)) {
    Serial.println("Sync: ok != true");
    cJSON_Delete(root);
    secureClient.stop();
    return;
  }

  cJSON* videosArray = cJSON_GetObjectItemCaseSensitive(root, "videos");
  if (!cJSON_IsArray(videosArray)) {
    Serial.println("Sync: not array");
    cJSON_Delete(root);
    secureClient.stop();
    return;
  }

  const int totalItems = cJSON_GetArraySize(videosArray);
  const int processCount = (totalItems > static_cast<int>(MAX_CLOUD_SYNC_INVENTORY))
    ? static_cast<int>(MAX_CLOUD_SYNC_INVENTORY)
    : totalItems;

  uint8_t downloadedCount = 0;
  uint8_t skippedCount = 0;
  uint8_t errorCount = 0;

  for (int i = 0; i < processCount; ++i) {
    cJSON* item = cJSON_GetArrayItem(videosArray, i);
    if (!cJSON_IsObject(item)) continue;

    cJSON* vidItem = cJSON_GetObjectItemCaseSensitive(item, "video_id");
    cJSON* fnItem = cJSON_GetObjectItemCaseSensitive(item, "filename");
    cJSON* szItem = cJSON_GetObjectItemCaseSensitive(item, "file_size");
    cJSON* urlItem = cJSON_GetObjectItemCaseSensitive(item, "download_url");

    if (!cJSON_IsString(vidItem) || !cJSON_IsString(fnItem) ||
        !cJSON_IsNumber(szItem) || !cJSON_IsString(urlItem)) {
      errorCount++;
      continue;
    }

    const char* rawVid = vidItem->valuestring;
    const char* rawFn = fnItem->valuestring;
    const double rawDoubleSize = szItem->valuedouble;
    const char* rawUrl = urlItem->valuestring;

    if (rawDoubleSize < static_cast<double>(MIN_RJV1_SYNC_FILE_SIZE) ||
        rawDoubleSize > static_cast<double>(MAX_RJV1_SYNC_FILE_SIZE)) {
      errorCount++;
      continue;
    }

    const uint32_t rawSize = static_cast<uint32_t>(rawDoubleSize);

    // Validate entry fields
    if (!isValidSyncHex16(rawVid) ||
        !isValidSyncFilename(rawFn) ||
        !isValidSyncFileSize(rawSize) ||
        !isValidSyncHttpsUrl(rawUrl)) {
      Serial.printf("Sync: skip #%d\n", i);
      errorCount++;
      continue;
    }

    CloudVideoItem cloudItem = {};
    snprintf(cloudItem.videoId, sizeof(cloudItem.videoId), "%s", rawVid);
    snprintf(cloudItem.filename, sizeof(cloudItem.filename), "%s", rawFn);
    cloudItem.fileSize = rawSize;
    cloudItem.downloadUrl = String(rawUrl);

    // Compare with local inventory:
    // If playback is active, use ONLY the RAM-cached metadata (zero SD calls!).
    // If playback is not active, check RAM cache first.
    bool isMatch = isMatchingCachedLocalVideo(cloudItem.filename, cloudItem.videoId, cloudItem.fileSize);

    if (isMatch) {
      skippedCount++;
      continue;
    }

    // A transfer is required. Transfer priority over playback:
    // Stop playback and close activeVideoFile BEFORE performing ANY SD operation.
    suspendPlaybackForTransfer();

    char finalPath[128];
    snprintf(finalPath, sizeof(finalPath), "%s/%s", RJV_VIDEO_DIR, cloudItem.filename);
    char bakPath[128];
    snprintf(bakPath, sizeof(bakPath), "%s/%s.bak", RJV_VIDEO_DIR, cloudItem.filename);
    char tmpPath[128];
    snprintf(tmpPath, sizeof(tmpPath), "%s/%s.tmp", RJV_VIDEO_DIR, cloudItem.filename);

    // Check for orphan .bak file when final destination is missing:
    if (!SD.exists(finalPath) && SD.exists(bakPath)) {
      Rjv1Header bakHeader = {};
      if (sdValidateRjvFile(bakPath, &bakHeader)) {
        if (SD.rename(bakPath, finalPath)) {
          Serial.printf("Sync: recovered %s\n", finalPath);
        } else {
          Serial.printf("Sync: restore %s fail\n", bakPath);
        }
      } else {
        Serial.printf("Sync: bad bak %s\n", bakPath);
      }
    }

    // Now that playback is stopped and activeVideoFile is closed, check SD:
    if (isLocalVideoMatching(cloudItem.filename, cloudItem.videoId, cloudItem.fileSize)) {
      skippedCount++;
      // Safe cleanup: finalPath is verified valid, so stale .bak can be safely removed:
      if (SD.exists(bakPath)) {
        SD.remove(bakPath);
      }
      continue;
    }

    // Ensure /videos directory exists now that playback is stopped
    if (!SD.exists(RJV_VIDEO_DIR)) {
      if (!SD.mkdir(RJV_VIDEO_DIR)) {
        Serial.printf("Sync: mkdir %s fail\n", RJV_VIDEO_DIR);
        errorCount++;
        continue;
      }
    }

    drawCloudSyncScreen(cloudItem.filename);

    if (SD.exists(tmpPath)) {
      SD.remove(tmpPath);
    }

    // Clean up .bak ONLY when a valid final file is safely present:
    if (SD.exists(bakPath) && SD.exists(finalPath)) {
      Rjv1Header finalCheckHeader = {};
      if (sdValidateRjvFile(finalPath, &finalCheckHeader)) {
        SD.remove(bakPath);
      }
    }

    Serial.printf("Sync: downloading %s (%u B)...\n",
      cloudItem.filename, static_cast<unsigned int>(cloudItem.fileSize));

    const bool dlOk = downloadCloudVideoFile(
      secureClient,
      cloudItem.downloadUrl,
      cloudItem.fileSize,
      tmpPath
    );

    if (!dlOk) {
      Serial.printf("Sync: get %s fail\n", cloudItem.filename);
      if (SD.exists(tmpPath)) {
        SD.remove(tmpPath);
      }
      errorCount++;
      continue;
    }

    // Validate the downloaded temporary file using the 40-byte RJV1 header logic
    Rjv1Header tmpHeader = {};
    if (!sdValidateRjvFile(tmpPath, &tmpHeader)) {
      Serial.printf("Sync: bad header %s\n", tmpPath);
      SD.remove(tmpPath);
      errorCount++;
      continue;
    }

    char tmpHexId[17] = {};
    formatHex16(tmpHeader.videoId, tmpHexId);
    const uint32_t validatedTmpSize = 40 + (tmpHeader.frameCount * RJV1_FRAME_SIZE);

    if (strcasecmp(tmpHexId, cloudItem.videoId) != 0 ||
        validatedTmpSize != cloudItem.fileSize) {
      Serial.printf("Sync: bad meta %s\n", cloudItem.filename);
      SD.remove(tmpPath);
      errorCount++;
      continue;
    }

    // Safe 2-step backup replacement:
    // a. Rename existing destination to .bak if present
    bool backupCreated = false;
    if (SD.exists(finalPath)) {
      if (SD.exists(bakPath)) {
        SD.remove(bakPath);
      }
      if (!SD.rename(finalPath, bakPath)) {
        Serial.printf("Sync: bak %s fail\n", bakPath);
        SD.remove(tmpPath);
        errorCount++;
        continue;
      }
      backupCreated = true;
    }

    // b. Rename validated .tmp to finalPath
    if (!SD.rename(tmpPath, finalPath)) {
      Serial.printf("Sync: rename %s fail\n", tmpPath);
      SD.remove(tmpPath);
      if (backupCreated) {
        if (!SD.rename(bakPath, finalPath)) {
          Serial.printf("Sync: CRIT restore %s fail\n", bakPath);
        } else {
          Serial.println("Sync: restored bak");
        }
      }
      errorCount++;
      continue;
    }

    // c. Replacement succeeded; valid finalPath is now in place. Remove backup.
    if (backupCreated && SD.exists(bakPath)) {
      if (!SD.remove(bakPath)) {
        Serial.printf("Sync: rm %s fail\n", bakPath);
      }
    }

    Serial.printf("Sync: successfully saved %s (%u B)\n",
      cloudItem.filename, static_cast<unsigned int>(cloudItem.fileSize));
    downloadedCount++;
  }

  if (downloadedCount > 0) {
    populateVideoPlaylist();
  }

  // Upload pass: process valid local RJV files not present in cloud inventory
  uint8_t uploadedCount = 0;
  bool localRenamed = false;
  uint32_t uploadedMask = 0;

  for (uint8_t i = 0; i < videoPlaylistCount; ++i) {
    if (WiFi.status() != WL_CONNECTED) {
      Serial.println("Sync: Wi-Fi lost");
      break;
    }

    if ((uploadedMask & (1UL << i)) != 0) {
      continue;
    }

    char hexVideoId[17] = {};
    formatHex16(cachedLocalVideos[i].videoId, hexVideoId);

    if (isVideoIdInCloudInventory(videosArray, hexVideoId)) {
      continue;
    }

    // Local video absent from cloud inventory: upload candidate
    char currentFilename[MAX_VIDEO_NAME_LEN];
    snprintf(currentFilename, sizeof(currentFilename), "%s", cachedLocalVideos[i].name);

    char fullPath[128];
    snprintf(fullPath, sizeof(fullPath), "%s/%s", RJV_VIDEO_DIR, currentFilename);

    suspendPlaybackForTransfer();

    Rjv1Header localHeader = {};
    if (!sdValidateRjvFile(fullPath, &localHeader)) {
      Serial.printf("Sync: bad rjv %s\n", currentFilename);
      continue;
    }

    const uint32_t expectedFileSize = 40 + (localHeader.frameCount * RJV1_FRAME_SIZE);

    // 1. Send reserve request
    char reservePayload[240];
    snprintf(reservePayload, sizeof(reservePayload),
      "{\"action\":\"reserve\",\"video_id\":\"%s\",\"filename\":\"%s\",\"file_size\":%u,\"frame_count\":%u,\"fps\":%u,\"duration_ms\":%u}",
      hexVideoId, currentFilename,
      static_cast<unsigned int>(expectedFileSize),
      static_cast<unsigned int>(localHeader.frameCount),
      static_cast<unsigned int>(localHeader.fps),
      static_cast<unsigned int>(localHeader.durationMs)
    );

    String reserveResp;
    const int reserveStatus = postDeviceVideoUpload(secureClient, reservePayload, reserveResp);

    if (reserveStatus == 401 || reserveStatus == 403) {
      Serial.println("Sync: unauth");
      break;
    }

    if (reserveStatus == 409 || reserveStatus != 200 || reserveResp.length() == 0) {
      Serial.printf("Sync: res %s fail (%d)\n", currentFilename, reserveStatus);
      continue;
    }

    cJSON* resRoot = cJSON_Parse(reserveResp.c_str());
    if (resRoot == nullptr) continue;

    cJSON* arItem = cJSON_GetObjectItemCaseSensitive(resRoot, "already_ready");
    cJSON* stItem = cJSON_GetObjectItemCaseSensitive(resRoot, "status");
    cJSON* fnItem = cJSON_GetObjectItemCaseSensitive(resRoot, "filename");

    const char* canonicalName = (cJSON_IsString(fnItem) && fnItem->valuestring != nullptr)
      ? fnItem->valuestring
      : currentFilename;

    if (cJSON_IsTrue(arItem) && cJSON_IsString(stItem) && strcmp(stItem->valuestring, "ready") == 0) {
      if (applyCanonicalFilename(i, currentFilename, canonicalName, fullPath, sizeof(fullPath))) {
        localRenamed = true;
      }
      uploadedMask |= (1UL << i);
      cJSON_Delete(resRoot);
      continue;
    }

    cJSON* urlItem = cJSON_GetObjectItemCaseSensitive(resRoot, "upload_url");
    if (!cJSON_IsString(urlItem) || urlItem->valuestring == nullptr) {
      cJSON_Delete(resRoot);
      continue;
    }

    String uploadUrl = String(urlItem->valuestring);

    if (!applyCanonicalFilename(i, currentFilename, canonicalName, fullPath, sizeof(fullPath))) {
      cJSON_Delete(resRoot);
      continue;
    }
    localRenamed = true;
    cJSON_Delete(resRoot);

    // 2. Stream file to Supabase Storage
    Serial.printf("Sync: put %s\n", currentFilename);

    if (!uploadCloudVideoFile(secureClient, uploadUrl, fullPath, expectedFileSize)) {
      Serial.println("Sync: PUT fail");
      continue;
    }

    // 3. Send complete request
    char completePayload[64];
    snprintf(completePayload, sizeof(completePayload),
      "{\"action\":\"complete\",\"video_id\":\"%s\"}", hexVideoId);

    String completeResp;
    const int completeStatus = postDeviceVideoUpload(secureClient, completePayload, completeResp);

    if (completeStatus == 401 || completeStatus == 403) {
      Serial.println("Sync: comp unauth");
      break;
    }

    if (completeStatus != 200 || completeResp.length() == 0) {
      Serial.printf("Sync: comp fail (%d)\n", completeStatus);
      continue;
    }

    cJSON* compRoot = cJSON_Parse(completeResp.c_str());
    if (compRoot == nullptr) continue;

    cJSON* compOk = cJSON_GetObjectItemCaseSensitive(compRoot, "ok");
    cJSON* compSt = cJSON_GetObjectItemCaseSensitive(compRoot, "status");
    cJSON* compAr = cJSON_GetObjectItemCaseSensitive(compRoot, "already_ready");
    cJSON* compFn = cJSON_GetObjectItemCaseSensitive(compRoot, "filename");

    const bool isReady = (cJSON_IsTrue(compOk) &&
      ((cJSON_IsString(compSt) && strcmp(compSt->valuestring, "ready") == 0) || cJSON_IsTrue(compAr)));

    if (isReady) {
      const char* finalCanonical = (cJSON_IsString(compFn) && compFn->valuestring != nullptr)
        ? compFn->valuestring
        : currentFilename;

      if (applyCanonicalFilename(i, currentFilename, finalCanonical, fullPath, sizeof(fullPath))) {
        localRenamed = true;
      }

      uploadedMask |= (1UL << i);
      uploadedCount++;
      Serial.printf("Sync: done %s\n", currentFilename);
    }

    cJSON_Delete(compRoot);
  }

  cJSON_Delete(root);
  secureClient.stop();

  Serial.printf("Video sync complete: %u downloaded, %u uploaded, %u skipped, %u errors\n",
    static_cast<unsigned int>(downloadedCount),
    static_cast<unsigned int>(uploadedCount),
    static_cast<unsigned int>(skippedCount),
    static_cast<unsigned int>(errorCount));

  if (downloadedCount > 0 || uploadedCount > 0 || localRenamed) {
    populateVideoPlaylist();
  }

  if (!videoPlaybackSuspendedForSync && screenMode == ScreenMode::Normal && face != nullptr) {
    showExpression(currentExpression);
  }
}

static void processVideoSync() {
  if (audioRecordingActive) {
    return;
  }
  static bool wasConnected = false;
  const bool isConnected = (WiFi.status() == WL_CONNECTED);

  if (!wasConnected && isConnected) {
    videoSyncInitialPending = true;
  }
  wasConnected = isConnected;

  if (!sdCardMounted || sharingApActive) {
    return;
  }

  if (!isConnected) {
    return;
  }

  const uint32_t now = millis();
  if (!videoSyncInitialPending && lastVideoSyncAttemptAt != 0 &&
      (uint32_t)(now - lastVideoSyncAttemptAt) < VIDEO_SYNC_INTERVAL_MS) {
    return;
  }

  if (!isDeviceRegistered()) {
    return;
  }

  taskENTER_CRITICAL(&heartbeatMux);
  if (heartbeatTaskRunning || cloudSyncInProgress) {
    taskEXIT_CRITICAL(&heartbeatMux);
    return;
  }
  cloudSyncInProgress = true;
  taskEXIT_CRITICAL(&heartbeatMux);

  lastVideoSyncAttemptAt = now;
  videoSyncInitialPending = false;

  executeVideoSync();

  taskENTER_CRITICAL(&heartbeatMux);
  cloudSyncInProgress = false;
  taskEXIT_CRITICAL(&heartbeatMux);

  if (videoPlaybackSuspendedForSync) {
    videoPlaybackSuspendedForSync = false;
    bool resumed = false;

    if (sdCardMounted && videoPlaylistCount > 0 && suspendedVideoName[0] != '\0') {
      int8_t foundIndex = -1;
      for (uint8_t i = 0; i < videoPlaylistCount; ++i) {
        if (strcmp(videoPlaylist[i], suspendedVideoName) == 0) {
          foundIndex = static_cast<int8_t>(i);
          break;
        }
      }

      if (foundIndex >= 0) {
        videoPlaylistIndex = static_cast<uint8_t>(foundIndex);
        if (playVideoByIndex(videoPlaylistIndex, suspendedVideoFrame)) {
          screenMode = ScreenMode::VideoPlaying;
          resumed = true;
          Serial.printf("Sync: resumed playback of %s at frame %u\n",
            suspendedVideoName, static_cast<unsigned int>(suspendedVideoFrame));
        } else {
          Serial.printf("Sync: failed to resume %s; falling back to face\n", suspendedVideoName);
        }
      } else {
        Serial.printf("Sync: previously playing video %s not found in playlist; falling back to face\n",
          suspendedVideoName);
      }
    }

    suspendedVideoName[0] = '\0';
    suspendedVideoFrame = 0;

    if (!resumed) {
      enterForegroundMode();
    }
  }
}

// -----------------------------------------------------------------------------
// GPS Location Cloud Sync (Stage 4)
// -----------------------------------------------------------------------------
static constexpr uint32_t GPS_SYNC_IDLE_INTERVAL_MS = 30000;
static constexpr uint32_t GPS_SYNC_BATCH_INTERVAL_MS = 5000;
static constexpr uint32_t GPS_SYNC_RETRY_INTERVAL_MS = 30000;
static constexpr uint8_t MAX_GPS_SYNC_BATCH = 20;

static uint32_t lastGpsSyncAttemptAt = 0;
static uint32_t nextGpsSyncIntervalMs = 5000;

static uint32_t readGpsSyncOffset() {
  Preferences prefs;
  if (!prefs.begin("rj_gps_sync", true)) {
    return 0;
  }
  uint32_t offset = prefs.getUInt("sync_offset", 0);
  prefs.end();
  return offset;
}

static bool writeGpsSyncOffset(uint32_t newOffset) {
  Preferences prefs;
  if (!prefs.begin("rj_gps_sync", false)) {
    return false;
  }
  const size_t written = prefs.putUInt("sync_offset", newOffset);
  prefs.end();
  return (written > 0);
}

static bool parseGpsCsvLine(const char* line, GpsSyncRecord& outRecord) {
  if (line == nullptr || line[0] == '\0') {
    return false;
  }

  char buf[128];
  size_t len = strlen(line);
  if (len >= sizeof(buf)) {
    return false;
  }
  memcpy(buf, line, len + 1);

  while (len > 0 && (buf[len - 1] == '\r' || buf[len - 1] == '\n' || buf[len - 1] == ' ')) {
    buf[--len] = '\0';
  }
  if (len == 0) {
    return false;
  }

  if (strncmp(buf, "timestamp", 9) == 0 || strncmp(buf, "Date", 4) == 0) {
    return false;
  }

  char* tokens[5] = {nullptr};
  int tokenCount = 0;
  char* p = buf;
  tokens[tokenCount++] = p;

  while (*p != '\0' && tokenCount < 5) {
    if (*p == ',') {
      *p = '\0';
      tokens[tokenCount++] = p + 1;
    }
    p++;
  }

  if (tokenCount != 5) {
    return false;
  }

  if (strchr(tokens[4], ',') != nullptr) {
    return false;
  }

  const char* ts = tokens[0];
  const size_t tsLen = strlen(ts);
  if (tsLen < 19 || tsLen > 24) {
    return false;
  }
  if (ts[0] != '2' || ts[1] != '0' || ts[4] != '-' || ts[7] != '-' || (ts[10] != 'T' && ts[10] != 't')) {
    return false;
  }

  char* endPtr = nullptr;
  const double lat = strtod(tokens[1], &endPtr);
  if (endPtr == tokens[1] || *endPtr != '\0' || isnan(lat) || isinf(lat)) {
    return false;
  }
  if (lat < -90.0 || lat > 90.0) {
    return false;
  }

  endPtr = nullptr;
  const double lon = strtod(tokens[2], &endPtr);
  if (endPtr == tokens[2] || *endPtr != '\0' || isnan(lon) || isinf(lon)) {
    return false;
  }
  if (lon < -180.0 || lon > 180.0) {
    return false;
  }

  const char* altStr = tokens[3];
  bool hasAlt = false;
  float altVal = 0.0f;
  if (altStr[0] != '\0' && strcmp(altStr, "--") != 0 && strcmp(altStr, "null") != 0) {
    endPtr = nullptr;
    const double altParsed = strtod(altStr, &endPtr);
    if (endPtr == altStr || *endPtr != '\0' || isnan(altParsed) || isinf(altParsed)) {
      return false;
    }
    hasAlt = true;
    altVal = static_cast<float>(altParsed);
  }

  endPtr = nullptr;
  const long sats = strtol(tokens[4], &endPtr, 10);
  if (endPtr == tokens[4] || *endPtr != '\0' || sats < 0 || sats > 32767) {
    return false;
  }

  snprintf(outRecord.timestamp, sizeof(outRecord.timestamp), "%s", ts);
  outRecord.latitude = lat;
  outRecord.longitude = lon;
  outRecord.hasAltitude = hasAlt;
  outRecord.altitude = altVal;
  outRecord.satellites = static_cast<int16_t>(sats);

  return true;
}

static bool readNextCsvLine(File& f, char* lineBuf, size_t maxLen, uint32_t& outLineStartPos, uint32_t& outLineEndPos, bool& outIncomplete) {
  outIncomplete = false;
  outLineStartPos = f.position();
  outLineEndPos = outLineStartPos;

  if (!f.available()) {
    return false;
  }

  size_t idx = 0;
  bool foundNewline = false;

  while (f.available()) {
    int c = f.read();
    if (c < 0) {
      break;
    }
    if (c == '\n') {
      foundNewline = true;
      outLineEndPos = f.position();
      break;
    }
    if (idx + 1 < maxLen) {
      lineBuf[idx++] = static_cast<char>(c);
    }
  }

  lineBuf[idx] = '\0';

  if (!foundNewline) {
    outIncomplete = true;
    outLineEndPos = f.position();
    return false;
  }

  return true;
}

static bool readGpsHistoryBatch(GpsSyncRecord* outRecords, uint8_t maxRecords, uint8_t& outCount, uint32_t& outNextOffset) {
  outCount = 0;
  outNextOffset = 0;

  if (!sdCardMounted || !SD.exists(GPS_HISTORY_FILE)) {
    return false;
  }

  File f = SD.open(GPS_HISTORY_FILE, FILE_READ);
  if (!f) {
    return false;
  }

  const size_t fileSize = f.size();
  uint32_t syncOffset = readGpsSyncOffset();

  if (syncOffset > fileSize) {
    Serial.printf("[GPS-SYNC] Cursor %u exceeds file size %u; resetting to 0\n",
                  (unsigned int)syncOffset, (unsigned int)fileSize);
    syncOffset = 0;
    writeGpsSyncOffset(0);
  }

  if (syncOffset == fileSize) {
    outNextOffset = syncOffset;
    f.close();
    return true;
  }

  if (!f.seek(syncOffset)) {
    f.close();
    return false;
  }

  outNextOffset = syncOffset;
  char lineBuf[128];
  uint32_t lineStartPos = 0;
  uint32_t lineEndPos = 0;
  bool incomplete = false;

  while (outCount < maxRecords && f.available()) {
    if (!readNextCsvLine(f, lineBuf, sizeof(lineBuf), lineStartPos, lineEndPos, incomplete)) {
      if (incomplete) {
        f.seek(lineStartPos);
      }
      break;
    }

    if (lineStartPos == 0 && (strncmp(lineBuf, "timestamp", 9) == 0 || strncmp(lineBuf, "Date", 4) == 0)) {
      outNextOffset = lineEndPos;
      continue;
    }

    GpsSyncRecord rec;
    if (parseGpsCsvLine(lineBuf, rec)) {
      outRecords[outCount++] = rec;
      outNextOffset = lineEndPos;
    } else {
      Serial.printf("[GPS-SYNC] Warning: corrupted complete CSV line at offset %u; skipping\n", (unsigned int)lineStartPos);
      outNextOffset = lineEndPos;
    }
  }

  f.close();
  return true;
}

static void executeGpsLocationSync() {
  if (audioRecordingActive) {
    return;
  }
  GpsSyncRecord records[MAX_GPS_SYNC_BATCH];
  uint8_t batchCount = 0;
  uint32_t batchEndOffset = 0;

  const bool readSuccess = readGpsHistoryBatch(records, MAX_GPS_SYNC_BATCH, batchCount, batchEndOffset);
  if (!readSuccess || batchCount == 0) {
    nextGpsSyncIntervalMs = GPS_SYNC_IDLE_INTERVAL_MS;
    return;
  }

  String token;
  if (!readStoredDeviceToken(token)) {
    clearSensitiveString(token);
    nextGpsSyncIntervalMs = GPS_SYNC_RETRY_INTERVAL_MS;
    return;
  }

  if (WiFi.status() != WL_CONNECTED) {
    clearSensitiveString(token);
    nextGpsSyncIntervalMs = GPS_SYNC_RETRY_INTERVAL_MS;
    return;
  }

  time_t synchronizedTime = 0;
  if (!waitForNtpSyncIfNeeded(&synchronizedTime, HTTPS_DIAGNOSTIC_TIME_SYNC_TIMEOUT_MS)) {
    Serial.println("[GPS-SYNC] SNTP fail");
    clearSensitiveString(token);
    nextGpsSyncIntervalMs = GPS_SYNC_RETRY_INTERVAL_MS;
    return;
  }

  String payload;
  payload.reserve(128 + (batchCount * 128));
  payload = "{\"records\":[";
  for (uint8_t i = 0; i < batchCount; ++i) {
    if (i > 0) {
      payload += ',';
    }
    char row[140];
    if (records[i].hasAltitude) {
      snprintf(row, sizeof(row),
               "{\"timestamp\":\"%s\",\"latitude\":%.5f,\"longitude\":%.5f,\"altitude\":%.1f,\"satellites\":%d}",
               records[i].timestamp,
               records[i].latitude,
               records[i].longitude,
               records[i].altitude,
               records[i].satellites);
    } else {
      snprintf(row, sizeof(row),
               "{\"timestamp\":\"%s\",\"latitude\":%.5f,\"longitude\":%.5f,\"altitude\":null,\"satellites\":%d}",
               records[i].timestamp,
               records[i].latitude,
               records[i].longitude,
               records[i].satellites);
    }
    payload += row;
  }
  payload += "]}";

  NetworkClientSecure secureClient;
  secureClient.useBuiltinCACertBundle();
  secureClient.setHandshakeTimeout(10);

  HTTPClient http;
  configureSyncHttp(http);

  if (!http.begin(secureClient, SUPABASE_ROOT_URL "functions/v1/device-location-sync")) {
    Serial.println("[GPS-SYNC] HTTPS init fail");
    clearSensitiveString(token);
    clearSensitiveString(payload);
    http.end();
    secureClient.stop();
    nextGpsSyncIntervalMs = GPS_SYNC_RETRY_INTERVAL_MS;
    return;
  }

  String authHeader = String("Bearer ") + token;
  clearSensitiveString(token);
  http.addHeader("Authorization", authHeader);
  clearSensitiveString(authHeader);
  http.addHeader("Content-Type", "application/json");

  const int httpStatus = http.POST(payload);
  clearSensitiveString(payload);

  if (httpStatus <= 0) {
    Serial.printf("[GPS-SYNC] net err %d\n", httpStatus);
    http.end();
    secureClient.stop();
    nextGpsSyncIntervalMs = GPS_SYNC_RETRY_INTERVAL_MS;
    return;
  }

  if (httpStatus != 200) {
    Serial.printf("[GPS-SYNC] HTTP %d\n", httpStatus);
    http.end();
    secureClient.stop();
    nextGpsSyncIntervalMs = GPS_SYNC_RETRY_INTERVAL_MS;
    return;
  }

  String responsePayload = http.getString();
  http.end();
  secureClient.stop();

  bool success = false;
  cJSON* root = cJSON_Parse(responsePayload.c_str());
  clearSensitiveString(responsePayload);

  if (root != nullptr) {
    cJSON* okItem = cJSON_GetObjectItemCaseSensitive(root, "ok");
    if (cJSON_IsTrue(okItem)) {
      success = true;
    }
    cJSON_Delete(root);
  }

  if (success) {
    writeGpsSyncOffset(batchEndOffset);
    Serial.printf("[GPS-SYNC] Synced %u records, new offset: %u\n",
                  (unsigned int)batchCount, (unsigned int)batchEndOffset);
    if (batchCount >= MAX_GPS_SYNC_BATCH) {
      nextGpsSyncIntervalMs = GPS_SYNC_BATCH_INTERVAL_MS;
    } else {
      nextGpsSyncIntervalMs = GPS_SYNC_IDLE_INTERVAL_MS;
    }
  } else {
    Serial.println("[GPS-SYNC] Response ok != true");
    nextGpsSyncIntervalMs = GPS_SYNC_RETRY_INTERVAL_MS;
  }
}

static void processGpsSync() {
  if (audioRecordingActive) {
    return;
  }
  static bool wasConnected = false;
  const bool isConnected = (WiFi.status() == WL_CONNECTED);

  if (!wasConnected && isConnected) {
    nextGpsSyncIntervalMs = GPS_SYNC_BATCH_INTERVAL_MS;
    lastGpsSyncAttemptAt = 0;
  }
  wasConnected = isConnected;

  if (!sdCardMounted || sharingApActive || videoPlaying) {
    return;
  }

  if (!isConnected) {
    return;
  }

  const uint32_t now = millis();
  if (lastGpsSyncAttemptAt != 0 && (uint32_t)(now - lastGpsSyncAttemptAt) < nextGpsSyncIntervalMs) {
    return;
  }

  if (!isDeviceRegistered()) {
    return;
  }

  taskENTER_CRITICAL(&heartbeatMux);
  if (heartbeatTaskRunning || cloudSyncInProgress) {
    taskEXIT_CRITICAL(&heartbeatMux);
    return;
  }
  cloudSyncInProgress = true;
  taskEXIT_CRITICAL(&heartbeatMux);

  lastGpsSyncAttemptAt = now;

  executeGpsLocationSync();

  taskENTER_CRITICAL(&heartbeatMux);
  cloudSyncInProgress = false;
  taskEXIT_CRITICAL(&heartbeatMux);
}

// =============================================================================
// IST Timezone / Unified NTP & Date/Time, Celebrations, Portal Display Sync
// =============================================================================
static constexpr const char* DISPLAY_NVS_NAMESPACE = "rj_display";
static constexpr const char* DISPLAY_NVS_CACHE_KEY = "cache_v1";
static constexpr const char* DISPLAY_NVS_DISMISS_KEY = "dismiss_v1";
static constexpr uint32_t SCROLL_EDGE_PAUSE_MS = 2000;
static constexpr uint32_t SCROLL_LINE_STEP_MS = 1200;

static rj_display::DisplayController displayController;
static rj_display::DisplaySyncPayload stagedDisplayPayload{};
static volatile bool hasStagedDisplayPayload = false;
static uint32_t lastDisplaySyncAttemptAt = 0;

static rj_display::ForegroundMode renderedForegroundMode = rj_display::ForegroundMode::Eyes;
static bool foregroundForceRedraw = true;
static uint32_t renderedCelebrationId = 0;
static uint8_t renderedCelebrationMatchIdx = 0xFF;
static char renderedCelebrationName[rj_display::MAX_CELEBRATION_NAME_LEN + 1] = {};
static rj_display::CalendarDate renderedCelebrationDate{};
static rj_display::CelebrationTextLayout renderedCelebrationLayout{};
static rj_display::FireworkAnimator celebrationFireworks;

static bool renderedMessageIsInterrupt = false;
static char renderedMessageText[rj_display::MAX_PORTAL_MESSAGE_LEN + 1] = {};
static char renderedMessageUpdatedAt[rj_display::MAX_UPDATED_AT_LEN + 1] = {};
static uint8_t messageScrollOffset = 0;
static uint32_t messageScrollStepAtMs = 0;
static rj_display::WrappedLines messageWrappedCache{};

static int64_t lastDateTimeDrawnEpoch = -1;
static uint32_t lastDateTimeDrawnAtMs = 0;

static void ensureIstTimezoneApplied() {
  setenv("TZ", RJ_TZ_IST, 1);
  tzset();
}

static bool getCurrentIstContext(bool& outValid, rj_display::CalendarDate& outDate, int64_t& outEpoch) {
  time_t nowSec = 0;
  time(&nowSec);
  outEpoch = static_cast<int64_t>(nowSec);
  if (outEpoch < rj_display::VALID_EPOCH_THRESHOLD) {
    outValid = false;
    outDate = rj_display::CalendarDate{};
    return false;
  }
  uint8_t h = 0, m = 0, s = 0;
  outValid = rj_display::epochToIstDateTime(outEpoch, outDate, h, m, s);
  return outValid;
}

static bool ensureIstNtpConfigured(bool forceRetry) {
  ensureIstTimezoneApplied();
  if (WiFi.status() != WL_CONNECTED) {
    return false;
  }

  const uint32_t now = millis();
  bool shouldConfigure = false;

  taskENTER_CRITICAL(&ntpMux);
  if (!ntpConfigured) {
    shouldConfigure = true;
    ntpConfigured = true;
    lastNtpAttemptAtMs = now;
  } else if (forceRetry && (uint32_t)(now - lastNtpAttemptAtMs) >= NTP_RETRY_INTERVAL_MS) {
    shouldConfigure = true;
    lastNtpAttemptAtMs = now;
  }
  taskEXIT_CRITICAL(&ntpMux);

  if (shouldConfigure) {
    configTzTime(RJ_TZ_IST, "pool.ntp.org", "time.cloudflare.com", "time.google.com");
    ensureIstTimezoneApplied();
  }
  return true;
}

static bool waitForNtpSyncIfNeeded(time_t* outTime, uint32_t maxWaitMs) {
  time_t synchronizedTime = 0;
  time(&synchronizedTime);
  if (synchronizedTime >= rj_display::VALID_EPOCH_THRESHOLD) {
    ensureIstTimezoneApplied();
    if (outTime != nullptr) *outTime = synchronizedTime;
    return true;
  }

  if (!ensureIstNtpConfigured(false)) {
    if (outTime != nullptr) *outTime = synchronizedTime;
    return false;
  }

  const uint32_t syncStart = millis();
  while ((uint32_t)(millis() - syncStart) < maxWaitMs) {
    time(&synchronizedTime);
    if (synchronizedTime >= rj_display::VALID_EPOCH_THRESHOLD) {
      ensureIstTimezoneApplied();
      if (outTime != nullptr) *outTime = synchronizedTime;
      return true;
    }
    vTaskDelay(pdMS_TO_TICKS(200));
  }

  if (outTime != nullptr) *outTime = synchronizedTime;
  return (synchronizedTime >= rj_display::VALID_EPOCH_THRESHOLD);
}

static void processIstNtpSync() {
  static bool wasWifiConnected = false;
  const bool isConnected = (WiFi.status() == WL_CONNECTED);

  if (!wasWifiConnected && isConnected) {
    ensureIstNtpConfigured(false);
    displaySyncInitialPending = true;
  }
  wasWifiConnected = isConnected;

  if (!isConnected) {
    return;
  }

  time_t nowSec = 0;
  time(&nowSec);
  if (static_cast<int64_t>(nowSec) < rj_display::VALID_EPOCH_THRESHOLD) {
    ensureIstNtpConfigured(true);
  }
}

static void loadDisplayCacheFromNvs() {
  Preferences prefs;
  if (!prefs.begin(DISPLAY_NVS_NAMESPACE, true)) {
    return;
  }

  rj_display::DisplayNvsCache cache{};
  bool hasCache = false;
  if (prefs.getBytesLength(DISPLAY_NVS_CACHE_KEY) == sizeof(cache)) {
    hasCache = (prefs.getBytes(DISPLAY_NVS_CACHE_KEY, &cache, sizeof(cache)) == sizeof(cache));
  }

  rj_display::DismissalNvsRecord dismissRec{};
  bool hasDismiss = false;
  if (prefs.getBytesLength(DISPLAY_NVS_DISMISS_KEY) == sizeof(dismissRec)) {
    hasDismiss = (prefs.getBytes(DISPLAY_NVS_DISMISS_KEY, &dismissRec, sizeof(dismissRec)) == sizeof(dismissRec));
  }

  prefs.end();

  if (hasCache || hasDismiss) {
    displayController.loadFromNvs(
      hasCache ? cache : rj_display::DisplayNvsCache{},
      hasDismiss ? &dismissRec : nullptr
    );
    Serial.printf("[DISPLAY] Loaded NVS cache (%u celebrations, msgEnabled=%s, dismissed=%s)\n",
                  static_cast<unsigned int>(displayController.totalCelebrationCount()),
                  displayController.message().enabled ? "yes" : "no",
                  displayController.isDismissedActive() ? "yes" : "no");
  }
}

static void saveDisplayCacheIfChanged() {
  rj_display::DisplayNvsCache nextCache{};
  displayController.exportNvsCache(nextCache);

  Preferences prefs;
  if (!prefs.begin(DISPLAY_NVS_NAMESPACE, false)) {
    return;
  }

  rj_display::DisplayNvsCache existing{};
  const size_t existingLen = prefs.getBytesLength(DISPLAY_NVS_CACHE_KEY);
  bool identical = false;
  if (existingLen == sizeof(existing) &&
      prefs.getBytes(DISPLAY_NVS_CACHE_KEY, &existing, sizeof(existing)) == sizeof(existing)) {
    identical = (memcmp(&existing, &nextCache, sizeof(nextCache)) == 0);
  }

  if (!identical) {
    prefs.putBytes(DISPLAY_NVS_CACHE_KEY, &nextCache, sizeof(nextCache));
  }
  prefs.end();
}

static void saveDisplayDismissalState() {
  rj_display::DismissalNvsRecord rec{};
  displayController.exportDismissalRecord(rec);

  Preferences prefs;
  if (!prefs.begin(DISPLAY_NVS_NAMESPACE, false)) {
    return;
  }
  if (rec.active != 0) {
    prefs.putBytes(DISPLAY_NVS_DISMISS_KEY, &rec, sizeof(rec));
  } else {
    removePreferenceKey(prefs, DISPLAY_NVS_DISMISS_KEY);
  }
  prefs.end();
}

static void executeDisplaySync() {
  String token;
  if (!readStoredDeviceToken(token)) {
    clearSensitiveString(token);
    return;
  }

  if (WiFi.status() != WL_CONNECTED) {
    clearSensitiveString(token);
    return;
  }

  time_t synchronizedTime = 0;
  time(&synchronizedTime);
  if (static_cast<int64_t>(synchronizedTime) < rj_display::VALID_EPOCH_THRESHOLD) {
    Serial.println("[DISPLAY-SYNC] Deferred: system time not synced");
    clearSensitiveString(token);
    return;
  }
  ensureIstTimezoneApplied();

  static constexpr uint8_t maxAttempts = 3;
  static constexpr uint32_t retryDelaysMs[2] = { 2000, 4000 };
  const char* emptyBody = "{}";

  int httpStatus = -1;
  String responsePayload;
  int declaredSize = -1;

  for (uint8_t attempt = 1; attempt <= maxAttempts; ++attempt) {
    if (WiFi.status() != WL_CONNECTED) {
      httpStatus = -1;
      break;
    }

    if (attempt > 1) {
      vTaskDelay(pdMS_TO_TICKS(10));
    }

    NetworkClientSecure secureClient;
    secureClient.useBuiltinCACertBundle();
    secureClient.setHandshakeTimeout(10);

    HTTPClient http;
    configureSyncHttp(http);

    if (!http.begin(secureClient, SUPABASE_ROOT_URL "functions/v1/device-display-sync")) {
      Serial.printf("[DISPLAY-SYNC] HTTPS init failed (attempt %u/%u)\n",
                    static_cast<unsigned int>(attempt),
                    static_cast<unsigned int>(maxAttempts));
      http.end();
      secureClient.stop();
      httpStatus = -1;
    } else {
      if (attempt == 1) {
        String authHeader = String("Bearer ") + token;
        http.addHeader("Authorization", authHeader);
        clearSensitiveString(authHeader);
      } else {
        String retryAuth = String("Bearer ") + token;
        http.addHeader("Authorization", retryAuth);
        clearSensitiveString(retryAuth);
      }
      http.addHeader("Content-Type", "application/json");

      httpStatus = http.POST(reinterpret_cast<uint8_t*>(const_cast<char*>(emptyBody)), strlen(emptyBody));
      if (httpStatus > 0) {
        if (httpStatus == 200) {
          declaredSize = http.getSize();
          if (declaredSize > static_cast<int>(rj_display::MAX_DISPLAY_SYNC_RESPONSE_BYTES)) {
            Serial.printf("[DISPLAY-SYNC] payload too large (%d B)\n", declaredSize);
            http.end();
            secureClient.stop();
            clearSensitiveString(token);
            return;
          }
          responsePayload = http.getString();
        }
        http.end();
        secureClient.stop();
        break;
      }

      char tlsErrBuf[64] = {};
      const int tlsErrCode = secureClient.lastError(tlsErrBuf, sizeof(tlsErrBuf));
      tlsErrBuf[sizeof(tlsErrBuf) - 1] = '\0';

      if (attempt < maxAttempts) {
        if (tlsErrCode != 0 && tlsErrBuf[0] != '\0') {
          Serial.printf("[DISPLAY-SYNC] attempt %u/%u net err %d (%s, TLS: %d %s), retrying...\n",
                        static_cast<unsigned int>(attempt),
                        static_cast<unsigned int>(maxAttempts),
                        httpStatus, http.errorToString(httpStatus).c_str(), tlsErrCode, tlsErrBuf);
        } else {
          Serial.printf("[DISPLAY-SYNC] attempt %u/%u net err %d (%s), retrying...\n",
                        static_cast<unsigned int>(attempt),
                        static_cast<unsigned int>(maxAttempts),
                        httpStatus, http.errorToString(httpStatus).c_str());
        }
      } else {
        if (tlsErrCode != 0 && tlsErrBuf[0] != '\0') {
          Serial.printf("[DISPLAY-SYNC] net err %d (%s, TLS: %d %s)\n",
                        httpStatus, http.errorToString(httpStatus).c_str(), tlsErrCode, tlsErrBuf);
        } else {
          Serial.printf("[DISPLAY-SYNC] net err %d (%s)\n",
                        httpStatus, http.errorToString(httpStatus).c_str());
        }
      }

      http.end();
      secureClient.stop();
      vTaskDelay(pdMS_TO_TICKS(50));
    }

    if (attempt < maxAttempts) {
      static constexpr uint32_t retryYieldSliceMs = 250;
      uint32_t remainingDelayMs = retryDelaysMs[attempt - 1];
      while (remainingDelayMs > 0 && WiFi.status() == WL_CONNECTED) {
        const uint32_t sliceMs = (remainingDelayMs > retryYieldSliceMs) ? retryYieldSliceMs : remainingDelayMs;
        vTaskDelay(pdMS_TO_TICKS(sliceMs));
        remainingDelayMs -= sliceMs;
      }
    }
  }

  clearSensitiveString(token);

  if (httpStatus <= 0) {
    return;
  }

  if (httpStatus != 200) {
    Serial.printf("[DISPLAY-SYNC] HTTP %d\n", httpStatus);
    return;
  }

  if (responsePayload.length() == 0 ||
      responsePayload.length() > rj_display::MAX_DISPLAY_SYNC_RESPONSE_BYTES ||
      (declaredSize > 0 && responsePayload.length() != static_cast<size_t>(declaredSize))) {
    Serial.println("[DISPLAY-SYNC] invalid payload size");
    clearSensitiveString(responsePayload);
    return;
  }

  rj_display::DisplaySyncPayload parsed{};
  const bool ok = rj_display::parseDisplaySyncJson(
    responsePayload.c_str(),
    responsePayload.length(),
    parsed
  );
  clearSensitiveString(responsePayload);

  if (!ok) {
    Serial.println("[DISPLAY-SYNC] JSON parse rejected");
    return;
  }

  taskENTER_CRITICAL(&displaySyncMux);
  stagedDisplayPayload = parsed;
  hasStagedDisplayPayload = true;
  taskEXIT_CRITICAL(&displaySyncMux);

  Serial.printf("[DISPLAY-SYNC] OK (%u celebrations, msg=%s)\n",
                static_cast<unsigned int>(parsed.celebrationCount),
                parsed.message.enabled ? "enabled" : "off");
}

static void runDisplaySyncTask(void*) {
  executeDisplaySync();

  taskENTER_CRITICAL(&heartbeatMux);
  displaySyncTaskRunning = false;
  cloudSyncInProgress = false;
  taskEXIT_CRITICAL(&heartbeatMux);

  vTaskDelete(nullptr);
}

static void processDisplaySync() {
  if (sharingApActive || audioRecordingActive || videoPlaying ||
      screenMode == ScreenMode::VideoPlaying) {
    return;
  }

  if (WiFi.status() != WL_CONNECTED) {
    return;
  }

  time_t currentEpoch = 0;
  time(&currentEpoch);
  if (static_cast<int64_t>(currentEpoch) < rj_display::VALID_EPOCH_THRESHOLD) {
    return;
  }

  const uint32_t now = millis();
  if (!displaySyncInitialPending && lastDisplaySyncAttemptAt != 0 &&
      (uint32_t)(now - lastDisplaySyncAttemptAt) < DISPLAY_SYNC_INTERVAL_MS) {
    return;
  }

  if (!isDeviceRegistered()) {
    return;
  }

  taskENTER_CRITICAL(&heartbeatMux);
  if (heartbeatTaskRunning || cloudSyncInProgress || audioSyncTaskRunning || displaySyncTaskRunning || photoSyncTaskRunning) {
    taskEXIT_CRITICAL(&heartbeatMux);
    return;
  }
  displaySyncTaskRunning = true;
  cloudSyncInProgress = true;
  taskEXIT_CRITICAL(&heartbeatMux);

  lastDisplaySyncAttemptAt = now;
  displaySyncInitialPending = false;

  if (xTaskCreate(
        runDisplaySyncTask,
        "rj_display_sync",
        10240,
        nullptr,
        1,
        nullptr
      ) != pdPASS) {
    taskENTER_CRITICAL(&heartbeatMux);
    displaySyncTaskRunning = false;
    cloudSyncInProgress = false;
    taskEXIT_CRITICAL(&heartbeatMux);
    Serial.println("[DISPLAY-SYNC] could not start worker task");
  }
}

static void drawDateTimeScreen() {
  bool valid = false;
  rj_display::CalendarDate istDate{};
  int64_t epochSec = 0;
  getCurrentIstContext(valid, istDate, epochSec);

  char timeBuf[16];
  char dateBuf[16];
  if (valid) {
    uint8_t hour24 = 0, minute = 0, second = 0;
    rj_display::epochToIstDateTime(epochSec, istDate, hour24, minute, second);

    const bool isPm = (hour24 >= 12);
    uint8_t hour12 = hour24 % 12;
    if (hour12 == 0) hour12 = 12;
    snprintf(timeBuf, sizeof(timeBuf), "%02u:%02u:%02u %s",
             static_cast<unsigned int>(hour12),
             static_cast<unsigned int>(minute),
             static_cast<unsigned int>(second),
             isPm ? "PM" : "AM");
    rj_display::formatIstDateShort(istDate, dateBuf, sizeof(dateBuf));
  } else {
    snprintf(timeBuf, sizeof(timeBuf), "--:--:-- --");
    snprintf(dateBuf, sizeof(dateBuf), "-- --- ----");
  }

  oled.clearBuffer();
  oled.setDrawColor(1);

  // Primary IST time: large bold centered vertically with date below (14px cap + 10px gap + 11px cap).
  oled.setFont(u8g2_font_helvB14_tr);
  int xTime = (128 - static_cast<int>(oled.getStrWidth(timeBuf))) / 2;
  if (xTime < 0) xTime = 0;
  oled.drawStr(xTime, 28, timeBuf);

  // Secondary IST date: smaller bold centered below time, larger than legacy 6x12 text.
  oled.setFont(u8g2_font_helvB10_tr);
  int xDate = (128 - static_cast<int>(oled.getStrWidth(dateBuf))) / 2;
  if (xDate < 0) xDate = 0;
  oled.drawStr(xDate, 49, dateBuf);

  sendFullOledBuffer();

  lastDateTimeDrawnEpoch = valid ? epochSec : -1;
  lastDateTimeDrawnAtMs = millis();
}

[[maybe_unused]] static void appendEllipsisToLine(char* line, size_t maxCols) {
  if (line == nullptr || maxCols < 3) return;
  const size_t len = strlen(line);
  const size_t cut = (len + 3 <= maxCols) ? len : (maxCols - 3);
  line[cut] = '.';
  line[cut + 1] = '.';
  line[cut + 2] = '.';
  line[cut + 3] = '\0';
}

static esp_adc_cal_characteristics_t batteryAdcChars{};
static bool batteryAdcInitialized = false;
static rj_battery::BatterySampler batterySampler;
static rj_battery::BatteryDiagLogState batteryDiagLogState{};
static uint32_t lastBatterySampleAttemptAtMs = 0;
static bool batterySamplingPausedForAudio = false;
static uint32_t lastDrawnBatteryRevision = 0xFFFFFFFFUL;
static bool lastDrawnBatteryAudioPaused = false;
static bool lastDrawnBatteryValid = false;

static uint32_t convertBatteryRawToPinMv(uint32_t rawAdc, void*) {
  if (!batteryAdcInitialized) {
    return 0;
  }
  return esp_adc_cal_raw_to_voltage(rawAdc, &batteryAdcChars);
}

static void initBatteryMonitorAdc() {
  // Configure GPIO35 (ADC1 Channel 7) using the same legacy driver/adc.h API as MIC_PIN.
  const esp_err_t err = adc1_config_channel_atten(BATTERY_ADC_CHANNEL, ADC_ATTEN_DB_12);
  if (err != ESP_OK) {
    Serial.printf("[BAT] adc1_config_channel_atten failed (%d)\n", err);
    batteryAdcInitialized = false;
    return;
  }

  const esp_adc_cal_value_t calType = esp_adc_cal_characterize(
    ADC_UNIT_1,
    ADC_ATTEN_DB_12,
    ADC_WIDTH_BIT_12,
    rj_battery::DEFAULT_ADC_VREF_MV,
    &batteryAdcChars
  );
  batteryAdcInitialized = true;
  const char* calLabel = (calType == ESP_ADC_CAL_VAL_EFUSE_TP)
    ? "eFuse Two-Point"
    : ((calType == ESP_ADC_CAL_VAL_EFUSE_VREF) ? "eFuse Vref" : "Default Vref");
  Serial.printf("[BAT] ADC1_CH7 (GPIO%u) initialized (%s)\n",
                static_cast<unsigned int>(BATTERY_ADC_PIN),
                calLabel);
}

static void maybeLogBatteryDiagnostics(uint32_t nowMs) {
  const rj_battery::BatteryReading& reading = batterySampler.current();
  if (!rj_battery::shouldEmitBatteryDiagnosticsLog(batteryDiagLogState, reading.valid, nowMs)) {
    return;
  }
  char diagBuf[160];
  rj_battery::formatBatteryDiagnosticsLog(reading, batterySampler.lastDiagnostics(), diagBuf, sizeof(diagBuf));
  Serial.println(diagBuf);
}

static void processBatteryMonitor() {
  if (!batteryAdcInitialized) {
    return;
  }

  // Never contend on ADC1 or risk delaying the 8 kHz sampler during active audio recording.
  if (audioRecordingActive || talkRecordingActive) {
    if (!batterySamplingPausedForAudio) {
      batterySamplingPausedForAudio = true;
      batterySampler.discardPendingBatch();
    }
    return;
  }

  if (batterySamplingPausedForAudio) {
    batterySamplingPausedForAudio = false;
    lastBatterySampleAttemptAtMs = millis();
  }

  const uint32_t sampleIntervalMs = !batterySampler.hasCompletedAnyBatch()
    ? 20UL
    : ((!batterySampler.hasEverSucceeded() || screenMode == ScreenMode::Battery) ? 50UL : 500UL);

  const uint32_t nowMs = millis();
  if ((uint32_t)(nowMs - lastBatterySampleAttemptAtMs) < sampleIntervalMs) {
    return;
  }
  lastBatterySampleAttemptAtMs = nowMs;

  // One throwaway read clears residual CH6->CH7 SAR mux charge while recording is inactive.
  (void)adc1_get_raw(BATTERY_ADC_CHANNEL);
  const int raw = adc1_get_raw(BATTERY_ADC_CHANNEL);
  if (batterySampler.pushRawSample(raw, convertBatteryRawToPinMv, nullptr, nowMs)) {
    maybeLogBatteryDiagnostics(nowMs);
  }
}

static void flushBatteryOledBuffer(bool forceFullSync) {
  const uint8_t* frameBuf = oled.getBufferPtr();
  if (forceFullSync ||
      frameBuf == nullptr ||
      oled.getBufferTileWidth() != OledPartialUpdater::TILE_COLS ||
      oled.getBufferTileHeight() != OledPartialUpdater::TILE_ROWS) {
    sendFullOledBuffer();
    if (frameBuf != nullptr) {
      batteryOledUpdater.CommitSentFrame(frameBuf);
    }
    return;
  }

  const OledPartialUpdater::UpdatePlan plan = batteryOledUpdater.PlanNextFrame(frameBuf);
  switch (plan.action) {
    case OledPartialUpdater::Action::SkipNoChange:
      return;

    case OledPartialUpdater::Action::PartialRects:
      invalidateFaceDisplayCache();
      celebrationOledUpdater.Invalidate();
      for (uint8_t i = 0; i < plan.rectCount; ++i) {
        const OledTileRect& rect = plan.rects[i];
        if (rect.isWithinDisplay(OledPartialUpdater::TILE_COLS, OledPartialUpdater::TILE_ROWS)) {
          oled.updateDisplayArea(rect.tx, rect.ty, rect.tw, rect.th);
        }
      }
      batteryOledUpdater.CommitSentFrame(frameBuf);
      return;

    case OledPartialUpdater::Action::FullBuffer:
    default:
      sendFullOledBuffer();
      batteryOledUpdater.CommitSentFrame(frameBuf);
      return;
  }
}

static void drawBatteryScreen(bool forceFullSync) {
  const rj_battery::BatteryReading& reading = batterySampler.current();
  const bool audioPaused = (audioRecordingActive || talkRecordingActive);

  char pctBuf[8];
  char voltBuf[24];
  rj_battery::formatBatteryPercentText(reading, pctBuf, sizeof(pctBuf));
  rj_battery::formatBatteryVoltageText(reading, voltBuf, sizeof(voltBuf));

  oled.clearBuffer();
  oled.setDrawColor(1);
  oled.setFont(u8g2_font_6x12_tf);
  oled.drawStr(4, 11, "Battery");
  oled.drawHLine(0, 14, 128);

  // Visual battery-level gauge on left; stays empty with '?' if reading is invalid
  oled.drawFrame(8, 20, 42, 20);
  oled.drawBox(50, 26, 3, 8);
  if (reading.valid) {
    const uint8_t fillW = rj_battery::computeBatteryFillWidth(reading, 36);
    if (fillW > 0) {
      oled.drawBox(11, 23, fillW, 14);
    }
  } else {
    oled.drawStr(26, 34, "?");
  }

  // Prominent percentage on right
  oled.setFont(u8g2_font_helvB14_tr);
  int xPct = 56 + (70 - static_cast<int>(oled.getStrWidth(pctBuf))) / 2;
  if (xPct < 56) xPct = 56;
  oled.drawStr(xPct, 37, pctBuf);

  // Measured battery voltage centered below gauge and percentage
  oled.setFont(u8g2_font_6x12_tf);
  int xVolt = (128 - static_cast<int>(oled.getStrWidth(voltBuf))) / 2;
  if (xVolt < 0) xVolt = 0;
  oled.drawStr(xVolt, 52, voltBuf);

  // Concise status & navigation hint
  oled.setFont(u8g2_font_5x8_tf);
  const char* hintText = "Tap or Hold: Back";
  if (!reading.valid) {
    hintText = "No valid ADC | Tap: Back";
  } else if (audioPaused) {
    hintText = "Held in rec | Tap: Back";
  } else if (reading.percent <= 15) {
    hintText = "Low battery | Tap: Back";
  }
  int xHint = (128 - static_cast<int>(oled.getStrWidth(hintText))) / 2;
  if (xHint < 0) xHint = 0;
  oled.drawStr(xHint, 63, hintText);

  flushBatteryOledBuffer(forceFullSync);

  lastDrawnBatteryRevision = batterySampler.revision();
  lastDrawnBatteryAudioPaused = audioPaused;
  lastDrawnBatteryValid = reading.valid;
}

static void updateBatteryScreenIfNeeded() {
  const bool audioPaused = (audioRecordingActive || talkRecordingActive);
  const uint32_t rev = batterySampler.revision();
  const bool valid = batterySampler.current().valid;
  if (!batteryOledUpdater.IsSynced() ||
      rev != lastDrawnBatteryRevision ||
      audioPaused != lastDrawnBatteryAudioPaused ||
      valid != lastDrawnBatteryValid) {
    drawBatteryScreen(false);
  }
}

// =============================================================================
// Photo Gallery: Cloud XBM Sync (/photos/<id>.xbm) & OLED Viewer
// =============================================================================

static constexpr uint32_t PHOTO_ERROR_MS = 2000;
static rj_photo::LocalPhotoEntry localPhotos[rj_photo::MAX_PHOTOS] = {};
static uint8_t localPhotoCount = 0;
static uint8_t localPhotoIndex = 0;
static uint8_t photoXbmBuffer[rj_photo::PHOTO_XBM_BYTES] = {};
static uint32_t photoErrorAt = 0;
static bool photoIndexOverlayVisible = false;
static uint32_t photoIndexOverlayShownAtMs = 0;

static void drawPhotoErrorScreen(const char* line1, const char* line2) {
  oled.clearBuffer();
  oled.setDrawColor(1);
  oled.setFont(u8g2_font_6x12_tf);
  if (line1 != nullptr) {
    const int x1 = (128 - static_cast<int>(oled.getStrWidth(line1))) / 2;
    oled.drawStr(x1 > 0 ? x1 : 0, 28, line1);
  }
  if (line2 != nullptr) {
    const int x2 = (128 - static_cast<int>(oled.getStrWidth(line2))) / 2;
    oled.drawStr(x2 > 0 ? x2 : 0, 46, line2);
  }
  sendFullOledBuffer();
  screenMode = ScreenMode::PhotoError;
  photoErrorAt = millis();
  photoIndexOverlayVisible = false;
}

static void drawPhotoEmptyScreen() {
  oled.clearBuffer();
  oled.setDrawColor(1);
  oled.setFont(u8g2_font_6x12_tf);
  oled.drawStr(4, 11, "Photos");
  oled.drawHLine(0, 14, 128);

  const char* msg = "No Photos Yet";
  const int xm = (128 - static_cast<int>(oled.getStrWidth(msg))) / 2;
  oled.drawStr(xm > 0 ? xm : 0, 32, msg);

  oled.setFont(u8g2_font_5x8_tf);
  const char* sub = "Upload JPGs in Portal";
  const int xs = (128 - static_cast<int>(oled.getStrWidth(sub))) / 2;
  oled.drawStr(xs > 0 ? xs : 0, 47, sub);

  const char* hint = "Tap: Check | Hold: Menu";
  const int xh = (128 - static_cast<int>(oled.getStrWidth(hint))) / 2;
  oled.drawStr(xh > 0 ? xh : 0, 61, hint);

  sendFullOledBuffer();
  photoIndexOverlayVisible = false;
}

static void drawPhotoIndexBadge(uint8_t index, uint8_t count) {
  char badgeBuf[12];
  rj_photo::formatPhotoIndexBadge(index, count, badgeBuf, sizeof(badgeBuf));

  oled.setFont(u8g2_font_5x8_tf);
  const int textW = static_cast<int>(oled.getStrWidth(badgeBuf));
  const int boxW = textW + 6;
  const int boxX = 128 - boxW - 1;
  const int boxY = 1;

  oled.setDrawColor(0);
  oled.drawBox(boxX, boxY, boxW, 11);
  oled.setDrawColor(1);
  oled.drawFrame(boxX, boxY, boxW, 11);
  oled.drawStr(boxX + 3, boxY + 9, badgeBuf);
}

static bool readValidatedPhotoFromSd(const char* path, uint8_t* outBuf) {
  if (path == nullptr || outBuf == nullptr || !sdCardMounted) return false;
  if (audioRecordingActive || talkRecordingActive) return false;
  if (!takeSdLock(pdMS_TO_TICKS(500))) return false;

  bool ok = false;
  File f = SD.open(path, FILE_READ);
  if (f && !f.isDirectory() && f.size() == rj_photo::PHOTO_XBM_BYTES) {
    const size_t n = f.read(outBuf, rj_photo::PHOTO_XBM_BYTES);
    ok = (n == rj_photo::PHOTO_XBM_BYTES);
  }
  if (f) f.close();
  releaseSdLock();
  return ok;
}

static bool populatePhotoGallery() {
  localPhotoCount = 0;
  memset(localPhotos, 0, sizeof(localPhotos));

  if (!sdCardMounted || audioRecordingActive || talkRecordingActive) {
    return false;
  }
  if (!takeSdLock(pdMS_TO_TICKS(500))) {
    return false;
  }

  if (!SD.exists(rj_photo::PHOTO_DIR)) {
    releaseSdLock();
    return true;
  }

  File dir = SD.open(rj_photo::PHOTO_DIR);
  if (!dir || !dir.isDirectory()) {
    if (dir) dir.close();
    releaseSdLock();
    return false;
  }

  File entry = dir.openNextFile();
  while (entry && localPhotoCount < rj_photo::MAX_PHOTOS) {
    if (!entry.isDirectory() && entry.size() == rj_photo::PHOTO_XBM_BYTES) {
      const char* rawName = entry.name();
      const char* baseName = strrchr(rawName, '/');
      baseName = (baseName != nullptr) ? (baseName + 1) : rawName;

      char normId[rj_photo::PHOTO_ID_LEN + 1] = {};
      if (rj_photo::isValidPhotoXbmFilename(baseName, normId, sizeof(normId))) {
        char fullPath[rj_photo::PHOTO_PATH_MAX_LEN] = {};
        if (rj_photo::buildPhotoSdPath(normId, fullPath, sizeof(fullPath))) {
          snprintf(localPhotos[localPhotoCount].photoId, sizeof(localPhotos[localPhotoCount].photoId), "%s", normId);
          snprintf(localPhotos[localPhotoCount].path, sizeof(localPhotos[localPhotoCount].path), "%s", fullPath);
          localPhotoCount++;
        }
      }
    }
    entry.close();
    entry = dir.openNextFile();
  }
  if (entry) entry.close();
  dir.close();
  releaseSdLock();

  rj_photo::sortLocalPhotoEntries(localPhotos, localPhotoCount);
  if (localPhotoIndex >= localPhotoCount) {
    localPhotoIndex = 0;
  }
  return true;
}

static void renderCurrentPhotoFrame(bool showOverlay) {
  oled.clearBuffer();
  oled.setDrawColor(1);
  oled.drawXBM(0, 0, rj_photo::PHOTO_WIDTH, rj_photo::PHOTO_HEIGHT, photoXbmBuffer);
  if (showOverlay && localPhotoCount > 0) {
    drawPhotoIndexBadge(localPhotoIndex, localPhotoCount);
    photoIndexOverlayVisible = true;
    photoIndexOverlayShownAtMs = millis();
  } else {
    photoIndexOverlayVisible = false;
  }
  sendFullOledBuffer();
}

static void showCurrentPhoto(bool showOverlay) {
  if (localPhotoCount == 0) {
    drawPhotoEmptyScreen();
    return;
  }
  if (localPhotoIndex >= localPhotoCount) {
    localPhotoIndex = 0;
  }

  if (!readValidatedPhotoFromSd(localPhotos[localPhotoIndex].path, photoXbmBuffer)) {
    if (!populatePhotoGallery() || localPhotoCount == 0) {
      drawPhotoEmptyScreen();
      return;
    }
    localPhotoIndex = 0;
    if (!readValidatedPhotoFromSd(localPhotos[localPhotoIndex].path, photoXbmBuffer)) {
      drawPhotoErrorScreen("Photo Read", "Error");
      return;
    }
  }

  renderCurrentPhotoFrame(showOverlay);
}

static void startPhotoGalleryMode() {
  bool syncBusy = false;
  taskENTER_CRITICAL(&heartbeatMux);
  syncBusy = photoSyncTaskRunning;
  taskEXIT_CRITICAL(&heartbeatMux);

  if (syncBusy) {
    drawPhotoErrorScreen("Photo Sync", "In Progress...");
    return;
  }
  if (audioRecordingActive || talkRecordingActive) {
    drawPhotoErrorScreen("Recording", "Try After Stop");
    return;
  }
  if (!sdCardMounted) {
    drawPhotoErrorScreen("microSD Card", "Not Detected");
    return;
  }

  if (!populatePhotoGallery()) {
    drawPhotoErrorScreen("SD Gallery", "Read Error");
    return;
  }

  taskENTER_CRITICAL(&photoSyncMux);
  photoInventoryUpdated = false;
  taskEXIT_CRITICAL(&photoSyncMux);

  screenMode = ScreenMode::PhotoGallery;
  localPhotoIndex = 0;
  showCurrentPhoto(true);
}

static void playNextOrRefreshPhoto() {
  bool inventoryDirty = false;
  taskENTER_CRITICAL(&photoSyncMux);
  inventoryDirty = photoInventoryUpdated;
  photoInventoryUpdated = false;
  taskEXIT_CRITICAL(&photoSyncMux);

  if (localPhotoCount == 0 || inventoryDirty) {
    if (!populatePhotoGallery()) {
      drawPhotoErrorScreen("SD Gallery", "Read Error");
      return;
    }
    localPhotoIndex = 0;
    showCurrentPhoto(true);
    return;
  }

  localPhotoIndex = rj_photo::nextPhotoIndex(localPhotoIndex, localPhotoCount);
  showCurrentPhoto(true);
}

static void exitPhotoGalleryToMenu() {
  photoIndexOverlayVisible = false;
  screenMode = ScreenMode::Menu;
  drawMenu();
}

static void processPhotoGalleryOverlay() {
  if (screenMode != ScreenMode::PhotoGallery) {
    photoIndexOverlayVisible = false;
    return;
  }
  if (photoIndexOverlayVisible &&
      (uint32_t)(millis() - photoIndexOverlayShownAtMs) >= rj_photo::PHOTO_INDEX_OVERLAY_MS) {
    renderCurrentPhotoFrame(false);
  }
}

static bool downloadPhotoBytesToBuffer(const char* url, uint8_t* outBuf) {
  if (url == nullptr || outBuf == nullptr || WiFi.status() != WL_CONNECTED) {
    return false;
  }
  if (audioRecordingActive || talkRecordingActive) {
    return false;
  }

  NetworkClientSecure secureClient;
  secureClient.useBuiltinCACertBundle();
  secureClient.setHandshakeTimeout(10);

  HTTPClient downloadHttp;
  configureSyncHttp(downloadHttp);

  if (!downloadHttp.begin(secureClient, url)) {
    downloadHttp.end();
    secureClient.stop();
    return false;
  }

  const int httpStatus = downloadHttp.GET();
  if (httpStatus != 200) {
    Serial.printf("[PHOTO-SYNC] GET HTTP %d\n", httpStatus);
    downloadHttp.end();
    secureClient.stop();
    return false;
  }

  const int contentLength = downloadHttp.getSize();
  if (contentLength != static_cast<int>(rj_photo::PHOTO_XBM_BYTES)) {
    Serial.printf("[PHOTO-SYNC] unexpected size %d\n", contentLength);
    downloadHttp.end();
    secureClient.stop();
    return false;
  }

  WiFiClient* stream = downloadHttp.getStreamPtr();
  if (stream == nullptr) {
    downloadHttp.end();
    secureClient.stop();
    return false;
  }

  size_t totalRead = 0;
  uint32_t lastDataAt = millis();
  while ((downloadHttp.connected() || stream->available() > 0) &&
         totalRead < rj_photo::PHOTO_XBM_BYTES) {
    if (WiFi.status() != WL_CONNECTED || audioRecordingActive || talkRecordingActive) {
      downloadHttp.end();
      secureClient.stop();
      return false;
    }

    const size_t availableBytes = stream->available();
    if (availableBytes > 0) {
      size_t want = rj_photo::PHOTO_XBM_BYTES - totalRead;
      if (availableBytes < want) want = availableBytes;
      const int n = stream->readBytes(outBuf + totalRead, want);
      if (n > 0) {
        totalRead += static_cast<size_t>(n);
        lastDataAt = millis();
      }
    } else {
      if ((uint32_t)(millis() - lastDataAt) > 10000UL) {
        Serial.println("[PHOTO-SYNC] download stream timeout");
        break;
      }
      vTaskDelay(pdMS_TO_TICKS(5));
    }
  }

  const bool hasExtraBytes = (totalRead == rj_photo::PHOTO_XBM_BYTES && stream->available() > 0);
  downloadHttp.end();
  secureClient.stop();
  return (totalRead == rj_photo::PHOTO_XBM_BYTES) && !hasExtraBytes;
}

static bool writePhotoAtomicToSd(const char* photoId, const uint8_t* buf) {
  if (photoId == nullptr || buf == nullptr || !sdCardMounted) return false;
  if (audioRecordingActive || talkRecordingActive) return false;

  char finalPath[rj_photo::PHOTO_PATH_MAX_LEN] = {};
  char tmpPath[rj_photo::PHOTO_PATH_MAX_LEN] = {};
  char bakPath[rj_photo::PHOTO_PATH_MAX_LEN] = {};
  if (!rj_photo::buildPhotoSdPath(photoId, finalPath, sizeof(finalPath)) ||
      !rj_photo::buildPhotoTempPath(photoId, tmpPath, sizeof(tmpPath)) ||
      !rj_photo::buildPhotoBackupPath(photoId, bakPath, sizeof(bakPath))) {
    return false;
  }

  if (!takeSdLock(pdMS_TO_TICKS(1000))) {
    return false;
  }
  if (!sdCardMounted || audioRecordingActive || talkRecordingActive) {
    releaseSdLock();
    return false;
  }

  if (!SD.exists(rj_photo::PHOTO_DIR)) {
    if (!SD.mkdir(rj_photo::PHOTO_DIR)) {
      releaseSdLock();
      return false;
    }
  }

  if (SD.exists(tmpPath)) {
    SD.remove(tmpPath);
  }

  File tmpFile = SD.open(tmpPath, FILE_WRITE);
  if (!tmpFile) {
    releaseSdLock();
    return false;
  }

  const size_t written = tmpFile.write(buf, rj_photo::PHOTO_XBM_BYTES);
  tmpFile.flush();
  tmpFile.close();

  if (written != rj_photo::PHOTO_XBM_BYTES) {
    SD.remove(tmpPath);
    releaseSdLock();
    return false;
  }

  File verifyTmp = SD.open(tmpPath, FILE_READ);
  const bool tmpSizeOk = (verifyTmp && !verifyTmp.isDirectory() && verifyTmp.size() == rj_photo::PHOTO_XBM_BYTES);
  if (verifyTmp) verifyTmp.close();
  if (!tmpSizeOk) {
    SD.remove(tmpPath);
    releaseSdLock();
    return false;
  }

  bool backupCreated = false;
  if (SD.exists(finalPath)) {
    if (SD.exists(bakPath)) {
      SD.remove(bakPath);
    }
    if (!SD.rename(finalPath, bakPath)) {
      SD.remove(tmpPath);
      releaseSdLock();
      return false;
    }
    backupCreated = true;
  }

  if (!SD.rename(tmpPath, finalPath)) {
    SD.remove(tmpPath);
    if (backupCreated) {
      SD.rename(bakPath, finalPath);
    }
    releaseSdLock();
    return false;
  }

  if (backupCreated && SD.exists(bakPath)) {
    SD.remove(bakPath);
  }

  releaseSdLock();
  return true;
}

static void executePhotoSync() {
  if (audioRecordingActive || talkRecordingActive || !sdCardMounted) {
    return;
  }

  String token;
  if (!readStoredDeviceToken(token)) {
    clearSensitiveString(token);
    return;
  }

  if (WiFi.status() != WL_CONNECTED) {
    clearSensitiveString(token);
    return;
  }

  time_t synchronizedTime = 0;
  time(&synchronizedTime);
  if (static_cast<int64_t>(synchronizedTime) < rj_display::VALID_EPOCH_THRESHOLD) {
    clearSensitiveString(token);
    return;
  }

  static constexpr uint8_t maxAttempts = 3;
  static constexpr uint32_t retryDelaysMs[2] = { 2000, 4000 };
  const char* emptyBody = "{}";

  int httpStatus = -1;
  String responsePayload;
  int declaredSize = -1;

  for (uint8_t attempt = 1; attempt <= maxAttempts; ++attempt) {
    if (WiFi.status() != WL_CONNECTED || audioRecordingActive || talkRecordingActive) {
      httpStatus = -1;
      break;
    }

    if (attempt > 1) {
      vTaskDelay(pdMS_TO_TICKS(10));
    }

    NetworkClientSecure secureClient;
    secureClient.useBuiltinCACertBundle();
    secureClient.setHandshakeTimeout(10);

    HTTPClient http;
    configureSyncHttp(http);

    if (!http.begin(secureClient, SUPABASE_ROOT_URL "functions/v1/device-photo-sync")) {
      http.end();
      secureClient.stop();
      httpStatus = -1;
    } else {
      String authHeader = String("Bearer ") + token;
      http.addHeader("Authorization", authHeader);
      clearSensitiveString(authHeader);
      http.addHeader("Content-Type", "application/json");

      httpStatus = http.POST(reinterpret_cast<uint8_t*>(const_cast<char*>(emptyBody)), strlen(emptyBody));
      if (httpStatus > 0) {
        if (httpStatus == 200) {
          declaredSize = http.getSize();
          if (declaredSize > static_cast<int>(rj_photo::MAX_PHOTO_SYNC_RESPONSE_BYTES)) {
            Serial.printf("[PHOTO-SYNC] payload too large (%d B)\n", declaredSize);
            http.end();
            secureClient.stop();
            clearSensitiveString(token);
            return;
          }
          responsePayload = http.getString();
        }
        http.end();
        secureClient.stop();
        break;
      }

      Serial.printf("[PHOTO-SYNC] attempt %u/%u net err %d\n",
                    static_cast<unsigned int>(attempt),
                    static_cast<unsigned int>(maxAttempts),
                    httpStatus);
      http.end();
      secureClient.stop();
      vTaskDelay(pdMS_TO_TICKS(50));
    }

    if (attempt < maxAttempts) {
      static constexpr uint32_t retryYieldSliceMs = 250;
      uint32_t remainingDelayMs = retryDelaysMs[attempt - 1];
      while (remainingDelayMs > 0 && WiFi.status() == WL_CONNECTED && !audioRecordingActive && !talkRecordingActive) {
        const uint32_t sliceMs = (remainingDelayMs > retryYieldSliceMs) ? retryYieldSliceMs : remainingDelayMs;
        vTaskDelay(pdMS_TO_TICKS(sliceMs));
        remainingDelayMs -= sliceMs;
      }
    }
  }

  clearSensitiveString(token);

  if (httpStatus != 200) {
    if (httpStatus > 0) {
      Serial.printf("[PHOTO-SYNC] HTTP %d\n", httpStatus);
    }
    return;
  }

  if (responsePayload.length() == 0 ||
      responsePayload.length() > rj_photo::MAX_PHOTO_SYNC_RESPONSE_BYTES ||
      (declaredSize > 0 && responsePayload.length() != static_cast<size_t>(declaredSize))) {
    Serial.println("[PHOTO-SYNC] invalid payload size");
    clearSensitiveString(responsePayload);
    return;
  }

  cJSON* root = cJSON_Parse(responsePayload.c_str());
  clearSensitiveString(responsePayload);
  if (root == nullptr) {
    Serial.println("[PHOTO-SYNC] JSON parse error");
    return;
  }

  cJSON* okItem = cJSON_GetObjectItemCaseSensitive(root, "ok");
  cJSON* photosArray = cJSON_GetObjectItemCaseSensitive(root, "photos");
  if (!cJSON_IsTrue(okItem) || !cJSON_IsArray(photosArray)) {
    Serial.println("[PHOTO-SYNC] invalid manifest payload");
    cJSON_Delete(root);
    return;
  }

  const int totalArrayItems = cJSON_GetArraySize(photosArray);
  char manifestIds[rj_photo::MAX_PHOTOS][rj_photo::PHOTO_ID_LEN + 1] = {};
  int manifestJsonIdx[rj_photo::MAX_PHOTOS] = {};
  bool needsDownload[rj_photo::MAX_PHOTOS] = {};
  uint8_t manifestCount = 0;

  for (int i = 0; i < totalArrayItems && manifestCount < rj_photo::MAX_PHOTOS; ++i) {
    cJSON* item = cJSON_GetArrayItem(photosArray, i);
    if (!cJSON_IsObject(item)) continue;
    cJSON* idItem = cJSON_GetObjectItemCaseSensitive(item, "photo_id");
    cJSON* sizeItem = cJSON_GetObjectItemCaseSensitive(item, "file_size");
    cJSON* urlItem = cJSON_GetObjectItemCaseSensitive(item, "download_url");
    if (!cJSON_IsString(idItem) || !cJSON_IsNumber(sizeItem) || !cJSON_IsString(urlItem)) {
      continue;
    }

    const uint32_t itemSize = (sizeItem->valuedouble >= 0.0) ? static_cast<uint32_t>(sizeItem->valuedouble) : 0U;
    char normId[rj_photo::PHOTO_ID_LEN + 1] = {};
    if (rj_photo::validateManifestPhotoEntry(
          idItem->valuestring,
          itemSize,
          urlItem->valuestring,
          normId,
          sizeof(normId)) &&
        !rj_photo::isPhotoIdInManifest(manifestIds, manifestCount, normId)) {
      snprintf(manifestIds[manifestCount], sizeof(manifestIds[manifestCount]), "%s", normId);
      manifestJsonIdx[manifestCount] = i;
      manifestCount++;
    }
  }

  // Phase 1: Inspect existing SD files under SD mutex, then release before network transfers.
  uint8_t skippedCount = 0;
  if (!audioRecordingActive && !talkRecordingActive && sdCardMounted && takeSdLock(pdMS_TO_TICKS(1000))) {
    if (!SD.exists(rj_photo::PHOTO_DIR)) {
      SD.mkdir(rj_photo::PHOTO_DIR);
    }

    for (uint8_t k = 0; k < manifestCount; ++k) {
      char finalPath[rj_photo::PHOTO_PATH_MAX_LEN] = {};
      char bakPath[rj_photo::PHOTO_PATH_MAX_LEN] = {};
      rj_photo::buildPhotoSdPath(manifestIds[k], finalPath, sizeof(finalPath));
      rj_photo::buildPhotoBackupPath(manifestIds[k], bakPath, sizeof(bakPath));

      if (!SD.exists(finalPath) && SD.exists(bakPath)) {
        File bf = SD.open(bakPath, FILE_READ);
        const bool bakOk = (bf && !bf.isDirectory() && bf.size() == rj_photo::PHOTO_XBM_BYTES);
        if (bf) bf.close();
        if (bakOk) {
          SD.rename(bakPath, finalPath);
        }
      }

      bool haveValid = false;
      if (SD.exists(finalPath)) {
        File pf = SD.open(finalPath, FILE_READ);
        haveValid = (pf && !pf.isDirectory() && pf.size() == rj_photo::PHOTO_XBM_BYTES);
        if (pf) pf.close();
      }
      needsDownload[k] = !haveValid;
      if (haveValid) {
        skippedCount++;
      }
    }
    releaseSdLock();
  } else {
    cJSON_Delete(root);
    return;
  }

  // Phase 2: Download missing photos into RAM without holding SD lock, then commit atomically.
  uint8_t downloadedCount = 0;
  uint8_t errorCount = 0;
  uint8_t dlBuf[rj_photo::PHOTO_XBM_BYTES] = {};

  for (uint8_t k = 0; k < manifestCount; ++k) {
    if (!needsDownload[k]) continue;
    if (WiFi.status() != WL_CONNECTED || audioRecordingActive || talkRecordingActive) {
      break;
    }

    cJSON* item = cJSON_GetArrayItem(photosArray, manifestJsonIdx[k]);
    cJSON* urlItem = cJSON_GetObjectItemCaseSensitive(item, "download_url");
    if (!cJSON_IsString(urlItem) || urlItem->valuestring == nullptr) {
      errorCount++;
      continue;
    }

    if (!downloadPhotoBytesToBuffer(urlItem->valuestring, dlBuf)) {
      errorCount++;
      continue;
    }

    if (writePhotoAtomicToSd(manifestIds[k], dlBuf)) {
      downloadedCount++;
    } else {
      errorCount++;
    }
  }

  cJSON_Delete(root);

  // Phase 3: Remove any SD photos omitted from the authoritative manifest and stale temp/backup files.
  uint8_t deletedCount = 0;
  if (!audioRecordingActive && !talkRecordingActive && sdCardMounted && takeSdLock(pdMS_TO_TICKS(1000))) {
    if (SD.exists(rj_photo::PHOTO_DIR)) {
      static constexpr uint8_t MAX_DELETE_SCAN = 64;
      char deletePaths[MAX_DELETE_SCAN][44] = {};
      uint8_t deleteCount = 0;

      File dir = SD.open(rj_photo::PHOTO_DIR);
      if (dir && dir.isDirectory()) {
        File f = dir.openNextFile();
        while (f && deleteCount < MAX_DELETE_SCAN) {
          if (!f.isDirectory()) {
            const char* rawName = f.name();
            const char* baseName = strrchr(rawName, '/');
            baseName = (baseName != nullptr) ? (baseName + 1) : rawName;
            const size_t nameLen = strlen(baseName);

            const bool isTmp = (nameLen > 4 && strcasecmp(baseName + nameLen - 4, ".tmp") == 0);
            const bool isBak = (nameLen > 4 && strcasecmp(baseName + nameLen - 4, ".bak") == 0);
            const bool isRemovedXbm = rj_photo::shouldDeleteLocalPhotoXbm(baseName, manifestIds, manifestCount, true);

            if (isTmp || isBak || isRemovedXbm) {
              snprintf(deletePaths[deleteCount], sizeof(deletePaths[deleteCount]), "%s/%s", rj_photo::PHOTO_DIR, baseName);
              deleteCount++;
            }
          }
          f.close();
          f = dir.openNextFile();
        }
        if (f) f.close();
        dir.close();

        for (uint8_t i = 0; i < deleteCount; ++i) {
          if (SD.remove(deletePaths[i])) {
            deletedCount++;
          }
        }
      } else if (dir) {
        dir.close();
      }
    }
    releaseSdLock();
  }

  if (downloadedCount > 0 || deletedCount > 0) {
    taskENTER_CRITICAL(&photoSyncMux);
    photoInventoryUpdated = true;
    taskEXIT_CRITICAL(&photoSyncMux);
  }

  Serial.printf("[PHOTO-SYNC] OK (%u photos: %u downloaded, %u removed, %u cached, %u err)\n",
                static_cast<unsigned int>(manifestCount),
                static_cast<unsigned int>(downloadedCount),
                static_cast<unsigned int>(deletedCount),
                static_cast<unsigned int>(skippedCount),
                static_cast<unsigned int>(errorCount));
}

static void runPhotoSyncTask(void*) {
  executePhotoSync();

  taskENTER_CRITICAL(&heartbeatMux);
  photoSyncTaskRunning = false;
  cloudSyncInProgress = false;
  taskEXIT_CRITICAL(&heartbeatMux);

  vTaskDelete(nullptr);
}

static void processPhotoSync() {
  static bool wasConnected = false;
  const bool isConnected = (WiFi.status() == WL_CONNECTED);
  if (!wasConnected && isConnected) {
    photoSyncInitialPending = true;
  }
  wasConnected = isConnected;

  if (sharingApActive || audioRecordingActive || talkRecordingActive ||
      videoPlaying || screenMode == ScreenMode::VideoPlaying || screenMode == ScreenMode::PhotoGallery) {
    return;
  }

  if (!sdCardMounted || !isConnected) {
    return;
  }

  time_t currentEpoch = 0;
  time(&currentEpoch);
  if (static_cast<int64_t>(currentEpoch) < rj_display::VALID_EPOCH_THRESHOLD) {
    return;
  }

  const uint32_t now = millis();
  if (!photoSyncInitialPending && lastPhotoSyncAttemptAt != 0 &&
      (uint32_t)(now - lastPhotoSyncAttemptAt) < rj_photo::PHOTO_SYNC_INTERVAL_MS) {
    return;
  }

  if (!isDeviceRegistered()) {
    return;
  }

  taskENTER_CRITICAL(&heartbeatMux);
  if (heartbeatTaskRunning || cloudSyncInProgress || audioSyncTaskRunning || displaySyncTaskRunning || photoSyncTaskRunning) {
    taskEXIT_CRITICAL(&heartbeatMux);
    return;
  }
  photoSyncTaskRunning = true;
  cloudSyncInProgress = true;
  taskEXIT_CRITICAL(&heartbeatMux);

  lastPhotoSyncAttemptAt = now;
  photoSyncInitialPending = false;

  if (xTaskCreate(
        runPhotoSyncTask,
        "rj_photo_sync",
        12288,
        nullptr,
        1,
        nullptr
      ) != pdPASS) {
    taskENTER_CRITICAL(&heartbeatMux);
    photoSyncTaskRunning = false;
    cloudSyncInProgress = false;
    taskEXIT_CRITICAL(&heartbeatMux);
    Serial.println("[PHOTO-SYNC] could not start worker task");
  }
}

static void selectCelebrationFont(rj_display::CelebrationFontTier tier) {
  switch (tier) {
    case rj_display::CelebrationFontTier::HelvB12:
      oled.setFont(u8g2_font_helvB12_tr);
      break;
    case rj_display::CelebrationFontTier::HelvB10:
      oled.setFont(u8g2_font_helvB10_tr);
      break;
    case rj_display::CelebrationFontTier::HelvB08:
      oled.setFont(u8g2_font_helvB08_tr);
      break;
    case rj_display::CelebrationFontTier::Fixed6x13B:
    default:
      oled.setFont(u8g2_font_6x13B_tr);
      break;
  }
}

static uint16_t measureCelebrationTextWidth(rj_display::CelebrationFontTier tier, const char* text, void*) {
  if (text == nullptr || text[0] == '\0') return 0;
  selectCelebrationFont(tier);
  return oled.getStrWidth(text);
}

static void flushCelebrationOledBuffer(bool forceFullSync) {
  const uint8_t* frameBuf = oled.getBufferPtr();
  if (forceFullSync ||
      frameBuf == nullptr ||
      oled.getBufferTileWidth() != OledPartialUpdater::TILE_COLS ||
      oled.getBufferTileHeight() != OledPartialUpdater::TILE_ROWS) {
    sendFullOledBuffer();
    if (frameBuf != nullptr) {
      celebrationOledUpdater.CommitSentFrame(frameBuf);
    }
    return;
  }

  const OledPartialUpdater::UpdatePlan plan = celebrationOledUpdater.PlanNextFrame(frameBuf);
  switch (plan.action) {
    case OledPartialUpdater::Action::SkipNoChange:
      return;

    case OledPartialUpdater::Action::PartialRects:
      invalidateFaceDisplayCache();
      for (uint8_t i = 0; i < plan.rectCount; ++i) {
        const OledTileRect& rect = plan.rects[i];
        if (rect.isWithinDisplay(OledPartialUpdater::TILE_COLS, OledPartialUpdater::TILE_ROWS)) {
          oled.updateDisplayArea(rect.tx, rect.ty, rect.tw, rect.th);
        }
      }
      celebrationOledUpdater.CommitSentFrame(frameBuf);
      return;

    case OledPartialUpdater::Action::FullBuffer:
    default:
      sendFullOledBuffer();
      celebrationOledUpdater.CommitSentFrame(frameBuf);
      return;
  }
}

static void drawCelebrationScreen(
  const rj_display::CelebrationTextLayout& layout,
  const rj_display::FireworkFramePoints& fireworks,
  bool forceFullSync
) {
  oled.clearBuffer();
  oled.setDrawColor(1);

  for (uint8_t i = 0; i < fireworks.pointCount; ++i) {
    oled.drawPixel(fireworks.points[i].x, fireworks.points[i].y);
  }

  selectCelebrationFont(layout.fontTier);
  for (uint8_t r = 0; r < layout.lineCount; ++r) {
    oled.drawStr(layout.lineX[r], layout.lineBaselineY[r], layout.lines[r]);
  }

  flushCelebrationOledBuffer(forceFullSync);
}

static void drawPortalMessageScreen(
  const rj_display::PortalMessageData& msg,
  bool isInterrupt,
  uint8_t scrollOffset,
  const rj_display::WrappedLines& wrapped
) {
  oled.clearBuffer();
  oled.setDrawColor(1);
  oled.drawBox(0, 0, 128, 12);

  oled.setDrawColor(0);
  oled.setFont(u8g2_font_5x8_tf);
  oled.drawStr(4, 9, isInterrupt ? "NEW MESSAGE" : "PORTAL MESSAGE");
  if (wrapped.count > 4) {
    char pageBuf[12];
    const uint8_t endLine = (scrollOffset + 4 > wrapped.count) ? wrapped.count : (scrollOffset + 4);
    snprintf(pageBuf, sizeof(pageBuf), "%u-%u/%u",
             static_cast<unsigned int>(scrollOffset + 1),
             static_cast<unsigned int>(endLine),
             static_cast<unsigned int>(wrapped.count));
    const int px = 124 - static_cast<int>(strlen(pageBuf)) * 5;
    oled.drawStr(px > 75 ? px : 75, 9, pageBuf);
  }
  oled.setDrawColor(1);

  oled.setFont(u8g2_font_6x12_tf);
  for (uint8_t row = 0; row < 4; ++row) {
    const uint8_t idx = scrollOffset + row;
    if (idx >= wrapped.count) break;
    oled.drawStr(1, 25 + static_cast<int>(row) * 12, wrapped.lines[idx]);
  }
  sendFullOledBuffer();
}

static void displayControllerResetTripleTap() {
  displayController.resetTripleTap();
}

static void enterForegroundMode() {
  screenMode = ScreenMode::Normal;
  foregroundForceRedraw = true;
}

static void handleForegroundShortPress() {
  bool validTime = false;
  rj_display::CalendarDate istDate{};
  int64_t epochSec = 0;
  getCurrentIstContext(validTime, istDate, epochSec);

  const uint32_t nowMs = millis();
  displayController.update(validTime, istDate, epochSec, nowMs);
  const rj_display::ForegroundMode fg = displayController.resolveForegroundMode();

  if (fg == rj_display::ForegroundMode::Celebration) {
    if (displayController.handleCelebrationShortTap(nowMs, validTime, istDate, epochSec)) {
      saveDisplayDismissalState();
      foregroundForceRedraw = true;
    }
    return;
  }

  if (fg == rj_display::ForegroundMode::Eyes) {
    currentExpression = (currentExpression + 1) % 8;
    showExpression(currentExpression);
  }
}

static void clearRenderedCelebrationState() {
  renderedCelebrationId = 0;
  renderedCelebrationMatchIdx = 0xFF;
  renderedCelebrationName[0] = '\0';
  renderedCelebrationDate = rj_display::CalendarDate{};
  renderedCelebrationLayout = rj_display::CelebrationTextLayout{};
  celebrationFireworks.reset();
  celebrationOledUpdater.Invalidate();
}

static void clearRenderedMessageState() {
  renderedMessageIsInterrupt = false;
  renderedMessageText[0] = '\0';
  renderedMessageUpdatedAt[0] = '\0';
  messageScrollOffset = 0;
  messageScrollStepAtMs = 0;
  messageWrappedCache = rj_display::WrappedLines{};
}

static void processForegroundDisplay() {
  const uint32_t nowMs = millis();

  rj_display::DisplaySyncPayload syncedPayload{};
  bool applyPayloadNow = false;
  taskENTER_CRITICAL(&displaySyncMux);
  if (hasStagedDisplayPayload) {
    syncedPayload = stagedDisplayPayload;
    hasStagedDisplayPayload = false;
    applyPayloadNow = true;
  }
  taskEXIT_CRITICAL(&displaySyncMux);

  bool validTime = false;
  rj_display::CalendarDate istDate{};
  int64_t epochSec = 0;
  getCurrentIstContext(validTime, istDate, epochSec);

  bool dismissNvsDirty = false;
  if (applyPayloadNow) {
    const bool wasMessageEnabled = displayController.message().enabled;
    if (displayController.applySyncPayload(syncedPayload, validTime, istDate, epochSec, nowMs)) {
      dismissNvsDirty = true;
    }
    saveDisplayCacheIfChanged();
    if (!displayController.message().enabled &&
        (wasMessageEnabled ||
         renderedForegroundMode == rj_display::ForegroundMode::PortalMessage ||
         renderedForegroundMode == rj_display::ForegroundMode::MessageInterrupt)) {
      clearRenderedMessageState();
      invalidateFaceDisplayCache();
      celebrationOledUpdater.Invalidate();
    }
    foregroundForceRedraw = true;
  } else {
    if (displayController.update(validTime, istDate, epochSec, nowMs)) {
      dismissNvsDirty = true;
    }
  }

  if (dismissNvsDirty) {
    saveDisplayDismissalState();
  }

  if (!displayController.message().enabled &&
      (renderedMessageIsInterrupt ||
       renderedMessageText[0] != '\0' ||
       renderedMessageUpdatedAt[0] != '\0' ||
       messageScrollOffset != 0 ||
       messageScrollStepAtMs != 0 ||
       messageWrappedCache.count != 0)) {
    clearRenderedMessageState();
  }

  if (screenMode != ScreenMode::Normal) {
    if (screenMode == ScreenMode::DateTime) {
      if ((validTime && epochSec != lastDateTimeDrawnEpoch) ||
          (!validTime && (uint32_t)(nowMs - lastDateTimeDrawnAtMs) >= 1000)) {
        drawDateTimeScreen();
      }
    } else if (screenMode == ScreenMode::Battery) {
      updateBatteryScreenIfNeeded();
    }
    // Returning from any interactive screen must re-sync or redraw lower-priority state cleanly.
    celebrationFireworks.reset();
    celebrationOledUpdater.Invalidate();
    renderedForegroundMode = rj_display::ForegroundMode::Eyes;
    foregroundForceRedraw = true;
    return;
  }

  const rj_display::ForegroundMode targetMode = displayController.resolveForegroundMode();

  if (targetMode != rj_display::ForegroundMode::Celebration &&
      (renderedForegroundMode == rj_display::ForegroundMode::Celebration ||
       celebrationFireworks.isActive() ||
       renderedCelebrationId != 0 ||
       renderedCelebrationName[0] != '\0')) {
    clearRenderedCelebrationState();
  }

  if (targetMode != rj_display::ForegroundMode::PortalMessage &&
      targetMode != rj_display::ForegroundMode::MessageInterrupt &&
      (renderedMessageIsInterrupt ||
       renderedMessageText[0] != '\0' ||
       renderedMessageUpdatedAt[0] != '\0' ||
       messageScrollOffset != 0 ||
       messageScrollStepAtMs != 0 ||
       messageWrappedCache.count != 0)) {
    clearRenderedMessageState();
  }

  if (targetMode == rj_display::ForegroundMode::Eyes) {
    if (foregroundForceRedraw || renderedForegroundMode != rj_display::ForegroundMode::Eyes) {
      renderedForegroundMode = rj_display::ForegroundMode::Eyes;
      foregroundForceRedraw = false;
      clearRenderedCelebrationState();
      clearRenderedMessageState();
      invalidateFaceDisplayCache();
      showExpression(currentExpression);
    }
    if (face != nullptr) {
      face->Update();
    }
    return;
  }

  if (targetMode == rj_display::ForegroundMode::Celebration) {
    uint8_t matchIdx = 0;
    const rj_display::CelebrationItem* item = displayController.activeCelebration(nowMs, &matchIdx);
    if (item == nullptr) {
      return;
    }
    const bool changed =
      foregroundForceRedraw ||
      renderedForegroundMode != rj_display::ForegroundMode::Celebration ||
      item->id != renderedCelebrationId ||
      matchIdx != renderedCelebrationMatchIdx ||
      istDate != renderedCelebrationDate ||
      strcmp(item->name, renderedCelebrationName) != 0;

    if (changed) {
      renderedCelebrationLayout = rj_display::planCelebrationTextLayout(
        item->name,
        measureCelebrationTextWidth,
        nullptr
      );
      celebrationFireworks.start(nowMs);
      celebrationOledUpdater.Invalidate();

      rj_display::FireworkFramePoints framePts{};
      celebrationFireworks.computeFramePoints(nowMs, renderedCelebrationLayout.safeTextBox, framePts);
      drawCelebrationScreen(renderedCelebrationLayout, framePts, true);
      celebrationFireworks.markRendered(nowMs);

      renderedForegroundMode = rj_display::ForegroundMode::Celebration;
      foregroundForceRedraw = false;
      renderedCelebrationId = item->id;
      renderedCelebrationMatchIdx = matchIdx;
      renderedCelebrationDate = istDate;
      snprintf(renderedCelebrationName, sizeof(renderedCelebrationName), "%s", item->name);
    } else if (celebrationFireworks.tick(nowMs, true)) {
      rj_display::FireworkFramePoints framePts{};
      celebrationFireworks.computeFramePoints(nowMs, renderedCelebrationLayout.safeTextBox, framePts);
      drawCelebrationScreen(renderedCelebrationLayout, framePts, false);
      celebrationFireworks.markRendered(nowMs);
    }
    return;
  }

  // PortalMessage or MessageInterrupt (Priority 2 or Priority 4)
  const bool isInterrupt = (targetMode == rj_display::ForegroundMode::MessageInterrupt);
  const rj_display::PortalMessageData& msg = displayController.message();
  const bool contentChanged =
    foregroundForceRedraw ||
    renderedForegroundMode != targetMode ||
    renderedMessageIsInterrupt != isInterrupt ||
    strcmp(msg.text, renderedMessageText) != 0 ||
    strcmp(msg.updatedAt, renderedMessageUpdatedAt) != 0;

  if (contentChanged) {
    snprintf(renderedMessageText, sizeof(renderedMessageText), "%s", msg.text);
    snprintf(renderedMessageUpdatedAt, sizeof(renderedMessageUpdatedAt), "%s", msg.updatedAt);
    renderedMessageIsInterrupt = isInterrupt;
    renderedForegroundMode = targetMode;
    foregroundForceRedraw = false;
    messageScrollOffset = 0;
    messageScrollStepAtMs = nowMs;
    rj_display::wrapTextLines(msg.text, rj_display::OLED_WRAP_MAX_COLS, messageWrappedCache);
    drawPortalMessageScreen(msg, isInterrupt, messageScrollOffset, messageWrappedCache);
    return;
  }

  if (messageWrappedCache.count > 4) {
    const uint8_t maxOffset = static_cast<uint8_t>(messageWrappedCache.count - 4);
    const uint32_t waitDuration =
      (messageScrollOffset == 0 || messageScrollOffset >= maxOffset)
        ? SCROLL_EDGE_PAUSE_MS
        : SCROLL_LINE_STEP_MS;
    if ((uint32_t)(nowMs - messageScrollStepAtMs) >= waitDuration) {
      messageScrollOffset = (messageScrollOffset >= maxOffset) ? 0 : static_cast<uint8_t>(messageScrollOffset + 1);
      messageScrollStepAtMs = nowMs;
      drawPortalMessageScreen(msg, isInterrupt, messageScrollOffset, messageWrappedCache);
    }
  }
}

void setup() {
  Serial.begin(115200);
  ensureIstTimezoneApplied();

  uint8_t factoryBaseMac[6] = {};
  const esp_err_t macReadResult = esp_read_mac(factoryBaseMac, ESP_MAC_BASE);
  if (macReadResult == ESP_OK) {
    snprintf(
      factoryBaseMacAddress,
      sizeof(factoryBaseMacAddress),
      "%02X:%02X:%02X:%02X:%02X:%02X",
      static_cast<unsigned int>(factoryBaseMac[0]),
      static_cast<unsigned int>(factoryBaseMac[1]),
      static_cast<unsigned int>(factoryBaseMac[2]),
      static_cast<unsigned int>(factoryBaseMac[3]),
      static_cast<unsigned int>(factoryBaseMac[4]),
      static_cast<unsigned int>(factoryBaseMac[5])
    );
    Serial.printf("RJ Device MAC: %s\n", factoryBaseMacAddress);
  } else {
    Serial.printf("RJ Device MAC read failed (error %d)\n", macReadResult);
  }

  initBootCounter();
  initDeviceRegistrationCache();

  pinMode(TOUCH_PIN, INPUT);

  // Initialize Hardware UART2 for NEO-6M GPS
  Serial2.begin(GPS_BAUD, SERIAL_8N1, GPS_RX_PIN, GPS_TX_PIN);

  // Configure MAX9814 Microphone on GPIO34 (ADC1 Channel 6)
  adc1_config_width(ADC_WIDTH_BIT_12);
  adc1_config_channel_atten(ADC1_CHANNEL_6, ADC_ATTEN_DB_11);
  initBatteryMonitorAdc();

  Wire.begin(21, 22);

  oled.setI2CAddress(0x3C << 1);
  oled.setBusClock(100000);
  oled.begin();
  oled.clearBuffer();
  oled.sendBuffer();

  sdMutex = xSemaphoreCreateRecursiveMutex();

  initSDCard();
  if (sdCardMounted) {
    sdPrintStorageInfo();
    populateVideoPlaylist();
  }
  initAudioEngine();

  sharingWebServer.on("/", HTTP_GET, handleConfigurationPage);
  sharingWebServer.on("/configure", HTTP_POST, handleConfigurationSubmit);
  sharingWebServer.on("/forget", HTTP_POST, handleForgetWiFi);
  sharingWebServer.on("/enroll", HTTP_POST, handleEnrollmentSubmit);
  sharingWebServer.on("/enroll-status", HTTP_GET, handleEnrollmentStatus);
  sharingWebServer.on("/scan", HTTP_POST, handleScanStart);
  sharingWebServer.on("/scan", HTTP_GET, handleScanStart);
  sharingWebServer.on("/scan-result", HTTP_GET, handleScanResult);
  sharingWebServer.on("/saved-networks", HTTP_GET, handleSavedNetworks);
  sharingWebServer.on("/forget-network", HTTP_POST, handleForgetSlot);
  sharingWebServer.on("/change-password", HTTP_POST, handleChangePassword);
  sharingWebServer.onNotFound(handleConfigurationNotFound);

  randomSeed((uint32_t)micros());

  // Construct the face engine.
  face = new Face(DISPLAY_WIDTH, DISPLAY_HEIGHT, EYE_SIZE);

  // IMPORTANT: Initialize both eyes before the first draw
  // and before starting the initial expression transition.
  face->LeftEye.ApplyPreset(Preset_Normal);
  face->RightEye.ApplyPreset(Preset_Normal);

  // Touch controls expressions; disable autonomous emotion changes.
  face->RandomBehavior = false;

  // Preserve idle gaze and automatic blinking.
  face->RandomLook = true;
  face->RandomBlink = true;
  face->Blink.Timer.SetIntervalMillis(4000);

  currentExpression = 0;

  // Keep the normal expression transition.
  face->Expression.GoTo_Normal();

  // Avoid treating a touch held during boot as a new press.
  stableTouch = (digitalRead(TOUCH_PIN) == HIGH);
  lastRawTouch = stableTouch;
  rawChangeAt = millis();
  touchLongPressHandled = true;

  loadDisplayCacheFromNvs();
  startSavedWiFiConnection();
  ensureIstNtpConfigured(false);
}

void loop() {
  handleTouchEvent(updateTouch());

  processStationConnection();

  if (sharingApActive) {
    sharingWebServer.handleClient();
  }

  updateWifiStatusScreen();
  processStationReconnect();
  processGPS();
  processMicrophone();
  processBatteryMonitor();
  processGpsLocationHistory();

  if (screenMode == ScreenMode::Location) {
    static uint32_t lastLocationUpdate = 0;
    if (millis() - lastLocationUpdate > 500) {
      lastLocationUpdate = millis();
      drawLocationScreen();
    }
  }
  processHeartbeat();
  processIstNtpSync();
  processDisplaySync();
  processPhotoSync();
  processVideoSync();
  processGpsSync();
  processAudioRecording();
  processAudioSync();

  if (screenMode == ScreenMode::Talk) {
    if (talkRecordingActive && (uint32_t)(millis() - lastTalkUpdate) >= 500) {
      lastTalkUpdate = millis();
      drawTalkScreen();
    }
  }

  const uint32_t statusNow = millis();
  if (screenMode == ScreenMode::WifiConnecting &&
      (uint32_t)(statusNow - connectingStatusUpdatedAt) >=
        CONNECTING_UPDATE_MS) {
    connectingStatusUpdatedAt = statusNow;
    connectingDots = (connectingDots + 1) % 4;
    drawConnectingStatus();
  }

  const uint32_t now = millis();
  if (screenMode == ScreenMode::SharingError &&
      (uint32_t)(now - sharingErrorAt) >= SHARING_ERROR_MS) {
    screenMode = ScreenMode::Menu;
    drawMenu();
  } else if (screenMode == ScreenMode::VideoPlaying) {
    processVideoPlayback();
  } else if (screenMode == ScreenMode::VideoError &&
             (uint32_t)(now - videoErrorAt) >= VIDEO_ERROR_MS) {
    screenMode = ScreenMode::Menu;
    drawMenu();
  } else if (screenMode == ScreenMode::PhotoGallery) {
    processPhotoGalleryOverlay();
  } else if (screenMode == ScreenMode::PhotoError &&
             (uint32_t)(now - photoErrorAt) >= PHOTO_ERROR_MS) {
    screenMode = ScreenMode::Menu;
    drawMenu();
  }
  processForegroundDisplay();

  // Yield briefly when idle on static non-Eyes screens so Core 1 loopTask does not
  // spin at 100% CPU against unpinned background sync tasks.
  if (!audioRecordingActive &&
      !talkRecordingActive &&
      !videoPlaying &&
      !sharingApActive &&
      screenMode == ScreenMode::Normal &&
      displayController.resolveForegroundMode() != rj_display::ForegroundMode::Eyes) {
    vTaskDelay(pdMS_TO_TICKS(1));
  }
}
