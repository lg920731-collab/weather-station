// =====================================================================
//  首頁：設定值、分頁切換、裝置卡片、管理員登入、新增／刪除裝置、Wi-Fi、通知、裝置位置、外觀
//  （和 app.js、weather.js、map.js 共用同一個全域範圍，載入順序：app.js → home.js → weather.js → map.js → boot.js）
// =====================================================================

// ===== 設定 =====
const DB_URL  = "https://weather-station-5099b-default-rtdb.asia-southeast1.firebasedatabase.app";
const API_KEY = "AIzaSyBVaHBzffFfpWjp3_iv_qIYCV6fLZ9iVV8";   // Firebase 網頁金鑰（公開的，安全性靠資料庫規則）
const AI_URL  = "https://weather-ai.lg920731.workers.dev";
const LEGACY_ID = "station-01";
const $ = (id) => document.getElementById(id);

function isDarkModeActive() {
  const th = document.documentElement.dataset.theme;
  if (th === "dark") return true;
  if (th === "light") return false;
  return matchMedia("(prefers-color-scheme: dark)").matches;
}

// ===== 分頁 =====
function showView(name) {
  for (const v of ["devices", "weather", "settings"]) $("view-" + v).classList.toggle("hidden", v !== name);
  document.querySelectorAll(".tabbar [data-view]").forEach((b) => {
    const on = b.dataset.view === name;
    b.classList.toggle("on", on);
    if (on) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
  });
  scrollTo(0, 0);
  if (location.hash !== "#" + name) history.replaceState(null, "", name === "devices" ? location.pathname : "#" + name);
  if (name === "weather") loadWeather();
}
document.querySelectorAll(".tabbar [data-view]").forEach((b) => b.addEventListener("click", () => showView(b.dataset.view)));

$("today").textContent = todayText();
$("hello").textContent = greeting();

// ===== 裝置列表 =====
const devices = {};      // id → { info, latest, es }

async function loadDevices() {
  let ids = [];
  try {
    const res = await fetch(`${DB_URL}/devices.json?shallow=true`);   // 只拿 ID，不下載歷史資料
    ids = Object.keys((await res.json()) || {});
  } catch {
    $("summary").textContent = navigator.onLine ? "連不上資料庫，稍後會自動再試。" : "手機沒有網路，下面是最後一次看到的數據。";
    return renderAll();
  }
  for (const id of Object.keys(devices)) if (!ids.includes(id)) { devices[id].es?.close(); delete devices[id]; }
  await Promise.all(ids.map(async (id) => {
    const info = await (await fetch(`${DB_URL}/devices/${id}/info.json`)).json().catch(() => null);
    devices[id] = devices[id] || {};
    devices[id].info = info;
    try { localStorage.setItem("devInfo:" + id, JSON.stringify(info)); } catch {}
    if (!devices[id].latest) {
      try { devices[id].latest = JSON.parse(localStorage.getItem("lastLatest:" + id) || "null"); } catch {}
    }
    if (!devices[id].es && "EventSource" in window) listen(id);
    else if (!devices[id].latest) devices[id].latest = await (await fetch(`${DB_URL}/devices/${id}/latest.json`)).json().catch(() => null);
  }));
  try { localStorage.setItem("deviceIds", JSON.stringify(ids)); } catch {}
  renderAll();
  if ($("aboutCount")) $("aboutCount").textContent = `${ids.length} 台`;   // 設定頁「關於」（電腦版）
  if (!$("view-weather").classList.contains("hidden")) renderDeviceWeather();
  if (isAdmin()) checkOldData();
}

// 每台裝置一條即時串流
function listen(id) {
  devices[id].es?.close();
  const es = new EventSource(`${DB_URL}/devices/${id}/latest.json`);
  devices[id].es = es;
  es.onerror = () => { if (es.readyState === EventSource.CLOSED) setTimeout(() => devices[id] && listen(id), 5000); };
  const save = () => { try { localStorage.setItem("lastLatest:" + id, JSON.stringify(devices[id].latest)); } catch {} };
  es.addEventListener("put", (e) => {
    const msg = JSON.parse(e.data), d = devices[id]; if (!d) return;
    d.latest = msg.path === "/" ? msg.data : { ...(d.latest || {}), [msg.path.slice(1)]: msg.data };
    save(); renderAll();
  });
  es.addEventListener("patch", (e) => {
    const d = devices[id]; if (!d) return;
    d.latest = { ...(d.latest || {}), ...JSON.parse(e.data).data };
    save(); renderAll();
  });
}

