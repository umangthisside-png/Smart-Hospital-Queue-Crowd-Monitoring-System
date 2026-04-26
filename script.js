/**
 * esp_code.ino
 * ESP8266 — AIoT Smart Hospital Queue & Crowd Monitor
 * ====================================================
 * FULLY STANDALONE — No backend, no Python, no Flask.
 * Everything runs on the ESP8266 itself:
 *   - Reads RFID tags (RC522)
 *   - Counts people via dual IR sensors (entry/exit)
 *   - Computes wait-time prediction (moving-average model)
 *   - Detects anomalies (Z-score based)
 *   - Hosts a premium HTML dashboard on its own web server
 *   - Shows IP address on Serial Monitor
 *
 * PINOUT (NodeMCU ESP8266):
 *   RFID RC522:
 *     SDA  → D8  (GPIO15)
 *     SCK  → D5  (GPIO14)
 *     MOSI → D7  (GPIO13)
 *     MISO → D6  (GPIO12)
 *     RST  → D4  (GPIO2)
 *     3.3V → 3V3
 *     GND  → GND
 *
 *   IR Sensor 1 (Entry):
 *     OUT  → D2  (GPIO4)
 *     VCC  → 3V3
 *     GND  → GND
 *
 *   IR Sensor 2 (Exit):
 *     OUT  → D1  (GPIO5)
 *     VCC  → 3V3
 *     GND  → GND
 *
 * Libraries needed (Arduino Library Manager):
 *   - ESP8266WiFi          (bundled with ESP8266 board package)
 *   - ESP8266WebServer     (bundled)
 *   - SPI                  (bundled)
 *   - MFRC522              by miguelbalboa
 *   - ArduinoJson          by bblanchon (v6+)
 */

#include <Arduino.h>
#include <ESP8266WiFi.h>
#include <ESP8266WebServer.h>
#include <SPI.h>
#include <MFRC522.h>
#include <ArduinoJson.h>

// ═══════════════════════════════════════════════════════════════
//  CONFIGURATION — CHANGE THESE
// ═══════════════════════════════════════════════════════════════
const char* WIFI_SSID     = "YOUR_WIFI_SSID";
const char* WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";

// ═══════════════════════════════════════════════════════════════
//  PIN DEFINITIONS
// ═══════════════════════════════════════════════════════════════
#define RST_PIN   D4   // RFID RST  → GPIO2
#define SS_PIN    D8   // RFID SDA  → GPIO15
#define IR_ENTRY  D2   // IR entry  → GPIO4  (active LOW)
#define IR_EXIT   D1   // IR exit   → GPIO5  (active LOW)

// ═══════════════════════════════════════════════════════════════
//  TIMING & THRESHOLDS
// ═══════════════════════════════════════════════════════════════
#define IR_DEBOUNCE_MS       300
#define HISTORY_SIZE         50     // rolling history for predictions
#define AVG_SERVICE_TIME_MIN 2.5    // avg minutes per patient in queue
#define ANOMALY_Z_THRESHOLD  2.0    // Z-score above this = anomaly

// ═══════════════════════════════════════════════════════════════
//  GLOBAL STATE
// ═══════════════════════════════════════════════════════════════
ESP8266WebServer server(80);
MFRC522 rfid(SS_PIN, RST_PIN);

// Live sensor data
volatile int  peopleCount  = 0;
volatile int  queueLength  = 0;
String        lastRfidTag  = "NONE";
unsigned long bootTime     = 0;

// IR debounce
unsigned long lastEntryTime = 0;
unsigned long lastExitTime  = 0;

// History ring buffer for ML-like prediction
struct DataPoint {
  int people;
  int queue;
  float waitTime;
};
DataPoint history[HISTORY_SIZE];
int historyIndex = 0;
int historyCount = 0;

// Computed ML values
float predictedWait   = 0.0;
bool  isAnomaly       = false;
float anomalyZScore   = 0.0;
float rollingAvgPeople = 0.0;
float entryVelocity   = 0.0;
float queuePressure   = 0.0;

// Stats
unsigned long totalEntries  = 0;
unsigned long totalExits    = 0;
unsigned long totalRfidScans = 0;
unsigned long lastUpdateMs  = 0;

