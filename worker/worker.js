// =====================================================================
//  環境監測站 AI 後端（Cloudflare Worker）
//
//  支援多台裝置：資料放在 /devices/<裝置ID>/info、latest、readings
//
//  GET  /advice?device=ID → 依照該裝置的最新數據，產生一段環境建議（快取 10 分鐘）
//  POST /ask              → 使用者提問 { question, device }
//  每分鐘（Cron）          → 產生「模擬裝置」的數據；每 5 分鐘檢查各裝置警報
//  每天 08:00（Cron）      → 推播過去 24 小時摘要（每台裝置一則）
//  POST /telegram         → Telegram 機器人（/status、/summary、/help，或直接打字問 AI）
//  GET  /outdoor?device=ID → 裝置所在鄉鎮的室外天氣（氣象署觀測 + 預報）；GET /geo?lat&lon → 最近的鄉鎮
//  GET  /push/key         → App 通知用的公開金鑰
//  POST /push/subscribe   → 手機開啟通知（存訂閱）；/push/unsubscribe 關閉；/push/test 測試
//
//  需要在 Cloudflare 設定：
//    GEMINI_API_KEY  （Secret，Gemini 金鑰，不會出現在網頁上）
//    GEMINI_MODEL    （選填，文字變數；沒設定就用預設）
//    TELEGRAM_BOT_TOKEN（Secret，BotFather 給的 token）
//    TELEGRAM_CHAT_ID  （Secret，你自己的 chat id）
//    ALERT_KV          （KV 綁定，記住上一次的警報狀態，避免一直重複通知）
//    TELEGRAM_WEBHOOK_SECRET（Secret，自己設的一串亂碼，確認訊息真的是 Telegram 送來的）
//    CWA_API_KEY     （Secret，氣象署開放資料授權碼）
//    SIM_PASSWORD    （Secret，模擬裝置用的 Firebase 帳號密碼；帳號預設 simulator@weather.local，可用 SIM_EMAIL 變數改）
//    Cron Trigger：* * * * *（每分鐘：模擬裝置 + 每 5 分鐘警報）、0 0 * * *（每日摘要，UTC 0 點 = 台灣早上 8 點）
//
//  AI 忙線（503）時會自動重試、換備用模型；全部失敗就改用規則判斷，
//  網站不會因為 AI 暫時不能用而整個壞掉。
// =====================================================================

const DB_URL = "https://weather-station-5099b-default-rtdb.asia-southeast1.firebasedatabase.app";
const FIREBASE_API_KEY = "AIzaSyBVaHBzffFfpWjp3_iv_qIYCV6fLZ9iVV8";   // 公開的網頁金鑰（和網站一樣）
const DEFAULT_DEVICE = "station-01";                                   // 沒指定裝置時用這台
const devUrl = (id) => `${DB_URL}/devices/${encodeURIComponent(id)}`;
const DEFAULT_MODEL = "gemini-flash-latest";
const FALLBACK_MODELS = ["gemini-flash-lite-latest"];   // 主要模型忙線時改用這些
const WORKERS_AI_MODELS = ["@cf/meta/llama-3.3-70b-instruct-fp8-fast", "@cf/meta/llama-3.1-8b-instruct"];   // Gemini 不能用時的備援
const ADVICE_CACHE_SECONDS = 600;           // 建議 10 分鐘才重新問一次 AI，節省免費額度
const MAX_QUESTION_LENGTH = 200;

// 只允許自己的網站呼叫（null = 直接在電腦上打開 index.html 測試）
const ALLOWED_ORIGINS = [
  "https://lg920731-collab.github.io",
  "null",
  "http://localhost:5500",
  "http://127.0.0.1:5500",
];

const LIMITS = { temp: [20, 30], humi: [40, 60] };   // 要和網站、ESP8266 一致
const SITE_URL = "https://lg920731-collab.github.io/weather-station/";
const OFFLINE_AFTER_MIN = 10;                         // 超過 10 分鐘沒新資料 → 裝置離線
const HYSTERESIS = { temp: 0.5, humi: 3 };            // 回到範圍內多一點才算恢復，避免在門檻附近一直跳通知

const SYSTEM_PROMPT = `你是「智慧家居環境監測站」的 AI 助理，裝置放在台灣的室內。
你會拿到即時感測數據（溫度、濕度、氣壓、光照）和過去 24 小時的統計。
回答規則：
- 使用繁體中文（台灣用語），語氣親切、精簡、實用
- 先給結論，再給 1～3 個具體可以做的建議（例如開除濕機、開窗通風、開燈）
- 台灣潮濕，特別留意發霉、悶熱、中暑的風險
- 只根據提供的數據判斷；數據不足就直接說，不要編造
- 提到「現在」的溫度、濕度等數字時，一律使用「最新數據」那一段的數值，並照原樣引用
- 「過去 24 小時」的統計只能用來描述趨勢（例如「今天濕度一直偏高」），不可以當成現在的數值
- 結論要和數值一致：任何一項超出舒適範圍時，不要說環境「舒適」或「良好」
- 不要給醫療診斷；不要使用 Markdown 標題或表格
- 感測器是 DHT11，溫度誤差約 ±2°C、濕度約 ±5%，必要時可提醒是估計值`;

export default {
  // 由 Cloudflare 定時執行：每分鐘產生模擬數據、每 5 分鐘檢查警報；每天一次發摘要
  async scheduled(event, env, ctx) {
    const cron = event.cron || "";
    if (cron === "0 0 * * *") return ctx.waitUntil(Promise.allSettled([sendDailySummary(env), pushDailySummary(env)]));
    const minute = new Date(event.scheduledTime || Date.now()).getUTCMinutes();
    ctx.waitUntil(Promise.allSettled([
      runSimulators(env),
      // 舊設定（*/5）每次都檢查；新設定（每分鐘）每 5 分鐘檢查一次
      cron.startsWith("*/") || minute % 5 === 0 ? checkAlerts(env) : null,
    ]));
  },

  async fetch(request, env, ctx) {
    const url0 = new URL(request.url);
    if (url0.pathname === "/telegram" && request.method === "POST") return handleTelegram(request, env, ctx);

    const origin = request.headers.get("Origin") || "";
    const cors = corsHeaders(origin);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: "不允許的來源" }, 403, cors);
    const url = new URL(request.url);
    if (url.pathname === "/outdoor" || url.pathname === "/outdoor/debug" || url.pathname === "/geo" || url.pathname === "/map") {
      try { return await handleOutdoor(request, env, cors, url.pathname); }
      catch (err) { return json({ error: String(err.message || err) }, 502, cors); }
    }
    if (url.pathname.startsWith("/push/")) {
      try { return await handlePush(request, env, cors, url.pathname); }
      catch (err) { return json({ error: String(err.message || err) }, 500, cors); }
    }
    if (!env.GEMINI_API_KEY) return json({ error: "Worker 還沒設定 GEMINI_API_KEY" }, 500, cors);

    try {
      if (url.pathname === "/advice" && request.method === "GET") return await handleAdvice(request, env, cors);
      if (url.pathname === "/ask" && request.method === "POST") return await handleAsk(request, env, cors);
      if (url.pathname === "/") return json({ ok: true, version: "12/23-town", endpoints: ["GET /advice", "POST /ask", "GET /push/key", "POST /push/subscribe"] }, 200, cors);
      return json({ error: "找不到這個路徑" }, 404, cors);
    } catch (err) {
      return json({ error: String(err.message || err) }, 500, cors);
    }
  },
};