const sortedIds = () => Object.keys(devices).sort((a, b) => (devices[a].info?.createdAt || 0) - (devices[b].info?.createdAt || 0));
const isLive = (l) => !!(l?.t && Date.now() - l.t < OFFLINE_AFTER_MS);

function renderAll() {
  const ids = sortedIds();
  const box = $("devices");
  if (!ids.length) {
    box.innerHTML = `<div class="empty">還沒有任何裝置。<br>到「設定」登入管理員，就可以新增第一台。</div>`;
    $("summary").textContent = "";
    return;
  }
  const notes = [];
  let online = 0;
  box.innerHTML = ids.map((id) => {
    const { info = {}, latest } = devices[id];
    const live = isLive(latest);
    if (live) online++;
    const v = verdictOf(latest, { online: live });
    const name = info?.name || id;
    if (v.bad) notes.push(`${name}${v.title}`);
    if (!live && latest?.t) notes.push(`${name}離線了`);
    const sub = [info?.location, live && latest?.ssid ? `📶 ${latest.ssid}` : ""].filter(Boolean).join("，");
    const state = live ? `<span class="state live"><i></i>在線</span>`
      : latest?.t ? `<span class="state off"><i></i>${timeAgo(Date.now() - latest.t)}</span>`
      : `<span class="state"><i></i>等待資料</span>`;
    return `
      <a class="dev tone-${v.tone} ${v.bad ? "bad" : ""}" href="device.html?id=${encodeURIComponent(id)}">
        <div class="dev-top">
          <span class="dev-emoji" aria-hidden="true">${esc(info?.emoji || "📟")}</span>
          <div><div class="dev-name">${esc(name)}</div>${sub ? `<div class="dev-sub">${esc(sub)}</div>` : ""}</div>
          ${state}
          <button class="more" type="button" data-id="${esc(id)}" aria-label="${esc(name)} 的選項">⋯</button>
        </div>
        <div class="dev-mid">
          <div>
            <div class="big num">${fmtNum(latest?.temp, 1)}<small>°C</small></div>
            <div class="verdict">${esc(v.title)}</div>
            <div class="tip">${esc(v.tip)}</div>
          </div>
          <div class="comfort">${comfortSVG(latest?.temp, latest?.humi, { tone: v.tone })}</div>
        </div>
        <div class="dev-row">
          <span>濕度<b class="num">${fmtNum(latest?.humi, 0)}<small>%</small></b></span>
          <span>氣壓<b class="num">${fmtNum(latest?.pres, 0)}<small>hPa</small></b></span>
          <span>光照<b class="num">${fmtNum(latest?.lux, 0)}<small>lx</small></b></span>
          ${info?.simulated ? `<span class="sim">模擬裝置</span>` : ""}
        </div>
      </a>`;
  }).join("");

  // 頁首那句話：一眼知道整體狀況
  const all = ids.length;
  let line = online === all ? (all === 1 ? "裝置在線上。" : `${all} 台裝置都在線上。`) : `${all} 台裝置，${online} 台在線上。`;
  line += notes.length ? ` <b>${esc(notes.join("、"))}</b>，點進去看看。` : " 每個地方都很舒適。";
  if (!navigator.onLine) line = "手機沒有網路，下面是最後一次看到的數據。";
  $("summary").innerHTML = line;
}

