
#include <WiFi.h>
#include <WebServer.h>
#include <Preferences.h>

WebServer server(80);
Preferences preferences;

#define MAX_NETWORKS 5

const char* apName = "RJ-Setup";
// Set a unique WPA2 setup password (>= 8 characters) before flashing.
const char* apPassword = "CHANGE_ME_UNIQUE_PASSWORD";

bool scanRunning = false;
bool connectionPending = false;

String pendingSSID = "";
String pendingPassword = "";
String lastMessage = "RJ Wi-Fi Manager Ready";

unsigned long connectionStartTime = 0;

const unsigned long CONNECTION_TIMEOUT = 35000;

// Automatic connection after every power-up.
bool autoConnectMode = false;
bool autoAttemptInProgress = false;
int nextSavedNetworkIndex = 0;
unsigned long nextAutoAttemptTime = 0;
const unsigned long AUTO_RETRY_DELAY = 5000;

// ---------------- JSON HELPER ----------------

String jsonEscape(String value) {
  String output = "";

  for (int i = 0; i < value.length(); i++) {
    char c = value[i];

    if (c == '"' || c == '\\') {
      output += '\\';
      output += c;
    } else if (c == '\n' || c == '\r') {
      output += ' ';
    } else if ((uint8_t)c >= 32) {
      output += c;
    }
  }

  return output;
}

// ---------------- SAVE NETWORK ----------------

bool saveNetwork(String ssid, String password) {
  preferences.begin("rj-wifi", false);

  int slot = -1;

  for (int i = 0; i < MAX_NETWORKS; i++) {
    String key = "ssid" + String(i);
    String existing = preferences.getString(key.c_str(), "");

    if (existing == ssid) {
      slot = i;
      break;
    }

    if (existing == "" && slot == -1) {
      slot = i;
    }
  }

  if (slot == -1) {
    preferences.end();
    return false;
  }

  String ssidKey = "ssid" + String(slot);
  String passKey = "pass" + String(slot);

  preferences.putString(ssidKey.c_str(), ssid);
  preferences.putString(passKey.c_str(), password);

  preferences.end();

  return true;
}

// ---------------- FORGET NETWORK ----------------

void forgetNetwork(int index) {
  if (index < 0 || index >= MAX_NETWORKS) {
    return;
  }

  preferences.begin("rj-wifi", false);

  String key = "ssid" + String(index);
  String forgottenSSID =
    preferences.getString(key.c_str(), "");

  preferences.end();

  if (forgottenSSID.length() == 0) {
    return;
  }

  if (WiFi.status() == WL_CONNECTED &&
      WiFi.SSID() == forgottenSSID) {
    WiFi.disconnect(false, false);
  }

  preferences.begin("rj-wifi", false);

  for (int i = index; i < MAX_NETWORKS - 1; i++) {
    String currentSSID = "ssid" + String(i);
    String currentPass = "pass" + String(i);

    String nextSSID = "ssid" + String(i + 1);
    String nextPass = "pass" + String(i + 1);

    String nextSSIDValue =
      preferences.getString(nextSSID.c_str(), "");

    String nextPassValue =
      preferences.getString(nextPass.c_str(), "");

    if (nextSSIDValue.length() > 0) {
      preferences.putString(
        currentSSID.c_str(), nextSSIDValue
      );

      preferences.putString(
        currentPass.c_str(), nextPassValue
      );
    } else {
      preferences.remove(currentSSID.c_str());
      preferences.remove(currentPass.c_str());
    }
  }

  String lastSSID = "ssid" + String(MAX_NETWORKS - 1);
  String lastPass = "pass" + String(MAX_NETWORKS - 1);

  preferences.remove(lastSSID.c_str());
  preferences.remove(lastPass.c_str());

  preferences.end();

  Serial.print("Forgot network: ");
  Serial.println(forgottenSSID);
}

// ---------------- SCAN MANAGEMENT ----------------

