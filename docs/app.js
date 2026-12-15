// =====================================================================
//  環境監測站：共用小工具（首頁、裝置頁都用這份）
//  - 深淺色主題、舒適度圖、白話的環境判斷、提示訊息、底部面板
// =====================================================================

// 主題：auto（看時間）/ light / dark / sky（天藍），存在這台手機
const Theme = {
  get() { try { return localStorage.getItem("theme") || "auto"; } catch { return "auto"; } },
  set(v) {
    try { localStorage.setItem("theme", v); } catch {}
    Theme.apply();
  },
  // 「自動」＝看時間：晚上 6 點到早上 6 點用深色，其他時間淺色（不看手機系統設定）
  isNight() { const h = new Date().getHours(); return h >= 18 || h < 6; },
  apply() {
    const v = Theme.get();
    const dark = v === "dark" || (v === "auto" && Theme.isNight());
    const now = dark ? "dark" : "light";
    if (document.documentElement.dataset.theme !== now) document.documentElement.setAttribute("data-theme", now);
    // 「天藍」是淺色的一種：整個 App 換成淡天藍底（樣式在 ios.css）
    if (v === "sky") document.documentElement.setAttribute("data-skin", "sky");
    else document.documentElement.removeAttribute("data-skin");
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#0d1823" : "#eef2f6");
  },
};
Theme.apply();
setInterval(() => Theme.get() === "auto" && Theme.apply(), 60 * 1000);   // 開著 App 跨過 6 點也會自己換
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && Theme.apply());

// 警戒範圍：要和 ESP8266 main.cpp、Worker 一致
const LIMITS = { temp: { min: 20, max: 30 }, humi: { min: 40, max: 60 } };
const OFFLINE_AFTER_MS = 3 * 60 * 1000;

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtNum = (v, d = 1) => (typeof v === "number" && isFinite(v) ? v.toFixed(d) : "--");

function timeAgo(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return "剛剛";
  const m = Math.round(s / 60); if (m < 60) return m + " 分鐘前";
  const h = Math.round(m / 60); if (h < 24) return h + " 小時前";
  return Math.round(h / 24) + " 天前";
}

// 把數字翻成一句人話：「有點潮濕」＋ 一個建議
function verdictOf(l, { online = true } = {}) {
  if (!l || typeof l.temp !== "number") return { tone: "off", title: "還沒有資料", tip: "裝置連上網路後，一分鐘內就會出現數據。" };
  if (!online) return { tone: "off", title: "裝置離線", tip: "最後一筆是 " + timeAgo(Date.now() - l.t) + "。檢查電源或 Wi-Fi。" };
  const { temp, humi, lux } = l;
  const issues = [];
  if (humi > 70) issues.push({ tone: "damp", t: "太潮濕了", tip: "開除濕機或冷氣除濕，衣服和牆面容易發霉。" });
  else if (humi > LIMITS.humi.max) issues.push({ tone: "damp", t: "有點潮濕", tip: "可以開除濕機，或開窗讓空氣流通。" });
  else if (humi < LIMITS.humi.min) issues.push({ tone: "dry", t: "有點乾燥", tip: "記得多喝水，可以開加濕器。" });
  if (temp > LIMITS.temp.max) issues.push({ tone: "heat", t: "偏熱", tip: "開電扇或冷氣，多補充水分。" });
  else if (temp < LIMITS.temp.min) issues.push({ tone: "cold", t: "偏涼", tip: "加件衣服，注意保暖。" });
  if (issues.length) return { tone: issues[0].tone, title: issues.map((i) => i.t).join("又"), tip: issues[0].tip, bad: true };
  const h = new Date().getHours();
  if (typeof lux === "number" && lux < 50 && h >= 7 && h < 22) return { tone: "ok", title: "舒適", tip: "溫濕度剛好，不過光線有點暗，看書記得開燈。" };
  return { tone: "ok", title: "舒適", tip: "溫度和濕度都剛剛好。" };
}

function signalText(rssi) {
  if (typeof rssi !== "number") return "";
  return rssi >= -60 ? "訊號很好" : rssi >= -70 ? "訊號良好" : rssi >= -80 ? "訊號普通" : "訊號微弱";
}

