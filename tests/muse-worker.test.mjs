// 學妹佇列 Worker mock 測試（不打外部網路、不需安裝套件）
// 執行：node tests/muse-worker.test.mjs
import assert from "node:assert";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const tmpWorker = path.join(os.tmpdir(), "daily-video-worker-under-test.mjs");
fs.copyFileSync(path.join(here, "..", "worker.js"), tmpWorker);
const worker = (await import(pathToFileURL(tmpWorker).href)).default;

// ── GitHub API stub ──
let dispatchCount = 0;
let lastDispatch = null;
let contentsPuts = 0;
const deleted = [];
let publicListing = [];
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.includes("/runs?")) return Response.json({ workflow_runs: globalThis.__runs || [] });
  if (u.includes("/actions/workflows/")) {
    dispatchCount++;
    lastDispatch = JSON.parse(opts.body);
    return new Response(null, { status: 204 });
  }
  if (u.endsWith("/contents/public")) return Response.json(publicListing);
  if (u.includes("/contents/")) {
    const m = opts.method || "GET";
    if (m === "GET") return new Response("not found", { status: 404 });
    if (m === "DELETE") { deleted.push(u.split("/contents/")[1]); return Response.json({ ok: true }); }
    contentsPuts++;
    return Response.json({ ok: true });
  }
  throw new Error("unexpected fetch in test: " + u);
};