// ═══════════════════════════════════════════════════════════════
//  WiFi CONNECTION
// ═══════════════════════════════════════════════════════════════
void connectWiFi() {
  Serial.print("\n[WiFi] Connecting to: ");
  Serial.println(WIFI_SSID);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASSWORD);

  int attempts = 0;
  while (WiFi.status() != WL_CONNECTED) {
    delay(500);
    Serial.print(".");
    attempts++;
    if (attempts > 40) {
      Serial.println("\n[WiFi] Timeout after 20s. Restarting...");
      delay(1000);
      ESP.restart();
    }
  }

  Serial.println();
  Serial.println("╔══════════════════════════════════════════╗");
  Serial.println("║   AIoT Smart Hospital — ESP8266 Ready    ║");
  Serial.println("╠══════════════════════════════════════════╣");
  Serial.print("║   IP Address: ");
  Serial.print(WiFi.localIP());
  Serial.println("          ║");
  Serial.println("║   Open this IP in your browser!          ║");
  Serial.println("╚══════════════════════════════════════════╝");
  Serial.println();
}

// ═══════════════════════════════════════════════════════════════
//  RFID READER
// ═══════════════════════════════════════════════════════════════
String readRFID() {
  if (!rfid.PICC_IsNewCardPresent()) return "";
  if (!rfid.PICC_ReadCardSerial())   return "";

  String uid = "";
  for (byte i = 0; i < rfid.uid.size; i++) {
    if (rfid.uid.uidByte[i] < 0x10) uid += "0";
    uid += String(rfid.uid.uidByte[i], HEX);
  }
  uid.toUpperCase();

  rfid.PICC_HaltA();
  rfid.PCD_StopCrypto1();

  Serial.print("[RFID] Tag scanned: ");
  Serial.println(uid);
  return uid;
}

// ═══════════════════════════════════════════════════════════════
//  ML-LIKE PREDICTION ENGINE (on-device)
// ═══════════════════════════════════════════════════════════════

void addToHistory(int people, int queue, float wait) {
  history[historyIndex].people   = people;
  history[historyIndex].queue    = queue;
  history[historyIndex].waitTime = wait;
  historyIndex = (historyIndex + 1) % HISTORY_SIZE;
  if (historyCount < HISTORY_SIZE) historyCount++;
}

void runPredictionEngine() {
  // Raw wait time estimate
  float rawWait = queueLength * AVG_SERVICE_TIME_MIN;

  // Add current reading to history
  addToHistory(peopleCount, queueLength, rawWait);

  // --- Feature: Rolling Average People (last 5) ---
  float sumPeople = 0;
  int window = min(historyCount, 5);
  for (int i = 0; i < window; i++) {
    int idx = (historyIndex - 1 - i + HISTORY_SIZE) % HISTORY_SIZE;
    sumPeople += history[idx].people;
  }
  rollingAvgPeople = (window > 0) ? sumPeople / window : peopleCount;

  // --- Feature: Entry Velocity (rate of change) ---
  if (historyCount >= 2) {
    int prev = (historyIndex - 2 + HISTORY_SIZE) % HISTORY_SIZE;
    entryVelocity = (float)(peopleCount - history[prev].people);
  } else {
    entryVelocity = 0;
  }

  // --- Feature: Queue Pressure ---
  queuePressure = (float)queueLength / (float)(peopleCount + 1);

  // --- Predicted Wait (weighted model) ---
  // Uses: base estimate + rolling-avg correction + velocity penalty
  float avgWait = 0;
  if (historyCount > 0) {
    float sumW = 0;
    for (int i = 0; i < historyCount; i++) {
      sumW += history[i].waitTime;
    }
    avgWait = sumW / historyCount;
  }

  // Weighted blend: 60% current estimate, 30% historical avg, 10% pressure factor
  predictedWait = 0.6 * rawWait + 0.3 * avgWait + 0.1 * (queuePressure * 5.0);

  // Velocity adjustment: if people rushing in, expect longer waits
  if (entryVelocity > 0) {
    predictedWait += entryVelocity * 0.5;
  }

  if (predictedWait < 0) predictedWait = 0;

  // --- Anomaly Detection (Z-Score) ---
  if (historyCount >= 5) {
    float mean = 0, sumSq = 0;
    for (int i = 0; i < historyCount; i++) {
      mean += history[i].people;
    }
    mean /= historyCount;

    for (int i = 0; i < historyCount; i++) {
      float diff = history[i].people - mean;
      sumSq += diff * diff;
    }
    float stddev = sqrt(sumSq / historyCount);

    if (stddev > 0.01) {
      anomalyZScore = abs((float)peopleCount - mean) / stddev;
      isAnomaly = (anomalyZScore > ANOMALY_Z_THRESHOLD);
    } else {
      anomalyZScore = 0;
      isAnomaly = false;
    }
  } else {
    anomalyZScore = 0;
    isAnomaly = false;
  }
}