// 板子的 Wi-Fi 狀態：離線時只能說「上次連的是哪個」，不能說現在有連上
function netText(latest) {
  if (!latest?.ssid) return "";
  const age = typeof latest.t === "number" ? Date.now() - latest.t : Infinity;
  return age > OFFLINE_AFTER_MS
    ? `📶 上次連 ${latest.ssid}（${timeAgo(age)}）`
    : `📶 ${latest.ssid}，${signalText(latest.rssi)}`;
}

// 舒適度圖：橫軸溫度、縱軸濕度，綠色框是舒適範圍，點是現在
//   large = 裝置頁的大圖（有刻度和文字）
function comfortSVG(temp, humi, { large = false, tone = "ok" } = {}) {
  // 只畫有意義的範圍，舒適區才看得清楚
  const T0 = 12, T1 = 38, H0 = 20, H1 = 95;
  const W = large ? 320 : 120, H = large ? 220 : 88;
  const pad = large ? { l: 34, r: 12, t: 12, b: 28 } : { l: 12, r: 12, t: 12, b: 12 };
  const x = (t) => pad.l + ((Math.min(T1, Math.max(T0, t)) - T0) / (T1 - T0)) * (W - pad.l - pad.r);
  const y = (h) => pad.t + (1 - (Math.min(H1, Math.max(H0, h)) - H0) / (H1 - H0)) * (H - pad.t - pad.b);
  const zx = x(LIMITS.temp.min), zw = x(LIMITS.temp.max) - zx;
  const zy = y(LIMITS.humi.max), zh = y(LIMITS.humi.min) - zy;
  const has = typeof temp === "number" && typeof humi === "number";
  const dotColor = `var(--${tone === "ok" ? "comfort" : tone === "heat" ? "heat" : tone === "dry" ? "lux" : tone === "off" ? "muted" : "damp"})`;
  const label = has ? `舒適度圖：溫度 ${temp}°C、濕度 ${humi}%，${tone === "ok" ? "在" : "不在"}舒適範圍內` : "舒適度圖：沒有資料";
  let s = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${label}">`;
  s += `<rect x="0" y="0" width="${W}" height="${H}" rx="${large ? 16 : 12}" fill="var(--sunken)"/>`;
  s += `<rect x="${zx}" y="${zy}" width="${zw}" height="${zh}" rx="${large ? 8 : 5}" fill="var(--comfort)" fill-opacity=".14" stroke="var(--comfort)" stroke-opacity=".6" stroke-dasharray="${large ? "4 3" : "3 2"}"/>`;
  if (large) {
    s += `<text x="${zx + zw / 2}" y="${zy + zh / 2 + 4}" text-anchor="middle" font-size="12" fill="var(--comfort)" font-weight="600">舒適</text>`;
    for (const t of [15, 20, 25, 30, 35]) s += `<text x="${x(t)}" y="${H - 9}" text-anchor="middle" font-size="11" fill="var(--muted)">${t}°</text>`;
    for (const h of [30, 40, 60, 80]) s += `<text x="${pad.l - 7}" y="${y(h) + 4}" text-anchor="end" font-size="11" fill="var(--muted)">${h}%</text>`;
  } else {
    // 四個邊寫上方向，小圖也看得懂：往右＝熱、往上＝濕
    const f = `font-size="8.5" fill="var(--muted)"`;
    s += `<text x="${W / 2}" y="9" text-anchor="middle" ${f}>濕</text>`;
    s += `<text x="${W / 2}" y="${H - 3}" text-anchor="middle" ${f}>乾</text>`;
    s += `<text x="5" y="${H / 2 + 3}" text-anchor="middle" ${f}>冷</text>`;
    s += `<text x="${W - 5}" y="${H / 2 + 3}" text-anchor="middle" ${f}>熱</text>`;
  }
  if (has) {
    const cx = x(temp), cy = y(humi), r = large ? 8 : 5;
    s += `<circle cx="${cx}" cy="${cy}" r="${r * 2.2}" fill="${dotColor}" fill-opacity=".2"/>`;
    s += `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${dotColor}" stroke="var(--surface)" stroke-width="2"/>`;
  }
  return s + "</svg>";
}

