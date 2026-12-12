// =====================================================================
//  環境監測站：共用小工具（首頁、裝置頁都用這份）
//  - 深淺色主題、舒適度圖、白話的環境判斷、提示訊息、底部面板
// =====================================================================

// 主題：auto（跟系統）/ light / dark，存在這台手機
const Theme = {
  get() { try { return localStorage.getItem("theme") || "auto"; } catch { return "auto"; } },
  set(v) {
    try { localStorage.setItem("theme", v); } catch {}
    Theme.apply();
  },
  apply() {
    const v = Theme.get();
    if (v === "auto") document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", v);
    const dark = v === "dark" || (v === "auto" && matchMedia("(prefers-color-scheme: dark)").matches);
    document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#0d1823" : "#eef2f6");
  },
};
Theme.apply();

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
  if (lo < 16)      { wear = "coat";  feel = `今天很冷（最低 ${Math.round(lo)}°），穿外套、圍圍巾`; }
  else if (lo < 22) { wear = "long";  feel = `有點涼（${Math.round(lo)}～${Math.round(hi)}°），穿長袖長褲`; }
  else if (hi < 28) { wear = "tee";   feel = `溫度舒服（${Math.round(lo)}～${Math.round(hi)}°），短袖加長褲剛好`; }
  else              { wear = "hot";   feel = `很熱（最高 ${Math.round(hi)}°），短袖短褲${sunny ? "，戴帽子防曬" : ""}`; }
  const umb = raining ? "，外面在下雨，記得撐傘" :
    rainSoon ? `，現在沒下雨，但${out.rainSoon ? hourText(out.rainSoon.t) : "等一下"}可能會下，帶把傘` : "";

  // ---- 側身走路的 Q 版小人（面向右邊）----
  const skin = "#FFD9BC", hair = "#5A3A2A", shoe = "#3A3550";
  const shirt = { coat: "#F2B544", long: "#7C9CFF", tee: "#5CC58F", hot: "#FF8E6E" }[wear];
  const shirtDark = { coat: "#D69A2C", long: "#6283E8", tee: "#45AB77", hot: "#E9775A" }[wear];
  const pants = "#4D6BB3", pantsDark = "#3E5899";
  const longSleeve = wear === "coat" || wear === "long";
  const longPants = wear !== "hot";

  // 一條手臂（肩膀在 58,74），往下長；back = 後面那隻顏色深一點
  const arm = (back) => {
    const c = back ? shirtDark : shirt, k = back ? "#F2C6A5" : skin;
    return longSleeve
      ? `<rect x="54" y="72" width="8" height="19" rx="4" fill="${c}"/><circle cx="58" cy="92" r="4" fill="${k}"/>`
      : `<rect x="54" y="72" width="8" height="8" rx="4" fill="${c}"/><rect x="55" y="77" width="6" height="13" rx="3" fill="${k}"/><circle cx="58" cy="91" r="3.8" fill="${k}"/>`;
  };
  // 一條腿（髖在 58,96）
  const leg = (back) => {
    const c = back ? pantsDark : pants, k = back ? "#F2C6A5" : skin;
    return (longPants
      ? `<rect x="54" y="94" width="9" height="18" rx="4.5" fill="${c}"/>`
      : `<rect x="53" y="94" width="10" height="7" rx="3.5" fill="${c}"/><rect x="55" y="99" width="6" height="13" rx="3" fill="${k}"/>`)
      + `<ellipse cx="61" cy="113" rx="7" ry="4" fill="${back ? "#2C2840" : shoe}"/>`;
  };
  const closedUmb = `<g class="o-umb"><path d="M58 92q-2 6 4 6" stroke="#5B5F73" stroke-width="2.2" fill="none" stroke-linecap="round"/>
      <line x1="62" y1="96" x2="77" y2="118" stroke="#5B5F73" stroke-width="1.8"/>
      <path d="M63 99l12 17l3.5-2.2l-10.5-17.5z" fill="#8F7CFF"/><path d="M65 101l8 12" stroke="#B3A6FF" stroke-width="1.6"/></g>`;
  const openUmb = `<g class="o-umb-open"><line x1="76" y1="81" x2="65" y2="10" stroke="#5B5F73" stroke-width="2"/>
      <path d="M26 20a38 20 0 0 1 76 -8q-6.6-3.2-12.4 1.8q-6-4-12.4 0.8q-6.2-4.6-12.6-0.2q-6.5-4.2-12.6 1.2q-6.6-3.6-12.6 2.4q-6.3-2.6-13.4 2z" fill="#8F7CFF"/>
      <circle cx="64" cy="0" r="2" fill="#5B5F73"/></g>`;
  // 前面那隻手：撐傘時往前舉，不擺動
  const frontArm = raining
    ? `<g transform="rotate(-70 58 74)">${arm(false)}</g>`
    : `<g class="o-armF">${arm(false)}${rainSoon ? closedUmb : ""}</g>`;
  const torso = wear === "coat"
    ? `<rect x="45" y="66" width="27" height="33" rx="11" fill="${shirt}"/><circle cx="67" cy="78" r="1.5" fill="#A8741C"/><circle cx="67" cy="87" r="1.5" fill="#A8741C"/>`
    : `<rect x="46" y="67" width="25" height="30" rx="10" fill="${shirt}"/>`;
  const backpack = `<rect x="35" y="70" width="14" height="22" rx="6" fill="#FFCF56"/><rect x="37" y="80" width="10" height="7" rx="3" fill="#F2B632"/>`;
  const scarf = wear === "coat"
    ? `<rect x="47" y="63" width="24" height="7" rx="3.5" fill="#EF5B5B"/><g class="o-scarf"><path d="M49 66q-9 2-14 8l3 3q6-5 13-6z" fill="#EF5B5B"/></g>` : "";
  const cap = wear === "hot" && sunny
    ? `<path d="M33 40C33 12 83 10 83 36z" fill="#FFB703"/><path d="M40 26q18-10 36 0" stroke="#F49D00" stroke-width="2" fill="none"/><path d="M78 35q12 0 15 4q-9 2-16 0z" fill="#FFB703"/>` : "";
  const head = `<g class="o-head">
      <circle cx="58" cy="44" r="25" fill="${skin}"/>
      <path d="M33 46c-2-18 9-29 26-29 13 0 22 7 24 16-7-3-14-3-20 1-3 5-1 11-6 15-6 1-10-1-14 2-3 2-5 4-10-5z" fill="${hair}"/>
      <path d="M58 18q2-9 9-8q-5 3-5 9z" fill="${hair}"/>
      <ellipse cx="45" cy="50" rx="4" ry="5" fill="#F7C3A0"/>
      <g class="o-eyes"><ellipse cx="72" cy="46" rx="3.2" ry="4.2" fill="#2B2D42"/><circle cx="73.3" cy="44.4" r="1.2" fill="#fff"/></g>
      <ellipse cx="72" cy="56" rx="4.5" ry="2.8" fill="#FF9AA2" opacity=".6"/>
      <path d="M73.5 56.5q2.6 2.6 5.2 0" stroke="#2B2D42" stroke-width="1.6" fill="none" stroke-linecap="round"/>
      ${cap}</g>`;
  const kid = `<g class="o-walk">
      ${raining ? openUmb : ""}
      <g class="o-armB">${arm(true)}</g>
      <g class="o-legB">${leg(true)}</g>
      <g class="o-legF">${leg(false)}</g>
      ${backpack}${torso}${scarf}${head}${frontArm}
    </g>`;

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
    <svg class="scene-kid" aria-hidden="true" viewBox="20 -10 100 130"><ellipse class="o-shadow" cx="60" cy="117" rx="20" ry="3.5" fill="rgba(0,0,0,.12)"/>${kid}</svg>
  </div>`;
  return { html, text: tip };
}
