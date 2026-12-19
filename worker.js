/**
 * Cloudflare Worker — daily-video proxy
 *
 * POST /preview  { raw_text }          → generate segments via Gemini
 * POST /assign   { segments, photos }  → AI photo-to-segment assignment via Gemini Vision
 * POST /         { segments_json }     → trigger GitHub Actions with segments
 *
 * GET  /thumb?q=query               → Pexels photo thumbnail URL
 *
 * 學妹全生成佇列（見 docs/muse-queue-spec.md）：
 * POST /muse/jobs                   → 建立任務（X-Invite-Code）
 * GET  /muse/jobs/:id/status        → 查狀態（X-Job-Token）
 * GET  /muse/jobs/:id/assets/:i     → 預覽資產（X-Job-Token，?type=image|clip）
 * POST /muse/jobs/:id/render|cancel → 確認渲染 / 取消（X-Job-Token）
 * GET  /muse/pending                → 公開待處理數量（hook 輪詢，無密鑰）
 * POST /muse/claim                  → agent 原子領任務（Bearer MUSE_AGENT_SECRET）
 * POST /muse/jobs/:id/progress|complete|fail → agent 回報（Bearer + lease_token）
 * PUT  /muse/jobs/:id/assets/:i     → agent 上傳圖/片段（Bearer + X-Lease-Token）
 * GET  /muse/render-assets/:id[/:i] → Actions 下載學妹資產（Bearer RENDER_FETCH_SECRET）
 * cron scheduled                    → 逾時降級掃描
 *
 * Secrets: GITHUB_PAT, GEMINI_API_KEY, PEXELS_API_KEY,
 *          MUSE_AGENT_SECRET, MUSE_INVITE_CODE, MUSE_OWNER_CODE（管理者，免上限＋優先）, RENDER_FETCH_SECRET
 * Bindings: DB (D1), ASSETS (R2) 或 MUSE_KV (Workers KV，免綁卡)；Vars: MUSE_ENABLED, MUSE_DAILY_CAP
 */

const REPO = "sorryxx18/daily-video";
const WORKFLOW = "render.yml";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, authorization, x-invite-code, x-job-token, x-lease-token",
  "Access-Control-Allow-Methods": "GET, POST, PUT, OPTIONS",
};

// 免費額度（12/19 AI Studio 後台）：helium 5/分、20/天（品質最好，留給寫腳本）；3.5-flash-lite 15/分、500/天
const GEMINI_MODELS = [
  "gemini-helium",
  "gemini-3.5-flash-lite",
];
const GEMINI_LITE_MODELS = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"];

// 金鑰放 x-goog-api-key 標頭，不放網址（網址會進日誌）
async function callGemini(apiKey, promptOrParts, models = GEMINI_MODELS) {
  const parts = typeof promptOrParts === "string" ? [{ text: promptOrParts }] : promptOrParts;
  for (const model of models) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      // helium 預設 thinking=high 很慢（短文 30 秒+），寫腳本用 low 就夠
      body: JSON.stringify({
        contents: [{ parts }],
        ...(model === "gemini-helium" ? { generationConfig: { thinkingConfig: { thinkingLevel: "low" } } } : {}),
      }),
    });
    const data = await res.json().catch(() => ({}));
    const text = (data.candidates?.[0]?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || "").join("");
    if (res.ok && text) {
      return { ok: true, text, model };
    }
    const err = data.error?.message || JSON.stringify(data.error || data);
    const busy = [429, 500, 503, 404].includes(res.status) || /quota|RESOURCE_EXHAUSTED|UNAVAILABLE|high demand/i.test(err);
    if (!busy) {
      return { ok: false, error: `${model}: ${err}` };
    }
    // busy / quota / model gone — try next model
  }
  return { ok: false, error: "AI 目前太忙，請過一分鐘再按一次" };
}

function makePrompt(rawText, duration) {
  // ~4.2 spoken Chinese characters per second with the edge-tts voice used in render.py
  // measured: the TTS voice reads ~4.35 characters per second including pauses
  const plan = { 30: [3, 44], 60: [5, 60], 90: [7, 64] }[duration] || [5, 60];
  const [n, chars] = plan;
  const total = n * chars;
  const example = Array.from({ length: n }, (_, i) => `    ["第${i + 1}段口語中文。", "english visual description"]`).join(",\n");
  return `你是臺北市政府消防局的防火宣導短片編劇，要把下面的內容寫成給一般民眾看的宣導短片旁白。

原始內容：
${rawText}

寫作規則：
1. 主題：原始內容第一行若像標題（例如「油鍋起火」），那就是本片主題，全片每一段都要圍繞這個主題；沒有標題就自己判斷最重要的防火觀念當主題。
2. 用途是「教民眾該怎麼做」，不是報新聞。原始內容若是案例或新聞，最多用第一段一兩句當引子（例如「最近大安區瑞安街就有住戶煮飯時油鍋起火」），後面都講正確做法、常見錯誤、平時預防。
3. 案例地點可以保留到「行政區＋路名」當開頭引子（例如「最近大安區瑞安街一棟大樓…」），讓民眾有感；但不寫門牌號碼、樓層戶別、人名、傷者年齡身分、醫院名稱。
4. 內容要符合消防局的正確觀念（例如油鍋起火不能潑水、要關火蓋鍋蓋；小火快逃、濃煙關門）。不確定的事不要寫。
5. 長度（最重要，超過就會被退件）：影片 ${duration || 60} 秒，寫「恰好 ${n} 段」，每段不超過 ${chars} 個字（含標點），全片合計不超過 ${total} 個字。寧可短、只講最重要的 2～3 個觀念，不要解釋原理細節。口語、好念、適合 TTS 朗讀。最後一段收在一句好記的口訣。不寫機關名稱或「關心您」之類的結尾。
6. 每段附一組英文畫面描述（8～15 個英文單字），寫這段畫面上「正確示範」的具體動作，例如 "woman turning off the stove knob and covering a burning pan with a metal lid"。就算這段旁白在講錯誤做法，畫面也只畫正確做法；不畫打叉、不畫字、不畫標語。

輸出格式（只輸出 JSON，不要任何其他文字）：
{
  "category": "🚒 防火宣導",
  "segments": [
${example}
  ]
}`;
}

