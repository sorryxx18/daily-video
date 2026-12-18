-- 學妹全生成佇列（docs/muse-queue-spec.md）
CREATE TABLE IF NOT EXISTS muse_jobs (
  id                  TEXT PRIMARY KEY,
  job_token_hash      TEXT NOT NULL,
  status              TEXT NOT NULL, -- queued|claimed|generating|assets_ready|rendering|done|fallback|failed|cancelled|expired
  category            TEXT NOT NULL,
  segments_json       TEXT NOT NULL,
  duration            INTEGER NOT NULL,
  auto_render         INTEGER NOT NULL DEFAULT 0,
  progress_images     INTEGER NOT NULL DEFAULT 0,
  progress_clips      INTEGER NOT NULL DEFAULT 0,
  sources_json        TEXT,
  attempts            INTEGER NOT NULL DEFAULT 0,
  lease_token         TEXT,
  lease_expires       INTEGER,
  render_trigger_time TEXT,
  fallback_reason     TEXT,
  ip_hash             TEXT,
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_muse_jobs_status_created ON muse_jobs(status, created_at);
CREATE INDEX IF NOT EXISTS idx_muse_jobs_ip_status ON muse_jobs(ip_hash, status);

CREATE TABLE IF NOT EXISTS muse_daily_counter (
  day          TEXT PRIMARY KEY, -- Asia/Taipei 日期 YYYY-MM-DD
  jobs_created INTEGER NOT NULL DEFAULT 0
);