// ---------- /advice：自動環境建議 ----------
async function handleAdvice(request, env, cors) {
  const device = cleanId(new URL(request.url).searchParams.get("device"));
  const cache = caches.default;
  const cacheKey = new Request(new URL("/advice-cache/" + device, request.url).toString());   // 每台裝置各自快取
  const hit = await cache.match(cacheKey);
  if (hit) {
    const body = await hit.json();
    return json({ ...body, cached: true }, 200, cors);
  }

  const tStart = Date.now();
  const ctx = await loadContext(device);
  const firebaseMs = loadContext.lastMs;
  const prompt = `${describe(ctx)}

請用 2～4 句話，總結目前室內環境狀況，並給出最重要的建議。`;
  let advice, source = "ai", model = null, note = null;
  try {
    ({ text: advice, model } = await askGemini(env, prompt));
  } catch (err) {
    advice = ruleBasedAdvice(ctx.latest);   // AI 不能用時的備案
    source = "rule";
    note = String(err.message || err);
  }

  const timing = { firebaseMs, totalMs: Date.now() - tStart };   // 讓你看出慢在哪一段
  const body = { device, advice, source, model, note, timing, data: ctx.latest, generatedAt: Date.now() };
  if (source === "ai") {   // 只快取 AI 的回答；規則判斷的結果下次會再試 AI
    const res = new Response(JSON.stringify(body), {
      headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${ADVICE_CACHE_SECONDS}` },
    });
    await cache.put(cacheKey, res);
  }
  return json({ ...body, cached: false }, 200, cors);
}

// ---------- /ask：使用者提問 ----------
async function handleAsk(request, env, cors) {
  let question = "", device = DEFAULT_DEVICE;
  try {
    const body = await request.json();
    question = String(body.question || "").trim();
    device = cleanId(body.device);
  } catch {
    return json({ error: "請用 JSON 傳送 {\"question\": \"...\"}" }, 400, cors);
  }
  if (!question) return json({ error: "問題不能是空的" }, 400, cors);
  if (question.length > MAX_QUESTION_LENGTH) return json({ error: `問題太長了（最多 ${MAX_QUESTION_LENGTH} 字）` }, 400, cors);

  const ctx = await loadContext(device);
  const prompt = `${describe(ctx)}

使用者的問題：「${question}」
請根據上面的數據回答，3～5 句話以內。如果問題和室內環境、天氣、居家生活無關，請禮貌地說明你只能回答環境相關的問題。`;
  try {
    const { text: answer, model } = await askGemini(env, prompt);
    return json({ answer, model, source: "ai", data: ctx.latest }, 200, cors);
  } catch (err) {
    // AI 失敗時不讓網頁空等：回傳規則判斷的建議，並說明原因
    const answer = `AI 暫時無法回答（${String(err.message || err)}）。` + ruleBasedAdvice(ctx.latest);
    return json({ answer, model: null, source: "rule", data: ctx.latest }, 200, cors);
  }
}

// ---------- 讀 Firebase：最新值 + 過去 24 小時統計 ----------
// 有時間上限的 fetch：超過就放棄，回傳 null（不讓整個請求卡住）
async function fetchJSON(url, ms = 8000) {
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(ms) });
    return res.ok ? await res.json() : null;
  } catch {
    return null;
  }
}

// 裝置 ID 只允許英數和 -，避免奇怪的路徑
function cleanId(id) {
  const s = String(id || "").trim();
  return /^[A-Za-z0-9_-]{1,40}$/.test(s) ? s : DEFAULT_DEVICE;
}

// 所有裝置：[{ id, info }]（shallow=true 只拿 ID，不會下載歷史資料）
async function listDevices() {
  const ids = Object.keys((await fetchJSON(`${DB_URL}/devices.json?shallow=true`)) || {});
  const infos = await Promise.all(ids.map((id) => fetchJSON(`${devUrl(id)}/info.json`)));
  return ids
    .map((id, i) => ({ id, info: infos[i] || { name: id } }))
    .sort((a, b) => (a.info.createdAt || 0) - (b.info.createdAt || 0));
}

const devName = (info, id) => `${info?.emoji || "📟"} ${info?.name || id}${info?.simulated ? "（模擬）" : ""}`;

async function loadContext(device = DEFAULT_DEVICE) {
  const t0 = Date.now();
  const since = t0 - 24 * 3600 * 1000;
  let [info, latest, hist] = await Promise.all([
    fetchJSON(`${devUrl(device)}/info.json`),
    fetchJSON(`${devUrl(device)}/latest.json`),
    fetchJSON(`${devUrl(device)}/readings.json?orderBy=%22t%22&startAt=${since}`),
  ]);
  // 舊資料還沒搬到 /devices/station-01 之前，先讀舊位置
  if (!latest && device === DEFAULT_DEVICE) {
    [latest, hist] = await Promise.all([
      fetchJSON(`${DB_URL}/latest.json`),
      fetchJSON(`${DB_URL}/readings.json?orderBy=%22t%22&startAt=${since}`),
    ]);
  }
  const rows = Object.values(hist || {});
  loadContext.lastMs = Date.now() - t0;   // 讀 Firebase 花了多久（除錯用）

  const stats = {};
  for (const key of ["temp", "humi", "pres", "lux"]) {
    const vals = rows.map((r) => r && r[key]).filter((v) => typeof v === "number");
    if (vals.length) {
      stats[key] = {
        min: Math.min(...vals),
        max: Math.max(...vals),
        avg: vals.reduce((a, b) => a + b, 0) / vals.length,
      };
    }
  }

  // 氣壓 3 小時變化：下降很多常代表天氣要變差
  let presTrend = null;
  const threeHoursAgo = Date.now() - 3 * 3600 * 1000;
  const old = rows.filter((r) => r && r.t <= threeHoursAgo + 10 * 60 * 1000 && typeof r.pres === "number")
                  .sort((a, b) => b.t - a.t)[0];
  if (old && latest && typeof latest.pres === "number") presTrend = latest.pres - old.pres;

  return { device, info, latest, stats, count: rows.length, presTrend, rows };
}

function describe(ctx) {
  const { device, info, latest, stats, count, presTrend } = ctx;
  const where = `裝置：${info?.name || device}${info?.location ? `（${info.location}）` : ""}${info?.simulated ? "【這是展示用的模擬裝置，數據由程式產生】" : ""}`;
  if (!latest) return `${where}\n目前讀不到感測數據。`;
  const now = new Date().toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false });
  const ageMin = latest.t ? Math.round((Date.now() - latest.t) / 60000) : null;
  const f = (v, d = 1) => (typeof v === "number" ? v.toFixed(d) : "無資料");
  const s = (k, unit, d = 1) =>
    stats[k] ? `最低 ${f(stats[k].min, d)}${unit}、最高 ${f(stats[k].max, d)}${unit}、平均 ${f(stats[k].avg, d)}${unit}` : "無資料";

  return `${where}
現在時間（台灣）：${now}
最新數據（${ageMin === null ? "時間不明" : ageMin + " 分鐘前"}）：
- 溫度 ${f(latest.temp)}°C（舒適範圍 ${LIMITS.temp[0]}～${LIMITS.temp[1]}°C）
- 濕度 ${f(latest.humi, 0)}%（舒適範圍 ${LIMITS.humi[0]}～${LIMITS.humi[1]}%）
- 氣壓 ${f(latest.pres)} hPa${presTrend === null ? "" : `（過去 3 小時變化 ${presTrend >= 0 ? "+" : ""}${presTrend.toFixed(1)} hPa）`}
- 光照 ${f(latest.lux, 0)} lx
過去 24 小時（共 ${count} 筆）：
- 溫度：${s("temp", "°C")}
- 濕度：${s("humi", "%", 0)}
- 光照：${s("lux", " lx", 0)}`;
}

// ---------- 呼叫 Gemini（忙線自動重試、換備用模型）----------
async function askGemini(env, prompt) {
  const models = [env.GEMINI_MODEL || DEFAULT_MODEL, ...FALLBACK_MODELS]
    .filter((m, i, arr) => m && arr.indexOf(m) === i);
  let lastError = null;

  const deadline = Date.now() + 16000;   // Gemini 最多等 16 秒，留時間給備援（網頁那邊 30 秒會逾時）
  gemini: for (const model of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (Date.now() > deadline) break gemini;   // Gemini 花太久了，改試 Workers AI
      try {
        const text = await callGemini(env, model, prompt, Math.min(15000, deadline - Date.now()));
        return { text, model };
      } catch (err) {
        lastError = err;
        if (/location is not supported/i.test(err.message)) break gemini;   // 地區被擋，換哪個 Gemini 模型都一樣
        if (!err.retryable) break;              // 金鑰錯誤之類的問題，重試也沒用，直接換下一個
        if (attempt === 0) await sleep(1200);   // 忙線：等一下再試一次
      }
    }
  }
  // Gemini 都失敗（例如 Cloudflare 把請求從香港機房送出，Google 會回「地區不支援」）
  // → 改用 Cloudflare 自己的 Workers AI，不受地區限制（需在 Worker 設定加上名為 AI 的 Workers AI 綁定）
  if (env.AI) {
    for (const model of WORKERS_AI_MODELS) {
      try {
        const out = await env.AI.run(model, {
          messages: [
            { role: "system", content: SYSTEM_PROMPT + "\n請一律使用繁體中文（台灣用語）回答。" },
            { role: "user", content: prompt },
          ],
          max_tokens: 600,
        });
        const text = String(out?.response || "").trim();
        if (text) return { text, model: "workers-ai/" + model.split("/").pop() };
      } catch (err) {
        lastError = err;
      }
    }
  }
  throw lastError || new Error("AI 暫時無法使用");
}

async function callGemini(env, model, prompt, timeoutMs = 15000, noThinkingCfg = false) {
  const generationConfig = { temperature: 0.6, maxOutputTokens: 2048 };
  // 關掉「思考」：新版 flash 模型預設會先想很久才回答，這裡的短問題不需要
  if (!noThinkingCfg) generationConfig.thinkingConfig = { thinkingBudget: 0 };
  let res;
  try {
    res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig,
      }),
      signal: AbortSignal.timeout(Math.max(1000, timeoutMs)),   // 卡住太久就中斷，改試下一次
    });
  } catch (e) {
    throw Object.assign(new Error("AI 回應逾時，請再問一次"), { retryable: true });
  }
  const data = await res.json().catch(() => ({}));
  // 有些模型不接受 thinkingConfig，遇到就拿掉再送一次
  if (res.status === 400 && !noThinkingCfg && /think/i.test(data?.error?.message || "")) {
    return callGemini(env, model, prompt, timeoutMs, true);
  }
  if (!res.ok) {
    const msg = data?.error?.message || res.statusText;
    const err = new Error(
      res.status === 429 ? "AI 免費額度暫時用完了，請稍後再試"
      : res.status === 503 ? "AI 伺服器忙線中，請稍後再試"
      : `Gemini 錯誤 ${res.status}：${msg}`
    );
    // 忙線類的錯誤可以等一下重試；其他錯誤（例如 404 模型名稱不能用）直接換下一個模型
    err.retryable = [429, 500, 503, 504].includes(res.status);
    throw Object.assign(err, { status: res.status });
  }
  const text = (data?.candidates?.[0]?.content?.parts || [])
    .map((p) => p.text || "")
    .join("")
    .trim();
  if (!text) throw Object.assign(new Error("AI 沒有回覆內容"), { retryable: true });
  return text;
}

// AI 不能用時，用簡單規則產生建議（展示時的保險）
function ruleBasedAdvice(d) {
  if (!d) return "目前讀不到感測數據，請確認裝置是否在線上。";
  return "（AI 暫時忙線，以下為系統依規則產生的建議）" + adviceTips(d).join("");
}

function adviceTips(d) {
  const tips = [];
  const { temp, humi, lux } = d;
  if (typeof humi === "number") {
    if (humi > 70) tips.push(`濕度 ${humi}% 偏高，衣物和牆面容易發霉，建議開除濕機或冷氣除濕。`);
    else if (humi > LIMITS.humi[1]) tips.push(`濕度 ${humi}% 稍高，可以開窗通風或除濕。`);
    else if (humi < LIMITS.humi[0]) tips.push(`濕度 ${humi}% 偏乾，注意補充水分，可考慮使用加濕器。`);
  }
  if (typeof temp === "number") {
    if (temp > LIMITS.temp[1]) tips.push(`溫度 ${temp}°C 偏高，建議開冷氣或電扇，並多喝水。`);
    else if (temp < LIMITS.temp[0]) tips.push(`溫度 ${temp}°C 偏低，注意保暖。`);
  }
  if (typeof lux === "number" && lux < 50) {
    const h = new Date(new Date().toLocaleString("en-US", { timeZone: "Asia/Taipei" })).getHours();
    if (h >= 7 && h < 22) tips.push(`光照只有 ${lux} lx，看書或工作時建議開燈。`);
  }
  if (!tips.length) tips.push("目前溫濕度都在舒適範圍內，環境狀況良好。");
  return tips;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Telegram 警報（每台裝置分開判斷）----------
async function checkAlerts(env) {
  const devices = await listDevices();
  // 模擬裝置預設不發警報（數據是假的）；info.alerts = true 可以打開
  const watched = devices.filter(({ info }) => (info.simulated ? info.alerts === true : info.alerts !== false));
  await Promise.allSettled(watched.map(({ id, info }) => checkDevice(env, id, info)));
}

async function checkDevice(env, id, info) {
  let d = await fetchJSON(`${devUrl(id)}/latest.json`);
  if (!d && id === DEFAULT_DEVICE) d = await fetchJSON(`${DB_URL}/latest.json`);   // 舊資料還沒搬
  const prev = (await loadState(env, id)) || { temp: "ok", humi: "ok", offline: false };
  const next = { ...prev };
  const messages = [];

  // 1) 裝置離線／恢復上線（從來沒上傳過資料的新裝置不算離線）
  const ageMin = d && typeof d.t === "number" ? (Date.now() - d.t) / 60000 : Infinity;
  next.offline = d ? ageMin > OFFLINE_AFTER_MIN : prev.offline;
  if (next.offline && !prev.offline) {
    messages.push(`📴 裝置離線\n已經 ${isFinite(ageMin) ? Math.round(ageMin) + " 分鐘" : "很久"}沒有收到資料，請檢查電源或 Wi-Fi。`);
  } else if (!next.offline && prev.offline) {
    messages.push("📶 裝置恢復上線，資料重新開始上傳。");
  }

  // 2) 溫濕度超標／恢復（離線時不判斷，避免用舊資料亂發）
  if (!next.offline && d) {
    for (const key of ["temp", "humi"]) {
      if (typeof d[key] !== "number") continue;
      const lv = level(d[key], LIMITS[key], prev[key], HYSTERESIS[key]);
      next[key] = lv;
      if (lv === prev[key]) continue;
      const name = key === "temp" ? "溫度" : "濕度";
      const unit = key === "temp" ? "°C" : "%";
      const v = key === "temp" ? d[key].toFixed(1) : Math.round(d[key]);
      if (lv === "high") messages.push(`⚠️ ${name}偏高：${v}${unit}（上限 ${LIMITS[key][1]}${unit}）`);
      else if (lv === "low") messages.push(`⚠️ ${name}偏低：${v}${unit}（下限 ${LIMITS[key][0]}${unit}）`);
      else messages.push(`✅ ${name}恢復正常：${v}${unit}`);
    }
  }

  if (messages.length) {
    const tips = d && !next.offline ? adviceTips(d) : [];
    const now = new Date().toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false });
    const lines = [
      devName(info, id),
      ...messages,
      "",
      d ? `${next.offline ? "最後一筆：" : ""}🌡 ${fmt(d.temp, 1)}°C　💧 ${fmt(d.humi, 0)}%　☀️ ${fmt(d.lux, 0)} lx` : "",
      ...(tips.length && (next.temp !== "ok" || next.humi !== "ok") ? ["💡 " + tips[0]] : []),
      `🕒 ${now}`,
      `${SITE_URL}device.html?id=${encodeURIComponent(id)}`,
    ].filter((x) => x !== "");
    await sendTelegram(env, lines.join("\n"));
    // App 通知：標題是裝置名稱，內容是發生了什麼 + 目前數值
    const bad = next.offline || next.temp !== "ok" || next.humi !== "ok";
    await pushAll(env, {
      title: devName(info, id),
      body: [messages.join("\n"), d && !next.offline ? `🌡 ${fmt(d.temp, 1)}°C　💧 ${fmt(d.humi, 0)}%` : ""].filter(Boolean).join("\n"),
      url: `${SITE_URL}device.html?id=${encodeURIComponent(id)}`,
      tag: `alert-${id}`,
      urgent: bad,
    });
  }

  if (JSON.stringify(next) !== JSON.stringify(prev)) await saveState(env, id, next);
}

// ---------- 模擬裝置（展示用）----------
// 在網站新增裝置時「板子」選「模擬裝置」，info.simulated 就會是 true，
// 這裡每分鐘幫它產生一筆像真的一樣的數據（白天熱、晚上涼，濕度相反，晚上開燈）。
async function runSimulators(env) {
  if (!env.SIM_PASSWORD) return;   // 沒設定模擬帳號密碼就不跑
  const sims = (await listDevices()).filter(({ info }) => info.simulated);
  if (!sims.length) return;
  const token = await simToken(env);
  if (!token) return;
  await Promise.allSettled(sims.map(async ({ id }) => {
    const row = { ...simulate(id, Date.now()), t: { ".sv": "timestamp" } };
    const body = JSON.stringify(row);
    const opts = (method) => ({ method, body, headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(8000) });
    const r1 = await fetch(`${devUrl(id)}/readings.json?auth=${token}`, opts("POST"));
    const r2 = await fetch(`${devUrl(id)}/latest.json?auth=${token}`, opts("PUT"));
    if (!r1.ok || !r2.ok) console.log("模擬裝置寫入失敗", id, r1.status, r2.status);
  }));
}

// 模擬帳號登入 Firebase，token 有效 1 小時，存在 KV 裡重複使用
async function simToken(env) {
  const KEY = "sim-token";
  if (env.ALERT_KV) {
    const hit = await env.ALERT_KV.get(KEY);
    if (hit) return hit;
  }
  const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${FIREBASE_API_KEY}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: env.SIM_EMAIL || "simulator@weather.local", password: env.SIM_PASSWORD, returnSecureToken: true }),
  });
  const d = await res.json().catch(() => ({}));
  if (!res.ok) { console.log("模擬帳號登入失敗", d.error?.message); return null; }
  if (env.ALERT_KV) await env.ALERT_KV.put(KEY, d.idToken, { expirationTtl: 3000 });   // 50 分鐘後重新登入
  return d.idToken;
}

// 依時間產生一筆數據；每台模擬裝置用自己的 ID 算出不同的「個性」（基準溫度、濕度）
function simulate(id, t) {
  let h = 2166136261;                                       // FNV-1a 雜湊：ID 只差一個字，結果也差很多
  for (const c of id) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0;
  const baseT = 22 + (h % 50) / 10;          // 22.0 ～ 26.9 °C
  const baseH = 50 + ((h >>> 8) % 20);       // 50 ～ 69 %
  const hour = ((t / 3600000) + 8) % 24;     // 台灣時間（小時，含小數）
  const day = Math.sin((2 * Math.PI * (hour - 9)) / 24);   // 下午 3 點最高、凌晨 3 點最低
  const noise = (a) => (Math.random() - 0.5) * 2 * a;

  const temp = baseT + 2.5 * day + noise(0.15);
  const humi = Math.min(95, Math.max(25, baseH - 4 * day + noise(1)));
  const pres = 1011 + 2.5 * Math.sin((2 * Math.PI * t) / (4 * 86400000))   // 幾天一次的天氣變化
             + 0.6 * Math.sin((4 * Math.PI * (hour - 10)) / 24)            // 一天兩次的氣壓潮
             + noise(0.05);
  let lux;
  if (hour > 6.5 && hour < 18) lux = 50 + 450 * Math.sin((Math.PI * (hour - 6.5)) / 11.5) * (0.85 + Math.random() * 0.15);
  else if (hour >= 18 && hour < 23.5) lux = 220 + noise(10);   // 晚上開燈
  else lux = Math.random() * 2;                                // 半夜關燈

  return {
    temp: Math.round(temp * 10) / 10,
    humi: Math.round(humi),
    pres: Math.round(pres * 10) / 10,
    lux: Math.round(lux),
  };
}

// 判斷 ok / high / low（加上遲滯：已經在警報中，要回到範圍內一點點才算恢復）
function level(v, [min, max], prev, h) {
  if (prev === "high" && v > max - h) return "high";
  if (prev === "low" && v < min + h) return "low";
  if (v > max) return "high";
  if (v < min) return "low";
  return "ok";
}

async function sendTelegram(env, text, chatId = env.TELEGRAM_CHAT_ID) {
  if (!env.TELEGRAM_BOT_TOKEN || !chatId) return;   // 沒設定 Telegram 就跳過（App 通知照常）
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
  });
  if (!res.ok) console.log("Telegram 傳送失敗", res.status, await res.text());
}

// 警報狀態存在 KV，每台裝置一筆（沒有設定 KV 時，退而求其次用快取，可能偶爾重複通知）
const stateKey = (id) => `alert-state:${id}`;
async function loadState(env, id) {
  if (env.ALERT_KV) {
    const v = await env.ALERT_KV.get(stateKey(id));
    if (v) return JSON.parse(v);
    if (id === DEFAULT_DEVICE) return JSON.parse((await env.ALERT_KV.get("alert-state")) || "null");   // 改版前的狀態
    return null;
  }
  const hit = await caches.default.match(`https://alert-state.internal/${id}`);
  return hit ? hit.json() : null;
}
async function saveState(env, id, state) {
  if (env.ALERT_KV) return env.ALERT_KV.put(stateKey(id), JSON.stringify(state));
  await caches.default.put(`https://alert-state.internal/${id}`,
    new Response(JSON.stringify(state), { headers: { "Cache-Control": "max-age=86400" } }));
}

const fmt = (v, d) => (typeof v === "number" ? v.toFixed(d) : "--");

// ---------- 每日摘要 ----------
async function buildSummary(env, greeting, device = DEFAULT_DEVICE) {
  const ctx = await loadContext(device);
  const { latest, stats, rows, info } = ctx;
  greeting = `${greeting}\n${devName(info, device)}`;
  const link = `${SITE_URL}device.html?id=${encodeURIComponent(device)}`;
  if (!rows.length) return `${greeting}\n過去 24 小時沒有收到任何資料，請檢查裝置是否在線上。\n${link}`;

  // 超標時間：每筆資料約代表 1 分鐘
  const over = { temp: 0, humi: 0 };
  for (const r of rows) {
    for (const k of ["temp", "humi"]) {
      if (typeof r[k] === "number" && (r[k] > LIMITS[k][1] || r[k] < LIMITS[k][0])) over[k]++;
    }
  }
  const dur = (min) => (min >= 60 ? `${Math.floor(min / 60)} 小時 ${min % 60} 分` : `${min} 分鐘`);
  const range = (k, unit, d) =>
    stats[k] ? `${fmt(stats[k].min, d)}～${fmt(stats[k].max, d)}${unit}（平均 ${fmt(stats[k].avg, d)}）` : "無資料";

  const completeness = Math.min(100, Math.round((rows.length / 1440) * 100));
  const alerts = [];
  if (over.humi) alerts.push(`💧 濕度超標累計 ${dur(over.humi)}`);
  if (over.temp) alerts.push(`🌡 溫度超標累計 ${dur(over.temp)}`);

  // 一句話 AI 總結（AI 忙線就用規則建議）
  let tip;
  try {
    const { text } = await askGemini(env, `${describe(ctx)}

請用一句話（40 字以內）總結過去 24 小時的室內環境，並給一個最重要的建議。不要重複列出數字。`);
    tip = text.replace(/\s+/g, " ");
  } catch {
    tip = latest ? adviceTips(latest)[0] : "保持室內通風，注意溫濕度變化。";
  }

  return [
    greeting,
    `🌡 溫度 ${range("temp", "°C", 1)}`,
    `💧 濕度 ${range("humi", "%", 0)}`,
    `🌀 氣壓 ${range("pres", " hPa", 1)}`,
    ...(alerts.length ? ["⚠️ 超標時間：", ...alerts.map((a) => "　" + a)] : ["✅ 溫濕度都在舒適範圍內"]),
    `📶 資料完整度 ${completeness}%（${rows.length.toLocaleString()}／1,440 筆）`,
    `💡 ${tip}`,
    link,
  ].join("\n");
}

async function sendDailySummary(env) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;   // 沒設定 Telegram 就只發 App 通知
  const devices = await listDevices();
  if (!devices.length) devices.push({ id: DEFAULT_DEVICE, info: {} });
  for (const { id } of devices) {   // 一台一則，依序送出
    await sendTelegram(env, await buildSummary(env, "☀️ 早安！過去 24 小時環境摘要", id));
  }
}

// App 通知版的每日摘要：所有裝置濃縮成一則
async function pushDailySummary(env) {
  const devices = await listDevices();
  const lines = [];
  for (const { id, info } of devices) {
    const { stats, rows } = await loadContext(id);
    if (!rows.length) { lines.push(`${info.name || id}：沒有資料`); continue; }
    const t = stats.temp, h = stats.humi;
    lines.push(`${info.name || id}：${t ? `${fmt(t.min, 1)}～${fmt(t.max, 1)}°C` : "--"}，濕度 ${h ? `${fmt(h.min, 0)}～${fmt(h.max, 0)}%` : "--"}`);
  }
  if (lines.length) await pushAll(env, { title: "☀️ 早安！過去 24 小時摘要", body: lines.join("\n"), url: SITE_URL, tag: "daily" });
}

// ---------- 目前狀態 ----------
async function latestOf(id) {
  let d = await fetchJSON(`${devUrl(id)}/latest.json`);
  if (!d && id === DEFAULT_DEVICE) d = await fetchJSON(`${DB_URL}/latest.json`);   // 舊資料還沒搬
  return d;
}

const tagOf = (d, k) => {
  if (typeof d?.[k] !== "number") return "";
  if (d[k] > LIMITS[k][1]) return " ⚠️偏高";
  if (d[k] < LIMITS[k][0]) return " ⚠️偏低";
  return " ✅";
};

// 單一裝置的詳細狀態
async function buildStatus(device = DEFAULT_DEVICE, info = null) {
  const [d, inf] = await Promise.all([latestOf(device), info ? info : fetchJSON(`${devUrl(device)}/info.json`)]);
  const head = devName(inf, device);
  if (!d) return `${head}\n目前讀不到感測數據。`;
  const ageMin = typeof d.t === "number" ? Math.round((Date.now() - d.t) / 60000) : null;
  const when = typeof d.t === "number"
    ? new Date(d.t).toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })
    : "時間不明";
  const offline = ageMin === null || ageMin > OFFLINE_AFTER_MIN;
  return [
    head,
    `📍 ${when}（${ageMin === null ? "?" : ageMin} 分鐘前）`,
    `🌡 溫度 ${fmt(d.temp, 1)}°C${tagOf(d, "temp")}`,
    `💧 濕度 ${fmt(d.humi, 0)}%${tagOf(d, "humi")}`,
    `🌀 氣壓 ${fmt(d.pres, 1)} hPa`,
    `☀️ 光照 ${fmt(d.lux, 0)} lx`,
    offline ? "📴 裝置：離線（超過 10 分鐘沒有新資料）" : "📶 裝置：在線",
    `💡 ${adviceTips(d)[0]}`,
    `${SITE_URL}device.html?id=${encodeURIComponent(device)}`,
  ].join("\n");
}