void handleScanStart() {
  if (connectionPending) {
    server.send(409, "application/json",
      "{\"state\":\"busy\",\"message\":\"Connection in progress.\"}");
    return;
  }

  if (scanRunning) {
    server.send(200, "application/json",
      "{\"state\":\"scanning\"}");
    return;
  }

  WiFi.scanDelete();

  Serial.println("Starting asynchronous Wi-Fi scan...");

  int result = WiFi.scanNetworks(true, true);

  if (result == WIFI_SCAN_FAILED) {
    scanRunning = false;

    server.send(500, "application/json",
      "{\"state\":\"error\",\"message\":\"Scan could not start.\"}");

    return;
  }

  scanRunning = true;

  server.send(200, "application/json",
    "{\"state\":\"scanning\"}");
}

void handleScanResult() {
  if (!scanRunning) {
    server.send(200, "application/json",
      "{\"state\":\"idle\"}");
    return;
  }

  int result = WiFi.scanComplete();

  if (result == WIFI_SCAN_RUNNING) {
    server.send(200, "application/json",
      "{\"state\":\"scanning\"}");
    return;
  }

  if (result == WIFI_SCAN_FAILED) {
    scanRunning = false;
    WiFi.scanDelete();

    server.send(200, "application/json",
      "{\"state\":\"error\",\"message\":\"Wi-Fi scan failed. Try again.\"}");

    return;
  }

  String json = "{\"state\":\"complete\",\"networks\":[";

  for (int i = 0; i < result; i++) {
    if (i > 0) {
      json += ",";
    }

    String ssid = jsonEscape(WiFi.SSID(i));

    json += "{\"ssid\":\"";
    json += ssid;
    json += "\",\"rssi\":";
    json += String(WiFi.RSSI(i));
    json += ",\"security\":\"";

    json +=
      (WiFi.encryptionType(i) == WIFI_AUTH_OPEN)
      ? "Open" : "Secured";

    json += "\"}";
  }

  json += "]}";

  Serial.print("Wi-Fi networks found: ");
  Serial.println(result);

  WiFi.scanDelete();
  scanRunning = false;

  server.send(200, "application/json", json);
}

// ---------------- CONNECTION ----------------

String getWiFiStatusText() {
  if (WiFi.status() == WL_CONNECTED) {
    return "Connected";
  }

  switch (WiFi.status()) {
    case WL_NO_SSID_AVAIL:
      return "Network not available";

    case WL_CONNECT_FAILED:
      return "Connection failed - check password";

    case WL_CONNECTION_LOST:
      return "Connection lost";

    case WL_DISCONNECTED:
      return "Disconnected";

    case WL_IDLE_STATUS:
      return "Waiting for connection";

    default:
      return "Connecting or unavailable";
  }
}

void handleConnect() {
  if (scanRunning) {
    server.send(409, "application/json",
      "{\"message\":\"Wait for Wi-Fi scanning to finish.\"}");
    return;
  }

  if (connectionPending) {
    server.send(409, "application/json",
      "{\"message\":\"A connection attempt is already running.\"}");
    return;
  }

  if (!server.hasArg("ssid") ||
      !server.hasArg("password")) {
    server.send(400, "application/json",
      "{\"message\":\"Missing Wi-Fi details.\"}");
    return;
  }

  String ssid = server.arg("ssid");
  String password = server.arg("password");

  if (ssid.length() == 0 ||
      ssid.length() > 32 ||
      password.length() > 63) {
    server.send(400, "application/json",
      "{\"message\":\"Invalid SSID or password length.\"}");
    return;
  }

  // A manual request takes priority over startup auto-connection.
  autoConnectMode = false;
  autoAttemptInProgress = false;

  pendingSSID = ssid;
  pendingPassword = password;

  connectionPending = true;
  connectionStartTime = millis();

  lastMessage = "Connecting to " + pendingSSID;

  Serial.println();
  Serial.print("Starting connection to: ");
  Serial.println(pendingSSID);

  // Disconnect the previous station connection.
  // Keep RJ-Setup access point enabled.
  WiFi.disconnect(false, false);

  delay(100);

  WiFi.begin(
    pendingSSID.c_str(),
    pendingPassword.c_str()
  );

  server.send(200, "application/json",
    "{\"message\":\"Connection started. Watch the connection status.\"}");
}

