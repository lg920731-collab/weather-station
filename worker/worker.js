// =====================================================================
//  環境監測站 AI 後端（Cloudflare Worker）
//
//  GET  /advice      → 依照最新感測數據，產生一段環境建議（快取 10 分鐘）
//  POST /ask         → 使用者提問，例如「現在適合曬衣服嗎？」
//  每 5 分鐘（Cron）  → 檢查數據，超標、恢復、裝置離線時推播到 Telegram
//  每天 08:00（Cron） → 推播過去 24 小時摘要
//  POST /telegram    → Telegram 機器人（/status、/summary、/help，或直接打字問 AI）
//
//  需要在 Cloudflare 設定：
//    GEMINI_API_KEY  （Secret，Gemini 金鑰，不會出現在網頁上）
//    GEMINI_MODEL    （選填，文字變數；沒設定就用預設）
//    TELEGRAM_BOT_TOKEN（Secret，BotFather 給的 token）
//    TELEGRAM_CHAT_ID  （Secret，你自己的 chat id）
//    ALERT_KV          （KV 綁定，記住上一次的警報狀態，避免一直重複通知）
//    TELEGRAM_WEBHOOK_SECRET（Secret，自己設的一串亂碼，確認訊息真的是 Telegram 送來的）
//    Cron Trigger：*/5 * * * *（警報）、0 0 * * *（每日摘要，UTC 0 點 = 台灣早上 8 點）
//
//  AI 忙線（503）時會自動重試、換備用模型；全部失敗就改用規則判斷，
//  網站不會因為 AI 暫時不能用而整個壞掉。
// =====================================================================

const DB_URL = "https://weather-station-5099b-default-rtdb.asia-southeast1.firebasedatabase.app";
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
  // 由 Cloudflare 定時執行：每 5 分鐘檢查警報；每天一次發摘要
  async scheduled(event, env, ctx) {
    const isFrequent = (event.cron || "").startsWith("*/") || (event.cron || "").startsWith("* ");
    ctx.waitUntil(isFrequent ? checkAlerts(env) : sendDailySummary(env));
  },

  async fetch(request, env, ctx) {
    const url0 = new URL(request.url);
    if (url0.pathname === "/telegram" && request.method === "POST") return handleTelegram(request, env, ctx);

    const origin = request.headers.get("Origin") || "";
    const cors = corsHeaders(origin);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: "不允許的來源" }, 403, cors);
    if (!env.GEMINI_API_KEY) return json({ error: "Worker 還沒設定 GEMINI_API_KEY" }, 500, cors);

    const url = new URL(request.url);
    try {
      if (url.pathname === "/advice" && request.method === "GET") return await handleAdvice(request, env, cors);
      if (url.pathname === "/ask" && request.method === "POST") return await handleAsk(request, env, cors);
      if (url.pathname === "/") return json({ ok: true, version: "12/06-workersai", endpoints: ["GET /advice", "POST /ask"] }, 200, cors);
      return json({ error: "找不到這個路徑" }, 404, cors);
    } catch (err) {
      return json({ error: String(err.message || err) }, 500, cors);
    }
  },
};

