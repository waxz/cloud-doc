import { atLeast, requirePage, requireProject, requireWorkspace, visibleProjects } from './access.js';
import { requireUser, type User } from './auth.js';
import type { Env } from './env.js';
import { HttpError, json, newId, noContent } from './http.js';
import { logError } from './errors.js';
import { deletePageTree } from './pages.js';
import { room } from './rooms.js';
import { inBackground, syncWorkspaceManifest } from './sync-storage.js';

const SUBTREE = 'WITH RECURSIVE sub(id) AS (SELECT ?1 UNION ALL SELECT p.id FROM pages p JOIN sub ON p.parent_id = sub.id)';

/** Moves a page and its subpages (rows, search entries, web clips) to another project of the same workspace. */
function moveStatements(env: Env, ids: string, rootId: string, projectId: string, parentId: string | null) {
  return [
    env.DB.prepare(
      `UPDATE pages SET parent_id = ?1, position = (SELECT COALESCE(MAX(position), 0) + 1 FROM pages WHERE project_id = ?2 AND parent_id IS ?1) WHERE id = ?3`
    ).bind(parentId, projectId, rootId),
    env.DB.prepare('UPDATE pages SET project_id = ? WHERE id IN (SELECT value FROM json_each(?))').bind(projectId, ids),
    env.DB.prepare('UPDATE pages_fts SET project_id = ? WHERE rowid IN (SELECT rowid FROM pages WHERE id IN (SELECT value FROM json_each(?)))').bind(projectId, ids),
    env.DB.prepare('UPDATE web_clips SET project_id = ? WHERE page_id IN (SELECT value FROM json_each(?))').bind(projectId, ids),
  ];
}

async function subtreeIds(env: Env, id: string): Promise<string[]> {
  const { results } = await env.DB.prepare(`${SUBTREE} SELECT id FROM sub`).bind(id).all<{ id: string }>();
  return results.map((r) => r.id);
}

/** Puts a page and its subpages in the trash. The caller has checked that the user may delete it. */
export async function moveToTrash(env: Env, user: User, page: { id: string; project_id: string; parent_id: string | null }): Promise<void> {
  const project = await env.DB.prepare('SELECT workspace_id FROM projects WHERE id = ?').bind(page.project_id).first<{ workspace_id: string }>();
  if (!project) throw new HttpError(404, 'no such page');
  const wid = project.workspace_id;
  await env.DB.prepare("INSERT OR IGNORE INTO projects (id, workspace_id, name, default_role, trash, created_at) VALUES (?, ?, 'Trash', NULL, 1, ?)")
    .bind(newId(), wid, Date.now())
    .run();
  const bin = (await env.DB.prepare('SELECT id FROM projects WHERE workspace_id = ? AND trash = 1').bind(wid).first<{ id: string }>())!.id;
  const ids = await subtreeIds(env, page.id);
  const idsJson = JSON.stringify(ids);
  await env.DB.batch([
    ...moveStatements(env, idsJson, page.id, bin, null),
    env.DB.prepare('INSERT OR REPLACE INTO trash (page_id, workspace_id, project_id, parent_id, deleted_by_name, deleted_at) VALUES (?, ?, ?, ?, ?, ?)').bind(
      page.id, wid, page.project_id, page.parent_id, user.name, Date.now()
    ),
  ]);
  // Close the live editors open on these pages; nobody can reconnect to a trashed page.
  for (let i = 0; i < ids.length; i += 20) {
    const closed = await Promise.allSettled(
      ids.slice(i, i + 20).map(async (pid) => (await room(env, pid)).fetch(new Request('http://room/evict', { method: 'POST' })))
    );
    for (const r of closed) if (r.status === 'rejected') logError(env, 'sync', `closing a trashed page`, r.reason);
  }
  inBackground(env, syncWorkspaceManifest(env, wid));
}

interface TrashRow {
  page_id: string;
  project_id: string | null;
  parent_id: string | null;
  title: string;
  icon: string;
  project_name: string | null;
  deleted_by_name: string;
  deleted_at: number;
}

const ROWS = `SELECT t.page_id, t.project_id, t.parent_id, p.title, p.icon, pr.name AS project_name, t.deleted_by_name, t.deleted_at
  FROM trash t JOIN pages p ON p.id = t.page_id LEFT JOIN projects pr ON pr.id = t.project_id`;

/** Workspace owners and admins see all of the trash; others, what came from projects they may edit. */
async function editableProjects(env: Env, user: User, wid: string) {
  const role = await requireWorkspace(env, user, wid);
  const editable = (await visibleProjects(env, user, wid)).filter((p) => atLeast(p.role, 'editor')).map((p) => p.id);
  return { all: role !== 'member', editable };
}

export async function listTrash(env: Env, u: User | null, wid: string): Promise<Response> {
  const user = requireUser(u);
  const { all, editable } = await editableProjects(env, user, wid);
  const { results } = await env.DB.prepare(`${ROWS} WHERE t.workspace_id = ?1 AND (?2 OR t.project_id IN (SELECT value FROM json_each(?3))) ORDER BY t.deleted_at DESC LIMIT 200`)
    .bind(wid, all ? 1 : 0, JSON.stringify(editable))
    .all<TrashRow>();
  return json(results);
}

/** The trashed page, if this user may restore it or delete it for good. */
async function trashed(env: Env, user: User, wid: string, pageId: string) {
  const { all, editable } = await editableProjects(env, user, wid);
  const row = await env.DB.prepare(`${ROWS} WHERE t.workspace_id = ? AND t.page_id = ?`).bind(wid, pageId).first<TrashRow>();
  if (!row || !(all || (row.project_id && editable.includes(row.project_id)))) throw new HttpError(404, 'not in the trash');
  return { row, editable };
}

/** Back where it was: under the same page if that is still there, else at the top of its project. */
export async function restoreFromTrash(env: Env, u: User | null, wid: string, pageId: string): Promise<Response> {
  const user = requireUser(u);
  const { row, editable } = await trashed(env, user, wid, pageId);
  // Its project may have been deleted since.
  const target = row.project_id ?? editable[0];
  if (!target) throw new HttpError(409, 'there is no project to restore it into: create one first');
  await requireProject(env, user, target, 'editor');
  const parent = row.parent_id
    ? await env.DB.prepare('SELECT 1 FROM pages WHERE id = ? AND project_id = ?').bind(row.parent_id, target).first()
    : null;
  await env.DB.batch([
    ...moveStatements(env, JSON.stringify(await subtreeIds(env, pageId)), pageId, target, parent ? row.parent_id : null),
    env.DB.prepare('DELETE FROM trash WHERE page_id = ?').bind(pageId),
  ]);
  inBackground(env, syncWorkspaceManifest(env, wid));
  return json({ id: pageId, project_id: target });
}

export async function deleteForever(req: Request, env: Env, u: User | null, wid: string, pageId: string): Promise<Response> {
  const user = requireUser(u);
  await trashed(env, user, wid, pageId);
  const files = new URL(req.url).searchParams.get('files') === 'delete';
  return json(await deletePageTree(env, pageId, files ? { user } : undefined));
}
