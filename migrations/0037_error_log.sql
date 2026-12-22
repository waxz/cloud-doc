-- Recent server failures, shown to admins. Repeats of one failure are counted in one row.
CREATE TABLE IF NOT EXISTS error_log (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  message TEXT NOT NULL,
  context TEXT NOT NULL DEFAULT '',
  count INTEGER NOT NULL DEFAULT 1,
  first_at INTEGER NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_error_log_at ON error_log(at DESC);