// ── D1 mock（只實作 worker.js 用到的查詢形狀）──
function makeDB() {
  const jobs = [];
  const counters = new Map();
  const meta = new Map([["agent_seen", 0]]);
  const norm = (sql) => sql.replace(/\s+/g, " ").trim();
  function prepare(sqlRaw) {
    const sql = norm(sqlRaw);
    let args = [];
    const stmt = {
      bind(...a) { args = a; return stmt; },
      async first() {
        if (sql.startsWith("INSERT INTO muse_daily_counter")) {
          const [day, cap] = args;
          const cur = counters.get(day) || 0;
          if (cur >= cap) return null;
          counters.set(day, cur + 1);
          return { jobs_created: cur + 1 };
        }
        if (sql.includes("COUNT(*) AS n FROM muse_jobs WHERE status = 'queued' AND created_at <")) {
          return { n: jobs.filter((j) => j.status === "queued" && j.created_at < args[0]).length };
        }
        if (sql.includes("COUNT(*) AS n FROM muse_jobs WHERE status = 'queued'")) {
          return { n: jobs.filter((j) => j.status === "queued").length };
        }
        if (sql.includes("COUNT(*) AS n FROM muse_jobs WHERE ip_hash")) {
          const [ipHash, ...statuses] = args;
          return { n: jobs.filter((j) => j.ip_hash === ipHash && statuses.includes(j.status)).length };
        }
        if (sql.includes("WHERE status = 'queued' ORDER BY")) {
          return jobs.filter((j) => j.status === "queued")
            .sort((a, b) => ((b.ip_hash === "owner") - (a.ip_hash === "owner")) || (a.created_at - b.created_at))[0] || null;
        }
        if (sql.includes("FROM muse_jobs WHERE id = ?")) {
          return jobs.find((j) => j.id === args[0]) || null;
        }
        if (sql.startsWith("SELECT v FROM muse_meta")) return meta.has("agent_seen") ? { v: meta.get("agent_seen") } : null;
        throw new Error("unmocked first(): " + sql);
      },
      async all() {
        if (sql.includes("status = 'queued' AND created_at <")) {
          return { results: jobs.filter((j) => j.status === "queued" && j.created_at < args[0] &&
            (args.length < 2 || j.ip_hash !== "owner" || j.created_at < args[1])) };
        }
        if (sql.includes("lease_expires <")) {
          return { results: jobs.filter((j) => ["claimed", "generating"].includes(j.status) && j.lease_expires < args[0]) };
        }
        if (sql.includes("status = 'assets_ready'")) {
          return { results: jobs.filter((j) => j.status === "assets_ready" && j.updated_at < args[0]) };
        }
        if (sql.includes("WHERE status = 'rendering' AND render_trigger_time IS NOT NULL")) {
          return { results: jobs.filter((j) => j.status === "rendering" && j.render_trigger_time && j.updated_at < args[0]) };
        }
        throw new Error("unmocked all(): " + sql);
      },
      async run() {
        if (sql.startsWith("UPDATE muse_meta SET v = ? WHERE k = 'agent_seen'")) {
          const [t, lim] = args;
          if ((meta.get("agent_seen") ?? 0) < lim) { meta.set("agent_seen", t); return { meta: { changes: 1 } }; }
          return { meta: { changes: 0 } };
        }
        if (sql.startsWith("UPDATE muse_jobs SET status = ?, updated_at = ? WHERE id = ? AND status = 'rendering'")) {
          const [st, up, id] = args;
          const j = jobs.find((x) => x.id === id && x.status === "rendering");
          if (j) Object.assign(j, { status: st, updated_at: up });
          return { meta: { changes: j ? 1 : 0 } };
        }
        if (sql.startsWith("INSERT INTO muse_jobs")) {
          const [id, hash, category, segments, duration, auto, ipHash, created, updated] = args;
          jobs.push({
            id, job_token_hash: hash, status: "queued", category, segments_json: segments,
            duration, auto_render: auto, progress_images: 0, progress_clips: 0,
            sources_json: null, attempts: 0, lease_token: null, lease_expires: null,
            render_trigger_time: null, fallback_reason: null, ip_hash: ipHash,
            created_at: created, updated_at: updated,
          });
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith("UPDATE muse_jobs SET status = 'claimed'")) {
          const [lease, expires, updated, id] = args;
          const job = jobs.find((j) => j.id === id && j.status === "queued");
          if (!job) return { meta: { changes: 0 } };
          Object.assign(job, { status: "claimed", lease_token: lease, lease_expires: expires, updated_at: updated });
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith("UPDATE muse_jobs")) {
          // 通用：依 SET 欄位順序對應 bind 參數（最後一個是 id）
          const id = args[args.length - 1];
          const job = jobs.find((j) => j.id === id);
          if (!job) return { meta: { changes: 0 } };
          const setPart = sql.slice(sql.indexOf("SET ") + 4, sql.indexOf(" WHERE"));
          let ai = 0;
          for (const assign of setPart.split(",").map((x) => x.trim())) {
            const [col, expr] = assign.split("=").map((x) => x.trim());
            if (expr === "?") job[col] = args[ai++];
            else if (expr === "NULL") job[col] = null;
            else job[col] = expr.replace(/^'|'$/g, "");
          }
          return { meta: { changes: 1 } };
        }
        if (sql.startsWith("DELETE FROM muse_jobs")) return { meta: { changes: 0 } };
        throw new Error("unmocked run(): " + sql);
      },
    };
    return stmt;
  }
  return { prepare, _jobs: jobs };
}

function makeR2() {
  const store = new Map();
  return {
    async put(key, value, opts) {
      store.set(key, { bytes: new Uint8Array(value), contentType: opts?.httpMetadata?.contentType });
    },
    async get(key) {
      const obj = store.get(key);
      if (!obj) return null;
      return {
        body: obj.bytes,
        httpMetadata: { contentType: obj.contentType },
        arrayBuffer: async () => obj.bytes.buffer.slice(obj.bytes.byteOffset, obj.bytes.byteOffset + obj.bytes.byteLength),
      };
    },
    async list({ prefix }) {
      return { objects: [...store.keys()].filter((k) => k.startsWith(prefix)).map((key) => ({ key })) };
    },
    async delete(key) { store.delete(key); },
    _store: store,
  };
}

