import { atLeast, pageAccess, requirePage, requireProject, requireWorkspace, SHARE_COOKIE, visibleProjects, workspaceRole, type WorkspaceRole, playgroundWorkspaceId } from './access.js';
import { requireUser, type User } from './auth.js';
import type { Env } from './env.js';
import { getCookie, HttpError, json, newId, noContent, readJson, str } from './http.js';
import { tellRoom } from './rooms.js';
import { checkQuota, checkWorkspaceQuota, fileKey, maxFileBytes, pastSharedGrantLimit, pastStorageLimit, requireStorage, storageById, storageClient, type StorageRow, workspaceOfPage } from './storage.js';
import { syncWorkspaceManifest } from './sync-storage.js';

/**
 * Files belong to a workspace. `page_id` is only where one was uploaded from; which pages use a file is
 * kept in file_refs (updated whenever a page is saved), so a file can serve many pages and outlive them.
 */

const FILE_COLS = 'f.id, f.workspace_id, f.page_id, f.owner_id, f.storage_id, f.key, f.name, f.mime, f.size, f.created_at';

interface FileRow {
  id: string;
  workspace_id: string;
  page_id: string | null;
  owner_id: string | null;
  storage_id: string | null;
  key: string;
  name: string;
  mime: string;
  size: number;
  created_at: number;
}

const fileUrl = (id: string, name: string) => `/api/files/${id}/${encodeURIComponent(name)}`;

const publicFile = (f: Pick<FileRow, 'id' | 'name' | 'mime' | 'size' | 'owner_id' | 'created_at'>) => ({
  id: f.id,
  name: f.name,
  mime: f.mime,
  size: f.size,
  owner_id: f.owner_id,
  created_at: f.created_at,
  url: fileUrl(f.id, f.name),
});

async function loadFile(env: Env, fid: string): Promise<FileRow> {
  const row = await env.DB.prepare(`SELECT ${FILE_COLS} FROM files f WHERE f.id = ?`).bind(fid).first<FileRow>();
  if (!row) throw new HttpError(404, 'no such file');
  return row;
}

/** Who may read a file: active workspace uploader/admins, viewers of a page using it, or valid share visitors. */
async function canRead(req: Request, env: Env, u: User | null, f: FileRow): Promise<boolean> {
  if (u) {
    const role = await workspaceRole(env, u, f.workspace_id);
    if (role && (f.owner_id === u.id || role === 'owner' || role === 'admin')) return true;
    if (f.page_id && (await pageAccess(req, env, u, f.page_id))) return true;
    if (role) {
      const ref = await env.DB.prepare(
        `SELECT 1 FROM file_refs fr
         JOIN pages p ON p.id = fr.page_id
         JOIN projects pr ON pr.id = p.project_id
         JOIN workspace_members wm ON wm.workspace_id = pr.workspace_id AND wm.user_id = ?2
         LEFT JOIN project_members pm ON pm.project_id = pr.id AND pm.user_id = ?2
         WHERE fr.file_id = ?1 AND (wm.role IN ('owner', 'admin') OR pr.default_role IS NOT NULL OR pm.role IS NOT NULL)
         LIMIT 1`
      )
        .bind(f.id, u.id)
        .first();
      if (ref) return true;
    }
  } else if (f.page_id && (await pageAccess(req, env, null, f.page_id))) {
    return true;
  }
  if (getCookie(req, SHARE_COOKIE)) {
    // Ask pageAccess about each page using the file, so per-page "not shared" overrides and link scope apply.
    const { results } = await env.DB.prepare('SELECT page_id FROM file_refs WHERE file_id = ? AND page_id IS NOT ?')
      .bind(f.id, f.page_id)
      .all<{ page_id: string }>();
    for (const { page_id } of results) {
      if (await pageAccess(req, env, u, page_id)) return true;
    }
  }
  return false;
}

/** Who may delete a file: its uploader (while still in the workspace), or a workspace owner or admin. */
async function canManage(
  env: Env,
  u: User,
  f: FileRow,
  roleCache?: Map<string, WorkspaceRole | null>
): Promise<boolean> {
  let role = roleCache?.get(f.workspace_id);
  if (role === undefined && (!roleCache || !roleCache.has(f.workspace_id))) {
    role = await workspaceRole(env, u, f.workspace_id);
    roleCache?.set(f.workspace_id, role);
  }
  if (!role) return false;
  return f.owner_id === u.id || role === 'owner' || role === 'admin';
}