// 所有裝置一覽（每台兩行）
async function buildStatusAll() {
  const devices = await listDevices();
  if (!devices.length) return buildStatus(DEFAULT_DEVICE);
  const latest = await Promise.all(devices.map(({ id }) => latestOf(id)));
  const now = new Date().toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const blocks = devices.map(({ id, info }, i) => {
    const d = latest[i];
    const ageMin = d && typeof d.t === "number" ? (Date.now() - d.t) / 60000 : Infinity;
    const online = ageMin <= OFFLINE_AFTER_MIN;
    if (!d) return `${devName(info, id)}　⏳ 還沒有資料`;
    return `${devName(info, id)}　${online ? "📶" : "📴 離線"}\n　🌡 ${fmt(d.temp, 1)}°C${tagOf(d, "temp")}　💧 ${fmt(d.humi, 0)}%${tagOf(d, "humi")}　☀️ ${fmt(d.lux, 0)} lx`;
  });
  return [`📍 所有裝置（${now}）`, "", blocks.join("\n\n"), "", "看單一裝置：/status 裝置名稱", SITE_URL].join("\n");
}

// 從文字裡找有提到哪幾台裝置（名稱或 ID）
function mentioned(devices, text) {
  const t = text.toLowerCase();
  return devices.filter(({ id, info }) => (info.name && t.includes(String(info.name).toLowerCase())) || t.includes(id.toLowerCase()));
}