function parseGeminiJSON(text) {
  let t = text.trim();
  if (t.startsWith("```")) {
    const lines = t.split("\n");
    t = lines.slice(1, lines[lines.length - 1].trim() === "```" ? -1 : lines.length).join("\n");
  }
  return JSON.parse(t.trim());
}

// ── 學妹全生成佇列 ────────────────────────────────────────────────────────────
// 優先序：學妹生圖+生影片 → Cloudflare FLUX → 原版（使用者照片/Pexels），逐段降級。
// 任務文字一律視為不可信資料：本層只做驗證與轉交，不執行其中任何指令。

const MUSE_QUEUE_MAX = 3;
const MUSE_LEASE_MS = 20 * 60 * 1000;
const MUSE_QUEUE_TIMEOUT_MS = 20 * 60 * 1000;
const MUSE_OWNER_QUEUE_TIMEOUT_MS = 45 * 60 * 1000; // 管理員任務多等一點，吃掉學妹排程空檔
const MUSE_RENDER_DONE_CHECK_MS = 3 * 60 * 1000;      // 渲染觸發 3 分鐘後才去查 GitHub 結果
const MUSE_RENDER_GIVEUP_MS = 40 * 60 * 1000;        // 40 分鐘還查不到就直接標完成，避免一直佔「進行中」名額
const MUSE_MAX_ATTEMPTS = 2;
const MUSE_OWNER_MARK = "owner"; // 管理者任務的 ip_hash 標記（領任務時排最前）
const MUSE_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
const MUSE_CLIP_MAX_BYTES = 24 * 1024 * 1024; // KV 單值上限 25MB
const MUSE_ACTIVE_STATUSES = ["queued", "claimed", "generating", "assets_ready", "rendering"];

function jsonRes(obj, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...CORS, ...extraHeaders },
  });
}

function museEnabled(env) {
  return String(env.MUSE_ENABLED ?? "0") === "1";
}

function timingSafeEqual(a, b) {
  const sa = String(a ?? ""), sb = String(b ?? "");
  if (sa.length !== sb.length || sa.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text)));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomToken() {
  return [...crypto.getRandomValues(new Uint8Array(24))]
    .map((b) => b.toString(16).padStart(2, "0")).join("");
}

function taipeiDay(now = Date.now()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(now));
}

function cleanText(s) {
  return String(s ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
}

// 回傳 {segments, category, duration} 或 {error}
function validateMuseJobInput(body) {
  const duration = Number(body?.duration ?? 60);
  if (![30, 60, 90].includes(duration)) return { error: "duration must be 30, 60 or 90" };
  const category = cleanText(body?.category || "🚒 防火宣導");
  if (!category || category.length > 30) return { error: "category too long" };
  const raw = body?.segments;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 7) {
    return { error: "segments must be an array of 1-7 items" };
  }
  const segments = [];
  for (const seg of raw) {
    if (!Array.isArray(seg) || seg.length < 2) return { error: "each segment must be [text, query]" };
    const text = cleanText(seg[0]);
    const query = cleanText(seg[1]);
    if (!text || text.length > 80) return { error: "segment text must be 1-80 chars" };
    if (!query || query.length > 120) return { error: "segment query must be 1-120 chars" };
    segments.push([text, query]);
  }
  return { segments, category, duration, autoRender: body?.auto_render === true };
}

function detectAssetKind(bytes, type) {
  if (type === "clip") {
    // MP4: bytes 4..8 == "ftyp"
    if (bytes.length > 12 && String.fromCharCode(...bytes.slice(4, 8)) === "ftyp") {
      return { ext: "mp4", contentType: "video/mp4" };
    }
    return null;
  }
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ext: "jpg", contentType: "image/jpeg" };
  }
  if (bytes.length > 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { ext: "png", contentType: "image/png" };
  }
  if (bytes.length > 12 &&
      String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
      String.fromCharCode(...bytes.slice(8, 12)) === "WEBP") {
    return { ext: "webp", contentType: "image/webp" };
  }
  return null;
}

function ghHeaders(env) {
  return {
    Authorization: `Bearer ${env.GITHUB_PAT}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "User-Agent": "daily-video-worker/2.0",
  };
}

async function commitFileToRepo(env, path, base64, message) {
  let sha;
  const getRes = await fetch(`https://api.github.com/repos/${REPO}/contents/${path}`, {
    headers: ghHeaders(env),
  });
  if (getRes.ok) sha = (await getRes.json()).sha;
  const putBody = {
    message,
    content: base64,
    committer: { name: "daily-video-worker", email: "worker@daily-video" },
  };
  if (sha) putBody.sha = sha;
  const putRes = await fetch(`https://api.github.com/repos/${REPO}/contents/${path}`, {
    method: "PUT",
    headers: ghHeaders(env),
    body: JSON.stringify(putBody),
  });
  if (!putRes.ok) throw new Error(`commit ${path} failed: ${putRes.status}`);
}

async function triggerWorkflow(env, { segmentsJson, category, bgMode, assetPrefix, sources, museJobId }) {
  const triggerTime = new Date().toISOString();
  const res = await fetch(
    `https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW}/dispatches`,
    {
      method: "POST",
      headers: ghHeaders(env),
      body: JSON.stringify({
        ref: "main",
        inputs: {
          segments_json: segmentsJson,
          category,
          bg_mode: bgMode || "ai",
          asset_prefix: assetPrefix || "",
          sources_json: JSON.stringify(sources || []),
          muse_job_id: museJobId || "",
        },
      }),
    }
  );
  if (!res.ok) throw new Error(`workflow dispatch failed: ${res.status} ${await res.text()}`);
  return triggerTime;
}

function museAssetPrefix(jobId) {
  return `muse_${jobId.slice(0, 8)}_`;
}

