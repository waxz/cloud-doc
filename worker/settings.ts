import { sealPassword } from './secret.js';
import { adminContactEmail, avatarUrl, getAppSetting, hashPassword, pruneExpiredPlaygroundUsers, recoveryEnabled, requireAdmin, requireUser, type User, verifyPassword, revokeOtherAccess } from './auth.js';
import { forgetRateLimits } from './ratelimit.js';
import type { Env } from './env.js';
import { HttpError, json, newId, noContent, randomToken, readJson, str } from './http.js';
import { invalidatePlaygroundCache } from './access.js';
import { cleanPath, forgetStorageDirs, joinUrl, probeStorage, sharedUsageMap, splitUrl, storageById, type StorageKind, usage } from './storage.js';

// ---------- storages ----------
// A user manages only their own storages. The admin shares storages of their own with chosen users, each
// with a limit (see "shared storages" below); a user can build workspaces on those without owning them.

/** Only the signed-in user's own storages. (Nobody sets up another person's storage, admins included.) */
function ownerOnly(user: User | null, uid: string): string {
  const u = requireUser(user);
  if (uid === 'me' || uid === u.id) return u.id;
  throw new HttpError(403, 'storages are set up by their owners; an admin can share a storage of their own instead');
}

async function ownedStorage(env: Env, user: User | null, sid: string) {
  const u = requireUser(user);
  const s = await storageById(env, sid);
  if (!s || s.user_id !== u.id || s.shared) throw new HttpError(404, 'no such storage');
  return s;
}

/** A storage the user can build or use workspaces on: one of their own, or a shared one allocated to them. */
export async function usableStorage(env: Env, userId: string, storageId: string) {
  const s = await storageById(env, storageId);
  if (!s) return null;
  if (s.user_id === userId && !s.shared) return s;
  if (s.shared && (await env.DB.prepare('SELECT 1 FROM storage_grants WHERE storage_id = ? AND user_id = ?').bind(storageId, userId).first())) return s;
  return null;
}

function cleanUrl(v: unknown, reqUrl?: string): string {
  const raw = str(v, 'WebDAV URL', 500);
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new HttpError(400, 'the WebDAV URL is not valid');
  }
  const reqOrigin = reqUrl ? (() => { try { return new URL(reqUrl); } catch { return null; } })() : null;
  const allowLocal = !!reqOrigin && reqOrigin.protocol === 'http:' && (reqOrigin.hostname === 'localhost' || reqOrigin.hostname === '127.0.0.1' || reqOrigin.hostname === '[::1]');
  const isLocal = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '[::1]' || u.hostname === '::1';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLocal && allowLocal)) {
    throw new HttpError(400, 'the WebDAV URL must start with https://');
  }
  if (u.username || u.password) throw new HttpError(400, 'put the username and password in their own fields, not in the URL');
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
}

const VALID_KINDS = new Set<StorageKind>(['webdav', 'r2_s3', 'r2_binding']);

/** What clients see: never the password / S3 secret key. */
const publicStorage = (s: { id: string; name: string; kind?: string; url: string; username: string; password: string; root_path?: string }) => ({
  id: s.id,
  name: s.name,
  kind: (VALID_KINDS.has(s.kind as StorageKind) ? s.kind : 'webdav') as StorageKind,
  url: s.url,
  ...splitUrl(s.url, s.root_path ?? ''),
  username: s.username,
  hasPassword: !!s.password,
});

export async function listStorages(env: Env, user: User | null, uid: string): Promise<Response> {
  const owner = ownerOnly(user, uid);
  const { results } = await env.DB.prepare('SELECT id, name, kind, url, username, password, root_path FROM storages WHERE user_id = ? AND shared = 0 ORDER BY created_at')
    .bind(owner)
    .all<{ id: string; name: string; kind: string; url: string; username: string; password: string; root_path: string }>();
  return json(results.map(publicStorage));
}

interface StorageInput {
  kind?: StorageKind;
  name?: string;
  /** The whole address as one piece (older clients); `baseUrl` + `path` is the way to also have the folder created. */
  url?: string;
  baseUrl?: string;
  path?: string;
  /** With a test: make the folder if it doesn't exist. */
  create?: boolean;
  username?: string;
  password?: string;
}

/** Where a storage points: server URL + folder path (or one whole URL), falling back to what's saved. */
function addressOf(b: StorageInput, saved?: { url: string; root_path?: string }, reqUrl?: string): { url: string; rootPath: string; split: boolean } {
  if (b.baseUrl !== undefined || b.path !== undefined) {
    const cur = saved ? splitUrl(saved.url, saved.root_path ?? '') : { baseUrl: '', path: '' };
    const parts = cleanPath(b.path ?? cur.path);
    return { url: joinUrl(cleanUrl(b.baseUrl ?? cur.baseUrl, reqUrl), parts), rootPath: parts.join('/'), split: true };
  }
  if (b.url !== undefined) return { url: cleanUrl(b.url, reqUrl), rootPath: '', split: false };
  if (saved) return { url: saved.url, rootPath: saved.root_path ?? '', split: false };
  return { url: cleanUrl(undefined, reqUrl), rootPath: '', split: false };
}

function resolveKind(b: StorageInput, u: User, saved?: { kind?: StorageKind }): StorageKind {
  const kind = b.kind ?? saved?.kind ?? 'webdav';
  if (!VALID_KINDS.has(kind)) throw new HttpError(400, 'invalid storage type');
  if ((kind === 'r2_s3' || kind === 'r2_binding') && u.role !== 'admin') {
    throw new HttpError(403, 'R2 storages can only be configured by an admin');
  }
  return kind;
}

