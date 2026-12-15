// =====================================================================
//  天氣分頁：你所在地／搜尋地點／裝置所在地的室外天氣、穿搭貓咪、外出指數、逐時預報
// =====================================================================

// ===== 天氣分頁 =====
function fcStrip(fc) {
  if (!fc?.length) return "";
  return `<div class="fc" aria-label="未來 24 小時預報">${fc.map((p) => `
    <div>${new Date(p.t).getHours()} 點<div class="i">${wxIcon(p.wx || "", p.t)}</div><b class="num">${fmtNum(p.temp, 0)}°</b>
    ${p.pop != null ? `<span class="${p.pop >= 50 ? "pop" : ""}">💧${p.pop}%</span>` : ""}</div>`).join("")}</div>`;
}
function wxBody(out, header = "") {
  const o = out.obs, fc = out.forecast || [];
  const sky = o?.weather || fc[0]?.wx || "";
  const lo = Math.min(...fc.slice(0, 8).map((p) => p.temp ?? 99)), hi = Math.max(...fc.slice(0, 8).map((p) => p.temp ?? -99));
  const next = out.rainSoon ? `<span class="rain">${esc(hourText(out.rainSoon.t))}降雨機率 ${out.rainSoon.pop}%，記得帶傘</span>`
    : fc.length ? `今明 ${fmtNum(lo, 0)}～${fmtNum(hi, 0)}°C，不太會下雨` : "";
  const sc = outfitScene(out);
  return `${sc ? sc.html : ""}${header}<div class="wx-now">
      <div class="i">${wxIcon(sky)}</div>
      <div class="t num">${o ? fmtNum(o.temp, 1) : "--"}°</div>
      <div class="d"><b>${esc(sky)}</b>${o?.humi != null ? `，濕度 ${o.humi}%` : ""}<br>${next}</div>
    </div>
    ${fcStrip(fc)}
    ${o ? `<div class="wx-src">中央氣象署 ${esc(o.station)} 測站，${o.time ? timeAgo(Date.now() - Date.parse(o.time)) : ""}觀測</div>` : ""}`;
}

