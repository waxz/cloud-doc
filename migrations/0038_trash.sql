-- Deleted pages wait in a hidden project per workspace. Access checks go by project, so one flag hides them.
ALTER TABLE projects ADD COLUMN trash INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX projects_trash ON projects (workspace_id) WHERE trash = 1;

-- Where each trashed page came from (one row per deleted page; its subpages go with it).
CREATE TABLE trash (
  page_id TEXT PRIMARY KEY REFERENCES pages (id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  project_id TEXT REFERENCES projects (id) ON DELETE SET NULL,
  parent_id TEXT,
  deleted_by_name TEXT NOT NULL DEFAULT '',
  deleted_at INTEGER NOT NULL
);
CREATE INDEX trash_workspace ON trash (workspace_id, deleted_at DESC);
