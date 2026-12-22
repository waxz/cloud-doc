-- Objects waiting to be removed from storage: a request may only make so many outgoing calls, so big deletions
-- are worked off over several.
CREATE TABLE IF NOT EXISTS storage_trash (
  storage_id TEXT NOT NULL REFERENCES storages(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  not_before INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (storage_id, key)
);
CREATE INDEX IF NOT EXISTS idx_storage_trash_due ON storage_trash(not_before);
