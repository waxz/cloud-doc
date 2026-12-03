-- Add storage backend kind so admins can attach Cloudflare R2 (Worker binding or S3 API) alongside WebDAV.
ALTER TABLE storages ADD COLUMN kind TEXT NOT NULL DEFAULT 'webdav';