// ---------- Telegram 機器人（webhook）----------
const HELP_TEXT = `🌤️ 環境監測站機器人
/status         所有裝置目前的狀況
/status 客廳     單一裝置的詳細數據
/summary        過去 24 小時摘要（每台一則）
/summary 客廳    單一裝置的摘要
/help           顯示這段說明

也可以直接打字問我，例如：
「現在適合曬衣服嗎？」「客廳需要開除濕機嗎？」`;

async function handleTelegram(request, env, ctx) {
  // 確認真的是 Telegram 送來的（setWebhook 時設定的 secret_token）
  if (!env.TELEGRAM_WEBHOOK_SECRET ||
      request.headers.get("X-Telegram-Bot-Api-Secret-Token") !== env.TELEGRAM_WEBHOOK_SECRET) {
    return new Response("forbidden", { status: 403 });
  }
  const update = await request.json().catch(() => ({}));
  const msg = update.message || update.edited_message;
  if (!msg || typeof msg.text !== "string") return new Response("ok");

  // 先回 200 給 Telegram，實際的處理（可能要等 AI）放到背景
  ctx.waitUntil(replyTelegram(env, msg).catch((err) =>
    sendTelegram(env, "抱歉，出了點問題：" + (err.message || err), msg.chat.id)));
  return new Response("ok");
}