// 卡片右上角「⋯」（管理員）
let actFor = null;
$("devices").addEventListener("click", (e) => {
  const b = e.target.closest(".more");
  if (!b) return;
  e.preventDefault();
  actFor = b.dataset.id;
  const info = devices[actFor]?.info || {};
  $("actTitle").textContent = info.name || actFor;
  $("actLead").textContent = `裝置 ID：${actFor}`;
  $("actWifi").classList.toggle("hidden", !!info.simulated);
  Sheet.open("actionSheet");
});
$("actOpen").addEventListener("click", () => { location.href = "device.html?id=" + encodeURIComponent(actFor); });
$("actWifi").addEventListener("click", () => openWifi(actFor));
$("actDelete").addEventListener("click", async () => {
  const id = actFor, name = devices[id]?.info?.name || id;
  const ok = await askConfirm({ title: `刪除「${name}」？`, text: "這台裝置的所有歷史資料和 Wi-Fi 清單都會一起刪除，無法復原。", ok: "刪除", danger: true });
  if (!ok) return;
  try {
    await dbWrite("DELETE", `/devices/${id}.json`);
    await dbWrite("DELETE", `/deviceWifi/${id}.json`).catch(() => {});
    devices[id]?.es?.close();
    delete devices[id];
    renderAll();
    toast(`已刪除「${name}」`);
  } catch (err) {
    toast("刪除失敗：" + err.message);
  }
});

// ===== 管理員登入（Firebase Authentication）=====
let session = null;   // { idToken, uid, email, exp, admin }
const isAdmin = () => !!session?.admin;

async function signIn(email, password) {
  const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${API_KEY}`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password, returnSecureToken: true }),
  });
  const d = await res.json();
  if (!res.ok) throw new Error(authError(d.error?.message));
  localStorage.setItem("adminRefresh", d.refreshToken);
  await startSession(d.idToken, d.localId, d.email, d.expiresIn);
}

async function refresh() {
  const t = localStorage.getItem("adminRefresh");
  if (!t) return false;
  const res = await fetch(`https://securetoken.googleapis.com/v1/token?key=${API_KEY}`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: "grant_type=refresh_token&refresh_token=" + encodeURIComponent(t),
  });
  const d = await res.json();
  if (!res.ok) { localStorage.removeItem("adminRefresh"); return false; }
  localStorage.setItem("adminRefresh", d.refresh_token);
  await startSession(d.id_token, d.user_id, null, d.expires_in);
  return true;
}