async function listMuseAssets(env, jobId) {
  // 回傳 Map: `${index}:${type}` -> R2 key
  const out = new Map();
  if (!env.ASSETS) return out;
  const listed = await env.ASSETS.list({ prefix: `muse/${jobId}/` });
  for (const obj of listed.objects || []) {
    const m = obj.key.match(/seg_(\d+)\.(jpg|png|webp|mp4)$/);
    if (!m) continue;
    const type = m[2] === "mp4" ? "clip" : "image";
    out.set(`${Number(m[1])}:${type}`, obj.key);
  }
  return out;
}

function deriveSources(total, assets, declared) {
  const sources = [];
  for (let i = 0; i < total; i++) {
    if (assets.has(`${i}:clip`)) sources.push("muse_clip");
    else if (assets.has(`${i}:image`)) sources.push("muse_image");
    else if (Array.isArray(declared) && declared[i] === "flux") sources.push("flux");
    else sources.push("flux"); // 未完成段落先走 FLUX，render.py 再降原版
  }
  return sources;
}

// 觸發渲染。學妹資產留在 R2，不 commit 進公開 repo（避免 git 歷史膨脹）；
// GitHub Actions 用 RENDER_FETCH_SECRET 從 /muse/render-assets 下載。
async function triggerMuseRender(env, job, { fallbackReason = null } = {}) {
  const segments = JSON.parse(job.segments_json);
  const assets = await listMuseAssets(env, job.id);
  const prefix = museAssetPrefix(job.id);
  const declared = job.sources_json ? JSON.parse(job.sources_json) : null;
  const sources = deriveSources(segments.length, assets, declared);
  const triggerTime = await triggerWorkflow(env, {
    segmentsJson: job.segments_json,
    category: job.category,
    bgMode: "muse",
    assetPrefix: prefix,
    sources,
    museJobId: job.id,
  });
  const now = Date.now();
  await env.DB.prepare(
    "UPDATE muse_jobs SET status = ?, render_trigger_time = ?, fallback_reason = ?, sources_json = ?, updated_at = ? WHERE id = ?"
  ).bind(fallbackReason ? "fallback" : "rendering", triggerTime, fallbackReason,
         JSON.stringify(sources), now, job.id).run();
  return { triggerTime, sources };
}

async function getMuseJob(env, id) {
  return env.DB.prepare("SELECT * FROM muse_jobs WHERE id = ?").bind(id).first();
}

async function verifyJobToken(env, request, id) {
  const job = await getMuseJob(env, id);
  if (!job) return { error: jsonRes({ error: "job not found" }, 404) };
  const token = request.headers.get("x-job-token") || "";
  if (!timingSafeEqual(await sha256Hex(token), job.job_token_hash)) {
    return { error: jsonRes({ error: "invalid job token" }, 403) };
  }
  return { job };
}

function requireRender(env, request) {
  const auth = request.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  return Boolean(env.RENDER_FETCH_SECRET) && timingSafeEqual(token, env.RENDER_FETCH_SECRET);
}