function resolveAddressForKind(
  env: Env,
  kind: StorageKind,
  b: StorageInput,
  saved?: { url: string; root_path?: string },
  reqUrl?: string
): { url: string; rootPath: string; split: boolean } {
  if (kind === 'r2_binding') {
    if (!env.R2) throw new HttpError(400, 'R2 Worker binding (R2) is not configured in wrangler.toml');
    const curPath = saved ? splitUrl(saved.url, saved.root_path ?? '').path : '';
    const parts = cleanPath(b.path ?? curPath);
    return { url: joinUrl('r2://binding', parts), rootPath: parts.join('/'), split: false };
  }
  return addressOf(b, saved, reqUrl);
}

/**
 * The password to use with `url`: the one just typed (`typed`), else the saved one. A saved password is only ever sent
 * to the server it was saved for, or anyone who can edit the address could collect it at a server of their own.
 */
function passwordFor(b: StorageInput, kind: StorageKind, url: string, saved?: { url: string; password: string } | null): { password: string; typed: boolean } {
  if (kind === 'r2_binding') return { password: '', typed: false };
  if (typeof b.password === 'string' && b.password !== '') return { password: b.password, typed: true };
  if (saved?.password && new URL(saved.url).origin !== new URL(url).origin) {
    throw new HttpError(400, 'the server address changed: enter its password again');
  }
  return { password: saved?.password ?? '', typed: false };
}

/** Before saving an address that has a folder path: the server must answer and the folder is created if missing. */
async function prepareFolder(
  env: Env,
  kind: StorageKind,
  a: { url: string; rootPath: string; split: boolean },
  username: string,
  password: string,
  plainPassword: boolean
): Promise<void> {
  if (kind !== 'webdav' || !a.split || !a.rootPath) return;
  const r = await probeStorage(env, { id: 'new', kind, url: a.url, username, password }, a.rootPath, true, plainPassword);
  if (!r.ok) throw new HttpError(400, `can't use this storage: ${r.message}`);
}