async function startSession(idToken, uid, email, expiresIn) {
  const admin = (await (await fetch(`${DB_URL}/admins/${uid}.json`)).json()) === true;
  let mail = email || session?.email;
  if (!mail) { try { mail = JSON.parse(atob(idToken.split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).email; } catch {} }
  session = { idToken, uid, email: mail, exp: Date.now() + (Number(expiresIn) - 60) * 1000, admin };
  document.body.classList.toggle("admin", admin);
  renderAdmin();
}

async function token() {
  if (!session || Date.now() > session.exp) { if (!(await refresh())) throw new Error("請重新登入"); }
  return session.idToken;
}

async function dbWrite(method, path, body) {
  const res = await fetch(`${DB_URL}${path}${path.includes("?") ? "&" : "?"}auth=${await token()}`, {
    method, headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const d = await res.json().catch(() => ({}));
    throw new Error(d.error === "Permission denied" ? "這個帳號沒有管理員權限" : d.error || "HTTP " + res.status);
  }
  return res.json().catch(() => null);
}

async function dbRead(path) {
  const res = await fetch(`${DB_URL}${path}?auth=${await token()}`);
  if (!res.ok) throw new Error(res.status === 401 ? "沒有權限讀取" : "HTTP " + res.status);
  return res.json();
}

function authError(code = "") {
  if (/INVALID_LOGIN_CREDENTIALS|INVALID_PASSWORD|EMAIL_NOT_FOUND/.test(code)) return "Email 或密碼不對。";
  if (/TOO_MANY_ATTEMPTS/.test(code)) return "嘗試太多次了，等幾分鐘再試。";
  return code || "登入失敗";
}

function renderAdmin() {
  const inn = !!session;
  $("loginRow").classList.toggle("hidden", inn);
  $("logoutRow").classList.toggle("hidden", !inn);
  $("addRow").classList.toggle("hidden", !isAdmin());
  $("whoami").textContent = session?.email || "";
  if (inn && !session.admin) {
    $("whoami").textContent = `${session.email || ""}（不是管理員：請在 Firebase 的 admins 底下加入 ${session.uid} = true）`;
  }
  if (isAdmin()) checkOldData(); else $("migrateRow").classList.add("hidden");
}

$("loginRow").addEventListener("click", () => Sheet.open("loginSheet"));
$("loginForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("loginMsg").className = "msg"; $("loginMsg").textContent = "登入中…";
  try {
    await signIn($("email").value.trim(), $("password").value);
    $("password").value = ""; $("loginMsg").textContent = "";
    Sheet.close();
    toast(isAdmin() ? "已登入，卡片右上角的「⋯」可以管理裝置" : "已登入，但這個帳號不是管理員");
  } catch (err) {
    $("loginMsg").className = "msg err"; $("loginMsg").textContent = err.message;
  }
});
$("logoutRow").addEventListener("click", () => {
  localStorage.removeItem("adminRefresh");
  session = null;
  document.body.classList.remove("admin");
  renderAdmin();
  toast("已登出");
});

// ===== 新增裝置 =====
let hasOldData = false;   // 還有改版前的舊資料時，station-01 要留給它
function suggestId(prefix = "station") {
  let n = 1;
  const taken = (id) => devices[id] || (hasOldData && id === LEGACY_ID);
  while (taken(`${prefix}-${String(n).padStart(2, "0")}`)) n++;
  $("fId").value = `${prefix}-${String(n).padStart(2, "0")}`;
}
$("addRow").addEventListener("click", () => { $("addMsg").textContent = ""; suggestId($("fBoard").value === "SIM" ? "sim" : "station"); Sheet.open("addSheet"); });
$("fBoard").addEventListener("change", () => {
  const sim = $("fBoard").value === "SIM";
  if (/^(station|sim)-\d+$/.test($("fId").value)) suggestId(sim ? "sim" : "station");
});

$("addForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const id = $("fId").value.trim(), msg = $("addMsg");
  if (devices[id]) { msg.className = "msg err"; msg.textContent = "這個 ID 已經有裝置在用了，換一個。"; return; }
  if (hasOldData && id === LEGACY_ID) { msg.className = "msg err"; msg.textContent = `${LEGACY_ID} 保留給舊資料，請先在設定裡「搬移舊資料」。`; return; }
  const sim = $("fBoard").value === "SIM";
  const info = {
    name: $("fName").value.trim(), location: $("fLoc").value.trim(),
    emoji: $("fEmoji").value.trim() || "📟", board: sim ? "模擬" : $("fBoard").value,
    createdAt: { ".sv": "timestamp" },
  };
  if (sim) info.simulated = true;
  try {
    await dbWrite("PUT", `/devices/${id}/info.json`, info);
    $("addForm").reset(); $("fEmoji").value = "📟";
    await loadDevices();
    if (sim) {
      Sheet.close();
      toast(`已新增「${info.name}」，一分鐘內會開始有數據`);
    } else {
      msg.className = "msg ok";
      msg.innerHTML = `已新增「${esc(info.name)}」。把板子韌體 <code>src/config.h</code> 的裝置 ID 改成：<pre>#define DEVICE_ID "${esc(id)}"</pre>燒錄後就會開始上傳。`;
      suggestId();
    }
  } catch (err) {
    msg.className = "msg err"; msg.textContent = "新增失敗：" + err.message;
  }
});

// ===== 搬移改版前的舊資料（/readings、/latest → /devices/station-01/）=====
async function checkOldData() {
  try {
    const keys = await (await fetch(`${DB_URL}/readings.json?shallow=true`)).json();
    const n = keys ? Object.keys(keys).length : 0;
    hasOldData = n > 0;
    $("migrateRow").classList.toggle("hidden", !hasOldData);
    $("migrateText").textContent = `資料庫裡還有 ${n} 筆改版前的資料`;
  } catch {}
}

