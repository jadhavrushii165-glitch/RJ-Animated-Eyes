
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
#include "esp_mac.h"
#include <freertos/FreeRTOS.h>
#include <freertos/task.h>
#include <string.h>
#include <time.h>
#include <cJSON.h>
#include "Face.h"

// Hardware: ESP32 DevKit + 1.3-inch SH1106 128x64 OLED + microSD
// SDA = GPIO21, SCL = GPIO22, TTP223 OUT = GPIO4
// microSD (VSPI): CS = GPIO13, SCK = GPIO18, MISO = GPIO19, MOSI = GPIO23
U8G2_SH1106_128X64_NONAME_F_HW_I2C oled(
  U8G2_R0,
  U8X8_PIN_NONE
);

static constexpr uint8_t TOUCH_PIN = 4;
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
  VideoError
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
static bool httpsDiagnosticStarted = false;
static volatile bool httpsDiagnosticSntpSynced = false;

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
static bool readSavedWiFiCredentials(
  Preferences& preferences,
  String& ssid,
  String& password
);
static bool getPreferredSlot(uint8_t& outSlot);
static bool getFallbackSlot(uint8_t preferredSlot, uint8_t& outFallbackSlot);
static bool connectToSavedSlot(uint8_t slot);
static bool startSavedWiFiConnection();
static void startManualWifiReconnect();
static void updateWifiStatusScreen();
static void processStationConnection();
static void maybeStartHttpsDiagnostic();
static void runEnrollmentTask(void* parameter);
static void handleEnrollmentSubmit();
static void handleEnrollmentStatus();
static void executeHeartbeat();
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
static bool forgetSavedSlot(uint8_t slot);
static bool updateSavedSlotPassword(uint8_t slot, const String& newPassword, bool& outReconnecting);
static String jsonEscape(const String& value);
static bool initSDCard();
static bool sdCreateTestFile();
static bool sdReadTestFile();
static bool sdListFiles();
static bool sdDeleteTestFile();
static void sdPrintStorageInfo();
static void testSDCardFileOperations();
static bool sdValidateRjvFile(const char* path, Rjv1Header* outHeader = nullptr);
static void sdScanVideoFiles();
static void startVideoMode();
static void stopVideoPlayback();
static void processVideoPlayback();
static void playNextVideo();
static bool playVideoByIndex(uint8_t index, uint32_t startFrame = 0);
static uint8_t populateVideoPlaylist();
static void executeVideoSync();
static void processVideoSync();
static volatile bool cloudSyncInProgress = false;
static volatile bool videoSyncInitialPending = true;

