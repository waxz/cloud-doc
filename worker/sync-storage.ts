import { logError } from './errors.js';
import { waitUntil } from 'cloudflare:workers';
import type { Env } from './env.js';
import { pageCommentsKey, pageDocKey, storageClient, workspaceManifestKey, workspaceOfPage, workspacePrimaryStorage } from './storage.js';

/** Lets a copy to storage finish after the response has gone out: nothing the caller sees depends on it. */
export function inBackground(env: Env, task: Promise<unknown>): void {
  waitUntil(task.catch((err) => logError(env, 'storage', 'storage mirror failed', err)));
}

export const SYNC_DOC_COOLDOWN_MS = 60_000;
const SYNC_COOLDOWNS = { manifest: 30_000, doc: SYNC_DOC_COOLDOWN_MS, comments: 15_000 } as const;
const BUCKET_CAP = 12;
const REFILL_PER_MS = BUCKET_CAP / 60_000;
const MAX_RATE_KEYS = 2000;

type SyncKind = keyof typeof SYNC_COOLDOWNS;

const lastSyncAt = new Map<string, number>();
const buckets = new Map<string, { tokens: number; at: number }>();

/**
 * Rate limiter for automatic background storage mirroring. Prevents rapid typing,
 * comment bursts or bulk uploads from exhausting Worker subrequest budgets or Class A writes.
 * Manual sync / final recovery steps pass `force: true` to flush immediately.
 */
function allowAutoSync(wid: string, kind: SyncKind, resourceId: string, force = false): boolean {
  const now = Date.now();
  const key = `${kind}:${resourceId}`;
  if (force) {
    lastSyncAt.set(key, now);
    return true;
  }
  const prev = lastSyncAt.get(key) ?? 0;
  if (now - prev < SYNC_COOLDOWNS[kind]) return false;

  const b = buckets.get(wid) ?? { tokens: BUCKET_CAP, at: now };
  b.tokens = Math.min(BUCKET_CAP, b.tokens + Math.max(0, now - b.at) * REFILL_PER_MS);
  b.at = now;
  if (b.tokens < 1) {
    buckets.set(wid, b);
    return false;
  }
  b.tokens -= 1;
  buckets.set(wid, b);
  lastSyncAt.set(key, now);

  if (lastSyncAt.size > MAX_RATE_KEYS) {
    for (const [k, ts] of lastSyncAt) {
      if (now - ts > SYNC_DOC_COOLDOWN_MS * 2) lastSyncAt.delete(k);
    }
  }
  if (buckets.size > MAX_RATE_KEYS) {
    for (const [k, v] of buckets) {
      if (now - v.at > 120_000) buckets.delete(k);
    }
  }
  return true;
}

export interface SyncOptions {
  force?: boolean;
}

export type SyncDocStatus = 'synced' | 'rate_limited' | 'no_storage' | 'missing_page';

export interface LiveWorkspaceManifest {
  format: 'cloud-doc-live';
  version: 1;
  updatedAt: number;
  ownerId?: string;
  ownerEmail?: string;
  workspace: { id: string; name: string };
  projects: { id: string; name: string; default_role: string | null; read_only: number }[];
  members: { id?: string; email: string; name: string; role: string }[];
  projectMembers: { project_id: string; email: string; role: string }[];
  pages: {
    id: string;
    project_id: string;
    parent_id: string | null;
    title: string;
    icon: string;
    position: number;
    created_at: number;
    updated_at: number;
  }[];
  files: {
    id: string;
    page_id: string | null;
    key: string;
    name: string;
    mime: string;
    size: number;
    created_at: number;
    refs: string[];
  }[];
  versions: {
    id: string;
    page_id: string;
    kind: string;
    title: string;
    created_by_name: string | null;
    size: number;
    storage_key: string;
    created_at: number;
  }[];
}

/**
 * Mirrors the workspace's structure (`workspace.json`) into its primary storage (`cloud-doc/<wid>/`)
 * so checking/scanning the storage can discover and restore the workspace even if D1 is reset.
 * Returns false if skipped due to missing storage or auto-sync rate limiting.
 */