// ---------------- STARTUP AUTO-CONNECTION ----------------

// Read one saved network from Preferences.
bool readSavedNetwork(int index, String &ssid, String &password) {
  if (index < 0 || index >= MAX_NETWORKS) {
    return false;
  }

  preferences.begin("rj-wifi", true);

  String ssidKey = "ssid" + String(index);
  String passKey = "pass" + String(index);

  ssid = preferences.getString(ssidKey.c_str(), "");
  password = preferences.getString(passKey.c_str(), "");

  preferences.end();

  return ssid.length() > 0;
}

// Find the next saved network, rotating through all saved slots.
bool findNextSavedNetwork(String &ssid, String &password) {
  for (int checked = 0; checked < MAX_NETWORKS; checked++) {
    int slot = (nextSavedNetworkIndex + checked) % MAX_NETWORKS;

    if (readSavedNetwork(slot, ssid, password)) {
      nextSavedNetworkIndex = (slot + 1) % MAX_NETWORKS;
      return true;
    }
  }

  return false;
}

void startAutoConnection() {
  String savedSSID = "";
  String savedPassword = "";

  if (!findNextSavedNetwork(savedSSID, savedPassword)) {
    autoConnectMode = false;
    Serial.println("No saved Wi-Fi networks found in Preferences.");
    lastMessage = "No saved Wi-Fi networks. Add one from the webpage.";
    return;
  }

  pendingSSID = savedSSID;
  pendingPassword = savedPassword;
  connectionPending = true;
  autoAttemptInProgress = true;
  connectionStartTime = millis();
  lastMessage = "Automatically connecting to " + pendingSSID;

  Serial.println();
  Serial.println("===== STARTUP WI-FI CONNECTION =====");
  Serial.print("Trying saved network: ");
  Serial.println(pendingSSID);

  // Keep RJ-Setup running while starting the station connection.
  WiFi.disconnect(false, false);
  delay(100);
  WiFi.begin(pendingSSID.c_str(), pendingPassword.c_str());
}

void checkConnection() {
  if (!connectionPending) {
    return;
  }

  if (WiFi.status() == WL_CONNECTED) {
    Serial.println();
    Serial.println("RJ Wi-Fi connection successful!");

    Serial.print("Connected network: ");
    Serial.println(WiFi.SSID());

    Serial.print("IP Address: ");
    Serial.println(WiFi.localIP());

    if (autoAttemptInProgress) {
      lastMessage = "Automatically connected to " + WiFi.SSID();
      Serial.println("Saved credentials loaded from NVS.");
      Serial.println("Startup automatic connection successful.");
      autoAttemptInProgress = false;
      autoConnectMode = false;
    } else {
      bool saved = saveNetwork(
        pendingSSID,
        pendingPassword
      );

      if (saved) {
        lastMessage = "Connected and credentials saved!";
        Serial.println("Credentials saved in NVS.");
      } else {
        lastMessage =
          "Connected, but storage is full. Forget a network first.";

        Serial.println("Could not save: all five slots are full.");
      }
    }

    // Let the ESP32 Arduino core reconnect if the hotspot later drops.
    WiFi.setAutoReconnect(true);

    pendingSSID = "";
    pendingPassword = "";
    connectionPending = false;

    return;
  }

  if (millis() - connectionStartTime >=
      CONNECTION_TIMEOUT) {

    String reason = getWiFiStatusText();

    Serial.println();
    Serial.print("Connection timed out. Status: ");
    Serial.println(reason);

    lastMessage =
      "Connection failed: " + reason +
      ". Check password, signal and 2.4 GHz compatibility.";

    bool wasAutoAttempt = autoAttemptInProgress;

    pendingSSID = "";
    pendingPassword = "";
    connectionPending = false;
    autoAttemptInProgress = false;

    if (wasAutoAttempt && autoConnectMode) {
      nextAutoAttemptTime = millis() + AUTO_RETRY_DELAY;
      Serial.println("Startup connection failed. Another saved network/retry will be attempted shortly.");
    }
  }
}