/** Who may edit an HTML file in place: its manager, or an editor on a page referencing it. */
async function canEditFile(req: Request, env: Env, u: User, f: FileRow): Promise<boolean> {
  if (await canManage(env, u, f)) return true;
  if (f.page_id) {
    const access = await pageAccess(req, env, u, f.page_id);
    if (access && !access.viaShare && atLeast(access.role, 'editor')) return true;
  }
  // The same rules as projectRole: playground members and read-only projects give no right to edit.
  const ref = await env.DB.prepare(
    `SELECT 1 FROM file_refs fr
     JOIN pages p ON p.id = fr.page_id
     JOIN projects pr ON pr.id = p.project_id
     JOIN workspace_members wm ON wm.workspace_id = pr.workspace_id AND wm.user_id = ?2
     LEFT JOIN project_members pm ON pm.project_id = pr.id AND pm.user_id = ?2
     WHERE fr.file_id = ?1
       AND (wm.role IN ('owner', 'admin')
            OR (pr.workspace_id IS NOT ?3
                AND (pm.role IS 'admin' OR pr.default_role IS 'admin'
                     OR (pr.read_only = 0 AND (pm.role IS 'editor' OR pr.default_role IS 'editor')))))
     LIMIT 1`
  )
    .bind(f.id, u.id, await playgroundWorkspaceId(env))
    .first();
  return !!ref;
}

// ---------- upload, list, download ----------

const EXT_FOR_MIME: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'image/avif': '.avif',
  'image/bmp': '.bmp',
  'image/x-icon': '.ico',
  'image/vnd.microsoft.icon': '.ico',
  'image/svg+xml': '.svg',
  'application/pdf': '.pdf',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/ogg': '.ogv',
  'video/quicktime': '.mov',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/flac': '.flac',
  'text/html': '.html',
};

const MIME_FOR_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.ogv': 'video/ogg',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.flac': 'audio/flac',
  '.html': 'text/html',
  '.htm': 'text/html',
};

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function sanitizeFileName(raw: string): string {
  return raw.replace(/[/\\\u0000-\u001f]+/g, '_').trim().slice(-120) || 'file';
}

const MAX_REMOTE_BYTES_DEFAULT = 100 * 1024 * 1024;

function isBlockedHost(hostname: string, allowLoopback: boolean): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === '0.0.0.0' || host === '::' || host.startsWith('169.254.') || host.startsWith('fe80:')) return true;
  if (allowLoopback && (host === 'localhost' || host === '127.0.0.1' || host === '::1')) return false;
  if (host === 'localhost' || host === '::1' || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (/^(0\.|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|198\.1[89]\.|(?:22[4-9]|23\d|24\d|25[0-5])\.)/.test(host)) return true;
  if (/^(fc|fd)[0-9a-f]{2}:|^(::ffff:|0:0:0:0:0:ffff:|64:ff9b:|100::)/i.test(host)) return true;
  return false;
}

function parseRemoteUrl(raw: string, reqUrl: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new HttpError(400, 'invalid URL');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new HttpError(400, 'only http(s) URLs are supported');
  if (u.username || u.password) throw new HttpError(400, 'credentials in URL are not allowed');
  const reqU = new URL(reqUrl);
  const allowLoopback = reqU.protocol === 'http:' && (reqU.hostname.toLowerCase() === 'localhost' || reqU.hostname === '127.0.0.1');
  if (!allowLoopback && u.port && u.port !== '80' && u.port !== '443') throw new HttpError(400, 'unsupported port in URL');
  if (isBlockedHost(u.hostname, allowLoopback)) throw new HttpError(400, 'cannot download from private or local addresses');
  return u;
}

