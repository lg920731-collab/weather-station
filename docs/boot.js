// =====================================================================
//  啟動：所有函式都載入後才開始抓資料，避免還沒定義就被呼叫
// =====================================================================

// ===== 啟動 =====
// 網址帶 #weather 或 #settings 時，直接打開那一頁
if (location.hash === "#settings" || location.hash === "#weather") showView(location.hash.slice(1));
// 先畫上次記住的數據，打開 App 的瞬間就有畫面
try {
  for (const id of JSON.parse(localStorage.getItem("deviceIds") || "[]")) {
    devices[id] = {
      info: JSON.parse(localStorage.getItem("devInfo:" + id) || "null"),
      latest: JSON.parse(localStorage.getItem("lastLatest:" + id) || "null"),
    };
  }
  if (Object.keys(devices).length) renderAll();
} catch {}
loadDevices();
setInterval(renderAll, 15000);
setInterval(loadDevices, 5 * 60 * 1000);
addEventListener("online", loadDevices);
// 從背景回到 App（iPhone 會在背景把連線切掉）→ 全部重新連線
function wakeUp() {
  if (document.visibilityState !== "visible") return;
  $("hello").textContent = greeting(); $("today").textContent = todayText();
  for (const id of Object.keys(devices)) if (devices[id].es) listen(id);
  loadDevices();
}
document.addEventListener("visibilitychange", wakeUp);
addEventListener("pageshow", (e) => { if (e.persisted) wakeUp(); });
addEventListener("offline", renderAll);
refresh().catch(() => {}).finally(renderAdmin);
if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
refreshNotify();