export async function createStorage(req: Request, env: Env, user: User | null, uid: string): Promise<Response> {
  const owner = ownerOnly(user, uid);
  const u = requireUser(user);
  const b = await readJson<StorageInput>(req);
  const kind = resolveKind(b, u);
  const addr = resolveAddressForKind(env, kind, b, undefined, req.url);
  const row = {
    id: newId(),
    name: str(b.name, 'name', 80),
    kind,
    url: addr.url,
    root_path: addr.rootPath,
    username: kind === 'r2_binding' ? '' : typeof b.username === 'string' ? b.username.trim() : '',
    password: kind === 'r2_binding' ? '' : typeof b.password === 'string' ? b.password : '',
  };
  await prepareFolder(env, kind, addr, row.username, row.password, true);
  await env.DB.prepare('INSERT INTO storages (id, user_id, name, kind, url, root_path, username, password, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .bind(row.id, owner, row.name, row.kind, row.url, row.root_path, row.username, await sealPassword(row.password), Date.now())
    .run();
  // The first storage becomes the default, so uploads work right away.
  await env.DB.prepare('UPDATE users SET default_storage_id = ? WHERE id = ? AND default_storage_id IS NULL').bind(row.id, owner).run();
  return json(publicStorage(row), 201);
}

/** A blank password keeps the stored one. */
export async function updateStorage(req: Request, env: Env, user: User | null, sid: string): Promise<Response> {
  const u = requireUser(user);
  const s = await ownedStorage(env, u, sid);
  const b = await readJson<StorageInput>(req);
  const kind = resolveKind(b, u, s);
  const addr = resolveAddressForKind(env, kind, b, s, req.url);
  const { password: rawPass, typed: hasNewPassword } = passwordFor(b, kind, addr.url, s);
  const next = {
    name: b.name !== undefined ? str(b.name, 'name', 80) : s.name,
    kind,
    url: addr.url,
    root_path: addr.rootPath,
    username: kind === 'r2_binding' ? '' : typeof b.username === 'string' ? b.username.trim() : s.username,
    password: hasNewPassword ? await sealPassword(rawPass) : rawPass,
  };
  await prepareFolder(env, kind, addr, next.username, rawPass, hasNewPassword);
  await env.DB.prepare('UPDATE storages SET name = ?, kind = ?, url = ?, root_path = ?, username = ?, password = ? WHERE id = ?')
    .bind(next.name, next.kind, next.url, next.root_path, next.username, next.password, sid)
    .run();
  forgetStorageDirs(sid);
  return json(publicStorage({ id: sid, ...next }));
}

/** Refused while files or history still live there; they'd become unreadable. */
export async function deleteStorage(env: Env, user: User | null, sid: string): Promise<Response> {
  await ownedStorage(env, user, sid);
  return deleteStorageRow(env, sid);
}

async function deleteStorageRow(env: Env, sid: string): Promise<Response> {
  const bindings = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM workspace_storage_bindings WHERE storage_id = ?'
  ).bind(sid).first<{ n: number }>();
  if (bindings && bindings.n > 0) {
    throw new HttpError(409, `this storage is bound to ${bindings.n} workspace(s); unbind it first`);
  }
  const used = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM files WHERE storage_id = ?) + (SELECT COUNT(*) FROM page_versions WHERE storage_id = ?) AS n`
  )
    .bind(sid, sid)
    .first<{ n: number }>();
  if (used && used.n > 0) {
    throw new HttpError(409, `${used.n} file(s) and version(s) are stored here; delete them first or keep this storage`);
  }
  const cold = await env.DB.prepare('SELECT COUNT(*) AS n FROM pages WHERE cold_storage_id = ?').bind(sid).first<{ n: number }>();
  if (cold && cold.n > 0) {
    throw new HttpError(409, `${cold.n} offloaded page(s) are stored here; move those workspaces to another storage first`);
  }
  await env.DB.prepare('DELETE FROM storages WHERE id = ?').bind(sid).run();
  return noContent();
}

/** Tests saved settings, or settings typed in the form (blank password = the saved one). */
export async function testStorage(req: Request, env: Env, user: User | null, sid: string | null): Promise<Response> {
  const u = requireUser(user);
  const b = await readJson<StorageInput>(req);
  const saved = sid ? await ownedStorage(env, u, sid) : null;
  const kind = resolveKind(b, u, saved ?? undefined);
  const addr = resolveAddressForKind(env, kind, b, saved ?? undefined, req.url);
  const { password, typed } = passwordFor(b, kind, addr.url, saved);
  const target = {
    id: saved?.id ?? 'test',
    kind,
    url: addr.url,
    username: kind === 'r2_binding' ? '' : typeof b.username === 'string' ? b.username.trim() : (saved?.username ?? ''),
    password,
  };
  return json(await probeStorage(env, target, addr.rootPath, b.create === true, typed));
}

async function requireOwnStorage(env: Env, owner: string, storageId: string): Promise<void> {
  if (!(await usableStorage(env, owner, storageId))) throw new HttpError(400, 'that storage is not yours and was not shared with you');
}

export async function setDefaultStorage(req: Request, env: Env, user: User | null, uid: string): Promise<Response> {
  const owner = ownerOnly(user, uid);
  const { storageId = null } = await readJson<{ storageId?: string | null }>(req);
  if (storageId) await requireOwnStorage(env, owner, storageId);
  await env.DB.prepare('UPDATE users SET default_storage_id = ? WHERE id = ?').bind(storageId, owner).run();
  return noContent();
}

/** A user's storage for one workspace (null = use their default). */
export async function setWorkspaceStorage(req: Request, env: Env, user: User | null, uid: string, wid: string): Promise<Response> {
  const owner = ownerOnly(user, uid);
  const member = await env.DB.prepare('SELECT 1 FROM workspace_members WHERE workspace_id = ? AND user_id = ?').bind(wid, owner).first();
  if (!member) throw new HttpError(404, 'not a member of that workspace');
  const { storageId = null } = await readJson<{ storageId?: string | null }>(req);
  if (!storageId) {
    await env.DB.prepare('DELETE FROM workspace_storage WHERE workspace_id = ? AND user_id = ?').bind(wid, owner).run();
    return noContent();
  }
  const bound = await env.DB.prepare(
    'SELECT 1 FROM workspace_storage_bindings WHERE workspace_id = ? AND storage_id = ?'
  ).bind(wid, storageId).first();
  if (!bound) {
    await requireOwnStorage(env, owner, storageId);
  }
  await env.DB.prepare(
    `INSERT INTO workspace_storage (workspace_id, user_id, storage_id) VALUES (?, ?, ?)
     ON CONFLICT (workspace_id, user_id) DO UPDATE SET storage_id = excluded.storage_id`
  )
    .bind(wid, owner, storageId)
    .run();
  return noContent();
}

// ---------- the signed-in user's settings ----------

export async function getSettings(env: Env, user: User | null): Promise<Response> {
  const u = requireUser(user);
  const row = await env.DB.prepare('SELECT default_storage_id, can_create_workspaces FROM users WHERE id = ?')
    .bind(u.id)
    .first<{ default_storage_id: string | null; can_create_workspaces: number }>();
  const { results: workspaces } = await env.DB.prepare(
    `SELECT w.id, w.name, ws.storage_id,
            (SELECT u.name FROM workspace_members om JOIN users u ON u.id = om.user_id
             WHERE om.workspace_id = w.id AND om.role = 'owner' LIMIT 1) AS owner_name
     FROM workspace_members m JOIN workspaces w ON w.id = m.workspace_id
     LEFT JOIN workspace_storage ws ON ws.workspace_id = w.id AND ws.user_id = m.user_id
     WHERE m.user_id = ? ORDER BY w.created_at`
  )
    .bind(u.id)
    .all<{ id: string; name: string; owner_name: string | null; storage_id: string | null }>();
  const wsIds = workspaces.map((w) => w.id);
  const bindingsByWs = new Map<string, { id: string; name: string }[]>();
  if (wsIds.length) {
    const { results: allBound } = await env.DB.prepare(
      `SELECT b.workspace_id, s.id, s.name FROM workspace_storage_bindings b JOIN storages s ON s.id = b.storage_id
       WHERE b.workspace_id IN (SELECT value FROM json_each(?)) ORDER BY b.created_at`
    ).bind(JSON.stringify(wsIds)).all<{ workspace_id: string; id: string; name: string }>();
    for (const row of allBound) {
      const list = bindingsByWs.get(row.workspace_id) ?? [];
      list.push({ id: row.id, name: row.name });
      bindingsByWs.set(row.workspace_id, list);
    }
  }
  for (const workspace of workspaces) {
    Object.assign(workspace, {
      displayName: `${workspace.owner_name ?? 'User'}'s ${workspace.name}`,
      storage_ids: bindingsByWs.get(workspace.id) ?? [],
    });
  }
  const [{ results: storages }, { results: grants }, usageByKey, totalUsage] = await Promise.all([
    env.DB.prepare('SELECT id, name, kind, url, username, password, root_path FROM storages WHERE user_id = ? AND shared = 0 ORDER BY created_at')
      .bind(u.id)
      .all<{ id: string; name: string; kind: string; url: string; username: string; password: string; root_path: string }>(),
    // Storages the admin allocated to this user: name, limit and use, never the address or credentials.
    env.DB.prepare(
      `SELECT s.id, s.name, s.kind, g.limit_bytes FROM storage_grants g JOIN storages s ON s.id = g.storage_id
       WHERE g.user_id = ? AND s.shared = 1 ORDER BY s.name`
    )
      .bind(u.id)
      .all<{ id: string; name: string; kind: string; limit_bytes: number | null }>(),
    sharedUsageMap(env, u.id),
    usage(env, u.id),
  ]);
  const sharedStorages = grants.map((g) => ({
    id: g.id,
    name: g.name,
    kind: (VALID_KINDS.has(g.kind as StorageKind) ? g.kind : 'webdav') as StorageKind,
    limit_bytes: g.limit_bytes,
    used: usageByKey.get(`${g.id}|${u.id}`) ?? 0,
  }));
  return json({
    user: u,
    usage: totalUsage,
    defaultStorageId: row?.default_storage_id ?? null,
    canCreateWorkspaces: u.role === 'admin' || !!row?.can_create_workspaces,
    r2BindingAvailable: Boolean(env.R2),
    storages: storages.map(publicStorage),
    sharedStorages,
    workspaces,
  });
}

