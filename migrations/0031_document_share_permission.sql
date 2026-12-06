-- Store per-document public share permission directly on pages instead of on each share token.
ALTER TABLE pages ADD COLUMN share_role TEXT DEFAULT NULL CHECK (share_role IN ('none', 'viewer', 'commenter', 'editor'));
DROP TABLE IF EXISTS share_page_permissions;