function requireAgent(env, request) {
  const auth = request.headers.get("authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  return Boolean(env.MUSE_AGENT_SECRET) && timingSafeEqual(token, env.MUSE_AGENT_SECRET);
}

async function verifyLease(env, request, id, bodyLease) {
  const job = await getMuseJob(env, id);
  if (!job) return { error: jsonRes({ error: "job not found" }, 404) };
  const lease = bodyLease || request.headers.get("x-lease-token") || "";
  if (!job.lease_token || !timingSafeEqual(lease, job.lease_token)) {
    return { error: jsonRes({ error: "invalid lease" }, 403) };
  }
  if (job.lease_expires && job.lease_expires < Date.now()) {
    return { error: jsonRes({ error: "lease expired" }, 409) };
  }
  return { job };
}

async function handleMuse(request, env, url) {
  const path = url.pathname;

  // 公開待處理數量（hook 輪詢；不含任何任務內容）
  if (request.method === "GET" && path === "/muse/pending") {
    if (!env.DB) return jsonRes({ pending: 0 });
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM muse_jobs WHERE status = 'queued'"
    ).first();
    // 學妹 hook 查詢時記下時間（網頁用 ?view=1 查，不算學妹上線）；30 秒內最多寫一次
    let agentSeen = null;
    try {
      if (!url.searchParams.has("view")) {
        const t = Date.now();
        await env.DB.prepare("UPDATE muse_meta SET v = ? WHERE k = 'agent_seen' AND v < ?").bind(t, t - 30000).run();
      }
      const seen = await env.DB.prepare("SELECT v FROM muse_meta WHERE k = 'agent_seen'").first();
      agentSeen = seen?.v || null;
    } catch (e) { /* muse_meta 不存在時忽略 */ }
    return jsonRes({ pending: row?.n ?? 0, agent_seen: agentSeen }, 200, { "Cache-Control": "max-age=30" });
  }

  if (!env.DB || !env.ASSETS) return jsonRes({ error: "muse queue not configured (DB/ASSETS binding missing)" }, 503);

  // ── 渲染端（GitHub Actions）下載學妹資產：Bearer RENDER_FETCH_SECRET ──
  const ra = path.match(/^\/muse\/render-assets\/([A-Za-z0-9-]{8,64})(?:\/(\d{1,2}))?$/);
  if (request.method === "GET" && ra) {
    if (!requireRender(env, request)) return jsonRes({ error: "unauthorized" }, 401);
    const job = await getMuseJob(env, ra[1]);
    if (!job) return jsonRes({ error: "job not found" }, 404);
    const assets = await listMuseAssets(env, job.id);
    if (ra[2] === undefined) {
      const files = [...assets].map(([key, r2Key]) => {
        const [index, type] = key.split(":");
        return { index: Number(index), type, ext: r2Key.split(".").pop() };
      }).sort((a, b) => a.index - b.index || a.type.localeCompare(b.type));
      return jsonRes({ prefix: museAssetPrefix(job.id), files });
    }
    const type = url.searchParams.get("type") === "clip" ? "clip" : "image";
    const r2Key = assets.get(`${Number(ra[2])}:${type}`);
    const obj = r2Key ? await env.ASSETS.get(r2Key) : null;
    if (!obj) return jsonRes({ error: "asset not found" }, 404);
    return new Response(obj.body, {
      headers: { "Content-Type": obj.httpMetadata?.contentType || "application/octet-stream" },
    });
  }

  // ── 建立任務 ──
  if (request.method === "POST" && path === "/muse/jobs") {
    if (!museEnabled(env)) return jsonRes({ error: "學妹全生成目前未開放" }, 503);
    const code = request.headers.get("x-invite-code") || "";
    // 管理者碼：不算每日上限、不受「一人一個進行中」限制、優先被學妹領走
    const isOwner = !!env.MUSE_OWNER_CODE && timingSafeEqual(code, env.MUSE_OWNER_CODE);
    if (!isOwner && (!env.MUSE_INVITE_CODE || !timingSafeEqual(code, env.MUSE_INVITE_CODE))) {
      return jsonRes({ error: "邀請碼錯誤" }, 403);
    }
    let body;
    try { body = await request.json(); } catch { return jsonRes({ error: "Invalid JSON" }, 400); }
    const v = validateMuseJobInput(body);
    if (v.error) return jsonRes({ error: v.error }, 400);

    const pendingRow = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM muse_jobs WHERE status = 'queued'"
    ).first();
    if (!isOwner && (pendingRow?.n ?? 0) >= MUSE_QUEUE_MAX) {
      return jsonRes({ error: "學妹排隊已滿，請稍後或改用 Cloudflare 快速模式" }, 429);
    }

    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    const ipHash = isOwner ? MUSE_OWNER_MARK : await sha256Hex(ip);
    const activeRow = await env.DB.prepare(
      `SELECT COUNT(*) AS n FROM muse_jobs WHERE ip_hash = ? AND status IN (${MUSE_ACTIVE_STATUSES.map(() => "?").join(",")})`
    ).bind(ipHash, ...MUSE_ACTIVE_STATUSES).first();
    if (!isOwner && (activeRow?.n ?? 0) >= 1) return jsonRes({ error: "你已有一個進行中的學妹任務" }, 429);

    const cap = Math.max(1, Number(env.MUSE_DAILY_CAP ?? 3) || 3);
    const day = taipeiDay();
    const counter = isOwner ? { jobs_created: 0 } : await env.DB.prepare(
      `INSERT INTO muse_daily_counter (day, jobs_created) VALUES (?, 1)
       ON CONFLICT(day) DO UPDATE SET jobs_created = jobs_created + 1
       WHERE jobs_created < ? RETURNING jobs_created`
    ).bind(day, cap).first();
    if (!counter) return jsonRes({ error: "今日學妹額度已用完，請改用 Cloudflare 快速模式" }, 429);

    const id = crypto.randomUUID();
    const jobToken = randomToken();
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO muse_jobs (id, job_token_hash, status, category, segments_json, duration,
         auto_render, progress_images, progress_clips, attempts, ip_hash, created_at, updated_at)
       VALUES (?, ?, 'queued', ?, ?, ?, ?, 0, 0, 0, ?, ?, ?)`
    ).bind(id, await sha256Hex(jobToken), v.category, JSON.stringify(v.segments),
           v.duration, (v.autoRender || isOwner) ? 1 : 0, ipHash, now, now).run();

    return jsonRes({
      job_id: id,
      job_token: jobToken,
      queue_position: (pendingRow?.n ?? 0) + 1,
      eta_hint: "學妹全生成約 5～15 分鐘",
    }, 201);
  }

  // ── agent 領任務（原子）──
  if (request.method === "POST" && path === "/muse/claim") {
    if (!requireAgent(env, request)) return jsonRes({ error: "unauthorized" }, 401);
    for (let attempt = 0; attempt < 3; attempt++) {
      const candidate = await env.DB.prepare(
        "SELECT * FROM muse_jobs WHERE status = 'queued' ORDER BY (ip_hash = 'owner') DESC, created_at ASC LIMIT 1"
      ).first();
      if (!candidate) return new Response(null, { status: 204, headers: CORS });
      const leaseToken = randomToken();
      const now = Date.now();
      const res = await env.DB.prepare(
        `UPDATE muse_jobs SET status = 'claimed', lease_token = ?, lease_expires = ?, updated_at = ?
         WHERE id = ? AND status = 'queued'`
      ).bind(leaseToken, now + MUSE_LEASE_MS, now, candidate.id).run();
      if ((res?.meta?.changes ?? 0) === 1) {
        return jsonRes({
          job_id: candidate.id,
          lease_token: leaseToken,
          lease_expires: now + MUSE_LEASE_MS,
          category: candidate.category,
          duration: candidate.duration,
          segments: JSON.parse(candidate.segments_json),
          auto_render: candidate.auto_render === 1,
          attempts: candidate.attempts,
        });
      }
      // 被別人領走，重試下一筆
    }
    return new Response(null, { status: 204, headers: CORS });
  }

  const jobMatch = path.match(/^\/muse\/jobs\/([^/]+)(?:\/(status|render|cancel|progress|complete|fail))?$/);
  const assetMatch = path.match(/^\/muse\/jobs\/([^/]+)\/assets\/(\d+)$/);

  // ── 資產上傳（agent）/ 預覽（前端）──
  if (assetMatch) {
    const [, id, indexStr] = assetMatch;
    const index = Number(indexStr);
    const type = url.searchParams.get("type") === "clip" ? "clip" : "image";

    if (request.method === "PUT") {
      if (!requireAgent(env, request)) return jsonRes({ error: "unauthorized" }, 401);
      const { job, error } = await verifyLease(env, request, id);
      if (error) return error;
      const total = JSON.parse(job.segments_json).length;
      if (index < 0 || index >= total) return jsonRes({ error: "asset index out of range" }, 400);
      const buf = new Uint8Array(await request.arrayBuffer());
      const maxBytes = type === "clip" ? MUSE_CLIP_MAX_BYTES : MUSE_IMAGE_MAX_BYTES;
      if (buf.length === 0 || buf.length > maxBytes) {
        return jsonRes({ error: `asset size must be 1..${maxBytes} bytes` }, 413);
      }
      const kind = detectAssetKind(buf, type);
      if (!kind) return jsonRes({ error: "asset magic bytes do not match declared type" }, 415);
      const key = `muse/${id}/seg_${String(index).padStart(2, "0")}.${kind.ext}`;
      await env.ASSETS.put(key, buf, { httpMetadata: { contentType: kind.contentType } });
      await env.DB.prepare(
        "UPDATE muse_jobs SET status = 'generating', lease_expires = ?, updated_at = ? WHERE id = ?"
      ).bind(Date.now() + MUSE_LEASE_MS, Date.now(), id).run();
      return jsonRes({ ok: true, key, type, index });
    }

    if (request.method === "GET") {
      const { job, error } = await verifyJobToken(env, request, id);
      if (error) return error;
      const assets = await listMuseAssets(env, id);
      const key = assets.get(`${index}:${type}`);
      if (!key) return jsonRes({ error: "asset not ready" }, 404);
      const obj = await env.ASSETS.get(key);
      if (!obj) return jsonRes({ error: "asset not found" }, 404);
      return new Response(obj.body, {
        headers: {
          "Content-Type": obj.httpMetadata?.contentType || (type === "clip" ? "video/mp4" : "image/jpeg"),
          "Cache-Control": "private, max-age=300",
          ...CORS,
        },
      });
    }
    return jsonRes({ error: "method not allowed" }, 405);
  }

  if (!jobMatch) return jsonRes({ error: "not found" }, 404);
  const [, id, action] = jobMatch;

  // ── 前端：狀態查詢 ──
  if (request.method === "GET" && action === "status") {
    const { job, error } = await verifyJobToken(env, request, id);
    if (error) return error;
    const total = JSON.parse(job.segments_json).length;
    let queuePosition = null;
    if (job.status === "queued") {
      const row = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM muse_jobs WHERE status = 'queued' AND created_at < ?"
      ).bind(job.created_at).first();
      queuePosition = (row?.n ?? 0) + 1;
    }
    const assets = await listMuseAssets(env, id);
    return jsonRes({
      job_id: id,
      status: job.status,
      category: job.category,
      total,
      progress_images: job.progress_images,
      progress_clips: job.progress_clips,
      queue_position: queuePosition,
      sources: job.sources_json ? JSON.parse(job.sources_json) : deriveSources(total, assets, null),
      assets_ready: [...assets.keys()],
      render_trigger_time: job.render_trigger_time,
      fallback_reason: job.fallback_reason,
    });
  }

  // ── 前端：確認渲染 / 取消 ──
  if (request.method === "POST" && (action === "render" || action === "cancel")) {
    const { job, error } = await verifyJobToken(env, request, id);
    if (error) return error;
    if (action === "cancel") {
      if (!["queued", "claimed", "generating"].includes(job.status)) {
        return jsonRes({ error: `cannot cancel in status ${job.status}` }, 409);
      }
      await env.DB.prepare(
        "UPDATE muse_jobs SET status = 'cancelled', lease_token = NULL, updated_at = ? WHERE id = ?"
      ).bind(Date.now(), id).run();
      return jsonRes({ ok: true, status: "cancelled" });
    }
    if (job.status !== "assets_ready") {
      return jsonRes({ error: `cannot render in status ${job.status}` }, 409);
    }
    try {
      const { triggerTime, sources } = await triggerMuseRender(env, job);
      return jsonRes({ ok: true, status: "rendering", render_trigger_time: triggerTime, sources });
    } catch (e) {
      return jsonRes({ error: `render trigger failed: ${e.message}` }, 502);
    }
  }

  // ── agent：progress / complete / fail ──
  if (request.method === "POST" && ["progress", "complete", "fail"].includes(action)) {
    if (!requireAgent(env, request)) return jsonRes({ error: "unauthorized" }, 401);
    let body = {};
    try { body = await request.json(); } catch { /* 允許空 body */ }
    const { job, error } = await verifyLease(env, request, id, body.lease_token);
    if (error) return error;
    const total = JSON.parse(job.segments_json).length;
    const now = Date.now();

    if (action === "progress") {
      // 進度以實際收到的檔案為準，不採信回報數字（12/19 學妹回報少算一段）
      const got = await listMuseAssets(env, id);
      const keys = [...got.keys()];
      const pi = Math.min(total, keys.filter((k) => k.endsWith(":image")).length);
      const pc = Math.min(total, keys.filter((k) => k.endsWith(":clip")).length);
      await env.DB.prepare(
        `UPDATE muse_jobs SET status = 'generating', progress_images = ?, progress_clips = ?,
           lease_expires = ?, updated_at = ? WHERE id = ?`
      ).bind(pi, pc, now + MUSE_LEASE_MS, now, id).run();
      return jsonRes({ ok: true, progress_images: pi, progress_clips: pc });
    }

    if (action === "complete") {
      const assets = await listMuseAssets(env, id);
      for (let i = 0; i < total; i++) {
        if (!assets.has(`${i}:image`) && !assets.has(`${i}:clip`)) {
          return jsonRes({ error: `segment ${i} has no asset yet` }, 409);
        }
      }
      const sources = deriveSources(total, assets, body.sources);
      await env.DB.prepare(
        `UPDATE muse_jobs SET status = 'assets_ready', progress_images = ?, progress_clips = ?,
           sources_json = ?, lease_token = NULL, updated_at = ? WHERE id = ?`
      ).bind(
        [...assets.keys()].filter((k) => k.endsWith(":image")).length,
        [...assets.keys()].filter((k) => k.endsWith(":clip")).length,
        JSON.stringify(sources), now, id
      ).run();
      if (job.auto_render === 1) {
        try {
          const fresh = await getMuseJob(env, id);
          const { triggerTime } = await triggerMuseRender(env, fresh);
          return jsonRes({ ok: true, status: "rendering", render_trigger_time: triggerTime, sources });
        } catch (e) {
          return jsonRes({ error: `render trigger failed: ${e.message}` }, 502);
        }
      }
      return jsonRes({ ok: true, status: "assets_ready", sources });
    }

    // fail：未達上限回佇列，達上限逐段降級渲染（已完成資產保留）
    const attempts = job.attempts + 1;
    const reason = cleanText(body.reason_code || "agent_fail").slice(0, 60);
    if (attempts < MUSE_MAX_ATTEMPTS) {
      await env.DB.prepare(
        `UPDATE muse_jobs SET status = 'queued', attempts = ?, lease_token = NULL,
           lease_expires = NULL, fallback_reason = ?, updated_at = ? WHERE id = ?`
      ).bind(attempts, reason, now, id).run();
      return jsonRes({ ok: true, status: "queued", attempts });
    }
    await env.DB.prepare(
      "UPDATE muse_jobs SET attempts = ?, lease_token = NULL, updated_at = ? WHERE id = ?"
    ).bind(attempts, now, id).run();
    try {
      const fresh = await getMuseJob(env, id);
      const { triggerTime, sources } = await triggerMuseRender(env, fresh, { fallbackReason: reason });
      return jsonRes({ ok: true, status: "fallback", render_trigger_time: triggerTime, sources });
    } catch (e) {
      return jsonRes({ error: `fallback render failed: ${e.message}` }, 502);
    }
  }

  return jsonRes({ error: "not found" }, 404);
}

// cron：逾時降級 + 過期清理
// 刪 public/ 裡 2 天前的使用者照片（user_YYYYMMDDxxxxxx_NN.ext）與舊版 user_bg_NN.ext。
// 每次最多刪 USER_PHOTO_CLEANUP_MAX 個，避免超過 Worker 子請求上限。
const USER_PHOTO_CLEANUP_MAX = 20;
async function cleanupOldUserPhotos(env, now = Date.now()) {
  if (!env.GITHUB_PAT) return 0;
  const listRes = await fetch(`https://api.github.com/repos/${REPO}/contents/public`, { headers: ghHeaders(env) });
  if (!listRes.ok) return 0;
  const files = await listRes.json();
  if (!Array.isArray(files)) return 0;
  const cutoff = Number(taipeiDay(now - 2 * 24 * 60 * 60 * 1000).replaceAll("-", ""));
  const stale = files.filter((f) => {
    const m = /^user_(\d{8})[0-9a-f]{6}_\d{2}\.(jpe?g|png|webp)$/.exec(f.name);
    if (m) return Number(m[1]) < cutoff;
    return /^user_bg_\d{2}\.(jpe?g|png|webp)$/.test(f.name);
  }).slice(0, USER_PHOTO_CLEANUP_MAX);
  let deleted = 0;
  for (const f of stale) {
    const res = await fetch(`https://api.github.com/repos/${REPO}/contents/${f.path}`, {
      method: "DELETE",
      headers: ghHeaders(env),
      body: JSON.stringify({
        message: `cleanup: remove old user photo ${f.name}`,
        sha: f.sha,
        committer: { name: "daily-video-worker", email: "worker@daily-video" },
      }),
    });
    if (res.ok) deleted++;
  }
  return deleted;
}