async function readBoundedBytes(stream: ReadableStream<Uint8Array> | null, limit: number | null): Promise<Uint8Array> {
  if (!stream) return new Uint8Array(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (limit && total > limit) {
        await reader.cancel().catch(() => undefined);
        throw new HttpError(413, `files on this server may weigh at most ${Math.max(1, Math.round(limit / 1048576))} MB`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** Shared storage + D1 write + quota rollback helper for file uploads and remote imports. */
async function storePageFile(
  env: Env,
  user: User,
  pageId: string,
  name: string,
  mime: string,
  size: number,
  body: BodyInit | null
): Promise<ReturnType<typeof publicFile>> {
  const workspaceId = await workspaceOfPage(env, pageId);
  const storage = await requireStorage(env, user.id, workspaceId);
  await checkQuota(env, storage, user.id, workspaceId, size);
  await checkWorkspaceQuota(env, workspaceId, size);
  const fileId = newId();
  const key = fileKey(workspaceId, fileId, name.replace(/[^\w.\- ]+/g, '_'));
  await storageClient(env, storage).put(key, body, mime, String(size));
  const row = { id: fileId, owner_id: user.id, name, mime, size, created_at: Date.now() };
  try {
    await env.DB.batch([
      env.DB.prepare(
        'INSERT INTO files (id, workspace_id, page_id, owner_id, storage_id, key, name, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(fileId, workspaceId, pageId, user.id, storage.id, key, name, mime, size, row.created_at),
      // The page it was uploaded into is about to use it.
      env.DB.prepare('INSERT INTO file_refs (file_id, page_id) VALUES (?, ?)').bind(fileId, pageId),
    ]);
  } catch (err) {
    await storageClient(env, storage).delete(key).catch(() => undefined);
    throw err;
  }
  // Look again now that this one is counted; if the workspace or shared grant is over its limit, roll back.
  if ((await pastStorageLimit(env, workspaceId, 'file', fileId)) || (await pastSharedGrantLimit(env, storage, user.id, workspaceId))) {
    await env.DB.prepare('DELETE FROM files WHERE id = ?').bind(fileId).run();
    await storageClient(env, storage).delete(key).catch(() => undefined);
    throw new HttpError(413, "this workspace's storage limit is reached");
  }
  await tellRoom(env, pageId, '/notify', { type: 'files' });
  await syncWorkspaceManifest(env, workspaceId).catch(() => undefined);
  return publicFile(row);
}

export async function uploadFile(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  const user = requireUser(u);
  const access = await requirePage(req, env, user, id, 'editor');
  if (access.viaShare) throw new HttpError(403, 'uploads are only available to project members');
  // The size is needed up front to check the storage limit.
  const size = Number(req.headers.get('content-length'));
  if (!Number.isInteger(size) || size <= 0) throw new HttpError(411, 'uploads need a valid Content-Length');
  const cap = await maxFileBytes(env);
  if (cap && size > cap) throw new HttpError(413, `files on this server may weigh at most ${Math.max(1, Math.round(cap / 1048576))} MB`);
  const raw = safeDecode(req.headers.get('x-filename') ?? 'file');
  const name = sanitizeFileName(raw);
  const mime = (req.headers.get('content-type') ?? 'application/octet-stream').split(';')[0]!.trim() || 'application/octet-stream';
  const saved = await storePageFile(env, user, id, name, mime, size, req.body);
  return json(saved, 201);
}

/** Updates an existing saved HTML file in storage after element inspection/cleanup. */
export async function updateFileHtml(req: Request, env: Env, u: User | null, fid: string): Promise<Response> {
  const user = requireUser(u);
  const f = await loadFile(env, fid);
  if (!(await canRead(req, env, user, f))) throw new HttpError(404, 'no such file');
  if (!(await canEditFile(req, env, user, f))) {
    throw new HttpError(403, 'only editors or admins can modify this HTML file');
  }
  const isHtml = f.mime.toLowerCase().startsWith('text/html') || /\.html?$/i.test(f.name);
  if (!isHtml) throw new HttpError(400, 'only HTML files can be updated via the HTML inspector');
  const storage = await storageById(env, f.storage_id);
  if (!storage) throw new HttpError(410, 'the storage holding this file was removed');

  const cap = await maxFileBytes(env);
  const bytes = await readBoundedBytes(req.body, cap ?? MAX_REMOTE_BYTES_DEFAULT);
  if (!bytes.byteLength) throw new HttpError(400, 'HTML content cannot be empty');
  const delta = bytes.byteLength - f.size;
  if (delta > 0) {
    await checkQuota(env, storage, user.id, f.workspace_id, delta);
    await checkWorkspaceQuota(env, f.workspace_id, delta);
  }
  await storageClient(env, storage).put(f.key, bytes as unknown as BodyInit, 'text/html', String(bytes.byteLength));
  await env.DB.prepare('UPDATE files SET size = ? WHERE id = ?').bind(bytes.byteLength, f.id).run();

  const { results: refs } = await env.DB.prepare('SELECT page_id FROM file_refs WHERE file_id = ?')
    .bind(f.id)
    .all<{ page_id: string }>();
  const touched = new Set<string>(refs.map((r) => r.page_id));
  if (f.page_id) touched.add(f.page_id);
  for (const pid of touched) await tellRoom(env, pid, '/notify', { type: 'files' }).catch(() => undefined);
  await syncWorkspaceManifest(env, f.workspace_id).catch(() => undefined);
  return json(publicFile({ ...f, size: bytes.byteLength }));
}

/** Downloads a remote file/PDF/image URL into this workspace's storage and attaches it to the page. */
export async function downloadRemoteFile(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  const user = requireUser(u);
  const access = await requirePage(req, env, user, id, 'editor');
  if (access.viaShare) throw new HttpError(403, 'uploads are only available to project members');
  const body = await readJson<{ url?: string; name?: string; referer?: string }>(req);
  let target = parseRemoteUrl(str(body.url, 'URL', 2000), req.url);
  let refererHeader = '';
  if (typeof body.referer === 'string' && /^https?:\/\//i.test(body.referer.trim())) {
    try {
      refererHeader = parseRemoteUrl(body.referer.trim(), req.url).href;
    } catch {
      refererHeader = '';
    }
  }
  let res: Response | null = null;
  for (let hop = 0; hop < 4; hop++) {
    res = await fetch(target.href, {
      redirect: 'manual',
      signal: AbortSignal.timeout(30_000),
      headers: {
        accept: 'image/*,audio/*,video/*,application/pdf,*/*;q=0.8',
        ...(refererHeader ? { referer: refererHeader } : {}),
      },
    }).catch((err: Error) => {
      throw new HttpError(502, `could not fetch URL (${err.message})`);
    });
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined);
      const location = res.headers.get('location');
      if (!location) break;
      target = parseRemoteUrl(new URL(location, target).href, req.url);
      continue;
    }
    break;
  }
  if (!res || !res.ok) {
    await res?.body?.cancel().catch(() => undefined);
    throw new HttpError(502, `remote server returned ${res?.status ?? 502}`);
  }
  const cap = await maxFileBytes(env);
  const declared = Number(res.headers.get('content-length'));
  if (cap && Number.isFinite(declared) && declared > cap) {
    await res.body?.cancel().catch(() => undefined);
    throw new HttpError(413, `files on this server may weigh at most ${Math.max(1, Math.round(cap / 1048576))} MB`);
  }
  // With a length that can be trusted (not of a compressed body), the file goes to storage without being held in
  // memory. Otherwise it is read whole, within the limit.
  const limit = cap ?? MAX_REMOTE_BYTES_DEFAULT;
  let size: number;
  let payload: BodyInit;
  if (res.body && Number.isInteger(declared) && declared > 0 && declared <= limit && !res.headers.get('content-encoding')) {
    size = declared;
    payload = res.body.pipeThrough(new FixedLengthStream(declared)) as unknown as BodyInit;
  } else {
    const bytes = await readBoundedBytes(res.body, limit);
    if (!bytes.byteLength) throw new HttpError(400, 'remote file was empty');
    size = bytes.byteLength;
    payload = bytes as unknown as BodyInit;
  }

  let mime = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  const disp = res.headers.get('content-disposition') ?? '';
  const dispMatch = /filename\*?=(?:UTF-8'')?["']?([^"';\n]+)/i.exec(disp)?.[1];
  const urlBase = safeDecode(target.pathname.split('/').filter(Boolean).pop() ?? '');
  let name = sanitizeFileName(body.name?.trim() || (dispMatch ? safeDecode(dispMatch) : '') || urlBase || 'download');
  const dotIdx = name.lastIndexOf('.');
  const ext = dotIdx > 0 ? name.slice(dotIdx).toLowerCase() : '';
  if (!mime || mime === 'application/octet-stream') mime = MIME_FOR_EXT[ext] ?? (mime || 'application/octet-stream');
  if (!ext && EXT_FOR_MIME[mime]) name += EXT_FOR_MIME[mime];
  const saved = await storePageFile(env, user, id, name, mime, size, payload);
  return json(saved, 201);
}

/** The files a page uses (or was the first to upload). */
export async function listFiles(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  await requirePage(req, env, u, id, 'viewer');
  const { results } = await env.DB.prepare(
    `SELECT ${FILE_COLS} FROM files f
     WHERE f.id IN (SELECT file_id FROM file_refs WHERE page_id = ?1) OR f.page_id = ?1
     ORDER BY f.created_at DESC`
  )
    .bind(id)
    .all<FileRow>();
  return json(results.map(publicFile));
}

/** Streams a file (with Range support, so video can seek) to anyone who can read a page that uses it. */
export async function downloadFile(req: Request, env: Env, u: User | null, fid: string): Promise<Response> {
  const f = await loadFile(env, fid);
  if (!(await canRead(req, env, u, f))) throw new HttpError(u ? 404 : 401, u ? 'no such file' : 'sign in required');
  const storage = await storageById(env, f.storage_id);
  if (!storage) throw new HttpError(410, 'the storage holding this file was removed');
  const rawRange = req.headers.get('range');
  const range = rawRange && /^bytes=\d*-\d*$/i.test(rawRange.trim()) ? rawRange.trim() : null;
  let res = await storageClient(env, storage).get(f.key, range);
  if (range && (res.status === 400 || res.status === 405 || res.status === 501)) {
    await res.body?.cancel().catch(() => undefined);
    res = await storageClient(env, storage).get(f.key);
  }
  if (res.status === 416) {
    await res.body?.cancel().catch(() => undefined);
    return new Response(null, { status: 416, headers: { 'content-range': res.headers.get('content-range') ?? `bytes */${f.size}` } });
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => undefined);
    throw new HttpError(res.status === 404 ? 404 : 502, 'file not available from its storage');
  }
  const headers = new Headers();
  for (const h of ['content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
    const v = res.headers.get(h);
    if (v) headers.set(h, v);
  }
  headers.set('content-type', f.mime);
  // Only allow known-safe passive media inline; force attachment + sandbox CSP for everything else (or when ?download=1 is requested).
  const forceDownload = new URL(req.url).searchParams.get('download') === '1';
  const safeInline = /^(?:image\/(?:png|jpeg|jpg|gif|webp|avif|bmp|x-icon|vnd\.microsoft\.icon)|video\/[a-z0-9.+-]+|audio\/[a-z0-9.+-]+|application\/pdf|text\/(?:plain|csv))$/i.test(f.mime);
  headers.set('content-disposition', `${safeInline && !forceDownload ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(f.name)}`);
  headers.set('x-content-type-options', 'nosniff');
  headers.set('content-security-policy', "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'");
  // HTML files may be cleaned in place via the inspector, so avoid immutable caching for them.
  const isHtmlFile = f.mime.toLowerCase().startsWith('text/html') || /\.html?$/i.test(f.name);
  headers.set('cache-control', isHtmlFile ? 'private, no-cache' : 'private, max-age=31536000, immutable');
  return new Response(res.body, { status: res.status, headers });
}

// ---------- the workspace's files ----------

/** Every file of a workspace that the caller may see, with the pages that use it. */
export async function listWorkspaceFiles(env: Env, u: User | null, wid: string): Promise<Response> {
  const user = requireUser(u);
  const wsRole = await requireWorkspace(env, user, wid);
  const isAdmin = wsRole === 'owner' || wsRole === 'admin';
  const visible = new Set((await visibleProjects(env, user, wid)).map((p) => p.id));
  const { results: files } = await env.DB.prepare(
    `SELECT ${FILE_COLS}, u.name AS owner_name, s.name AS storage_name,
            (SELECT p.project_id FROM pages p WHERE p.id = f.page_id) AS origin_project
     FROM files f LEFT JOIN users u ON u.id = f.owner_id LEFT JOIN storages s ON s.id = f.storage_id
     WHERE f.workspace_id = ? ORDER BY f.created_at DESC LIMIT 1000`
  )
    .bind(wid)
    .all<FileRow & { owner_name: string | null; storage_name: string | null; origin_project: string | null }>();
  const fileIds = files.map((f) => f.id);
  const { results: refs } = fileIds.length
    ? await env.DB.prepare(
        `SELECT r.file_id, p.id AS page_id, p.title, p.project_id FROM file_refs r
         JOIN pages p ON p.id = r.page_id WHERE r.file_id IN (SELECT value FROM json_each(?))`
      )
        .bind(JSON.stringify(fileIds))
        .all<{ file_id: string; page_id: string; title: string; project_id: string }>()
    : { results: [] as { file_id: string; page_id: string; title: string; project_id: string }[] };
  const byFile = new Map<string, { id: string; title: string; project_id: string }[]>();
  for (const r of refs) {
    let pages = byFile.get(r.file_id);
    if (!pages) byFile.set(r.file_id, (pages = []));
    pages.push({ id: r.page_id, title: r.title, project_id: r.project_id });
  }
  const out = [];
  for (const f of files) {
    const used = byFile.get(f.id) ?? [];
    const usedVisible = used.filter((p) => visible.has(p.project_id));
    const mayList = isAdmin || f.owner_id === user.id || usedVisible.length > 0 || (!!f.origin_project && visible.has(f.origin_project));
    if (!mayList) continue;
    out.push({
      ...publicFile(f),
      owner_name: f.owner_name,
      storage_name: f.storage_name,
      used_count: usedVisible.length,
      used_in: usedVisible.slice(0, 20).map((p) => ({ id: p.id, title: p.title })),
      can_delete: isAdmin || f.owner_id === user.id,
    });
  }
  return json({ files: out });
}

// ---------- deleting ----------

async function removeFiles(env: Env, files: FileRow[]): Promise<void> {
  if (!files.length) return;
  const touched = new Set<string>();
  const workspaces = new Set<string>();
  const storages = new Map<string, StorageRow | null>();
  const fileIds = files.map((f) => f.id);
  const idsJson = JSON.stringify(fileIds);
  const { results: refRows } = await env.DB.prepare('SELECT page_id FROM file_refs WHERE file_id IN (SELECT value FROM json_each(?))')
    .bind(idsJson)
    .all<{ page_id: string }>();
  for (const r of refRows) touched.add(r.page_id);
  for (const f of files) {
    if (f.storage_id) {
      let storage = storages.get(f.storage_id);
      if (storage === undefined && !storages.has(f.storage_id)) {
        storage = await storageById(env, f.storage_id);
        storages.set(f.storage_id, storage);
      }
      if (storage) await storageClient(env, storage).delete(f.key).catch((err) => console.error('file delete failed', err));
    }
    workspaces.add(f.workspace_id);
  }
  await env.DB.prepare('DELETE FROM files WHERE id IN (SELECT value FROM json_each(?))').bind(idsJson).run();
  // One statement for all of them: a query per file runs past the free plan's per-request limit.
  await env.DB.prepare(
    `DELETE FROM web_clips WHERE kind = 'html' AND EXISTS (
       SELECT 1 FROM json_each(?) j
       WHERE instr(web_clips.file_url, '/api/files/' || j.value || '/') > 0 OR web_clips.file_url = '/api/files/' || j.value)`
  )
    .bind(idsJson)
    .run();
  for (const pid of touched) await tellRoom(env, pid, '/notify', { type: 'files' }).catch(() => undefined);
  for (const wid of workspaces) await syncWorkspaceManifest(env, wid).catch(() => undefined);
}

/** Deletes a single file (and its web_clips) if no other page outside `exceptPageId` uses it. */
export async function removeUnsharedFile(env: Env, user: User, fid: string, exceptPageId?: string): Promise<void> {
  const row = await env.DB.prepare(`SELECT ${FILE_COLS} FROM files f WHERE f.id = ?`).bind(fid).first<FileRow>();
  if (!row || !(await canManage(env, user, row))) return;
  const { results } = await env.DB.prepare(
    exceptPageId
      ? 'SELECT page_id FROM file_refs WHERE file_id = ?1 AND page_id != ?2 LIMIT 1'
      : 'SELECT page_id FROM file_refs WHERE file_id = ?1 LIMIT 1'
  )
    .bind(...(exceptPageId ? [fid, exceptPageId] : [fid]))
    .all<{ page_id: string }>();
  if (results.length > 0) return;
  await removeFiles(env, [row]);
}

/** Deletes a file. One that pages still use needs `?force=1`, and the answer lists them so the caller can warn. */
export async function deleteFile(req: Request, env: Env, u: User | null, fid: string): Promise<Response> {
  const user = requireUser(u);
  const f = await loadFile(env, fid);
  const readable = await canRead(req, env, user, f);
  if (!readable || !(await canManage(env, user, f))) {
    throw new HttpError(readable ? 403 : 404, 'only the uploader or a workspace admin can delete this file');
  }
  const { results: used } = await env.DB.prepare(
    'SELECT p.id, p.title FROM file_refs r JOIN pages p ON p.id = r.page_id WHERE r.file_id = ? LIMIT 20'
  )
    .bind(fid)
    .all<{ id: string; title: string }>();
  if (used.length && new URL(req.url).searchParams.get('force') !== '1') {
    return json({ error: `this file is used in ${used.length} page${used.length === 1 ? '' : 's'}`, used_in: used }, 409);
  }
  await removeFiles(env, [f]);
  return noContent();
}

/** What deleting a page (and its subpages) would mean for files: which are only used here, which are shared. */
export async function deletePreview(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  const user = requireUser(u);
  const access = await requirePage(req, env, user, id, 'editor');
  if (access.viaShare) throw new HttpError(403, 'file usage details are only available to project members');
  await requireProject(env, user, access.page.project_id, 'editor');
  const idRows = await subtreeRows(env, id);
  const realIds = idRows.filter((r) => !r.link_page_id).map((r) => r.id);
  const idsJson = JSON.stringify(realIds);
  const { results } = realIds.length
    ? await env.DB.prepare(
        `SELECT ${FILE_COLS},
                (SELECT COUNT(*) FROM file_refs r WHERE r.file_id = f.id AND r.page_id NOT IN (SELECT value FROM json_each(?1))) AS outside
         FROM files f WHERE f.id IN (SELECT file_id FROM file_refs WHERE page_id IN (SELECT value FROM json_each(?1)))`
      )
        .bind(idsJson)
        .all<FileRow & { outside: number }>()
    : { results: [] as (FileRow & { outside: number })[] };
  const sharedIds = results.filter((f) => f.outside > 0).map((f) => f.id);
  const elsewhereByFile = new Map<string, { id: string; title: string }[]>();
  if (sharedIds.length) {
    const { results: elsewhere } = await env.DB.prepare(
      `SELECT r.file_id, p.id, p.title FROM file_refs r JOIN pages p ON p.id = r.page_id
       WHERE r.file_id IN (SELECT value FROM json_each(?1))
         AND r.page_id NOT IN (SELECT value FROM json_each(?2))`
    )
      .bind(JSON.stringify(sharedIds), idsJson)
      .all<{ file_id: string; id: string; title: string }>();
    for (const row of elsewhere) {
      const list = elsewhereByFile.get(row.file_id) ?? [];
      if (list.length < 3) {
        list.push({ id: row.id, title: row.title });
        elsewhereByFile.set(row.file_id, list);
      }
    }
  }
  const files = [];
  const roleCache = new Map<string, WorkspaceRole | null>();
  for (const f of results) {
    files.push({ ...publicFile(f), shared: f.outside > 0, used_elsewhere: elsewhereByFile.get(f.id) ?? [], can_delete: await canManage(env, user, f, roleCache) });
  }
  return json({ pages: idRows.length, files });
}

async function subtreeRows(env: Env, id: string): Promise<{ id: string; link_page_id: string | null }[]> {
  const { results } = await env.DB.prepare(
    `WITH RECURSIVE sub(id, link_page_id) AS (SELECT id, link_page_id FROM pages WHERE id = ? UNION ALL SELECT p.id, p.link_page_id FROM pages p JOIN sub ON p.parent_id = sub.id) SELECT id, link_page_id FROM sub`
  )
    .bind(id)
    .all<{ id: string; link_page_id: string | null }>();
  return results;
}

/**
 * Called when pages are deleted with "also delete their files": removes the files that no page outside
 * the deleted ones uses (and the user may delete); shared ones stay.
 */
export async function deleteTreeFiles(env: Env, user: User, pageIds: string[]): Promise<{ filesDeleted: number; filesKept: number }> {
  if (!pageIds.length) return { filesDeleted: 0, filesKept: 0 };
  const { results } = await env.DB.prepare(
    `SELECT ${FILE_COLS},
            (SELECT COUNT(*) FROM file_refs r WHERE r.file_id = f.id AND r.page_id NOT IN (SELECT value FROM json_each(?1))) AS outside
     FROM files f WHERE f.id IN (SELECT file_id FROM file_refs WHERE page_id IN (SELECT value FROM json_each(?1)))`
  )
    .bind(JSON.stringify(pageIds))
    .all<FileRow & { outside: number }>();
  const doomed: FileRow[] = [];
  const roleCache = new Map<string, WorkspaceRole | null>();
  let kept = 0;
  for (const f of results) {
    if (f.outside === 0 && (await canManage(env, user, f, roleCache))) doomed.push(f);
    else kept++;
  }
  await removeFiles(env, doomed);
  return { filesDeleted: doomed.length, filesKept: kept };
}

// ---------- which pages use which files ----------

const FILE_URL = /\/api\/files\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//g;

/** File ids a document refers to (in image, video, PDF and file blocks and in links). */
export function fileIdsIn(documentXml: string): string[] {
  return [...new Set([...documentXml.matchAll(FILE_URL)].map((m) => m[1]!))].slice(0, 500);
}

/** Makes file_refs match what a page uses now. Only files of the page's own workspace count. */
export async function syncFileRefs(env: Env, pageId: string, ids: string[]): Promise<void> {
  const json_ids = JSON.stringify(ids);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM file_refs WHERE page_id = ?1 AND file_id NOT IN (SELECT value FROM json_each(?2))').bind(pageId, json_ids),
    env.DB.prepare(
      `INSERT OR IGNORE INTO file_refs (file_id, page_id)
       SELECT f.id, ?1 FROM files f
       WHERE f.id IN (SELECT value FROM json_each(?2))
         AND f.workspace_id = (SELECT pr.workspace_id FROM pages p JOIN projects pr ON pr.id = p.project_id WHERE p.id = ?1)`
    ).bind(pageId, json_ids),
  ]);
  const { results: htmlClips } = await env.DB.prepare("SELECT id, file_url FROM web_clips WHERE page_id = ? AND kind = 'html'")
    .bind(pageId)
    .all<{ id: string; file_url: string }>();
  const idSet = new Set(ids.map((x) => x.toLowerCase()));
  for (const hc of htmlClips) {
    const fid = /\/api\/files\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i.exec(hc.file_url)?.[1]?.toLowerCase();
    if (fid && !idSet.has(fid)) {
      await env.DB.prepare('DELETE FROM web_clips WHERE id = ?').bind(hc.id).run();
    }
  }
}

/**
 * Clones referenced files from other workspaces into `targetWorkspaceId`, enforcing quota and
 * returning an `oldFileId -> newFileId` map for rewriting document links.
 */
export async function cloneFilesToWorkspace(
  env: Env,
  user: User,
  fileIds: string[],
  targetWorkspaceId: string,
  pageIdForFiles: string | null,
  srcWorkspaceId?: string
): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  const unique = [...new Set(fileIds)];
  if (!unique.length) return map;
  const { results: srcFiles } = await env.DB.prepare(
    srcWorkspaceId
      ? `SELECT ${FILE_COLS} FROM files f WHERE f.id IN (SELECT value FROM json_each(?1)) AND f.workspace_id = ?2 AND f.workspace_id != ?3`
      : `SELECT ${FILE_COLS} FROM files f WHERE f.id IN (SELECT value FROM json_each(?1)) AND f.workspace_id != ?2`
  )
    .bind(...(srcWorkspaceId ? [JSON.stringify(unique), srcWorkspaceId, targetWorkspaceId] : [JSON.stringify(unique), targetWorkspaceId]))
    .all<FileRow>();
  if (!srcFiles.length) return map;

  const dstStorage = await requireStorage(env, user.id, targetWorkspaceId);
  const totalBytes = srcFiles.reduce((sum, f) => sum + f.size, 0);
  await checkQuota(env, dstStorage, user.id, targetWorkspaceId, totalBytes);
  await checkWorkspaceQuota(env, targetWorkspaceId, totalBytes);

  const created: { id: string; key: string }[] = [];
  try {
    for (const f of srcFiles) {
      const srcStorage = await storageById(env, f.storage_id);
      if (!srcStorage) throw new HttpError(410, `the storage holding "${f.name}" was removed`);
      const res = await storageClient(env, srcStorage).get(f.key);
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        throw new HttpError(502, `file "${f.name}" is not available from its source storage`);
      }
      const newFileId = newId();
      const newKey = fileKey(targetWorkspaceId, newFileId, f.name.replace(/[^\w.\- ]+/g, '_'));
      await storageClient(env, dstStorage).put(newKey, res.body, f.mime, String(f.size));
      const now = Date.now();
      await env.DB.prepare(
        'INSERT INTO files (id, workspace_id, page_id, owner_id, storage_id, key, name, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
      )
        .bind(newFileId, targetWorkspaceId, pageIdForFiles, user.id, dstStorage.id, newKey, f.name, f.mime, f.size, now)
        .run();
      created.push({ id: newFileId, key: newKey });
      if ((await pastStorageLimit(env, targetWorkspaceId, 'file', newFileId)) || (await pastSharedGrantLimit(env, dstStorage, user.id, targetWorkspaceId))) {
        throw new HttpError(413, "target workspace's storage limit is reached");
      }
      map.set(f.id, newFileId);
    }
  } catch (err) {
    if (created.length) {
      await env.DB.prepare('DELETE FROM files WHERE id IN (SELECT value FROM json_each(?))').bind(JSON.stringify(created.map((c) => c.id))).run().catch(() => undefined);
      const client = storageClient(env, dstStorage);
      for (const c of created) await client.delete(c.key).catch(() => undefined);
    }
    throw err;
  }
  return map;
}