$("migrateRow").addEventListener("click", async () => {
  const row = $("migrateRow");
  row.disabled = true;
  try {
    if (!devices[LEGACY_ID]?.info) {
      await dbWrite("PUT", `/devices/${LEGACY_ID}/info.json`, { name: "隨身氣象站", location: "", emoji: "🌤️", board: "ESP8266", createdAt: 0 });
    }
    $("migrateText").textContent = "下載舊資料中…";
    const old = (await (await fetch(`${DB_URL}/readings.json`)).json()) || {};
    const keys = Object.keys(old);
    for (let i = 0; i < keys.length; i += 1500) {
      const part = {};
      for (const k of keys.slice(i, i + 1500)) part[k] = old[k];
      await dbWrite("PATCH", `/devices/${LEGACY_ID}/readings.json`, part);
      $("migrateText").textContent = `搬移中… ${Math.min(i + 1500, keys.length)} / ${keys.length}`;
    }
    const oldLatest = await (await fetch(`${DB_URL}/latest.json`)).json();
    const newLatest = await (await fetch(`${DB_URL}/devices/${LEGACY_ID}/latest.json`)).json();
    if (oldLatest && (!newLatest || newLatest.t < oldLatest.t)) await dbWrite("PUT", `/devices/${LEGACY_ID}/latest.json`, oldLatest);
    const check = await (await fetch(`${DB_URL}/devices/${LEGACY_ID}/readings.json?shallow=true`)).json();
    const moved = keys.filter((k) => check && check[k]).length;
    if (moved !== keys.length) throw new Error(`只確認到 ${moved} / ${keys.length} 筆，舊資料先保留`);
    const del = await askConfirm({ title: `${keys.length} 筆都搬好了`, text: "要刪除舊位置的資料嗎？新位置已經有完整的一份。", ok: "刪除舊資料" });
    if (del) { await dbWrite("DELETE", "/readings.json"); await dbWrite("DELETE", "/latest.json"); }
    toast(`已把 ${keys.length} 筆舊資料搬到 ${LEGACY_ID}`);
    await loadDevices();
    await checkOldData();
  } catch (err) {
    toast("搬移失敗：" + err.message);
    checkOldData();
  } finally {
    row.disabled = false;
  }
});

// ===== 每台裝置的 Wi-Fi 清單 =====
let wifiFor = null;
async function openWifi(id) {
  wifiFor = id;
  $("wifiTitle").textContent = `${devices[id]?.info?.name || id} 的 Wi-Fi`;
  $("wifiMsg").textContent = "";
  Sheet.open("wifiSheet");
  await renderWifi();
}

async function renderWifi() {
  const ul = $("wifiList");
  ul.innerHTML = `<li class="muted">讀取中…</li>`;
  try {
    const [nets0, scan] = await Promise.all([dbRead(`/deviceWifi/${wifiFor}.json`), dbRead(`/deviceScan/${wifiFor}.json`).catch(() => null)]);
    const nets = nets0 || {};
    const lt = devices[wifiFor]?.latest;
    const online = typeof lt?.t === "number" && Date.now() - lt.t <= OFFLINE_AFTER_MS;
    const cur = lt?.ssid;
    const keys = Object.keys(nets);
    ul.innerHTML = keys.length
      ? keys.map((k) => `<li><span class="t">${esc(nets[k].ssid)}${nets[k].ssid === cur ? (online ? `<span class="now">目前連線</span>` : `<span class="last">上次連線・${esc(timeAgo(Date.now() - lt.t))}</span>`) : ""}
          <small>${nets[k].pass ? "有密碼" : "開放網路"}</small></span>
          <button type="button" data-k="${esc(k)}">移除</button></li>`).join("")
      : `<li class="muted">清單是空的。板子現在只會連它自己記住的那一組${cur ? `（${esc(cur)}）` : ""}。</li>`;
    renderNearby(scan, Object.values(nets).map((n) => n.ssid));
    setRescan(online);
  } catch (err) {
    ul.innerHTML = `<li class="msg err">${esc(err.message)}</li>`;
  }
}