async function markRenderedJobs(env, now) {
  const rows = await env.DB.prepare(
    "SELECT id, render_trigger_time, updated_at FROM muse_jobs WHERE status = 'rendering' AND render_trigger_time IS NOT NULL AND updated_at < ?"
  ).bind(now - MUSE_RENDER_DONE_CHECK_MS).all();
  const jobs = rows.results || [];
  if (!jobs.length) return;
  let runs = [];
  if (env.GITHUB_PAT) {
    const since = new Date(Math.min(...jobs.map((j) => Date.parse(j.render_trigger_time))) - 60000).toISOString();
    const res = await fetch(
      `https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW}/runs?event=workflow_dispatch&per_page=30&created=>=${since}`,
      { headers: ghHeaders(env) });
    if (res.ok) runs = (await res.json()).workflow_runs || [];
  }
  for (const j of jobs) {
    const t = Date.parse(j.render_trigger_time);
    const run = runs.find((r) => Math.abs(Date.parse(r.created_at) - t) < 90000 && r.status === "completed");
    const giveUp = now - t > MUSE_RENDER_GIVEUP_MS;
    if (!run && !giveUp) continue;
    const status = run && run.conclusion !== "success" ? "failed" : "done";
    await env.DB.prepare("UPDATE muse_jobs SET status = ?, updated_at = ? WHERE id = ? AND status = 'rendering'")
      .bind(status, now, j.id).run();
  }
}