async function replyTelegram(env, msg) {
  const chatId = msg.chat.id;
  const text = msg.text.trim();
  const cmd = text.startsWith("/") ? text.split(/[\s@]/)[0].toLowerCase() : null;

  if (cmd === "/start" || cmd === "/help") return sendTelegram(env, HELP_TEXT, chatId);
  const arg = cmd ? text.slice(text.split(/\s/)[0].length).trim() : "";
  if (cmd === "/status" || cmd === "/summary") {
    const devices = await listDevices();
    const picked = arg ? mentioned(devices, arg) : [];
    if (arg && !picked.length) {
      return sendTelegram(env, `找不到「${arg}」這台裝置。目前有：${devices.map((d) => d.info.name || d.id).join("、") || "（沒有）"}`, chatId);
    }
    if (cmd === "/status") {
      return sendTelegram(env, picked.length ? await buildStatus(picked[0].id, picked[0].info) : await buildStatusAll(), chatId);
    }
    const list = picked.length ? picked : devices.length ? devices : [{ id: DEFAULT_DEVICE }];
    for (const { id } of list) await sendTelegram(env, await buildSummary(env, "📊 過去 24 小時環境摘要", id), chatId);
    return;
  }
  if (cmd) return sendTelegram(env, "看不懂這個指令 🤔\n\n" + HELP_TEXT, chatId);

  // 一般文字 → 問 AI
  if (text.length > MAX_QUESTION_LENGTH) return sendTelegram(env, `問題太長了（最多 ${MAX_QUESTION_LENGTH} 字）`, chatId);

  // 不是主人的話，限制每分鐘問一次，保護 AI 免費額度
  const isOwner = String(chatId) === String(env.TELEGRAM_CHAT_ID);
  if (!isOwner && env.ALERT_KV) {
    const key = `rl:${chatId}`;
    if (await env.ALERT_KV.get(key)) return sendTelegram(env, "問得太快了，請 1 分鐘後再問 🙏", chatId);
    await env.ALERT_KV.put(key, "1", { expirationTtl: 60 });
  }

  // 問題有提到某台裝置 → 只看那台；沒提到 → 把所有裝置的數據都給 AI
  const devices = await listDevices();
  const picked = mentioned(devices, text);
  const targets = (picked.length ? picked : devices).slice(0, 5);
  if (!targets.length) targets.push({ id: DEFAULT_DEVICE });
  const ctxs = await Promise.all(targets.map(({ id }) => loadContext(id)));
  const prompt = `${ctxs.map(describe).join("\n\n")}

使用者的問題：「${text}」
請根據上面的數據回答，3～5 句話以內；有多台裝置時，請說清楚是哪一台。如果問題和室內環境、天氣、居家生活無關，請禮貌地說明你只能回答環境相關的問題。`;
  try {
    const { text: answer } = await askGemini(env, prompt);
    return sendTelegram(env, "🤖 " + answer, chatId);
  } catch (err) {
    const status = targets.length === 1 ? await buildStatus(targets[0].id, targets[0].info) : await buildStatusAll();
    return sendTelegram(env, `🤖 AI 暫時忙線，先給你目前的狀況：\n\n${status}`, chatId);
  }
}