// Workers KV mock（TEST_STORAGE=kv 時用，驗證免綁卡的 KV 儲存路徑）
function makeKV() {
  const store = new Map();
  return {
    async put(key, value, opts) {
      if (!opts?.expirationTtl) throw new Error("KV put without expirationTtl");
      store.set(key, { bytes: new Uint8Array(value), metadata: opts.metadata });
    },
    async getWithMetadata(key, type) {
      const o = store.get(key);
      if (!o) return { value: null, metadata: null };
      return { value: o.bytes.buffer.slice(o.bytes.byteOffset, o.bytes.byteOffset + o.bytes.byteLength), metadata: o.metadata };
    },
    async list({ prefix }) {
      return { keys: [...store.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })), list_complete: true };
    },
    async delete(key) { store.delete(key); },
  };
}

function makeEnv(overrides = {}) {
  return {
    DB: makeDB(), ...(process.env.TEST_STORAGE === "kv" ? { MUSE_KV: makeKV() } : { ASSETS: makeR2() }),
    MUSE_ENABLED: "1", MUSE_DAILY_CAP: "3",
    MUSE_INVITE_CODE: "invite-test", MUSE_AGENT_SECRET: "agent-test",
    GITHUB_PAT: "pat-test", RENDER_FETCH_SECRET: "render-test",
    ...overrides,
  };
}

const req = (path, opts = {}) => new Request("https://worker.test" + path, opts);
const jsonReq = (path, body, headers = {}) => req(path, {
  method: "POST",
  headers: { "Content-Type": "application/json", ...headers },
  body: JSON.stringify(body),
});
const SEGMENTS = [["油鍋起火先關火。", "woman turning off stove"], ["蓋上鍋蓋等冷卻。", "covering pan with lid"], ["小火快逃濃煙關門。", "closing door smoke outside"]];

let passed = 0;
const ok = (name) => { passed++; console.log("✓", name); };

// kill switch
{
  const env = makeEnv({ MUSE_ENABLED: "0" });
  const res = await worker.fetch(jsonReq("/muse/jobs",
    { segments: SEGMENTS, duration: 30 }, { "X-Invite-Code": "invite-test" }), env);
  assert.equal(res.status, 503); ok("kill switch 關閉回 503");
}

// 邀請碼 + 驗證 + 建立 + pending
const env = makeEnv();
{
  let res = await worker.fetch(jsonReq("/muse/jobs",
    { segments: SEGMENTS, duration: 30 }, { "X-Invite-Code": "wrong" }), env);
  assert.equal(res.status, 403); ok("錯邀請碼回 403");

  res = await worker.fetch(jsonReq("/muse/jobs",
    { segments: [["太".repeat(81), "q"]], duration: 30 }, { "X-Invite-Code": "invite-test" }), env);
  assert.equal(res.status, 400); ok("段落文字超 80 字回 400");

  res = await worker.fetch(jsonReq("/muse/jobs",
    { segments: Array(8).fill(SEGMENTS[0]), duration: 90 }, { "X-Invite-Code": "invite-test" }), env);
  assert.equal(res.status, 400); ok("段數超 7 回 400");
}

let jobId, jobToken;
{
  const res = await worker.fetch(jsonReq("/muse/jobs",
    { category: "🚒 防火宣導", segments: SEGMENTS, duration: 30 },
    { "X-Invite-Code": "invite-test", "CF-Connecting-IP": "1.2.3.4" }), env);
  assert.equal(res.status, 201);
  ({ job_id: jobId, job_token: jobToken } = await res.json());
  assert.ok(jobId && jobToken); ok("建立任務回 201 + job_token");

  const pending = await (await worker.fetch(req("/muse/pending"), env)).json();
  assert.equal(pending.pending, 1); ok("pending = 1");

  const dup = await worker.fetch(jsonReq("/muse/jobs",
    { segments: SEGMENTS, duration: 30 },
    { "X-Invite-Code": "invite-test", "CF-Connecting-IP": "1.2.3.4" }), env);
  assert.equal(dup.status, 429); ok("同 IP 已有 active 任務回 429");
}

