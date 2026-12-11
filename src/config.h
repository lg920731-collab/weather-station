// ==== 公開設定（可以上傳到 GitHub）====
// Firebase 的 API 金鑰和資料庫網址本來就會出現在網頁原始碼裡，
// 安全性是靠資料庫的「規則」保護：只有登入的裝置帳號才能寫入。
#pragma once

#define FIREBASE_API_KEY "AIzaSyBVaHBzffFfpWjp3_iv_qIYCV6fLZ9iVV8"
#define FIREBASE_DB_URL  "https://weather-station-5099b-default-rtdb.asia-southeast1.firebasedatabase.app"
#define FIREBASE_EMAIL   "esp8266@weather.local"

// 這塊板子的裝置 ID：要和網頁「新增裝置」產生的 ID 一樣
// 資料會存到 /devices/<DEVICE_ID>/latest 和 /devices/<DEVICE_ID>/readings
#define DEVICE_ID "station-01"

// 多久上傳一筆資料（毫秒）
#define UPLOAD_INTERVAL_MS 60000UL
