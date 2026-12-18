-- 免費方案每帳號只有 5 個 cron：改成請求時順便執行（lazy tick），用這張表記上次執行時間
CREATE TABLE IF NOT EXISTS muse_meta (
  k TEXT PRIMARY KEY,
  v INTEGER NOT NULL
);
INSERT OR IGNORE INTO muse_meta (k, v) VALUES ('tick', 0), ('cleanup', 0);
