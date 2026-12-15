// =====================================================================
//  ESP8266 環境監測站
//  感測器：DHT11（溫濕度）、BMP180（氣壓）、BH1750（光照）
//  顯示：0.96" SSD1306 OLED（分頁顯示，FLASH 鍵切換）
//  網路：STA 連家用 Wi-Fi，連不上自動開 AP 熱點，可從網頁設定 Wi-Fi
//  雲端：每分鐘上傳一筆資料到 Firebase Realtime Database
//        沒網路時先存在快閃記憶體，連上網後自動補傳
// =====================================================================

#include <Arduino.h>
#include <Wire.h>
#include <SPI.h>
#include <Adafruit_Sensor.h>
#include <Adafruit_BMP085_U.h>
#include <DHT.h>
#include <BH1750.h>
#include <Adafruit_GFX.h>
#include <Adafruit_SSD1306.h>
#include <ESP8266WiFi.h>
#include <ESP8266WebServer.h>
#include <ESP8266HTTPClient.h>
#include <WiFiClientSecureBearSSL.h>
#include <DNSServer.h>
#include <LittleFS.h>
#include <ArduinoJson.h>
#include <time.h>
#include <map>
#include <vector>
#include <algorithm>
#include <memory>

extern "C" {
  #include "user_interface.h"
}

#include "secrets.h"            // 預設 Wi-Fi 帳密（不會上傳到 GitHub）
#include "config.h"             // Firebase 公開設定
#include "firebase_secrets.h"   // Firebase 裝置帳號密碼（不會上傳到 GitHub）

#define FIREBASE_PASSWORD_PLACEHOLDER "請填入裝置帳號密碼"

// ==== 腳位 ====
#define DHTPIN     14  // D5（原本 D4 會讓板子上的藍色 LED 跟著閃）
#define DHTTYPE    DHT11
#define BUTTON_PIN 0   // D3 = 板子上的 FLASH 按鈕（按下為 LOW）

// ==== 警戒範圍 ====
const float TEMP_MIN = 20, TEMP_MAX = 30;
const float HUMI_MIN = 40, HUMI_MAX = 60;

// ==== 各種時間設定（毫秒）====
const unsigned long SENSOR_INTERVAL     = 2000;    // 感測器讀取間隔
const unsigned long OLED_INTERVAL       = 500;     // OLED 重畫間隔（讓時鐘每秒跳）
const unsigned long PAGE_INTERVAL       = 4000;    // OLED 自動換頁間隔
const unsigned long MANUAL_PAGE_HOLD    = 15000;   // 手動換頁後，暫停自動換頁多久
const unsigned long LONG_PRESS_TIME     = 3000;    // 長按多久算「清除 Wi-Fi 設定」
const unsigned long DOUBLE_CLICK_GAP    = 400;     // 兩次點擊間隔多短算「雙擊」
const unsigned long SCREEN_TIMEOUT      = 30000;   // 沒按按鈕 30 秒後關掉螢幕（省電、不刺眼）
const unsigned long TOAST_TIME          = 1500;    // 提示訊息在 OLED 上停留多久
const unsigned long STA_CONNECT_TIMEOUT = 8000;    // 開機時連 Wi-Fi 最多等多久
const unsigned long STA_GIVEUP_TIME     = 120000;  // STA 斷線超過這麼久 → 改開 AP
const unsigned long AP_RETRY_INTERVAL   = 60000;   // AP 模式下，多久嘗試連回 Wi-Fi 一次
const unsigned long AP_RETRY_TIMEOUT    = 20000;   // 每次嘗試連回最多等多久（訊號弱時需要久一點）
const unsigned long STA_SWITCH_TIME     = 30000;   // 斷線 30 秒後，掃描看看附近有沒有其他認識的 Wi-Fi

// ==== OLED ====
#define SCREEN_WIDTH  128
#define SCREEN_HEIGHT 64
Adafruit_SSD1306 display(SCREEN_WIDTH, SCREEN_HEIGHT, &Wire, -1);

const uint8_t PAGE_COUNT = 4;
uint8_t oledPage = 0;
unsigned long lastPageSwitch = 0;
unsigned long manualHoldUntil = 0;
unsigned long lastOLEDUpdate = 0;
bool oledDirty = true;
unsigned long toastUntil = 0;   // 提示訊息顯示到什麼時候
bool showingAlert = false;      // 目前是否顯示警報畫面
bool lastAlert = false;         // 上一次檢查時是否在警報中

// ==== 感測器 ====
DHT dht(DHTPIN, DHTTYPE);
Adafruit_BMP085_Unified bmp = Adafruit_BMP085_Unified(10085);
BH1750 lightMeter;
float temp = NAN, humidity = NAN, pressure = NAN, lux = NAN;
unsigned long lastSensorUpdate = 0;

// ==== 網路 ====
enum WiFiModeState { MODE_OFFLINE, MODE_STA, MODE_AP };
WiFiModeState currentMode = MODE_OFFLINE;

ESP8266WebServer server(80);
DNSServer dnsServer;   // AP 模式下讓手機自動跳出設定頁

String staSSID, staPass;              // 目前使用的 Wi-Fi 帳密
String homeSSID, homePass;            // 板子自己記住的那一組（secrets.h 或 AP 設定頁）
const char* WIFI_FILE = "/wifi.txt";  // 網頁設定的帳密存在這個檔案
const char* CLOUD_WIFI_FILE = "/cloudwifi.json";   // 從網站同步下來的 Wi-Fi 清單
const unsigned long WIFI_SYNC_INTERVAL = 10UL * 60 * 1000;   // 每 10 分鐘向網站拿一次清單
unsigned long lastWifiSync = 0;
bool wifiSyncedOnce = false;
String lastTrySSID;        // 上一次嘗試連的 Wi-Fi
String lastFailReason;     // 上一次失敗的原因（OLED 上顯示）
bool switchTried = false;  // 這次斷線是否已經掃描換過網路

unsigned long disconnectedSince = 0;  // STA 斷線的時間點（0 = 沒斷線）
bool apRetrying = false;              // AP 模式下是否正在嘗試連回 Wi-Fi
unsigned long apRetryStart = 0;
unsigned long lastAPRetry = 0;
unsigned long restartAt = 0;          // 排定重新開機的時間（0 = 不重開）
bool manualOffline = false;           // 是否是使用者雙擊 FLASH 手動關掉 Wi-Fi
bool manualAP = false;                // 是否是使用者三擊 FLASH 手動切到 AP（此時不自動連回 Wi-Fi）

String locationInfo = "-";

// ==== STA 模式訪客紀錄 ====
std::map<String, unsigned long> staVisitors;
const unsigned long VISITOR_TIMEOUT = 30000;  // 30 秒內有請求算一個訪客

// ==== 按鈕 ====
bool btnPrev = HIGH;
unsigned long btnDownAt = 0;
bool longPressHandled = false;
uint8_t clickCount = 0;

// ==== 螢幕自動關閉 ====
bool screenOn = true;
unsigned long screenWokeAt = 0;  // 最後一次亮起（或按按鈕）的時間
bool wakePress = false;          // 這一串按鍵是用來「叫醒螢幕」的，不執行任何功能

void wakeScreen() {
  screenWokeAt = millis();
  if (screenOn) return;
  display.ssd1306_command(SSD1306_DISPLAYON);
  screenOn = true;
  oledDirty = true;   // 亮起來馬上重畫一次
}

void sleepScreen() {
  if (!screenOn) return;
  display.ssd1306_command(SSD1306_DISPLAYOFF);
  screenOn = false;
}
unsigned long lastReleaseAt = 0;

// ==== Firebase 上傳 ====
enum UploadState { UP_NONE, UP_OK, UP_FAIL };
UploadState uploadState = UP_NONE;
String fbIdToken;                        // 登入後拿到的通行證（約 1 小時有效）
unsigned long fbTokenAt = 0;
const unsigned long FB_TOKEN_LIFETIME = 50UL * 60 * 1000;  // 50 分鐘就重新登入，避免過期
unsigned long nextUploadAt = 10000;      // 開機約 10 秒後先上傳第一筆
unsigned long uploadCount = 0;           // 開機後成功上傳幾筆
String uploadError = "";                 // 最近一次失敗的原因

// ==== 離線暫存（斷線時先存起來，恢復連線後補傳）====
// 每一行一筆：E,<epoch 秒>,溫度,濕度,氣壓,光照   （已對時，記真實時間）
//            M,<millis>,溫度,濕度,氣壓,光照     （還沒對時，記開機後的毫秒數，之後再換算）
// 補傳時不改寫大檔案，只在 /buffer.pos 記錄「已經送到第幾個 byte」，全部送完才刪檔
// → 就算暫存了一個月的資料，補傳也不會讓板子卡住
const char* BUF_FILE = "/buffer.csv";
const char* BUF_POS  = "/buffer.pos";
const size_t BUF_MAX_BYTES = 1500UL * 1024; // 最多約 1.5MB ≈ 4 萬多筆 ≈ 一個月（每分鐘一筆）
size_t bufferPos = 0;                       // 下一筆要補傳的資料在檔案中的位置
int staleMarkers = 0;                       // 檔案裡還有幾個「開機標記 B」；標記之前的 M 資料是上次開機的，時間無法換算
const int FLUSH_BATCH = 10;                 // 每次補傳幾筆（ESP8266 記憶體小，分批送）
const int FLUSH_BATCHES_PER_CYCLE = 3;      // 每分鐘最多補傳 3 批 = 30 筆
unsigned long bufferedCount = 0;            // 檔案裡還有幾筆
unsigned long bufferDropped = 0;            // 檔案滿了被丟掉的筆數
unsigned long backfilledCount = 0;          // 開機後補傳成功幾筆