// claim 原子性
let leaseToken;
{
  const bad = await worker.fetch(jsonReq("/muse/claim", {}, { Authorization: "Bearer wrong" }), env);
  assert.equal(bad.status, 401); ok("claim 錯密鑰回 401");

  const res = await worker.fetch(jsonReq("/muse/claim", {}, { Authorization: "Bearer agent-test" }), env);
  assert.equal(res.status, 200);
  const data = await res.json();
  leaseToken = data.lease_token;
  assert.equal(data.job_id, jobId);
  assert.equal(data.segments.length, 3); ok("claim 領到任務 + lease");

  const again = await worker.fetch(jsonReq("/muse/claim", {}, { Authorization: "Bearer agent-test" }), env);
  assert.equal(again.status, 204); ok("第二個 claim 無任務回 204（原子領取）");
}

// 資產上傳驗證
const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const MP4 = new Uint8Array([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 1, 2]);
const putAsset = (i, type, bytes, lease = leaseToken) => worker.fetch(
  req(`/muse/jobs/${jobId}/assets/${i}?type=${type}`, {
    method: "PUT",
    headers: { Authorization: "Bearer agent-test", "X-Lease-Token": lease },
    body: bytes,
  }), env);
{
  assert.equal((await putAsset(0, "image", new Uint8Array([1, 2, 3, 4]))).status, 415);
  ok("假圖片 magic bytes 回 415");
  assert.equal((await putAsset(0, "image", JPG, "bad-lease")).status, 403);
  ok("錯 lease 上傳回 403");
  assert.equal((await putAsset(9, "image", JPG)).status, 400);
  ok("index 超範圍回 400");
  for (let i = 0; i < 3; i++) {
    assert.equal((await putAsset(i, "image", JPG)).status, 200);
    assert.equal((await putAsset(i, "clip", MP4)).status, 200);
  }
  ok("3 段圖+片段上傳成功");
}

// progress / complete / status / render
{
  const prog = await worker.fetch(jsonReq(`/muse/jobs/${jobId}/progress`,
    { lease_token: leaseToken, progress_images: 3, progress_clips: 3 },
    { Authorization: "Bearer agent-test" }), env);
  assert.equal(prog.status, 200); ok("progress 回報成功");

  const comp = await worker.fetch(jsonReq(`/muse/jobs/${jobId}/complete`,
    { lease_token: leaseToken }, { Authorization: "Bearer agent-test" }), env);
  const compData = await comp.json();
  assert.equal(compData.status, "assets_ready");
  assert.deepEqual(compData.sources, ["muse_clip", "muse_clip", "muse_clip"]);
  ok("complete → assets_ready，來源全 muse_clip");

  const badStatus = await worker.fetch(req(`/muse/jobs/${jobId}/status`,
    { headers: { "X-Job-Token": "wrong" } }), env);
  assert.equal(badStatus.status, 403); ok("錯 job_token 查狀態回 403");

  const st = await (await worker.fetch(req(`/muse/jobs/${jobId}/status`,
    { headers: { "X-Job-Token": jobToken } }), env)).json();
  assert.equal(st.status, "assets_ready");
  assert.equal(st.assets_ready.length, 6); ok("status 回資產清單");

  const before = dispatchCount;
  const putsBefore = contentsPuts;
  const render = await worker.fetch(req(`/muse/jobs/${jobId}/render`,
    { method: "POST", headers: { "X-Job-Token": jobToken } }), env);
  const renderData = await render.json();
  assert.equal(renderData.status, "rendering");
  assert.equal(dispatchCount, before + 1); ok("確認渲染觸發 workflow");
  assert.equal(contentsPuts, putsBefore); ok("學妹資產不 commit 進 repo");
  assert.equal(lastDispatch.inputs.muse_job_id, jobId);
  assert.equal(lastDispatch.inputs.bg_mode, "muse"); ok("workflow 帶 muse_job_id");
}

