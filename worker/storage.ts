import { logError } from './errors.js';
import type { Env } from './env.js';
import { openPassword, useStorageKey } from './secret.js';
import { HttpError } from './http.js';
import { getAppSetting } from './auth.js';
import { R2BindingBackend, R2S3Backend, type StorageBackend } from './r2.js';

export type { StorageBackend };
export type StorageKind = 'webdav' | 'r2_s3' | 'r2_binding';

/** A user's or admin's storage (WebDAV drive, R2 S3 API, or R2 Worker binding). */
export interface StorageRow {
  id: string;
  user_id: string;
  name: string;
  kind?: StorageKind;
  url: string;
  username: string;
  password: string;
  /** 1 for a storage the admin shares with chosen users. */
  shared?: number;
  /** The folder / prefix part of `url` ('' when the address was saved as one piece). */
  root_path?: string;
}

/** Everything the app keeps in a storage lives under this folder. */
const ROOT = 'cloud-doc';

export const fileKey = (workspaceId: string, fileId: string, name: string) => `${ROOT}/${workspaceId}/files/${fileId}-${name}`;
export const historyKey = (workspaceId: string, pageId: string, versionId: string) =>
  `${ROOT}/${workspaceId}/${pageId}/history/${versionId}.ydoc`;
export const workspaceManifestKey = (workspaceId: string) => `${ROOT}/${workspaceId}/workspace.json`;
export const pageDocKey = (workspaceId: string, pageId: string) => `${ROOT}/${workspaceId}/pages/${pageId}.ydoc`;
export const pageCommentsKey = (workspaceId: string, pageId: string) => `${ROOT}/${workspaceId}/pages/${pageId}.comments.json`;
const historyFolder = (workspaceId: string, pageId: string) => `${ROOT}/${workspaceId}/${pageId}/history/`;
export const workspaceFolder = (workspaceId: string) => `${ROOT}/${workspaceId}/`;

/** Folders known to exist, per storage, for this isolate (bounded FIFO). */
const madeDirs = new Set<string>();
const MAX_MADE_DIRS = 2000;

function rememberDir(cacheKey: string) {
  madeDirs.add(cacheKey);
  if (madeDirs.size > MAX_MADE_DIRS) {
    const oldest = madeDirs.values().next().value;
    if (oldest !== undefined) madeDirs.delete(oldest);
  }
}

/** Clears cached WebDAV parent directory entries after a storage URL/folder changes. */
export function forgetAllStorageDirs(): void {
  madeDirs.clear();
}

export function forgetStorageDirs(storageId: string): void {
  const prefix = `${storageId}:`;
  for (const key of madeDirs) if (key.startsWith(prefix)) madeDirs.delete(key);
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)));
}