// =====================================================================
//  小工具
// =====================================================================

bool tempOK() { return isnan(temp) || (temp >= TEMP_MIN && temp <= TEMP_MAX); }
bool humiOK() { return isnan(humidity) || (humidity >= HUMI_MIN && humidity <= HUMI_MAX); }
bool isAlert() { return !tempOK() || !humiOK(); }

bool timeSynced() { return time(nullptr) > 1700000000; }  // NTP 對時成功後才會大於這個值

String htmlEscape(const String& s) {
  String out;
  for (char c : s) {
    if (c == '<') out += "&lt;";
    else if (c == '>') out += "&gt;";
    else if (c == '&') out += "&amp;";
    else if (c == '"') out += "&quot;";
    else out += c;
  }
  return out;
}

void scheduleRestart(unsigned long delayMs) { restartAt = millis() + delayMs; }


// =====================================================================
//  Wi-Fi 帳密存取（LittleFS）
// =====================================================================

void loadWiFiConfig() {
  // 先用 secrets.h 的預設值
  staSSID = WIFI_STA_SSID;
  staPass = WIFI_STA_PASS;

  // 如果網頁上設定過，就用存起來的
  if (LittleFS.exists(WIFI_FILE)) {
    File f = LittleFS.open(WIFI_FILE, "r");
    if (f) {
      String s = f.readStringUntil('\n');
      String p = f.readStringUntil('\n');
      f.close();
      s.replace("\r", "");
      p.replace("\r", "");
      if (s.length() > 0) {
        staSSID = s;
        staPass = p;
        homeSSID = s; homePass = p;
        Serial.println(String("使用網頁設定的 Wi-Fi：") + staSSID);
        return;
      }
    }
  }
  homeSSID = staSSID; homePass = staPass;
  Serial.println(String("使用 secrets.h 預設的 Wi-Fi：") + staSSID);
}

// 從網站同步下來的清單 + 自己記住的那組，挑「現在掃得到、訊號最強」的來連
// 清單是空的就不掃描，維持原本的行為
void pickBestNetwork(const String& skip = "") {
  if (!LittleFS.exists(CLOUD_WIFI_FILE)) { staSSID = homeSSID; staPass = homePass; return; }
  File f = LittleFS.open(CLOUD_WIFI_FILE, "r");
  if (!f) return;
  DynamicJsonDocument list(2048);
  bool bad = (bool)deserializeJson(list, f);
  f.close();
  if (bad || list.as<JsonArray>().size() == 0) { staSSID = homeSSID; staPass = homePass; return; }

  Serial.println("掃描附近的 Wi-Fi...");
  int n = WiFi.scanNetworks();
  String bestS = homeSSID, bestP = homePass;
  int bestRSSI = -1000;
  // 先跳過剛剛失敗的那個；如果附近只認得它，再回頭試它
  for (int round = 0; round < 2 && bestRSSI == -1000; round++)
  for (int i = 0; i < n; i++) {
    String found = WiFi.SSID(i);
    int rssi = WiFi.RSSI(i);
    if (rssi <= bestRSSI) continue;
    if (round == 0 && skip.length() && found == skip) continue;
    if (homeSSID.length() && found == homeSSID) { bestS = homeSSID; bestP = homePass; bestRSSI = rssi; continue; }
    for (JsonObject w : list.as<JsonArray>()) {
      if (found == w["s"].as<String>()) { bestS = found; bestP = w["p"].as<String>(); bestRSSI = rssi; break; }
    }
  }
  WiFi.scanDelete();
  if (bestRSSI > -1000) Serial.printf("選擇 %s（%d dBm）\n", bestS.c_str(), bestRSSI);
  else Serial.println("附近沒有認識的 Wi-Fi，先試預設的那組");
  staSSID = bestS;
  staPass = bestP;
}

bool saveWiFiConfig(const String& s, const String& p) {
  File f = LittleFS.open(WIFI_FILE, "w");
  if (!f) return false;
  f.print(s + "\n" + p + "\n");
  f.close();
  return true;
}

void clearWiFiConfig() {
  LittleFS.remove(WIFI_FILE);
}


// =====================================================================
//  Wi-Fi 連線管理
// =====================================================================

uint8_t getAPClientCount() {
  return wifi_softap_get_station_num();
}

int getSTAClientCount() {
  unsigned long now = millis();
  for (auto it = staVisitors.begin(); it != staVisitors.end(); ) {
    if (now - it->second > VISITOR_TIMEOUT) it = staVisitors.erase(it);
    else ++it;
  }
  return staVisitors.size();
}

void recordVisitor() {
  if (currentMode == MODE_STA) {
    staVisitors[server.client().remoteIP().toString()] = millis();
  }
}

void listAPClients() {
  struct station_info* station = wifi_softap_get_station_info();
  Serial.println("=== AP Connected Clients ===");
  while (station != NULL) {
    IPAddress ip = IPAddress((uint32_t)station->ip.addr);
    uint8_t* mac = station->bssid;
    Serial.printf("IP: %s, MAC: %02X:%02X:%02X:%02X:%02X:%02X\n",
                  ip.toString().c_str(), mac[0], mac[1], mac[2], mac[3], mac[4], mac[5]);
    station = STAILQ_NEXT(station, next);
  }
  wifi_softap_free_station_info();
}

// 透過 IP 查詢地理位置
void getLocationFromIP() {
  if (WiFi.status() != WL_CONNECTED) return;
  WiFiClient client;
  HTTPClient http;
  http.setTimeout(3000);
  http.begin(client, "http://ip-api.com/json/");
  int httpCode = http.GET();
  if (httpCode == HTTP_CODE_OK) {
    DynamicJsonDocument doc(1024);
    if (!deserializeJson(doc, http.getString())) {
      locationInfo = doc["country"].as<String>() + " " + doc["city"].as<String>();
      Serial.println("Location: " + locationInfo);
    }
  }
  http.end();
}

// 開機時嘗試連 Wi-Fi（會等待）
bool connectSTA(unsigned long timeout) {
  WiFi.mode(WIFI_STA);
  pickBestNetwork();      // 有網站同步的清單時，挑附近訊號最強的
  if (staSSID.length() == 0) return false;
  WiFi.begin(staSSID.c_str(), staPass.c_str());
  unsigned long start = millis();
  while (WiFi.status() != WL_CONNECTED && millis() - start < timeout) {
    delay(250);
    Serial.print(".");
  }
  Serial.println();
  return WiFi.status() == WL_CONNECTED;
}

// 連上 Wi-Fi 後要做的事
void onSTAConnected() {
  currentMode = MODE_STA;
  disconnectedSince = 0;
  Serial.print("已連上 Wi-Fi，IP: ");
  Serial.println(WiFi.localIP());
  configTime(8 * 3600, 0, "pool.ntp.org", "time.stdtime.gov.tw");
  if (locationInfo == "-") getLocationFromIP();
  oledDirty = true;
}

void startAPMode() {
  WiFi.mode(WIFI_AP);
  if (WiFi.softAP(WIFI_AP_SSID, WIFI_AP_PASS)) {
    currentMode = MODE_AP;
    dnsServer.start(53, "*", WiFi.softAPIP());  // 所有網址都導向自己 → 手機會自動跳出設定頁
    Serial.printf("AP 模式已啟動，SSID: %s，IP: %s\n",
                  WIFI_AP_SSID, WiFi.softAPIP().toString().c_str());
  } else {
    currentMode = MODE_OFFLINE;
    Serial.println("AP 模式失敗，進入 Offline mode");
  }
  apRetrying = false;
  lastAPRetry = millis();
  disconnectedSince = 0;
  oledDirty = true;
}

void stopAPMode() {
  dnsServer.stop();
  WiFi.softAPdisconnect(true);
}

void showMessage(const String& line1, const String& line2);  // 在後面定義

// 手動關閉 Wi-Fi（完全關掉無線電，感測器和 OLED 照常運作）
void goOffline() {
  if (currentMode == MODE_AP) stopAPMode();
  WiFi.disconnect();
  WiFi.mode(WIFI_OFF);
  WiFi.forceSleepBegin();
  currentMode = MODE_OFFLINE;
  manualOffline = true;
  apRetrying = false;
  disconnectedSince = 0;
  Serial.println("手動切換：Offline（Wi-Fi 已關閉）");
  showMessage("WiFi OFF", "Double-click to resume");
  toastUntil = millis() + TOAST_TIME;
}