static const char CONFIGURATION_PAGE[] PROGMEM = R"HTML(
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>RJ Wi-Fi & Device Setup</title>
  <style>
    body{font:16px system-ui,sans-serif;max-width:28rem;margin:2rem auto;padding:0 1rem;color:#202124}
    h2{margin-top:1.6rem}
    label{display:block;margin:1rem 0 .35rem}
    input{box-sizing:border-box;width:100%;padding:.7rem;font:inherit}
    button{margin-top:1.2rem;padding:.7rem 1rem;font:inherit;cursor:pointer}
    .notice{padding:.75rem;background:#eef5ff;border-radius:.4rem}
    code{background:#f0f0f0;padding:.2rem .4rem;border-radius:.25rem;font-family:monospace}
    .status-badge{padding:.6rem .75rem;border-radius:.4rem;margin:1rem 0;font-weight:600}
    .status-ok{background:#e6f4ea;color:#137333}
    .status-ok-text{color:#137333;font-weight:600}
    .status-warn{background:#fef7e0;color:#b06000}
    .status-err{background:#fce8e6;color:#c5221f}
    .field-desc{font-size:.875rem;color:#555;margin-top:.25rem}
    .card{border:1px solid #dadce0;border-radius:.4rem;padding:.75rem;margin:.6rem 0;background:#fafafa}
    .card-title{font-weight:600;display:flex;justify-content:space-between;align-items:center}
    .card-actions{margin-top:.6rem;display:flex;gap:.5rem;flex-wrap:wrap}
    .btn-sm{padding:.35rem .6rem;font-size:.85rem;margin:0;cursor:pointer}
    .btn-danger{background:#d93025;color:#fff;border:none;border-radius:.25rem}
    .btn-secondary{background:#f1f3f4;color:#202124;border:1px solid #dadce0;border-radius:.25rem}
    .scan-table{width:100%;border-collapse:collapse;margin-top:.6rem}
    .scan-row{border-bottom:1px solid #eee;cursor:pointer}
    .scan-row:hover{background:#f1f3f4}
    .scan-cell{padding:.5rem .4rem;font-size:.9rem}
    .tag{font-size:.75rem;padding:.2rem .4rem;border-radius:.25rem;font-weight:600}
    .tag-open{background:#e6f4ea;color:#137333}
    .tag-sec{background:#f1f3f4;color:#5f6368}
  </style>
</head>
<body>
  <h1>RJ Setup</h1>
  <p class="notice">{{NOTICE}}</p>
  {{ENROLLMENT_SECTION}}
  <section>
    <h2>Saved Networks</h2>
    <div id="saved-networks-container">{{SAVED_WIFI}}</div>
    <div id="saved-notice"></div>
  </section>
  <section>
    <h2>Scan Available Wi-Fi</h2>
    <button type="button" id="scan-btn" onclick="startScan()">Scan Nearby Networks</button>
    <div id="scan-status" class="field-desc"></div>
    <div id="scan-results"></div>
  </section>
  <section>
    <h2>Add / Change Wi-Fi</h2>
    <div id="storage-alert"></div>
    <form method="post" action="/configure" autocomplete="off" id="wifi-form">
      <label for="ssid">Wi-Fi network name (SSID)</label>
      <input id="ssid" name="ssid" type="text" maxlength="32" required placeholder="Select from scan or enter SSID">
      <label for="password">Wi-Fi password</label>
      <input id="password" name="password" type="password" maxlength="63"
        autocomplete="new-password" placeholder="Leave blank for open network">
      <p class="field-desc">Leave the password blank for an open network. Otherwise use 8–63 characters.</p>
      <button type="submit" id="connect-btn">Connect &amp; Save</button>
    </form>
  </section>
  <section>
    <h2>Forget All Saved Wi-Fi</h2>
    <form method="post" action="/forget"
      onsubmit="return confirm('Forget ALL saved Wi-Fi networks? RJ will not reconnect to any of them.');">
      <button type="submit" class="btn-sm btn-danger" style="margin-top:.5rem">Forget All Saved Networks</button>
    </form>
  </section>
  <script>
    function escapeText(s){var d=document.createElement('div');d.textContent=s;return d.innerHTML;}
    function submitEnroll(e){
      e.preventDefault();
      var b=document.getElementById('enroll-btn');
      var c=document.getElementById('enroll-status-container');
      var id=document.getElementById('device_id').value.trim();
      var sec=document.getElementById('setup_secret').value.trim();
      if(!id||!sec){c.innerHTML='<div class="status-badge status-err">Device ID and Setup Secret are required.</div>';return;}
      b.disabled=true;
      c.innerHTML='<div class="status-badge status-warn">Starting enrollment...</div>';
      var x=new XMLHttpRequest();
      x.open('POST','/enroll',true);
      x.setRequestHeader('Content-Type','application/x-www-form-urlencoded');
      x.onload=function(){
        if(x.status===202){
          c.innerHTML='<div class="status-badge status-warn">Enrollment in progress. Contacting server...</div>';
          pollEnrollStatus();
        }else{
          b.disabled=false;
          try{
            var r=JSON.parse(x.responseText);
            c.innerHTML='<div class="status-badge status-err">'+escapeText(r.error||('Failed ('+x.status+')'))+'</div>';
          }catch(ex){
            c.innerHTML='<div class="status-badge status-err">Failed ('+x.status+')</div>';
          }
        }
      };
      x.onerror=function(){
        b.disabled=false;
        c.innerHTML='<div class="status-badge status-err">Network error communicating with RJ.</div>';
      };
      x.send('device_id='+encodeURIComponent(id)+'&setup_secret='+encodeURIComponent(sec));
    }
    function pollEnrollStatus(){
      var poller=setInterval(function(){
        var x=new XMLHttpRequest();
        x.open('GET','/enroll-status',true);
        x.onload=function(){
          if(x.status===200){
            try{
              var d=JSON.parse(x.responseText);
              var c=document.getElementById('enroll-status-container');
              var b=document.getElementById('enroll-btn');
              if(d.status==='success'){
                clearInterval(poller);
                c.innerHTML='<div class="status-badge status-ok">Enrollment successful! RJ is registered with the Cloud.</div>';
                var f=document.getElementById('enroll-form');
                if(f)f.style.display='none';
              }else if(d.status==='error'){
                clearInterval(poller);
                b.disabled=false;
                c.innerHTML='<div class="status-badge status-err">'+escapeText(d.message||'Enrollment failed.')+'</div>';
              }
            }catch(ex){}
          }
        };
        x.send();
      },1000);
    }
    function loadSavedNetworks(){
      var x=new XMLHttpRequest();
      x.open('GET','/saved-networks',true);
      x.onload=function(){
        if(x.status===200){
          try{
            var d=JSON.parse(x.responseText);
            renderSavedNetworks(d);
          }catch(e){}
        }
      };
      x.send();
    }
    var savedWifiList=[];
    function renderSavedNetworks(d){
      savedWifiList=d.networks||[];
      var c=document.getElementById('saved-networks-container');
      var sa=document.getElementById('storage-alert');
      if(!d.networks||d.networks.length===0){
        c.innerHTML='<p>No Wi-Fi network is saved.</p>';
        sa.innerHTML='';
        return;
      }
      var h='<p style="font-size:.9rem;color:#555">Saved '+d.count+' of '+d.max+' networks:</p>';
      for(var i=0;i<d.networks.length;i++){
        var n=d.networks[i];
        h+='<div class="card" id="slot-'+n.slot+'">';
        h+='<div class="card-title">';
        h+='<span><span class="tag tag-sec" style="margin-right:.4rem">Slot '+(n.slot+1)+'</span><strong>'+escapeText(n.ssid)+'</strong>';
        if(n.connected){
          h+=' <span class="status-badge status-ok" style="padding:.2rem .4rem;font-size:.75rem;margin:0 0 0 .5rem">Connected</span>';
        }
        if(n.preferred){
          h+=' <span class="status-badge" style="background:#eef5ff;color:#1a73e8;border:1px solid #c2e7ff;padding:.2rem .4rem;font-size:.75rem;margin:0 0 0 .5rem">Preferred</span>';
        }
        h+='</span></div>';
        h+='<div class="card-actions">';
        h+='<button type="button" class="btn-sm btn-secondary" onclick="togglePassForm('+n.slot+')">Change Password</button>';
        h+='<button type="button" class="btn-sm btn-danger" onclick="forgetSlot('+n.slot+')">Forget</button>';
        h+='</div>';
        h+='<div id="pass-box-'+n.slot+'" style="display:none;margin-top:.6rem;padding-top:.6rem;border-top:1px dashed #ccc">';
        h+='<label style="margin:0 0 .3rem;font-size:.85rem">New password for <b>'+escapeText(n.ssid)+'</b>:</label>';
        h+='<input type="password" id="new-pass-'+n.slot+'" maxlength="63" placeholder="Blank for open, or 8-63 chars" style="padding:.4rem;font-size:.9rem">';
        h+='<div style="margin-top:.4rem;display:flex;gap:.5rem">';
        h+='<button type="button" class="btn-sm" onclick="saveNewPass('+n.slot+')">Update Password</button>';
        h+='<button type="button" class="btn-sm btn-secondary" onclick="togglePassForm('+n.slot+')">Cancel</button>';
        h+='</div></div>';
        h+='</div>';
      }
      c.innerHTML=h;
      if(d.count>=d.max){
        sa.innerHTML='<div class="status-badge status-warn">Storage full ('+d.count+' of '+d.max+' slots used). Forget a network before adding a new one.</div>';
      }else{
        sa.innerHTML='';
      }
    }
    function togglePassForm(slot){
      var b=document.getElementById('pass-box-'+slot);
      if(b) b.style.display=(b.style.display==='none'?'block':'none');
    }
    function saveNewPass(slot){
      var inp=document.getElementById('new-pass-'+slot);
      var p=inp?inp.value:'';
      if(p.length!==0&&(p.length<8||p.length>63)){
        alert('Password must be blank for open network, or 8 to 63 characters.');
        return;
      }
      var n=document.getElementById('saved-notice');
      n.innerHTML='<div class="status-badge status-warn">Updating password...</div>';
      var x=new XMLHttpRequest();
      x.open('POST','/change-password',true);
      x.setRequestHeader('Content-Type','application/x-www-form-urlencoded');
      x.onload=function(){
        try{
          var r=JSON.parse(x.responseText);
          if(r.status==='success'){
            n.innerHTML='<div class="status-badge status-ok">'+escapeText(r.message)+'</div>';
            loadSavedNetworks();
          }else{
            n.innerHTML='<div class="status-badge status-err">'+escapeText(r.message||'Failed to update password.')+'</div>';
          }
        }catch(e){
          n.innerHTML='<div class="status-badge status-err">Error updating password.</div>';
        }
      };
      x.onerror=function(){
        n.innerHTML='<div class="status-badge status-err">Network error communicating with RJ.</div>';
      };
      x.send('slot='+slot+'&password='+encodeURIComponent(p));
    }
    function forgetSlot(slot){
      var item=null;
      for(var i=0;i<savedWifiList.length;i++){
        if(savedWifiList[i].slot===slot){item=savedWifiList[i];break;}
      }
      var ssid=item?item.ssid:('Slot '+(slot+1));
      if(!confirm('Forget "'+ssid+'"? RJ will no longer reconnect to this network.')) return;
      var n=document.getElementById('saved-notice');
      n.innerHTML='<div class="status-badge status-warn">Removing network...</div>';
      var x=new XMLHttpRequest();
      x.open('POST','/forget-network',true);
      x.setRequestHeader('Content-Type','application/x-www-form-urlencoded');
      x.onload=function(){
        try{
          var r=JSON.parse(x.responseText);
          if(r.status==='success'){
            n.innerHTML='<div class="status-badge status-ok">'+escapeText(r.message)+'</div>';
            loadSavedNetworks();
          }else{
            n.innerHTML='<div class="status-badge status-err">'+escapeText(r.message||'Failed to forget network.')+'</div>';
          }
        }catch(e){
          n.innerHTML='<div class="status-badge status-err">Error forgetting network.</div>';
        }
      };
      x.onerror=function(){
        n.innerHTML='<div class="status-badge status-err">Network error communicating with RJ.</div>';
      };
      x.send('slot='+slot);
    }
    function selectNetwork(s){
      document.getElementById('ssid').value=s;
      var p=document.getElementById('password');
      p.value='';
      p.focus();
      document.getElementById('wifi-form').scrollIntoView({behavior:'smooth'});
    }
    var scanPoller=null;
    function startScan(){
      var b=document.getElementById('scan-btn');
      var st=document.getElementById('scan-status');
      var r=document.getElementById('scan-results');
      b.disabled=true;
      st.textContent='Scanning nearby Wi-Fi networks...';
      r.innerHTML='';
      var x=new XMLHttpRequest();
      x.open('POST','/scan',true);
      x.onload=function(){
        if(x.status===200){
          pollScanResult();
        }else{
          b.disabled=false;
          try{
            var d=JSON.parse(x.responseText);
            st.textContent=d.message||'Could not start scan.';
          }catch(e){st.textContent='Scan error ('+x.status+').';}
        }
      };
      x.onerror=function(){
        b.disabled=false;
        st.textContent='Network error starting scan.';
      };
      x.send();
    }
    function pollScanResult(){
      if(scanPoller) clearInterval(scanPoller);
      scanPoller=setInterval(function(){
        var x=new XMLHttpRequest();
        x.open('GET','/scan-result',true);
        x.onload=function(){
          if(x.status===200){
            try{
              var d=JSON.parse(x.responseText);
              if(d.status==='complete'){
                clearInterval(scanPoller);
                scanPoller=null;
                document.getElementById('scan-btn').disabled=false;
                document.getElementById('scan-status').textContent='Scan complete. Click a network to select:';
                renderScanResults(d.networks);
              }else if(d.status==='error'){
                clearInterval(scanPoller);
                scanPoller=null;
                document.getElementById('scan-btn').disabled=false;
                document.getElementById('scan-status').textContent=d.message||'Scan failed.';
              }else if(d.status==='idle'){
                clearInterval(scanPoller);
                scanPoller=null;
                document.getElementById('scan-btn').disabled=false;
                document.getElementById('scan-status').textContent='Scan not active.';
              }
            }catch(e){}
          }else{
            clearInterval(scanPoller);
            scanPoller=null;
            document.getElementById('scan-btn').disabled=false;
            document.getElementById('scan-status').textContent='Scan failed ('+x.status+').';
          }
        };
        x.send();
      },1000);
    }
    var scannedWifiList=[];
    function renderScanResults(nets){
      scannedWifiList=nets||[];
      var r=document.getElementById('scan-results');
      if(!nets||nets.length===0){
        r.innerHTML='<p class="field-desc">No networks found.</p>';
        return;
      }
      var h='<table class="scan-table"><tbody>';
      for(var i=0;i<nets.length;i++){
        var n=nets[i];
        h+='<tr class="scan-row" onclick="selectScannedNetwork('+i+')">';
        h+='<td class="scan-cell"><strong>'+escapeText(n.ssid)+'</strong></td>';
        h+='<td class="scan-cell" style="text-align:right">'+n.rssi+' dBm</td>';
        h+='<td class="scan-cell" style="text-align:right">';
        if(n.secure){
          h+='<span class="tag tag-sec">Secured</span>';
        }else{
          h+='<span class="tag tag-open">Open</span>';
        }
        h+='</td></tr>';
      }
      h+='</tbody></table>';
      r.innerHTML=h;
    }
    function selectScannedNetwork(idx){
      if(scannedWifiList[idx]){
        selectNetwork(scannedWifiList[idx].ssid);
      }
    }
    window.addEventListener('DOMContentLoaded',loadSavedNetworks);
  </script>
</body>
</html>
)HTML";

static const char STORAGE_FULL_PAGE[] PROGMEM = R"HTML(
<!doctype html>
<html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>RJ Wi-Fi Setup</title>
<body><h1>Wi-Fi Storage Full</h1>
<p>All five Wi-Fi network slots are in use. Please forget an existing network before adding a new one.</p>
<a href="/">Return to setup</a></body></html>
)HTML";

static const char CONNECTION_STARTED_PAGE[] PROGMEM = R"HTML(
<!doctype html>
<html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>RJ Wi-Fi Setup</title>
<body><h1>Connection started</h1>
<p>RJ is attempting to connect. The result appears on the RJ display. If it
fails, the setup page remains available so you can try again.</p>
<a href="/">Return to setup</a></body></html>
)HTML";

static const char CONNECTION_BUSY_PAGE[] PROGMEM = R"HTML(
<!doctype html>
<html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>RJ Wi-Fi Setup</title>
<body><h1>Connection in progress</h1>
<p>Wait for the result on the RJ display before submitting another network.</p>
<a href="/">Return to setup</a></body></html>
)HTML";

static const char CONNECTION_START_ERROR_PAGE[] PROGMEM = R"HTML(
<!doctype html>
<html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>RJ Wi-Fi Setup</title>
<body><h1>Could not start connection</h1>
<p>The setup access point is still available. Please try again.</p>
<a href="/">Return to setup</a></body></html>
)HTML";

static const char CONFIGURATION_ERROR_PAGE[] PROGMEM = R"HTML(
<!doctype html>
<html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>RJ Setup</title>
<body><h1>Check the submitted values</h1>
<p>Enter an SSID of 1–32 bytes and a password that is blank or 8–63 characters.</p>
<a href="/">Return to setup</a></body></html>
)HTML";

static const char CONFIGURATION_READ_ERROR_PAGE[] PROGMEM = R"HTML(
<!doctype html>
<html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>RJ Wi-Fi Setup</title>
<body><h1>Saved Wi-Fi could not be read</h1>
<p>Please reload the setup page.</p>
<a href="/">Return to setup</a></body></html>
)HTML";

static const char NOT_FOUND_PAGE[] PROGMEM =
  "<!doctype html><html><body><h1>Page not found</h1></body></html>";

static void sendConfigurationPage(int status, PGM_P page) {
  sharingWebServer.sendHeader("Cache-Control", "no-store");
  sharingWebServer.send_P(status, PSTR("text/html; charset=utf-8"), page);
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

static bool readSavedWiFiCredentials(
  Preferences& preferences,
  String& ssid,
  String& password
) {
  if (preferences.isKey("active_slot")) {
    const uint8_t activeSlot = preferences.getUChar("active_slot", 0xFF);
    if (activeSlot < MAX_WIFI_SLOTS &&
        readSavedSlotCredentials(preferences, activeSlot, ssid, password)) {
      return true;
    }
    for (uint8_t s = 0; s < MAX_WIFI_SLOTS; ++s) {
      if (s != activeSlot &&
          readSavedSlotCredentials(preferences, s, ssid, password)) {
        return true;
      }
    }
  } else if (preferences.getBool("configured", false)) {
    ssid = preferences.getString("ssid", String());
    password = preferences.getString("password", String());
    return isValidWifiCredentials(ssid, password);
  } else {
    for (uint8_t s = 0; s < MAX_WIFI_SLOTS; ++s) {
      if (readSavedSlotCredentials(preferences, s, ssid, password)) {
        return true;
      }
    }
  }
  return false;
}

static bool getPreferredSlot(uint8_t& outSlot) {
  Preferences preferences;
  if (!preferences.begin("rj_wifi", true)) {
    return false;
  }
  bool found = false;
  if (preferences.isKey("active_slot")) {
    const uint8_t activeSlot = preferences.getUChar("active_slot", 0xFF);
    if (activeSlot < MAX_WIFI_SLOTS) {
      String s, p;
      if (readSavedSlotCredentials(preferences, activeSlot, s, p)) {
        outSlot = activeSlot;
        found = true;
      }
      clearSensitiveString(s);
      clearSensitiveString(p);
    }
  }
  if (!found) {
    for (uint8_t s = 0; s < MAX_WIFI_SLOTS; ++s) {
      String ssid, pass;
      if (readSavedSlotCredentials(preferences, s, ssid, pass)) {
        outSlot = s;
        found = true;
        clearSensitiveString(ssid);
        clearSensitiveString(pass);
        break;
      }
      clearSensitiveString(ssid);
      clearSensitiveString(pass);
    }
  }
  preferences.end();
  return found;
}

static bool getFallbackSlot(uint8_t preferredSlot, uint8_t& outFallbackSlot) {
  Preferences preferences;
  if (!preferences.begin("rj_wifi", true)) {
    return false;
  }
  bool found = false;
  String prefSsid, prefPass;
  readSavedSlotCredentials(preferences, preferredSlot, prefSsid, prefPass);
  clearSensitiveString(prefPass);

  for (uint8_t s = 0; s < MAX_WIFI_SLOTS; ++s) {
    if (s == preferredSlot) continue;
    String otherSsid, otherPass;
    if (readSavedSlotCredentials(preferences, s, otherSsid, otherPass)) {
      if (!otherSsid.equals(prefSsid)) {
        outFallbackSlot = s;
        found = true;
        clearSensitiveString(otherSsid);
        clearSensitiveString(otherPass);
        break;
      }
    }
    clearSensitiveString(otherSsid);
    clearSensitiveString(otherPass);
  }
  clearSensitiveString(prefSsid);
  preferences.end();
  return found;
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

static bool isDeviceRegistered(String* outDeviceId = nullptr) {
  Preferences authPrefs;
  if (!authPrefs.begin("rj_auth", true)) {
    return false;
  }
  if (!authPrefs.isKey("device_token")) {
    authPrefs.end();
    return false;
  }
  String storedToken = authPrefs.getString("device_token", String());
  const bool valid = isValidDeviceToken(storedToken.c_str());
  if (valid && outDeviceId != nullptr && authPrefs.isKey("device_id")) {
    *outDeviceId = authPrefs.getString("device_id", String());
  }
  clearSensitiveString(storedToken);
  authPrefs.end();
  return valid;
}

static bool readStoredDeviceToken(String& outToken) {
  Preferences authPrefs;
  if (!authPrefs.begin("rj_auth", true)) {
    return false;
  }
  if (!authPrefs.isKey("device_token")) {
    authPrefs.end();
    return false;
  }
  outToken = authPrefs.getString("device_token", String());
  authPrefs.end();
  return isValidDeviceToken(outToken.c_str());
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
  return verified;
}

static void handleConfigurationPage() {
  Preferences preferences;
  if (!preferences.begin("rj_wifi", true)) {
    sendConfigurationPage(503, CONFIGURATION_READ_ERROR_PAGE);
    return;
  }

  String savedNetwork;
  uint8_t savedCount = 0;
  for (uint8_t s = 0; s < MAX_WIFI_SLOTS; ++s) {
    char ssidKey[8];
    snprintf(ssidKey, sizeof(ssidKey), "ssid%u", s);
    if (!preferences.isKey(ssidKey)) {
      continue;
    }
    String sSsid = preferences.getString(ssidKey, String());
    if (sSsid.length() == 0 || sSsid.length() > WIFI_SSID_MAX_LENGTH) {
      clearSensitiveString(sSsid);
      continue;
    }

    if (savedCount == 0) {
      savedNetwork = F("<ul style=\"padding-left:1.2rem;margin:0.5rem 0\">");
    }
    savedNetwork += F("<li><span style=\"color:#5f6368;font-size:0.85rem;margin-right:0.4rem\">Slot ");
    savedNetwork += String(s + 1);
    savedNetwork += F(":</span><strong>");
    savedNetwork += escapeHtml(sSsid);
    savedNetwork += F("</strong>");
    const bool isPreferred = (preferences.isKey("active_slot") &&
                              preferences.getUChar("active_slot", 0xFF) == s) ||
                             (!preferences.isKey("active_slot") && s == 0);
    if (isPreferred) {
      savedNetwork += F(" <span class=\"status-ok-text\">(Preferred)</span>");
    }
    if (WiFi.status() == WL_CONNECTED && WiFi.SSID().equals(sSsid)) {
      savedNetwork += F(" <span class=\"status-ok-text\">(Connected)</span>");
    }
    savedNetwork += F("</li>");
    savedCount++;
    clearSensitiveString(sSsid);
  }

  if (savedCount == 0 && preferences.getBool("configured", false)) {
    String legacySsid = preferences.getString("ssid", String());
    if (legacySsid.length() > 0 && legacySsid.length() <= WIFI_SSID_MAX_LENGTH) {
      savedNetwork = F("<ul style=\"padding-left:1.2rem;margin:0.5rem 0\"><li><span style=\"color:#5f6368;font-size:0.85rem;margin-right:0.4rem\">Slot 1:</span><strong>");
      savedNetwork += escapeHtml(legacySsid);
      savedNetwork += F("</strong> <span class=\"status-ok-text\">(Preferred)</span>");
      if (WiFi.status() == WL_CONNECTED && WiFi.SSID().equals(legacySsid)) {
        savedNetwork += F(" <span class=\"status-ok-text\">(Connected)</span>");
      }
      savedNetwork += F("</li>");
      savedCount = 1;
    }
    clearSensitiveString(legacySsid);
  }

  const bool hasSavedRecord =
    preferences.isKey("active_slot") ||
    preferences.getBool("configured", false) ||
    savedCount > 0;
  preferences.end();

  if (savedCount > 0) {
    savedNetwork += F("</ul>");
  } else if (hasSavedRecord) {
    savedNetwork = F("Saved network settings could not be read.");
  } else {
    savedNetwork = F("No Wi-Fi network is saved.");
  }

  String page = FPSTR(CONFIGURATION_PAGE);

  String notice;
  switch (configurationNotice) {
    case ConfigurationNotice::Forgotten:
      notice = F("Saved Wi-Fi was forgotten. RJ will not reconnect to it.");
      break;
    case ConfigurationNotice::ForgetFailed:
      notice = F("Could not forget saved Wi-Fi. Please retry.");
      break;
    case ConfigurationNotice::ForgetBusy:
      notice = F("A Wi-Fi connection is in progress. Wait and retry.");
      break;
    case ConfigurationNotice::StationClearFailed:
      notice = F("Could not clear station settings. Saved Wi-Fi was not changed.");
      break;
    case ConfigurationNotice::StorageFull:
      notice = F("All five Wi-Fi network slots are full. Forget a network to save a new one.");
      break;
    case ConfigurationNotice::None:
      break;
  }
  configurationNotice = ConfigurationNotice::None;

  String enrollmentSection;
  String registeredDeviceId;
  const bool registered = isDeviceRegistered(&registeredDeviceId);

  if (registered) {
    enrollmentSection = F("<section>\n"
      "    <h2>Device Registration</h2>\n"
      "    <div class=\"status-badge status-ok\">RJ is registered with the Cloud.</div>\n"
      "    <p>Device ID: <code>");
    enrollmentSection += escapeHtml(registeredDeviceId);
    enrollmentSection += F("</code></p>\n"
      "    <p>Factory MAC: <code>");
    enrollmentSection += escapeHtml(factoryBaseMacAddress);
    enrollmentSection += F("</code></p>\n"
      "    <p class=\"field-desc\">This device is already enrolled. The device token is stored securely in hardware NVS.</p>\n"
      "  </section>");
  } else if (WiFi.status() != WL_CONNECTED) {
    enrollmentSection = F("<section>\n"
      "    <h2>Device Registration</h2>\n"
      "    <div class=\"status-badge status-warn\">Wi-Fi Connection Required</div>\n"
      "    <p>RJ must be connected to an internet-enabled Wi-Fi network before registering with the Cloud.</p>\n"
      "    <p>Factory MAC: <code>");
    enrollmentSection += escapeHtml(factoryBaseMacAddress);
    enrollmentSection += F("</code></p>\n"
      "    <p class=\"field-desc\">Connect to Wi-Fi below first. Once connected, refresh this page to enter your setup secret.</p>\n"
      "  </section>");
  } else {
    enrollmentSection = F("<section id=\"enrollment-section\">\n"
      "    <h2>Device Registration</h2>\n"
      "    <p>Factory MAC: <code>");
    enrollmentSection += escapeHtml(factoryBaseMacAddress);
    enrollmentSection += F("</code></p>\n"
      "    <p>Wi-Fi Status: <span class=\"status-ok-text\">Connected (");
    enrollmentSection += WiFi.localIP().toString();
    enrollmentSection += F(")</span></p>\n"
      "    <div id=\"enroll-status-container\"></div>\n"
      "    <form id=\"enroll-form\" onsubmit=\"submitEnroll(event)\">\n"
      "      <label for=\"device_id\">Device ID</label>\n"
      "      <input id=\"device_id\" name=\"device_id\" type=\"text\" maxlength=\"64\" value=\"Bokya-10\" required pattern=\"[A-Za-z0-9\\-]{1,64}\">\n"
      "      <p class=\"field-desc\">Must match the Device ID used to generate the claim in the Owner Portal.</p>\n"
      "      <label for=\"setup_secret\">One-Time Setup Secret</label>\n"
      "      <input id=\"setup_secret\" name=\"setup_secret\" type=\"password\" maxlength=\"32\" required pattern=\"[A-Za-z0-9]{32}\" autocomplete=\"off\" placeholder=\"32-character secret from portal\">\n"
      "      <p class=\"field-desc\">Received from the RJ Video Studio Owner Portal.</p>\n"
      "      <button id=\"enroll-btn\" type=\"submit\">Enroll RJ Device</button>\n"
      "    </form>\n"
      "  </section>");
  }
  clearSensitiveString(registeredDeviceId);

  page.replace("{{SAVED_WIFI}}", savedNetwork);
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
  PGM_P responsePage = CONFIGURATION_ERROR_PAGE;

  if (valid) {
    if (isStationAttemptPending()) {
      responseStatus = 409;
      responsePage = CONNECTION_BUSY_PAGE;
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
        responsePage = STORAGE_FULL_PAGE;
      } else if (startStationConnection(ssid, password)) {
        responseStatus = 202;
        responsePage = CONNECTION_STARTED_PAGE;
      } else {
        responseStatus = 503;
        responsePage = CONNECTION_START_ERROR_PAGE;
      }
    }
  }
  clearSensitiveString(ssid);
  clearSensitiveString(password);
  sharingWebServer.clearRequestArguments();

  sendConfigurationPage(responseStatus, responsePage);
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
    sharingWebServer.sendHeader("Cache-Control", "no-store");
    sharingWebServer.send(409, "application/json",
      "{\"status\":\"busy\",\"message\":\"Wi-Fi is currently busy connecting or enrolling.\"}");
    return;
  }

  if (webScanRunning) {
    sharingWebServer.sendHeader("Cache-Control", "no-store");
    sharingWebServer.send(200, "application/json",
      "{\"status\":\"scanning\",\"message\":\"Scan already in progress.\"}");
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
      sharingWebServer.sendHeader("Cache-Control", "no-store");
      sharingWebServer.send(200, "application/json", "{\"status\":\"scanning\"}");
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
      sharingWebServer.sendHeader("Cache-Control", "no-store");
      sharingWebServer.send(200, "application/json", "{\"status\":\"scanning\"}");
      return;
    }
    sharingWebServer.sendHeader("Cache-Control", "no-store");
    sharingWebServer.send(500, "application/json",
      "{\"status\":\"error\",\"message\":\"Failed to start Wi-Fi scan. Please retry.\"}");
    return;
  }

  webScanRunning = true;
  webScanStartedAt = millis();
  sharingWebServer.sendHeader("Cache-Control", "no-store");
  sharingWebServer.send(200, "application/json", "{\"status\":\"scanning\"}");
}

static void handleScanResult() {
  sharingWebServer.sendHeader("Cache-Control", "no-store");
  if (!webScanRunning) {
    sharingWebServer.send(200, "application/json", "{\"status\":\"idle\"}");
    return;
  }

  int16_t count = WiFi.scanComplete();
  if (count == WIFI_SCAN_RUNNING) {
    if ((uint32_t)(millis() - webScanStartedAt) >= WIFI_SCAN_TIMEOUT_MS) {
      WiFi.scanDelete();
      webScanRunning = false;
      lastAutoReconnectAttemptAt = millis();
      sharingWebServer.send(200, "application/json",
        "{\"status\":\"error\",\"message\":\"Wi-Fi scan timed out.\"}");
      return;
    }
    sharingWebServer.send(200, "application/json", "{\"status\":\"scanning\"}");
    return;
  }

  if (count == WIFI_SCAN_FAILED) {
    WiFi.scanDelete();
    webScanRunning = false;
    lastAutoReconnectAttemptAt = millis();
    sharingWebServer.send(200, "application/json",
      "{\"status\":\"error\",\"message\":\"Wi-Fi scan failed.\"}");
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
  sharingWebServer.send(200, "application/json", json);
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

  sharingWebServer.sendHeader("Cache-Control", "no-store");
  sharingWebServer.send(200, "application/json", json);
}

static void handleForgetSlot() {
  if (stationConnectPending) {
    sharingWebServer.sendHeader("Cache-Control", "no-store");
    sharingWebServer.send(409, "application/json",
      "{\"status\":\"error\",\"message\":\"Wi-Fi is currently busy connecting. Wait and retry.\"}");
    return;
  }

  if (wifiStatusReconnectPending) {
    wifiStatusReconnectPending = false;
    if (WiFi.status() != WL_CONNECTED) {
      WiFi.disconnect(false, false);
    }
  }

  if (!sharingWebServer.hasArg("slot")) {
    sharingWebServer.sendHeader("Cache-Control", "no-store");
    sharingWebServer.send(400, "application/json",
      "{\"status\":\"error\",\"message\":\"Missing slot parameter.\"}");
    return;
  }

  int slot = sharingWebServer.arg("slot").toInt();
  if (slot < 0 || slot >= MAX_WIFI_SLOTS) {
    sharingWebServer.sendHeader("Cache-Control", "no-store");
    sharingWebServer.send(400, "application/json",
      "{\"status\":\"error\",\"message\":\"Invalid slot index.\"}");
    return;
  }

  if (!forgetSavedSlot(static_cast<uint8_t>(slot))) {
    sharingWebServer.sendHeader("Cache-Control", "no-store");
    sharingWebServer.send(500, "application/json",
      "{\"status\":\"error\",\"message\":\"Could not forget the selected network.\"}");
    return;
  }

  sharingWebServer.sendHeader("Cache-Control", "no-store");
  sharingWebServer.send(200, "application/json",
    "{\"status\":\"success\",\"message\":\"Network forgotten.\"}");
}

static void handleChangePassword() {
  if (!sharingWebServer.hasArg("slot") || !sharingWebServer.hasArg("password")) {
    sharingWebServer.clearRequestArguments();
    sharingWebServer.sendHeader("Cache-Control", "no-store");
    sharingWebServer.send(400, "application/json",
      "{\"status\":\"error\",\"message\":\"Missing slot or password parameter.\"}");
    return;
  }

  int slot = sharingWebServer.arg("slot").toInt();
  String newPass = sharingWebServer.arg("password");
  sharingWebServer.clearRequestArguments();

  if (slot < 0 || slot >= MAX_WIFI_SLOTS) {
    clearSensitiveString(newPass);
    sharingWebServer.sendHeader("Cache-Control", "no-store");
    sharingWebServer.send(400, "application/json",
      "{\"status\":\"error\",\"message\":\"Invalid slot index.\"}");
    return;
  }

  if (newPass.length() != 0 && (newPass.length() < 8 || newPass.length() > WIFI_PASSWORD_MAX_LENGTH)) {
    clearSensitiveString(newPass);
    sharingWebServer.sendHeader("Cache-Control", "no-store");
    sharingWebServer.send(400, "application/json",
      "{\"status\":\"error\",\"message\":\"Password must be blank or 8-63 characters.\"}");
    return;
  }

  bool reconnecting = false;
  const bool ok = updateSavedSlotPassword(static_cast<uint8_t>(slot), newPass, reconnecting);
  clearSensitiveString(newPass);

  if (!ok) {
    sharingWebServer.sendHeader("Cache-Control", "no-store");
    sharingWebServer.send(500, "application/json",
      "{\"status\":\"error\",\"message\":\"Failed to update password.\"}");
    return;
  }

  String json = "{\"status\":\"success\",\"reconnecting\":";
  json += reconnecting ? "true" : "false";
  json += ",\"message\":\"";
  json += reconnecting ? "Password updated. Reconnecting to network..." : "Password updated successfully.";
  json += "\"}";

  sharingWebServer.sendHeader("Cache-Control", "no-store");
  sharingWebServer.send(200, "application/json", json);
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
  sendConfigurationPage(404, NOT_FOUND_PAGE);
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
    taskENTER_CRITICAL(&enrollmentMux);
    enrollmentState = EnrollmentState::Error;
    strncpy(enrollmentErrorMessage, "Device is already registered", sizeof(enrollmentErrorMessage) - 1);
    enrollmentTaskHandle = nullptr;
    taskEXIT_CRITICAL(&enrollmentMux);
    memset(localSecret, 0, sizeof(localSecret));
    vTaskDelete(nullptr);
    return;
  }

  if (WiFi.status() != WL_CONNECTED) {
    taskENTER_CRITICAL(&enrollmentMux);
    enrollmentState = EnrollmentState::Error;
    strncpy(enrollmentErrorMessage, "Wi-Fi is not connected", sizeof(enrollmentErrorMessage) - 1);
    enrollmentTaskHandle = nullptr;
    taskEXIT_CRITICAL(&enrollmentMux);
    memset(localSecret, 0, sizeof(localSecret));
    vTaskDelete(nullptr);
    return;
  }

  time_t synchronizedTime = 0;
  time(&synchronizedTime);
  if (synchronizedTime < 1704067200) {
    configTime(0, 0, "pool.ntp.org", "time.cloudflare.com");
    const uint32_t syncStart = millis();
    while ((uint32_t)(millis() - syncStart) < 15000) {
      time(&synchronizedTime);
      if (synchronizedTime >= 1704067200) break;
      vTaskDelay(pdMS_TO_TICKS(200));
    }
  }

  if (synchronizedTime < 1704067200) {
    taskENTER_CRITICAL(&enrollmentMux);
    enrollmentState = EnrollmentState::Error;
    strncpy(enrollmentErrorMessage, "SNTP time synchronization failed. Check internet access.", sizeof(enrollmentErrorMessage) - 1);
    enrollmentTaskHandle = nullptr;
    taskEXIT_CRITICAL(&enrollmentMux);
    memset(localSecret, 0, sizeof(localSecret));
    vTaskDelete(nullptr);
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
    taskENTER_CRITICAL(&enrollmentMux);
    enrollmentState = EnrollmentState::Error;
    strncpy(enrollmentErrorMessage, "Could not initialize HTTPS client", sizeof(enrollmentErrorMessage) - 1);
    enrollmentTaskHandle = nullptr;
    taskEXIT_CRITICAL(&enrollmentMux);
    memset(localSecret, 0, sizeof(localSecret));
    vTaskDelete(nullptr);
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
    snprintf(errMsg, sizeof(errMsg), "Network or TLS error during enrollment (code %d)", httpStatus);
    taskENTER_CRITICAL(&enrollmentMux);
    enrollmentState = EnrollmentState::Error;
    strncpy(enrollmentErrorMessage, errMsg, sizeof(enrollmentErrorMessage) - 1);
    enrollmentTaskHandle = nullptr;
    taskEXIT_CRITICAL(&enrollmentMux);
    http.end();
    secureClient.stop();
    vTaskDelete(nullptr);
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
      snprintf(errMsg, sizeof(errMsg), "Setup secret is invalid or has expired (%d)", httpStatus);
    } else if (httpStatus == 404) {
      snprintf(errMsg, sizeof(errMsg), "Enrollment claim not found or expired (%d)", httpStatus);
    } else if (httpStatus == 409) {
      snprintf(errMsg, sizeof(errMsg), "Device registration conflict (%d)", httpStatus);
    } else {
      snprintf(errMsg, sizeof(errMsg), "Enrollment server error (HTTP %d)", httpStatus);
    }

    taskENTER_CRITICAL(&enrollmentMux);
    enrollmentState = EnrollmentState::Error;
    strncpy(enrollmentErrorMessage, errMsg, sizeof(enrollmentErrorMessage) - 1);
    enrollmentTaskHandle = nullptr;
    taskEXIT_CRITICAL(&enrollmentMux);
    vTaskDelete(nullptr);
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
    taskENTER_CRITICAL(&enrollmentMux);
    enrollmentState = EnrollmentState::Error;
    strncpy(enrollmentErrorMessage, "Enrollment server returned invalid response format", sizeof(enrollmentErrorMessage) - 1);
    enrollmentTaskHandle = nullptr;
    taskEXIT_CRITICAL(&enrollmentMux);
    vTaskDelete(nullptr);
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
    strncpy(
      enrollmentErrorMessage,
      "Enrollment succeeded on the server, but saving the device token failed. Generate a new setup claim from the owner portal only after checking the device registration status.",
      sizeof(enrollmentErrorMessage) - 1
    );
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

  String json = "{";
  if (state == EnrollmentState::InProgress) {
    json += "\"status\":\"in_progress\"";
  } else if (state == EnrollmentState::Success) {
    json += "\"status\":\"success\"";
  } else if (state == EnrollmentState::Error) {
    json += "\"status\":\"error\",\"message\":\"";
    for (size_t i = 0; errBuf[i] != '\0'; ++i) {
      if (errBuf[i] == '"') json += "\\\"";
      else if (errBuf[i] == '\\') json += "\\\\";
      else json += errBuf[i];
    }
    json += "\"";
  } else {
    json += "\"status\":\"idle\"";
  }
  json += "}";

  sharingWebServer.sendHeader("Cache-Control", "no-store");
  sharingWebServer.send(200, "application/json", json);
}

static ScreenMode screenMode = ScreenMode::Normal;
static uint8_t selectedMenuItem = 0;
static const char* const MENU_ITEMS[] = {
  "Videos",
  "Sharing",
  "Wi-Fi Status",
  "Back"
};
static constexpr uint8_t MENU_ITEM_COUNT = 4;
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

static void drawMenu() {
  oled.clearBuffer();
  oled.setFont(u8g2_font_6x12_tf);
  oled.drawStr(4, 12, "RJ Menu");

  const uint8_t topItem = (selectedMenuItem >= 3) ? (selectedMenuItem - 2) : 0;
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

  oled.sendBuffer();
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
  oled.sendBuffer();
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
  oled.sendBuffer();
}

static void drawConnectingStatus() {
  oled.clearBuffer();
  oled.setFont(u8g2_font_6x12_tf);
  oled.drawStr(15, 28, "CONNECTING");
  static const char* const dots[] = {"", ".", "..", "..."};
  oled.drawStr(76, 28, dots[connectingDots]);
  oled.drawStr(33, 48, "Please wait");
  oled.sendBuffer();
}

static void drawConnectionFailedStatus() {
  oled.clearBuffer();
  oled.setFont(u8g2_font_6x12_tf);
  oled.drawStr(12, 27, "CONNECTION FAILED");
  oled.drawStr(34, 47, "Please retry");
  oled.sendBuffer();
}

static void drawConnectedStatus(const IPAddress& address) {
  const String ipAddress = address.toString();
  oled.clearBuffer();
  oled.setFont(u8g2_font_6x12_tf);
  oled.drawStr(25, 25, "WIFI CONNECTED");
  oled.drawStr(18, 49, ipAddress.c_str());
  oled.sendBuffer();
}

static void drawSharingError() {
  oled.clearBuffer();
  oled.setFont(u8g2_font_6x12_tf);
  oled.drawStr(15, 28, "AP start failed");
  oled.drawStr(16, 46, "Returning to menu");
  oled.sendBuffer();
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
  if (WiFi.status() == WL_CONNECTED) {
    lastAutoReconnectAttemptAt = 0;
    autoReconnectFailCount = 0;
    candidateCount = 0;
    candidateIndex = 0;
    if (autoScanActive) {
      WiFi.scanDelete();
      autoScanActive = false;
    }
    if (currentAttemptSlot < MAX_WIFI_SLOTS) {
      Preferences prefs;
      if (prefs.begin("rj_wifi", false)) {
        if (prefs.getUChar("active_slot", 0xFF) != currentAttemptSlot) {
          prefs.putUChar("active_slot", currentAttemptSlot);
        }
        prefs.end();
      }
    }
    return;
  }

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

class HttpsDiagnosticClient : public NetworkClientSecure {
public:
  bool tlsHandshakeSucceeded = false;

  int connect(const char* host, uint16_t port, int32_t timeout) override {
    tlsHandshakeSucceeded = false;
    const int result = NetworkClientSecure::connect(host, port, timeout);
    tlsHandshakeSucceeded = result == 1;
    return result;
  }
};

static void onHttpsDiagnosticTimeSync(struct timeval*) {
  httpsDiagnosticSntpSynced = true;
}

static void runHttpsDiagnosticTask(void*) {
  httpsDiagnosticSntpSynced = false;
  esp_sntp_set_time_sync_notification_cb(onHttpsDiagnosticTimeSync);
  configTime(0, 0, "pool.ntp.org", "time.cloudflare.com");

  const uint32_t syncStartedAt = millis();
  while (!httpsDiagnosticSntpSynced &&
         (uint32_t)(millis() - syncStartedAt) <
           HTTPS_DIAGNOSTIC_TIME_SYNC_TIMEOUT_MS) {
    vTaskDelay(pdMS_TO_TICKS(200));
  }

  time_t synchronizedTime = 0;
  time(&synchronizedTime);
  if (!httpsDiagnosticSntpSynced || synchronizedTime < 1704067200) {
    Serial.println("HTTPS diagnostic: SNTP sync failed; request not attempted");
    vTaskDelete(nullptr);
    return;
  }
  Serial.println("HTTPS diagnostic: SNTP sync succeeded");

  HttpsDiagnosticClient secureClient;
  secureClient.useBuiltinCACertBundle();
  secureClient.setHandshakeTimeout(8);

  HTTPClient http;
  http.setConnectTimeout(8000);
  http.setTimeout(5000);
  http.setFollowRedirects(HTTPC_DISABLE_FOLLOW_REDIRECTS);
  if (!http.begin(secureClient, SUPABASE_ROOT_URL)) {
    Serial.println("HTTPS diagnostic: request initialization failed; TLS not attempted");
    vTaskDelete(nullptr);
    return;
  }

  const int httpStatus = http.GET();
  Serial.printf(
    "HTTPS diagnostic: TLS chain/hostname validation %s\n",
    secureClient.tlsHandshakeSucceeded ? "succeeded" : "failed"
  );
  if (httpStatus > 0) {
    Serial.printf("HTTPS diagnostic: HTTP status %d\n", httpStatus);
  } else {
    Serial.printf(
      "HTTPS diagnostic: HTTP status unavailable (client error %d)\n",
      httpStatus
    );
  }

  http.end();
  secureClient.stop();
  vTaskDelete(nullptr);
}

static void maybeStartHttpsDiagnostic() {
  if (httpsDiagnosticStarted || sharingApActive ||
      WiFi.status() != WL_CONNECTED) {
    return;
  }

  httpsDiagnosticStarted = true;
  if (xTaskCreate(
        runHttpsDiagnosticTask,
        "rj_https_diagnostic",
        8192,
        nullptr,
        1,
        nullptr
      ) != pdPASS) {
    Serial.println("HTTPS diagnostic: could not start worker task");
  }
}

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
  time(&synchronizedTime);
  if (synchronizedTime < 1704067200) {
    configTime(0, 0, "pool.ntp.org", "time.cloudflare.com");
    const uint32_t syncStart = millis();
    while ((uint32_t)(millis() - syncStart) < 15000) {
      time(&synchronizedTime);
      if (synchronizedTime >= 1704067200) break;
      vTaskDelay(pdMS_TO_TICKS(200));
    }
  }

  if (synchronizedTime < 1704067200) {
    Serial.println("Heartbeat: SNTP time sync failed; cannot validate TLS certificate");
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
    Serial.println("Heartbeat: could not initialize HTTPS connection");
    clearSensitiveString(token);
    http.end();
    secureClient.stop();
    return;
  }

  String authHeader = String("Bearer ") + token;
  clearSensitiveString(token);
  http.addHeader("Authorization", authHeader);
  clearSensitiveString(authHeader);
  http.addHeader("Content-Type", "application/json");

  const int httpStatus = http.POST("{}");

  if (httpStatus <= 0) {
    Serial.printf("Heartbeat: network or TLS error (code %d)\n", httpStatus);
  } else if (httpStatus == 200) {
    Serial.println("Heartbeat: success (HTTP 200)");
  } else {
    Serial.printf("Heartbeat: server returned HTTP %d\n", httpStatus);
  }

  if (httpStatus > 0) {
    String responseBody = http.getString();
    clearSensitiveString(responseBody);
  }

  http.end();
  secureClient.stop();
}

static void runHeartbeatTask(void*) {
  executeHeartbeat();

  const uint32_t finishedAt = millis();
  taskENTER_CRITICAL(&heartbeatMux);
  if (lastHeartbeatAttemptAt != 0 &&
      (uint32_t)(finishedAt - lastHeartbeatAttemptAt) >= HEARTBEAT_INTERVAL_MS) {
    lastHeartbeatAttemptAt = finishedAt;
  }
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
    Serial.println("Heartbeat: could not start worker task");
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

static void handleTouchEvent(TouchEvent event) {
  if (event == TouchEvent::None) return;

  if (screenMode == ScreenMode::VideoPlaying) {
    if (event == TouchEvent::ShortPress) {
      playNextVideo();
    } else if (event == TouchEvent::LongPress) {
      stopVideoPlayback();
      videoTouchPending = false;
      videoTouchStartedAt = 0;
      screenMode = ScreenMode::Menu;
      oled.begin();
      drawMenu();
    }
    return;
  }

  if (screenMode == ScreenMode::VideoError) {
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
      screenMode = ScreenMode::Normal;
      currentExpression = (currentExpression + 1) % 8;
      showExpression(currentExpression);
    } else {
      screenMode = ScreenMode::Menu;
      selectedMenuItem = 0;
      drawMenu();
    }
    return;
  }

  if (screenMode == ScreenMode::Normal) {
    if (event == TouchEvent::ShortPress) {
      currentExpression = (currentExpression + 1) % 8;
      showExpression(currentExpression);
    } else {
      screenMode = ScreenMode::Menu;
      selectedMenuItem = 0;
      drawMenu();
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
  } else if (selectedMenuItem == 0) {
    startVideoMode();
  } else if (selectedMenuItem == 1) {
    if (startSharingAp()) {
      screenMode = ScreenMode::Sharing;
      drawSharingScreen();
    } else {
      screenMode = ScreenMode::SharingError;
      sharingErrorAt = millis();
      drawSharingError();
    }
  } else if (selectedMenuItem == 2) {
    screenMode = ScreenMode::WifiStatus;
    selectedWifiStatusItem = 0;
    drawWifiStatusScreen();
  } else {
    if (sharingApActive) {
      stopSharingAp(false);
    }
    screenMode = ScreenMode::Normal;
    showExpression(currentExpression);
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

static bool sdCreateTestFile() {
  if (!sdCardMounted) {
    Serial.println("Cannot create test file: microSD not mounted");
    return false;
  }
  File file = SD.open("/rj_test.txt", FILE_WRITE);
  if (!file) {
    Serial.println("Failed to create /rj_test.txt for writing");
    return false;
  }
  const char testMessage[] = "RJ microSD test file OK\n";
  const size_t written = file.print(testMessage);
  file.close();
  if (written > 0) {
    Serial.printf("Successfully wrote %u bytes to /rj_test.txt\n",
      static_cast<unsigned int>(written));
    return true;
  } else {
    Serial.println("Write to /rj_test.txt failed (0 bytes written)");
    return false;
  }
}

static bool sdReadTestFile() {
  if (!sdCardMounted) {
    Serial.println("Cannot read test file: microSD not mounted");
    return false;
  }
  File file = SD.open("/rj_test.txt", FILE_READ);
  if (!file) {
    Serial.println("Failed to open /rj_test.txt for reading");
    return false;
  }
  if (file.isDirectory()) {
    Serial.println("/rj_test.txt is a directory, not a file");
    file.close();
    return false;
  }
  Serial.println("--- Reading /rj_test.txt ---");
  while (file.available()) {
    Serial.write(file.read());
  }
  file.close();
  Serial.println("--- End of file ---");
  return true;
}

static bool sdListFiles() {
  if (!sdCardMounted) {
    Serial.println("Cannot list files: microSD not mounted");
    return false;
  }
  File root = SD.open("/");
  if (!root || !root.isDirectory()) {
    Serial.println("Failed to open microSD root directory");
    if (root) root.close();
    return false;
  }

  Serial.println("--- microSD Root Directory Listing ---");
  File file = root.openNextFile();
  uint16_t entryCount = 0;
  while (file) {
    if (file.isDirectory()) {
      Serial.printf("  [DIR]  %s\n", file.name());
    } else {
      Serial.printf("  [FILE] %s  (%u bytes)\n",
        file.name(), static_cast<unsigned int>(file.size()));
    }
    entryCount++;
    file.close();
    file = root.openNextFile();
  }
  root.close();
  Serial.printf("Total entries found: %u\n", static_cast<unsigned int>(entryCount));
  Serial.println("--------------------------------------");
  return true;
}

static bool sdDeleteTestFile() {
  if (!sdCardMounted) {
    Serial.println("Cannot delete test file: microSD not mounted");
    return false;
  }
  if (!SD.exists("/rj_test.txt")) {
    Serial.println("/rj_test.txt does not exist to delete");
    return true;
  }
  if (SD.remove("/rj_test.txt")) {
    Serial.println("Successfully deleted /rj_test.txt");
    return true;
  } else {
    Serial.println("Failed to delete /rj_test.txt");
    return false;
  }
}

static void sdPrintStorageInfo() {
  if (!sdCardMounted) {
    Serial.println("microSD storage info unavailable: Card is not mounted");
    return;
  }

  uint64_t totalBytes = SD.totalBytes();
  uint64_t usedBytes = SD.usedBytes();

  // If filesystem total is unavailable (0), fallback to raw card size if available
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
  const double totalMB = static_cast<double>(totalBytes) / (1024.0 * 1024.0);
  const double usedMB = static_cast<double>(usedBytes) / (1024.0 * 1024.0);
  const double freeMB = static_cast<double>(freeBytes) / (1024.0 * 1024.0);
  const double usagePercent = (totalBytes > 0)
    ? ((static_cast<double>(usedBytes) / static_cast<double>(totalBytes)) * 100.0)
    : 0.0;

  Serial.println("--- microSD Storage Information ---");
  Serial.printf("  Total Space: %.2f MB\n", totalMB);
  Serial.printf("  Used Space:  %.2f MB\n", usedMB);
  Serial.printf("  Free Space:  %.2f MB\n", freeMB);
  Serial.printf("  Usage:       %.1f%%\n", usagePercent);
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

static void sdScanVideoFiles() {
  if (!sdCardMounted) {
    Serial.println("Cannot scan video files: microSD not mounted");
    return;
  }

  if (!SD.exists(RJV_VIDEO_DIR)) {
    Serial.printf("Video scan: %s directory not found\n", RJV_VIDEO_DIR);
    return;
  }

  File dir = SD.open(RJV_VIDEO_DIR);
  if (!dir || !dir.isDirectory()) {
    Serial.printf("Failed to open video directory: %s\n", RJV_VIDEO_DIR);
    if (dir) dir.close();
    return;
  }

  Serial.printf("\n--- Scanning %s for RJV1 Videos ---\n", RJV_VIDEO_DIR);

  static constexpr uint8_t MAX_SCAN_FILES = 32;
  char scanNames[MAX_SCAN_FILES][MAX_VIDEO_NAME_LEN];
  size_t scanSizes[MAX_SCAN_FILES];
  uint8_t scanCount = 0;

  File file = dir.openNextFile();
  while (file && scanCount < MAX_SCAN_FILES) {
    if (!file.isDirectory()) {
      const char* rawName = file.name();
      const char* baseName = strrchr(rawName, '/');
      baseName = (baseName != nullptr) ? (baseName + 1) : rawName;
      const size_t nameLen = strlen(baseName);
      if (nameLen >= 4 && strcasecmp(baseName + nameLen - 4, ".rjv") == 0) {
        snprintf(scanNames[scanCount], MAX_VIDEO_NAME_LEN, "%s", baseName);
        scanSizes[scanCount] = file.size();
        scanCount++;
      }
    }
    file.close();
    file = dir.openNextFile();
  }
  if (file) {
    file.close();
  }
  dir.close();

  uint16_t validCount = 0;
  uint16_t invalidCount = 0;

  for (uint8_t i = 0; i < scanCount; i++) {
    char fullPath[128];
    snprintf(fullPath, sizeof(fullPath), "%s/%s", RJV_VIDEO_DIR, scanNames[i]);
    Rjv1Header header = {};
    if (sdValidateRjvFile(fullPath, &header)) {
      Serial.printf("  [VALID]   %-16s %u B, %u FPS, %u frames, %u ms\n",
        scanNames[i],
        static_cast<unsigned int>(scanSizes[i]),
        static_cast<unsigned int>(header.fps),
        static_cast<unsigned int>(header.frameCount),
        static_cast<unsigned int>(header.durationMs));
      validCount++;
    } else {
      Serial.printf("  [INVALID] %-16s %u B (Header/Size validation failed)\n",
        scanNames[i], static_cast<unsigned int>(scanSizes[i]));
      invalidCount++;
    }
  }

  Serial.printf("Video scan complete: %u valid, %u invalid file(s) found\n",
    static_cast<unsigned int>(validCount), static_cast<unsigned int>(invalidCount));
  Serial.println("-----------------------------------------------\n");
}

static void testSDCardFileOperations() {
  if (!sdCardMounted) {
    Serial.println("Skipping microSD file operations test (card not mounted)");
    return;
  }

  Serial.println("\n========== microSD File Operations Test ==========");
  sdCreateTestFile();
  sdReadTestFile();
  sdListFiles();
  sdDeleteTestFile();
  sdPrintStorageInfo();
  sdScanVideoFiles();
  Serial.println("==================================================\n");
}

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
static bool videoPlaying = false;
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
  oled.sendBuffer();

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
    screenMode = ScreenMode::Normal;
    showExpression(currentExpression);
    return;
  }

  videoPlaylistIndex = (videoPlaylistIndex + 1) % videoPlaylistCount;
  if (!playVideoByIndex(videoPlaylistIndex)) {
    stopVideoPlayback();
    screenMode = ScreenMode::Normal;
    showExpression(currentExpression);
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
    oled.sendBuffer();
    screenMode = ScreenMode::VideoError;
    videoErrorAt = millis();
    return;
  }

  if (!sdCardMounted) {
    oled.clearBuffer();
    oled.setFont(u8g2_font_6x12_tf);
    oled.drawStr(12, 28, "microSD Card");
    oled.drawStr(22, 46, "Not Detected");
    oled.sendBuffer();
    screenMode = ScreenMode::VideoError;
    videoErrorAt = millis();
    return;
  }

  if (!SD.exists(RJV_VIDEO_DIR)) {
    oled.clearBuffer();
    oled.setFont(u8g2_font_6x12_tf);
    oled.drawStr(22, 28, "/videos Folder");
    oled.drawStr(37, 46, "Not Found");
    oled.sendBuffer();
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
    oled.sendBuffer();
    screenMode = ScreenMode::VideoError;
    videoErrorAt = millis();
    return;
  }

  videoPlaylistIndex = 0;
  if (playVideoByIndex(0)) {
    screenMode = ScreenMode::VideoPlaying;
  } else {
    screenMode = ScreenMode::Normal;
    showExpression(currentExpression);
  }
}

static void processVideoPlayback() {
  if (!videoPlaying || !activeVideoFile) {
    return;
  }

  const uint32_t now = millis();

  if ((int32_t)(now - nextFrameDueAt) >= 0) {
    if (activeVideoCurrentFrame >= activeVideoHeader.frameCount) {
      if (!activeVideoFile.seek(sizeof(Rjv1Header))) {
        Serial.println("Video playback: Loop seek failed");
        stopVideoPlayback();
        screenMode = ScreenMode::Normal;
        showExpression(currentExpression);
        return;
      }
      activeVideoCurrentFrame = 0;
    }

    const size_t bytesRead = activeVideoFile.read(videoFrameBuffer, RJV1_FRAME_SIZE);
    if (bytesRead != RJV1_FRAME_SIZE) {
      Serial.println("Video playback: Frame read error");
      stopVideoPlayback();
      screenMode = ScreenMode::Normal;
      showExpression(currentExpression);
      return;
    }

    oled.clearBuffer();
    oled.drawBitmap(0, 0, 16, 64, videoFrameBuffer);
    oled.sendBuffer();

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
  oled.sendBuffer();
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
    Serial.println("Video sync: failed to begin HTTPS download");
    return false;
  }

  const int httpStatus = downloadHttp.GET();
  if (httpStatus != 200) {
    Serial.printf("Video sync: download GET returned HTTP %d\n", httpStatus);
    downloadHttp.end();
    return false;
  }

  const int contentLength = downloadHttp.getSize();
  if (contentLength != static_cast<int>(expectedSize)) {
    Serial.printf("Video sync: Content-Length mismatch (%d != %u)\n",
      contentLength, static_cast<unsigned int>(expectedSize));
    downloadHttp.end();
    return false;
  }

  File tmpFile = SD.open(tmpPath, FILE_WRITE);
  if (!tmpFile) {
    Serial.printf("Video sync: failed to open temporary file %s for write\n", tmpPath);
    downloadHttp.end();
    return false;
  }

  WiFiClient* stream = downloadHttp.getStreamPtr();
  if (stream == nullptr) {
    Serial.println("Video sync: failed to get stream pointer");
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
          Serial.println("Video sync: SD write error");
          writeError = true;
          break;
        }
        totalBytesWritten += written;
        lastDataAt = millis();
      }
    } else {
      if ((uint32_t)(millis() - lastDataAt) > 10000) {
        Serial.println("Video sync: stream read timeout");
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
    Serial.printf("Video sync: incomplete download (%u of %u bytes)\n",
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
    Serial.println("Video sync: stopping playback to prioritize transfer");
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

  Serial.printf("Video sync: renamed to %s\n", canonicalName);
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
  if (synchronizedTime < 1704067200) {
    configTime(0, 0, "pool.ntp.org", "time.cloudflare.com");
    const uint32_t syncStart = millis();
    while ((uint32_t)(millis() - syncStart) < 15000) {
      time(&synchronizedTime);
      if (synchronizedTime >= 1704067200) break;
      vTaskDelay(pdMS_TO_TICKS(200));
    }
  }

  if (synchronizedTime < 1704067200) {
    Serial.println("Video sync: SNTP time sync failed; cannot validate TLS certificate");
    clearSensitiveString(token);
    return;
  }

  NetworkClientSecure secureClient;
  secureClient.useBuiltinCACertBundle();
  secureClient.setHandshakeTimeout(10);

  HTTPClient http;
  configureSyncHttp(http);

  if (!http.begin(secureClient, SUPABASE_ROOT_URL "functions/v1/device-video-sync")) {
    Serial.println("Video sync: could not initialize HTTPS connection");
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
    Serial.printf("Video sync: network or TLS error (code %d)\n", httpStatus);
    http.end();
    secureClient.stop();
    return;
  }

  if (httpStatus != 200) {
    Serial.printf("Video sync: server returned HTTP %d\n", httpStatus);
    http.end();
    secureClient.stop();
    return;
  }

  const int declaredSize = http.getSize();
  if (declaredSize > static_cast<int>(MAX_RJV1_SYNC_RESPONSE_SIZE)) {
    Serial.printf("Video sync: declared Content-Length (%d B) exceeds %u limit\n",
      declaredSize, static_cast<unsigned int>(MAX_RJV1_SYNC_RESPONSE_SIZE));
    http.end();
    secureClient.stop();
    return;
  }

  String responsePayload = http.getString();
  http.end();

  if (responsePayload.length() == 0 ||
      (declaredSize > 0 && responsePayload.length() != static_cast<size_t>(declaredSize))) {
    Serial.println("Video sync: inventory response read error");
    clearSensitiveString(responsePayload);
    secureClient.stop();
    return;
  }

  cJSON* root = cJSON_Parse(responsePayload.c_str());
  clearSensitiveString(responsePayload);

  if (root == nullptr) {
    Serial.println("Video sync: failed to parse JSON response");
    secureClient.stop();
    return;
  }

  cJSON* okItem = cJSON_GetObjectItemCaseSensitive(root, "ok");
  if (!cJSON_IsTrue(okItem)) {
    Serial.println("Video sync: response ok flag is not true");
    cJSON_Delete(root);
    secureClient.stop();
    return;
  }

  cJSON* videosArray = cJSON_GetObjectItemCaseSensitive(root, "videos");
  if (!cJSON_IsArray(videosArray)) {
    Serial.println("Video sync: response videos field is not an array");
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
      Serial.printf("Video sync: skipping invalid cloud video entry #%d\n", i);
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
          Serial.printf("Video sync: recovered valid backup to %s\n", finalPath);
        } else {
          Serial.printf("Video sync: failed to restore backup %s to %s; preserving .bak\n", bakPath, finalPath);
        }
      } else {
        Serial.printf("Video sync: orphan backup %s failed validation; preserving .bak\n", bakPath);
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
        Serial.printf("Video sync: failed to create %s directory\n", RJV_VIDEO_DIR);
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

    Serial.printf("Video sync: downloading %s (%u B)...\n",
      cloudItem.filename, static_cast<unsigned int>(cloudItem.fileSize));

    const bool dlOk = downloadCloudVideoFile(
      secureClient,
      cloudItem.downloadUrl,
      cloudItem.fileSize,
      tmpPath
    );

    if (!dlOk) {
      Serial.printf("Video sync: download failed for %s\n", cloudItem.filename);
      if (SD.exists(tmpPath)) {
        SD.remove(tmpPath);
      }
      errorCount++;
      continue;
    }

    // Validate the downloaded temporary file using the 40-byte RJV1 header logic
    Rjv1Header tmpHeader = {};
    if (!sdValidateRjvFile(tmpPath, &tmpHeader)) {
      Serial.printf("Video sync: header validation failed on downloaded file %s\n", tmpPath);
      SD.remove(tmpPath);
      errorCount++;
      continue;
    }

    char tmpHexId[17] = {};
    formatHex16(tmpHeader.videoId, tmpHexId);
    const uint32_t validatedTmpSize = 40 + (tmpHeader.frameCount * RJV1_FRAME_SIZE);

    if (strcasecmp(tmpHexId, cloudItem.videoId) != 0 ||
        validatedTmpSize != cloudItem.fileSize) {
      Serial.printf("Video sync: metadata mismatch on downloaded file %s\n", cloudItem.filename);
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
        Serial.printf("Video sync: failed to create backup %s\n", bakPath);
        SD.remove(tmpPath);
        errorCount++;
        continue;
      }
      backupCreated = true;
    }

    // b. Rename validated .tmp to finalPath
    if (!SD.rename(tmpPath, finalPath)) {
      Serial.printf("Video sync: failed to rename %s to %s\n", tmpPath, finalPath);
      SD.remove(tmpPath);
      if (backupCreated) {
        if (!SD.rename(bakPath, finalPath)) {
          Serial.printf("Video sync: CRITICAL: failed to restore backup %s to %s; preserving .bak\n", bakPath, finalPath);
        } else {
          Serial.println("Video sync: restored original file from backup");
        }
      }
      errorCount++;
      continue;
    }

    // c. Replacement succeeded; valid finalPath is now in place. Remove backup.
    if (backupCreated && SD.exists(bakPath)) {
      if (!SD.remove(bakPath)) {
        Serial.printf("Video sync: warning: failed to remove backup %s\n", bakPath);
      }
    }

    Serial.printf("Video sync: successfully saved %s (%u B)\n",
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
      Serial.println("Video sync: Wi-Fi lost during upload pass; aborting");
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
      Serial.printf("Video sync: local file %s failed RJV1 validation; skipping\n", currentFilename);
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
      Serial.println("Video sync: upload unauthorized");
      break;
    }

    if (reserveStatus == 409 || reserveStatus != 200 || reserveResp.length() == 0) {
      Serial.printf("Video sync: reserve %s failed (%d)\n", currentFilename, reserveStatus);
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
    Serial.printf("Video sync: uploading %s\n", currentFilename);

    if (!uploadCloudVideoFile(secureClient, uploadUrl, fullPath, expectedFileSize)) {
      Serial.println("Video sync: storage PUT failed");
      continue;
    }

    // 3. Send complete request
    char completePayload[64];
    snprintf(completePayload, sizeof(completePayload),
      "{\"action\":\"complete\",\"video_id\":\"%s\"}", hexVideoId);

    String completeResp;
    const int completeStatus = postDeviceVideoUpload(secureClient, completePayload, completeResp);

    if (completeStatus == 401 || completeStatus == 403) {
      Serial.println("Video sync: complete unauthorized");
      break;
    }

    if (completeStatus != 200 || completeResp.length() == 0) {
      Serial.printf("Video sync: complete failed (%d)\n", completeStatus);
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
      Serial.printf("Video sync: uploaded %s\n", currentFilename);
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

  if (!isDeviceRegistered()) {
    return;
  }

  const uint32_t now = millis();
  if (!videoSyncInitialPending && lastVideoSyncAttemptAt != 0 &&
      (uint32_t)(now - lastVideoSyncAttemptAt) < VIDEO_SYNC_INTERVAL_MS) {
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
          Serial.printf("Video sync: resumed playback of %s at frame %u\n",
            suspendedVideoName, static_cast<unsigned int>(suspendedVideoFrame));
        } else {
          Serial.printf("Video sync: failed to resume %s; falling back to face\n", suspendedVideoName);
        }
      } else {
        Serial.printf("Video sync: previously playing video %s not found in playlist; falling back to face\n",
          suspendedVideoName);
      }
    }

    suspendedVideoName[0] = '\0';
    suspendedVideoFrame = 0;

    if (!resumed) {
      screenMode = ScreenMode::Normal;
      if (face != nullptr) {
        showExpression(currentExpression);
      }
    }
  }
}

void setup() {
  Serial.begin(115200);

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

  pinMode(TOUCH_PIN, INPUT);

  Wire.begin(21, 22);

  oled.setI2CAddress(0x3C << 1);
  oled.setBusClock(50000);
  oled.begin();
  oled.clearBuffer();
  oled.sendBuffer();

  initSDCard();
  if (sdCardMounted) {
    sdPrintStorageInfo();
    populateVideoPlaylist();
  }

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

  startSavedWiFiConnection();
}

void loop() {
  handleTouchEvent(updateTouch());

  processStationConnection();

  if (sharingApActive) {
    sharingWebServer.handleClient();
  }

  updateWifiStatusScreen();
  processStationReconnect();
  maybeStartHttpsDiagnostic();
  processHeartbeat();
  processVideoSync();

  const uint32_t statusNow = millis();
  if (screenMode == ScreenMode::WifiConnecting &&
      (uint32_t)(statusNow - connectingStatusUpdatedAt) >=
        CONNECTING_UPDATE_MS) {
    connectingStatusUpdatedAt = statusNow;
    connectingDots = (connectingDots + 1) % 4;
    drawConnectingStatus();
  }

  const uint32_t now = millis();
  if (screenMode == ScreenMode::Normal && face != nullptr) {
    face->Update();
  } else if (screenMode == ScreenMode::SharingError &&
             (uint32_t)(now - sharingErrorAt) >= SHARING_ERROR_MS) {
    screenMode = ScreenMode::Menu;
    drawMenu();
  } else if (screenMode == ScreenMode::VideoPlaying) {
    processVideoPlayback();
  } else if (screenMode == ScreenMode::VideoError &&
             (uint32_t)(now - videoErrorAt) >= VIDEO_ERROR_MS) {
    screenMode = ScreenMode::Menu;
    drawMenu();
  }
}
