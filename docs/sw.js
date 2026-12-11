// =====================================================================
//  Service Worker：讓網站可以「加入主畫面」當 App 用，沒網路時也能打開
//  改了網頁或圖示後，把 CACHE 的版本號 +1，手機就會更新
// =====================================================================
const CACHE = "weather-app-v3";

// App 外殼：打開 App 一定需要的檔案
const SHELL = [
  "./",
  "./index.html",
  "./device.html",
  "./manifest.json",
  "./icon-192.png",
  "./icon-512.png",
  "./apple-touch-icon.png",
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
