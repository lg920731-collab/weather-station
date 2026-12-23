// =====================================================================
//  Service Worker：讓網站可以「加入主畫面」當 App 用，沒網路時也能打開
//  改了網頁或圖示後，把 CACHE 的版本號 +1，並把 index.html／device.html 裡 ?v= 也改成同一個數字
// =====================================================================
const CACHE = "weather-app-v42";

// App 外殼：打開 App 一定需要的檔案
const SHELL = [
  "./",
  "./index.html",
  "./device.html",
  "./manifest.json",
  "./icon-192.png?v=3",
  "./icon-512.png?v=3",
  "./apple-touch-icon.png?v=3",
  "./app.css?v=42",
  "./app.js?v=42",
  "./home.js?v=42",
  "./weather.js?v=42",
  "./map.js?v=42",
  "./boot.js?v=42",
  "./vendor/chart.umd.js?v=42",
  "./ios.css?v=42",
];
// 圖表函式庫在外部網站：盡量存，存不到也不影響安裝
const EXTRA = ["https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.js"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(SHELL).then(() => Promise.allSettled(EXTRA.map((u) => c.add(u)))))
      .then(() => self.skipWaiting())
  );
});

// 清掉舊版本的快取
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);

  // Firebase 即時數據、AI Worker：一律走網路，不快取（數據要是最新的）
  const sameSite = url.origin === self.location.origin;
  const isCDN = url.hostname === "cdn.jsdelivr.net";
  if (!sameSite && !isCDN) return;

  // 網頁本身：先試網路（拿到最新版），沒網路才用快取
  // device.html?id=xxx 不管 id 是什麼，都是同一個檔案，所以存的時候去掉 ?id=
  if (req.mode === "navigate") {
    const page = new URL(url.pathname, url.origin).href;
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE).then((c) => c.put(page, copy));
          }
          return res;
        })
        .catch(() => caches.match(page).then((hit) => hit || caches.match("./index.html")))
    );
    return;
  }

  // 圖示、Chart.js：先用快取（快），沒有才下載
  event.respondWith(
    caches.match(req).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy));
      }
      return res;
    }))
  );
});

// ===== App 通知（Web Push）=====
// Worker 送來的推播 → 跳出通知
self.addEventListener("push", (event) => {
  let msg = {};
  try { msg = event.data ? event.data.json() : {}; } catch { msg = { body: event.data && event.data.text() }; }
  event.waitUntil(self.registration.showNotification(msg.title || "環境監測站", {
    body: msg.body || "",
    icon: "icon-192.png?v=3",
    badge: "icon-192.png?v=3",
    tag: msg.tag || undefined,          // 同一台裝置的新通知會取代舊的，不會一直疊
    renotify: !!msg.tag,
    data: { url: msg.url || "./" },
  }));
});

// 點通知 → 打開那台裝置的頁面（App 已經開著就切過去）
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url || "./", self.location.href).href;
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const w of wins) {
      if ("focus" in w) { await w.focus(); if ("navigate" in w) return w.navigate(url); return; }
    }
    return self.clients.openWindow(url);
  })());
});