// 提示訊息
function toast(text, ms = 2600) {
  let el = document.getElementById("toast");
  if (!el) { el = document.createElement("div"); el.id = "toast"; el.className = "toast"; el.setAttribute("role", "status"); document.body.appendChild(el); }
  el.textContent = text;
  el.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.remove("show"), ms);
}

// 底部面板：Sheet.open("sheetId") / Sheet.close()
const Sheet = {
  open(id) {
    Sheet.close(true);
    let back = document.getElementById("sheetBack");
    if (!back) {
      back = document.createElement("div"); back.id = "sheetBack"; back.className = "sheet-back";
      back.addEventListener("click", () => Sheet.close());
      document.body.appendChild(back);
    }
    const el = document.getElementById(id);
    el.classList.add("open");
    document.body.classList.add("sheet-open");
    setTimeout(() => el.querySelector("input:not([type=hidden]), select, button")?.focus({ preventScroll: true }), 300);
  },
  close(quiet) {
    document.querySelectorAll(".sheet.open").forEach((s) => s.classList.remove("open"));
    if (!quiet) document.body.classList.remove("sheet-open");
  },
};
addEventListener("keydown", (e) => { if (e.key === "Escape") Sheet.close(); });

// 自己做的確認視窗（取代 confirm()，比較好看，也不會卡住瀏覽器）
function askConfirm({ title, text, ok = "確定", danger = false }) {
  return new Promise((resolve) => {
    let el = document.getElementById("confirmSheet");
    if (!el) {
      el = document.createElement("div"); el.id = "confirmSheet"; el.className = "sheet"; el.setAttribute("role", "dialog");
      document.body.appendChild(el);
    }
    el.innerHTML = `<h2>${esc(title)}</h2><p class="lead">${esc(text)}</p>
      <div style="display:grid; gap:10px"><button class="btn ${danger ? "danger" : ""}" data-v="1">${esc(ok)}</button>
      <button class="btn soft" data-v="0">取消</button></div>`;
    const done = (v) => { Sheet.close(); el.onclick = null; document.getElementById("sheetBack").onclick = null; resolve(v); };
    el.onclick = (e) => { const b = e.target.closest("button[data-v]"); if (b) done(b.dataset.v === "1"); };
    Sheet.open("confirmSheet");
    document.getElementById("sheetBack").onclick = () => done(false);
  });
}

function greeting() {
  const h = new Date().getHours();
  return h < 5 ? "夜深了" : h < 11 ? "早安" : h < 14 ? "午安" : h < 18 ? "下午好" : "晚安";
}

function todayText() {
  return new Date().toLocaleDateString("zh-TW", { month: "long", day: "numeric", weekday: "long" });
}

// =====================================================================
//  室外天氣（Worker 從氣象署拿資料）
// =====================================================================
const WORKER_URL = "https://weather-ai.lg920731.workers.dev";

// 手機目前位置（只在裝置連的是手機熱點時才會問）
function phonePosition() {
  return new Promise((resolve) => {
    if (!("geolocation" in navigator)) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      (p) => resolve({ lat: p.coords.latitude, lon: p.coords.longitude }),
      () => resolve(null),
      { enableHighAccuracy: false, timeout: 8000, maximumAge: 10 * 60 * 1000 },
    );
  });
}

// 拿某台裝置所在地的室外天氣；10 分鐘內重複呼叫會用記住的結果
async function fetchOutdoor(device, { force = false } = {}) {
  const key = "outdoor:" + device;
  if (!force) {
    try {
      const c = JSON.parse(sessionStorage.getItem(key) || "null");
      if (c && Date.now() - c.at < 10 * 60 * 1000) return c.data;
    } catch {}
  }
  const get = async (extra = "") => {
    const res = await fetch(`${WORKER_URL}/outdoor?device=${encodeURIComponent(device)}${extra}`);
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || "HTTP " + res.status);
    return d;
  };
  let data = await get();
  // 裝置連的是手機熱點 → 裝置就在手機旁邊，用手機的 GPS 找鄉鎮
  if (String(data.place?.source || "").startsWith("mobile")) {
    const pos = await phonePosition();
    if (pos) data = await get(`&lat=${pos.lat.toFixed(4)}&lon=${pos.lon.toFixed(4)}`);
  }
  try { sessionStorage.setItem(key, JSON.stringify({ at: Date.now(), data })); } catch {}
  return data;
}

