// =====================================================================
//  環境監測站 AI 後端（Cloudflare Worker）
//
//  GET  /advice      → 依照最新感測數據，產生一段環境建議（快取 10 分鐘）
//  POST /ask         → 使用者提問，例如「現在適合曬衣服嗎？」
//
//  需要在 Cloudflare 設定：
//    GEMINI_API_KEY  （Secret，Gemini 金鑰，不會出現在網頁上）
//    GEMINI_MODEL    （選填，文字變數；沒設定就用預設）
//
//  AI 忙線（503）時會自動重試、換備用模型；全部失敗就改用規則判斷，
//  網站不會因為 AI 暫時不能用而整個壞掉。
// =====================================================================

const DB_URL = "https://weather-station-5099b-default-rtdb.asia-southeast1.firebasedatabase.app";
const DEFAULT_MODEL = "gemini-flash-latest";
const FALLBACK_MODELS = ["gemini-flash-lite-latest"];   // 主要模型忙線時改用這些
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

const SYSTEM_PROMPT = `你是「智慧家居環境監測站」的 AI 助理，裝置放在台灣的室內。
你會拿到即時感測數據（溫度、濕度、氣壓、光照）和過去 24 小時的統計。
回答規則：
- 使用繁體中文（台灣用語），語氣親切、精簡、實用
- 先給結論，再給 1～3 個具體可以做的建議（例如開除濕機、開窗通風、開燈）
- 台灣潮濕，特別留意發霉、悶熱、中暑的風險
- 只根據提供的數據判斷；數據不足就直接說，不要編造
- 不要給醫療診斷；不要使用 Markdown 標題或表格
- 感測器是 DHT11，溫度誤差約 ±2°C、濕度約 ±5%，必要時可提醒是估計值`;

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const cors = corsHeaders(origin);

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (origin && !ALLOWED_ORIGINS.includes(origin)) return json({ error: "不允許的來源" }, 403, cors);
    if (!env.GEMINI_API_KEY) return json({ error: "Worker 還沒設定 GEMINI_API_KEY" }, 500, cors);

    const url = new URL(request.url);
    try {
      if (url.pathname === "/advice" && request.method === "GET") return await handleAdvice(request, env, cors);
      if (url.pathname === "/ask" && request.method === "POST") return await handleAsk(request, env, cors);
      if (url.pathname === "/") return json({ ok: true, endpoints: ["GET /advice", "POST /ask"] }, 200, cors);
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

  const ctx = await loadContext();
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

  const body = { advice, source, model, note, data: ctx.latest, generatedAt: Date.now() };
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
  const { text: answer, model } = await askGemini(env, prompt);
  return json({ answer, model, data: ctx.latest }, 200, cors);
}

// ---------- 讀 Firebase：最新值 + 過去 24 小時統計 ----------
async function loadContext() {
  const since = Date.now() - 24 * 3600 * 1000;
  const [latestRes, histRes] = await Promise.all([
    fetch(`${DB_URL}/latest.json`),
    fetch(`${DB_URL}/readings.json?orderBy=%22t%22&startAt=${since}`),
  ]);
  const latest = latestRes.ok ? await latestRes.json() : null;
  const rows = histRes.ok ? Object.values((await histRes.json()) || {}) : [];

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

  return { latest, stats, count: rows.length, presTrend };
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

  for (const model of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const text = await callGemini(env, model, prompt);
        return { text, model };
      } catch (err) {
        lastError = err;
        if (!err.retryable) break;              // 金鑰錯誤之類的問題，重試也沒用，直接換下一個
        if (attempt === 0) await sleep(1200);   // 忙線：等一下再試一次
      }
    }
  }
  throw lastError || new Error("AI 暫時無法使用");
}

async function callGemini(env, model, prompt) {
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { temperature: 0.6, maxOutputTokens: 2048 },
    }),
  });
  const data = await res.json().catch(() => ({}));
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
  return "（AI 暫時忙線，以下為系統依規則產生的建議）" + tips.join("");
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