// 渲染端下載資產
{
  const ra = (p, auth) => worker.fetch(req(p, { headers: auth ? { Authorization: auth } : {} }), env);
  assert.equal((await ra(`/muse/render-assets/${jobId}`)).status, 401);
  assert.equal((await ra(`/muse/render-assets/${jobId}`, "Bearer agent-test")).status, 401);
  ok("render-assets 沒密鑰或用 agent 密鑰回 401");
  const list = await (await ra(`/muse/render-assets/${jobId}`, "Bearer render-test")).json();
  assert.equal(list.prefix, `muse_${jobId.slice(0, 8)}_`);
  assert.equal(list.files.length, 6); ok("render-assets 回 6 個檔案清單");
  const clip = await ra(`/muse/render-assets/${jobId}/1?type=clip`, "Bearer render-test");
  assert.equal(clip.status, 200);
  assert.deepEqual(new Uint8Array(await clip.arrayBuffer()), MP4); ok("下載片段內容正確");
  assert.equal((await ra(`/muse/render-assets/${jobId}/5?type=clip`, "Bearer render-test")).status, 404);
  ok("不存在的段落回 404");
}

// 舊使用者照片清理（整點那次才跑）
{
  const now = Date.UTC(2026, 11, 18, 4, 0, 0); // 台北 12/18 12:00
  publicListing = [
    { name: "user_20261215abcdef_00.jpg", path: "public/user_20261215abcdef_00.jpg", sha: "a" },
    { name: "user_20261217abcdef_00.jpg", path: "public/user_20261217abcdef_00.jpg", sha: "b" },
    { name: "user_bg_02.png", path: "public/user_bg_02.png", sha: "c" },
    { name: "logo.jpg", path: "public/logo.jpg", sha: "d" },
  ];
  const waits = [];
  const ctx = { waitUntil: (p) => waits.push(p) };
  await worker.scheduled({ scheduledTime: now + 10 * 60 * 1000 }, makeEnv(), ctx);
  await Promise.all(waits);
  assert.equal(deleted.length, 0); ok("非整點不清理");
  waits.length = 0;
  await worker.scheduled({ scheduledTime: now }, makeEnv(), ctx);
  await Promise.all(waits);
  assert.deepEqual(deleted.sort(), ["public/user_20261215abcdef_00.jpg", "public/user_bg_02.png"]);
  ok("只刪 2 天前照片和舊版 user_bg，logo 和新照片不動");
}

// 每日上限
{
  const env2 = makeEnv({ MUSE_DAILY_CAP: "1" });
  const mk = (ip) => worker.fetch(jsonReq("/muse/jobs",
    { segments: SEGMENTS, duration: 30 },
    { "X-Invite-Code": "invite-test", "CF-Connecting-IP": ip }), env2);
  assert.equal((await mk("5.5.5.5")).status, 201);
  assert.equal((await mk("6.6.6.6")).status, 429);
  ok("每日上限達標回 429");
}

// 管理者碼：免每日上限、可同時多個、優先被領
{
  const envO = makeEnv({ MUSE_DAILY_CAP: "1", MUSE_OWNER_CODE: "owner-test" });
  const mk = (code, ip) => worker.fetch(jsonReq("/muse/jobs",
    { segments: SEGMENTS, duration: 30 }, { "X-Invite-Code": code, "CF-Connecting-IP": ip }), envO);
  assert.equal((await mk("invite-test", "9.9.9.1")).status, 201);
  assert.equal((await mk("invite-test", "9.9.9.2")).status, 429);
  const o1 = await mk("owner-test", "9.9.9.3");
  assert.equal(o1.status, 201);
  const o1id = (await o1.json()).job_id;
  assert.equal((await mk("owner-test", "9.9.9.3")).status, 201);
  const c = await (await worker.fetch(jsonReq("/muse/claim", {}, { Authorization: "Bearer agent-test" }), envO)).json();
  assert.equal(c.job_id, o1id);
  assert.equal((await mk("wrong", "9.9.9.4")).status, 403);
  ok("管理者碼免上限、可多個、優先被領；錯碼 403");
}