async function museScheduled(env) {
  if (!env.DB || !env.ASSETS) return;
  const now = Date.now();

  // 排隊逾時 → 降級渲染（全部段落從 FLUX 層開始）
  const staleQueued = await env.DB.prepare(
    "SELECT * FROM muse_jobs WHERE status = 'queued' AND created_at < ? AND (ip_hash != 'owner' OR created_at < ?)"
  ).bind(now - MUSE_QUEUE_TIMEOUT_MS, now - MUSE_OWNER_QUEUE_TIMEOUT_MS).all();
  for (const job of staleQueued.results || []) {
    try { await triggerMuseRender(env, job, { fallbackReason: "queue_timeout" }); }
    catch (e) { console.error("muse fallback failed", job.id, e.message); }
  }

  // 渲染中 → 查 GitHub Actions 結果，標記完成（不然一直佔「進行中」名額）
  try { await markRenderedJobs(env, now); } catch (e) { console.error("mark rendered failed", e.message); }

  // lease 逾時 → 回佇列或降級
  const staleLeases = await env.DB.prepare(
    "SELECT * FROM muse_jobs WHERE status IN ('claimed','generating') AND lease_expires < ?"
  ).bind(now).all();
  for (const job of staleLeases.results || []) {
    const attempts = job.attempts + 1;
    if (attempts < MUSE_MAX_ATTEMPTS) {
      await env.DB.prepare(
        `UPDATE muse_jobs SET status = 'queued', attempts = ?, lease_token = NULL,
           lease_expires = NULL, fallback_reason = 'lease_expired', updated_at = ? WHERE id = ?`
      ).bind(attempts, now, job.id).run();
    } else {
      await env.DB.prepare(
        "UPDATE muse_jobs SET attempts = ?, lease_token = NULL, updated_at = ? WHERE id = ?"
      ).bind(attempts, now, job.id).run();
      try {
        const fresh = await getMuseJob(env, job.id);
        await triggerMuseRender(env, fresh, { fallbackReason: "lease_expired" });
      } catch (e) { console.error("muse fallback failed", job.id, e.message); }
    }
  }

  // assets_ready 逾 24 小時未確認 → 過期並刪 R2 資產
  const staleReady = await env.DB.prepare(
    "SELECT * FROM muse_jobs WHERE status = 'assets_ready' AND updated_at < ?"
  ).bind(now - 24 * 60 * 60 * 1000).all();
  for (const job of staleReady.results || []) {
    const listed = await env.ASSETS.list({ prefix: `muse/${job.id}/` });
    for (const obj of listed.objects || []) await env.ASSETS.delete(obj.key);
    await env.DB.prepare(
      "UPDATE muse_jobs SET status = 'expired', updated_at = ? WHERE id = ?"
    ).bind(now, job.id).run();
  }

  // 終態 metadata 保留 30 天
  await env.DB.prepare(
    `DELETE FROM muse_jobs WHERE status IN ('done','fallback','failed','cancelled','expired')
       AND updated_at < ?`
  ).bind(now - 30 * 24 * 60 * 60 * 1000).run();
}