// ---------------- STATUS PAGE DATA ----------------

void handleStatus() {
  String json = "{";

  json += "\"connected\":";
  json += WiFi.status() == WL_CONNECTED
          ? "true" : "false";

  json += ",\"connecting\":";
  json += connectionPending ? "true" : "false";

  json += ",\"message\":\"";
  json += jsonEscape(lastMessage);
  json += "\"";

  if (WiFi.status() == WL_CONNECTED) {
    json += ",\"ssid\":\"";
    json += jsonEscape(WiFi.SSID());

    json += "\",\"ip\":\"";
    json += WiFi.localIP().toString();

    json += "\",\"rssi\":";
    json += String(WiFi.RSSI());
  }

  json += "}";

  server.send(200, "application/json", json);
}

// ---------------- SAVED NETWORKS ----------------

void handleSaved() {
  String json = "[";

  preferences.begin("rj-wifi", true);

  bool first = true;

  for (int i = 0; i < MAX_NETWORKS; i++) {
    String key = "ssid" + String(i);

    String ssid =
      preferences.getString(key.c_str(), "");

    if (ssid.length() == 0) {
      continue;
    }

    if (!first) {
      json += ",";
    }

    json += "{\"index\":";
    json += String(i);
    json += ",\"ssid\":\"";
    json += jsonEscape(ssid);
    json += "\"}";

    first = false;
  }

  preferences.end();

  json += "]";

  server.send(200, "application/json", json);
}

void handleForget() {
  if (connectionPending || scanRunning) {
    server.send(409, "application/json",
      "{\"message\":\"Wait for the current operation to finish.\"}");
    return;
  }

  if (!server.hasArg("index")) {
    server.send(400, "application/json",
      "{\"message\":\"Missing network index.\"}");
    return;
  }

  int index = server.arg("index").toInt();

  if (index < 0 || index >= MAX_NETWORKS) {
    server.send(400, "application/json",
      "{\"message\":\"Invalid network index.\"}");
    return;
  }

  forgetNetwork(index);

  lastMessage = "Saved network removed.";

  server.send(200, "application/json",
    "{\"message\":\"Network forgotten successfully.\"}");
}

// ---------------- WEBPAGE ----------------

