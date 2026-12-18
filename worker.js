/**
 * Cloudflare Worker — daily-video proxy
 *
 * POST /preview  { raw_text }          → generate segments via Gemini
 * POST /assign   { segments, photos }  → AI photo-to-segment assignment via Gemini Vision
 * POST /         { segments_json }     → trigger GitHub Actions with segments
 *
 * GET  /thumb?q=query               → Pexels photo thumbnail URL
 *
 * Secrets: GITHUB_PAT, GEMINI_API_KEY, PEXELS_API_KEY
 */

const REPO = "sorryxx18/daily-video";
const WORKFLOW = "render.yml";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

const GEMINI_MODELS = [
  "gemini-3-flash-preview",
  "gemini-3.5-flash",
  "gemini-3.5-flash-lite",
];

async function callGemini(apiKey, prompt) {
  for (const model of GEMINI_MODELS) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
    });
    const data = await res.json();
    if (res.ok && data.candidates?.[0]?.content?.parts?.[0]?.text) {
      return { ok: true, text: data.candidates[0].content.parts[0].text, model };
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

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    const url = new URL(request.url);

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
          text: `以下有 ${photos.length} 張照片（編號 0 到 ${photos.length - 1}）和 5 個影片段落。請為每個段落（0 到 4）選出最合適的照片編號。照片可重複使用。\n\n段落：\n${segmentText}\n\n只輸出 JSON，格式：{"0":數字,"1":數字,"2":數字,"3":數字,"4":數字}`,
        },
        ...photos.map((p) => ({
          inline_data: {
            mime_type: `image/${p.ext === "jpg" ? "jpeg" : p.ext}`,
            data: p.data.includes(",") ? p.data.split(",")[1] : p.data,
          },
        })),
      ];

      const geminiUrl = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent?key=${env.GEMINI_API_KEY}`;
      const geminiRes = await fetch(geminiUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ contents: [{ parts }] }),
      });
      const geminiData = await geminiRes.json();
      const text = geminiData.candidates?.[0]?.content?.parts?.[0]?.text;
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

    // Clean up old user photos from previous runs before this run
    const listRes = await fetch(
      `https://api.github.com/repos/${REPO}/contents/public`,
      {
        headers: {
          Authorization: `Bearer ${env.GITHUB_PAT}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "daily-video-worker/2.0",
        },
      }
    );
    if (listRes.ok) {
      const files = await listRes.json();
      const oldPhotos = Array.isArray(files)
        ? files.filter(f => /^user_bg_\d+\./.test(f.name))
        : [];
      for (const file of oldPhotos) {
        await fetch(
          `https://api.github.com/repos/${REPO}/contents/${file.path}`,
          {
            method: "DELETE",
            headers: {
              Authorization: `Bearer ${env.GITHUB_PAT}`,
              Accept: "application/vnd.github+json",
              "Content-Type": "application/json",
              "User-Agent": "daily-video-worker/2.0",
            },
            body: JSON.stringify({
              message: `cleanup: remove old user photos (${new Date().toISOString()})`,
              sha: file.sha,
              committer: { name: "daily-video-worker", email: "worker@daily-video" },
            }),
          }
        );
      }
    }

    // Commit user photos to repo before triggering Actions
    if (photos.length > 0) {
      for (const photo of photos) {
        const { index, data, ext } = photo;
        const path = `public/user_bg_${String(index).padStart(2, "0")}.${ext}`;
        const base64 = data.includes(",") ? data.split(",")[1] : data;

        // GET existing sha to avoid 422 conflict on update
        let sha;
        const getRes = await fetch(
          `https://api.github.com/repos/${REPO}/contents/${path}`,
          {
            headers: {
              Authorization: `Bearer ${env.GITHUB_PAT}`,
              Accept: "application/vnd.github+json",
              "User-Agent": "daily-video-worker/2.0",
            },
          }
        );
        if (getRes.ok) {
          const existing = await getRes.json();
          sha = existing.sha;
        }

        const putBody = {
          message: `upload user photo seg ${index} (${new Date().toISOString()})`,
          content: base64,
          committer: { name: "daily-video-worker", email: "worker@daily-video" },
        };
        if (sha) putBody.sha = sha;

        const putRes = await fetch(
          `https://api.github.com/repos/${REPO}/contents/${path}`,
          {
            method: "PUT",
            headers: {
              Authorization: `Bearer ${env.GITHUB_PAT}`,
              Accept: "application/vnd.github+json",
              "Content-Type": "application/json",
              "User-Agent": "daily-video-worker/2.0",
            },
            body: JSON.stringify(putBody),
          }
        );

        if (!putRes.ok) {
          const err = await putRes.text();
          return new Response(JSON.stringify({ error: `Failed to commit photo ${index}: ${err}` }), {
            status: 500, headers: { "Content-Type": "application/json", ...CORS },
          });
        }
      }
    }

    const triggerTime = new Date().toISOString();
    const res = await fetch(
      `https://api.github.com/repos/${REPO}/actions/workflows/${WORKFLOW}/dispatches`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.GITHUB_PAT}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
          "User-Agent": "daily-video-worker/2.0",
        },
        body: JSON.stringify({
          ref: "main",
          inputs: { segments_json: segmentsJson, category },
        }),
      }
    );

    if (!res.ok) {
      const err = await res.text();
      return new Response(JSON.stringify({ error: err }), { status: res.status, headers: { "Content-Type": "application/json", ...CORS } });
    }

    return new Response(JSON.stringify({ triggered: true, trigger_time: triggerTime }), {
      headers: { "Content-Type": "application/json", ...CORS }
    });
  },
};