function wxIcon(text = "", t = Date.now()) {
  const h = new Date(t).getHours(), night = h < 6 || h >= 18;
  if (/雷/.test(text)) return "⛈️";
  if (/雪/.test(text)) return "🌨️";
  if (/雨/.test(text)) return "🌧️";
  if (/霧/.test(text)) return "🌫️";
  if (/陰/.test(text)) return "☁️";
  if (/多雲/.test(text)) return night ? "☁️" : "⛅";
  if (/晴/.test(text)) return night ? "🌙" : "☀️";
  return "🌡️";
}

function placeText(p) {
  if (!p) return "";
  const where = `${p.county || ""}${p.town || ""}`;
  return p.source === "mobile" ? `${where}（跟著手機）` : p.source === "mobile-fallback" ? `${where}（手機沒開定位，用預設位置）` : where;
}

const hourText = (t) => {
  const d = new Date(t), h = d.getHours();
  const today = new Date().toDateString() === d.toDateString();
  return `${today ? "" : "明天"}${h === 0 ? "半夜 12" : h < 12 ? "早上 " + h : h === 12 ? "中午 12" : h < 18 ? "下午 " + (h - 12) : "晚上 " + (h - 12)} 點`;
};

// 室內 + 室外 → 一句該怎麼做（個人化建議的重點）
function combinedAdvice(indoor, out) {
  const o = out?.obs, rain = out?.rainSoon;
  if (!indoor || typeof indoor.temp !== "number" || !o || o.temp === null) return null;
  const raining = /雨/.test(o.weather || "") || (o.rain ?? 0) > 0;
  const soon = rain ? `${hourText(rain.t)}降雨機率 ${rain.pop}%` : "";
  const humidIn = indoor.humi > LIMITS.humi.max, hotIn = indoor.temp > LIMITS.temp.max, coldIn = indoor.temp < LIMITS.temp.min;
  if (raining || (o.humi ?? 0) >= 90) {
    if (humidIn) return { tone: "damp", text: `外面${raining ? "在下雨" : "很潮濕"}（濕度 ${o.humi ?? "--"}%），開窗只會更濕，關窗開除濕機比較好。` };
    return { tone: "damp", text: `外面${raining ? "在下雨" : "很潮濕"}，先別開窗。${soon ? soon + "。" : ""}` };
  }
  if (humidIn && o.humi !== null && o.humi < indoor.humi - 10 && !rain) return { tone: "ok", text: `外面比較乾（${o.humi}%），開窗通風 30 分鐘，室內濕度就會降下來。` };
  if (hotIn && o.temp < indoor.temp - 3) return { tone: "ok", text: `外面比室內涼 ${(indoor.temp - o.temp).toFixed(0)} 度，開窗就能降溫，不用開冷氣。` };
  if (coldIn && o.temp < indoor.temp) return { tone: "cold", text: `外面更冷（${o.temp}°C），窗戶關好，出門多穿一件。` };
  if (rain) return { tone: "damp", text: `${soon}，出門記得帶傘。` };
  return { tone: "ok", text: `室外 ${o.temp}°C，跟室內差 ${Math.abs(indoor.temp - o.temp).toFixed(0)} 度，${Math.abs(indoor.temp - o.temp) >= 6 ? "進出注意溫差。" : "出門穿得跟在家差不多就好。"}` };
}