String makePage() {
  String page = R"rawliteral(
<!DOCTYPE html>
<html>
<head>
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>RJ Wi-Fi Manager</title>

<style>
body {
  font-family: Arial, sans-serif;
  background: #101827;
  color: white;
  padding: 16px;
  margin: 0;
}

h2 { color: #60a5fa; }

.card {
  background: #1e293b;
  padding: 18px;
  border-radius: 12px;
  margin-bottom: 16px;
}

button {
  background: #2563eb;
  color: white;
  border: none;
  padding: 11px 15px;
  border-radius: 8px;
  margin-top: 8px;
  cursor: pointer;
}

button:disabled { opacity: 0.5; }

input {
  box-sizing: border-box;
  width: 100%;
  padding: 12px;
  margin-top: 8px;
  margin-bottom: 10px;
  border-radius: 7px;
  border: none;
}

.network {
  padding: 12px;
  border-bottom: 1px solid #475569;
}

.small {
  color: #94a3b8;
  font-size: 13px;
}

#message {
  color: #60a5fa;
  font-weight: bold;
  white-space: pre-wrap;
}
</style>
</head>

<body>

<h2>RJ Wi-Fi Manager</h2>
<p class="small">Manage RJ wireless connections</p>

<div class="card">
<h3>Connection Status</h3>
<div id="status">Checking...</div>
<button onclick="refreshStatus()">Refresh Status</button>
</div>

<div class="card">
<h3>Available Wi-Fi Networks</h3>
<button id="scanButton" onclick="scanNetworks()">Scan Wi-Fi</button>
<div id="networks">Press Scan Wi-Fi</div>
</div>

<div class="card">
<h3>Connect to Wi-Fi</h3>

<label>Network Name</label>
<input id="ssid" placeholder="Select or enter SSID">

<label>Password</label>
<input id="password" type="password"
placeholder="Enter Wi-Fi password">

<button id="connectButton" onclick="connectNetwork()">
Connect & Save
</button>
</div>

<div class="card">
<h3>Saved Networks</h3>
<button onclick="loadSaved()">Refresh Saved Networks</button>
<div id="saved">Loading...</div>
</div>

<div class="card">
<p id="message">RJ Wi-Fi Manager Ready</p>
</div>

<script>

let scanning = false;

function showMessage(message) {
  document.getElementById("message").textContent = message;
}

async function refreshStatus() {
  try {
    const response = await fetch("/status");
    const data = await response.json();

    let text = "";

    if (data.connected) {
      text += "Internet Wi-Fi: Connected\n";
      text += "Network: " + data.ssid + "\n";
      text += "IP Address: " + data.ip + "\n";
      text += "Signal: " + data.rssi + " dBm";
    } else {
      text += "Internet Wi-Fi: Disconnected";

      if (data.connecting) {
        text += "\nConnection in progress...";
      }
    }

    text += "\nSetup Network: RJ-Setup";
    text += "\nSetup Address: 192.168.4.1";

    document.getElementById("status").textContent = text;

    if (data.message) {
      showMessage(data.message);
    }

    if (!data.connecting) {
      document.getElementById("connectButton").disabled = false;
    }

  } catch (error) {
    document.getElementById("status").textContent =
      "Unable to get status. Reconnect to RJ-Setup if needed.";
  }
}

async function scanNetworks() {
  if (scanning) return;

  scanning = true;

  const button = document.getElementById("scanButton");
  const container = document.getElementById("networks");

  button.disabled = true;
  container.textContent = "Starting Wi-Fi scan...";

  try {
    const startResponse = await fetch("/scan");
    const startData = await startResponse.json();

    if (startData.state === "busy") {
      container.textContent =
        "Wait until the connection attempt finishes.";
      return;
    }

    if (startData.state === "error") {
      container.textContent = startData.message;
      return;
    }

    container.textContent = "Scanning...";

    for (let attempt = 0; attempt < 20; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 1000));

      const response = await fetch("/scan-result");
      const data = await response.json();

      if (data.state === "complete") {
        container.replaceChildren();

        if (data.networks.length === 0) {
          container.textContent = "No Wi-Fi networks found.";
          return;
        }

        data.networks.forEach(network => {
          const row = document.createElement("div");
          row.className = "network";

          const name = document.createElement("b");
          name.textContent = network.ssid || "(Hidden network)";

          const details = document.createElement("div");
          details.className = "small";
          details.textContent =
            "Signal: " + network.rssi +
            " dBm | " + network.security;

          const select = document.createElement("button");
          select.textContent = "Select";

          select.onclick = () => {
            document.getElementById("ssid").value =
              network.ssid;
            document.getElementById("password").value = "";
          };

          row.appendChild(name);
          row.appendChild(details);
          row.appendChild(select);

          container.appendChild(row);
        });

        return;
      }

      if (data.state === "error") {
        container.textContent = data.message;
        return;
      }
    }

    container.textContent =
      "Scan is taking too long. Press Scan Wi-Fi again.";

  } catch (error) {
    container.textContent =
      "Scan request failed. Reconnect to RJ-Setup if needed.";
  } finally {
    scanning = false;
    button.disabled = false;
  }
}