/** After a cross-workspace page move, detaches moved pages from old files and removes unreferenced orphans. */
export async function detachMovedFiles(env: Env, user: User, oldFileIds: string[], movedPageIds: string[]): Promise<void> {
  if (!oldFileIds.length) return;
  const { results } = await env.DB.prepare(
    `SELECT ${FILE_COLS},
            (SELECT COUNT(*) FROM file_refs r WHERE r.file_id = f.id) AS refs
     FROM files f
     WHERE f.id IN (SELECT value FROM json_each(?1))`
  )
    .bind(JSON.stringify(oldFileIds))
    .all<FileRow & { refs: number }>();
  const movedSet = new Set(movedPageIds);
  const roleCache = new Map<string, WorkspaceRole | null>();
  const doomed: FileRow[] = [];
  const detachIds: string[] = [];
  for (const f of results) {
    if (f.refs === 0 && (await canManage(env, user, f, roleCache))) doomed.push(f);
    else if (f.page_id && movedSet.has(f.page_id)) detachIds.push(f.id);
  }
  if (detachIds.length) {
    await env.DB.prepare('UPDATE files SET page_id = NULL WHERE id IN (SELECT value FROM json_each(?1))')
      .bind(JSON.stringify(detachIds))
      .run();
  }
  await removeFiles(env, doomed);
}