const AVATAR_DATA_URL_RE = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=]+)$/;
const MAX_AVATAR_BYTES = 128 * 1024;

export async function updateProfile(req: Request, env: Env, user: User | null): Promise<Response> {
  const u = requireUser(user);
  const b = await readJson<{ name?: string; currentPassword?: string; newPassword?: string; avatar?: string }>(req);
  if (b.name !== undefined) await env.DB.prepare('UPDATE users SET name = ? WHERE id = ?').bind(str(b.name, 'name', 80), u.id).run();
  if (b.avatar !== undefined) {
    if (b.avatar === '') {
      await env.DB.prepare("UPDATE users SET avatar = '', avatar_at = 0 WHERE id = ?").bind(u.id).run();
    } else {
      if (typeof b.avatar !== 'string') throw new HttpError(400, 'invalid avatar');
      const m = AVATAR_DATA_URL_RE.exec(b.avatar);
      if (!m) throw new HttpError(400, 'avatar must be a PNG, JPEG, WebP, or GIF image');
      let bytes: Uint8Array;
      try {
        const raw = atob(m[2]!);
        bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
      } catch {
        throw new HttpError(400, 'invalid avatar image data');
      }
      if (!bytes.byteLength || bytes.byteLength > MAX_AVATAR_BYTES) {
        throw new HttpError(400, 'avatar must be at most 128 KB');
      }
      await env.DB.prepare('UPDATE users SET avatar = ?, avatar_at = ? WHERE id = ?').bind(b.avatar, Date.now(), u.id).run();
    }
  }
  if (b.newPassword !== undefined) {
    if (b.newPassword.length < 8) throw new HttpError(400, 'password must be at least 8 characters');
    const row = await env.DB.prepare('SELECT password_hash FROM users WHERE id = ?').bind(u.id).first<{ password_hash: string }>();
    if (!row || !(await verifyPassword(row.password_hash, b.currentPassword ?? ''))) {
      throw new HttpError(403, 'current password is wrong');
    }
    await env.DB.prepare('UPDATE users SET password_hash = ? WHERE id = ?').bind(await hashPassword(env, b.newPassword), u.id).run();
    // Whoever else holds a session or token may be why the password is being changed.
    await revokeOtherAccess(req, env, u.id);
  }
  return noContent();
}

export async function getUserAvatar(env: Env, user: User | null, id: string): Promise<Response> {
  requireUser(user);
  const row = await env.DB.prepare('SELECT avatar FROM users WHERE id = ? AND disabled = 0').bind(id).first<{ avatar: string }>();
  if (!row?.avatar) throw new HttpError(404, 'no avatar');
  const m = AVATAR_DATA_URL_RE.exec(row.avatar);
  if (!m) throw new HttpError(404, 'no avatar');
  const raw = atob(m[2]!);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  const mime = m[1] === 'image/jpg' ? 'image/jpeg' : m[1]!;
  return new Response(bytes, {
    status: 200,
    headers: {
      'content-type': mime,
      'content-length': String(bytes.byteLength),
      'x-content-type-options': 'nosniff',
      'content-security-policy': "sandbox; default-src 'none'",
      'cache-control': 'private, max-age=31536000, immutable',
    },
  });
}

// ---------- admin: users and registration links ----------

export async function adminListUsers(env: Env, user: User | null): Promise<Response> {
  requireAdmin(user);
  const { results } = await env.DB.prepare(
    `SELECT u.id, u.email, u.name, u.role, u.avatar_at, u.can_create_workspaces, u.disabled, u.created_at,
            (SELECT COUNT(*) FROM storages s WHERE s.user_id = u.id AND s.shared = 0) AS own_storages,
            (SELECT COUNT(*) FROM storage_grants g WHERE g.user_id = u.id) AS shared_storages,
            (SELECT COALESCE(SUM(size), 0) FROM files WHERE owner_id = u.id)
              + (SELECT COALESCE(SUM(size), 0) FROM page_versions WHERE owner_id = u.id) AS usage
     FROM users u ORDER BY u.created_at`
  ).all<{ id: string; email: string; name: string; role: string; avatar_at: number; can_create_workspaces: number; disabled: number; created_at: number; own_storages: number; shared_storages: number; usage: number }>();
  return json(results.map(({ avatar_at, ...rest }) => ({ ...rest, avatar: avatarUrl(rest.id, avatar_at) })));
}

