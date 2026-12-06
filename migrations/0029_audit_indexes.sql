-- Audit fixes: missing operational indexes + rowid-aligned FTS5 lookups.
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS sessions_expires ON sessions(expires_at);
CREATE INDEX IF NOT EXISTS login_failures_window ON login_failures(window_start);
CREATE INDEX IF NOT EXISTS notifications_comment ON notifications(comment_id);
CREATE INDEX IF NOT EXISTS notifications_read_at ON notifications(read_at);
CREATE INDEX IF NOT EXISTS private_messages_pair ON private_messages(sender_id, recipient_id, created_at);
CREATE INDEX IF NOT EXISTS comments_thread ON comments(thread_id, created_at);
CREATE INDEX IF NOT EXISTS password_recovery_expires ON password_recovery_links(expires_at, used_at);

CREATE TABLE IF NOT EXISTS _pages_fts_seed AS
SELECT p.rowid AS rid, f.page_id, f.project_id, f.title, f.body
FROM pages_fts f
JOIN pages p ON p.id = f.page_id
WHERE f.rowid IN (SELECT MAX(rowid) FROM pages_fts GROUP BY page_id);

DELETE FROM pages_fts;

INSERT INTO pages_fts(rowid, page_id, project_id, title, body)
SELECT rid, page_id, project_id, title, body FROM _pages_fts_seed;

DROP TABLE _pages_fts_seed;
