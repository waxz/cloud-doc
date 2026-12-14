ALTER TABLE pages ADD COLUMN link_page_id TEXT REFERENCES pages (id) ON DELETE CASCADE;
CREATE INDEX pages_link ON pages (link_page_id);