export async function readTextBounded(body: ReadableStream<Uint8Array> | null, maxBytes: number, failOnExceed = false): Promise<string> {
  if (!body) return '';
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      const room = maxBytes - total;
      if (room <= 0 || (failOnExceed && value.byteLength > room)) {
        await reader.cancel().catch(() => undefined);
        if (failOnExceed) throw new HttpError(413, 'response exceeds maximum size');
        break;
      }
      if (value.byteLength > room) {
        chunks.push(value.subarray(0, room));
        total += room;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(out);
}

export class WebDav implements StorageBackend {
  constructor(
    private readonly s: Pick<StorageRow, 'id' | 'url' | 'username' | 'password'>,
    private readonly plainPassword = false
  ) {}

  private url(key: string): string {
    const segments = key.split('/');
    const path = segments
      .map((seg, i, all) => {
        if (seg === '.' || seg === '..') throw new HttpError(400, 'invalid storage key');
        return seg === '' && i === all.length - 1 ? '' : encodeURIComponent(seg);
      })
      .join('/');
    return `${this.s.url.replace(/\/+$/, '')}/${path}`;
  }

  private async headers(extra: Record<string, string> = {}): Promise<Record<string, string>> {
    if (!this.s.username) return extra;
    const pwd = this.plainPassword ? this.s.password : await openPassword(this.s.password);
    const pair = new TextEncoder().encode(`${this.s.username}:${pwd}`);
    return { authorization: `Basic ${btoa(String.fromCharCode(...pair))}`, ...extra };
  }

  private async request(method: string, key: string, init: RequestInit & { headers?: Record<string, string> } = {}) {
    let res: Response;
    try {
      res = await fetch(this.url(key), {
        ...init,
        method,
        redirect: 'manual',
        signal: init.signal ?? AbortSignal.timeout(30_000),
        headers: await this.headers(init.headers),
      });
    } catch {
      throw new HttpError(502, 'storage backend is unreachable');
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined);
      throw new HttpError(502, 'storage backend redirect rejected');
    }
    return res;
  }

  /** Creates the parent folders of `key` (generic WebDAV servers need them to exist). */
  private async ensureParents(key: string): Promise<void> {
    const parts = key.split('/').slice(0, -1);
    for (let i = 1; i <= parts.length; i++) {
      const dir = `${parts.slice(0, i).join('/')}/`;
      const cacheKey = `${this.s.id}:${dir}`;
      if (madeDirs.has(cacheKey)) continue;
      await this.makeFolder(dir);
      rememberDir(cacheKey);
    }
  }

  /**
   * Creates one folder; one that exists is fine. Another request may be creating it at the same moment (there is no
   * waiting for it: see ensureSchema in migrate.ts), which some servers answer with a conflict or a lock: look, and try
   * again, before calling that a failure.
   */
  private async makeFolder(dir: string): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      const res = await this.request('MKCOL', dir);
      await res.body?.cancel().catch(() => undefined);
      // 201 created, 405 already exists
      if (res.ok || res.status === 405) return;
      if ((res.status === 409 || res.status === 423) && (await this.propfind(dir)) === 207) return;
      if ((res.status !== 409 && res.status !== 423) || attempt >= 2) throw new HttpError(502, `storage refused to create a folder (${res.status})`);
      await new Promise((resolve) => setTimeout(resolve, 150 * (attempt + 1)));
    }
  }

  async put(key: string, body: BodyInit | null, contentType: string, length?: string | null): Promise<void> {
    await this.ensureParents(key);
    const headers = { 'content-type': contentType, ...(length ? { 'content-length': length } : {}) };
    let res = await this.request('PUT', key, { body, headers });
    if (res.status === 404 || res.status === 409) {
      await res.body?.cancel().catch(() => undefined);
      forgetStorageDirs(this.s.id);
      if (!(body instanceof ReadableStream)) {
        await this.ensureParents(key);
        res = await this.request('PUT', key, { body, headers });
      }
    }
    await res.body?.cancel().catch(() => undefined);
    if (!res.ok) throw new HttpError(502, `storage upload failed (${res.status})`);
  }

  get(key: string, range?: string | null): Promise<Response> {
    return this.request('GET', key, { headers: range ? { range } : {} });
  }

  /** Deletes a file or folder; missing is fine. */
  async delete(key: string): Promise<void> {
    const res = await this.request('DELETE', key);
    await res.body?.cancel().catch(() => undefined);
    if (!res.ok && res.status !== 404) throw new HttpError(502, `storage delete failed (${res.status})`);
  }

  /** HTTP status of a PROPFIND on `key` (0 = unreachable is thrown as 502 by request). */
  async propfind(key = ''): Promise<number> {
    const res = await this.request('PROPFIND', key, { headers: { depth: '0' } });
    await res.body?.cancel().catch(() => undefined);
    return res.status;
  }

  /** Creates `segments` one level at a time below this storage's URL; folders that exist are fine. */
  async makeFolders(segments: string[]): Promise<void> {
    for (let i = 1; i <= segments.length; i++) {
      const res = await this.request('MKCOL', `${segments.slice(0, i).join('/')}/`);
      await res.body?.cancel().catch(() => undefined);
      if (!res.ok && res.status !== 405) throw new HttpError(502, `the server refused to create the folder "${segments.slice(0, i).join('/')}" (${res.status})`);
    }
  }

  /** Names of the folders directly inside `key` (empty when it doesn't exist). */
  async listFolders(key: string): Promise<string[]> {
    const res = await this.request('PROPFIND', key, { headers: { depth: '1' } });
    if (res.status === 404) {
      await res.body?.cancel().catch(() => undefined);
      return [];
    }
    if (res.status !== 207) {
      await res.body?.cancel().catch(() => undefined);
      throw new HttpError(502, `storage could not list its folders (${res.status})`);
    }
    const xml = await readTextBounded(res.body, 2_000_000);
    const collectionPathname = new URL(this.url(key.endsWith('/') || key === '' ? key : `${key}/`)).pathname.replace(/\/+$/, '');
    const names: string[] = [];
    for (const m of xml.matchAll(/<(?:[\w.-]+:)?href(?:\s[^>]*)?>([^<]+)<\/(?:[\w.-]+:)?href>/gi)) {
      let path = decodeXmlEntities(m[1]!);
      try {
        if (/^https?:\/\//i.test(path)) path = new URL(path).pathname;
        path = decodeURIComponent(path);
      } catch {
        continue;
      }
      if (!path.endsWith('/')) continue; // a file, not a folder
      const cleanEntry = path.replace(/\/+$/, '');
      if (cleanEntry === collectionPathname) continue;
      const name = cleanEntry.split('/').pop() ?? '';
      if (name) names.push(name);
    }
    return [...new Set(names)];
  }

  /** Checks the folder is reachable and the credentials work. */
  async check(): Promise<{ ok: boolean; message: string }> {
    const res = await this.request('PROPFIND', '', { headers: { depth: '0' } }).catch((e: Error) => e);
    if (res instanceof Error) return { ok: false, message: res.message };
    await res.body?.cancel().catch(() => undefined);
    if (res.status === 207 || res.ok) return { ok: true, message: 'Connected' };
    if (res.status === 401 || res.status === 403) return { ok: false, message: 'Wrong username or password' };
    if (res.status === 404) return { ok: false, message: 'Folder not found' };
    return { ok: false, message: `Unexpected answer from the server (${res.status})` };
  }
}