// ---------- /advice：自動環境建議 ----------
async function handleAdvice(request, env, cors) {
  const cache = caches.default;
  const cacheKey = new Request(new URL("/advice-cache", request.url).toString());
  const hit = await cache.match(cacheKey);
  if (hit) {
    const body = await hit.json();
    return json({ ...body, cached: true }, 200, cors);
  }

  const tStart = Date.now();
  const ctx = await loadContext();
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
  const body = { advice, source, model, note, timing, data: ctx.latest, generatedAt: Date.now() };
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
  let question = "";
  try {
    question = String((await request.json()).question || "").trim();
  } catch {
    return json({ error: "請用 JSON 傳送 {\"question\": \"...\"}" }, 400, cors);
  }
  if (!question) return json({ error: "問題不能是空的" }, 400, cors);
  if (question.length > MAX_QUESTION_LENGTH) return json({ error: `問題太長了（最多 ${MAX_QUESTION_LENGTH} 字）` }, 400, cors);

  const ctx = await loadContext();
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

async function loadContext() {
  const t0 = Date.now();
  const since = t0 - 24 * 3600 * 1000;
  const [latest, hist] = await Promise.all([
    fetchJSON(`${DB_URL}/latest.json`),
    fetchJSON(`${DB_URL}/readings.json?orderBy=%22t%22&startAt=${since}`),
  ]);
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

  return { latest, stats, count: rows.length, presTrend, rows };
}

function describe(ctx) {
  const { latest, stats, count, presTrend } = ctx;
  if (!latest) return "目前讀不到感測數據。";
  const now = new Date().toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false });
  const ageMin = latest.t ? Math.round((Date.now() - latest.t) / 60000) : null;
  const f = (v, d = 1) => (typeof v === "number" ? v.toFixed(d) : "無資料");
  const s = (k, unit, d = 1) =>
    stats[k] ? `最低 ${f(stats[k].min, d)}${unit}、最高 ${f(stats[k].max, d)}${unit}、平均 ${f(stats[k].avg, d)}${unit}` : "無資料";

  return `現在時間（台灣）：${now}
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

// ---------- Telegram 警報 ----------
async function checkAlerts(env) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;

  const res = await fetch(`${DB_URL}/latest.json`);
  const d = res.ok ? await res.json() : null;
  const prev = (await loadState(env)) || { temp: "ok", humi: "ok", offline: false };
  const next = { ...prev };
  const messages = [];

  // 1) 裝置離線／恢復上線
  const ageMin = d && typeof d.t === "number" ? (Date.now() - d.t) / 60000 : Infinity;
  next.offline = ageMin > OFFLINE_AFTER_MIN;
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
      "🌤️ 環境監測站",
      ...messages,
      "",
      d ? `${next.offline ? "最後一筆：" : ""}🌡 ${fmt(d.temp, 1)}°C　💧 ${fmt(d.humi, 0)}%　☀️ ${fmt(d.lux, 0)} lx` : "",
      ...(tips.length && (next.temp !== "ok" || next.humi !== "ok") ? ["💡 " + tips[0]] : []),
      `🕒 ${now}`,
      SITE_URL,
    ].filter((x) => x !== "");
    await sendTelegram(env, lines.join("\n"));
  }

  if (JSON.stringify(next) !== JSON.stringify(prev)) await saveState(env, next);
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
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
  });
  if (!res.ok) console.log("Telegram 傳送失敗", res.status, await res.text());
}

// 警報狀態存在 KV（沒有設定 KV 時，退而求其次用快取，可能偶爾重複通知）
const STATE_KEY = "alert-state";
async function loadState(env) {
  if (env.ALERT_KV) return JSON.parse((await env.ALERT_KV.get(STATE_KEY)) || "null");
  const hit = await caches.default.match("https://alert-state.internal/");
  return hit ? hit.json() : null;
}
async function saveState(env, state) {
  if (env.ALERT_KV) return env.ALERT_KV.put(STATE_KEY, JSON.stringify(state));
  await caches.default.put("https://alert-state.internal/",
    new Response(JSON.stringify(state), { headers: { "Cache-Control": "max-age=86400" } }));
}

const fmt = (v, d) => (typeof v === "number" ? v.toFixed(d) : "--");

// ---------- 每日摘要 ----------
async function buildSummary(env, greeting) {
  const ctx = await loadContext();
  const { latest, stats, rows } = ctx;
  if (!rows.length) return `${greeting}\n過去 24 小時沒有收到任何資料，請檢查裝置是否在線上。\n${SITE_URL}`;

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
    SITE_URL,
  ].join("\n");
}

async function sendDailySummary(env) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  await sendTelegram(env, await buildSummary(env, "☀️ 早安！過去 24 小時環境摘要"));
}

// ---------- 目前狀態 ----------
async function buildStatus() {
  const res = await fetch(`${DB_URL}/latest.json`);
  const d = res.ok ? await res.json() : null;
  if (!d) return "目前讀不到感測數據。";
  const ageMin = typeof d.t === "number" ? Math.round((Date.now() - d.t) / 60000) : null;
  const when = typeof d.t === "number"
    ? new Date(d.t).toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" })
    : "時間不明";
  const tag = (k) => {
    if (typeof d[k] !== "number") return "";
    if (d[k] > LIMITS[k][1]) return "　⚠️ 偏高";
    if (d[k] < LIMITS[k][0]) return "　⚠️ 偏低";
    return "　✅ 正常";
  };
  const offline = ageMin === null || ageMin > OFFLINE_AFTER_MIN;
  return [
    `📍 目前環境（${when}，${ageMin === null ? "?" : ageMin} 分鐘前）`,
    `🌡 溫度 ${fmt(d.temp, 1)}°C${tag("temp")}`,
    `💧 濕度 ${fmt(d.humi, 0)}%${tag("humi")}`,
    `🌀 氣壓 ${fmt(d.pres, 1)} hPa`,
    `☀️ 光照 ${fmt(d.lux, 0)} lx`,
    offline ? "📴 裝置：離線（超過 10 分鐘沒有新資料）" : "📶 裝置：在線",
    `💡 ${adviceTips(d)[0]}`,
    SITE_URL,
  ].join("\n");
}

// ---------- Telegram 機器人（webhook）----------
const HELP_TEXT = `🌤️ 環境監測站機器人
/status  目前的溫濕度、氣壓、光照
/summary 過去 24 小時摘要
/help    顯示這段說明

也可以直接打字問我，例如：
「現在適合曬衣服嗎？」「需要開除濕機嗎？」`;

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
  if (cmd === "/status") return sendTelegram(env, await buildStatus(), chatId);
  if (cmd === "/summary") return sendTelegram(env, await buildSummary(env, "📊 過去 24 小時環境摘要"), chatId);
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

  const ctx = await loadContext();
  const prompt = `${describe(ctx)}

使用者的問題：「${text}」
請根據上面的數據回答，3～5 句話以內。如果問題和室內環境、天氣、居家生活無關，請禮貌地說明你只能回答環境相關的問題。`;
  try {
    const { text: answer } = await askGemini(env, prompt);
    return sendTelegram(env, "🤖 " + answer, chatId);
  } catch (err) {
    return sendTelegram(env, `🤖 AI 暫時忙線，先給你目前的狀況：\n\n${await buildStatus()}`, chatId);
  }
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