// 從手動 Offline 恢復連線（和開機流程一樣：先連 Wi-Fi，失敗就開 AP）
void goOnline() {
  manualOffline = false;
  manualAP = false;
  WiFi.forceSleepWake();
  delay(1);
  Serial.println("手動切換：恢復連線");
  showMessage("Connecting WiFi...", staSSID);
  if (connectSTA(STA_CONNECT_TIMEOUT)) {
    onSTAConnected();
  } else {
    Serial.println("STA 失敗，啟動 AP 模式...");
    startAPMode();
  }
  oledDirty = true;
}

void toggleOffline() {
  if (currentMode == MODE_OFFLINE) goOnline();
  else goOffline();
}

// 三擊 FLASH：AP 模式 ↔ Wi-Fi 模式
//  - 在 AP 模式：馬上去連 Wi-Fi（不用等每分鐘一次的自動重試），連不上就回到 AP
//  - 在 Wi-Fi 模式：切到 AP 模式（方便用手機改設定），而且不會自己跑回 Wi-Fi，直到再三擊
//  - 在 Offline：跟雙擊一樣，恢復連線
void toggleWiFiAP() {
  if (currentMode == MODE_OFFLINE) { goOnline(); return; }

  if (currentMode == MODE_AP) {
    Serial.println("三擊：AP → 連接 Wi-Fi");
    manualAP = false;
    apRetrying = false;
    stopAPMode();
    showMessage("Connecting WiFi...", staSSID);
    if (connectSTA(STA_CONNECT_TIMEOUT)) {
      onSTAConnected();
    } else {
      Serial.println("連不上 Wi-Fi，回到 AP 模式");
      startAPMode();
      showMessage("WiFi not found", "Back to AP mode");
      toastUntil = millis() + TOAST_TIME;
    }
  } else {   // MODE_STA（已連線或重連中）
    Serial.println("三擊：Wi-Fi → AP 模式（手動）");
    WiFi.disconnect();
    startAPMode();
    manualAP = true;
    showMessage("AP mode (manual)", "3x FLASH: back to WiFi");
    toastUntil = millis() + TOAST_TIME;
  }
  oledDirty = true;
}

// 連線失敗的原因（給 OLED 和序列埠看）
String wifiFailReason() {
  switch (WiFi.status()) {
    case WL_WRONG_PASSWORD: return "Wrong password";
    case WL_NO_SSID_AVAIL:  return "Not found";
    case WL_CONNECT_FAILED: return "Connect failed";
    default:                return WiFi.RSSI() < -82 ? "Weak signal" : "Timeout";
  }
}

// 每次 loop 都會呼叫：處理斷線重連、AP 模式下自動連回
void handleWiFi() {
  unsigned long now = millis();

  if (currentMode == MODE_STA) {
    if (WiFi.status() == WL_CONNECTED) {
      if (disconnectedSince != 0) {
        Serial.println("Wi-Fi 已重新連上！");
        disconnectedSince = 0;
        switchTried = false;
        lastFailReason = "";
        if (locationInfo == "-") getLocationFromIP();
        oledDirty = true;
      }
    } else {
      // ESP8266 會自動重連（setAutoReconnect），這裡只負責計時
      if (disconnectedSince == 0) {
        disconnectedSince = now;
        Serial.println("Wi-Fi 斷線，自動重連中...");
        oledDirty = true;
      } else if (!switchTried && now - disconnectedSince > STA_SWITCH_TIME) {
        // 原本的 Wi-Fi 30 秒都沒回來（可能人已經離開了）→ 看看附近有沒有其他認識的
        switchTried = true;
        String before = staSSID;
        pickBestNetwork(before);
        if (staSSID != before) {
          Serial.printf("改連 %s\n", staSSID.c_str());
          WiFi.disconnect();
          WiFi.begin(staSSID.c_str(), staPass.c_str());
          oledDirty = true;
        }
      } else if (now - disconnectedSince > STA_GIVEUP_TIME) {
        lastTrySSID = staSSID;
        lastFailReason = wifiFailReason();
        Serial.printf("重連太久都失敗（%s：%s），改開 AP 模式\n", staSSID.c_str(), lastFailReason.c_str());
        startAPMode();
      }
    }
  }
  else if (currentMode == MODE_AP) {
    if (!apRetrying) {
      // 沒有人連著 AP 時，每隔一段時間偷偷試著連回家裡的 Wi-Fi
      if (!manualAP && now - lastAPRetry > AP_RETRY_INTERVAL && getAPClientCount() == 0) {
        Serial.println("AP 模式：嘗試連回 Wi-Fi...");
        WiFi.mode(WIFI_AP_STA);
        pickBestNetwork(lastFailReason.length() ? lastTrySSID : "");   // 上次失敗的先跳過，輪流試
        if (staSSID.length() == 0) { lastAPRetry = now; return; }
        lastTrySSID = staSSID;
        Serial.printf("試著連 %s\n", staSSID.c_str());
        WiFi.begin(staSSID.c_str(), staPass.c_str());
        apRetrying = true;
        apRetryStart = now;
      }
    } else if (WiFi.status() == WL_CONNECTED) {
      apRetrying = false;
      lastFailReason = "";
      stopAPMode();
      WiFi.mode(WIFI_STA);
      onSTAConnected();
    } else if (now - apRetryStart > AP_RETRY_TIMEOUT || WiFi.status() == WL_WRONG_PASSWORD) {
      lastFailReason = wifiFailReason();
      Serial.printf("連不上 %s（%s），繼續維持 AP 模式\n", lastTrySSID.c_str(), lastFailReason.c_str());
      oledDirty = true;
      WiFi.disconnect();
      WiFi.mode(WIFI_AP);
      apRetrying = false;
      lastAPRetry = now;
    }
  }
}


// =====================================================================
//  離線暫存
// =====================================================================

String numOrEmpty(float v, int digits) {
  return isnan(v) ? String("") : String(v, digits);
}

size_t readBufferPos() {
  if (!LittleFS.exists(BUF_POS)) return 0;
  File f = LittleFS.open(BUF_POS, "r");
  size_t pos = f ? (size_t)f.readStringUntil('\n').toInt() : 0;
  if (f) f.close();
  return pos;
}

void writeBufferPos(size_t pos) {
  File f = LittleFS.open(BUF_POS, "w");
  if (f) { f.println(pos); f.close(); }
}

void clearBuffer() {
  LittleFS.remove(BUF_FILE);
  LittleFS.remove(BUF_POS);
  bufferPos = 0;
  bufferedCount = 0;
  staleMarkers = 0;
}

// 開機時：算出還有幾筆沒補傳，並在檔案尾端加一個「開機標記 B」。
// 標記之前的 M 開頭資料是上次開機留下的（當時沒對時、millis 也歸零了），補傳時會跳過。
// 這樣不用改寫大檔案，快閃記憶體也不會因為整理檔案而空間不足。
void bufferInit() {
  bufferedCount = 0;
  staleMarkers = 0;
  bufferPos = readBufferPos();
  if (!LittleFS.exists(BUF_FILE)) { clearBuffer(); return; }

  File in = LittleFS.open(BUF_FILE, "r");
  if (!in) return;
  if (bufferPos > in.size()) bufferPos = 0;
  in.seek(bufferPos);
  unsigned long eCount = 0, mCount = 0;
  while (in.available()) {
    String line = in.readStringUntil('\n');
    line.trim();
    if (!line.length()) continue;
    if (line[0] == 'E') eCount++;
    else if (line[0] == 'M') mCount++;
    else if (line[0] == 'B') staleMarkers++;
  }
  in.close();

  if (eCount == 0) { clearBuffer(); return; }   // 沒有可以補傳的資料，直接清掉
  if (mCount > 0) {
    File f = LittleFS.open(BUF_FILE, "a");
    if (f) { f.println("B"); f.close(); staleMarkers++; }
  }
  bufferedCount = eCount;
  Serial.printf("離線暫存：%lu 筆待補傳（%lu 筆上次開機前未對時的資料會略過）\n", bufferedCount, mCount);
}

// 把現在的數據存進暫存檔
void bufferAppend() {
  if (isnan(temp) && isnan(humidity) && isnan(pressure) && isnan(lux)) return;
  File f = LittleFS.open(BUF_FILE, "a");
  if (!f) return;
  if (f.size() > BUF_MAX_BYTES) {   // 滿了：不再存，避免把快閃記憶體塞爆
    f.close();
    bufferDropped++;
    return;
  }
  String line;
  if (timeSynced()) line = "E," + String((unsigned long)time(nullptr));
  else              line = "M," + String(millis());
  line += "," + numOrEmpty(temp, 1) + "," + numOrEmpty(humidity, 0) + "," +
          numOrEmpty(pressure, 1) + "," + numOrEmpty(lux, 0);
  f.println(line);
  f.close();
  bufferedCount++;
  Serial.printf("📦 已暫存（共 %lu 筆待補傳）：%s\n", bufferedCount, line.c_str());
  oledDirty = true;
}