export function storageClient(
  env: Env,
  s: Pick<StorageRow, 'id' | 'kind' | 'url' | 'username' | 'password' | 'root_path'>,
  plainPassword = false
): StorageBackend {
  useStorageKey(env.STORAGE_KEY);
  if (s.kind === 'r2_binding') {
    if (!env.R2) throw new HttpError(500, 'R2 Worker binding (`R2`) is not configured in wrangler.toml');
    return new R2BindingBackend(env.R2, s.root_path ?? '');
  }
  if (s.kind === 'r2_s3') {
    const { baseUrl, path } = splitUrl(s.url, s.root_path ?? '');
    return new R2S3Backend(baseUrl, path, s.username, s.password, plainPassword);
  }
  return new WebDav(s, plainPassword);
}

export async function storageById(env: Env, id: string | null): Promise<StorageRow | null> {
  if (!id) return null;
  return env.DB.prepare('SELECT id, user_id, name, kind, url, username, password, shared, root_path FROM storages WHERE id = ?')
    .bind(id)
    .first<StorageRow>();
}

/** The storage a user writes to in a workspace: a bound personal override,
 * then a workspace binding, then their personal override/default. */
export async function resolveStorage(env: Env, userId: string, workspaceId: string): Promise<StorageRow | null> {
  return env.DB.prepare(
    `SELECT id, user_id, name, kind, url, username, password, shared, root_path FROM storages WHERE id = COALESCE(
       (SELECT ws.storage_id FROM workspace_storage ws
        JOIN workspace_storage_bindings b ON b.workspace_id = ws.workspace_id AND b.storage_id = ws.storage_id
        WHERE ws.workspace_id = ? AND ws.user_id = ?),
       (SELECT storage_id FROM workspace_storage_bindings WHERE workspace_id = ? ORDER BY created_at LIMIT 1),
       (SELECT storage_id FROM workspace_storage WHERE workspace_id = ? AND user_id = ?),
       (SELECT default_storage_id FROM users WHERE id = ?))`
  )
    .bind(workspaceId, userId, workspaceId, workspaceId, userId, userId)
    .first<StorageRow>();
}

/** Primary storage bound to a workspace (for background mirroring of metadata, pages and comments). */
export async function workspacePrimaryStorage(env: Env, workspaceId: string): Promise<StorageRow | null> {
  return env.DB.prepare(
    `SELECT s.id, s.user_id, s.name, s.kind, s.url, s.username, s.password, s.shared, s.root_path
     FROM workspace_storage_bindings b JOIN storages s ON s.id = b.storage_id
     WHERE b.workspace_id = ? ORDER BY b.created_at LIMIT 1`
  )
    .bind(workspaceId)
    .first<StorageRow>();
}