function renderNearby(scan, added) {
  const list = scan?.nets || [];
  $("nearbyAge").textContent = scan?.t ? timeAgo(Date.now() - scan.t) + "掃描" : "";
  const bars = (r) => (r >= -60 ? "▂▄▆█" : r >= -70 ? "▂▄▆" : r >= -80 ? "▂▄" : "▂");
  $("nearby").innerHTML = list.length ? list.map((n) => {
    const has = added.includes(n.s);
    return `<button type="button" class="${has ? "added" : ""}" data-s="${esc(n.s)}" data-lock="${n.lock ? 1 : 0}" ${has ? "disabled" : ""}>
      ${n.lock ? "🔒" : ""} ${esc(n.s)}<small>${bars(n.r)}${has ? "，已加入" : ""}</small></button>`;
  }).join("") : `<span class="muted" style="font-size:14px">還沒有掃描結果。板子連上網路後，最多 10 分鐘會回報一次。</span>`;
}

// ===== 重新掃描附近的 Wi-Fi：在資料庫留一個請求，板子下一次上傳（約 1 分鐘內）看到就會掃描並回報 =====
let rescanTimer = null;
function setRescan(online) {
  const b = $("rescan"), sim = devices[wifiFor]?.info?.simulated;
  if (rescanTimer) return;   // 正在等結果
  b.classList.remove("busy");
  b.innerHTML = `<span aria-hidden="true">↻</span> 重新掃描`;
  b.disabled = !!sim || !online;
  b.title = sim ? "模擬裝置沒有真的板子" : online ? "" : "板子離線中，連上網路後才能掃描";
}
$("rescan").addEventListener("click", async () => {
  const b = $("rescan"), id = wifiFor, asked = Date.now();
  b.disabled = true; b.classList.add("busy"); b.innerHTML = `<span aria-hidden="true">↻</span> 掃描中`;
  $("nearbyAge").textContent = "等板子掃描，約 1 分鐘…";
  try {
    await dbWrite("PATCH", `/deviceScan/${id}.json`, { req: { ".sv": "timestamp" } });
  } catch (err) {
    toast("沒辦法送出掃描請求：" + err.message);
    rescanTimer = null; return setRescan(true);
  }
  // 每 5 秒看一次結果，最多等 2 分鐘
  rescanTimer = setInterval(async () => {
    if (wifiFor !== id) return stop();   // 換看別台了
    const scan = await dbRead(`/deviceScan/${id}.json`).catch(() => null);
    if (scan?.t && scan.t >= asked - 5000 && !scan.req) {
      stop(); await renderWifi(); toast("附近的 Wi-Fi 已更新");
    } else if (Date.now() - asked > 120000) {
      stop(); toast("板子沒有回應，可能剛好斷線，稍後再試一次"); await renderWifi();
    }
  }, 5000);
  function stop() { clearInterval(rescanTimer); rescanTimer = null; }
});

$("nearby").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-s]");
  if (!b) return;
  $("wSsid").value = b.dataset.s;
  $("wPass").value = "";
  $("wPass").placeholder = b.dataset.lock === "1" ? "輸入密碼" : "開放網路，不用密碼";
  if (b.dataset.lock === "1") $("wPass").focus();
});

$("wifiList").addEventListener("click", async (e) => {
  const b = e.target.closest("button[data-k]");
  if (!b) return;
  try { await dbWrite("DELETE", `/deviceWifi/${wifiFor}/${b.dataset.k}.json`); await renderWifi(); toast("已移除"); }
  catch (err) { toast("移除失敗：" + err.message); }
});

$("wifiForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const ssid = $("wSsid").value.trim();
    await dbWrite("POST", `/deviceWifi/${wifiFor}.json`, { ssid, pass: $("wPass").value });
    $("wifiForm").reset(); $("wPass").placeholder = "沒有就留空";
    await renderWifi();
    toast(`已加入「${ssid}」，板子 10 分鐘內會同步`);
  } catch (err) {
    $("wifiMsg").className = "msg err"; $("wifiMsg").textContent = "加入失敗：" + err.message;
  }
});

// ===== App 通知（Web Push）=====
const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent);
const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const pushOK = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

function b64uToBytes(s) {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return Uint8Array.from(b, (c) => c.charCodeAt(0));
}
async function currentSub() { return (await navigator.serviceWorker.ready).pushManager.getSubscription(); }