// ---- 大畫面（參考「今天穿什麼」類 App 的版面）----
function ringSVG(score) {
  const r = 27, c = 2 * Math.PI * r, col = score >= 75 ? "#3FB37F" : score >= 50 ? "#F2A33A" : "#E5604D";
  return `<svg viewBox="0 0 64 64" aria-hidden="true"><circle cx="32" cy="32" r="${r}" fill="none" stroke="var(--lw-line)" stroke-width="5.5"/>
    <circle cx="32" cy="32" r="${r}" fill="none" stroke="${col}" stroke-width="5.5" stroke-linecap="round"
      stroke-dasharray="${(c * score / 100).toFixed(1)} ${c.toFixed(1)}" transform="rotate(-90 32 32)"/></svg>`;
}
// 白天出太陽用太陽圖、晚上用月亮圖（Gemini 繪製），其他天氣用表情符號
function skyIcon(sky, sc) {
  const h = new Date().getHours(), night = h < 6 || h >= 18;
  if (night) return `<img src="img/moon.webp" alt="晚上" width="64" height="66">`;
  if (!sc?.raining && /晴|多雲/.test(sky)) return `<img src="img/sun.webp" alt="出太陽" width="64" height="64">`;
  return wxIcon(sky);
}
function heroHTML(out, label, note = "") {
  const o = out.obs, fc = out.forecast || [], sc = outfitScene(out), idx = outingIndex(out);
  const sky = o?.weather || fc[0]?.wx || "";
  // 天氣頁不因早晚或天氣情境切換背景深淺，維持中性設定
  document.body.dataset.sky = "day";
  const sub = sc ? (sc.raining ? "外面正在下雨，出門撐傘" : sc.rainSoon ? "現在沒雨，但等一下可能會下" : idx?.score >= 75 ? "天氣不錯，適合出去走走" : "注意溫度變化")
    : "";
  const ICON_MAP = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round" aria-hidden="true"><path d="M9 4 3 6.5V20l6-2.5 6 2.5 6-2.5V4l-6 2.5L9 4Z"/><path d="M9 4v13.5M15 6.5V20"/></svg>`;
  const ICON_FIND = `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 5 5"/></svg>`;
  return `
  <div class="lw-hero">
    <div class="lw-top"><div class="lw-place">${esc(greeting())} <span>➤ ${esc(out.place.town || "")}</span></div>
      <button class="lw-find" id="wxMap" type="button" aria-label="全台氣溫、雨量分布">${ICON_MAP}</button>
      <button class="lw-find" id="wxFind" type="button" aria-label="搜尋其他地區">${ICON_FIND}</button></div>
    ${searchBar(false)}
    <div class="lw-main">
      <div class="lw-left">
        <div class="lw-now">
          <div class="lw-temp num">${o ? fmtNum(o.temp, 0) : fmtNum(fc[0]?.temp, 0)}°</div>
          <div class="lw-icon">${skyIcon(sky, sc)}</div>
        </div>
        <div class="lw-sub">${esc(sky)}${o?.humi != null ? `・濕度 ${o.humi}%` : ""}<br>☂ 降雨 ${idx?.pop ?? 0}%</div>
      </div>
      ${sc ? `<div class="lw-stage">${sc.kid}</div>` : ""}
    </div>
  </div>
  ${sc ? `<div class="glass lw-tip"><span class="lw-badge">穿搭建議</span><span>${esc(sc.text)}</span></div>` : ""}
  ${fc.length ? `<div class="glass lw-hours"><div class="lw-card-title">未來 24 小時</div>${fcStrip(fc)}</div>` : ""}
  <div class="glass lw-sum">
    <div class="lw-sum-head">
      <div><h3>${esc(idx?.label || "今天的天氣")}</h3><p>${esc(sub)}</p></div>
      ${idx ? `<div class="lw-ring" title="外出指數">${ringSVG(idx.score)}<div class="lw-score"><b class="num">${idx.score}</b><small>外出指數</small></div></div>` : ""}
    </div>
    <div class="lw-stats">
      <div><i>☂</i><b class="num">${idx?.pop ?? "--"}%</b>降雨機率</div>
      <div><i>💧</i><b class="num">${o?.humi ?? "--"}%</b>濕度</div>
      <div><i>🌡</i><b class="num">${sc ? `${Math.round(sc.lo)}～${Math.round(sc.hi)}°` : "--"}</b>今明溫度</div>
      <div><i>📍</i><b>${esc(out.place.town || "--")}</b>${esc(label)}</div>
    </div>
  </div>
  ${o ? `<p class="lw-src">${note ? esc(note) + "・" : ""}中央氣象署 ${esc(o.station)} 測站，${o.time ? timeAgo(Date.now() - Date.parse(o.time)) : ""}觀測</p>` : ""}`;
}
function deviceWxCard(out, names) {
  const o = out.obs, fc = out.forecast || [], sc = outfitScene(out);
  const sky = o?.weather || fc[0]?.wx || "";
  return `<div class="glass lw-dev">
    <div class="lw-dev-top">
      ${sc ? `<img src="${sc.cat}" alt="" width="46" height="70">` : ""}
      <div class="lw-dev-main">
        <div class="lw-dev-where">📍 <b>${esc(out.place.town || "")}</b> ${names.map(esc).join("、")}</div>
        <div class="lw-dev-now"><span class="num">${o ? fmtNum(o.temp, 1) : "--"}°</span> ${wxIcon(sky)} ${esc(sky)}${o?.humi != null ? `・濕度 ${o.humi}%` : ""}</div>
        ${sc ? `<div class="lw-dev-tip">${esc(sc.text)}</div>` : ""}
      </div>
    </div>
    ${fcStrip(fc)}
  </div>`;
}