/** Bytes a user keeps in storages: uploaded files plus history snapshots. */
export async function usage(env: Env, userId: string): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT (SELECT COALESCE(SUM(size), 0) FROM files WHERE owner_id = ?)
          + (SELECT COALESCE(SUM(size), 0) FROM page_versions WHERE owner_id = ?) AS used`
  )
    .bind(userId, userId)
    .first<{ used: number }>();
  return row?.used ?? 0;
}

const mb = (n: number) => `${Math.round(n / 1048576)} MB`;

/**
 * Batched shared storage usage keyed by `${storageId}|${granteeId}` so Settings and Admin Stats
 * never run N+1 SQL queries per grant.
 */
export async function sharedUsageMap(env: Env, granteeId?: string): Promise<Map<string, number>> {
  const filter = granteeId ? 'WHERE storage_id IS NOT NULL AND funder_id = ?1' : 'WHERE storage_id IS NOT NULL AND funder_id IS NOT NULL';
  const stmt = env.DB.prepare(
    `SELECT storage_id, funder_id, SUM(bytes) AS used FROM (
       SELECT f.storage_id AS storage_id, COALESCE(b.granted_user_id, f.owner_id) AS funder_id, f.size AS bytes
       FROM files f
       LEFT JOIN workspace_storage_bindings b ON b.workspace_id = f.workspace_id AND b.storage_id = f.storage_id
       UNION ALL
       SELECT v.storage_id AS storage_id, COALESCE(b.granted_user_id, v.owner_id) AS funder_id, v.size AS bytes
       FROM page_versions v
       JOIN pages p ON p.id = v.page_id JOIN projects pr ON pr.id = p.project_id
       LEFT JOIN workspace_storage_bindings b ON b.workspace_id = pr.workspace_id AND b.storage_id = v.storage_id
     ) ${filter}
     GROUP BY storage_id, funder_id`
  );
  const { results } = await (granteeId ? stmt.bind(granteeId) : stmt).all<{ storage_id: string; funder_id: string; used: number }>();
  return new Map(results.map((r) => [`${r.storage_id}|${r.funder_id}`, r.used ?? 0]));
}

/** Bytes counted against a user's allocation of a shared storage: what workspaces funded by them keep there. */
export async function sharedUsage(env: Env, storageId: string, granteeId: string): Promise<number> {
  const row = await env.DB.prepare(
    `SELECT
       (SELECT COALESCE(SUM(f.size), 0) FROM files f
          LEFT JOIN workspace_storage_bindings b ON b.workspace_id = f.workspace_id AND b.storage_id = f.storage_id
        WHERE f.storage_id = ?1 AND COALESCE(b.granted_user_id, f.owner_id) = ?2)
     + (SELECT COALESCE(SUM(v.size), 0) FROM page_versions v
          JOIN pages p ON p.id = v.page_id JOIN projects pr ON pr.id = p.project_id
          LEFT JOIN workspace_storage_bindings b ON b.workspace_id = pr.workspace_id AND b.storage_id = v.storage_id
        WHERE v.storage_id = ?1 AND COALESCE(b.granted_user_id, v.owner_id) = ?2) AS used`
  )
    .bind(storageId, granteeId)
    .first<{ used: number }>();
  return row?.used ?? 0;
}

/**
 * Whose allocation a write to `storage` in `workspaceId` counts against: for a shared storage, the user
 * whose grant the workspace was bound with (else the writer); nobody for a person's own storage.
 */
export async function fundingUser(env: Env, storage: StorageRow, writerId: string, workspaceId: string): Promise<string | null> {
  if (!storage.shared) return null;
  const bound = await env.DB.prepare('SELECT granted_user_id FROM workspace_storage_bindings WHERE workspace_id = ? AND storage_id = ?')
    .bind(workspaceId, storage.id)
    .first<{ granted_user_id: string | null }>();
  return bound?.granted_user_id ?? writerId;
}

/** Throws when `adding` more bytes would pass the allocation of a shared storage. Own storages have no limit. */
export async function checkQuota(env: Env, storage: StorageRow, writerId: string, workspaceId: string, adding: number): Promise<void> {
  const funder = await fundingUser(env, storage, writerId, workspaceId);
  if (!funder) return;
  const grant = await env.DB.prepare('SELECT limit_bytes FROM storage_grants WHERE storage_id = ? AND user_id = ?')
    .bind(storage.id, funder)
    .first<{ limit_bytes: number | null }>();
  if (!grant) throw new HttpError(403, 'this shared storage is no longer allocated to the workspace owner');
  if (grant.limit_bytes == null) return;
  const used = await sharedUsage(env, storage.id, funder);
  if (used + adding > grant.limit_bytes) {
    throw new HttpError(413, `the shared storage allocation is full: ${mb(used)} of ${mb(grant.limit_bytes)} used`);
  }
}

export async function pastSharedGrantLimit(env: Env, storage: StorageRow, writerId: string, workspaceId: string): Promise<boolean> {
  const funder = await fundingUser(env, storage, writerId, workspaceId);
  if (!funder) return false;
  const grant = await env.DB.prepare('SELECT limit_bytes FROM storage_grants WHERE storage_id = ? AND user_id = ?')
    .bind(storage.id, funder)
    .first<{ limit_bytes: number | null }>();
  if (!grant) return true;
  if (grant.limit_bytes == null) return false;
  return (await sharedUsage(env, storage.id, funder)) > grant.limit_bytes;
}

/** The storage to write to, or a clear error telling the user to set one up. */
export async function requireStorage(env: Env, userId: string, workspaceId: string): Promise<StorageRow> {
  const s = await resolveStorage(env, userId, workspaceId);
  if (!s) throw new HttpError(409, 'this workspace has no storage: a workspace owner can add one in Workspace settings');
  return s;
}

export async function workspaceOfPage(env: Env, pageId: string): Promise<string> {
  const row = await env.DB.prepare('SELECT pr.workspace_id FROM pages p JOIN projects pr ON pr.id = p.project_id WHERE p.id = ?')
    .bind(pageId)
    .first<{ workspace_id: string }>();
  if (!row) throw new HttpError(404, 'no such page');
  return row.workspace_id;
}

// ---------- queued deletes ----------

const TRASH_STEP = 20; // outgoing requests per drain: well inside the free plan's 50
const TRASH_ATTEMPTS = 10;
const TRASH_RETRY = 5 * 60 * 1000;

/** The statement that queues objects for deletion; batch it with the removal of the rows that point at them. */
export function queueStorageDeletes(env: Env, items: { storageId: string; key: string }[]) {
  return env.DB.prepare(
    `INSERT OR IGNORE INTO storage_trash (storage_id, key)
     SELECT json_extract(value, '$.storageId'), json_extract(value, '$.key') FROM json_each(?)
     WHERE json_extract(value, '$.storageId') IN (SELECT id FROM storages)`
  ).bind(JSON.stringify(items));
}

/** Removes some of what is queued. A failed delete is tried again later, and given up after a while. */
export async function drainStorageTrash(env: Env): Promise<void> {
  const now = Date.now();
  const { results } = await env.DB.prepare(
    'SELECT rowid AS id, storage_id, key, attempts FROM storage_trash WHERE not_before <= ? ORDER BY not_before, rowid LIMIT ?'
  )
    .bind(now, TRASH_STEP)
    .all<{ id: number; storage_id: string; key: string; attempts: number }>();
  if (!results.length) return;
  const storages = new Map<string, StorageRow | null>();
  const done: number[] = [];
  const failed: number[] = [];
  for (const item of results) {
    try {
      if (!storages.has(item.storage_id)) storages.set(item.storage_id, await storageById(env, item.storage_id));
      const storage = storages.get(item.storage_id);
      if (storage) await storageClient(env, storage).delete(item.key);
      done.push(item.id);
    } catch (err) {
      logError(env, 'storage', 'storage cleanup failed', err);
      (item.attempts + 1 >= TRASH_ATTEMPTS ? done : failed).push(item.id);
    }
  }
  await env.DB.batch([
    env.DB.prepare('DELETE FROM storage_trash WHERE rowid IN (SELECT value FROM json_each(?))').bind(JSON.stringify(done)),
    env.DB.prepare(
      'UPDATE storage_trash SET attempts = attempts + 1, not_before = ? + (attempts + 1) * ? WHERE rowid IN (SELECT value FROM json_each(?))'
    ).bind(now, TRASH_RETRY, JSON.stringify(failed)),
  ]);
}

/**
 * Finds, in one query, where the pages' history and copies are kept, and returns the cleanup to run once their rows
 * are gone. Deleting rows first means a request that hits a limit leaves stray files, not a half-deleted tree.
 */
export async function planPageCleanup(env: Env, workspaceId: string, pageIds: string[]): Promise<() => Promise<void>> {
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT s.id, s.user_id, s.name, s.kind, s.url, s.username, s.password, s.root_path FROM storages s
     WHERE s.id IN (
       SELECT storage_id FROM page_versions WHERE page_id IN (SELECT value FROM json_each(?1))
       UNION SELECT storage_id FROM workspace_storage_bindings WHERE workspace_id = ?2
     )`
  )
    .bind(JSON.stringify(pageIds), workspaceId)
    .all<StorageRow>();
  return async () => {
    const items = results.flatMap((s) =>
      pageIds.flatMap((pageId) =>
        [historyFolder(workspaceId, pageId), pageDocKey(workspaceId, pageId), pageCommentsKey(workspaceId, pageId)].map((key) => ({ storageId: s.id, key }))
      )
    );
    await queueStorageDeletes(env, items).run();
    await drainStorageTrash(env);
  };
}

