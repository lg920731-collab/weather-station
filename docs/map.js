// =====================================================================
//  全台分布地圖：氣象署測站資料 → 內插成色塊，疊在 Leaflet 地圖上（氣溫／雨量）
// =====================================================================

// ===== 全台分布地圖：氣象署測站資料 → 內插成色塊，疊在地圖上 =====
const TW_LAYERS = {
  temp: { title: "氣溫 °C", alpha: 0.66, radius: 0.22,
    stops: [[0, "#5B4BC4"], [10, "#3FA0E0"], [15, "#6FD0C0"], [20, "#F3D24C"], [25, "#F4A23C"], [30, "#E85A33"], [35, "#8E1B1B"]],
    labels: [35, 30, 25, 20, 15, 10] },
  rain: { title: "雨量 mm/時", alpha: 0.85, radius: 0.1, min: 0.5,
    stops: [[0.5, "#8EC5FF"], [2, "#3E8EF0"], [5, "#7A5CFF"], [10, "#C24FD6"], [20, "#F2CF3C"], [40, "#FFF7A8"]],
    labels: [40, 20, 10, 5, 2, 0.5] },
};
let twMap = null, twOverlay = null, twBaseLayer = null, twLabelLayer = null, twLayer = "temp";
const twData = {};
function loadLeaflet() {
  if (window.L) return Promise.resolve();
  return new Promise((ok, fail) => {
    const css = document.createElement("link"); css.rel = "stylesheet";
    css.href = "https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.css"; document.head.appendChild(css);
    const js = document.createElement("script"); js.src = "https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.js";
    js.onload = () => ok(); js.onerror = () => fail(new Error("地圖元件載入失敗，檢查網路")); document.head.appendChild(js);
  });
}
const hexRGB = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
function colorAt(stops, v) {
  if (v <= stops[0][0]) return hexRGB(stops[0][1]);
  for (let i = 1; i < stops.length; i++) if (v <= stops[i][0]) {
    const [a, ca] = stops[i - 1], [b, cb] = stops[i], t = (v - a) / (b - a), A = hexRGB(ca), B = hexRGB(cb);
    return A.map((x, k) => Math.round(x + (B[k] - x) * t));
  }
  return hexRGB(stops[stops.length - 1][1]);
}
// 反距離加權內插：每一格用附近測站的值，越近的站影響越大
//   範圍涵蓋本島、澎湖、金門、馬祖；測站先分到格子裡，只找附近的站，手機才算得快
function twImage(points, cfg) {
  const S = 21.5, N = 26.6, W = 117.9, E = 122.4, step = 0.02;
  const cols = Math.round((E - W) / step), rows = 260;
  const merc = (lat) => Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360));
  const y0 = merc(N), y1 = merc(S);
  const R = cfg.radius, r2max = R * R, B = Math.max(R, 0.1);
  const bins = new Map(), key = (a, b) => a * 10000 + b;
  for (const p of points) {
    const k = key(Math.floor(p[0] / B), Math.floor(p[1] / B));
    (bins.get(k) || bins.set(k, []).get(k)).push(p);
  }
  const cv = document.createElement("canvas"); cv.width = cols; cv.height = rows;
  const ctx = cv.getContext("2d"), img = ctx.createImageData(cols, rows);
  for (let j = 0; j < rows; j++) {
    const lat = (2 * Math.atan(Math.exp(y0 + (y1 - y0) * (j + 0.5) / rows)) - Math.PI / 2) * 180 / Math.PI;
    const bl = Math.floor(lat / B);
    for (let i = 0; i < cols; i++) {
      const lon = W + (E - W) * (i + 0.5) / cols, bo = Math.floor(lon / B);
      let sw = 0, sv = 0, near = 1e9;
      for (let a = bl - 1; a <= bl + 1; a++) for (let b = bo - 1; b <= bo + 1; b++) {
        const list = bins.get(key(a, b)); if (!list) continue;
        for (const p of list) {
          const dy = p[0] - lat, dx = (p[1] - lon) * 0.91, d2 = dx * dx + dy * dy;
          if (d2 > r2max) continue;
          if (d2 < near) near = d2;
          const w = 1 / (d2 + 0.0003); sw += w; sv += w * p[2];
        }
      }
      if (!sw) continue;
      const v = sv / sw;
      if (cfg.min !== undefined && v < cfg.min) continue;
      const k = (j * cols + i) * 4, c = colorAt(cfg.stops, v);
      const fade = Math.max(0, 1 - Math.sqrt(near) / R);   // 離測站越遠越淡，邊緣自然收掉
      img.data[k] = c[0]; img.data[k + 1] = c[1]; img.data[k + 2] = c[2];
      img.data[k + 3] = Math.round(255 * cfg.alpha * Math.min(1, fade * 2.2));
    }
  }
  ctx.putImageData(img, 0, 0);
  return { url: cv.toDataURL(), bounds: [[S, W], [N, E]] };
}
function twLegend(cfg) {
  const grad = `linear-gradient(${cfg.stops.slice().reverse().map(([, c]) => c).join(",")})`;
  $("twLegend").innerHTML = `<b>${cfg.title}</b><div class="tw-scale"><i class="tw-bar" style="background:${grad}"></i>${cfg.labels.map((l) => `<span>${l}</span>`).join("")}</div>`;
}
// 地形底圖（山脈陰影）＋自己放的中英文地名；深淺色各一套
const TW_PLACES = [
  ["臺北", "Taipei", 25.04, 121.56, 1], ["基隆", "Keelung", 25.13, 121.74, 2], ["桃園", "Taoyuan", 24.99, 121.30, 2],
  ["新竹", "Hsinchu", 24.80, 120.97], ["苗栗", "Miaoli", 24.56, 120.82, 2], ["臺中", "Taichung", 24.15, 120.67, 1],
  ["彰化", "Changhua", 24.08, 120.54, 2], ["南投", "Nantou", 23.91, 120.68, 2], ["雲林", "Yunlin", 23.71, 120.43, 2],
  ["嘉義", "Chiayi", 23.48, 120.45], ["臺南", "Tainan", 22.99, 120.21, 1], ["高雄", "Kaohsiung", 22.63, 120.30, 1],
  ["屏東", "Pingtung", 22.67, 120.49, 2], ["恆春", "Hengchun", 22.00, 120.74, 2], ["宜蘭", "Yilan", 24.75, 121.75],
  ["花蓮", "Hualien", 23.99, 121.60], ["臺東", "Taitung", 22.76, 121.14], ["澎湖", "Penghu", 23.57, 119.58],
  ["金門", "Kinmen", 24.44, 118.32], ["馬祖", "Matsu", 26.16, 119.95],
];
let twTerrain = null, twPlaces = null, twMe = null;
function applyTwBasemapTheme() {
  if (!twMap || !window.L) return;
  const dark = isDarkModeActive();
  $("twMap").classList.toggle("dark", dark);
  for (const l of [twBaseLayer, twTerrain, twLabelLayer]) if (l) l.remove();
  const esri = (svc) => `https://server.arcgisonline.com/ArcGIS/rest/services/${svc}/MapServer/tile/{z}/{y}/{x}`;
  // 淺色：地形底圖＋山脈陰影；深色：有海底地形的海洋底圖，再整體調暗，海面是深藍色
  twBaseLayer = L.tileLayer(esri(dark ? "Ocean/World_Ocean_Base" : "World_Terrain_Base"),
    // Esri 地形／海洋底圖只畫到縮放等級 9～10，再放大會變成「Map data not yet available」
    // → 只抓到它有資料的等級，更近的時候把那張圖放大來用
    { attribution: "底圖 © Esri・資料：中央氣象署", maxNativeZoom: dark ? 10 : 9, className: dark ? "tw-darkbase" : "" }).addTo(twMap);
  twTerrain = dark ? null : L.tileLayer(esri("Elevation/World_Hillshade"),
    { maxNativeZoom: 12, opacity: 0.35, className: "tw-hill" }).addTo(twMap);
  if (!twMap.getPane("labels")) {
    twMap.createPane("labels");
    twMap.getPane("labels").style.zIndex = 450;   // 地名在色塊上面
    twMap.getPane("labels").style.pointerEvents = "none";
  }
  if (!twPlaces) {
    twPlaces = L.layerGroup(TW_PLACES.map(([zh, en, lat, lon, rank]) => L.marker([lat, lon], {
      pane: "labels", interactive: false, keyboard: false,
      icon: L.divIcon({ className: "tw-place" + (rank === 1 ? " tw-major" : rank === 2 ? " minor" : ""), html: `<b>${zh}</b><span>${en}</span>`, iconSize: [90, 34], iconAnchor: [45, 17] }),
    }))).addTo(twMap);
  }
  twLabelLayer = null;
}
function twTitle(layer) {
  $("twTitle").innerHTML = `${layer === "rain"
    ? `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="#3E8EF0" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 15a4.5 4.5 0 0 1-.6-8.96A6 6 0 0 1 18 7.5a4 4 0 0 1-.5 7.5"/><path d="m8 18-1 2M12 18l-1 2M16 18l-1 2"/></svg>`
    : `<svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="#E85A33" stroke-width="2" stroke-linecap="round"><path d="M14 14.8V5a2 2 0 1 0-4 0v9.8a4 4 0 1 0 4 0Z"/><path d="M12 11v6"/></svg>`}
    <span><span class="tw-brand">環境監測站・</span>全台${layer === "rain" ? "雨量" : "氣溫"}分布</span>`;
}
function twFootHTML(d, layer) {
  const t = d.time ? new Date(d.time) : null;
  const hm = t ? t.toLocaleTimeString("zh-TW", { hour: "2-digit", minute: "2-digit", hour12: false }) : "";
  const fresh = t && Date.now() - t.getTime() < 90 * 60 * 1000;
  const wet = layer === "rain" ? d.points.filter((p) => p[2] >= 0.5).length : -1;
  const rain = wet >= 0 ? (wet ? `・${wet} 站有雨` : "・全台沒下雨") : "";
  return `<span class="tw-long">全台 ${d.points.length} 個${layer === "rain" ? "雨量站" : "觀測站"}${hm ? `・${hm} 觀測更新` : ""}${rain}<em>・資料來源：中央氣象署</em></span>
    <span class="tw-short">${d.points.length} 站${hm ? `・${hm} 更新` : ""}${rain}</span>
    <i class="tw-live ${fresh ? "ok" : ""}">${fresh ? "即時更新" : "資料較舊"}</i>`;
}
async function twShow(layer) {
  twLayer = layer;
  document.querySelectorAll("#twMap [data-layer]").forEach((b) => { const on = b.dataset.layer === layer; b.classList.toggle("on", on); b.setAttribute("aria-checked", String(on)); });
  const cfg = TW_LAYERS[layer];
  twLegend(cfg);
  twTitle(layer);
  $("twFoot").textContent = "讀取中…";
  try {
    if (!twData[layer] || Date.now() - twData[layer].at > 600000) {
      const res = await fetch(`${AI_URL}/map?layer=${layer}`);
      const d = await res.json(); if (!res.ok) throw new Error(d.error || "HTTP " + res.status);
      twData[layer] = { at: Date.now(), ...d };
    }
    if (twLayer !== layer) return;
    const d = twData[layer], pic = twImage(d.points, cfg);
    if (twOverlay) twOverlay.remove();
    twOverlay = L.imageOverlay(pic.url, pic.bounds, { interactive: false }).addTo(twMap);
    $("twFoot").innerHTML = twFootHTML(d, layer);
  } catch (err) { $("twFoot").textContent = "讀取失敗：" + err.message; }
}
async function openMap() {
  $("twMap").classList.remove("hidden");
  document.body.style.overflow = "hidden";
  try { await loadLeaflet(); } catch (err) { $("twFoot").textContent = err.message; return; }
  if (!twMap) {
    twMap = L.map("twMapCanvas", { zoomControl: false, minZoom: 6, maxZoom: 12, maxBounds: [[19.5, 116.5], [27.5, 125]], zoomSnap: 0.25 });
    twMap.fitBounds([[21.85, 119.9], [25.35, 122.05]], { padding: [20, 20] });   // 一打開就剛好看到整個台灣
    applyTwBasemapTheme();
    const zoomClass = () => $("twMap").classList.toggle("tw-zoomed-out", twMap.getZoom() < 7.9);   // 縮小時只顯示主要地名
    twMap.on("zoomend", zoomClass); zoomClass();
    twMap.on("click", (e) => {   // 點地圖：顯示最近的測站
      const d = twData[twLayer]; if (!d) return;
      let best = null, bd = 1e9;
      for (const p of d.points) { const dd = (p[0] - e.latlng.lat) ** 2 + (p[1] - e.latlng.lng) ** 2; if (dd < bd) { bd = dd; best = p; } }
      if (best) L.popup().setLatLng([best[0], best[1]]).setContent(`<b>${esc(best[3] || "")}</b><br>${best[2]}${twLayer === "rain" ? " mm" : " °C"}`).openOn(twMap);
    });
  } else {
    applyTwBasemapTheme();
    twMap.invalidateSize();
  }
  twShow(twLayer);
}
const TW_HOME = [[21.85, 119.9], [25.35, 122.05]];
function twNearest(lat, lon) {
  const d = twData[twLayer]; if (!d) return null;
  let best = null, bd = 1e9;
  for (const p of d.points) { const dd = (p[0] - lat) ** 2 + (p[1] - lon) ** 2; if (dd < bd) { bd = dd; best = p; } }
  return best;
}
$("twHome").onclick = () => twMap && twMap.flyToBounds(TW_HOME, { padding: [20, 20], duration: 0.6 });
$("twLocate").onclick = async () => {
  if (!twMap) return;
  const btn = $("twLocate"); btn.classList.add("busy");
  const pos = await phonePosition();
  btn.classList.remove("busy");
  if (!pos) { toast("拿不到位置，請允許這個網站使用定位"); return; }
  if (twMe) twMe.remove();
  twMe = L.marker([pos.lat, pos.lon], { icon: L.divIcon({ className: "tw-me", html: "<i></i>", iconSize: [22, 22], iconAnchor: [11, 11] }), keyboard: false }).addTo(twMap);
  twMap.flyTo([pos.lat, pos.lon], 9, { duration: 0.8 });
  const n = twNearest(pos.lat, pos.lon);
  if (n) twMe.bindPopup(`<b>我的位置</b><br>最近的測站：${esc(n[3] || "")} ${n[2]}${twLayer === "rain" ? " mm" : " °C"}`).openPopup();
};
setInterval(() => { if (twMap && !$("twMap").classList.contains("hidden")) { delete twData[twLayer]; twShow(twLayer); } }, 10 * 60 * 1000);
function closeMap() { $("twMap").classList.add("hidden"); document.body.style.overflow = ""; }
$("twClose").onclick = closeMap;
document.querySelectorAll("#twMap [data-layer]").forEach((b) => b.onclick = () => twShow(b.dataset.layer));
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("twMap").classList.contains("hidden")) closeMap(); });

async function renderDeviceWeather() {}   // 裝置所在地改成在搜尋裡切換，一次只看一個地區

var weatherAt = 0;
function loadWeather(force = false) {
  if (!force && Date.now() - weatherAt < 60000) return;
  weatherAt = Date.now();
  renderHere();
}
setInterval(() => { if (!$("view-weather").classList.contains("hidden")) loadWeather(true); }, 10 * 60 * 1000);