// 你所在地：先用 GPS；拿不到（像桌機沒開定位）就用手動選的地點
function myPlace() { try { return JSON.parse(localStorage.getItem("myPlace") || "null"); } catch { return null; } }
async function fetchMyPlace(p, force) {
  const key = "outdoor:manual";
  if (!force) { try { const c = JSON.parse(sessionStorage.getItem(key) || "null"); if (c && c.k === p.county + p.town && Date.now() - c.at < 600000) return c.data; } catch {} }
  const res = await fetch(`${AI_URL}/outdoor?county=${encodeURIComponent(p.county)}&town=${encodeURIComponent(p.town)}`);
  const data = await res.json(); if (!res.ok) throw new Error(data.error || "HTTP " + res.status);
  try { sessionStorage.setItem(key, JSON.stringify({ at: Date.now(), k: p.county + p.town, data })); } catch {}
  return data;
}
// 一次只看一個地區：目前位置（預設）／搜尋的地點／某台裝置所在地
var wxTarget = { type: "gps" };
async function renderHere() {
  const card = $("wxHere");
  let out = null, how = wxTarget.type, note = "";
  try {
    if (wxTarget.type === "place") out = await fetchMyPlace(wxTarget);
    else if (wxTarget.type === "device") out = await fetchOutdoor(wxTarget.id);
    else {
      out = await fetchHereOutdoor({ ask: true }).catch(() => null);
      if (!out) {   // 拿不到定位：先顯示上次搜尋的地點，再不然用第一台裝置的位置
        const last = myPlace(), dev = sortedIds().find((id) => !devices[id].info?.simulated);
        if (last) { out = await fetchMyPlace(last); how = "place"; }
        else if (dev) { out = await fetchOutdoor(dev); how = "device"; wxTarget = { type: "gps", id: dev }; }
        note = "拿不到目前位置（請允許定位）";
      }
    }
  } catch {}
  if (!(out?.obs || out?.forecast?.length)) {
    document.body.dataset.sky = "day";
    card.innerHTML = `${searchBar(true)}<div class="glass lw-ask"><b>讀不到天氣資料</b><p class="lead">檢查網路，或用上面的搜尋換一個地點。</p></div>`;
    bindSearch(true);
    return;
  }
  const label = how === "gps" ? "目前位置" : how === "device" ? (devices[wxTarget.id]?.info?.name || "裝置所在地") : "搜尋的地點";
  card.innerHTML = heroHTML(out, label, note);
  bindSearch(false);
  $("wxMap").onclick = () => openMap();
}

// 小小的搜尋：右上角放大鏡 → 展開一列
function searchBar(open) {
  const last = myPlace();
  const devChips = sortedIds().filter((id) => !devices[id].info?.simulated)
    .map((id) => `<button type="button" class="lw-chip" data-dev="${esc(id)}">${esc(devices[id].info?.emoji || "📟")} ${esc(devices[id].info?.name || id)}</button>`).join("");
  return `<form class="glass lw-search${open ? "" : " hidden"}" id="wxSearch">
    <div class="lw-search-row">
      <select id="hereCounty" aria-label="縣市">${COUNTIES.map((c) => `<option${c === (last?.county || "新北市") ? " selected" : ""}>${c}</option>`).join("")}</select>
      <input id="hereTown" aria-label="鄉鎮市區" placeholder="鄉鎮，如 樹林區" required>
      <button class="lw-go" type="submit" aria-label="查看">➜</button>
    </div>
    <div class="lw-chips"><button type="button" class="lw-chip" data-gps>📍 目前位置</button>${devChips}</div>
  </form>`;
}
function bindSearch() {
  const form = $("wxSearch"); if (!form) return;
  const btn = $("wxFind");
  if (btn) btn.onclick = () => { form.classList.toggle("hidden"); if (!form.classList.contains("hidden")) $("hereTown").focus(); };
  form.onsubmit = (e) => {
    e.preventDefault();
    let town = $("hereTown").value.trim();
    if (town && !/[區鄉鎮市]$/.test(town)) town += "區";
    const p = { county: $("hereCounty").value, town };
    try { localStorage.setItem("myPlace", JSON.stringify(p)); } catch {}
    wxTarget = { type: "place", ...p }; renderHere();
  };
  form.querySelectorAll("[data-dev]").forEach((b) => b.onclick = () => { wxTarget = { type: "device", id: b.dataset.dev }; renderHere(); });
  form.querySelector("[data-gps]").onclick = () => { wxTarget = { type: "gps" }; renderHere(); };
}