// ── 資產儲存：有 R2（ASSETS）就用 R2；沒有就用 Workers KV（MUSE_KV，免綁卡）包成同樣介面 ──
const MUSE_KV_TTL_S = 7 * 24 * 3600; // 7 天自動刪除
function kvAsR2(kv) {
  return {
    async put(key, buf, opts = {}) {
      await kv.put(key, buf, {
        expirationTtl: MUSE_KV_TTL_S,
        metadata: { contentType: opts.httpMetadata?.contentType || "application/octet-stream" },
      });
    },
    async get(key) {
      const { value, metadata } = await kv.getWithMetadata(key, "arrayBuffer");
      if (value === null) return null;
      return { body: value, httpMetadata: { contentType: metadata?.contentType } };
    },
    async list({ prefix }) {
      const objects = []; let cursor;
      do {
        const r = await kv.list({ prefix, cursor });
        for (const k of r.keys) objects.push({ key: k.name });
        cursor = r.list_complete ? undefined : r.cursor;
      } while (cursor);
      return { objects };
    },
    async delete(key) { await kv.delete(key); },
  };
}
function withAssets(env) {
  if (env.ASSETS || !env.MUSE_KV) return env;
  return { ...env, ASSETS: kvAsR2(env.MUSE_KV) };
}

// ── lazy tick：免費方案 cron 名額已滿，改在請求時順便跑排程工作（D1 原子更新確保同時只有一個請求執行）──
const MUSE_TICK_MS = 5 * 60 * 1000;
const MUSE_CLEANUP_MS = 60 * 60 * 1000;
async function claimSlot(env, k, everyMs, now) {
  const r = await env.DB.prepare("UPDATE muse_meta SET v = ? WHERE k = ? AND v < ?")
    .bind(now, k, now - everyMs).run();
  return (r?.meta?.changes || 0) > 0;
}
async function lazyTick(env) {
  if (!env.DB) return;
  const now = Date.now();
  try {
    if (await claimSlot(env, "tick", MUSE_TICK_MS, now)) await museScheduled(env);
    if (await claimSlot(env, "cleanup", MUSE_CLEANUP_MS, now)) await cleanupOldUserPhotos(env, now);
  } catch (e) {
    console.error("lazy tick failed", e?.message || e);
  }
}