// =====================================================================
//  App 通知（Web Push）
//  - 金鑰（VAPID）第一次用到時自動產生，存在 KV，不用另外設定 Secret
//  - 訂閱存在 KV：push:<雜湊> → { sub, createdAt }
//  - 推播內容依 RFC 8291 加密（aes128gcm），只有那支手機解得開
// =====================================================================
const PUSH_SUBJECT = "https://lg920731-collab.github.io/weather-station/";   // 給推播伺服器的聯絡資訊
const te = new TextEncoder();

const b64u = {
  enc(buf) {
    let s = "";
    for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  },
  dec(str) {
    const s = atob(String(str).replace(/-/g, "+").replace(/_/g, "/") + "===".slice((String(str).length + 3) % 4));
    return Uint8Array.from(s, (c) => c.charCodeAt(0));
  },
};
const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
};

async function getVapid(env) {
  if (!env.ALERT_KV) throw new Error("需要 ALERT_KV 才能存推播金鑰");
  const saved = await env.ALERT_KV.get("vapid", "json");
  if (saved) return saved;
  const kp = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const vapid = {
    publicKey: b64u.enc(await crypto.subtle.exportKey("raw", kp.publicKey)),
    privateJwk: await crypto.subtle.exportKey("jwk", kp.privateKey),
  };
  await env.ALERT_KV.put("vapid", JSON.stringify(vapid));
  return vapid;
}

// VAPID：用私鑰簽一張 JWT，證明推播是我們發的
async function vapidAuth(env, endpoint) {
  const vapid = await getVapid(env);
  const key = await crypto.subtle.importKey("jwk", vapid.privateJwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const head = b64u.enc(te.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const body = b64u.enc(te.encode(JSON.stringify({
    aud: new URL(endpoint).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 3600,
    sub: PUSH_SUBJECT,
  })));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, te.encode(`${head}.${body}`));
  return `vapid t=${head}.${body}.${b64u.enc(sig)}, k=${vapid.publicKey}`;
}

async function hmac(keyBytes, data) {
  const k = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}
const hkdfExpand = async (prk, info, len) => (await hmac(prk, concat(info, new Uint8Array([1])))).slice(0, len);

// RFC 8291：把通知內容加密成 aes128gcm
async function encryptPayload(sub, payload) {
  const uaPublic = b64u.dec(sub.keys.p256dh);
  const authSecret = b64u.dec(sub.keys.auth);
  const local = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", local.publicKey));
  const uaKey = await crypto.subtle.importKey("raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, local.privateKey, 256));

  const prkKey = await hmac(authSecret, shared);
  const ikm = await hkdfExpand(prkKey, concat(te.encode("WebPush: info\0"), uaPublic, asPublic), 32);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const prk = await hmac(salt, ikm);
  const cek = await hkdfExpand(prk, te.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdfExpand(prk, te.encode("Content-Encoding: nonce\0"), 12);

  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  const plain = concat(te.encode(payload), new Uint8Array([2]));   // 2 = 最後一段
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, plain));

  const rs = new Uint8Array([0, 0, 16, 0]);   // record size 4096
  return concat(salt, rs, new Uint8Array([asPublic.length]), asPublic, cipher);
}

// 推一則通知到一支手機；回傳 HTTP 狀態（404/410 = 訂閱已失效）
async function pushTo(env, sub, msg) {
  const body = await encryptPayload(sub, JSON.stringify(msg));
  const res = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      Authorization: await vapidAuth(env, sub.endpoint),
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      TTL: "86400",
      Urgency: msg.urgent ? "high" : "normal",
    },
    body,
    signal: AbortSignal.timeout(10000),
  });
  return res.status;
}

const pushKey = async (endpoint) =>
  "push:" + b64u.enc(await crypto.subtle.digest("SHA-256", te.encode(endpoint))).slice(0, 32);

// 推給所有開了通知的手機；失效的訂閱順便刪掉
async function pushAll(env, msg) {
  if (!env.ALERT_KV) return 0;
  let keys = [];
  try { ({ keys } = await env.ALERT_KV.list({ prefix: "push:" })); } catch (err) { console.log("讀取訂閱失敗", err.message); return 0; }
  let sent = 0;
  await Promise.allSettled(keys.map(async ({ name }) => {
    const rec = await env.ALERT_KV.get(name, "json");
    if (!rec?.sub) return;
    try {
      const status = await pushTo(env, rec.sub, msg);
      if (status === 404 || status === 410) await env.ALERT_KV.delete(name);
      else if (status < 300) sent++;
      else console.log("推播失敗", status);
    } catch (err) {
      console.log("推播失敗", err.message);
    }
  }));
  return sent;
}

function validSub(sub) {
  return sub && typeof sub.endpoint === "string" && /^https:\/\//.test(sub.endpoint) && sub.endpoint.length < 1000 &&
    sub.keys && typeof sub.keys.p256dh === "string" && typeof sub.keys.auth === "string";
}

async function handlePush(request, env, cors, path) {
  if (path === "/push/key") return json({ publicKey: (await getVapid(env)).publicKey }, 200, cors);
  const body = await request.json().catch(() => ({}));
  if (path === "/push/subscribe") {
    if (!validSub(body.subscription)) return json({ error: "訂閱資料不正確" }, 400, cors);
    await env.ALERT_KV.put(await pushKey(body.subscription.endpoint), JSON.stringify({ sub: body.subscription, createdAt: Date.now() }));
    return json({ ok: true }, 200, cors);
  }
  if (path === "/push/unsubscribe") {
    if (typeof body.endpoint === "string") await env.ALERT_KV.delete(await pushKey(body.endpoint));
    return json({ ok: true }, 200, cors);
  }
  if (path === "/push/test") {
    const rec = typeof body.endpoint === "string" ? await env.ALERT_KV.get(await pushKey(body.endpoint), "json") : null;
    if (!rec) return json({ error: "找不到這支手機的訂閱，請重新開啟通知" }, 404, cors);
    const status = await pushTo(env, rec.sub, {
      title: "🌤️ 環境監測站",
      body: "通知測試成功！溫濕度超標或裝置離線時，會這樣提醒你。",
      url: SITE_URL,
      tag: "test",
    });
    return json({ ok: status < 300, status }, status < 300 ? 200 : 502, cors);
  }
  return json({ error: "找不到這個路徑" }, 404, cors);
}