// ═══════════════════════════════════════════════════════════════
//  WEB SERVER — JSON API ENDPOINT
// ═══════════════════════════════════════════════════════════════
void handleAPI() {
  StaticJsonDocument<512> doc;

  doc["people_count"]       = peopleCount;
  doc["queue_length"]       = queueLength;
  doc["rfid_tag"]           = lastRfidTag;
  doc["predicted_wait"]     = round(predictedWait * 100.0) / 100.0;
  doc["anomaly"]            = isAnomaly;
  doc["anomaly_z_score"]    = round(anomalyZScore * 100.0) / 100.0;
  doc["rolling_avg_people"] = round(rollingAvgPeople * 100.0) / 100.0;
  doc["entry_velocity"]     = entryVelocity;
  doc["queue_pressure"]     = round(queuePressure * 100.0) / 100.0;
  doc["total_entries"]      = totalEntries;
  doc["total_exits"]        = totalExits;
  doc["total_rfid_scans"]   = totalRfidScans;
  doc["history_count"]      = historyCount;
  doc["uptime_sec"]         = (millis() - bootTime) / 1000;
  doc["model_status"]       = (historyCount >= 5) ? "ready" : "warming_up";

  String json;
  serializeJson(doc, json);

  server.sendHeader("Access-Control-Allow-Origin", "*");
  server.send(200, "application/json", json);
}