// 補傳一批暫存資料（PATCH 一次寫入多筆）。成功回傳 true
bool bufferFlushBatch(HTTPClient& http, BearSSL::WiFiClientSecure& client) {
  if (bufferedCount == 0) return false;
  if (!timeSynced()) return false;   // 要先對時，才能把 M 開頭的資料換算成真實時間

  File in = LittleFS.open(BUF_FILE, "r");
  if (!in) { clearBuffer(); return false; }
  in.seek(bufferPos);

  unsigned long nowSec = (unsigned long)time(nullptr);
  unsigned long nowMs = millis();
  String body = "{";
  int n = 0;
  int markers = staleMarkers;   // 先用副本，上傳成功才更新（失敗的話下次從同一個位置重來）
  while (n < FLUSH_BATCH && in.available()) {
    String line = in.readStringUntil('\n');
    line.trim();
    if (line == "B") { if (markers > 0) markers--; continue; }   // 過了一個開機標記
    if (line.length() < 3) continue;
    if (line[0] == 'M' && markers > 0) continue;   // 上次開機的未對時資料，無法換算時間，略過

    // 拆欄位：類型,時間,溫度,濕度,氣壓,光照
    String f[6];
    int start = 0;
    for (int i = 0; i < 6; i++) {
      int comma = line.indexOf(',', start);
      f[i] = (comma < 0) ? line.substring(start) : line.substring(start, comma);
      start = (comma < 0) ? line.length() : comma + 1;
    }
    unsigned long tsSec;
    if (f[0] == "E") tsSec = strtoul(f[1].c_str(), nullptr, 10);
    else             tsSec = nowSec - (nowMs - strtoul(f[1].c_str(), nullptr, 10)) / 1000;  // 用「多久以前」反推時間

    if (n > 0) body += ",";
    body += "\"b" + String(tsSec) + "_" + String(n) + "\":{\"t\":" + String(tsSec) + "000";
    const char* names[4] = { "temp", "humi", "pres", "lux" };
    for (int i = 0; i < 4; i++) {
      if (f[i + 2].length()) body += String(",\"") + names[i] + "\":" + f[i + 2];
    }
    body += "}";
    n++;
  }
  size_t nextPos = in.position();
  bool reachedEnd = !in.available();
  in.close();
  body += "}";

  if (n == 0) {   // 後面只剩空行
    clearBuffer();
    return false;
  }

  http.begin(client, String(FIREBASE_DB_URL) + "/devices/" DEVICE_ID "/readings.json?auth=" + fbIdToken);
  http.addHeader("Content-Type", "application/json");
  int code = http.PATCH(body);
  if (code > 0) http.getString();
  if (code != 200) {
    Serial.printf("補傳失敗：HTTP %d\n", code);
    return false;
  }

  // 成功：只更新「送到哪裡」，不用改寫大檔案；全部送完才刪掉
  backfilledCount += n;
  bufferedCount = (bufferedCount > (unsigned long)n) ? bufferedCount - n : 0;
  staleMarkers = markers;
  if (reachedEnd) {
    clearBuffer();
  } else {
    bufferPos = nextPos;
    writeBufferPos(bufferPos);
  }
  Serial.printf("⏫ 補傳 %d 筆成功，剩 %lu 筆\n", n, bufferedCount);
  oledDirty = true;
  return true;
}


// =====================================================================
//  Firebase 上傳（用 REST API，不需要額外函式庫）
// =====================================================================

bool firebaseConfigured() {
  return strlen(FIREBASE_PASSWORD) > 0 && strcmp(FIREBASE_PASSWORD, FIREBASE_PASSWORD_PLACEHOLDER) != 0;
}

// 取出 Firebase 錯誤訊息，例如 INVALID_LOGIN_CREDENTIALS
String firebaseErrorMessage(const String& resp) {
  StaticJsonDocument<64> filter;
  filter["error"]["message"] = true;
  DynamicJsonDocument doc(512);
  if (!deserializeJson(doc, resp, DeserializationOption::Filter(filter))) {
    const char* msg = doc["error"]["message"];
    if (msg) return String(msg);
  }
  return "";
}

// 用裝置帳號登入，拿到 idToken（之後寫資料庫要帶著它）
bool firebaseSignIn(BearSSL::WiFiClientSecure& client) {
  HTTPClient http;
  http.setTimeout(8000);
  String url = String("https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=") + FIREBASE_API_KEY;
  if (!http.begin(client, url)) { uploadError = "login: begin failed"; return false; }
  http.addHeader("Content-Type", "application/json");

  DynamicJsonDocument req(256);
  req["email"] = FIREBASE_EMAIL;
  req["password"] = FIREBASE_PASSWORD;
  req["returnSecureToken"] = true;
  String body;
  serializeJson(req, body);

  int code = http.POST(body);
  String resp = (code > 0) ? http.getString() : "";
  http.end();

  if (code != 200) {
    String msg = firebaseErrorMessage(resp);
    uploadError = "login " + String(code) + (msg.length() ? String(" ") + msg : String(""));
    Serial.println("Firebase 登入失敗：" + uploadError);
    return false;
  }

  StaticJsonDocument<64> filter;
  filter["idToken"] = true;
  DynamicJsonDocument doc(2048);
  if (deserializeJson(doc, resp, DeserializationOption::Filter(filter))) {
    uploadError = "login: bad response";
    return false;
  }
  fbIdToken = doc["idToken"].as<String>();
  fbTokenAt = millis();
  Serial.println("Firebase 登入成功");
  return fbIdToken.length() > 0;
}

// 掃描附近的 Wi-Fi，上傳到 /deviceScan/<DEVICE_ID>，網站上就能直接點選要加入哪個
void uploadNearbyWiFi(HTTPClient& http, BearSSL::WiFiClientSecure& client) {
  int n = WiFi.scanNetworks();   // 連著 Wi-Fi 也能掃，大約 2 秒
  if (n < 0) return;
  DynamicJsonDocument doc(2048);
  JsonArray nets = doc.createNestedArray("nets");
  // 同名的只留訊號最強的，最多 15 個
  for (int pass = 0; pass < 15; pass++) {
    int best = -1;
    for (int i = 0; i < n; i++) {
      String s = WiFi.SSID(i);
      if (s.length() == 0) continue;   // 隱藏網路
      bool dup = false;
      for (JsonObject o : nets) if (s == o["s"].as<String>()) { dup = true; break; }
      if (dup) continue;
      if (best < 0 || WiFi.RSSI(i) > WiFi.RSSI(best)) best = i;
    }
    if (best < 0) break;
    JsonObject o = nets.createNestedObject();
    o["s"] = WiFi.SSID(best);
    o["r"] = WiFi.RSSI(best);
    o["lock"] = WiFi.encryptionType(best) != ENC_TYPE_NONE;
  }
  WiFi.scanDelete();
  doc["t"][".sv"] = "timestamp";
  String body;
  serializeJson(doc, body);
  http.begin(client, String(FIREBASE_DB_URL) + "/deviceScan/" DEVICE_ID ".json?auth=" + fbIdToken);
  http.addHeader("Content-Type", "application/json");
  int code = http.PUT(body);
  if (code > 0) http.getString();
  Serial.printf("📡 附近的 Wi-Fi：%u 個，上傳 %d\n", nets.size(), code);
}

// 從網站拿這台裝置的 Wi-Fi 清單（/deviceWifi/<DEVICE_ID>），有變動才寫進 flash
void syncCloudWiFi(HTTPClient& http, BearSSL::WiFiClientSecure& client) {
  lastWifiSync = millis();
  uploadNearbyWiFi(http, client);
  http.begin(client, String(FIREBASE_DB_URL) + "/deviceWifi/" DEVICE_ID ".json?auth=" + fbIdToken);
  int code = http.GET();
  String resp = (code == 200) ? http.getString() : "";
  if (code != 200) { Serial.printf("Wi-Fi 清單同步失敗：%d\n", code); return; }
  wifiSyncedOnce = true;

  // 網站上的格式：{ "<id>": { "ssid": "...", "pass": "..." }, ... } 或 null
  DynamicJsonDocument src(3072);
  if (deserializeJson(src, resp)) return;
  DynamicJsonDocument list(2048);
  JsonArray arr = list.to<JsonArray>();
  if (src.is<JsonObject>()) {
    for (JsonPair kv : src.as<JsonObject>()) {
      const char* ss = kv.value()["ssid"];
      if (!ss || !*ss) continue;
      JsonObject w = arr.createNestedObject();
      w["s"] = ss;
      w["p"] = kv.value()["pass"] | "";
      if (arr.size() >= 10) break;   // 最多記 10 組
    }
  }
  String out;
  serializeJson(list, out);

  String old;
  if (LittleFS.exists(CLOUD_WIFI_FILE)) { File f = LittleFS.open(CLOUD_WIFI_FILE, "r"); if (f) { old = f.readString(); f.close(); } }
  if (out == old) return;
  if (arr.size() == 0) LittleFS.remove(CLOUD_WIFI_FILE);
  else { File f = LittleFS.open(CLOUD_WIFI_FILE, "w"); if (f) { f.print(out); f.close(); } }
  Serial.printf("📶 已同步網站上的 Wi-Fi 清單：%u 組\n", arr.size());
}