// 「你現在的位置」：用這支手機／電腦的定位查天氣
async function fetchHereOutdoor({ force = false, ask = false } = {}) {
  const key = "outdoor:me";
  if (!force) {
    try { const c = JSON.parse(sessionStorage.getItem(key) || "null"); if (c && Date.now() - c.at < 10 * 60 * 1000) return c.data; } catch {}
  }
  // 沒問過定位權限時，只有使用者按按鈕（ask）才去問，不會一打開就跳視窗
  if (!ask && navigator.permissions) {
    try { if ((await navigator.permissions.query({ name: "geolocation" })).state !== "granted") return null; } catch {}
  }
  const pos = await phonePosition();
  if (!pos) return null;
  const res = await fetch(`${WORKER_URL}/outdoor?lat=${pos.lat.toFixed(4)}&lon=${pos.lon.toFixed(4)}`);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || "HTTP " + res.status);
  try { sessionStorage.setItem(key, JSON.stringify({ at: Date.now(), data })); } catch {}
  return data;
}

// ===== 穿搭小人：依室外天氣換衣服、拿傘 =====
// 回傳 { html, text }：html 是一段 SVG 場景（含動畫），text 是一句建議
function outfitScene(out) {
  const o = out?.obs, fc = out?.forecast || [];
  const soonPts = fc.slice(0, 4);
  const temps = [o?.temp, ...soonPts.map((p) => p.temp)].filter((v) => typeof v === "number");
  if (!temps.length) return null;
  const lo = Math.min(...temps), hi = Math.max(...temps);
  const sky = o?.weather || fc[0]?.wx || "";
  const raining = /雨/.test(o?.weather || "") || (o?.rain ?? 0) > 0;
  const rainSoon = !raining && (out.rainSoon || soonPts.some((p) => (p.pop ?? 0) >= 50));
  const h = new Date().getHours(), night = h < 6 || h >= 18;
  const sunny = !night && /晴/.test(sky) && !raining;

  // 穿什麼
  let wear, feel;
  if (lo < 15)      { wear = "coat";   feel = `今天很冷（最低 ${Math.round(lo)}°），穿羽絨外套、圍圍巾`; }
  else if (lo < 19) { wear = "hoodie"; feel = `偏涼（${Math.round(lo)}～${Math.round(hi)}°），穿厚一點的長袖或帽 T`; }
  else if (lo < 22) { wear = "long";   feel = `有點涼（${Math.round(lo)}～${Math.round(hi)}°），短袖外面加一件薄外套`; }
  else if (hi < 28) { wear = "tee";    feel = `溫度舒服（${Math.round(lo)}～${Math.round(hi)}°），短袖加長褲剛好`; }
  else              { wear = "hot";    feel = `很熱（最高 ${Math.round(hi)}°），短袖短褲${sunny ? "，戴帽子、墨鏡防曬" : ""}`; }
  const umb = raining ? "，外面在下雨，記得撐傘" :
    rainSoon ? `，現在沒下雨，但${out.rainSoon ? hourText(out.rainSoon.t) : "等一下"}可能會下，帶把傘` : "";

  // ---- 主角線稿（Gemini 繪製）：依穿搭和雨傘挑一張 ----
  const umbState = raining ? "open" : rainSoon ? "closed" : "";
  // 5 種穿搭 × 3 種雨傘狀態 = 15 張圖，檔名像 cat-tee-open.webp（沿用舊檔名，不用改其他程式）
  const pick = umbState ? `${wear}-${umbState}` : wear;
  const kid = `<img class="o-cat" src="img/cat-${pick}.webp?v=2" alt="" width="99" height="150" decoding="async">`;

  // 背景
  const drops = raining ? Array.from({ length: 14 }, (_, i) =>
    `<line class="o-drop" x1="${(i * 41) % 330 + 6}" y1="-10" x2="${(i * 41) % 330 + 3}" y2="-2" style="animation-delay:${(i * 0.17) % 1.2}s"/>`).join("") : "";
  const bg = night
    ? `<circle cx="34" cy="24" r="12" fill="#FFF3B0"/><circle cx="40" cy="20" r="11" fill="var(--sc-sky1)"/>
       <circle class="o-star" cx="96" cy="14" r="1.6" fill="#fff"/><circle class="o-star" cx="150" cy="34" r="1.3" fill="#fff" style="animation-delay:.8s"/><circle class="o-star" cx="250" cy="12" r="1.2" fill="#fff" style="animation-delay:1.6s"/>`
    : sunny ? `<g class="o-sun"><circle cx="32" cy="26" r="12" fill="#FFD166"/>${[0, 45, 90, 135, 180, 225, 270, 315].map((a) => `<rect x="30.5" y="3" width="3" height="7" rx="1.5" fill="#FFD166" transform="rotate(${a} 32 26)"/>`).join("")}</g>` : "";
  const cloudShape = (x, y, s, c) => `<g transform="translate(${x} ${y}) scale(${s})"><ellipse cx="20" cy="14" rx="20" ry="10" fill="${c}"/><circle cx="14" cy="8" r="9" fill="${c}"/><circle cx="26" cy="6" r="11" fill="${c}"/></g>`;
  const clouds = /雲|陰|雨/.test(sky) || raining
    ? `<g class="o-cloud">${cloudShape(80, 4, .9, raining ? "#C9D1E3" : "#fff")}</g><g class="o-cloud o-cloud2">${cloudShape(160, 16, .65, raining ? "#B8C2D9" : "#F4F7FF")}</g>` : "";
  const tuft = (x) => `<path d="M${x} 150l3-9l2 9M${x + 6} 150l2-6l2 6" stroke="var(--sc-grass)" stroke-width="2" fill="none" stroke-linecap="round"/>`;
  const grass = `<g class="o-grass">${[20, 95, 150, 230, 300, 360, 435, 490, 570, 640].map(tuft).join("")}</g>`;
  const mood = raining ? "rain" : night ? "night" : sunny ? "sun" : "cloud";

  const tip = feel + umb + "。";
  const html = `<div class="scene scene-${mood}">
    <p class="scene-say">${esc(tip)}</p>
    <svg class="scene-bg" aria-hidden="true" viewBox="0 0 340 150" preserveAspectRatio="xMidYMid slice">${bg}${clouds}${grass}<g stroke="#9DB4FF" stroke-width="1.6" stroke-linecap="round">${drops}</g></svg>
    <div class="scene-kid" aria-hidden="true"><span class="o-shadow"></span>${kid}</div>
  </div>`;
  return { html, kid: `<div class="scene-kid" aria-hidden="true"><span class="o-shadow"></span>${kid}</div>`, text: tip, cat: `img/cat-${pick}.webp?v=2`, mood, raining, rainSoon, lo, hi };
}