export default {
  async fetch(request, env, ctx) {
    env = withAssets(env);
    if (ctx?.waitUntil) ctx.waitUntil(lazyTick(env));
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    const url = new URL(request.url);

    if (url.pathname.startsWith("/muse/")) return handleMuse(request, env, url);

    // ── GET /thumb?q=query — Pexels photo thumbnail ───────────────────────────
    if (request.method === "GET" && url.pathname === "/thumb") {
      const q = url.searchParams.get("q") || "";
      if (!q) return new Response(JSON.stringify({ url: null }), { headers: { "Content-Type": "application/json", ...CORS } });
      if (!env.PEXELS_API_KEY) return new Response(JSON.stringify({ url: null }), { headers: { "Content-Type": "application/json", ...CORS } });
      try {
        const pexRes = await fetch(
          `https://api.pexels.com/v1/search?query=${encodeURIComponent(q)}&per_page=1&orientation=landscape`,
          { headers: { Authorization: env.PEXELS_API_KEY } }
        );
        const pexData = await pexRes.json();
        const photo = pexData.photos?.[0];
        return new Response(JSON.stringify({ url: photo?.src?.medium || null }), {
          headers: { "Content-Type": "application/json", ...CORS },
        });
      } catch {
        return new Response(JSON.stringify({ url: null }), { headers: { "Content-Type": "application/json", ...CORS } });
      }
    }

    if (request.method !== "POST") return new Response("Method not allowed", { status: 405, headers: CORS });

    let body;
    try { body = await request.json(); } catch {
      return new Response(JSON.stringify({ error: "Invalid JSON" }), { status: 400, headers: { "Content-Type": "application/json", ...CORS } });
    }

    // ── /assign — AI photo assignment via Gemini Vision ───────────────────────
    if (url.pathname === "/assign") {
      const segments = body.segments;
      const photos = body.photos;
      if (!segments || !photos || photos.length === 0) {
        return new Response(JSON.stringify({ error: "segments and photos required" }), {
          status: 400, headers: { "Content-Type": "application/json", ...CORS },
        });
      }

      const segmentText = segments.map((s, i) => `${i}: ${s[0]}`).join("\n");
      const parts = [
        {
          text: `以下有 ${photos.length} 張照片（編號 0 到 ${photos.length - 1}）和 ${segments.length} 個影片段落。請為每個段落（0 到 ${segments.length - 1}）選出最合適的照片編號。照片可重複使用。\n\n段落：\n${segmentText}\n\n只輸出 JSON，格式：{${segments.map((_, i) => `"${i}":數字`).join(",")}}`,
        },
        ...photos.map((p) => ({
          inline_data: {
            mime_type: `image/${p.ext === "jpg" ? "jpeg" : p.ext}`,
            data: p.data.includes(",") ? p.data.split(",")[1] : p.data,
          },
        })),
      ];

      const g = await callGemini(env.GEMINI_API_KEY, parts, GEMINI_LITE_MODELS);
      const geminiRes = { ok: g.ok };
      const geminiData = { error: { message: g.error } };
      const text = g.ok ? g.text : "";
      if (!geminiRes.ok || !text) {
        return new Response(
          JSON.stringify({ error: geminiData.error?.message || "Gemini Vision failed" }),
          { status: 500, headers: { "Content-Type": "application/json", ...CORS } }
        );
      }

      try {
        const assignments = parseGeminiJSON(text);
        return new Response(JSON.stringify({ assignments }), {
          headers: { "Content-Type": "application/json", ...CORS },
        });
      } catch (e) {
        return new Response(JSON.stringify({ error: "Failed to parse AI assignments", raw: text }), {
          status: 500, headers: { "Content-Type": "application/json", ...CORS },
        });
      }
    }

    // ── /preview — generate segments ──────────────────────────────────────────
    if (url.pathname === "/preview") {
      const rawText = body.raw_text?.trim();
      if (!rawText || rawText.length < 10) {
        return new Response(JSON.stringify({ error: "raw_text too short" }), { status: 400, headers: { "Content-Type": "application/json", ...CORS } });
      }

      const duration = [30, 60, 90].includes(Number(body.duration)) ? Number(body.duration) : 60;
      // Spoken length is what the user picks, so over-long scripts get one rewrite with the measured overshoot.
      const limit = { 30: 135, 60: 275, 90: 410 }[duration];
      let prompt = makePrompt(rawText, duration);
      let result, parsed;
      for (let attempt = 0; attempt < 2; attempt++) {
        result = await callGemini(env.GEMINI_API_KEY, prompt);
        if (!result.ok) break;
        try { parsed = parseGeminiJSON(result.text); } catch { parsed = null; break; }
        const chars = (parsed.segments || []).reduce((n, s) => n + String(s[0] || "").length, 0);
        if (chars <= limit * 1.1) break;
        prompt = makePrompt(rawText, duration) + `\n\n上一次你寫了 ${chars} 個字，超過上限 ${limit} 字。請重寫，刪掉次要內容，每段更短。`;
      }
      if (!result.ok) {
        return new Response(JSON.stringify({ error: result.error }), { status: 500, headers: { "Content-Type": "application/json", ...CORS } });
      }

      try {
        if (!parsed) throw new Error("unparsed");
        return new Response(JSON.stringify({ ...parsed, model: result.model }), {
          headers: { "Content-Type": "application/json", ...CORS }
        });
      } catch (e) {
        return new Response(JSON.stringify({ error: "Failed to parse AI response", raw: result.text }), {
          status: 500, headers: { "Content-Type": "application/json", ...CORS }
        });
      }
    }

    // ── / — trigger render ────────────────────────────────────────────────────
    const segmentsJson = body.segments_json;
    const category = body.category || "📹 每日快報";
    const photos = body.photos || [];
    if (!segmentsJson) {
      return new Response(JSON.stringify({ error: "segments_json required" }), { status: 400, headers: { "Content-Type": "application/json", ...CORS } });
    }

    // 使用者照片 run-scoped commit（檔名帶台北日期；cron 每小時刪 2 天前的舊照片，不互踩）
    const bgMode = ["ai", "stock"].includes(body.bg_mode) ? body.bg_mode : "ai";
    const runId = taipeiDay().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "").slice(0, 6);
    const assetPrefix = photos.length > 0 ? `user_${runId}_` : "";
    for (const photo of photos) {
      const index = Number(photo.index);
      const ext = String(photo.ext || "").toLowerCase();
      if (!Number.isInteger(index) || index < 0 || index > 20 ||
          !["jpg", "jpeg", "png", "webp"].includes(ext) ||
          typeof photo.data !== "string" || photo.data.length > 12 * 1024 * 1024) {
        return jsonRes({ error: "invalid photo entry" }, 400);
      }
      const base64 = photo.data.includes(",") ? photo.data.split(",")[1] : photo.data;
      try {
        await commitFileToRepo(
          env,
          `public/${assetPrefix}${String(index).padStart(2, "0")}.${ext}`,
          base64,
          `upload user photo seg ${index} run ${runId}`
        );
      } catch (e) {
        return jsonRes({ error: `Failed to commit photo ${index}: ${e.message}` }, 502);
      }
    }

    let triggerTime;
    try {
      triggerTime = await triggerWorkflow(env, {
        segmentsJson, category, bgMode, assetPrefix, sources: [],
      });
    } catch (e) {
      return jsonRes({ error: e.message }, 502);
    }

    return new Response(JSON.stringify({ triggered: true, trigger_time: triggerTime }), {
      headers: { "Content-Type": "application/json", ...CORS }
    });
  },

  async scheduled(event, env, ctx) {
    env = withAssets(env);
    ctx.waitUntil(museScheduled(env));
    // 舊使用者照片清理每小時一次（cron 每 5 分鐘觸發，只在整點那次跑）
    const t = new Date(event?.scheduledTime ?? Date.now());
    if (t.getUTCMinutes() < 5) ctx.waitUntil(cleanupOldUserPhotos(env, t.getTime()).catch((e) => console.error("cleanup failed", e.message)));
  },
};