// ═══════════════════════════════════════════════════════════════
//  WEB SERVER — HTML DASHBOARD (fully embedded)
// ═══════════════════════════════════════════════════════════════
void handleRoot() {
  String html = R"rawhtml(
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1.0"/>
<title>AIoT Smart Hospital — Live Monitor</title>
<meta name="description" content="AI-powered real-time hospital queue and crowd monitoring — running entirely on ESP8266"/>
<link rel="icon" href="data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>🏥</text></svg>"/>
<style>
*,*::before,*::after{box-sizing:border-box;margin:0;padding:0}
@import url('https://fonts.googleapis.com/css2?family=Inter:wght@300;400;500;600;700;800&family=JetBrains+Mono:wght@400;500&display=swap');

:root{
  --bg:#0a0e17;--bg2:#111827;--bg3:#1a2235;
  --card:#161d2f;--card-hover:#1c2540;
  --accent:#6366f1;--accent2:#818cf8;--accent-glow:rgba(99,102,241,0.25);
  --green:#10b981;--green-glow:rgba(16,185,129,0.3);
  --red:#ef4444;--red-glow:rgba(239,68,68,0.3);
  --amber:#f59e0b;--amber-glow:rgba(245,158,11,0.3);
  --cyan:#06b6d4;--cyan-glow:rgba(6,182,212,0.3);
  --txt:#e2e8f0;--txt2:#94a3b8;--txt3:#64748b;
  --border:#1e293b;
  --radius:16px;--radius-sm:10px;
}
html{font-size:15px}
body{
  font-family:'Inter',system-ui,sans-serif;background:var(--bg);color:var(--txt);
  min-height:100vh;overflow-x:hidden;
  background-image:
    radial-gradient(ellipse at 20% 0%,rgba(99,102,241,0.08) 0%,transparent 50%),
    radial-gradient(ellipse at 80% 100%,rgba(6,182,212,0.06) 0%,transparent 50%);
}

/* SCROLLBAR */
::-webkit-scrollbar{width:6px}
::-webkit-scrollbar-track{background:var(--bg2)}
::-webkit-scrollbar-thumb{background:var(--accent);border-radius:3px}

/* LAYOUT */
.app{max-width:1100px;margin:0 auto;padding:20px 16px 40px}

/* HEADER */
.header{
  display:flex;align-items:center;justify-content:space-between;
  padding:20px 24px;margin-bottom:20px;
  background:linear-gradient(135deg,var(--bg2),var(--bg3));
  border:1px solid var(--border);border-radius:var(--radius);
  position:relative;overflow:hidden;
}
.header::before{
  content:'';position:absolute;top:0;left:0;right:0;height:2px;
  background:linear-gradient(90deg,var(--accent),var(--cyan),var(--accent));
  animation:headerGlow 3s ease-in-out infinite;
}
@keyframes headerGlow{0%,100%{opacity:0.6}50%{opacity:1}}
.header h1{font-size:1.4rem;font-weight:700;letter-spacing:-0.02em}
.header h1 span{
  background:linear-gradient(135deg,var(--accent2),var(--cyan));
  -webkit-background-clip:text;-webkit-text-fill-color:transparent;
}
.header p{font-size:0.78rem;color:var(--txt3);margin-top:4px}
.live-badge{
  display:flex;align-items:center;gap:6px;
  padding:6px 14px;border-radius:20px;font-size:0.75rem;font-weight:600;
  background:rgba(16,185,129,0.12);color:var(--green);border:1px solid rgba(16,185,129,0.25);
}
.pulse-dot{
  width:8px;height:8px;border-radius:50%;background:var(--green);
  animation:pulse 1.5s ease-in-out infinite;
}
@keyframes pulse{0%,100%{box-shadow:0 0 0 0 var(--green-glow)}50%{box-shadow:0 0 0 8px transparent}}

/* STATUS BAR */
.status-bar{
  display:flex;gap:12px;margin-bottom:20px;flex-wrap:wrap;
}
.status-chip{
  display:flex;align-items:center;gap:8px;
  padding:10px 16px;border-radius:var(--radius-sm);
  background:var(--card);border:1px solid var(--border);
  font-size:0.8rem;flex:1;min-width:200px;
}
.status-chip .icon{font-size:1.1rem}
.status-chip .label{color:var(--txt3);font-size:0.72rem;text-transform:uppercase;letter-spacing:0.05em}
.status-chip .value{font-weight:600;font-size:0.88rem}
.chip-online .value{color:var(--green)}
.chip-model .value{color:var(--amber)}
.chip-model.ready .value{color:var(--green)}
.chip-uptime .value{color:var(--cyan);font-family:'JetBrains Mono',monospace;font-size:0.82rem}

/* METRICS GRID */
.metrics{
  display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));
  gap:16px;margin-bottom:20px;
}
.card{
  background:var(--card);border:1px solid var(--border);border-radius:var(--radius);
  padding:24px 20px;position:relative;overflow:hidden;
  transition:all 0.3s cubic-bezier(0.4,0,0.2,1);
}
.card:hover{
  transform:translateY(-3px);border-color:var(--accent);
  box-shadow:0 8px 32px var(--accent-glow);
}
.card::after{
  content:'';position:absolute;top:0;left:0;right:0;height:3px;
  border-radius:var(--radius) var(--radius) 0 0;
}
.card-queue::after{background:linear-gradient(90deg,#6366f1,#818cf8)}
.card-crowd::after{background:linear-gradient(90deg,#06b6d4,#22d3ee)}
.card-wait::after{background:linear-gradient(90deg,#f59e0b,#fbbf24)}
.card-rfid::after{background:linear-gradient(90deg,#10b981,#34d399)}

.card-icon{font-size:2rem;margin-bottom:12px}
.card-label{font-size:0.72rem;text-transform:uppercase;letter-spacing:0.08em;color:var(--txt3);margin-bottom:8px}
.card-value{font-size:2.4rem;font-weight:800;letter-spacing:-0.03em;line-height:1.1}
.card-sub{font-size:0.72rem;color:var(--txt3);margin-top:8px}
.card-queue .card-value{color:#818cf8}
.card-crowd .card-value{color:#22d3ee}
.card-wait .card-value{color:#fbbf24}
.card-rfid .card-value{
  color:#34d399;font-size:1rem;font-family:'JetBrains Mono',monospace;
  word-break:break-all;font-weight:500;
}

/* ANOMALY BADGE */
.anomaly-badge{
  display:inline-flex;align-items:center;gap:5px;
  padding:4px 10px;border-radius:6px;font-size:0.7rem;font-weight:600;
  margin-top:10px;
}
.badge-normal{background:rgba(16,185,129,0.12);color:var(--green);border:1px solid rgba(16,185,129,0.2)}
.badge-anomaly{background:rgba(239,68,68,0.12);color:var(--red);border:1px solid rgba(239,68,68,0.3);animation:anomalyFlash 1s ease-in-out infinite}
.badge-na{background:rgba(100,116,139,0.12);color:var(--txt3);border:1px solid rgba(100,116,139,0.2)}
@keyframes anomalyFlash{0%,100%{opacity:1}50%{opacity:0.6}}

/* ML FEATURES PANEL */
.features{
  display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));
  gap:12px;margin-bottom:20px;
}
.feat{
  background:var(--card);border:1px solid var(--border);border-radius:var(--radius-sm);
  padding:16px;
}
.feat-label{font-size:0.68rem;text-transform:uppercase;letter-spacing:0.07em;color:var(--txt3);margin-bottom:6px}
.feat-value{font-size:1.3rem;font-weight:700;font-family:'JetBrains Mono',monospace;color:var(--accent2)}
.feat-desc{font-size:0.68rem;color:var(--txt3);margin-top:4px}

/* STATS ROW */
.stats{
  display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));
  gap:12px;margin-bottom:20px;
}
.stat{
  background:var(--card);border:1px solid var(--border);border-radius:var(--radius-sm);
  padding:14px 16px;text-align:center;
}
.stat-val{font-size:1.6rem;font-weight:700;color:var(--cyan);font-family:'JetBrains Mono',monospace}
.stat-lbl{font-size:0.68rem;color:var(--txt3);margin-top:4px;text-transform:uppercase;letter-spacing:0.05em}

/* FOOTER */
.footer{
  text-align:center;font-size:0.72rem;color:var(--txt3);
  padding:20px;border-top:1px solid var(--border);margin-top:10px;
}
.footer strong{color:var(--accent2)}

/* ANIMATE IN */
.fade-up{opacity:0;transform:translateY(20px);animation:fadeUp 0.5s ease forwards}
@keyframes fadeUp{to{opacity:1;transform:translateY(0)}}
.d1{animation-delay:0.1s}.d2{animation-delay:0.2s}.d3{animation-delay:0.3s}.d4{animation-delay:0.4s}

/* RESPONSIVE */
@media(max-width:600px){
  .header{flex-direction:column;align-items:flex-start;gap:12px}
  .metrics{grid-template-columns:1fr}
  .card-value{font-size:2rem}
}
</style>
</head>
<body>
<div class="app">

  <!-- HEADER -->
  <div class="header fade-up">
    <div>
      <h1>🏥 <span>Smart Hospital</span> Queue Monitor</h1>
      <p>RFID + IR Sensors + On-Device AI — Running 100% on ESP8266</p>
    </div>
    <div class="live-badge">
      <div class="pulse-dot"></div>
      LIVE
    </div>
  </div>

  <!-- STATUS BAR -->
  <div class="status-bar fade-up d1">
    <div class="status-chip chip-online">
      <span class="icon">📡</span>
      <div>
        <div class="label">ESP8266 Device</div>
        <div class="value">Online</div>
      </div>
    </div>
    <div class="status-chip chip-model" id="chip-model">
      <span class="icon">🧠</span>
      <div>
        <div class="label">Prediction Model</div>
        <div class="value" id="model-status">Warming Up</div>
      </div>
    </div>
    <div class="status-chip chip-uptime">
      <span class="icon">⏱️</span>
      <div>
        <div class="label">Uptime</div>
        <div class="value" id="uptime">0s</div>
      </div>
    </div>
  </div>

  <!-- METRIC CARDS -->
  <div class="metrics fade-up d2">
    <div class="card card-queue">
      <div class="card-icon">🔢</div>
      <div class="card-label">Queue Length</div>
      <div class="card-value" id="val-queue">0</div>
      <div class="card-sub">Patients currently in line</div>
    </div>
    <div class="card card-crowd">
      <div class="card-icon">👥</div>
      <div class="card-label">People in Area</div>
      <div class="card-value" id="val-crowd">0</div>
      <div class="card-sub">IR sensor count (real-time)</div>
    </div>
    <div class="card card-wait">
      <div class="card-icon">⏱️</div>
      <div class="card-label">Predicted Wait</div>
      <div class="card-value" id="val-wait">0.0<small style="font-size:0.5em;color:#94a3b8"> min</small></div>
      <div class="card-sub">On-device AI estimate</div>
      <div class="anomaly-badge badge-na" id="anomaly-badge">⬜ Collecting data...</div>
    </div>
    <div class="card card-rfid">
      <div class="card-icon">🪪</div>
      <div class="card-label">Last RFID Tag</div>
      <div class="card-value" id="val-rfid">NONE</div>
      <div class="card-sub">Last scanned patient tag</div>
    </div>
  </div>

  <!-- ML FEATURES -->
  <h2 style="font-size:0.82rem;text-transform:uppercase;letter-spacing:0.1em;color:#64748b;margin-bottom:12px;padding-left:4px" class="fade-up d3">
    🧠 Model Features (On-Device)
  </h2>
  <div class="features fade-up d3">
    <div class="feat">
      <div class="feat-label">Rolling Avg (5)</div>
      <div class="feat-value" id="f-rolling">0.0</div>
      <div class="feat-desc">Moving average of people count</div>
    </div>
    <div class="feat">
      <div class="feat-label">Entry Velocity</div>
      <div class="feat-value" id="f-velocity">0.0</div>
      <div class="feat-desc">Rate of change in count</div>
    </div>
    <div class="feat">
      <div class="feat-label">Queue Pressure</div>
      <div class="feat-value" id="f-pressure">0.0</div>
      <div class="feat-desc">queue / (people + 1)</div>
    </div>
    <div class="feat">
      <div class="feat-label">Anomaly Z-Score</div>
      <div class="feat-value" id="f-zscore">0.0</div>
      <div class="feat-desc">Statistical deviation</div>
    </div>
  </div>

  <!-- SESSION STATS -->
  <h2 style="font-size:0.82rem;text-transform:uppercase;letter-spacing:0.1em;color:#64748b;margin-bottom:12px;padding-left:4px" class="fade-up d4">
    📊 Session Statistics
  </h2>
  <div class="stats fade-up d4">
    <div class="stat">
      <div class="stat-val" id="s-entries">0</div>
      <div class="stat-lbl">Total Entries</div>
    </div>
    <div class="stat">
      <div class="stat-val" id="s-exits">0</div>
      <div class="stat-lbl">Total Exits</div>
    </div>
    <div class="stat">
      <div class="stat-val" id="s-rfid">0</div>
      <div class="stat-lbl">RFID Scans</div>
    </div>
    <div class="stat">
      <div class="stat-val" id="s-datapts">0</div>
      <div class="stat-lbl">Data Points</div>
    </div>
  </div>

  <!-- FOOTER -->
  <div class="footer fade-up d4">
    AIoT Smart Hospital Monitor &nbsp;·&nbsp; <strong>100% On-Device</strong> &nbsp;·&nbsp; RFID + IR + AI Prediction + Anomaly Detection &nbsp;·&nbsp; No Backend Required
  </div>

</div>

<script>
function fmt(s){return (Math.round(s%60)+'').padStart(2,'0')}
function fmtUptime(s){
  var h=Math.floor(s/3600),m=Math.floor((s%3600)/60),sec=s%60;
  return (h>0?h+'h ':'')+(m>0?m+'m ':'')+sec+'s';
}

function fetchData(){
  fetch('/api').then(r=>r.json()).then(d=>{
    document.getElementById('val-queue').textContent=d.queue_length;
    document.getElementById('val-crowd').textContent=d.people_count;
    document.getElementById('val-wait').innerHTML=d.predicted_wait+'<small style="font-size:0.5em;color:#94a3b8"> min</small>';
    document.getElementById('val-rfid').textContent=d.rfid_tag;
    document.getElementById('uptime').textContent=fmtUptime(d.uptime_sec);

    // Model status
    var ms=document.getElementById('model-status');
    var mc=document.getElementById('chip-model');
    if(d.model_status==='ready'){ms.textContent='Ready';mc.classList.add('ready')}
    else{ms.textContent='Warming Up ('+d.history_count+'/5)';mc.classList.remove('ready')}

    // Anomaly
    var ab=document.getElementById('anomaly-badge');
    if(d.model_status!=='ready'){ab.className='anomaly-badge badge-na';ab.textContent='⬜ Collecting data ('+d.history_count+'/5)'}
    else if(d.anomaly){ab.className='anomaly-badge badge-anomaly';ab.textContent='🔴 ANOMALY DETECTED (Z='+d.anomaly_z_score+')'}
    else{ab.className='anomaly-badge badge-normal';ab.textContent='✅ Normal'}

    // Features
    document.getElementById('f-rolling').textContent=d.rolling_avg_people;
    document.getElementById('f-velocity').textContent=d.entry_velocity;
    document.getElementById('f-pressure').textContent=d.queue_pressure;
    document.getElementById('f-zscore').textContent=d.anomaly_z_score;

    // Stats
    document.getElementById('s-entries').textContent=d.total_entries;
    document.getElementById('s-exits').textContent=d.total_exits;
    document.getElementById('s-rfid').textContent=d.total_rfid_scans;
    document.getElementById('s-datapts').textContent=d.history_count;

    // Body flash on anomaly
    document.body.style.background=d.anomaly?'linear-gradient(180deg,#1a0a0a,#0a0e17)':'';
  }).catch(e=>console.error('Fetch error:',e));
}

setInterval(fetchData,2000);
fetchData();
</script>
</body>
</html>
)rawhtml";

  server.send(200, "text/html", html);
}

// ═══════════════════════════════════════════════════════════════
//  SETUP
// ═══════════════════════════════════════════════════════════════
void setup() {
  Serial.begin(115200);
  delay(300);
  bootTime = millis();

  Serial.println("\n========================================");
  Serial.println("  AIoT Smart Hospital — ESP8266");
  Serial.println("  Standalone Mode (No Backend)");
  Serial.println("========================================\n");

  // IR Sensors
  pinMode(IR_ENTRY, INPUT_PULLUP);
  pinMode(IR_EXIT,  INPUT_PULLUP);

  // RFID
  SPI.begin();
  rfid.PCD_Init();
  delay(100);
  rfid.PCD_DumpVersionToSerial();

  // WiFi
  connectWiFi();

  // Web Server Routes
  server.on("/",    HTTP_GET, handleRoot);
  server.on("/api", HTTP_GET, handleAPI);
  server.begin();

  Serial.println("[SERVER] Web server started on port 80");
  Serial.print("[SERVER] Dashboard URL: http://");
  Serial.println(WiFi.localIP());
  Serial.println();
}

// ═══════════════════════════════════════════════════════════════
//  MAIN LOOP
// ═══════════════════════════════════════════════════════════════
void loop() {
  server.handleClient();
  unsigned long now = millis();

  // ── IR entry detection ──────────────────────────────────────
  if (digitalRead(IR_ENTRY) == LOW && (now - lastEntryTime) > IR_DEBOUNCE_MS) {
    peopleCount++;
    queueLength++;
    totalEntries++;
    lastEntryTime = now;
    lastUpdateMs = now;
    Serial.printf("[IR] Entry → people=%d queue=%d\n", peopleCount, queueLength);
    runPredictionEngine();
  }

  // ── IR exit detection ───────────────────────────────────────
  if (digitalRead(IR_EXIT) == LOW && (now - lastExitTime) > IR_DEBOUNCE_MS) {
    if (peopleCount > 0) peopleCount--;
    if (queueLength > 0) queueLength--;
    totalExits++;
    lastExitTime = now;
    lastUpdateMs = now;
    Serial.printf("[IR] Exit  → people=%d queue=%d\n", peopleCount, queueLength);
    runPredictionEngine();
  }

  // ── RFID scan ───────────────────────────────────────────────
  String tag = readRFID();
  if (tag.length() > 0) {
    lastRfidTag = tag;
    totalRfidScans++;
    lastUpdateMs = now;
    runPredictionEngine();
  }

  yield();  // ESP8266 watchdog
}
