-- Extend share links to projects and workspaces with per-document permission overrides,
-- and persist workspace typography/margin/banner/background appearance settings.

CREATE TABLE page_shares_v2 (
  token TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL DEFAULT 'page' CHECK (scope_type IN ('page', 'project', 'workspace')),
  page_id TEXT REFERENCES pages (id) ON DELETE CASCADE,
  project_id TEXT REFERENCES projects (id) ON DELETE CASCADE,
  workspace_id TEXT REFERENCES workspaces (id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('viewer', 'commenter', 'editor')),
  include_subpages INTEGER NOT NULL DEFAULT 1,
  expires_at INTEGER,
  created_by TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
);

INSERT INTO page_shares_v2 (token, scope_type, page_id, role, include_subpages, expires_at, created_by, created_at)
SELECT token, 'page', page_id, role, include_subpages, expires_at, created_by, created_at FROM page_shares;

DROP TABLE page_shares;
ALTER TABLE page_shares_v2 RENAME TO page_shares;

CREATE INDEX IF NOT EXISTS page_shares_page ON page_shares(page_id);
CREATE INDEX IF NOT EXISTS page_shares_project ON page_shares(project_id);
CREATE INDEX IF NOT EXISTS page_shares_workspace ON page_shares(workspace_id);

CREATE TABLE IF NOT EXISTS share_page_permissions (
  token TEXT NOT NULL REFERENCES page_shares (token) ON DELETE CASCADE,
  page_id TEXT NOT NULL REFERENCES pages (id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('none', 'viewer', 'commenter', 'editor')),
  PRIMARY KEY (token, page_id)
);

ALTER TABLE workspaces ADD COLUMN style_json TEXT NOT NULL DEFAULT '{}';