interface UserInput {
  email?: string;
  name?: string;
  password?: string;
  role?: string;
  canCreateWorkspaces?: boolean;
  disabled?: boolean;
}

const roleOf = (v: unknown): 'admin' | 'member' => (v === 'admin' ? 'admin' : 'member');
export async function adminCreateUser(req: Request, env: Env, user: User | null): Promise<Response> {
  requireAdmin(user);
  const b = await readJson<UserInput>(req);
  const email = str(b.email, 'email').toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new HttpError(400, 'invalid email');
  const name = str(b.name, 'name', 80);
  const password = typeof b.password === 'string' ? b.password : '';
  if (password.length < 8) throw new HttpError(400, 'password must be at least 8 characters');
  if (await env.DB.prepare('SELECT 1 FROM users WHERE email = ?').bind(email).first()) {
    throw new HttpError(409, 'an account with this email already exists');
  }
  const id = newId();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, email, name, password_hash, role, can_create_workspaces, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    ).bind(id, email, name, await hashPassword(env, password), roleOf(b.role), b.canCreateWorkspaces === false ? 0 : 1, Date.now()),
    // Workspaces that invited this email before the account existed.
    env.DB.prepare(
      'INSERT INTO workspace_members (workspace_id, user_id, role) SELECT workspace_id, ?, role FROM workspace_invites WHERE email = ?'
    ).bind(id, email),
    env.DB.prepare('DELETE FROM workspace_invites WHERE email = ?').bind(email),
  ]);
  return json({ id }, 201);
}

async function otherAdmins(env: Env, userId: string): Promise<number> {
  const row = await env.DB.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0 AND id != ?")
    .bind(userId)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

export async function adminUpdateUser(req: Request, env: Env, user: User | null, uid: string): Promise<Response> {
  const admin = requireAdmin(user);
  const target = await env.DB.prepare('SELECT id, role FROM users WHERE id = ?').bind(uid).first<{ id: string; role: string }>();
  if (!target) throw new HttpError(404, 'no such user');
  const b = await readJson<UserInput>(req);
  const losesAdmin = (b.role !== undefined && roleOf(b.role) !== 'admin') || b.disabled === true;
  if (target.role === 'admin' && losesAdmin && (await otherAdmins(env, uid)) === 0) {
    throw new HttpError(409, 'there must be at least one active admin');
  }
  if (uid === admin.id && b.disabled === true) throw new HttpError(409, "you can't disable your own account");
  const sets: string[] = [];
  const args: unknown[] = [];
  if (b.name !== undefined) sets.push('name = ?'), args.push(str(b.name, 'name', 80));
  if (b.role !== undefined) sets.push('role = ?'), args.push(roleOf(b.role));
  if (b.canCreateWorkspaces !== undefined) sets.push('can_create_workspaces = ?'), args.push(b.canCreateWorkspaces ? 1 : 0);
  if (b.disabled !== undefined) sets.push('disabled = ?'), args.push(b.disabled ? 1 : 0);
  if (b.password !== undefined) {
    if (b.password.length < 8) throw new HttpError(400, 'password must be at least 8 characters');
    sets.push('password_hash = ?'), args.push(await hashPassword(env, b.password));
  }
  if (sets.length) await env.DB.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).bind(...args, uid).run();
  // Signing out a disabled user, or anyone whose password was reset.
  if (b.disabled === true || b.password !== undefined) await env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(uid).run();
  if (b.password !== undefined) await env.DB.prepare('DELETE FROM mcp_tokens WHERE user_id = ?').bind(uid).run();
  return noContent();
}

/**
 * Deletes an account that owns nothing. Someone who owns workspaces or has
 * files in their storages should be disabled instead, which keeps it all readable.
 */
export async function adminDeleteUser(env: Env, user: User | null, uid: string): Promise<Response> {
  const admin = requireAdmin(user);
  if (uid === admin.id) throw new HttpError(409, "you can't delete your own account");
  const owns = await env.DB.prepare(
    `SELECT (SELECT COUNT(*) FROM workspace_members WHERE user_id = ? AND role = 'owner')
          + (SELECT COUNT(*) FROM files WHERE owner_id = ?) + (SELECT COUNT(*) FROM page_versions WHERE owner_id = ?) AS n`
  )
    .bind(uid, uid, uid)
    .first<{ n: number }>();
  if (owns && owns.n > 0) throw new HttpError(409, 'this user owns workspaces or stored files; disable the account instead');
  const target = await env.DB.prepare('SELECT role FROM users WHERE id = ?').bind(uid).first<{ role: string }>();
  if (!target) throw new HttpError(404, 'no such user');
  if (target.role === 'admin' && (await otherAdmins(env, uid)) === 0) throw new HttpError(409, 'there must be at least one active admin');
  await env.DB.prepare('DELETE FROM users WHERE id = ?').bind(uid).run();
  return noContent();
}

export async function adminListLinks(env: Env, user: User | null): Promise<Response> {
  requireAdmin(user);
  const { results } = await env.DB.prepare(
    `SELECT l.token, l.email, l.role, l.created_at, l.expires_at, l.used_at, u.name AS used_by_name,
            l.workspace_id, l.workspace_role, w.name AS workspace_name,
            l.storage_id, l.limit_bytes, s.name AS storage_name
     FROM registration_links l
     LEFT JOIN users u ON u.id = l.used_by
     LEFT JOIN workspaces w ON w.id = l.workspace_id
     LEFT JOIN storages s ON s.id = l.storage_id
     ORDER BY l.created_at DESC LIMIT 100`
  ).all();
  return json(results);
}