// 外出指數 0～100：溫度離舒適區越遠、越可能下雨、越潮濕，分數越低
function outingIndex(out) {
  const o = out?.obs, fc = (out?.forecast || []).slice(0, 4);
  if (!o && !fc.length) return null;
  const t = o?.temp ?? fc[0]?.temp, humi = o?.humi ?? fc[0]?.humi;
  const pop = Math.max(0, ...fc.map((p) => p.pop ?? 0));
  const raining = /雨/.test(o?.weather || "") || (o?.rain ?? 0) > 0;
  let score = 100;
  if (typeof t === "number") score -= Math.max(0, Math.abs(t - 23) - 3) * 5;
  score -= pop * 0.5;
  if (typeof humi === "number" && humi > 80) score -= (humi - 80) * 0.8;
  if (raining) score -= 35;
  score = Math.round(Math.max(0, Math.min(100, score)));
  const label = score >= 75 ? "很適合出門" : score >= 50 ? "出門沒問題" : score >= 30 ? "外出要準備一下" : "今天少出門比較好";
  return { score, label, pop };
}

// 讓手機最上面（狀態列）的顏色跟著頁面背景，不會出現一條不同色的分層
function syncStatusBar() {
  const meta = document.querySelector('meta[name="theme-color"]'); if (!meta) return;
  const v = getComputedStyle(document.body).getPropertyValue("--lw-a").trim()
    || getComputedStyle(document.body).backgroundColor;
  if (v) meta.setAttribute("content", v);
}
document.addEventListener("DOMContentLoaded", () => {
  syncStatusBar();
  new MutationObserver(syncStatusBar).observe(document.body, { attributes: true, attributeFilter: ["data-sky", "class"] });
  new MutationObserver(syncStatusBar).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
});
