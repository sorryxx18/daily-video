# 犀牛片場「學妹全生成」部署說明

優先序：學妹（Muse）完全生圖＋生影片 → Cloudflare FLUX → 原版（使用者照片/Pexels），逐段降級。
規格全文見 `docs/muse-queue-spec.md`。

## 前置

- Cloudflare 帳號（Workers Paid 非必要，免費額度足夠）、Node.js、`npm i -g wrangler` 後 `wrangler login`。
- 既有 Worker secrets（GITHUB_PAT / GEMINI_API_KEY / PEXELS_API_KEY）若只存在 dashboard，
  改用 wrangler 部署前請確認同名 Worker（`daily-video-trigger`）的 secrets 不會被覆蓋——
  wrangler deploy 不會刪除既有 secrets，但新加的要自己設。

## 步驟

1. 建 D1 與 R2：
   ```sh
   wrangler d1 create daily-video-muse
   wrangler r2 bucket create daily-video-muse-assets
   ```
   把 `d1 create` 回傳的 database_id 填進 `wrangler.toml`（取代 REPLACE_WITH_YOUR_D1_DATABASE_ID）。
2. 建表：
   ```sh
   wrangler d1 migrations apply daily-video-muse --remote
   ```
3. 設 secrets（值不要寫進 repo、不要貼聊天）：
   ```sh
   wrangler secret put MUSE_AGENT_SECRET   # 學妹 agent 領任務/上傳用，長隨機字串
   wrangler secret put MUSE_INVITE_CODE    # 發給同事的邀請碼
   wrangler secret put RENDER_FETCH_SECRET # Actions 從 R2 下載學妹資產用，長隨機字串
   # 既有三個若尚未設：
   wrangler secret put GITHUB_PAT
   wrangler secret put GEMINI_API_KEY
   wrangler secret put PEXELS_API_KEY
   ```
4. R2 資產保留 7 天（擇一）：
   ```sh
   wrangler r2 bucket lifecycle add daily-video-muse-assets muse-7d muse/ --expire-days 7
   ```
   或 Cloudflare dashboard → R2 → bucket → Settings → Object lifecycle rules，prefix `muse/`、7 天刪除。
   任務 metadata 由 Worker cron 保留 30 天。
4b. GitHub repo 設定（Settings → Secrets and variables → Actions）：
   - Secrets 新增 `RENDER_FETCH_SECRET`，值跟上一步 Worker 的一模一樣。
   - Variables 新增 `WORKER_URL` = `https://daily-video-trigger.sorryxx18.workers.dev`（你的 Worker 網址，結尾不要斜線）。
   沒設的話學妹資產會被略過，該支片自動改走 FLUX／原版，不會失敗。
5. 先以 `MUSE_ENABLED=0`（wrangler.toml 預設）部署，確認原有功能正常：
   ```sh
   wrangler deploy
   curl https://daily-video-trigger.sorryxx18.workers.dev/muse/pending   # {"pending":0}
   ```
6. 前端 `index.html` 照原方式發布（GitHub Pages / 既有流程），並 push
   `.github/workflows/render.yml`、`scripts/render.py`、`scripts/image_rules.md`、`.gitignore`。
   repo 裡已追蹤的 `scripts/__pycache__/` 順手移除：
   ```sh
   git rm -r --cached scripts/__pycache__ && git commit -m "stop tracking pycache"
   ```
7. 學妹端：把 `MUSE_AGENT_SECRET` 存進 Muse 的 Secure Vault，並設定 hook 每 60 秒
   輪詢 `GET /muse/pending`（公開端點，hook 不放密鑰）；pending > 0 時喚醒 agent，
   依規格 §6 固定模板 claim → 生圖 → 生影片 → 上傳 → complete。
8. 開啟：把 `wrangler.toml` 的 `MUSE_ENABLED` 改 `"1"`（`MUSE_DAILY_CAP` 已預設 `"1"`），
   重新 `wrangler deploy`。自己先跑一支任務驗收，前後各截一次 Muse 用量，再發邀請碼。

## 驗收清單

- 錯邀請碼建任務 → 403；`MUSE_ENABLED=0` → 503。
- 建任務後 `/muse/pending` = 1；學妹 claim 後變 0，前端進度更新。
- 預覽格每段有來源標籤（學妹影片/學妹圖/Cloudflare/原版），確認渲染後 Release 有影片。
- 關掉學妹 hook 建任務 → 約 20 分鐘後自動降級渲染，前端有降級提示。
- 30/60/90 秒（3/5/7 段）各跑一支，段數正確。

## 回滾

- 立即停收學妹任務：`MUSE_ENABLED=0` 後 `wrangler deploy`（既有任務會被 cron 降級渲染）。
- 完整回滾：還原 `worker.js`、`index.html`、`scripts/render.py`、`.github/workflows/render.yml`
  到上一版並重新部署；D1/R2 可保留不刪，不影響原版流程。
- 資產存放：學妹圖/片段只存 R2，不進 repo（渲染時由 Actions 下載）。使用者照片仍 commit 進
  `public/user_YYYYMMDDxxxxxx_NN.*`，Worker cron 每小時自動刪 2 天前的（每次最多 20 個），
  舊版 `public/user_bg_NN.*` 也會一起清掉。注意：刪檔不會縮小 git 歷史，repo 是公開的，照片歷史仍查得到。

## 2026-12-18 修正（相對學妹原版）

1. 學妹資產不再 commit 進公開 repo：新增 `GET /muse/render-assets/:id[/:i]`（Bearer `RENDER_FETCH_SECRET`），
   render.yml 新增 `muse_job_id` input 與「Fetch Muse assets」步驟。
2. 使用者照片檔名帶台北日期，cron 每小時清 2 天前舊照片；render.py 不再讀舊版 `user_bg_NN`，
   避免沒上傳照片的段落撿到上一位使用者留下的照片。
3. 驗圖新增第 4 條：動作結果沒畫出來（說關瓦斯但火還亮著）算不合格；`image_rules.md` 新增第 18 條。
4. `MUSE_DAILY_CAP` 預設改 1；`.gitignore` 加 `__pycache__/`。
5. 測試 20 → 28 項（`node tests/muse-worker.test.mjs`）。

## 2026-12-18 實際部署（主帳號）

- R2 需綁信用卡，改用 Workers KV：binding `MUSE_KV`（namespace daily-video-muse-assets），Worker 內 `withAssets()` 把 KV 包成 R2 介面；
  有 `ASSETS`（R2）綁定時自動改用 R2。KV 每值上限 25MB，故片段上限改 24MB；資產 7 天自動過期。
- 測試：`node tests/muse-worker.test.mjs`（R2）與 `TEST_STORAGE=kv node tests/muse-worker.test.mjs`（KV）。
- 網頁預設引擎為「Cloudflare 快速」，學妹 agent 確定會輪詢後再改預設。