export async function syncWorkspaceManifest(env: Env, wid: string, opts: SyncOptions = {}): Promise<boolean> {
  if (!allowAutoSync(wid, 'manifest', wid, opts.force)) return false;
  const storage = await workspacePrimaryStorage(env, wid);
  if (!storage) return false;
  const ws = await env.DB.prepare('SELECT id, name FROM workspaces WHERE id = ?').bind(wid).first<{ id: string; name: string }>();
  if (!ws) return false;
  const [projects, members, projectMembers, pages, files, refs, versions] = await Promise.all([
    env.DB.prepare('SELECT id, name, default_role, read_only FROM projects WHERE workspace_id = ? AND trash = 0 ORDER BY created_at').bind(wid).all<{
      id: string;
      name: string;
      default_role: string | null;
      read_only: number;
    }>(),
    env.DB.prepare('SELECT u.id, u.email, u.name, m.role FROM workspace_members m JOIN users u ON u.id = m.user_id WHERE m.workspace_id = ?')
      .bind(wid)
      .all<{ id: string; email: string; name: string; role: string }>(),
    env.DB.prepare(
      `SELECT pm.project_id, u.email, pm.role FROM project_members pm JOIN users u ON u.id = pm.user_id
       JOIN projects p ON p.id = pm.project_id WHERE p.workspace_id = ?`
    )
      .bind(wid)
      .all<{ project_id: string; email: string; role: string }>(),
    env.DB.prepare(
      `SELECT p.id, p.project_id, p.parent_id, p.title, p.icon, p.position, p.created_at, p.updated_at
       FROM pages p JOIN projects pr ON pr.id = p.project_id WHERE pr.workspace_id = ? AND pr.trash = 0 ORDER BY p.created_at`
    )
      .bind(wid)
      .all<LiveWorkspaceManifest['pages'][number]>(),
    env.DB.prepare('SELECT id, page_id, key, name, mime, size, created_at FROM files WHERE workspace_id = ? ORDER BY created_at')
      .bind(wid)
      .all<{ id: string; page_id: string | null; key: string; name: string; mime: string; size: number; created_at: number }>(),
    env.DB.prepare(
      `SELECT r.file_id, r.page_id FROM file_refs r JOIN files f ON f.id = r.file_id WHERE f.workspace_id = ?`
    )
      .bind(wid)
      .all<{ file_id: string; page_id: string }>(),
    env.DB.prepare(
      `SELECT v.id, v.page_id, v.kind, v.title, v.created_by_name, v.size, v.storage_key, v.created_at
       FROM page_versions v JOIN pages p ON p.id = v.page_id JOIN projects pr ON pr.id = p.project_id
       WHERE pr.workspace_id = ? ORDER BY v.created_at`
    )
      .bind(wid)
      .all<LiveWorkspaceManifest['versions'][number]>(),
  ]);
  const owner = members.results.find((m) => m.role === 'owner');
  const refsByFile = new Map<string, string[]>();
  for (const r of refs.results) {
    let list = refsByFile.get(r.file_id);
    if (!list) {
      list = [];
      refsByFile.set(r.file_id, list);
    }
    list.push(r.page_id);
  }
  const manifest: LiveWorkspaceManifest = {
    format: 'cloud-doc-live',
    version: 1,
    updatedAt: Date.now(),
    ownerId: owner?.id,
    ownerEmail: owner?.email?.toLowerCase(),
    workspace: ws,
    projects: projects.results,
    members: members.results.map(({ email, name, role }) => ({ email, name, role })),
    projectMembers: projectMembers.results,
    pages: pages.results,
    files: files.results.map((f) => ({ ...f, refs: refsByFile.get(f.id) ?? [] })),
    versions: versions.results,
  };
  await storageClient(env, storage).put(workspaceManifestKey(wid), JSON.stringify(manifest), 'application/json');
  return true;
}

/** Mirrors one page's Yjs document bytes to workspace storage (`cloud-doc/<wid>/pages/<pageId>.ydoc`). */
export async function syncPageDocToStorage(env: Env, pageId: string, state: Uint8Array, opts: SyncOptions = {}): Promise<SyncDocStatus> {
  const wid = await workspaceOfPage(env, pageId).catch(() => '');
  if (!wid) return 'missing_page';
  if (!allowAutoSync(wid, 'doc', pageId, opts.force)) return 'rate_limited';
  const storage = await workspacePrimaryStorage(env, wid);
  if (!storage) return 'no_storage';
  await storageClient(env, storage).put(pageDocKey(wid, pageId), state as Uint8Array<ArrayBuffer>, 'application/octet-stream', String(state.byteLength));
  return 'synced';
}

/** Mirrors all comments and discussions for a page into `cloud-doc/<wid>/pages/<pageId>.comments.json`. */
export async function syncPageCommentsToStorage(env: Env, pageId: string, opts: SyncOptions = {}): Promise<boolean> {
  const wid = await workspaceOfPage(env, pageId).catch(() => '');
  if (!wid) return false;
  if (!allowAutoSync(wid, 'comments', pageId, opts.force)) return false;
  const storage = await workspacePrimaryStorage(env, wid);
  if (!storage) return false;
  const { results } = await env.DB.prepare('SELECT * FROM comments WHERE page_id = ? ORDER BY created_at').bind(pageId).all();
  await storageClient(env, storage).put(pageCommentsKey(wid, pageId), JSON.stringify(results), 'application/json');
  return true;
}