export async function adminCreateLink(req: Request, env: Env, user: User | null): Promise<Response> {
  const admin = requireAdmin(user);
  const b = await readJson<{ email?: string; role?: string; expiresInDays?: number | null; workspaceId?: string | null; workspaceRole?: string; storageId?: string | null; limitBytes?: unknown }>(req);
  const workspaceId = typeof b.workspaceId === 'string' && b.workspaceId ? b.workspaceId : null;
  if (workspaceId && !(await env.DB.prepare('SELECT 1 FROM workspaces WHERE id = ?').bind(workspaceId).first())) throw new HttpError(404, 'no such workspace');
  const storageId = typeof b.storageId === 'string' && b.storageId ? b.storageId : null;
  if (storageId) await sharedStorageOrThrow(env, storageId);
  const limit = storageId ? limitBytes(b.limitBytes) : null;
  const workspaceRole = b.workspaceRole === 'admin' ? 'admin' : 'member';
  const email = typeof b.email === 'string' && b.email.trim() ? b.email.trim().toLowerCase() : null;
  const days = Number(b.expiresInDays);
  const expiresAt = days > 0 ? Date.now() + Math.min(days, 365) * 86_400_000 : null;
  const token = randomToken(24);
  await env.DB.prepare(
    `INSERT INTO registration_links (token, email, role, created_by, created_at, expires_at, workspace_id, workspace_role, storage_id, limit_bytes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(token, email, roleOf(b.role), admin.id, Date.now(), expiresAt, workspaceId, workspaceRole, storageId, limit)
    .run();
  return json({ token, email, role: roleOf(b.role), expires_at: expiresAt }, 201);
}

/** Workspaces a registration link can put people into. */
export async function adminListWorkspaces(env: Env, user: User | null): Promise<Response> {
  requireAdmin(user);
  const { results } = await env.DB.prepare('SELECT id, name FROM workspaces ORDER BY name').all();
  return json(results);
}

export async function adminDeleteLink(env: Env, user: User | null, token: string): Promise<Response> {
  requireAdmin(user);
  await env.DB.prepare('DELETE FROM registration_links WHERE token = ?').bind(token).run();
  return noContent();
}

/** Issues a single-use, time-limited password recovery link for an active user account. */
export async function adminCreateRecoveryLink(req: Request, env: Env, user: User | null, uid: string): Promise<Response> {
  const admin = requireAdmin(user);
  const target = await env.DB.prepare('SELECT id, email, disabled FROM users WHERE id = ?').bind(uid).first<{ id: string; email: string; disabled: number }>();
  if (!target) throw new HttpError(404, 'no such user');
  if (target.disabled) throw new HttpError(409, 'cannot issue a recovery link for a disabled account');
  let hours = 24;
  if ((req.headers.get('content-type') ?? '').includes('application/json')) {
    const b = await readJson<{ expiresInHours?: number }>(req);
    if (Number.isFinite(b.expiresInHours) && Number(b.expiresInHours) > 0) {
      hours = Math.min(168, Math.max(1, Math.round(Number(b.expiresInHours))));
    }
  }
  const now = Date.now();
  const expiresAt = now + hours * 3_600_000;
  const token = randomToken(24);
  await env.DB.prepare(
    'INSERT INTO password_recovery_links (token, user_id, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'
  )
    .bind(token, target.id, admin.id, now, expiresAt)
    .run();
  return json({ token, email: target.email, expires_at: expiresAt }, 201);
}

// ---------- admin: shared storages ----------
// The admin's own WebDAV storages, shared with chosen users. Each user gets a limit (bytes, or none) for
// the workspaces they build on it; members of those workspaces use it without their own storage.

async function sharedStorageOrThrow(env: Env, sid: string) {
  const s = await storageById(env, sid);
  if (!s || !s.shared) throw new HttpError(404, 'no such shared storage');
  return s;
}

function limitBytes(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, 'the limit must be a number of bytes, or empty for no limit');
  return n;
}

export async function adminListSharedStorages(env: Env, user: User | null): Promise<Response> {
  requireAdmin(user);
  const [{ results }, { results: allGrants }, usageByKey] = await Promise.all([
    env.DB.prepare('SELECT id, name, kind, url, username, password, root_path FROM storages WHERE shared = 1 ORDER BY created_at')
      .all<{ id: string; name: string; kind: string; url: string; username: string; password: string; root_path: string }>(),
    env.DB.prepare(
      `SELECT g.storage_id, g.user_id, u.name, u.email, g.limit_bytes FROM storage_grants g JOIN users u ON u.id = g.user_id
       ORDER BY u.name`
    ).all<{ storage_id: string; user_id: string; name: string; email: string; limit_bytes: number | null }>(),
    sharedUsageMap(env),
  ]);
  const grantsByStorage = new Map<string, { user_id: string; name: string; email: string; limit_bytes: number | null; used: number }[]>();
  for (const g of allGrants) {
    const list = grantsByStorage.get(g.storage_id) ?? [];
    list.push({ user_id: g.user_id, name: g.name, email: g.email, limit_bytes: g.limit_bytes, used: usageByKey.get(`${g.storage_id}|${g.user_id}`) ?? 0 });
    grantsByStorage.set(g.storage_id, list);
  }
  return json(results.map((s) => ({ ...publicStorage(s), grants: grantsByStorage.get(s.id) ?? [] })));
}

export async function adminCreateSharedStorage(req: Request, env: Env, user: User | null): Promise<Response> {
  const admin = requireAdmin(user);
  const b = await readJson<StorageInput>(req);
  const kind = resolveKind(b, admin);
  const addr = resolveAddressForKind(env, kind, b, undefined, req.url);
  const row = {
    id: newId(),
    name: str(b.name, 'name', 80),
    kind,
    url: addr.url,
    root_path: addr.rootPath,
    username: kind === 'r2_binding' ? '' : typeof b.username === 'string' ? b.username.trim() : '',
    password: kind === 'r2_binding' ? '' : typeof b.password === 'string' ? b.password : '',
  };
  await prepareFolder(env, kind, addr, row.username, row.password, true);
  await env.DB.prepare('INSERT INTO storages (id, user_id, name, kind, url, root_path, username, password, shared, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)')
    .bind(row.id, admin.id, row.name, row.kind, row.url, row.root_path, row.username, await sealPassword(row.password), Date.now())
    .run();
  return json({ ...publicStorage(row), grants: [] }, 201);
}

export async function adminUpdateSharedStorage(req: Request, env: Env, user: User | null, sid: string): Promise<Response> {
  const admin = requireAdmin(user);
  const s = await sharedStorageOrThrow(env, sid);
  const b = await readJson<StorageInput>(req);
  const kind = resolveKind(b, admin, s);
  const addr = resolveAddressForKind(env, kind, b, s, req.url);
  const { password: rawPass, typed: hasNewPassword } = passwordFor(b, kind, addr.url, s);
  const next = {
    name: b.name !== undefined ? str(b.name, 'name', 80) : s.name,
    kind,
    url: addr.url,
    root_path: addr.rootPath,
    username: kind === 'r2_binding' ? '' : typeof b.username === 'string' ? b.username.trim() : s.username,
    password: hasNewPassword ? await sealPassword(rawPass) : rawPass,
  };
  await prepareFolder(env, kind, addr, next.username, rawPass, hasNewPassword);
  await env.DB.prepare('UPDATE storages SET name = ?, kind = ?, url = ?, root_path = ?, username = ?, password = ? WHERE id = ?')
    .bind(next.name, next.kind, next.url, next.root_path, next.username, next.password, sid)
    .run();
  forgetStorageDirs(sid);
  return json(publicStorage({ id: sid, ...next }));
}

export async function adminDeleteSharedStorage(env: Env, user: User | null, sid: string): Promise<Response> {
  requireAdmin(user);
  await sharedStorageOrThrow(env, sid);
  return deleteStorageRow(env, sid);
}

/** Tests a shared storage's saved settings, or ones typed in the form. */
export async function adminTestSharedStorage(req: Request, env: Env, user: User | null, sid: string | null): Promise<Response> {
  const admin = requireAdmin(user);
  const saved = sid ? await sharedStorageOrThrow(env, sid) : null;
  const b = await readJson<StorageInput>(req);
  const kind = resolveKind(b, admin, saved ?? undefined);
  const addr = resolveAddressForKind(env, kind, b, saved ?? undefined, req.url);
  const { password, typed } = passwordFor(b, kind, addr.url, saved);
  return json(
    await probeStorage(
      env,
      {
        id: saved?.id ?? 'test',
        kind,
        url: addr.url,
        username: kind === 'r2_binding' ? '' : typeof b.username === 'string' ? b.username.trim() : (saved?.username ?? ''),
        password,
      },
      addr.rootPath,
      b.create === true,
      typed
    )
  );
}

/** Allocates a shared storage to a user with a limit (or changes it). `{ limitBytes: null }` = no limit. */
export async function adminSetGrant(req: Request, env: Env, user: User | null, sid: string, uid: string): Promise<Response> {
  requireAdmin(user);
  await sharedStorageOrThrow(env, sid);
  if (!(await env.DB.prepare('SELECT 1 FROM users WHERE id = ? AND disabled = 0').bind(uid).first())) throw new HttpError(404, 'no such user');
  const b = await readJson<{ limitBytes?: unknown }>(req);
  await env.DB.prepare(
    `INSERT INTO storage_grants (storage_id, user_id, limit_bytes, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (storage_id, user_id) DO UPDATE SET limit_bytes = excluded.limit_bytes`
  )
    .bind(sid, uid, limitBytes(b.limitBytes), Date.now())
    .run();
  return noContent();
}

/** Takes a shared storage back from a user. Refused while one of their workspaces is built on it. */
export async function adminRemoveGrant(env: Env, user: User | null, sid: string, uid: string): Promise<Response> {
  requireAdmin(user);
  await sharedStorageOrThrow(env, sid);
  const inUse = await env.DB.prepare('SELECT COUNT(*) AS n FROM workspace_storage_bindings WHERE storage_id = ? AND granted_user_id = ?')
    .bind(sid, uid)
    .first<{ n: number }>();
  if (inUse && inUse.n > 0) throw new HttpError(409, `${inUse.n} workspace(s) of this user are built on this storage; remove or move them first`);
  await env.DB.prepare('DELETE FROM storage_grants WHERE storage_id = ? AND user_id = ?').bind(sid, uid).run();
  return noContent();
}


// ---------- admin: instance settings ----------

/** The sign-in contact email, whether recovery mode is on, global limits & defaults, and playground settings. */
async function instanceSettings(env: Env) {
  const num = async (key: string) => {
    const n = Number(await getAppSetting(env, key));
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : null;
  };
  return {
    adminEmail: await adminContactEmail(env),
    recoveryEnabled: recoveryEnabled(env),
    /** Limits every NEW workspace starts with (existing ones keep theirs; change those in Workspace settings). */
    defaultStorageLimit: await num('default_storage_limit'),
    defaultMaxPages: await num('default_max_pages'),
    defaultMaxComments: await num('default_max_comments'),
    /** The most one page's document may weigh before it is made read-only (default 10 MB). */
    maxPageBytes: (await num('max_page_bytes')) ?? 10 * 1024 * 1024,
    /** A workspace with more pages than this loads its page tree a level at a time (default 1500). */
    treeLazyOver: (await num('tree_lazy_over')) ?? 1500,
    /** The most one uploaded file may weigh, anywhere on this instance. */
    maxFileBytes: await num('max_file_bytes'),
    /** Requests one person may make per minute (default 600; 0 = no limit) and per hour (0 = no limit). The admin is exempt. */
    ratePerMinute: (await getAppSetting(env, 'rate_per_minute')) === '' ? 600 : Number(await getAppSetting(env, 'rate_per_minute')),
    ratePerHour: Number((await getAppSetting(env, 'rate_per_hour')) || 0),
    /** Open registration for a playground: anyone may create an account, which joins `playgroundWorkspace` as a member. */
    openRegistration: (await getAppSetting(env, 'open_registration')) === '1',
    playgroundWorkspace: (await getAppSetting(env, 'playground_workspace')) || null,
    playgroundMaxUsers: await num('playground_max_users'),
    playgroundAutoDeleteHours: await num('playground_auto_delete_hours'),
    accounts: (await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first<{ n: number }>())?.n ?? 0,
  };
}

export async function adminGetSettings(env: Env, user: User | null): Promise<Response> {
  requireAdmin(user);
  await pruneExpiredPlaygroundUsers(env);
  return json(await instanceSettings(env));
}

const setting = async (env: Env, key: string, value: string | null) => {
  if (value) await env.DB.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').bind(key, value).run();
  else await env.DB.prepare('DELETE FROM app_settings WHERE key = ?').bind(key).run();
};

const limitSetting = (v: unknown, what: string): string | null => {
  if (v === null || v === '' || v === undefined || v === 0) return null;
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n < 0) throw new HttpError(400, `${what} must be a number, or empty for no limit`);
  return n ? String(n) : null;
};

export async function adminSetSettings(req: Request, env: Env, user: User | null): Promise<Response> {
  requireAdmin(user);
  const b = await readJson<{
    adminEmail?: string;
    defaultStorageLimit?: unknown;
    defaultMaxPages?: unknown;
    defaultMaxComments?: unknown;
    maxPageBytes?: unknown;
    treeLazyOver?: unknown;
    maxFileBytes?: unknown;
    ratePerMinute?: unknown;
    ratePerHour?: unknown;
    openRegistration?: unknown;
    playgroundWorkspace?: unknown;
    playgroundMaxUsers?: unknown;
    playgroundAutoDeleteHours?: unknown;
  }>(req);
  if (b.adminEmail !== undefined) {
    const email = typeof b.adminEmail === 'string' ? b.adminEmail.trim() : '';
    if (email && (email.length > 200 || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email))) throw new HttpError(400, 'that is not a valid email address');
    await env.DB.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
      .bind('admin_email', email)
      .run();
  }
  if ('defaultStorageLimit' in b) await setting(env, 'default_storage_limit', limitSetting(b.defaultStorageLimit, 'the storage limit'));
  if ('defaultMaxPages' in b) await setting(env, 'default_max_pages', limitSetting(b.defaultMaxPages, 'the page limit'));
  if ('defaultMaxComments' in b) await setting(env, 'default_max_comments', limitSetting(b.defaultMaxComments, 'the comment limit'));
  if ('maxPageBytes' in b) await setting(env, 'max_page_bytes', limitSetting(b.maxPageBytes, 'the page size limit'));
  if ('treeLazyOver' in b) await setting(env, 'tree_lazy_over', limitSetting(b.treeLazyOver, 'the tree threshold'));
  if ('maxFileBytes' in b) await setting(env, 'max_file_bytes', limitSetting(b.maxFileBytes, 'the file size limit'));
  for (const [field, key, what] of [['ratePerMinute', 'rate_per_minute', 'the per-minute limit'], ['ratePerHour', 'rate_per_hour', 'the per-hour limit']] as const) {
    if (field in b) {
      const v = b[field];
      if (v === null || v === '' || v === undefined) await setting(env, key, null); // back to the default
      else {
        const n = Math.floor(Number(v));
        if (!Number.isFinite(n) || n < 0) throw new HttpError(400, `${what} must be a number (0 = no limit)`);
        await env.DB.prepare('INSERT INTO app_settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').bind(key, String(n)).run();
      }
    }
  }
  forgetRateLimits();
  if ('playgroundWorkspace' in b) {
    const id = typeof b.playgroundWorkspace === 'string' ? b.playgroundWorkspace : '';
    if (id && !(await env.DB.prepare('SELECT 1 FROM workspaces WHERE id = ?').bind(id).first())) throw new HttpError(404, 'no such workspace');
    await setting(env, 'playground_workspace', id || null);
    invalidatePlaygroundCache();
    if (!id) await setting(env, 'open_registration', null); // nothing to join: registration closes
  }
  if ('playgroundMaxUsers' in b) await setting(env, 'playground_max_users', limitSetting(b.playgroundMaxUsers, 'the account limit'));
  if ('playgroundAutoDeleteHours' in b) {
    await setting(env, 'playground_auto_delete_hours', limitSetting(b.playgroundAutoDeleteHours, 'the auto-delete duration'));
    await pruneExpiredPlaygroundUsers(env, { force: true });
  }
  if ('openRegistration' in b) {
    if (b.openRegistration === true && !(await getAppSetting(env, 'playground_workspace'))) throw new HttpError(400, 'choose the playground workspace new accounts will join before opening registration');
    await setting(env, 'open_registration', b.openRegistration === true ? '1' : null);
  }
  return json(await instanceSettings(env));
}
