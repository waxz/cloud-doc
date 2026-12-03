-- Pre-extracted page citations and #keyword tags for fast, accurate workspace graphs.
ALTER TABLE pages ADD COLUMN graph_json TEXT NOT NULL DEFAULT '';