async function refreshNotify() {
  const sw = $("notifySwitch"), txt = $("notifyText");
  if (!pushOK) {
    sw.disabled = true; sw.checked = false;
    txt.textContent = isIOS && !standalone ? "iPhone 要先「加入主畫面」，從主畫面打開才能開啟" : "這個瀏覽器不支援通知";
    return $("notifyTest").classList.add("hidden");
  }
  if (Notification.permission === "denied") {
    sw.disabled = true; sw.checked = false;
    txt.textContent = "通知被關掉了，請到手機設定裡允許「氣象站」傳送通知";
    return $("notifyTest").classList.add("hidden");
  }
  const sub = await currentSub().catch(() => null);
  sw.disabled = false; sw.checked = !!sub;
  txt.textContent = sub ? "溫濕度超標、裝置離線、每天早上 8 點摘要" : "溫濕度超標或裝置離線時提醒你";
  $("notifyTest").classList.toggle("hidden", !sub);
}

$("notifySwitch").addEventListener("change", async (e) => {
  const sw = e.target;
  sw.disabled = true;
  try {
    if (sw.checked) {
      if ((await Notification.requestPermission()) !== "granted") return;
      const { publicKey } = await (await fetch(AI_URL + "/push/key")).json().catch(() => ({}));
      if (!publicKey) throw new Error("伺服器還沒準備好，稍後再試");
      const sub = await (await navigator.serviceWorker.ready).pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64uToBytes(publicKey) });
      const res = await fetch(AI_URL + "/push/subscribe", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ subscription: sub.toJSON() }) });
      if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || "HTTP " + res.status);
      toast("通知已開啟");
    } else {
      const sub = await currentSub().catch(() => null);
      if (sub) {
        await fetch(AI_URL + "/push/unsubscribe", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint: sub.endpoint }) }).catch(() => {});
        await sub.unsubscribe().catch(() => {});
      }
      toast("通知已關閉");
    }
  } catch (err) {
    toast("開啟失敗：" + err.message, 4000);
  } finally {
    refreshNotify();
  }
});

$("notifyTest").addEventListener("click", async () => {
  const sub = await currentSub().catch(() => null);
  if (!sub) return refreshNotify();
  const res = await fetch(AI_URL + "/push/test", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint: sub.endpoint }) }).catch(() => null);
  const d = res ? await res.json().catch(() => ({})) : {};
  toast(res?.ok ? "已送出，幾秒內會跳出通知" : "傳送失敗：" + (d.error || "稍後再試"));
});

// ===== 設定位置 =====
var COUNTIES = ["基隆市", "臺北市", "新北市", "桃園市", "新竹市", "新竹縣", "苗栗縣", "臺中市", "彰化縣", "南投縣", "雲林縣",
                  "嘉義市", "嘉義縣", "臺南市", "高雄市", "屏東縣", "宜蘭縣", "花蓮縣", "臺東縣", "澎湖縣", "金門縣", "連江縣"];
$("pCounty").innerHTML = COUNTIES.map((c) => `<option>${c}</option>`).join("");
const ssidKey = (s) => encodeURIComponent(String(s)).replace(/\./g, "%2E");
let placeFor = null;

function openPlace(id) {
  placeFor = id;
  const info = devices[id]?.info || {}, ssid = devices[id]?.latest?.ssid;
  $("placeTitle").textContent = `${info.name || id} 的位置`;
  $("pCounty").value = info.place?.county || "新北市";
  $("pTown").value = info.place?.town || "";
  $("pMsg").textContent = "";
  $("pWifiBox").classList.toggle("hidden", !ssid);
  $("pSsid").textContent = ssid || "";
  const wp = ssid ? info.wifiPlaces?.[ssidKey(ssid)] : null;
  const mode = wp?.mobile ? "mobile" : wp ? "here" : "none";
  document.querySelectorAll('input[name="pMode"]').forEach((r) => (r.checked = r.value === mode));
  renderPlaceList();
  Sheet.open("placeSheet");
}