// =====================================================================
//  室外天氣（氣象署開放資料）
//  GET /outdoor?device=ID[&lat=..&lon=..] → 裝置所在鄉鎮的即時觀測 + 未來 24 小時預報
//  GET /geo?lat=..&lon=..                  → GPS 座標最近的鄉鎮（設定位置用）
//  位置怎麼決定：裝置目前連的 Wi-Fi 有記錄位置 → 用它；是手機熱點 → 用手機 GPS；
//               都沒有 → 用裝置的預設位置（info.place）
// =====================================================================
const CWA_URL = "https://opendata.cwa.gov.tw/api/v1/rest/datastore";
const DEFAULT_PLACE = { county: "新北市", town: "泰山區" };
// 各縣市「鄉鎮天氣預報－未來 3 天」的資料編號
const COUNTY_3DAY = {
  "宜蘭縣": "001", "桃園市": "005", "新竹縣": "009", "苗栗縣": "013", "彰化縣": "017", "南投縣": "021",
  "雲林縣": "025", "嘉義縣": "029", "屏東縣": "033", "臺東縣": "037", "花蓮縣": "041", "澎湖縣": "045",
  "基隆市": "049", "新竹市": "053", "嘉義市": "057", "臺北市": "061", "高雄市": "065", "新北市": "069",
  "臺中市": "073", "臺南市": "077", "連江縣": "081", "金門縣": "085",
};
const tw = (s) => String(s || "").trim().replace(/台/g, "臺");
const ssidKey = (s) => encodeURIComponent(String(s)).replace(/\./g, "%2E");   // Firebase 的 key 不能有 . # $ [ ] /