/** Removes everything a workspace keeps from every storage it used (files, pages, comments and page history). */
export async function deleteWorkspaceData(env: Env, workspaceId: string): Promise<void> {
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT s.id, s.user_id, s.name, s.kind, s.url, s.username, s.password, s.root_path FROM storages s
     WHERE s.id IN (SELECT storage_id FROM files WHERE workspace_id = ?1
                    UNION SELECT v.storage_id FROM page_versions v JOIN pages p ON p.id = v.page_id JOIN projects pr ON pr.id = p.project_id WHERE pr.workspace_id = ?1
                    UNION SELECT storage_id FROM workspace_storage_bindings WHERE workspace_id = ?1)`
  )
    .bind(workspaceId)
    .all<StorageRow>();
  // Pages moved to another workspace keep their history (and offloaded copy) under this one's folder.
  const folder = workspaceFolder(workspaceId);
  const kept = await env.DB.prepare(
    `SELECT 1 FROM page_versions v JOIN pages p ON p.id = v.page_id JOIN projects pr ON pr.id = p.project_id
       WHERE pr.workspace_id != ?1 AND instr(v.storage_key, ?2) = 1
     UNION ALL
     SELECT 1 FROM pages p JOIN projects pr ON pr.id = p.project_id WHERE pr.workspace_id != ?1 AND instr(p.cold_key, ?2) = 1
     LIMIT 1`
  )
    .bind(workspaceId, folder)
    .first();
  // Then only what is certainly this workspace's goes: its files, manifest and the folders of its own pages.
  const doomed = [folder];
  if (kept) {
    const { results: own } = await env.DB.prepare('SELECT p.id FROM pages p JOIN projects pr ON pr.id = p.project_id WHERE pr.workspace_id = ?')
      .bind(workspaceId)
      .all<{ id: string }>();
    doomed.splice(0, 1, `${folder}files/`, workspaceManifestKey(workspaceId));
    for (const { id } of own) {
      doomed.push(historyFolder(workspaceId, id), pageDocKey(workspaceId, id), pageCommentsKey(workspaceId, id));
    }
  }
  for (const s of results) {
    for (const path of doomed) {
      await storageClient(env, s).delete(path).catch((err) => logError(env, 'storage', 'storage cleanup failed', err));
    }
  }
}

// ---------- address: server URL + folder path ----------

/** A folder path as clean segments: no empty, `.` or `..` parts, no control characters or backslashes. */
export function cleanPath(v: unknown): string[] {
  const raw = typeof v === 'string' ? v : '';
  if (raw.length > 300) throw new HttpError(400, 'the folder path is too long');
  const parts = raw.split('/').map((p) => p.trim()).filter(Boolean);
  for (const p of parts) {
    if (p === '.' || p === '..' || /[\\\u0000-\u001f]/.test(p)) throw new HttpError(400, 'the folder path can only use plain folder names');
  }
  return parts;
}

const encodePath = (parts: string[]) => parts.map(encodeURIComponent).join('/');

/** The full address of a folder: the server URL (no trailing slash) plus its path. */
export const joinUrl = (base: string, parts: string[]) => (parts.length ? `${base.replace(/\/+$/, '')}/${encodePath(parts)}` : base.replace(/\/+$/, ''));

/** Splits a saved full URL back into server URL and path, using the stored `root_path`. */
export function splitUrl(url: string, rootPath: string): { baseUrl: string; path: string } {
  const parts = rootPath.split('/').filter(Boolean);
  const suffix = parts.length ? `/${encodePath(parts)}` : '';
  if (suffix && url.endsWith(suffix)) return { baseUrl: url.slice(0, url.length - suffix.length), path: parts.join('/') };
  return { baseUrl: url, path: '' };
}

export interface ProbeResult {
  ok: boolean;
  message: string;
  /** The server answered but the folder doesn't exist yet (and wasn't asked to be created). */
  missing?: boolean;
  created?: boolean;
}

/**
 * Checks a storage in two steps so the message says which part is wrong: the server (address and login), then
 * the folder under it. With `create`, a missing folder is made (each level in turn).
 */
export async function probeStorage(
  env: Env,
  s: Pick<StorageRow, 'id' | 'kind' | 'url' | 'username' | 'password' | 'root_path'>,
  rootPath: string,
  create: boolean,
  plainPassword = false
): Promise<ProbeResult> {
  if (s.kind === 'r2_binding' || s.kind === 'r2_s3') {
    try {
      return await storageClient(env, { ...s, root_path: rootPath }, plainPassword).check();
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : String(err) };
    }
  }
  const parts = rootPath.split('/').filter(Boolean);
  const { baseUrl } = splitUrl(s.url, rootPath);
  const server = new WebDav({ ...s, url: baseUrl }, plainPassword);
  try {
    const status = await server.propfind('');
    if (status === 401 || status === 403) return { ok: false, message: 'Wrong username or password' };
    if (status === 404) return { ok: false, message: parts.length ? 'Server URL not found: check the address' : 'Folder not found' };
    if (status !== 207 && !(status >= 200 && status < 300)) return { ok: false, message: `Unexpected answer from the server (${status})` };
    if (!parts.length) return { ok: true, message: 'Connected' };
    const folder = await new WebDav(s, plainPassword).propfind('');
    if (folder === 207 || (folder >= 200 && folder < 300)) return { ok: true, message: 'Connected' };
    if (folder !== 404) return { ok: false, message: `Unexpected answer for the folder (${folder})` };
    if (!create) return { ok: false, missing: true, message: `The folder "${parts.join('/')}" doesn't exist yet` };
    await server.makeFolders(parts);
    return { ok: true, created: true, message: `Connected; created the folder "${parts.join('/')}"` };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

// ---------- global & workspace limits ----------

export interface WorkspaceLimits {
  /** Bytes of files plus page history; null = no limit. */
  storageLimit: number | null;
  maxPages: number | null;
  /** Comments in the whole workspace; null = no limit. */
  maxComments: number | null;
}

export async function workspaceLimits(env: Env, wid: string): Promise<WorkspaceLimits> {
  const row = await env.DB.prepare('SELECT storage_limit, max_pages, max_comments FROM workspaces WHERE id = ?')
    .bind(wid)
    .first<{ storage_limit: number | null; max_pages: number | null; max_comments: number | null }>();
  return { storageLimit: row?.storage_limit ?? null, maxPages: row?.max_pages ?? null, maxComments: row?.max_comments ?? null };
}

/** What a workspace keeps right now: file bytes, history bytes, page count. */
export async function workspaceUsage(env: Env, wid: string): Promise<{ files: number; history: number; bytes: number; pages: number; fileCount: number; comments: number }> {
  const row = await env.DB.prepare(
    `SELECT (SELECT COALESCE(SUM(size), 0) FROM files WHERE workspace_id = ?1) AS files,
            (SELECT COUNT(*) FROM files WHERE workspace_id = ?1) AS file_count,
            (SELECT COALESCE(SUM(v.size), 0) FROM page_versions v JOIN pages p ON p.id = v.page_id JOIN projects pr ON pr.id = p.project_id WHERE pr.workspace_id = ?1) AS history,
            (SELECT COUNT(*) FROM pages p JOIN projects pr ON pr.id = p.project_id WHERE pr.workspace_id = ?1) AS pages,
            (SELECT COUNT(*) FROM comments c JOIN pages p ON p.id = c.page_id JOIN projects pr ON pr.id = p.project_id WHERE pr.workspace_id = ?1) AS comments`
  )
    .bind(wid)
    .first<{ files: number; file_count: number; history: number; pages: number; comments: number }>();
  const files = row?.files ?? 0;
  const history = row?.history ?? 0;
  return { files, history, bytes: files + history, pages: row?.pages ?? 0, fileCount: row?.file_count ?? 0, comments: row?.comments ?? 0 };
}

/** The most one uploaded file may weigh on this instance (set by the admin); null = no cap. */
export async function maxFileBytes(env: Env): Promise<number | null> {
  const n = Number(await getAppSetting(env, 'max_file_bytes'));
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Limits a new workspace starts with (set by the admin). */
export async function defaultLimits(env: Env): Promise<WorkspaceLimits> {
  const num = async (key: string) => {
    const n = Number(await getAppSetting(env, key));
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
  };
  return { storageLimit: await num('default_storage_limit'), maxPages: await num('default_max_pages'), maxComments: await num('default_max_comments') };
}

/** Throws 413 when `adding` more bytes would take the workspace past its storage limit. */
export async function checkWorkspaceQuota(env: Env, wid: string, adding: number): Promise<void> {
  const { storageLimit } = await workspaceLimits(env, wid);
  if (storageLimit == null) return;
  const { bytes } = await workspaceUsage(env, wid);
  if (bytes + adding > storageLimit) {
    throw new HttpError(413, `this workspace's storage limit is reached: ${mb(bytes)} of ${mb(storageLimit)} used`);
  }
}

/**
 * After a write: does this item sit past the storage limit? Items are ranked by the order they were inserted (the
 * database writes one at a time, so that order is the same for everyone), and an item is kept only if everything
 * inserted up to and including it fits. When uploads race, each passed the check on its own; this keeps exactly the
 * ones that fit and undoes only the rest. (A file also counts all history, a version also counts all files: that
 * can only make it stricter.)
 */
export async function pastStorageLimit(env: Env, wid: string, kind: 'file' | 'version', id: string): Promise<boolean> {
  const { storageLimit } = await workspaceLimits(env, wid);
  if (storageLimit == null) return false;
  const files = kind === 'file' ? 'rowid <= (SELECT rowid FROM files WHERE id = ?2)' : '1';
  const versions = kind === 'version' ? 'v.rowid <= (SELECT rowid FROM page_versions WHERE id = ?2)' : '1';
  const row = await env.DB.prepare(
    `SELECT (SELECT COALESCE(SUM(size), 0) FROM files WHERE workspace_id = ?1 AND ${files})
          + (SELECT COALESCE(SUM(v.size), 0) FROM page_versions v JOIN pages p ON p.id = v.page_id JOIN projects pr ON pr.id = p.project_id
             WHERE pr.workspace_id = ?1 AND ${versions}) AS bytes`
  )
    .bind(wid, id)
    .first<{ bytes: number }>();
  return (row?.bytes ?? 0) > storageLimit;
}

/** Throws 403 when the workspace already has as many pages as it may. */
export async function checkPageLimit(env: Env, wid: string, adding = 1): Promise<void> {
  const { maxPages } = await workspaceLimits(env, wid);
  if (maxPages == null) return;
  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM pages p JOIN projects pr ON pr.id = p.project_id WHERE pr.workspace_id = ?1')
    .bind(wid)
    .first<{ n: number }>();
  if ((row?.n ?? 0) + adding > maxPages) throw new HttpError(403, `this workspace is limited to ${maxPages} pages`);
}

/** After creating a page: is it beyond the page limit, counting pages in the order they were inserted? (See pastStorageLimit.) */
export async function pastPageLimit(env: Env, wid: string, id: string): Promise<boolean> {
  const { maxPages } = await workspaceLimits(env, wid);
  if (maxPages == null) return false;
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM pages p JOIN projects pr ON pr.id = p.project_id
     WHERE pr.workspace_id = ?1 AND p.rowid <= (SELECT rowid FROM pages WHERE id = ?2)`
  )
    .bind(wid, id)
    .first<{ n: number }>();
  return (row?.n ?? 0) > maxPages;
}

/** Throws 403 when the workspace already has as many comments as it may. */
export async function checkCommentLimit(env: Env, wid: string, adding = 1): Promise<void> {
  const { maxComments } = await workspaceLimits(env, wid);
  if (maxComments == null) return;
  const row = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM comments c JOIN pages p ON p.id = c.page_id JOIN projects pr ON pr.id = p.project_id WHERE pr.workspace_id = ?1'
  )
    .bind(wid)
    .first<{ n: number }>();
  if ((row?.n ?? 0) + adding > maxComments) throw new HttpError(403, `this workspace is limited to ${maxComments} comments`);
}

/** After adding a comment: is it beyond the comment limit, counting comments in the order they were inserted? (See pastStorageLimit.) */
export async function pastCommentLimit(env: Env, wid: string, id: string): Promise<boolean> {
  const { maxComments } = await workspaceLimits(env, wid);
  if (maxComments == null) return false;
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM comments c JOIN pages p ON p.id = c.page_id JOIN projects pr ON pr.id = p.project_id
     WHERE pr.workspace_id = ?1 AND c.rowid <= (SELECT rowid FROM comments WHERE id = ?2)`
  )
    .bind(wid, id)
    .first<{ n: number }>();
  return (row?.n ?? 0) > maxComments;
}

/** The most one page's document may weigh on this instance (set by the admin; default 10 MB). A larger page is made read-only. */
export const DEFAULT_MAX_PAGE_BYTES = 10 * 1024 * 1024;
export async function maxPageBytes(env: Env): Promise<number> {
  const n = Number(await getAppSetting(env, 'max_page_bytes'));
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_MAX_PAGE_BYTES;
}