function renderPlaceList() {
  const wps = devices[placeFor]?.info?.wifiPlaces || {};
  const keys = Object.keys(wps);
  $("pList").innerHTML = keys.length ? keys.map((k) => `<li><span class="t">${esc(decodeURIComponent(k))}
      <small>${wps[k].mobile ? "手機熱點，位置跟著手機" : esc((wps[k].county || "") + (wps[k].town || ""))}</small></span>
      <button type="button" data-k="${esc(k)}">移除</button></li>`).join("")
    : `<li class="muted">還沒有記住任何 Wi-Fi。</li>`;
}

$("actPlace").addEventListener("click", () => openPlace(actFor));
$("pGps").addEventListener("click", async () => {
  $("pMsg").className = "msg"; $("pMsg").textContent = "定位中…";
  const pos = await phonePosition();
  if (!pos) { $("pMsg").className = "msg err"; $("pMsg").textContent = "拿不到手機位置，請允許這個網站使用定位。"; return; }
  try {
    const g = await (await fetch(`${WORKER_URL}/geo?lat=${pos.lat.toFixed(4)}&lon=${pos.lon.toFixed(4)}`)).json();
    if (!g.county) throw new Error(g.error || "找不到");
    $("pCounty").value = g.county; $("pTown").value = g.town;
    $("pMsg").className = "msg ok"; $("pMsg").textContent = `你現在在${g.county}${g.town}`;
  } catch (err) { $("pMsg").className = "msg err"; $("pMsg").textContent = "定位失敗：" + err.message; }
});

$("pList").addEventListener("click", async (e) => {
  const b = e.target.closest("button[data-k]");
  if (!b) return;
  try {
    await dbWrite("DELETE", `/devices/${placeFor}/info/wifiPlaces/${encodeURIComponent(b.dataset.k)}.json`);
    delete devices[placeFor].info.wifiPlaces[b.dataset.k];
    renderPlaceList();
  } catch (err) { toast("移除失敗：" + err.message); }
});

$("pSave").addEventListener("click", async () => {
  const county = $("pCounty").value, town = $("pTown").value.trim().replace(/台/g, "臺");
  if (!town) { $("pMsg").className = "msg err"; $("pMsg").textContent = "請填鄉鎮市區，例如「泰山區」。"; return; }
  const id = placeFor, info = devices[id].info || {}, ssid = devices[id]?.latest?.ssid;
  try {
    await dbWrite("PUT", `/devices/${id}/info/place.json`, { county, town });
    info.place = { county, town };
    if (ssid) {
      const mode = document.querySelector('input[name="pMode"]:checked')?.value || "none";
      const path = `/devices/${id}/info/wifiPlaces/${encodeURIComponent(ssidKey(ssid))}.json`;
      info.wifiPlaces = info.wifiPlaces || {};
      if (mode === "here") { await dbWrite("PUT", path, { county, town }); info.wifiPlaces[ssidKey(ssid)] = { county, town }; }
      else if (mode === "mobile") { await dbWrite("PUT", path, { mobile: true }); info.wifiPlaces[ssidKey(ssid)] = { mobile: true }; }
      else { await dbWrite("DELETE", path); delete info.wifiPlaces[ssidKey(ssid)]; }
    }
    try { sessionStorage.removeItem("outdoor:" + id); } catch {}
    Sheet.close();
    toast("位置已儲存");
    weatherAt = 0;
  } catch (err) { $("pMsg").className = "msg err"; $("pMsg").textContent = "儲存失敗：" + err.message; }
});

// ===== 外觀 =====
function renderThemeSeg() {
  const cur = Theme.get();
  $("themeSeg").querySelectorAll("button").forEach((b) => b.classList.toggle("on", b.dataset.v === cur));
}
$("themeSeg").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-v]");
  if (!b) return;
  Theme.set(b.dataset.v);
  document.body.dataset.sky = "day";
  renderThemeSeg();
  renderAll();
  if (!$("view-weather").classList.contains("hidden")) loadWeather(true);
  if (!$("twMap").classList.contains("hidden")) applyTwBasemapTheme();
});
renderThemeSeg();
