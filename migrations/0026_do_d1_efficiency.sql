-- Track Durable Object (PageRoom) byte footprint & cold-storage offload state, and add indexes for usage/quota queries.
ALTER TABLE pages ADD COLUMN doc_bytes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pages ADD COLUMN cold_storage_id TEXT REFERENCES storages (id) ON DELETE SET NULL;
ALTER TABLE pages ADD COLUMN cold_key TEXT;
ALTER TABLE pages ADD COLUMN cold_at INTEGER;

CREATE INDEX IF NOT EXISTS idx_pages_cold ON pages (cold_at, updated_at);
CREATE INDEX IF NOT EXISTS idx_files_storage ON files (storage_id, workspace_id, owner_id);
CREATE INDEX IF NOT EXISTS idx_versions_storage ON page_versions (storage_id, page_id, owner_id);
CREATE INDEX IF NOT EXISTS idx_usage_hour ON usage_hourly (hour, user_id);