async function connectNetwork() {
  const ssid = document.getElementById("ssid").value;
  const password = document.getElementById("password").value;

  if (!ssid.trim()) {
    showMessage("Enter a Wi-Fi network name.");
    return;
  }

  const button = document.getElementById("connectButton");
  button.disabled = true;

  showMessage("Sending connection request...");

  try {
    const response = await fetch("/connect", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({
        ssid: ssid,
        password: password
      })
    });

    const data = await response.json();

    showMessage(data.message);

    if (!response.ok) {
      button.disabled = false;
    }

    refreshStatus();

  } catch (error) {
    showMessage(
      "Connection request failed. Check RJ-Setup connection."
    );
    button.disabled = false;
  }
}

async function loadSaved() {
  const container = document.getElementById("saved");

  try {
    const response = await fetch("/saved");
    const data = await response.json();

    container.replaceChildren();

    if (data.length === 0) {
      container.textContent = "No saved networks.";
      return;
    }

    data.forEach(network => {
      const row = document.createElement("div");
      row.className = "network";

      const name = document.createElement("b");
      name.textContent = network.ssid;

      const forget = document.createElement("button");
      forget.textContent = "Forget";

      forget.onclick = async () => {
        if (!confirm("Forget " + network.ssid + "?")) {
          return;
        }

        const response = await fetch("/forget", {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded"
          },
          body: new URLSearchParams({
            index: network.index
          })
        });

        const result = await response.json();

        showMessage(result.message);
        loadSaved();
        refreshStatus();
      };

      row.appendChild(name);
      row.appendChild(forget);

      container.appendChild(row);
    });

  } catch (error) {
    container.textContent = "Unable to load saved networks.";
  }
}

refreshStatus();
loadSaved();

setInterval(refreshStatus, 2500);

</script>

</body>
</html>
)rawliteral";

  return page;
}

// ---------------- ROOT ----------------

void handleRoot() {
  server.send(200, "text/html", makePage());
}

// ---------------- SETUP ----------------

void setup() {
  Serial.begin(115200);
  delay(1000);

  Serial.println();
  Serial.println("===== RJ Wi-Fi Manager FIXED =====");

  WiFi.mode(WIFI_AP_STA);

  // Startup connection is managed below using saved Preferences entries.
  // Enable core auto-reconnect after a connection succeeds.
  WiFi.setAutoReconnect(false);

  if (WiFi.softAP(apName, apPassword)) {
    Serial.println("RJ Setup network started!");
  } else {
    Serial.println("RJ Setup network failed!");
  }

  Serial.print("Setup Network: ");
  Serial.println(apName);

  Serial.print("Setup Address: ");
  Serial.println(WiFi.softAPIP());

  server.on("/", HTTP_GET, handleRoot);
  server.on("/scan", HTTP_GET, handleScanStart);
  server.on("/scan-result", HTTP_GET, handleScanResult);
  server.on("/status", HTTP_GET, handleStatus);
  server.on("/saved", HTTP_GET, handleSaved);
  server.on("/connect", HTTP_POST, handleConnect);
  server.on("/forget", HTTP_POST, handleForget);

  server.begin();

  Serial.println("RJ Wi-Fi Manager Ready!");
  Serial.println("=================================");

  // Start trying saved Wi-Fi credentials after the setup AP and server are ready.
  autoConnectMode = true;
  nextAutoAttemptTime = millis() + 1000;

  Serial.println("Checking Preferences for saved Wi-Fi networks...");
}

// ---------------- LOOP ----------------

void loop() {
  server.handleClient();

  checkConnection();

  // Retry saved networks after a failed startup attempt.
  // The retry rotates through all saved network slots.
  if (autoConnectMode &&
      !connectionPending &&
      WiFi.status() != WL_CONNECTED &&
      (long)(millis() - nextAutoAttemptTime) >= 0) {
    startAutoConnection();
  }
}