// 12/19：進度以實際檔案為準、管理員自動渲染、管理員 45 分鐘才降級、渲染完標 done、學妹最後上線
{
  const envX = makeEnv({ MUSE_OWNER_CODE: "owner-test", MUSE_DAILY_CAP: "5" });
  const mkX = (code, ip) => worker.fetch(jsonReq("/muse/jobs",
    { segments: SEGMENTS, duration: 30 }, { "X-Invite-Code": code, "CF-Connecting-IP": ip }), envX);
  const statusX = async (id, tok) => (await (await worker.fetch(req(`/muse/jobs/${id}/status`, { headers: { "X-Job-Token": tok } }), envX)).json());

  // 學妹最後上線：hook 查會記，網頁 ?view=1 不記
  let p = await (await worker.fetch(req("/muse/pending?view=1"), envX)).json();
  assert.equal(p.agent_seen || 0, 0);
  p = await (await worker.fetch(req("/muse/pending"), envX)).json();
  assert.ok(p.agent_seen > 0);
  ok("pending 記下學妹最後上線，?view=1 不記");

  // 管理員 45 分鐘才降級；同事 20 分鐘
  const g = await (await mkX("invite-test", "7.7.7.1")).json();
  const o = await (await mkX("owner-test", "7.7.7.2")).json();
  const realNow = Date.now;
  const ctx = { waitUntil: (pr) => pr };
  try {
    Date.now = () => realNow() + 25 * 60 * 1000;
    await worker.scheduled({ scheduledTime: Date.now() + 60 * 1000 }, envX, ctx);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal((await statusX(g.job_id, g.job_token)).status, "fallback");
    assert.equal((await statusX(o.job_id, o.job_token)).status, "queued");
    Date.now = () => realNow() + 50 * 60 * 1000;
    await worker.scheduled({ scheduledTime: Date.now() + 60 * 1000 }, envX, ctx);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal((await statusX(o.job_id, o.job_token)).status, "fallback");
  } finally { Date.now = realNow; }
  ok("同事 20 分鐘降級、管理員 45 分鐘才降級");

  // 管理員任務：進度照實際檔案算、交件自動渲染、GitHub 跑完標 done
  const o2 = await (await mkX("owner-test", "7.7.7.3")).json();
  const c = await (await worker.fetch(jsonReq("/muse/claim", {}, { Authorization: "Bearer agent-test" }), envX)).json();
  assert.equal(c.job_id, o2.job_id);
  const JPG2 = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 9, 9]);
  const put = (i) => worker.fetch(req(`/muse/jobs/${o2.job_id}/assets/${i}?type=image`, {
    method: "PUT", headers: { Authorization: "Bearer agent-test", "X-Lease-Token": c.lease_token }, body: JPG2 }), envX);
  assert.equal((await put(0)).status, 200);
  const pr = await (await worker.fetch(jsonReq(`/muse/jobs/${o2.job_id}/progress`,
    { lease_token: c.lease_token, progress_images: 3, progress_clips: 3 }, { Authorization: "Bearer agent-test" }), envX)).json();
  assert.equal(pr.progress_images, 1); assert.equal(pr.progress_clips, 0);
  ok("進度照實際收到的檔案算，不採信回報數字");
  await put(1); await put(2);
  const comp = await (await worker.fetch(jsonReq(`/muse/jobs/${o2.job_id}/complete`,
    { lease_token: c.lease_token }, { Authorization: "Bearer agent-test" }), envX)).json();
  assert.equal(comp.status, "rendering");
  ok("管理員任務交件後自動渲染");
  globalThis.__runs = [{ created_at: comp.render_trigger_time, status: "completed", conclusion: "success" }];
  try {
    Date.now = () => realNow() + 5 * 60 * 1000;
    await worker.scheduled({ scheduledTime: Date.now() + 60 * 1000 }, envX, ctx);
    await new Promise((r) => setTimeout(r, 20));
  } finally { Date.now = realNow; globalThis.__runs = []; }
  assert.equal((await statusX(o2.job_id, o2.job_token)).status, "done");
  ok("GitHub 渲染跑完後任務標記 done");
}

console.log(`\n全部通過：${passed} 項`);