// 上傳一筆資料：加到 readings（歷史），同時更新 latest（最新值）
void firebaseUpload() {
  unsigned long now = millis();
  nextUploadAt = now + UPLOAD_INTERVAL_MS;

  if (isnan(temp) && isnan(humidity) && isnan(pressure) && isnan(lux)) return;  // 還沒有任何數據

  std::unique_ptr<BearSSL::WiFiClientSecure> client(new BearSSL::WiFiClientSecure);
  client->setInsecure();   // 不檢查憑證：ESP8266 記憶體有限，專題用途可接受

  // 沒登入過、或通行證快過期 → 重新登入
  if (fbIdToken.length() == 0 || now - fbTokenAt > FB_TOKEN_LIFETIME) {
    if (!firebaseSignIn(*client)) {
      bufferAppend();   // 登入失敗，這一筆先存起來
      uploadState = UP_FAIL;
      nextUploadAt = millis() + 5UL * 60 * 1000;   // 登入失敗：5 分鐘後再試，避免被 Firebase 封鎖
      oledDirty = true;
      return;
    }
  }

  // 要上傳的資料，t 用 Firebase 伺服器的時間（毫秒）
  DynamicJsonDocument doc(256);
  if (!isnan(temp))     doc["temp"] = serialized(String(temp, 1));
  if (!isnan(humidity)) doc["humi"] = serialized(String(humidity, 0));
  if (!isnan(pressure)) doc["pres"] = serialized(String(pressure, 1));
  if (!isnan(lux))      doc["lux"]  = serialized(String(lux, 0));
  doc["t"][".sv"] = "timestamp";
  String body;
  serializeJson(doc, body);

  // 最新值多帶目前連的 Wi-Fi 和訊號強度，網站上看得到（歷史資料不存，省空間）
  doc["ssid"] = WiFi.SSID();
  doc["rssi"] = WiFi.RSSI();
  String latestBody;
  serializeJson(doc, latestBody);

  HTTPClient http;
  http.setTimeout(8000);
  http.setReuse(true);   // 兩個請求共用同一條加密連線，比較快
  String base = String(FIREBASE_DB_URL) + "/devices/" DEVICE_ID;   // 這台裝置自己的資料夾

  // 1) 歷史資料：POST 會自動產生一個不重複的 key
  http.begin(*client, base + "/readings.json?auth=" + fbIdToken);
  http.addHeader("Content-Type", "application/json");
  int code = http.POST(body);
  String resp = (code > 0) ? http.getString() : "";
  bool savedToHistory = (code == 200);   // 歷史資料已經存進去了（之後就算 latest 失敗也不用再暫存）

  // 2) 最新值：PUT 直接覆蓋
  if (code == 200) {
    http.begin(*client, base + "/latest.json?auth=" + fbIdToken);
    http.addHeader("Content-Type", "application/json");
    code = http.PUT(latestBody);
    resp = (code > 0) ? http.getString() : "";
  }
  if (code == 200) {
    uploadState = UP_OK;
    uploadCount++;
    uploadError = "";
    Serial.printf("☁ 上傳成功 #%lu：%s（剩餘記憶體 %u bytes）\n", uploadCount, body.c_str(), ESP.getFreeHeap());

    // 有離線暫存的資料 → 趁連線還在，順便補傳幾批
    for (int i = 0; i < FLUSH_BATCHES_PER_CYCLE && bufferedCount > 0; i++) {
      if (!bufferFlushBatch(http, *client)) break;
    }

    // 網站上按了「重新掃描」→ /deviceScan/<ID>/req 會有值，馬上掃描並回報
    //（回報時整個 /deviceScan/<ID> 會被覆蓋，請求也就一起清掉了）
    bool scanAsked = false;
    http.begin(*client, String(FIREBASE_DB_URL) + "/deviceScan/" DEVICE_ID "/req.json?auth=" + fbIdToken);
    int sc = http.GET();
    String sr = (sc > 0) ? http.getString() : "";   // 讀完回應，連線才能繼續共用
    scanAsked = (sc == 200 && sr.length() && sr != "null");
    if (scanAsked) Serial.println("📡 網站要求重新掃描 Wi-Fi");

    // 每 10 分鐘（開機後第一次上傳就會做）向網站拿 Wi-Fi 清單
    if (scanAsked || !wifiSyncedOnce || millis() - lastWifiSync > WIFI_SYNC_INTERVAL) syncCloudWiFi(http, *client);
  }
  http.end();

  if (code != 200) {
    if (!savedToHistory) bufferAppend();   // 上傳失敗，這一筆先存起來，之後補傳
    uploadState = UP_FAIL;
    if (code == 401) fbIdToken = "";   // 通行證失效，下次重新登入
    String msg = (code > 0) ? firebaseErrorMessage(resp) : HTTPClient::errorToString(code);
    uploadError = "upload " + String(code) + (msg.length() ? String(" ") + msg : String(""));
    Serial.println("上傳失敗：" + uploadError);
    nextUploadAt = millis() + 30000;   // 30 秒後重試
  }
  oledDirty = true;
}

String uploadStatusText() {
  if (!firebaseConfigured()) return "未設定密碼（firebase_secrets.h）";
  String s;
  if (currentMode != MODE_STA || WiFi.status() != WL_CONNECTED) s = "離線暫存中";
  else if (uploadState == UP_OK) s = "正常（開機後 " + String(uploadCount) + " 筆）";
  else if (uploadState == UP_FAIL) s = "失敗：" + uploadError;
  else s = "等待中";
  if (bufferedCount > 0) s += "，" + String(bufferedCount) + " 筆待補傳";
  if (backfilledCount > 0) s += "，已補傳 " + String(backfilledCount) + " 筆";
  if (bufferDropped > 0) s += "，暫存已滿丟棄 " + String(bufferDropped) + " 筆";
  return s;
}


// =====================================================================
//  網頁
// =====================================================================