// 抓氣象署資料，用 Cloudflare 快取（網址不含金鑰）
async function cwa(env, dataset, params = {}, ttl = 600) {
  if (!env.CWA_API_KEY) throw new Error("Worker 還沒設定 CWA_API_KEY");
  const qs = new URLSearchParams(params).toString();
  const cacheKey = new Request(`https://cwa-cache.internal/${dataset}?${qs}`);
  const hit = await caches.default.match(cacheKey);
  if (hit) return hit.json();
  const res = await fetch(`${CWA_URL}/${dataset}?Authorization=${encodeURIComponent(env.CWA_API_KEY)}${qs ? "&" + qs : ""}`,
    { signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw new Error(`氣象署資料讀取失敗（${res.status}）`);
  const data = await res.json();
  await caches.default.put(cacheKey, new Response(JSON.stringify(data), { headers: { "Cache-Control": `max-age=${ttl}` } }));
  return data;
}

// 不分大小寫取欄位（氣象署不同資料集大小寫不太一樣）
function field(obj, ...names) {
  if (!obj || typeof obj !== "object") return undefined;
  for (const n of names) {
    if (n in obj) return obj[n];
    const k = Object.keys(obj).find((x) => x.toLowerCase() === n.toLowerCase());
    if (k) return obj[k];
  }
  return undefined;
}
const num = (v) => { if (v === null || v === undefined || v === "") return null; const n = Number(v); return Number.isFinite(n) && n > -90 ? n : null; };   // -99 = 沒有資料

// 全台自動氣象站（每小時），整理成簡單的陣列
async function stations(env) {
  const data = await cwa(env, "O-A0001-001", {}, 600);
  const list = field(field(data, "records"), "Station") || [];
  return list.map((s) => {
    const geo = field(s, "GeoInfo") || {};
    const coords = field(geo, "Coordinates") || [];
    const c = coords.find((x) => /WGS84/i.test(field(x, "CoordinateName") || "")) || coords[0] || {};
    const we = field(s, "WeatherElement") || {};
    return {
      name: field(s, "StationName"), id: field(s, "StationId"),
      county: tw(field(geo, "CountyName")), town: tw(field(geo, "TownName")),
      lat: num(field(c, "StationLatitude")), lon: num(field(c, "StationLongitude")),
      time: field(field(s, "ObsTime"), "DateTime"),
      temp: num(field(we, "AirTemperature")), humi: num(field(we, "RelativeHumidity")),
      weather: (w => (w && w !== "-99" ? w : null))(field(we, "Weather")),
      rain: num(field(field(we, "Now"), "Precipitation")),
      pres: num(field(we, "AirPressure")),
    };
  }).filter((s) => s.lat !== null && s.lon !== null);
}

// 全台分布圖用：氣溫（自動氣象站）或過去 1 小時雨量（自動雨量站）
async function mapPoints(env, layer) {
  if (layer === "rain") {
    const data = await cwa(env, "O-A0002-001", {}, 600);
    const list = field(field(data, "records"), "Station") || [];
    let time = null;
    const points = [];
    for (const s of list) {
      const geo = field(s, "GeoInfo") || {};
      const coords = field(geo, "Coordinates") || [];
      const c = coords.find((x) => /WGS84/i.test(field(x, "CoordinateName") || "")) || coords[0] || {};
      const lat = num(field(c, "StationLatitude")), lon = num(field(c, "StationLongitude"));
      const re = field(s, "RainfallElement") || {};
      const raw = Number(field(field(re, "Past1hr"), "Precipitation"));
      if (lat === null || lon === null || !Number.isFinite(raw) || raw < -900) continue;   // -998 之類＝儀器沒資料
      const v = raw < 0 ? 0 : raw;   // 有些站用負值代表「沒下雨」
      time = time || field(field(s, "ObsTime"), "DateTime");
      points.push([+lat.toFixed(3), +lon.toFixed(3), v, field(s, "StationName")]);
    }
    return { layer, unit: "mm", time, points };
  }
  const list = await stations(env);
  const ok = list.filter((s) => s.temp !== null);
  return { layer: "temp", unit: "°C", time: ok[0]?.time || null,
    points: ok.map((s) => [+s.lat.toFixed(3), +s.lon.toFixed(3), s.temp, s.name]) };
}

function distKm(a, b, c, d) {
  const R = 6371, r = Math.PI / 180;
  const x = (d - b) * r * Math.cos(((a + c) / 2) * r), y = (c - a) * r;
  return Math.sqrt(x * x + y * y) * R;
}

// 鄉鎮預報：未來 24 小時，每 3 小時一筆
async function townForecast(env, place) {
  const code = COUNTY_3DAY[place.county];
  if (!code) return { points: [], lat: null, lon: null };
  const data = await cwa(env, `F-D0047-${code}`, { LocationName: place.town }, 1800);
  const recs = field(data, "records") || {};
  const groups = field(recs, "Locations") || [];
  const locs = (Array.isArray(groups) ? groups : [groups]).flatMap((g) => field(g, "Location") || []);
  const loc = locs.find((l) => tw(field(l, "LocationName")) === place.town) || locs[0];
  if (!loc) return { points: [], lat: null, lon: null };

  const byTime = new Map();   // 時間 → { temp, humi, pop, wx, code }
  const spans = [];           // 降雨機率是一段時間的值
  for (const el of field(loc, "WeatherElement") || []) {
    for (const t of field(el, "Time") || []) {
      const vals = Object.assign({}, ...(field(t, "ElementValue") || []));
      const at = field(t, "DataTime") || field(t, "StartTime");
      const end = field(t, "EndTime");
      const p = byTime.get(at) || {};
      if (field(vals, "Temperature") !== undefined) p.temp = num(field(vals, "Temperature"));
      if (field(vals, "RelativeHumidity") !== undefined) p.humi = num(field(vals, "RelativeHumidity"));
      if (field(vals, "Weather") !== undefined) { p.wx = field(vals, "Weather"); p.code = field(vals, "WeatherCode"); }
      if (field(vals, "ProbabilityOfPrecipitation") !== undefined) {
        spans.push({ from: Date.parse(at), to: Date.parse(end || at) + 1, pop: num(field(vals, "ProbabilityOfPrecipitation")) });
      }
      byTime.set(at, p);
    }
  }
  const now = Date.now() - 90 * 60 * 1000;
  const points = [...byTime.entries()]
    .map(([at, p]) => ({ t: Date.parse(at), ...p }))
    .filter((p) => Number.isFinite(p.t) && p.t >= now && p.temp !== undefined)
    .filter((p) => ((p.t / 3600000 + 8) % 3 + 3) % 3 === 0)   // 第一天是逐小時，只留每 3 小時一筆
    .sort((a, b) => a.t - b.t)
    .slice(0, 9)
    .map((p) => ({ ...p, pop: spans.find((s) => p.t >= s.from && p.t < s.to)?.pop ?? null }));
  return { points, lat: num(field(loc, "Latitude")), lon: num(field(loc, "Longitude")) };
}

// 裝置現在在哪：Wi-Fi 記錄 → 手機熱點用 GPS → 預設位置
async function placeOfDevice(env, device, lat, lon) {
  const [info, latest] = await Promise.all([
    fetchJSON(`${devUrl(device)}/info.json`), fetchJSON(`${devUrl(device)}/latest.json`),
  ]);
  const ssid = latest?.ssid;
  const wp = ssid ? info?.wifiPlaces?.[ssidKey(ssid)] : null;
  const def = info?.place?.county ? info.place : DEFAULT_PLACE;
  if (wp?.mobile) {
    if (lat !== null && lon !== null) {
      const near = await nearestTown(env, lat, lon);
      if (near) return { ...near, source: "mobile", ssid };
    }
    return { ...(info?.lastMobile?.county ? info.lastMobile : def), source: "mobile-fallback", ssid };
  }
  if (wp?.county) return { county: tw(wp.county), town: tw(wp.town), source: "wifi", ssid };
  return { county: tw(def.county), town: tw(def.town), source: info?.place ? "default" : "builtin", ssid };
}

// 座標 → 鄉鎮：先問內政部國土測繪中心（用真正的行政區界線判斷，免費、不用金鑰）
// 查不到（逾時、被擋）才退回「最近的氣象站在哪個鄉鎮」的舊方法
async function nearestTown(env, lat, lon) {
  const exact = await townByBoundary(lat, lon).catch(() => null);
  if (exact) return exact;
  return nearestStationTown(env, lat, lon);
}

async function townByBoundary(lat, lon) {
  if (lat < 21 || lat > 27 || lon < 117 || lon > 123) return null;          // 不在台灣附近就不用問
  const key = new Request(`https://cache.local/town/${lat.toFixed(4)}/${lon.toFixed(4)}`);
  const hit = await caches.default.match(key);
  if (hit) return hit.json();
  // TownVillagePointQuery1 用戶政的行政區界線；失敗再試地籍版的 TownVillagePointQuery
  for (const api of ["TownVillagePointQuery1", "TownVillagePointQuery"]) {
    try {
      const res = await fetch(`https://api.nlsc.gov.tw/other/${api}/${lon}/${lat}/4326`, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) continue;
      const xml = await res.text();
      const tag = (t) => (xml.match(new RegExp(`<${t}>\\s*([^<]+?)\\s*</${t}>`)) || [])[1];
      const county = tag("ctyName"), town = tag("townName");
      if (!county || !town) continue;
      const out = { county: tw(county), town: tw(town), by: "boundary" };
      await caches.default.put(key, new Response(JSON.stringify(out), { headers: { "Cache-Control": "max-age=2592000" } }));   // 行政區不會變，記 30 天
      return out;
    } catch { /* 換下一個試 */ }
  }
  return null;
}

async function nearestStationTown(env, lat, lon) {
  const list = await stations(env);
  let best = null, bd = Infinity;
  for (const s of list) {
    const d = distKm(lat, lon, s.lat, s.lon);
    if (d < bd && s.county && s.town) { bd = d; best = s; }
  }
  return best ? { county: best.county, town: best.town, km: Math.round(bd * 10) / 10, by: "station" } : null;
}

async function outdoorFor(env, place) {
  const [list, fc] = await Promise.all([stations(env), townForecast(env, place).catch(() => ({ points: [] }))]);
  const ok = (s) => s.temp !== null;
  // 先找同一個鄉鎮的測站；沒有的話找離鄉鎮代表點最近的
  // 國道上的測站（名稱像「國一N039K」）排後面，優先用一般氣象站
  const highway = (s) => /^國\d|[NS]\d{3}K/.test(s.name || "");
  let pick = list.filter((s) => ok(s) && s.county === place.county && s.town === place.town)
    .sort((a, b) => highway(a) - highway(b) || Date.parse(b.time || 0) - Date.parse(a.time || 0))[0];
  if (!pick && fc.lat !== null) {
    let bd = Infinity;
    for (const s of list) if (ok(s)) { const d = distKm(fc.lat, fc.lon, s.lat, s.lon) + (highway(s) ? 3 : 0); if (d < bd) { bd = d; pick = s; } }
  }
  const rainSoon = fc.points.slice(0, 4).find((p) => (p.pop ?? 0) >= 50) || null;
  return {
    place,
    obs: pick ? { station: pick.name, town: pick.town, time: pick.time, temp: pick.temp, humi: pick.humi, weather: pick.weather, rain: pick.rain } : null,
    forecast: fc.points,
    rainSoon: rainSoon ? { t: rainSoon.t, pop: rainSoon.pop } : null,
    updatedAt: Date.now(),
  };
}

async function handleOutdoor(request, env, cors, path) {
  const u = new URL(request.url);
  const lat = num(u.searchParams.get("lat")), lon = num(u.searchParams.get("lon"));
  if (path === "/map") {   // 全台氣溫／雨量分布
    const layer = u.searchParams.get("layer") === "rain" ? "rain" : "temp";
    try { return json(await mapPoints(env, layer), 200, cors); }
    catch (err) { return json({ error: err.message }, 502, cors); }
  }
  if (path === "/geo") {
    if (lat === null || lon === null) return json({ error: "需要 lat、lon" }, 400, cors);
    return json(await nearestTown(env, lat, lon) || { error: "找不到附近的鄉鎮" }, 200, cors);
  }
  if (path === "/outdoor/debug") {   // 檢查氣象署回傳的格式（不含金鑰）
    const ds = u.searchParams.get("ds") || "F-D0047-069";
    const data = await cwa(env, ds, u.searchParams.get("town") ? { LocationName: u.searchParams.get("town") } : {}, 60);
    const show = (o, depth = 0) => {
      if (depth > 5 || o === null || typeof o !== "object") return typeof o === "string" ? o.slice(0, 40) : o;
      if (Array.isArray(o)) return [`(${o.length} 筆)`, show(o[0], depth + 1)];
      return Object.fromEntries(Object.keys(o).slice(0, 15).map((k) => [k, show(o[k], depth + 1)]));
    };
    return json(show(data), 200, cors);
  }
  let place;
  if (u.searchParams.get("county")) place = { county: tw(u.searchParams.get("county")), town: tw(u.searchParams.get("town")), source: "query" };
  else if (u.searchParams.get("device")) place = await placeOfDevice(env, cleanId(u.searchParams.get("device")), lat, lon);
  else if (lat !== null && lon !== null) place = { ...(await nearestTown(env, lat, lon) || DEFAULT_PLACE), source: "gps" };
  else place = { ...DEFAULT_PLACE, source: "builtin" };
  return json(await outdoorFor(env, place), 200, cors);
}

// ---------- 小工具 ----------
function corsHeaders(origin) {
  const allow = ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Vary": "Origin",
  };
}

function json(obj, status, headers) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...headers, "Content-Type": "application/json; charset=utf-8" },
  });
}