static const char INDEX_HTML[] PROGMEM = R"rawliteral(
<!DOCTYPE html>
<html>
<head>
  <meta charset='UTF-8'>
  <meta name='viewport' content='width=device-width,initial-scale=1'>
  <title>ESP8266 感測器監控</title>
  <style>
    body { font-family: Arial, sans-serif; text-align: center; background-color: #f0f4f8; color: #333; }
    h1 { font-size: 28px; margin-top: 20px; }
    .data { font-size: 22px; margin: 10px 0; padding: 10px; border-radius: 8px; background: white; display: inline-block; min-width: 220px; }
    #time { font-size: 20px; color: #666; }
    .alert { color: red; font-weight: bold; }
    a { display: inline-block; margin: 20px; color: #0366d6; }
  </style>
  <script>
    function fmt(v, digits, unit) { return (v === null || v === undefined) ? '-' : v.toFixed(digits) + unit; }
    function updateData() {
      fetch('/data')
        .then(res => res.json())
        .then(d => {
          document.getElementById('mode').innerText = d.mode;
          document.getElementById('time').innerText = d.time;
          document.getElementById('temp').innerText = fmt(d.temp, 1, ' °C');
          document.getElementById('humi').innerText = fmt(d.humi, 0, ' %');
          document.getElementById('pres').innerText = fmt(d.pres, 1, ' hPa');
          document.getElementById('lux').innerText = fmt(d.lux, 0, ' lx');
          document.getElementById('clients').innerText = d.clients;
          document.getElementById('location').innerText = d.location;
          document.getElementById('cloud').innerText = d.cloud;
          document.getElementById('alert').style.display = d.alert ? 'block' : 'none';
        })
        .catch(() => { document.getElementById('mode').innerText = '連線中斷'; });
    }
    setInterval(updateData, 2500);
    window.onload = updateData;
  </script>
</head>
<body>
  <h1>ESP8266 感測器監控</h1>
  <div id="alert" class="alert" style="display:none;">⚠️ ALERT!</div>
  <div class="data">模式: <span id="mode">-</span></div><br>
  <div id="time">-</div>
  <div class="data">溫度: <span id="temp">-</span></div><br>
  <div class="data">濕度: <span id="humi">-</span></div><br>
  <div class="data">氣壓: <span id="pres">-</span></div><br>
  <div class="data">光照: <span id="lux">-</span></div><br>
  <div class="data">連線人數: <span id="clients">-</span></div><br>
  <div class="data">位置: <span id="location">-</span></div><br>
  <div class="data">雲端上傳: <span id="cloud">-</span></div><br>
  <a href="/wifi">⚙️ Wi-Fi 設定</a>
</body>
</html>
)rawliteral";

static const char WIFI_HTML[] PROGMEM = R"rawliteral(
<!DOCTYPE html>
<html>
<head>
  <meta charset='UTF-8'>
  <meta name='viewport' content='width=device-width,initial-scale=1'>
  <title>Wi-Fi 設定</title>
  <style>
    body { font-family: Arial, sans-serif; background-color: #f0f4f8; color: #333; max-width: 420px; margin: 0 auto; padding: 16px; }
    h1 { text-align: center; }
    .card { background: white; border-radius: 8px; padding: 16px; margin-bottom: 16px; }
    label { display: block; margin-top: 12px; font-weight: bold; }
    input, select { width: 100%; box-sizing: border-box; padding: 10px; font-size: 16px; margin-top: 4px; }
    button { width: 100%; padding: 12px; font-size: 16px; margin-top: 12px; border: none; border-radius: 6px; background: #0366d6; color: white; }
    button.secondary { background: #888; }
    button.danger { background: #d73a49; }
    .hint { color: #666; font-size: 14px; }
    .center { text-align: center; }
  </style>
</head>
<body>
  <h1>Wi-Fi 設定</h1>
  <div class="card">
    <p id="cur">目前設定：-</p>
    <p class="hint">ESP8266 只支援 2.4GHz 的 Wi-Fi。</p>
    <form method="POST" action="/savewifi">
      <label>附近的網路</label>
      <select id="list" onchange="document.getElementById('ssid').value=this.value"></select>
      <button type="button" class="secondary" onclick="scan()">重新掃描</button>
      <label>Wi-Fi 名稱（SSID）</label>
      <input id="ssid" name="ssid" maxlength="32" required>
      <label>密碼</label>
      <input id="pass" name="pass" type="password" maxlength="63">
      <label class="hint"><input type="checkbox" style="width:auto" onclick="document.getElementById('pass').type=this.checked?'text':'password'"> 顯示密碼</label>
      <button type="submit">儲存並重新開機</button>
    </form>
  </div>
  <div class="card">
    <form method="POST" action="/forgetwifi" onsubmit="return confirm('確定要清除網頁設定的 Wi-Fi，改回程式預設值？')">
      <button type="submit" class="danger">清除設定（改回預設）</button>
    </form>
  </div>
  <p class="center"><a href="/">← 回到監控頁</a></p>
  <script>
    function scan() {
      const list = document.getElementById('list');
      list.innerHTML = '<option value="">掃描中...</option>';
      fetch('/scan')
        .then(r => r.json())
        .then(d => {
          document.getElementById('cur').textContent = '目前設定：' + d.current;
          list.innerHTML = '';
          const first = document.createElement('option');
          first.value = '';
          first.textContent = '-- 找到 ' + d.networks.length + ' 個網路，點選帶入 --';
          list.appendChild(first);
          d.networks.forEach(n => {
            const o = document.createElement('option');
            o.value = n.ssid;
            o.textContent = n.ssid + '（' + n.rssi + ' dBm' + (n.open ? '，無密碼' : '') + '）';
            list.appendChild(o);
          });
        })
        .catch(() => { list.innerHTML = '<option value="">掃描失敗，請重試</option>'; });
    }
    window.onload = scan;
  </script>
</body>
</html>
)rawliteral";

// 簡單的訊息頁
void sendMessagePage(const String& title, const String& msg, bool backLink) {
  String html = F("<!DOCTYPE html><html><head><meta charset='UTF-8'>"
                  "<meta name='viewport' content='width=device-width,initial-scale=1'>"
                  "<style>body{font-family:Arial,sans-serif;text-align:center;background:#f0f4f8;padding:40px 16px;}</style>"
                  "</head><body>");
  html += String("<h1>") + title + "</h1><p>" + msg + "</p>";
  if (backLink) html += F("<p><a href='/wifi'>← 返回</a></p>");
  html += F("</body></html>");
  server.send(200, "text/html", html);
}

void handleRoot() {
  recordVisitor();
  server.send_P(200, "text/html", INDEX_HTML);
}

void handleWiFiPage() {
  server.send_P(200, "text/html", WIFI_HTML);
}

String modeString() {
  if (currentMode == MODE_STA) {
    return (WiFi.status() == WL_CONNECTED) ? "Online (STA)" : "Reconnecting...";
  }
  if (currentMode == MODE_AP) return "AP Mode";
  return "Offline";
}

void handleData() {
  recordVisitor();

  String timeStr = "-";
  if (timeSynced()) {
    time_t now = time(nullptr);
    struct tm* p_tm = localtime(&now);
    char buf[64];
    snprintf(buf, sizeof(buf), "%04d/%02d/%02d %02d:%02d:%02d",
             p_tm->tm_year + 1900, p_tm->tm_mon + 1, p_tm->tm_mday,
             p_tm->tm_hour, p_tm->tm_min, p_tm->tm_sec);
    timeStr = buf;
  }

  DynamicJsonDocument doc(512);
  doc["mode"] = modeString();
  doc["time"] = timeStr;
  doc["temp"] = temp;        // NAN 會自動變成 null
  doc["humi"] = humidity;
  doc["pres"] = pressure;
  doc["lux"] = lux;
  doc["clients"] = (currentMode == MODE_AP) ? getAPClientCount() : getSTAClientCount();
  doc["location"] = locationInfo;
  doc["alert"] = isAlert();
  doc["cloud"] = uploadStatusText();
  doc["buffered"] = bufferedCount;

  String output;
  serializeJson(doc, output);
  server.send(200, "application/json", output);
}

// 掃描附近的 Wi-Fi，回傳 JSON
void handleScan() {
  int n = WiFi.scanNetworks();

  // 依訊號強度排序
  std::vector<int> idx;
  for (int i = 0; i < n; i++) idx.push_back(i);
  std::sort(idx.begin(), idx.end(), [](int a, int b) { return WiFi.RSSI(a) > WiFi.RSSI(b); });

  DynamicJsonDocument doc(3072);
  doc["current"] = staSSID.length() ? staSSID : String("(未設定)");
  JsonArray arr = doc.createNestedArray("networks");

  for (int i : idx) {
    String s = WiFi.SSID(i);
    if (s.length() == 0) continue;   // 隱藏的網路
    bool dup = false;
    for (JsonVariant v : arr) {
      if (v["ssid"].as<String>() == s) { dup = true; break; }
    }
    if (dup) continue;
    JsonObject o = arr.createNestedObject();
    o["ssid"] = s;
    o["rssi"] = WiFi.RSSI(i);
    o["open"] = (WiFi.encryptionType(i) == ENC_TYPE_NONE);
    if (arr.size() >= 15) break;
  }
  WiFi.scanDelete();

  String out;
  serializeJson(doc, out);
  server.send(200, "application/json", out);
}

void handleSaveWiFi() {
  String s = server.arg("ssid");
  String p = server.arg("pass");
  s.trim();

  if (s.length() == 0 || s.length() > 32) {
    sendMessagePage("❌ 名稱不正確", "Wi-Fi 名稱長度要在 1～32 字元之間。", true);
    return;
  }
  if (p.length() > 0 && (p.length() < 8 || p.length() > 63)) {
    sendMessagePage("❌ 密碼不正確", "Wi-Fi 密碼要是 8～63 字元（沒有密碼就留空）。", true);
    return;
  }
  if (!saveWiFiConfig(s, p)) {
    sendMessagePage("❌ 儲存失敗", "寫入檔案系統失敗，請再試一次。", true);
    return;
  }

  Serial.println(String("已儲存新的 Wi-Fi：") + s);
  sendMessagePage("✅ 已儲存",
                  String("裝置將重新開機並連線到「") + htmlEscape(s) + "」。<br>"
                  "連上後請到 OLED 的 Network 頁查看新的 IP。", false);
  scheduleRestart(2000);
}

void handleForgetWiFi() {
  clearWiFiConfig();
  Serial.println("已清除網頁設定的 Wi-Fi");
  sendMessagePage("✅ 已清除", "裝置將重新開機，改用程式預設的 Wi-Fi。", false);
  scheduleRestart(2000);
}

void handleNotFound() {
  if (currentMode == MODE_AP) {
    // AP 模式：任何網址都導到設定頁（手機會自動跳出登入畫面）
    server.sendHeader("Location", String("http://") + WiFi.softAPIP().toString() + "/wifi", true);
    server.send(302, "text/plain", "");
  } else {
    server.send(404, "text/plain", "Not found");
  }
}


// =====================================================================
//  OLED 分頁顯示
// =====================================================================

// OLED 標題列用的簡短模式名稱
const char* modeShort() {
  if (currentMode == MODE_STA) return (WiFi.status() == WL_CONNECTED) ? "Online" : "Reconnect";
  if (currentMode == MODE_AP) return manualAP ? "AP (manual)" : (apRetrying ? "AP (retry)" : "AP");
  return "Offline";
}

// ==== 雙色 OLED 版面 ====
// 上面 16 行像素（y = 0~15）是黃色，下面 48 行（y = 16~63）是藍色。
// 文字不要跨過 y = 16，不然會一半黃一半藍。
const int SUBLINE_Y = 8;    // 黃色區第二行
const int ROW1_Y    = 18;   // 藍色區第一個大字列（18~35）
const int ROW2_Y    = 42;   // 藍色區第二個大字列（42~59）

// 黃色區第一行：每一頁都顯示 Mode 和頁碼（警報中整條反白提醒）
void drawHeader() {
  display.setTextSize(1);
  bool alert = isAlert();
  if (alert) {
    display.fillRect(0, 0, SCREEN_WIDTH, 8, SSD1306_WHITE);
    display.setTextColor(SSD1306_BLACK);
  } else {
    display.setTextColor(SSD1306_WHITE);
  }

  display.setCursor(1, 0);
  display.print("Mode:");
  display.print(modeShort());

  char buf[8];
  snprintf(buf, sizeof(buf), "%d/%d", oledPage + 1, PAGE_COUNT);
  int pageX = SCREEN_WIDTH - strlen(buf) * 6;
  display.setCursor(pageX, 0);
  display.print(buf);

  // 雲端上傳狀態：↑ = 上傳成功，x = 失敗
  if (uploadState != UP_NONE) {
    display.setCursor(pageX - 9, 0);
    display.write(uploadState == UP_OK ? (uint8_t)0x18 : (uint8_t)'x');
  }

  display.setTextColor(SSD1306_WHITE);
}

// 黃色區的第二行小字（每頁自己決定要顯示什麼）
void drawSubline(const String& text) {
  display.setTextSize(1);
  display.setTextColor(SSD1306_WHITE);
  display.setCursor(1, SUBLINE_Y);
  display.print(text.length() > 21 ? text.substring(0, 21) : text);
}

// 一行大字數值：小標籤 + 大數字 + 小單位，超出範圍時反白
void drawValueLine(int y, const char* label, float v, int decimals, const char* unit, bool ok) {
  display.setTextSize(1);
  display.setTextColor(SSD1306_WHITE);
  display.setCursor(0, y + 5);
  display.print(label);

  if (!ok) {
    display.fillRect(28, y, SCREEN_WIDTH - 28, 18, SSD1306_WHITE);
    display.setTextColor(SSD1306_BLACK);
  }

  display.setTextSize(2);
  display.setCursor(30, y + 1);
  if (isnan(v)) display.print("--");
  else display.print(v, decimals);

  display.setTextSize(1);
  display.setCursor(display.getCursorX() + 2, y + 9);
  display.print(unit);
  display.setTextColor(SSD1306_WHITE);
}

void drawPageClimate() {
  drawSubline("Temp & Humidity");
  drawValueLine(ROW1_Y, "Temp", temp, 1, "C", tempOK());
  drawValueLine(ROW2_Y, "Humi", humidity, 0, "%", humiOK());
}

void drawPagePressureLight() {
  drawSubline("Pressure & Light");
  drawValueLine(ROW1_Y, "Pres", pressure, 1, "hPa", true);
  drawValueLine(ROW2_Y, "Lux", lux, 0, "lx", true);
}

// 網路頁：黃色區放 IP / SSID，藍色區放大字
void drawPageNetwork() {
  display.setTextSize(1);
  display.setTextColor(SSD1306_WHITE);

  if (currentMode == MODE_STA && WiFi.status() == WL_CONNECTED) {
    drawSubline("IP " + WiFi.localIP().toString());
    drawValueLine(ROW1_Y, "WiFi", WiFi.RSSI(), 0, "dBm", WiFi.RSSI() > -80);  // 訊號太弱時反白
    drawValueLine(ROW2_Y, "User", getSTAClientCount(), 0, "", true);
  }
  else if (currentMode == MODE_STA) {
    drawSubline("To " + staSSID);
    drawValueLine(ROW1_Y, "Lost", (millis() - disconnectedSince) / 1000, 0, "s", false);
    display.setCursor(0, 46);
    display.print(switchTried ? "Looking for others" : "AP opens after 120s");
    if (bufferedCount > 0) {
      display.setCursor(0, 55);
      display.print("Buffered: "); display.print(bufferedCount); display.print(" rec");
    }
  }
  else if (currentMode == MODE_AP) {
    drawSubline(String("SSID ") + WIFI_AP_SSID);
    display.setCursor(0, 18);
    display.print("Pass "); display.print(WIFI_AP_PASS);
    display.setCursor(0, 28);
    display.print("IP   "); display.print(WiFi.softAPIP());
    if (manualAP) {
      // 按三下手動切到 AP：不是連線失敗，不顯示上次連的 Wi-Fi，只提示怎麼切回去
      display.setCursor(0, 40);
      display.print("Manual AP mode");
      display.setCursor(0, 50);
      display.print("3x FLASH: to WiFi");   // 一行最多 21 個字
    }
    else if (lastTrySSID.length()) {
      // 最後一次試著連哪個 Wi-Fi、為什麼失敗（例如密碼錯、訊號太弱）
      display.setCursor(0, 40);
      display.print(apRetrying ? "Trying " : "Tried ");
      display.print(lastTrySSID.substring(0, apRetrying ? 14 : 15));
      display.setCursor(0, 50);
      if (apRetrying) display.print("...");
      else display.print(lastFailReason.length() ? lastFailReason : String("-"));
      if (bufferedCount > 0) { display.print("  Buf "); display.print(bufferedCount); }
    }
    else if (bufferedCount > 0) drawValueLine(ROW2_Y, "Buf", bufferedCount, 0, "rec", true);   // 暫存了幾筆
    else drawValueLine(ROW2_Y, "User", getAPClientCount(), 0, "", true);
  }
  else {
    drawSubline(manualOffline ? "Manual offline" : "AP failed to start");
    display.setTextSize(2);
    display.setCursor(16, 20);
    display.print("WiFi OFF");
    display.setTextSize(1);
    display.setCursor(0, 46);
    if (bufferedCount > 0) {
      display.print("Buffered: "); display.print(bufferedCount); display.print(" rec");
    } else {
      display.print("Double-click FLASH");
    }
    display.setCursor(0, 55);
    display.print(manualOffline ? "2x FLASH: go online" : "2x FLASH: retry");
  }
}

// 時鐘頁：黃色區放日期，藍色區放大字時間
void drawPageClock() {
  if (!timeSynced()) {
    drawSubline("Clock");
    display.setTextSize(1);
    display.setCursor(0, 26);
    display.println("Time not synced");
    display.println("(needs Wi-Fi)");
    return;
  }

  static const char* WEEKDAYS[] = { "Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat" };
  time_t now = time(nullptr);
  struct tm* t = localtime(&now);
  char buf[32];

  snprintf(buf, sizeof(buf), "%04d/%02d/%02d  %s",
           t->tm_year + 1900, t->tm_mon + 1, t->tm_mday, WEEKDAYS[t->tm_wday]);
  drawSubline(buf);

  display.setTextSize(2);
  snprintf(buf, sizeof(buf), "%02d:%02d:%02d", t->tm_hour, t->tm_min, t->tm_sec);
  display.setCursor(16, 32);
  display.print(buf);
}

// 溫濕度狀態文字
const char* levelText(float v, float lo, float hi) {
  if (isnan(v)) return "--";
  if (v > hi) return "HIGH";
  if (v < lo) return "LOW";
  return "OK";
}

// 警報畫面：上方照常顯示 Mode，中間大字「! ALERT !」閃爍，下面列出原因
void drawAlertScreen() {
  drawHeader();
  drawSubline("Out of range!");

  bool blinkOn = (millis() / 500) % 2 == 0;
  if (blinkOn) {
    display.fillRect(0, 20, SCREEN_WIDTH, 18, SSD1306_WHITE);
    display.setTextColor(SSD1306_BLACK);
  }
  display.setTextSize(2);
  display.setCursor(10, 21);
  display.print("! ALERT !");
  display.setTextColor(SSD1306_WHITE);

  char buf[24];
  display.setTextSize(1);
  display.setCursor(0, 44);
  if (isnan(temp)) snprintf(buf, sizeof(buf), "Temp  --");
  else snprintf(buf, sizeof(buf), "Temp %5.1f C  %s", temp, levelText(temp, TEMP_MIN, TEMP_MAX));
  display.print(buf);
  display.setCursor(0, 54);
  if (isnan(humidity)) snprintf(buf, sizeof(buf), "Humi  --");
  else snprintf(buf, sizeof(buf), "Humi %5.0f %%  %s", humidity, levelText(humidity, HUMI_MIN, HUMI_MAX));
  display.print(buf);
}

void updateOLED() {
  if (!screenOn) return;   // 螢幕關著就不用畫
  display.clearDisplay();
  if (showingAlert) {
    drawAlertScreen();
    display.display();
    return;
  }
  drawHeader();
  switch (oledPage) {
    case 0: drawPageClimate(); break;
    case 1: drawPagePressureLight(); break;
    case 2: drawPageNetwork(); break;
    case 3: drawPageClock(); break;
  }
  display.display();
}

void showMessage(const String& line1, const String& line2) {
  wakeScreen();       // 有提示訊息時亮起來，才看得到
  display.clearDisplay();
  display.setTextSize(1);
  display.setTextColor(SSD1306_WHITE);
  display.setCursor(0, 20);
  display.println(line1);
  display.println(line2);
  display.display();
}

void nextPage() {
  oledPage = (oledPage + 1) % PAGE_COUNT;
  lastPageSwitch = millis();
  oledDirty = true;
}


// =====================================================================
//  FLASH 按鈕：單擊換頁、雙擊切換 Offline/Online、三擊切換 AP/Wi-Fi、長按 3 秒清除 Wi-Fi 設定
//  螢幕關著的時候：不管按幾下都只會把螢幕叫醒，不會執行上面的功能
// =====================================================================

void handleButton() {
  bool state = digitalRead(BUTTON_PIN);
  unsigned long now = millis();

  if (state == LOW && btnPrev == HIGH) {          // 剛按下
    btnDownAt = now;
    longPressHandled = false;
    if (!screenOn) {        // 螢幕關著：這次（和接著連按的幾下）只負責叫醒螢幕
      wakePress = true;
      clickCount = 0;
    }
    wakeScreen();           // 每按一下都重新計時 30 秒
  }

  // 叫醒用的連按結束了（放開超過雙擊間隔）→ 之後的按鍵恢復正常功能
  if (wakePress && state == HIGH && now - lastReleaseAt > DOUBLE_CLICK_GAP && now - btnDownAt > DOUBLE_CLICK_GAP) {
    wakePress = false;
  }
  if (wakePress) {
    if (state == HIGH && btnPrev == LOW) lastReleaseAt = now;
    if (state == LOW) screenWokeAt = now;   // 按住不放時螢幕保持亮著
    btnPrev = state;
    return;                 // 不換頁、不切模式、長按也不清除 Wi-Fi
  }

  if (state == LOW) screenWokeAt = now;     // 按住時（例如長按 3 秒）螢幕不會中途關掉

  if (state == LOW && !longPressHandled && now - btnDownAt > LONG_PRESS_TIME) {  // 長按
    longPressHandled = true;
    clickCount = 0;
    clearWiFiConfig();
    Serial.println("長按 FLASH：已清除 Wi-Fi 設定，重新開機");
    showMessage("WiFi settings cleared", "Restarting...");
    scheduleRestart(1500);
  }

  if (state == HIGH && btnPrev == LOW) {          // 放開
    if (!longPressHandled && now - btnDownAt > 50) {   // 50ms 以上才算，避免彈跳
      clickCount++;
      lastReleaseAt = now;
    }
  }

  // 放開後等一下，確定沒有下一次點擊，再看總共按了幾下
  if (clickCount > 0 && state == HIGH && now - lastReleaseAt > DOUBLE_CLICK_GAP) {
    uint8_t clicks = clickCount;
    clickCount = 0;
    if (clicks >= 3) {
      toggleWiFiAP();              // 三擊：AP ↔ Wi-Fi
    } else if (clicks == 2) {
      toggleOffline();             // 雙擊：Offline ↔ Online
    } else if (showingAlert) {     // 單擊（在警報畫面時，先回到一般頁面）
      showingAlert = false;
      lastPageSwitch = now;
      oledDirty = true;
      manualHoldUntil = now + MANUAL_PAGE_HOLD;
    } else {                       // 單擊：換頁
      nextPage();
      manualHoldUntil = now + MANUAL_PAGE_HOLD;
    }
  }

  btnPrev = state;
}


// =====================================================================
//  setup / loop
// =====================================================================

void setup() {
  Serial.begin(115200);
  Serial.println();
  pinMode(BUTTON_PIN, INPUT_PULLUP);
  pinMode(2, OUTPUT);          // GPIO2 = 模組上的藍色 LED（低電位亮）
  digitalWrite(2, HIGH);       // 保持熄滅

  // OLED
  if (!display.begin(SSD1306_SWITCHCAPVCC, 0x3C)) {
    Serial.println(F("找不到 OLED"));
    while (true) { delay(1000); }  // 加 delay，避免 ESP8266 看門狗一直重開機
  }
  display.cp437(true);   // 使用正確的特殊符號字元表（↑ 等）
  showMessage("Starting...", "");

  // 感測器
  dht.begin();
  if (!bmp.begin()) Serial.println(F("找不到 BMP180"));
  if (!lightMeter.begin()) Serial.println(F("找不到 BH1750"));

  // 檔案系統（存 Wi-Fi 設定用，第一次會自動格式化）
  if (!LittleFS.begin()) Serial.println(F("LittleFS 掛載失敗"));
  loadWiFiConfig();
  bufferInit();

  // Wi-Fi
  WiFi.persistent(false);       // 不讓 SDK 一直寫 flash
  WiFi.setAutoReconnect(true);  // 斷線時自動重連
  showMessage("Connecting WiFi...", staSSID);
  if (connectSTA(STA_CONNECT_TIMEOUT)) {
    onSTAConnected();
  } else {
    Serial.println("STA 失敗，啟動 AP 模式...");
    startAPMode();
  }

  // Web Server
  server.on("/", handleRoot);
  server.on("/data", handleData);
  server.on("/wifi", HTTP_GET, handleWiFiPage);
  server.on("/scan", HTTP_GET, handleScan);
  server.on("/savewifi", HTTP_POST, handleSaveWiFi);
  server.on("/forgetwifi", HTTP_POST, handleForgetWiFi);
  server.onNotFound(handleNotFound);
  server.begin();
  Serial.println("HTTP 伺服器已啟動");

  if (!firebaseConfigured()) {
    Serial.println("⚠️ 還沒設定 Firebase 密碼：請編輯 src/firebase_secrets.h");
  }
}

void loop() {
  server.handleClient();
  if (currentMode == MODE_AP) dnsServer.processNextRequest();

  handleButton();
  handleWiFi();

  unsigned long now = millis();

  // 讀感測器
  if (now - lastSensorUpdate >= SENSOR_INTERVAL) {
    lastSensorUpdate = now;

    float newTemp = dht.readTemperature();
    float newHumi = dht.readHumidity();
    if (!isnan(newTemp)) temp = newTemp;
    if (!isnan(newHumi)) humidity = newHumi;

    sensors_event_t event;
    bmp.getEvent(&event);
    if (event.pressure) pressure = event.pressure;

    float newLux = lightMeter.readLightLevel();
    if (newLux >= 0) lux = newLux;   // 讀取失敗時會回傳負數

    // AP 連線人數有變化時才印出來（避免洗版）
    static int lastAPCount = -1;
    if (currentMode == MODE_AP) {
      int c = getAPClientCount();
      if (c != lastAPCount) {
        lastAPCount = c;
        Serial.printf("AP 連線人數：%d\n", c);
        if (c > 0) listAPClients();
      }
    }
  }

  // 警報剛發生 → 馬上跳到警報畫面；警報解除 → 離開警報畫面
  bool alertNow = isAlert();
  if (alertNow && !lastAlert) {
    Serial.println("⚠️ 警報：溫濕度超出範圍");
    wakeScreen();     // 剛發生警報時亮 30 秒提醒一下
    showingAlert = true;
    lastPageSwitch = now;
    manualHoldUntil = now;
    oledDirty = true;
  } else if (!alertNow && showingAlert) {
    showingAlert = false;
    oledDirty = true;
  }
  lastAlert = alertNow;

  // 每分鐘一筆：有網路就上傳到 Firebase，沒網路就先存進暫存檔
  if (firebaseConfigured() && (long)(now - nextUploadAt) >= 0) {
    if (currentMode == MODE_STA && WiFi.status() == WL_CONNECTED) {
      firebaseUpload();
    } else {
      bufferAppend();
      nextUploadAt = now + UPLOAD_INTERVAL_MS;
    }
    now = millis();
  }

  // 自動換頁（手動按過後暫停一段時間）
  // 警報中會輪流顯示：警報畫面 → 一般頁面 → 警報畫面 → 下一頁 ...
  if (now - lastPageSwitch >= PAGE_INTERVAL && (long)(now - manualHoldUntil) >= 0) {
    if (alertNow && !showingAlert) {
      showingAlert = true;
      lastPageSwitch = now;
      oledDirty = true;
    } else {
      showingAlert = false;
      nextPage();
    }
  }

  // 重畫 OLED
  bool toastShowing = (long)(now - toastUntil) < 0;
  // 30 秒沒按按鈕就關螢幕（正在顯示提示訊息時等它顯示完）
  if (screenOn && !toastShowing && restartAt == 0 && now - screenWokeAt >= SCREEN_TIMEOUT) {
    sleepScreen();
  }

  if (restartAt == 0 && !toastShowing && (oledDirty || now - lastOLEDUpdate >= OLED_INTERVAL)) {
    updateOLED();
    lastOLEDUpdate = now;
    oledDirty = false;
  }

  // 排定的重新開機
  if (restartAt != 0 && (long)(millis() - restartAt) >= 0) {
    ESP.restart();
  }
}
