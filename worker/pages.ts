import { logError } from './errors.js';
import { bookmarkKey } from './bookmarks.js';
import * as Y from 'yjs';
import { moveToTrash } from './trash.js';
import {
  atLeast,
  isRole,
  type Role,
  accessQuery,
  requireLoadedPage,
  requirePage,
  requireProject,
  requireWorkspace,
  SHARE_COOKIE,
  type ShareScopeType,
  projectRole,
  visibleProjects,
} from './access.js';
import { parseWorkspaceStyle } from './workspaces.js';
import { avatarUrl, requireUser, type User } from './auth.js';
import { Caller, load, mustSignIn, statement, type Query } from './load.js';
import { checkCommentLimit, checkPageLimit, pastCommentLimit, pastPageLimit, planPageCleanup, storageById, storageClient, workspaceLimits, workspaceOfPage, workspaceUsage } from './storage.js';
import { inBackground, syncPageCommentsToStorage, syncWorkspaceManifest } from './sync-storage.js';
import { cloneFilesToWorkspace, deleteTreeFiles, detachMovedFiles, removeUnsharedFile } from './files.js';
import { extractTags, normalizeCitationTitle, normalizeKeywords, parseStoredGraph } from './graph.js';
import type { Env } from './env.js';
import { fileIdsInText } from './rewrite.js';
import { exportRoom, loadRoom, room, tellRoom } from './rooms.js';
import { cookie, HttpError, json, newId, noContent, randomToken, readJson, str } from './http.js';

const PAGE_COLS = 'id, project_id, parent_id, title, icon, position, share_role, link_page_id, updated_at';

/** Run async work across an array with bounded concurrency. */
async function mapPool<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!, i);
      }
    })
  );
  return out;
}

// ---------- pages ----------

export async function listPages(req: Request, env: Env, u: User | null, pid: string): Promise<Response> {
  await requireProject(env, u, pid, 'viewer');
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.project_id, p.parent_id,
            COALESCE(lp.title, p.title) AS title,
            COALESCE(lp.icon, p.icon) AS icon,
            p.position, p.share_role, p.link_page_id,
            lpr.workspace_id AS link_workspace_id,
            COALESCE(lp.updated_at, p.updated_at) AS updated_at
     FROM pages p
     LEFT JOIN pages lp ON lp.id = p.link_page_id
     LEFT JOIN projects lpr ON lpr.id = lp.project_id
     WHERE p.project_id = ? AND lpr.trash IS NOT 1 ORDER BY p.position`
  )
    .bind(pid)
    .all();
  return json(results);
}

export async function getPage(req: Request, env: Env, caller: Caller, id: string): Promise<Response> {
  // Who is asking, what they may see, the breadcrumb (root down to this page), a link's target and the number of
  // comments: one trip to D1.
  const [rows, crumbs, link, counted] = await load(env, caller, [
    accessQuery(id),
    [
      `WITH RECURSIVE up(id, parent_id, title, share_role, depth) AS (
         SELECT id, parent_id, title, share_role, 0 FROM pages WHERE id = ?1
         UNION ALL SELECT p.id, p.parent_id, p.title, p.share_role, up.depth + 1 FROM pages p JOIN up ON p.id = up.parent_id)
       SELECT id, title, share_role FROM up ORDER BY depth DESC`,
      id,
    ],
    [
      `SELECT lp.id, pr.workspace_id FROM pages p
       JOIN pages lp ON lp.id = p.link_page_id
       JOIN projects pr ON pr.id = lp.project_id
       WHERE p.id = ?1 AND p.link_page_id IS NOT NULL`,
      id,
    ],
    [`SELECT COUNT(*) AS n FROM comments c WHERE ${visibleComments('?1', '$me')}`, id],
  ]);
  const access = await requireLoadedPage(req, env, caller.user, id, rows!, 'viewer');
  const path = crumbs as { id: string; title: string; share_role: 'none' | Role | null }[];
  const linkRow = (link as { id: string; workspace_id: string }[])[0];
  const commentCount = access.viaShare && !atLeast(access.role, 'commenter') ? 0 : (counted as { n: number }[])[0]!.n;
  const { project } = access;
  const etag = `W/"page-${id}-${access.page.updated_at}-${access.role}-${commentCount}"`;
  if (req.headers.get('if-none-match') === etag) {
    return new Response(null, {
      status: 304,
      headers: { etag, 'cache-control': 'private, no-cache', 'x-content-type-options': 'nosniff' },
    });
  }
  // Through a share link, only show the part of the tree the link covers.
  const rootIdx = access.shareRootId ? path.findIndex((p) => p.id === access.shareRootId) : 0;
  let visible = (rootIdx >= 0 ? path.slice(rootIdx) : path.filter((p) => p.id === id))
    .filter((p) => !access.shareToken || p.share_role !== 'none' || p.id === id)
    .map(({ id: pid, title }) => ({ id: pid, title }));
  return json(
    {
      page: access.page,
      role: access.role,
      viaShare: access.viaShare,
      project: access.viaShare ? null : { id: access.page.project_id, name: project.name, workspace_id: project.workspace_id },
      workspaceStyle: parseWorkspaceStyle(project.style_json),
      commentCount,
      path: visible,
      linkTarget: linkRow ?? null,
    },
    200,
    { etag, 'cache-control': 'private, no-cache', 'x-content-type-options': 'nosniff' }
  );
}

export async function createPage(req: Request, env: Env, u: User | null, pid: string): Promise<Response> {
  const user = requireUser(u);
  await requireProject(env, user, pid, 'editor');
  // `position` places it among its new siblings (the client sends the midpoint
  // between its neighbours); without it the page goes last.
  const body = await readJson<{ parentId?: string | null; position?: number; title?: string }>(req);
  const { parentId = null, position } = body;
  const title = typeof body.title === 'string' ? body.title.trim().slice(0, 200) : '';
  if (position !== undefined && !Number.isFinite(position)) throw new HttpError(400, 'position must be a number');
  if (parentId) {
    const parent = await env.DB.prepare('SELECT project_id FROM pages WHERE id = ?').bind(parentId).first<{ project_id: string }>();
    if (parent?.project_id !== pid) throw new HttpError(400, 'parent page is not in this project');
  }
  const workspace = await env.DB.prepare('SELECT workspace_id FROM projects WHERE id = ?').bind(pid).first<{ workspace_id: string }>();
  if (workspace) await checkPageLimit(env, workspace.workspace_id);
  const now = Date.now();
  const row = await env.DB.prepare(
    `INSERT INTO pages (id, project_id, parent_id, title, position, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM pages WHERE project_id = ? AND parent_id IS ?), ?, ?, ?)
     RETURNING ${PAGE_COLS}, created_at`
  )
    .bind(newId(), pid, parentId, title, pid, parentId, user.id, now, now)
    .first<{ id: string; created_at: number }>();
  // Several pages made at once could each fit the limit and together not: look again now this one is counted.
  if (row && workspace && (await pastPageLimit(env, workspace.workspace_id, row.id))) {
    await env.DB.prepare('DELETE FROM pages WHERE id = ?').bind(row.id).run();
    throw new HttpError(403, 'this workspace has reached its page limit');
  }
  if (row && title) {
    await (await room(env, row.id)).fetch(new Request('http://room/mcp-edit', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title }),
    })).catch(() => undefined);
  }
  if (workspace) inBackground(env, syncWorkspaceManifest(env, workspace.workspace_id));
  return json(row, 201);
}

interface SubtreePageRow {
  id: string;
  project_id: string;
  parent_id: string | null;
  title: string;
  icon: string;
  position: number;
}

async function subtreePageRows(env: Env, rootId: string): Promise<SubtreePageRow[]> {
  const { results } = await env.DB.prepare(
    `WITH RECURSIVE sub(id, depth) AS (
       SELECT ?, 0
       UNION ALL
       SELECT p.id, sub.depth + 1 FROM pages p JOIN sub ON p.parent_id = sub.id
     )
     SELECT p.id, p.project_id, p.parent_id, p.title, p.icon, p.position
     FROM pages p JOIN sub ON sub.id = p.id
     ORDER BY sub.depth, p.position`
  )
    .bind(rootId)
    .all<SubtreePageRow>();
  return results;
}

async function collectTreeFileIds(
  env: Env,
  workspaceId: string,
  pageIds: string[],
  exportedDocs: Uint8Array[]
): Promise<{ allFileIds: string[]; explicitPairs: { file_id: string; page_id: string }[] }> {
  const idsJson = JSON.stringify(pageIds);
  const [refsRes, uploadedRes] = await Promise.all([
    env.DB.prepare('SELECT file_id, page_id FROM file_refs WHERE page_id IN (SELECT value FROM json_each(?))')
      .bind(idsJson)
      .all<{ file_id: string; page_id: string }>(),
    env.DB.prepare('SELECT id AS file_id, page_id FROM files WHERE workspace_id = ? AND page_id IN (SELECT value FROM json_each(?))')
      .bind(workspaceId, idsJson)
      .all<{ file_id: string; page_id: string }>(),
  ]);
  const explicitPairs = [...refsRes.results, ...uploadedRes.results];
  const fileIds = new Set<string>(explicitPairs.map((r) => r.file_id));
  for (const bytes of exportedDocs) {
    if (!bytes.byteLength) continue;
    const scratch = new Y.Doc();
    try {
      Y.applyUpdate(scratch, bytes);
      for (const fid of fileIdsInText(scratch.getXmlFragment('document-store').toString())) fileIds.add(fid);
    } finally {
      scratch.destroy();
    }
  }
  return { allFileIds: [...fileIds], explicitPairs };
}

async function validateTargetParent(env: Env, projectId: string, parentId: string | null, forbiddenRootId?: string): Promise<void> {
  if (!parentId) return;
  const parent = await env.DB.prepare('SELECT project_id FROM pages WHERE id = ?').bind(parentId).first<{ project_id: string }>();
  if (parent?.project_id !== projectId) throw new HttpError(400, 'target parent page is not in the selected project');
  if (forbiddenRootId) {
    const cycle = await env.DB.prepare(
      `WITH RECURSIVE sub(id) AS (SELECT ? UNION ALL SELECT p.id FROM pages p JOIN sub ON p.parent_id = sub.id)
       SELECT 1 FROM sub WHERE id = ?`
    )
      .bind(forbiddenRootId, parentId)
      .first();
    if (cycle) throw new HttpError(400, 'cannot move a page under itself');
  }
}

export async function movePage(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  const user = requireUser(u);
  const access = await requirePage(req, env, user, id, 'editor');
  const { page } = access;
  await requireProject(env, user, page.project_id, 'editor');
  // `position` places it among its new siblings (the client sends the midpoint
  // between its neighbours); without it the page goes last.
  const { parentId = null, position, projectId } = await readJson<{ parentId?: string | null; position?: number; projectId?: string }>(req);
  if (position !== undefined && !Number.isFinite(position)) throw new HttpError(400, 'position must be a number');
  const targetProjectId = projectId ?? page.project_id;
  if (targetProjectId !== page.project_id) {
    if (access.viaShare) throw new HttpError(403, 'share links cannot move pages across projects');
    await requireProject(env, user, targetProjectId, 'editor');
  }
  await validateTargetParent(env, targetProjectId, parentId, id);

  if (targetProjectId === page.project_id) {
    const row = await env.DB.prepare(
      `UPDATE pages SET parent_id = ?,
         position = COALESCE(?, (SELECT COALESCE(MAX(position), 0) + 1 FROM pages WHERE project_id = ? AND parent_id IS ?))
       WHERE id = ? RETURNING ${PAGE_COLS}`
    )
      .bind(parentId, position ?? null, page.project_id, parentId, id)
      .first();
    return json(row);
  }

  const [srcProj, dstProj] = await Promise.all([
    env.DB.prepare('SELECT workspace_id FROM projects WHERE id = ?').bind(page.project_id).first<{ workspace_id: string }>(),
    env.DB.prepare('SELECT workspace_id FROM projects WHERE id = ?').bind(targetProjectId).first<{ workspace_id: string }>(),
  ]);
  if (!srcProj || !dstProj) throw new HttpError(404, 'no such project');
  const srcWid = srcProj.workspace_id;
  const dstWid = dstProj.workspace_id;
  const subtree = await subtreePageRows(env, id);
  const subtreeIds = subtree.map((p) => p.id);
  const subtreeJson = JSON.stringify(subtreeIds);

  if (dstWid === srcWid) {
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE pages SET parent_id = ?,
           position = COALESCE(?, (SELECT COALESCE(MAX(position), 0) + 1 FROM pages WHERE project_id = ? AND parent_id IS ?))
         WHERE id = ?`
      ).bind(parentId, position ?? null, targetProjectId, parentId, id),
      env.DB.prepare('UPDATE pages SET project_id = ? WHERE id IN (SELECT value FROM json_each(?))').bind(targetProjectId, subtreeJson),
      env.DB.prepare(
        'UPDATE pages_fts SET project_id = ? WHERE rowid IN (SELECT rowid FROM pages WHERE id IN (SELECT value FROM json_each(?)))'
      ).bind(targetProjectId, subtreeJson),
      env.DB.prepare('UPDATE web_clips SET project_id = ? WHERE page_id IN (SELECT value FROM json_each(?))').bind(targetProjectId, subtreeJson),
    ]);
    inBackground(env, syncWorkspaceManifest(env, dstWid));
    const row = await env.DB.prepare(`SELECT ${PAGE_COLS} FROM pages WHERE id = ?`).bind(id).first();
    return json({ ...(row as Record<string, unknown>), workspace_id: dstWid });
  }

  // Moving across workspaces: enforce quotas, clone referenced files cleanly, move D1 rows, and rewrite links + hydrate cold rooms.
  await checkPageLimit(env, dstWid, subtreeIds.length);
  const commentCountRow = await env.DB.prepare(
    'SELECT COUNT(*) AS n FROM comments WHERE page_id IN (SELECT value FROM json_each(?))'
  ).bind(subtreeJson).first<{ n: number }>();
  if ((commentCountRow?.n ?? 0) > 0) await checkCommentLimit(env, dstWid, commentCountRow!.n);

  const exportedDocs = await Promise.all(subtree.map((p) => exportRoom(env, p.id)));
  const { allFileIds, explicitPairs } = await collectTreeFileIds(env, srcWid, subtreeIds, exportedDocs);
  const fileMap = await cloneFilesToWorkspace(env, user, allFileIds, dstWid, id, srcWid);

  const fileRefInserts = explicitPairs
    .filter((pair) => fileMap.has(pair.file_id))
    .map((pair) =>
      env.DB.prepare('INSERT OR IGNORE INTO file_refs (file_id, page_id) VALUES (?, ?)').bind(fileMap.get(pair.file_id)!, pair.page_id)
    );

  await env.DB.batch([
    env.DB.prepare('DELETE FROM file_refs WHERE page_id IN (SELECT value FROM json_each(?))').bind(subtreeJson),
    env.DB.prepare(
      `UPDATE pages SET parent_id = ?,
         position = COALESCE(?, (SELECT COALESCE(MAX(position), 0) + 1 FROM pages WHERE project_id = ? AND parent_id IS ?))
       WHERE id = ?`
    ).bind(parentId, position ?? null, targetProjectId, parentId, id),
    env.DB.prepare('UPDATE pages SET project_id = ? WHERE id IN (SELECT value FROM json_each(?))').bind(targetProjectId, subtreeJson),
    env.DB.prepare(
      'UPDATE pages_fts SET project_id = ? WHERE rowid IN (SELECT rowid FROM pages WHERE id IN (SELECT value FROM json_each(?)))'
    ).bind(targetProjectId, subtreeJson),
    env.DB.prepare('UPDATE web_clips SET project_id = ?, workspace_id = ? WHERE page_id IN (SELECT value FROM json_each(?))')
      .bind(targetProjectId, dstWid, subtreeJson),
    ...fileRefInserts,
  ]);

  const fileMapObj = Object.fromEntries(fileMap);
  const pageMapObj = Object.fromEntries(subtreeIds.map((pid) => [pid, pid]));
  await mapPool(subtree, 4, async (p) => {
    const res = await tellRoom(env, p.id, '/rewrite', {
      fileMap: fileMapObj,
      pageMap: pageMapObj,
      oldWid: srcWid,
      newWid: dstWid,
    });
    if (!res.ok) throw new HttpError(502, `could not update moved page "${p.title || 'Untitled'}"`);
  });
  await detachMovedFiles(env, user, [...fileMap.keys()], subtreeIds).catch(() => undefined);
  inBackground(env, Promise.all([syncWorkspaceManifest(env, srcWid), syncWorkspaceManifest(env, dstWid)]));
  const row = await env.DB.prepare(`SELECT ${PAGE_COLS} FROM pages WHERE id = ?`).bind(id).first();
  return json({ ...(row as Record<string, unknown>), workspace_id: dstWid });
}

export async function copyPage(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  const user = requireUser(u);
  const access = await requirePage(req, env, user, id, 'viewer');
  if (access.viaShare) throw new HttpError(403, 'share links cannot copy pages');
  const { page } = access;
  const body = await readJson<{ projectId?: string; parentId?: string | null; includeSubpages?: boolean }>(req);
  const targetProjectId = body.projectId ?? page.project_id;
  const targetParentId = body.parentId !== undefined ? body.parentId : page.parent_id;
  const includeSubpages = body.includeSubpages !== false;

  await requireProject(env, user, targetProjectId, 'editor');
  await validateTargetParent(env, targetProjectId, targetParentId);

  const [srcProj, dstProj] = await Promise.all([
    env.DB.prepare('SELECT workspace_id FROM projects WHERE id = ?').bind(page.project_id).first<{ workspace_id: string }>(),
    env.DB.prepare('SELECT workspace_id FROM projects WHERE id = ?').bind(targetProjectId).first<{ workspace_id: string }>(),
  ]);
  if (!srcProj || !dstProj) throw new HttpError(404, 'no such project');
  const srcWid = srcProj.workspace_id;
  const dstWid = dstProj.workspace_id;

  const sourcePages = includeSubpages
    ? await subtreePageRows(env, id)
    : await env.DB.prepare(`SELECT ${PAGE_COLS} FROM pages WHERE id = ?`).bind(id).all<SubtreePageRow>().then((r) => r.results);
  if (!sourcePages.length) throw new HttpError(404, 'no such page');

  await checkPageLimit(env, dstWid, sourcePages.length);

  const pageMap = new Map<string, string>(sourcePages.map((p) => [p.id, newId()]));
  const sourceIds = sourcePages.map((p) => p.id);
  const exportedDocs = await Promise.all(sourcePages.map((p) => exportRoom(env, p.id)));

  let fileMap = new Map<string, string>();
  let explicitPairs: { file_id: string; page_id: string }[] = [];
  if (dstWid !== srcWid) {
    const collected = await collectTreeFileIds(env, srcWid, sourceIds, exportedDocs);
    explicitPairs = collected.explicitPairs;
    fileMap = await cloneFilesToWorkspace(env, user, collected.allFileIds, dstWid, null, srcWid);
  } else {
    const idsJson = JSON.stringify(sourceIds);
    const [refsRes, uploadedRes] = await Promise.all([
      env.DB.prepare('SELECT file_id, page_id FROM file_refs WHERE page_id IN (SELECT value FROM json_each(?))')
        .bind(idsJson)
        .all<{ file_id: string; page_id: string }>(),
      env.DB.prepare('SELECT id AS file_id, page_id FROM files WHERE workspace_id = ? AND page_id IN (SELECT value FROM json_each(?))')
        .bind(srcWid, idsJson)
        .all<{ file_id: string; page_id: string }>(),
    ]);
    explicitPairs = [...refsRes.results, ...uploadedRes.results];
  }

  const posRow = await env.DB.prepare(
    'SELECT COALESCE(MAX(position), 0) + 1 AS next_pos FROM pages WHERE project_id = ? AND parent_id IS ?'
  ).bind(targetProjectId, targetParentId).first<{ next_pos: number }>();
  const rootPos = posRow?.next_pos ?? 1;
  const samePlace = targetProjectId === page.project_id && (targetParentId ?? null) === (page.parent_id ?? null);
  const rawRootTitle = sourcePages[0]!.title;
  const rootTitle = samePlace ? `${(rawRootTitle || 'Untitled').slice(0, 193)} (copy)` : rawRootTitle;
  const now = Date.now();

  await env.DB.batch(
    sourcePages.map((p, i) => {
      const mappedId = pageMap.get(p.id)!;
      const mappedParent = i === 0 ? targetParentId : (p.parent_id ? pageMap.get(p.parent_id) ?? targetParentId : targetParentId);
      const title = i === 0 ? rootTitle : p.title;
      const pos = i === 0 ? rootPos : p.position;
      return env.DB.prepare(
        'INSERT INTO pages (id, project_id, parent_id, title, icon, position, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(mappedId, targetProjectId, mappedParent, title, p.icon ?? '', pos, user.id, now, now);
    })
  );

  const rootNewId = pageMap.get(id)!;
  if (await pastPageLimit(env, dstWid, rootNewId)) {
    await deletePageTree(env, rootNewId);
    throw new HttpError(403, 'this workspace has reached its page limit');
  }

  const fileMapObj = Object.fromEntries(fileMap);
  const pageMapObj = Object.fromEntries(pageMap);
  await mapPool(sourcePages, 4, async (oldPage, i) => {
    const newPageId = pageMap.get(oldPage.id)!;
    const state = exportedDocs[i]!;
    await loadRoom(env, newPageId, state, undefined, {
      fileMap: fileMapObj,
      pageMap: pageMapObj,
      oldWid: srcWid,
      newWid: dstWid,
      oldPageId: oldPage.id,
      ...(i === 0 && samePlace ? { title: rootTitle } : {}),
    });
  });

  if (fileMap.size || explicitPairs.length) {
    const postCopyStmts: D1PreparedStatement[] = [];
    if (fileMap.size) {
      postCopyStmts.push(
        env.DB.prepare('UPDATE files SET page_id = ?1 WHERE id IN (SELECT value FROM json_each(?2))').bind(
          rootNewId,
          JSON.stringify([...fileMap.values()])
        )
      );
    }
    for (const pair of explicitPairs) {
      const mappedPageId = pageMap.get(pair.page_id);
      const mappedFileId = dstWid === srcWid ? pair.file_id : fileMap.get(pair.file_id);
      if (mappedPageId && mappedFileId) {
        postCopyStmts.push(
          env.DB.prepare('INSERT OR IGNORE INTO file_refs (file_id, page_id) VALUES (?, ?)').bind(mappedFileId, mappedPageId)
        );
      }
    }
    if (postCopyStmts.length) await env.DB.batch(postCopyStmts);
  }

  inBackground(env, syncWorkspaceManifest(env, dstWid));
  const created = await env.DB.prepare(`SELECT ${PAGE_COLS} FROM pages WHERE id = ?`).bind(rootNewId).first();
  return json({ page: created, workspaceId: dstWid, projectId: targetProjectId, copiedCount: sourcePages.length }, 201);
}

/** Creates a linked shortcut row pointing to an existing page under the target project/parent. */
export async function linkPage(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  const user = requireUser(u);
  const access = await requirePage(req, env, user, id, 'viewer');
  if (access.viaShare) throw new HttpError(403, 'share links cannot link pages');
  const sourceRow = await env.DB.prepare('SELECT id, project_id, title, icon, link_page_id FROM pages WHERE id = ?')
    .bind(id)
    .first<{ id: string; project_id: string; title: string; icon: string; link_page_id: string | null }>();
  if (!sourceRow) throw new HttpError(404, 'no such page');
  const targetPageId = sourceRow.link_page_id ?? sourceRow.id;
  const canonical = sourceRow.link_page_id
    ? await env.DB.prepare('SELECT id, project_id, title, icon FROM pages WHERE id = ?')
        .bind(targetPageId)
        .first<{ id: string; project_id: string; title: string; icon: string }>()
    : sourceRow;
  if (!canonical) throw new HttpError(404, 'no such target page');
  const body = await readJson<{ projectId?: string; parentId?: string | null }>(req);
  const targetProjectId = body.projectId ?? sourceRow.project_id;
  const targetParentId = body.parentId ?? null;
  await requireProject(env, user, targetProjectId, 'editor');
  await validateTargetParent(env, targetProjectId, targetParentId);

  const [srcProj, dstProj] = await Promise.all([
    env.DB.prepare('SELECT workspace_id FROM projects WHERE id = ?').bind(canonical.project_id).first<{ workspace_id: string }>(),
    env.DB.prepare('SELECT workspace_id FROM projects WHERE id = ?').bind(targetProjectId).first<{ workspace_id: string }>(),
  ]);
  if (!srcProj || !dstProj) throw new HttpError(404, 'no such project');
  const dstWid = dstProj.workspace_id;
  await checkPageLimit(env, dstWid, 1);

  const posRow = await env.DB.prepare(
    'SELECT COALESCE(MAX(position), 0) + 1 AS next_pos FROM pages WHERE project_id = ? AND parent_id IS ?'
  )
    .bind(targetProjectId, targetParentId)
    .first<{ next_pos: number }>();
  const linkId = newId();
  const now = Date.now();
  await env.DB.prepare(
    'INSERT INTO pages (id, project_id, parent_id, title, icon, position, link_page_id, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  )
    .bind(linkId, targetProjectId, targetParentId, canonical.title, canonical.icon ?? '', posRow?.next_pos ?? 1, targetPageId, user.id, now, now)
    .run();

  if (await pastPageLimit(env, dstWid, linkId)) {
    await env.DB.prepare('DELETE FROM pages WHERE id = ?').bind(linkId).run();
    throw new HttpError(403, 'this workspace has reached its page limit');
  }
  const created = await env.DB.prepare(`SELECT ${PAGE_COLS} FROM pages WHERE id = ?`).bind(linkId).first<Record<string, unknown>>();
  return json({ page: { ...(created ?? {}), link_workspace_id: srcProj.workspace_id }, workspaceId: dstWid, projectId: targetProjectId }, 201);
}

export async function editArticle(
  env: Env,
  u: User | null,
  id: string,
  input: { title?: unknown; appendContent?: unknown },
): Promise<Response> {
  const user = requireUser(u);
  const access = await requirePage(new Request('https://mcp.local/'), env, user, id, 'editor');
  await requireProject(env, user, access.page.project_id, 'editor');
  const title = input.title === undefined ? undefined : str(input.title, 'title', 200);
  const appendContent = input.appendContent === undefined ? undefined : str(input.appendContent, 'appendContent', 5000);
  if (title === undefined && appendContent === undefined) throw new HttpError(400, 'provide a title or appendContent');
  const response = await (await room(env, id)).fetch(new Request('http://room/mcp-edit', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title, appendContent }),
  }));
  if (!response.ok) {
    const result = await response.json() as { error?: string };
    throw new HttpError(response.status, result.error ?? 'article edit failed');
  }
  return json({ id, title: title ?? access.page.title, appended: appendContent !== undefined });
}

export async function appendNote(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  const user = requireUser(u);
  const access = await requirePage(req, env, user, id, 'editor');
  if (access.viaShare) throw new HttpError(403, 'share links cannot append page notes');
  const body = await readJson<{ title?: unknown; content?: unknown }>(req);
  return editArticle(env, user, id, {
    ...(body.title !== undefined ? { title: body.title } : {}),
    ...(body.content !== undefined ? { appendContent: body.content } : {}),
  });
}

/** Read a page's title and editable main-body text along with caller permission. */
export async function getPageBody(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  const access = await requirePage(req, env, u, id, 'viewer');
  const response = await (await room(env, id)).fetch(new Request('http://room/body'));
  if (!response.ok) {
    const result = (await response.json().catch(() => ({}))) as { error?: string };
    throw new HttpError(response.status, result.error ?? 'could not read page body');
  }
  const data = (await response.json()) as { title: string; content: string; preservedMediaCount: number };
  return json({
    id,
    title: data.title ?? access.page.title,
    content: data.content ?? '',
    preservedMediaCount: data.preservedMediaCount ?? 0,
    updatedAt: access.page.updated_at,
    role: access.role,
    canEdit: !access.viaShare && atLeast(access.role, 'editor'),
  });
}

/** Update a page's title and editable main-body text while preserving embedded media blocks. */
export async function updatePageBody(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  const user = requireUser(u);
  const access = await requirePage(req, env, user, id, 'editor');
  if (access.viaShare) throw new HttpError(403, 'share links cannot edit page body');
  await requireProject(env, user, access.page.project_id, 'editor');
  const body = await readJson<{ title?: unknown; content?: unknown }>(req);
  if (body.title === undefined && body.content === undefined) {
    throw new HttpError(400, 'provide a title or content');
  }
  const response = await (await room(env, id)).fetch(new Request('http://room/body', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      ...(body.title !== undefined ? { title: body.title } : {}),
      ...(body.content !== undefined ? { content: body.content } : {}),
    }),
  }));
  if (!response.ok) {
    const result = (await response.json().catch(() => ({}))) as { error?: string };
    throw new HttpError(response.status, result.error ?? 'could not update page body');
  }
  const data = (await response.json()) as { title: string; content: string; preservedMediaCount: number };
  return json({
    id,
    title: data.title,
    content: data.content,
    preservedMediaCount: data.preservedMediaCount,
    updatedAt: Date.now(),
    role: access.role,
    canEdit: true,
  });
}

/** Merge a Yjs incremental update from the standalone extension editor and return remote delta. */
export async function syncPageDoc(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  const user = requireUser(u);
  const access = await requirePage(req, env, user, id, 'editor');
  if (access.viaShare) throw new HttpError(403, 'share links cannot sync edits');
  await requireProject(env, user, access.page.project_id, 'editor');
  const body = await readJson<{ update?: unknown; stateVector?: unknown }>(req);
  const response = await (await room(env, id)).fetch(new Request('http://room/sync', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      update: body.update,
      ...(body.stateVector !== undefined ? { stateVector: body.stateVector } : {}),
    }),
  }));
  if (!response.ok) {
    const result = (await response.json().catch(() => ({}))) as { error?: string };
    throw new HttpError(response.status, result.error ?? 'could not sync page edits');
  }
  const data = (await response.json()) as { ok: boolean; title: string; serverUpdate: string };
  return json({
    ok: data.ok,
    id,
    title: data.title,
    serverUpdate: data.serverUpdate,
    updatedAt: Date.now(),
  });
}

export async function insertPdfBlock(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  const user = requireUser(u);
  const access = await requirePage(req, env, user, id, 'editor');
  if (access.viaShare) throw new HttpError(403, 'share links cannot insert PDF blocks');
  await requireProject(env, user, access.page.project_id, 'editor');
  const body = await readJson<{ url?: unknown; name?: unknown; caption?: unknown }>(req);
  const url = str(body.url, 'url', 2000);
  if (!url.startsWith('/api/files/') && !/^https?:\/\//i.test(url)) {
    throw new HttpError(400, 'url must be a Cloud Doc file path or http(s) URL');
  }
  const name = str(body.name, 'name', 240);
  const caption = typeof body.caption === 'string' ? body.caption.slice(0, 1000) : '';
  const response = await (await room(env, id)).fetch(new Request('http://room/insert-pdf', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url, name, caption }),
  }));
  if (!response.ok) {
    const result = await response.json() as { error?: string };
    throw new HttpError(response.status, result.error ?? 'could not insert PDF block');
  }
  return json(await response.json(), 201);
}

/** Inserts an embedded HTML viewer block into a page (mirrors `insertPdfBlock`). */
export async function insertHtmlBlock(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  const user = requireUser(u);
  const access = await requirePage(req, env, user, id, 'editor');
  if (access.viaShare) throw new HttpError(403, 'share links cannot insert HTML blocks');
  await requireProject(env, user, access.page.project_id, 'editor');
  const body = await readJson<{ url?: unknown; name?: unknown; caption?: unknown; sourceUrl?: unknown; keywords?: unknown; title?: unknown }>(req);
  const url = str(body.url, 'url', 2000);
  if (!url.startsWith('/api/files/') && !/^https?:\/\//i.test(url)) {
    throw new HttpError(400, 'url must be a Cloud Doc file path or http(s) URL');
  }
  const name = str(body.name, 'name', 240);
  const caption = typeof body.caption === 'string' ? body.caption.slice(0, 1000) : '';
  const sourceUrl = typeof body.sourceUrl === 'string' ? body.sourceUrl.trim().slice(0, 2000) : '';
  if (sourceUrl && !/^https?:\/\//i.test(sourceUrl)) {
    throw new HttpError(400, 'sourceUrl must be an http(s) URL');
  }
  const keywords = normalizeKeywords(body.keywords);
  const response = await (await room(env, id)).fetch(new Request('http://room/insert-html', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url, name, caption, sourceUrl, keywords }),
  }));
  if (!response.ok) {
    const result = await response.json() as { error?: string };
    throw new HttpError(response.status, result.error ?? 'could not insert HTML block');
  }
  const roomData = await response.json() as Record<string, unknown>;
  const wid = await workspaceOfPage(env, id);
  const clipId = newId();
  const clipTitle = (typeof body.title === 'string' && body.title.trim() ? body.title.trim() : (access.page.title || name.replace(/\.html?$/i, '') || name)).slice(0, 300);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO web_clips (id, workspace_id, project_id, page_id, kind, title, url, file_url, file_name, keywords_json, note, created_by, created_at)
     VALUES (?, ?, ?, ?, 'html', ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(clipId, wid, access.page.project_id, id, clipTitle, sourceUrl || url, url, name, JSON.stringify(keywords), caption, user.id, now)
    .run();
  return json({ ...roomData, clipId, keywords }, 201);
}

/** Where this address is already bookmarked, among the workspace's projects this person can see. Newest first. */
async function bookmarkedPages(env: Env, user: User, wid: string, url: string) {
  const key = bookmarkKey(url);
  let host = '';
  try {
    host = new URL(url).host.toLowerCase();
  } catch {
    return [];
  }
  const projects = await visibleProjects(env, user, wid);
  if (!projects.length) return [];
  const { results } = await env.DB.prepare(
    `SELECT c.page_id, c.url, c.title, c.note, c.keywords_json, c.created_at, c.project_id, p.title AS page_title
     FROM web_clips c JOIN pages p ON p.id = c.page_id
     WHERE c.workspace_id = ?1 AND c.kind = 'bookmark' AND c.project_id IN (SELECT value FROM json_each(?2))
       AND instr(lower(c.url), ?3) > 0
     ORDER BY c.created_at DESC
     LIMIT 500`
  )
    .bind(wid, JSON.stringify(projects.map((p) => p.id)), host)
    .all<{ page_id: string; url: string; title: string; note: string; keywords_json: string; created_at: number; project_id: string; page_title: string }>();
  return results.filter((r) => bookmarkKey(r.url) === key);
}

/** Whether an address is already bookmarked in the workspace, for the extension to say so before saving. */
export async function lookUpBookmark(env: Env, u: User | null, wid: string, reqUrl: URL): Promise<Response> {
  const user = requireUser(u);
  await requireWorkspace(env, user, wid);
  const url = str(reqUrl.searchParams.get('url'), 'url', 2000);
  const [hit] = await bookmarkedPages(env, user, wid, url);
  return json({
    bookmark: hit
      ? { pageId: hit.page_id, pageTitle: hit.page_title || 'Untitled', url: hit.url, title: hit.title, note: hit.note, keywords: parseKeywordsJson(hit.keywords_json), createdAt: hit.created_at }
      : null,
  });
}

/**
 * Appends a clickable URL bookmark item to a page, unless the address is already bookmarked there or elsewhere in the
 * workspace: then that bookmark gets the new keywords and, if it had none, the note. A different note is a conflict: the
 * saved one is kept unless `replaceNote` says otherwise.
 */
export async function insertBookmark(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  const user = requireUser(u);
  const access = await requirePage(req, env, user, id, 'editor');
  if (access.viaShare) throw new HttpError(403, 'share links cannot add bookmarks');
  await requireProject(env, user, access.page.project_id, 'editor');
  const body = await readJson<{ url?: unknown; title?: unknown; note?: unknown; keywords?: unknown; replaceNote?: unknown }>(req);
  const url = str(body.url, 'url', 2000);
  if (!/^https?:\/\//i.test(url)) {
    throw new HttpError(400, 'bookmark url must start with http:// or https://');
  }
  const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 300) : url;
  const note = typeof body.note === 'string' ? body.note.trim().slice(0, 1000) : '';
  const keywords = normalizeKeywords(body.keywords);
  const wid = await workspaceOfPage(env, id);
  const save = async (pageId: string, how: { insert: boolean; update: boolean }) => {
    const response = await (await room(env, pageId)).fetch(new Request('http://room/save-bookmark', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url, title, note, keywords, replaceNote: body.replaceNote === true, ...how }),
    }));
    if (!response.ok) {
      const result = await response.json() as { error?: string };
      throw new HttpError(response.status, result.error ?? 'could not insert bookmark');
    }
    return { status: response.status, data: await response.json() as Record<string, unknown> };
  };
  const duplicate = (pageId: string, pageTitle: string, data: Record<string, unknown>) =>
    json({ inserted: false, duplicate: true, updated: data.updated, conflict: data.conflict, existing: data.existing, pageId, pageTitle });

  // The page saved to first, then the others that have it (one deleted from its page since it was indexed is passed by).
  const elsewhere = (await bookmarkedPages(env, user, wid, url)).filter((r) => r.page_id !== id);
  if (elsewhere.length) {
    const here = await save(id, { insert: false, update: true });
    if (here.data.found) return duplicate(id, access.page.title, here.data);
  }
  for (const hit of elsewhere.slice(0, 5)) {
    // changed only where this person may edit; otherwise just reported
    const editable = await requirePage(req, env, user, hit.page_id, 'editor').then(() => true, () => false);
    const there = await save(hit.page_id, { insert: false, update: editable });
    if (there.data.found) return duplicate(hit.page_id, hit.page_title, there.data);
  }
  const saved = await save(id, { insert: true, update: true });
  if (saved.status !== 201) return duplicate(id, access.page.title, saved.data);
  const clipId = newId();
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO web_clips (id, workspace_id, project_id, page_id, kind, title, url, file_url, file_name, keywords_json, note, created_by, created_at)
     VALUES (?, ?, ?, ?, 'bookmark', ?, ?, '', '', ?, ?, ?, ?)`
  )
    .bind(clipId, wid, access.page.project_id, id, title, url, JSON.stringify(keywords), note, user.id, now)
    .run();
  return json({ ...saved.data, clipId, keywords }, 201);
}

/**
 * Deletes a page and its subpages: rows, search entries, live rooms and history. Files belong to the
 * workspace and stay, unless `files` says to delete the ones no other page uses (and the user may delete).
 */
export async function deletePageTree(
  env: Env,
  id: string,
  files?: { user: User },
  skipHistoryCleanup = false
): Promise<{ filesDeleted: number; filesKept: number }> {
  const { results } = await env.DB.prepare(
    `WITH RECURSIVE sub(id, link_page_id) AS (SELECT id, link_page_id FROM pages WHERE id = ? UNION ALL SELECT p.id, p.link_page_id FROM pages p JOIN sub ON p.parent_id = sub.id)
     SELECT id, link_page_id FROM sub`
  )
    .bind(id)
    .all<{ id: string; link_page_id: string | null }>();
  const ids = results.map((r) => r.id);
  const realIds = results.filter((r) => !r.link_page_id).map((r) => r.id);
  // Files and history first, while their rows still say which storages hold them.
  const workspaceId = skipHistoryCleanup ? '' : await workspaceOfPage(env, id);
  const outcome = files && realIds.length ? await deleteTreeFiles(env, files.user, realIds) : { filesDeleted: 0, filesKept: 0 };
  const cleanUp = !skipHistoryCleanup && realIds.length ? await planPageCleanup(env, workspaceId, realIds) : null;
  await env.DB.batch([
    env.DB.prepare('DELETE FROM pages_fts WHERE rowid IN (SELECT rowid FROM pages WHERE id IN (SELECT value FROM json_each(?)))').bind(
      JSON.stringify(ids)
    ),
    env.DB.prepare('DELETE FROM pages WHERE id = ?').bind(id), // the rest follows via ON DELETE CASCADE
  ]);
  await cleanUp?.().catch((err) => logError(env, 'storage', 'storage cleanup failed', err));
  for (let i = 0; i < realIds.length; i += 20) {
    await Promise.allSettled(
      realIds.slice(i, i + 20).map(async (pid) => {
        const stub = await room(env, pid);
        await stub.fetch(new Request('http://room/', { method: 'DELETE' }));
      })
    );
  }
  return outcome;
}

export async function deletePage(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  const user = requireUser(u);
  const { page } = await requirePage(req, env, user, id, 'editor');
  await requireProject(env, user, page.project_id, 'editor');
  // ?files=delete also removes the files only this page (and its subpages) use; shared ones always stay.
  const params = new URL(req.url).searchParams;
  const deleteFiles = params.get('files') === 'delete';
  // Otherwise the page goes to the trash. A link holds nothing of its own, so it is simply removed.
  const link = await env.DB.prepare('SELECT link_page_id FROM pages WHERE id = ?').bind(id).first<{ link_page_id: string | null }>();
  if (!deleteFiles && params.get('forever') !== '1' && !link?.link_page_id) {
    await moveToTrash(env, user, page);
    return json({ filesDeleted: 0, filesKept: 0, trashed: true });
  }
  const outcome = await deletePageTree(env, id, deleteFiles ? { user } : undefined);
  return json(outcome);
}

// ---------- search ----------

export async function search(env: Env, u: User | null, wid: string, q: string, source = 'all'): Promise<Response> {
  const user = requireUser(u);
  await requireWorkspace(env, user, wid);
  const visible = (await visibleProjects(env, user, wid)).map((p) => p.id);
  const boundedQ = q.trim().slice(0, 200);
  if (source === 'titles') {
    // Page titles only, matched anywhere in the title (the sidebar's "Titles" filter when the tree is too big to hold in the browser).
    const needle = boundedQ.replace(/[\\%_]/g, (c) => `\\${c}`);
    if (!needle || visible.length === 0) return json([]);
    const { results } = await env.DB.prepare(
      `SELECT id, project_id, title, icon FROM pages
       WHERE project_id IN (SELECT value FROM json_each(?1)) AND title LIKE ?2 ESCAPE '\\'
       ORDER BY updated_at DESC LIMIT 30`
    )
      .bind(JSON.stringify(visible), `%${needle}%`)
      .all<{ id: string; project_id: string; title: string; icon: string }>();
    return json(results.map((r) => ({ ...r, kind: 'page', snippet: '', matches: [] })));
  }
  const searchComments = source === 'comments';
  const rawWords = boundedQ.split(/\s+/).filter(Boolean).slice(0, 8);
  // Each word becomes a quoted prefix term, so user input can't break the FTS5 syntax.
  const terms = rawWords.map((t) => `"${t.replace(/"/g, '""')}"*`);
  if (terms.length === 0 || visible.length === 0) return json([]);
  const pageRows = searchComments ? null : await env.DB.prepare(
    `SELECT page_id AS id, project_id, title, snippet(pages_fts, 3, '<mark>', '</mark>', '…', 12) AS snippet, body
     FROM pages_fts WHERE pages_fts MATCH ?1 AND project_id IN (SELECT value FROM json_each(?2))
     ORDER BY rank LIMIT 20`
  )
    .bind(terms.join(' '), JSON.stringify(visible))
    .all<{ id: string; project_id: string; title: string; snippet: string; body: string }>();
  const results = pageRows?.results ?? [];
  const words = rawWords.map(fold);
  // Finding the matches reads each page's whole text: do it for the best few only, and cap how much
  // of a long page is read, to stay inside the Free plan's CPU time per request.
  const pageHits = searchComments ? [] : results.map(({ body, ...hit }, index) => ({
    ...hit,
    kind: 'page' as const,
    matches: index < 10 ? findMatches(body.slice(0, 200_000), words) : [],
  }));
  const commentHits = source === 'pages' ? [] : await searchCommentThreads(env, user.id, visible, boundedQ);
  return json([...pageHits, ...commentHits]);
}

interface SearchCommentHit {
  kind: 'comment' | 'discussion';
  thread_id: string;
  page_id: string;
  project_id: string;
  title: string;
  author_name: string;
  snippet: string;
  quote: string | null;
  created_at: number;
}

async function searchCommentThreads(env: Env, userId: string, projects: string[], query: string): Promise<SearchCommentHit[]> {
  const words = query.trim().split(/\s+/).filter(Boolean).slice(0, 8);
  if (!words.length || !projects.length) return [];
  const like = (word: string) => `%${word.replace(/[\\%_]/g, (c) => `\\${c}`).toLocaleLowerCase()}%`;
  const conditions = words.map(() => "lower(m.body || ' ' || COALESCE(root.quote, '')) LIKE ? ESCAPE '\\'").join(' AND ');
  const { results } = await env.DB.prepare(
    `SELECT root.id AS thread_id, root.page_id, p.project_id, p.title, root.author_name, root.quote,
            substr(MAX(printf('%015d', m.created_at) || substr(m.body, 1, 240)), 16) AS snippet,
            MAX(m.created_at) AS created_at
     FROM comments root
     JOIN pages p ON p.id = root.page_id
     JOIN comments m ON m.thread_id = root.id
     WHERE root.id = root.thread_id
       AND p.project_id IN (SELECT value FROM json_each(?1))
       AND (root.visibility = 'public' OR root.author_id = ?2 OR (root.visibility = 'mentioned' AND instr(root.visible_to_json, '"' || ?2 || '"') > 0))
       AND (m.visibility = 'public' OR m.author_id = ?2 OR (m.visibility = 'mentioned' AND instr(m.visible_to_json, '"' || ?2 || '"') > 0))
       AND ${conditions}
     GROUP BY root.id
     ORDER BY created_at DESC LIMIT 30`
  ).bind(JSON.stringify(projects), userId, ...words.map(like)).all<Omit<SearchCommentHit, 'kind'> & { quote: string | null }>();
  return results.map((item) => ({ ...item, kind: item.quote ? 'comment' : 'discussion' }));
}

export interface GraphNode {
  id: string;
  kind: 'article' | 'comment' | 'discussion' | 'keyword';
  label: string;
  pageId?: string;
  threadId?: string;
}

export interface GraphEdge {
  source: string;
  target: string;
  kind: 'references' | 'annotates' | 'tagged';
}

const GRAPH_PAGE_LIMIT = 200;
const GRAPH_THREAD_LIMIT = 300;
const GRAPH_EDGE_LIMIT = 2000;
const GRAPH_KEYWORD_LIMIT = 200;

/** A bounded, access-filtered workspace graph for article links, Obsidian citations, tags, and annotation threads. */
export async function graph(env: Env, u: User | null, wid: string): Promise<Response> {
  const user = requireUser(u);
  await requireWorkspace(env, user, wid);
  const projects = (await visibleProjects(env, user, wid)).map((p) => p.id);
  if (!projects.length) return json({ nodes: [], edges: [], truncated: false });

  const [pageRows, threadRows] = await Promise.all([
    env.DB.prepare(
      `SELECT p.id, p.project_id, p.title, p.graph_json,
              CASE WHEN p.graph_json = '' THEN COALESCE(f.body, '') ELSE '' END AS body
       FROM pages p LEFT JOIN pages_fts f ON f.rowid = p.rowid
       WHERE p.project_id IN (SELECT value FROM json_each(?1))
       ORDER BY p.updated_at DESC LIMIT ?2`
    ).bind(JSON.stringify(projects), GRAPH_PAGE_LIMIT + 1).all<{ id: string; project_id: string; title: string; graph_json: string; body: string }>(),
    env.DB.prepare(
      `SELECT c.id, c.page_id, c.quote, c.body, c.author_name, p.title AS page_title
       FROM comments c JOIN pages p ON p.id = c.page_id
       WHERE c.id = c.thread_id
         AND p.project_id IN (SELECT value FROM json_each(?1))
         AND (c.visibility = 'public' OR c.author_id = ?2 OR (c.visibility = 'mentioned' AND instr(c.visible_to_json, '"' || ?2 || '"') > 0))
       ORDER BY c.created_at DESC LIMIT ?3`
    ).bind(JSON.stringify(projects), user.id, GRAPH_THREAD_LIMIT + 1)
      .all<{ id: string; page_id: string; quote: string | null; body: string; author_name: string; page_title: string }>(),
  ]);
  const pages = pageRows.results.slice(0, GRAPH_PAGE_LIMIT);
  const threads = threadRows.results.slice(0, GRAPH_THREAD_LIMIT);
  const nodes: GraphNode[] = [];
  const edges: GraphEdge[] = [];
  const pageIds = new Set(pages.map((page) => page.id));
  const pageByTitle = new Map<string, string>();
  const pageByProjectTitle = new Map<string, string>();
  for (const page of pages) {
    const norm = normalizeCitationTitle(page.title || '');
    if (!norm) continue;
    if (!pageByTitle.has(norm)) pageByTitle.set(norm, page.id);
    const scoped = `${page.project_id}\0${norm}`;
    if (!pageByProjectTitle.has(scoped)) pageByProjectTitle.set(scoped, page.id);
  }
  const knownKeywords = new Set<string>();
  const edgeKeys = new Set<string>();
  let truncated = pageRows.results.length > GRAPH_PAGE_LIMIT || threadRows.results.length > GRAPH_THREAD_LIMIT;
  const addEdge = (source: string, target: string, kind: GraphEdge['kind']) => {
    if (source === target || edges.length >= GRAPH_EDGE_LIMIT) {
      if (edges.length >= GRAPH_EDGE_LIMIT) truncated = true;
      return;
    }
    const key = `${source}\0${target}\0${kind}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ source, target, kind });
  };
  const addTags = (source: string, tags: string[]) => {
    for (const label of tags) {
      const id = `keyword:${label}`;
      if (!knownKeywords.has(id)) {
        if (knownKeywords.size >= GRAPH_KEYWORD_LIMIT) {
          truncated = true;
          continue;
        }
        knownKeywords.add(id);
        nodes.push({ id, kind: 'keyword', label: `#${label}` });
      }
      addEdge(source, id, 'tagged');
    }
  };

  for (const page of pages) {
    nodes.push({ id: page.id, kind: 'article', label: page.title || 'Untitled' });
    const parsed = parseStoredGraph(page.graph_json, page.body);
    for (const target of parsed.links) {
      if (pageIds.has(target)) addEdge(page.id, target, 'references');
    }
    for (const cite of parsed.cites) {
      const target = pageByProjectTitle.get(`${page.project_id}\0${cite}`) ?? pageByTitle.get(cite) ?? (pageIds.has(cite) ? cite : undefined);
      if (target) addEdge(page.id, target, 'references');
    }
    const titleTags = extractTags(page.title || '');
    addTags(page.id, titleTags.length ? [...new Set([...parsed.tags, ...titleTags])] : parsed.tags);
  }
  for (const thread of threads) {
    const id = `thread:${thread.id}`;
    const kind = thread.quote ? 'comment' : 'discussion';
    const tags = extractTags(`${thread.quote ?? ''} ${thread.body}`);
    if (kind === 'comment' && !tags.length) continue;
    const passage = thread.quote ? `“${thread.quote.slice(0, 72)}”` : '';
    nodes.push({
      id,
      kind,
      label: passage || thread.body.slice(0, 96) || `${kind === 'comment' ? 'Note' : 'Discussion'} on ${thread.page_title || 'Untitled'}`,
      pageId: thread.page_id,
      threadId: thread.id,
    });
    if (pageIds.has(thread.page_id)) addEdge(thread.page_id, id, 'annotates');
    addTags(id, tags);
  }
  return json({ nodes, edges, truncated });
}

/** Lower-cases and drops accents one character at a time, so offsets still line up with the original. */
function fold(text: string): string {
  let out = '';
  for (const c of text) {
    const base = c.normalize('NFD')[0] ?? c;
    const lower = base.toLowerCase();
    out += lower.length === base.length ? lower : base;
  }
  return out;
}

export interface SearchMatch {
  /** Which occurrence of the search words this is, counting from 0, so the page can jump to it. */
  n: number;
  before: string;
  text: string;
  after: string;
}

/** Where the words occur in a page's text, with a little context: the first few per page. */
function findMatches(body: string, words: string[], limit = 4): SearchMatch[] {
  if (!words.length) return [];
  const folded = fold(body);
  if (folded.length !== body.length) return [];
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])(?:${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})[\\p{L}\\p{N}]*`, 'gu');
  const out: SearchMatch[] = [];
  let n = 0;
  for (const m of folded.matchAll(pattern)) {
    const start = m.index!;
    const end = start + m[0].length;
    if (out.length < limit) {
      const flat = (t: string) => t.replace(/\s*\n\s*/g, ' ⏎ ');
      out.push({
        n,
        before: flat(body.slice(Math.max(0, start - 45), start)),
        text: body.slice(start, end),
        after: flat(body.slice(end, Math.min(end + 90, folded.slice(end).search(pattern) > 0 ? end + folded.slice(end).search(pattern) : end + 90))),
      });
    }
    n++;
  }
  return out;
}

async function requireHistoryAccess(req: Request, env: Env, u: User | null, id: string) {
  const access = await requirePage(req, env, u, id, 'viewer');
  if (access.viaShare) throw new HttpError(403, 'history is only available to project members');
  return access;
}

/** How much this page's history takes up, and what the whole workspace has used of its storage limit. */
export async function historyUsage(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  await requireHistoryAccess(req, env, u, id);
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS versions, COALESCE(SUM(size), 0) AS bytes,
            COALESCE(SUM(kind = 'auto'), 0) AS auto_versions, COALESCE(SUM(CASE WHEN kind = 'auto' THEN size END), 0) AS auto_bytes
     FROM page_versions WHERE page_id = ?`
  )
    .bind(id)
    .first<{ versions: number; bytes: number; auto_versions: number; auto_bytes: number }>();
  const wid = await workspaceOfPage(env, id);
  const [usage, limits] = await Promise.all([workspaceUsage(env, wid), workspaceLimits(env, wid)]);
  return json({
    versions: row?.versions ?? 0,
    bytes: row?.bytes ?? 0,
    autoVersions: row?.auto_versions ?? 0,
    autoBytes: row?.auto_bytes ?? 0,
    workspaceBytes: usage.bytes,
    storageLimit: limits.storageLimit,
  });
}

/** Removes versions from the storage and the list. A few at a time: each is one request to the storage. */
async function dropVersions(env: Env, rows: { id: string; storage_key: string; storage_id: string | null }[]): Promise<void> {
  const storages = new Map<string, Awaited<ReturnType<typeof storageById>>>();
  for (const v of rows) {
    if (v.storage_id) {
      if (!storages.has(v.storage_id)) storages.set(v.storage_id, await storageById(env, v.storage_id));
      const storage = storages.get(v.storage_id);
      if (storage) await storageClient(env, storage).delete(v.storage_key).catch((err) => logError(env, 'storage', 'version cleanup failed', err));
    }
  }
  if (rows.length) await env.DB.batch(rows.map((v) => env.DB.prepare('DELETE FROM page_versions WHERE id = ?').bind(v.id)));
}

const CLEAR_STEP = 20;

/**
 * Frees the space history takes: `?scope=auto` removes the automatic versions (named ones stay), `?scope=all` removes
 * every version. Removes up to CLEAR_STEP per call and says how many are left, so the caller repeats until zero.
 */
export async function clearHistory(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  await requireHistoryAccess(req, env, u, id);
  await requirePage(req, env, u, id, 'editor');
  const scope = new URL(req.url).searchParams.get('scope') === 'all' ? 'all' : 'auto';
  const where = scope === 'all' ? 'page_id = ?1' : "page_id = ?1 AND kind = 'auto'";
  const { results } = await env.DB.prepare(`SELECT id, storage_key, storage_id, size FROM page_versions WHERE ${where} ORDER BY created_at LIMIT ${CLEAR_STEP}`)
    .bind(id)
    .all<{ id: string; storage_key: string; storage_id: string | null; size: number }>();
  await dropVersions(env, results);
  const left = await env.DB.prepare(`SELECT COUNT(*) AS n FROM page_versions WHERE ${where}`).bind(id).first<{ n: number }>();
  return json({ deleted: results.length, freed: results.reduce((n, v) => n + v.size, 0), remaining: left?.n ?? 0 });
}

/** Removes one version. */
export async function deleteVersion(req: Request, env: Env, u: User | null, id: string, vid: string): Promise<Response> {
  await requireHistoryAccess(req, env, u, id);
  await requirePage(req, env, u, id, 'editor');
  const row = await env.DB.prepare('SELECT id, storage_key, storage_id FROM page_versions WHERE id = ? AND page_id = ?').bind(vid, id).first<{ id: string; storage_key: string; storage_id: string | null }>();
  if (!row) throw new HttpError(404, 'no such version');
  await dropVersions(env, [row]);
  return noContent();
}

export async function listVersions(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  await requireHistoryAccess(req, env, u, id);
  const { results } = await env.DB.prepare(
    'SELECT id, kind, title, created_by_name, size, created_at FROM page_versions WHERE page_id = ? ORDER BY created_at DESC LIMIT 200'
  )
    .bind(id)
    .all();
  return json(results);
}

export async function saveVersion(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  const access = await requirePage(req, env, u, id, 'editor');
  if (access.viaShare) throw new HttpError(403, 'history is only available to project members');
  const user = requireUser(u);
  return tellRoom(env, id, '/snapshot', { by: user.name, userId: user.id });
}

export async function versionContent(req: Request, env: Env, u: User | null, id: string, vid: string): Promise<Response> {
  await requireHistoryAccess(req, env, u, id);
  const row = await env.DB.prepare('SELECT storage_key, storage_id FROM page_versions WHERE id = ? AND page_id = ?')
    .bind(vid, id)
    .first<{ storage_key: string; storage_id: string | null }>();
  if (!row) throw new HttpError(404, 'no such version');
  const storage = await storageById(env, row.storage_id);
  if (!storage) throw new HttpError(410, 'the storage holding this version was removed');
  const res = await storageClient(env, storage).get(row.storage_key);
  if (!res.ok) throw new HttpError(502, 'version not available from its storage');
  return new Response(res.body, {
    headers: {
      'content-type': 'application/octet-stream',
      'cache-control': 'private, max-age=31536000, immutable',
      'x-content-type-options': 'nosniff',
    },
  });
}

export async function restoreVersion(req: Request, env: Env, u: User | null, id: string, vid: string): Promise<Response> {
  const access = await requirePage(req, env, u, id, 'editor');
  if (access.viaShare) throw new HttpError(403, 'history is only available to project members');
  const user = requireUser(u);
  return tellRoom(env, id, '/restore', { versionId: vid, by: user.name, userId: user.id });
}

// ---------- comments ----------

/** Which of a page's comments one person may see, given the SQL for the page id and for their id. */
const visibleComments = (page: string, user: string) =>
  `c.page_id = ${page} AND (c.visibility = 'public' OR c.author_id = ${user} OR (c.visibility = 'mentioned' AND instr(c.visible_to_json, '"' || ${user} || '"') > 0))`;

export async function listComments(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  const access = await requirePage(req, env, u, id, 'viewer');
  // A published (view-only) link shows the page, not the team's discussion.
  if (access.viaShare && !atLeast(access.role, 'commenter')) throw new HttpError(403, 'comments are not shared through this link');
  const userId = u?.id ?? '';
  const { results } = await env.DB.prepare(
    `SELECT c.id, c.thread_id, c.author_id, c.author_name, u.avatar_at AS author_avatar_at, c.quote, c.quote_page, c.quote_rects, c.quote_pdf_url, c.quote_pdf_fingerprint, c.quote_color, c.quote_shape, c.quote_start, c.quote_end, c.body, c.created_at, c.edited_at, c.resolved_at, c.resolved_by_name, c.visibility, c.parent_id
     FROM comments c LEFT JOIN users u ON u.id = c.author_id
     WHERE ${visibleComments('?1', '?2')}
     ORDER BY c.created_at`
  )
    .bind(id, userId)
    .all<{ author_id: string | null; author_avatar_at: number | null } & Record<string, unknown>>();
  return json(results.map(({ author_avatar_at, ...c }) => ({ ...c, author_avatar: c.author_id ? avatarUrl(c.author_id, author_avatar_at) : '' })));
}

/** Active members who have access to the page's project, for mention matching. */
async function pageMembers(env: Env, pageId: string) {
  const { results } = await env.DB.prepare(
    `SELECT u.id, u.name, u.email, u.avatar_at
     FROM pages pg JOIN projects p ON p.id = pg.project_id
     JOIN workspace_members wm ON wm.workspace_id = p.workspace_id
     LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = wm.user_id
     JOIN users u ON u.id = wm.user_id
     WHERE pg.id = ? AND u.disabled = 0
       AND (wm.role IN ('owner', 'admin') OR p.default_role IS NOT NULL OR pm.role IS NOT NULL)
     ORDER BY u.name`
  )
    .bind(pageId)
    .all<{ id: string; name: string; email: string; avatar_at: number }>();
  return results;
}

const escapeMentionRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function mentionedIn(body: string, members: { id: string; name: string; email?: string }[]) {
  const ids = new Set<string>();
  let rest = body;
  for (const m of members) {
    if (!m.name || !m.email) continue;
    const exact = new RegExp(`@${escapeMentionRe(m.name)}\\s+\\(${escapeMentionRe(m.email)}\\)`, 'giu');
    const byEmail = new RegExp(`@${escapeMentionRe(m.email)}(?![\\p{L}\\p{N}._-])`, 'giu');
    if (exact.test(rest) || byEmail.test(rest)) {
      ids.add(m.id);
      rest = rest.replace(exact, ' ').replace(byEmail, ' ');
    }
  }
  for (const m of members) {
    if (!m.name) continue;
    if (new RegExp(`@${escapeMentionRe(m.name)}(?![\\p{L}\\p{N}_])`, 'iu').test(rest)) ids.add(m.id);
  }
  return [...ids];
}

async function notifyCommentMentions(
  env: Env,
  pageId: string,
  commentId: string,
  authorId: string,
  body: string,
  rawMentionIds?: unknown,
  cachedMembers?: { id: string; name: string; email: string }[]
) {
  const requestedIds = (Array.isArray(rawMentionIds) ? rawMentionIds : []).filter((x): x is string => typeof x === 'string' && x !== authorId);
  const members = cachedMembers ?? (await pageMembers(env, pageId));
  const mentionedFromText = mentionedIn(body, members).filter((id) => id !== authorId);
  const mentioned = [...new Set([...requestedIds, ...mentionedFromText])];
  if (!mentioned.length) return;
  const memberIds = new Set(members.map((m) => m.id));
  const { results: existing } = await env.DB.prepare('SELECT user_id FROM notifications WHERE comment_id = ?').bind(commentId).all<{ user_id: string }>();
  const already = new Set(existing.map((r) => r.user_id));
  const now = Date.now();
  const inserts = mentioned
    .filter((mentionedId) => memberIds.has(mentionedId) && !already.has(mentionedId))
    .map((mentionedId) => env.DB.prepare(
      'INSERT INTO notifications (id, user_id, comment_id, page_id, read_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)'
    ).bind(newId(), mentionedId, commentId, pageId, now));
  if (inserts.length) await env.DB.batch(inserts);
}

function canSeeThread(
  thread: { visibility: string; author_id: string | null; visible_to_json: string },
  userId: string
): boolean {
  if (thread.visibility === 'public') return true;
  if (thread.author_id === userId) return true;
  try {
    const ids = JSON.parse(thread.visible_to_json || '[]');
    return Array.isArray(ids) && ids.includes(userId);
  } catch {
    return false;
  }
}

/** A private thread is visible to the people mentioned in it and to everyone who posted in it. */
async function syncThreadVisibility(
  env: Env,
  pageId: string,
  threadId: string,
  extra: string[] = [],
  cachedMembers?: { id: string; name: string; email: string }[]
) {
  const { results } = await env.DB.prepare('SELECT author_id, body FROM comments WHERE thread_id = ?').bind(threadId).all<{ author_id: string; body: string }>();
  const members = cachedMembers ?? (await pageMembers(env, pageId));
  const ids = new Set<string>(extra.filter((x) => members.some((m) => m.id === x)));
  for (const row of results) {
    ids.add(row.author_id);
    for (const m of mentionedIn(row.body, members)) ids.add(m);
  }
  await env.DB.prepare('UPDATE comments SET visible_to_json = ? WHERE thread_id = ?').bind(JSON.stringify([...ids]), threadId).run();
}

export async function addComment(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  const user = requireUser(u);
  const access = await requirePage(req, env, user, id, 'commenter');
  const b = await readJson<{
    body?: string;
    quote?: string;
    quotePage?: number;
    quoteRects?: unknown;
    quotePdfUrl?: string;
    quotePdfFingerprint?: string;
    quoteColor?: string;
    quoteShape?: string;
    quoteStart?: number;
    quoteEnd?: number;
    threadId?: string;
    parentId?: string;
    mentionIds?: unknown;
    visibility?: unknown;
  }>(req);
  const quote = !b.threadId && typeof b.quote === 'string' && b.quote.trim() ? b.quote.trim().slice(0, 2000) : null;
  const body = quote
    ? (typeof b.body === 'string' ? b.body.trim().slice(0, 5000) : '')
    : str(b.body, 'comment', 5000);
  const commentId = newId();
  const commentWorkspace = await workspaceOfPage(env, id);
  await checkCommentLimit(env, commentWorkspace);
  let threadId: string = commentId;
  let parentId: string | null = null;
  let visibility: 'public' | 'mentioned' = b.visibility === 'mentioned' ? 'mentioned' : 'public';
  if (access.viaShare && visibility === 'mentioned') {
    throw new HttpError(403, 'mentioned-only comments are not available through share links');
  }
  let visibleTo: string[] = [];
  if (b.threadId) {
    const thread = await env.DB.prepare('SELECT id, author_id, visibility, visible_to_json FROM comments WHERE id = ? AND page_id = ? AND thread_id = id')
      .bind(b.threadId, id)
      .first<{ id: string; author_id: string | null; visibility: 'public' | 'mentioned'; visible_to_json: string }>();
    if (!thread || !canSeeThread(thread, user.id)) throw new HttpError(404, 'no such thread');
    threadId = b.threadId;
    if (typeof b.parentId === 'string' && b.parentId && b.parentId !== b.threadId) {
      const parent = await env.DB.prepare('SELECT id FROM comments WHERE id = ? AND thread_id = ?').bind(b.parentId, b.threadId).first();
      if (!parent) throw new HttpError(404, 'no such comment to reply to');
      parentId = b.parentId;
    }
    visibility = thread.visibility;
    visibleTo = JSON.parse(thread.visible_to_json || '[]');
  } else if (visibility === 'mentioned') {
    if (!Array.isArray(b.mentionIds)) throw new HttpError(400, 'mentioned-only comments need at least one mentioned member');
    visibleTo = b.mentionIds.filter((x): x is string => typeof x === 'string' && x !== user.id);
    if (visibleTo.length === 0) throw new HttpError(400, 'mentioned-only comments need at least one mentioned member');
  }
  const quotePage = !b.threadId && Number.isInteger(b.quotePage) && Number(b.quotePage) > 0 ? Number(b.quotePage) : null;
  const quoteRects = !b.threadId && Array.isArray(b.quoteRects)
    ? JSON.stringify(b.quoteRects
      .filter((r): r is number[] => Array.isArray(r) && r.length === 4 && r.every((n) => typeof n === 'number'))
      .map((r) => r.map((n) => Math.round(Math.min(1, Math.max(0, n)) * 10000) / 10000))
      .slice(0, 200))
    : null;
  const quotePdfUrl = !b.threadId && typeof b.quotePdfUrl === 'string' ? b.quotePdfUrl.slice(0, 2000) : null;
  const quotePdfFingerprint = !b.threadId && typeof b.quotePdfFingerprint === 'string'
    ? b.quotePdfFingerprint.trim().match(/^[a-zA-Z0-9:_-]{8,128}$/)?.[0] ?? null
    : null;
  const quoteColor = !b.threadId && typeof b.quoteColor === 'string'
    ? b.quoteColor.toLowerCase().match(/^(yellow|orange|red|pink|purple|blue|green)$/)?.[0] ?? null
    : null;
  const quoteShape = !b.threadId && typeof b.quoteShape === 'string'
    ? b.quoteShape.toLowerCase().match(/^(highlight|underline|strike|box)$/)?.[0] ?? null
    : null;
  const quoteStart = !b.threadId && Number.isInteger(b.quoteStart) && Number(b.quoteStart) >= 0 ? Number(b.quoteStart) : null;
  const quoteEnd = !b.threadId && Number.isInteger(b.quoteEnd) && Number(b.quoteEnd) >= 0 ? Number(b.quoteEnd) : null;
  const row = await env.DB.prepare(
    `INSERT INTO comments (id, page_id, thread_id, author_id, author_name, quote, quote_page, quote_rects, quote_pdf_url, quote_pdf_fingerprint, quote_color, quote_shape, quote_start, quote_end, body, visibility, visible_to_json, created_at, parent_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`
  )
    .bind(commentId, id, threadId, user.id, user.name, quote, quotePage, quoteRects, quotePdfUrl, quotePdfFingerprint, quoteColor, quoteShape, quoteStart, quoteEnd, body, visibility, JSON.stringify(visibleTo), Date.now(), parentId)
    .first();
  // Comments made at once could each fit the limit and together not: look again now this one is counted.
  if (await pastCommentLimit(env, commentWorkspace, commentId)) {
    await env.DB.prepare('DELETE FROM comments WHERE id = ?').bind(commentId).run();
    throw new HttpError(403, 'this workspace has reached its comment limit');
  }
  const members = !access.viaShare ? await pageMembers(env, id) : undefined;
  if (visibility === 'mentioned') {
    const extra = Array.isArray(b.mentionIds) ? b.mentionIds.filter((x): x is string => typeof x === 'string') : [];
    await syncThreadVisibility(env, id, threadId, [...extra, ...visibleTo], members);
  }
  if (!access.viaShare) {
    await notifyCommentMentions(env, id, commentId, user.id, body, b.mentionIds, members);
  }
  await tellRoom(env, id, '/notify', { type: 'comments', from: req.headers.get('x-tab-id') });
  inBackground(env, syncPageCommentsToStorage(env, id));
  return json(row ? { ...(row as Record<string, unknown>), author_avatar: user.avatar } : row, 201);
}

export async function listCommentMembers(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  const user = requireUser(u);
  const access = await requirePage(req, env, user, id, 'viewer');
  if (access.viaShare) throw new HttpError(403, 'members are only available to project members');
  const members = await pageMembers(env, id);
  return json(members.map(({ avatar_at, ...m }) => ({ ...m, avatar: avatarUrl(m.id, avatar_at) })), 200, { 'cache-control': 'no-store' });
}

const NOTIFICATIONS: Query = [
  `SELECT n.id, n.comment_id, n.page_id, n.read_at, n.created_at,
            c.thread_id, c.author_name, c.body, pg.title AS page_title,
            p.workspace_id
     FROM notifications n
     JOIN comments c ON c.id = n.comment_id
     JOIN pages pg ON pg.id = n.page_id
     JOIN projects p ON p.id = pg.project_id
     JOIN workspace_members wm ON wm.workspace_id = p.workspace_id AND wm.user_id = n.user_id
     LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = n.user_id
     WHERE n.user_id = $me AND p.trash = 0
       AND (wm.role IN ('owner', 'admin') OR p.default_role IS NOT NULL OR pm.role IS NOT NULL)
       AND (c.visibility = 'public' OR c.author_id = $me OR (c.visibility = 'mentioned' AND instr(c.visible_to_json, '"' || $me || '"') > 0))
     ORDER BY n.created_at DESC LIMIT 100`,
];

async function fetchNotifications(env: Env, user: User) {
  return (await statement(env, new Caller(user), NOTIFICATIONS).all()).results;
}

/** Mentions, messages and to-dos in one response, so the sidebar's poll is one request. */
export async function inbox(env: Env, caller: Caller): Promise<Response> {
  mustSignIn(caller);
  const [notifications] = await load(env, caller, [NOTIFICATIONS]);
  requireUser(caller.user);
  return json({ notifications });
}

export async function listNotifications(env: Env, u: User | null): Promise<Response> {
  const user = requireUser(u);
  return json(await fetchNotifications(env, user));
}

export async function markNotificationRead(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  const user = requireUser(u);
  const body = await readJson<{ read?: unknown }>(req);
  const read = body.read !== false;
  await env.DB.prepare('UPDATE notifications SET read_at = ? WHERE id = ? AND user_id = ?')
    .bind(read ? Date.now() : null, id, user.id).run();
  return noContent();
}

export async function listMessages(env: Env, u: User | null): Promise<Response> {
  const user = requireUser(u);
  const { results } = await env.DB.prepare(
    `SELECT m.id, m.sender_id, m.recipient_id, m.body, m.read_at, m.created_at,
            s.name AS sender_name, r.name AS recipient_name
     FROM private_messages m
     JOIN users s ON s.id = m.sender_id
     JOIN users r ON r.id = m.recipient_id
     WHERE m.sender_id = ? OR m.recipient_id = ?
     ORDER BY m.created_at DESC LIMIT 100`
  ).bind(user.id, user.id).all();
  return json(results);
}

export async function sendMessage(req: Request, env: Env, u: User | null): Promise<Response> {
  const user = requireUser(u);
  const b = await readJson<{ recipientId?: unknown; body?: unknown }>(req);
  const recipientId = str(b.recipientId, 'recipient', 100);
  const body = str(b.body, 'message', 5000);
  if (recipientId === user.id) throw new HttpError(400, 'you cannot message yourself');
  const recipient = await env.DB.prepare(
    `SELECT u.id FROM users u
     WHERE u.id = ? AND u.disabled = 0
       AND EXISTS (
         SELECT 1 FROM workspace_members mine
         JOIN workspace_members theirs ON theirs.workspace_id = mine.workspace_id
         WHERE mine.user_id = ? AND theirs.user_id = u.id
       )`
  ).bind(recipientId, user.id).first();
  if (!recipient) throw new HttpError(404, 'no such recipient');
  const row = await env.DB.prepare(
    `INSERT INTO private_messages (id, sender_id, recipient_id, body, created_at)
     VALUES (?, ?, ?, ?, ?) RETURNING *`
  ).bind(newId(), user.id, recipientId, body, Date.now()).first();
  return json(row, 201);
}

export async function markMessageRead(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  const user = requireUser(u);
  const b = await readJson<{ read?: unknown }>(req);
  await env.DB.prepare('UPDATE private_messages SET read_at = ? WHERE id = ? AND recipient_id = ?')
    .bind(b.read === false ? null : Date.now(), id, user.id).run();
  return noContent();
}

export async function listTodos(env: Env, u: User | null): Promise<Response> {
  const user = requireUser(u);
  const { results } = await env.DB.prepare(
    'SELECT id, title, source_type, source_id, references_json, completed_at, created_at FROM todos WHERE user_id = ? ORDER BY completed_at IS NOT NULL, created_at DESC LIMIT 100'
  ).bind(user.id).all();
  return json(results.map((todo) => ({ ...todo, references: parseReferences(todo.references_json) })));
}

export async function addTodo(req: Request, env: Env, u: User | null): Promise<Response> {
  const user = requireUser(u);
  const b = await readJson<{ title?: unknown; sourceType?: unknown; sourceId?: unknown; references?: unknown }>(req);
  const title = str(b.title, 'title', 500);
  const references = parseReferences(b.references);
  const row = await env.DB.prepare(
    'INSERT INTO todos (id, user_id, title, source_type, source_id, references_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING *'
  ).bind(newId(), user.id, title, typeof b.sourceType === 'string' ? b.sourceType : null, typeof b.sourceId === 'string' ? b.sourceId : null, JSON.stringify(references), Date.now()).first<Record<string, unknown>>();
  return json(row ? { ...row, references } : row, 201);
}

type TodoReference = { type: 'comment' | 'url'; id?: string; url?: string; label?: string };
function parseReferences(value: unknown): TodoReference[] {
  const parsed = typeof value === 'string' ? JSON.parse(value || '[]') : value;
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((item): item is TodoReference => item && (item.type === 'comment' || item.type === 'url') && (!item.id || typeof item.id === 'string') && (!item.url || typeof item.url === 'string'));
}

export async function updateTodo(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  const user = requireUser(u);
  const b = await readJson<{ completed?: unknown }>(req);
  await env.DB.prepare('UPDATE todos SET completed_at = ? WHERE id = ? AND user_id = ?')
    .bind(b.completed ? Date.now() : null, id, user.id).run();
  return noContent();
}

async function loadComment(env: Env, cid: string) {
  const c = await env.DB.prepare('SELECT id, page_id, thread_id, author_id, visibility, visible_to_json FROM comments WHERE id = ?')
    .bind(cid)
    .first<{ id: string; page_id: string; thread_id: string; author_id: string | null; visibility: string; visible_to_json: string }>();
  if (!c) throw new HttpError(404, 'no such comment');
  return c;
}

/** Edit your own comment's text, or resolve/reopen a thread (commenters and up). */
export async function updateComment(req: Request, env: Env, u: User | null, cid: string): Promise<Response> {
  const user = requireUser(u);
  const c = await loadComment(env, cid);
  const { role, viaShare } = await requirePage(req, env, user, c.page_id, 'commenter');
  const threadRoot = c.thread_id === c.id
    ? c
    : await env.DB.prepare('SELECT id, page_id, thread_id, author_id, visibility, visible_to_json FROM comments WHERE id = ?')
        .bind(c.thread_id)
        .first<{ id: string; page_id: string; thread_id: string; author_id: string | null; visibility: string; visible_to_json: string }>();
  if (!threadRoot || (!canSeeThread(threadRoot, user.id) && !atLeast(role, 'admin'))) {
    throw new HttpError(404, 'no such comment');
  }
  const b = await readJson<{ body?: string; resolved?: boolean; visibility?: unknown; mentionIds?: unknown; quoteColor?: unknown; quoteShape?: unknown; quoteStart?: number; quoteEnd?: number; quote?: string }>(req);
  const extraMentions = Array.isArray(b.mentionIds) ? b.mentionIds.filter((x): x is string => typeof x === 'string') : [];
  let cachedMembers: { id: string; name: string; email: string }[] | undefined;
  const stmts: D1PreparedStatement[] = [];
  if (b.body !== undefined) {
    if (c.author_id !== user.id) throw new HttpError(403, 'you can only edit your own comments');
    const nextBody = str(b.body, 'comment', 5000);
    stmts.push(env.DB.prepare('UPDATE comments SET body = ?, edited_at = ? WHERE id = ?').bind(nextBody, Date.now(), cid));
    const effectiveVisibility = b.visibility !== undefined && c.thread_id === c.id ? b.visibility : threadRoot.visibility;
    if (!viaShare) cachedMembers = await pageMembers(env, c.page_id);
    if (effectiveVisibility === 'mentioned') {
      await stmts.pop()?.run(); // Persist edited body before recomputing mentions across thread comments.
      if (!cachedMembers) cachedMembers = await pageMembers(env, c.page_id);
      await syncThreadVisibility(env, c.page_id, c.thread_id, extraMentions, cachedMembers);
    }
    if (!viaShare) await notifyCommentMentions(env, c.page_id, cid, user.id, nextBody, b.mentionIds, cachedMembers);
  }
  if (b.resolved !== undefined) {
    stmts.push(
      env.DB.prepare('UPDATE comments SET resolved_at = ?, resolved_by_name = ? WHERE id = ?')
        .bind(b.resolved ? Date.now() : null, b.resolved ? user.name : null, c.thread_id)
    );
  }
  if (b.quoteStart !== undefined && b.quoteEnd !== undefined) {
    // Highlight positions follow the document's text, which only people who can edit it change.
    if (!atLeast(role, 'editor')) throw new HttpError(403, 'only editors move highlights');
    const qStart = Number.isInteger(b.quoteStart) && Number(b.quoteStart) >= 0 ? Number(b.quoteStart) : null;
    const qEnd = Number.isInteger(b.quoteEnd) && Number(b.quoteEnd) >= 0 ? Number(b.quoteEnd) : null;
    if (typeof b.quote === 'string') {
      stmts.push(env.DB.prepare('UPDATE comments SET quote_start = ?, quote_end = ?, quote = ? WHERE id = ?').bind(qStart, qEnd, b.quote.slice(0, 500), cid));
    } else {
      stmts.push(env.DB.prepare('UPDATE comments SET quote_start = ?, quote_end = ? WHERE id = ?').bind(qStart, qEnd, cid));
    }
  }
  if (b.quoteColor !== undefined || b.quoteShape !== undefined) {
    if (c.thread_id !== c.id) throw new HttpError(400, 'the highlight style is set on the first comment of a thread');
    if (c.author_id !== user.id && !atLeast(role, 'admin')) throw new HttpError(403, 'you can only restyle your own highlights');
    const color = typeof b.quoteColor === 'string' ? b.quoteColor.toLowerCase().match(/^(yellow|orange|red|pink|purple|blue|green)$/)?.[0] : undefined;
    const shape = typeof b.quoteShape === 'string' ? b.quoteShape.toLowerCase().match(/^(highlight|underline|strike|box)$/)?.[0] : undefined;
    if (b.quoteColor !== undefined && !color) throw new HttpError(400, 'invalid highlight color');
    if (b.quoteShape !== undefined && !shape) throw new HttpError(400, 'invalid highlight shape');
    if (color && shape) {
      stmts.push(env.DB.prepare('UPDATE comments SET quote_color = ?, quote_shape = ? WHERE id = ?').bind(color, shape, cid));
    } else if (color) {
      stmts.push(env.DB.prepare('UPDATE comments SET quote_color = ? WHERE id = ?').bind(color, cid));
    } else if (shape) {
      stmts.push(env.DB.prepare('UPDATE comments SET quote_shape = ? WHERE id = ?').bind(shape, cid));
    }
  }
  if (b.visibility !== undefined) {
    if (c.thread_id !== c.id) throw new HttpError(400, 'visibility is set on the whole thread');
    if (viaShare) throw new HttpError(403, 'mentioned-only comments are not available through share links');
    if (c.author_id !== user.id && !atLeast(role, 'admin')) {
      throw new HttpError(403, 'you can only change visibility of your own comments');
    }
    if (b.visibility !== 'public' && b.visibility !== 'mentioned') throw new HttpError(400, 'invalid comment visibility');
    stmts.push(env.DB.prepare('UPDATE comments SET visibility = ?, visible_to_json = ? WHERE thread_id = ?').bind(b.visibility, '[]', c.thread_id));
  }
  if (stmts.length) await env.DB.batch(stmts);
  if (b.visibility === 'mentioned') {
    await syncThreadVisibility(env, c.page_id, c.thread_id, extraMentions, cachedMembers);
  }
  // Moving a highlight with the text changes nothing anyone else needs to reload.
  const anchorOnly = Object.keys(b).every((k) => k === 'quoteStart' || k === 'quoteEnd' || k === 'quote');
  if (!anchorOnly) await tellRoom(env, c.page_id, '/notify', { type: 'comments', from: req.headers.get('x-tab-id') });
  inBackground(env, syncPageCommentsToStorage(env, c.page_id));
  return noContent();
}

/**
 * The page as it is now, as Yjs bytes, for readers who don't open a live connection (guests on a share link).
 * Anyone who can view the page may fetch it; it is the same content the live connection would have sent.
 */
export async function pageSnapshot(req: Request, env: Env, caller: Caller, id: string): Promise<Response> {
  const [rows] = await load(env, caller, [accessQuery(id)]);
  const access = await requireLoadedPage(req, env, caller.user, id, rows!, 'viewer');
  const versionParam = new URL(req.url).searchParams.get('v');
  const etag = `W/"snap-${id}-${access.page.updated_at}"`;
  if (req.headers.get('if-none-match') === etag) {
    return new Response(null, {
      status: 304,
      headers: { etag, 'cache-control': 'private, no-cache', 'x-content-type-options': 'nosniff' },
    });
  }
  const immutable = versionParam !== null && versionParam === String(access.page.updated_at);
  return new Response(await exportRoom(env, id, access.cold), {
    headers: {
      'content-type': 'application/octet-stream',
      etag,
      'cache-control': immutable ? 'private, max-age=31536000, immutable' : 'private, no-cache',
      'x-content-type-options': 'nosniff',
    },
  });
}

/**
 * Saves where several highlights now sit after an edit, in one request. Quiet on purpose: no live
 * notice (nobody needs to reload because a highlight moved with its text), and rows that already hold
 * these positions are not written.
 */
export async function updateAnchors(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  const user = requireUser(u);
  await requirePage(req, env, user, id, 'editor');
  const b = await readJson<{ anchors?: { id?: unknown; start?: unknown; end?: unknown; quote?: unknown }[] }>(req);
  const list = Array.isArray(b.anchors) ? b.anchors.slice(0, 40) : [];
  const stmts = [];
  for (const a of list) {
    if (typeof a.id !== 'string' || !Number.isInteger(a.start) || !Number.isInteger(a.end)) continue;
    const start = Number(a.start);
    const end = Number(a.end);
    if (start < 0 || end < start) continue;
    const quote = typeof a.quote === 'string' ? a.quote.slice(0, 500) : null;
    stmts.push(
      env.DB.prepare(
        `UPDATE comments SET quote_start = ?1, quote_end = ?2, quote = COALESCE(?3, quote)
         WHERE id = ?4 AND page_id = ?5 AND thread_id = id
           AND (quote_start IS NOT ?1 OR quote_end IS NOT ?2 OR (?3 IS NOT NULL AND quote IS NOT ?3))`
      ).bind(start, end, quote, a.id, id)
    );
  }
  if (stmts.length) await env.DB.batch(stmts);
  return noContent();
}

/** Authors delete their own comments; project admins delete any. Deleting a thread's first comment deletes the thread. */
export async function deleteComment(req: Request, env: Env, u: User | null, cid: string): Promise<Response> {
  const user = requireUser(u);
  const c = await loadComment(env, cid);
  const { role } = await requirePage(req, env, user, c.page_id, 'commenter');
  if (c.author_id !== user.id && !atLeast(role, 'admin')) throw new HttpError(403, 'you can only delete your own comments');
  if (c.thread_id === c.id) await env.DB.prepare('DELETE FROM comments WHERE thread_id = ?').bind(cid).run();
  else {
    // a reply goes together with the replies to it
    await env.DB.prepare(
      `WITH RECURSIVE d(id) AS (SELECT ? UNION SELECT c.id FROM comments c JOIN d ON c.parent_id = d.id)
       DELETE FROM comments WHERE id IN (SELECT id FROM d)`
    ).bind(cid).run();
  }
  await tellRoom(env, c.page_id, '/notify', { type: 'comments', from: req.headers.get('x-tab-id') });
  inBackground(env, syncPageCommentsToStorage(env, c.page_id));
  return noContent();
}

// ---------- share links ----------

const SHARE_ROLES: Role[] = ['viewer', 'commenter', 'editor'];
const SHARE_PAGE_ROLES = new Set<string>(['none', 'viewer', 'commenter', 'editor']);

interface ShareRow {
  token: string;
  scope_type: ShareScopeType;
  page_id: string | null;
  project_id: string | null;
  workspace_id: string | null;
  role: Role;
  include_subpages: number;
  expires_at: number | null;
  created_at: number;
  created_by_name?: string | null;
}

async function assertScopeManageAccess(
  env: Env,
  user: User,
  scopeType: ShareScopeType,
  scopeId: string,
  neededProjectRole: Role,
  req?: Request
): Promise<void> {
  if (scopeType === 'page') {
    const access = req
      ? await requirePage(req, env, user, scopeId, 'editor')
      : await env.DB.prepare('SELECT project_id FROM pages WHERE id = ?').bind(scopeId).first<{ project_id: string }>().then((pg) => {
          if (!pg) throw new HttpError(404, 'no such page');
          return { viaShare: false, page: { project_id: pg.project_id } };
        });
    if (access.viaShare) throw new HttpError(403, 'share links cannot manage shares');
    await requireProject(env, user, access.page.project_id, neededProjectRole);
    return;
  }
  if (scopeType === 'project') {
    await requireProject(env, user, scopeId, neededProjectRole);
    return;
  }
  await requireWorkspace(env, user, scopeId, true);
}

/** Updates a document's own shared-link permission override ('inherit'/null, 'none', 'viewer', 'commenter', or 'editor'). */
export async function setPageShareRole(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  const user = requireUser(u);
  const access = await requirePage(req, env, user, id, 'editor');
  if (access.viaShare) throw new HttpError(403, 'share links cannot change document share permissions');
  const b = await readJson<{ role?: string | null }>(req);
  const nextRole: 'none' | Role | null =
    b.role === null || b.role === undefined || b.role === 'inherit'
      ? null
      : typeof b.role === 'string' && SHARE_PAGE_ROLES.has(b.role)
        ? (b.role as 'none' | Role)
        : (() => {
            throw new HttpError(400, 'invalid document share permission');
          })();
  const existing = await env.DB.prepare('SELECT share_role FROM pages WHERE id = ?').bind(id).first<{ share_role: 'none' | Role | null }>();
  const needsAdmin = nextRole === 'editor' || existing?.share_role === 'editor';
  await requireProject(env, user, access.page.project_id, needsAdmin ? 'admin' : 'editor');
  await env.DB.prepare('UPDATE pages SET share_role = ? WHERE id = ?').bind(nextRole, id).run();
  return json({ id, share_role: nextRole });
}

export async function listShares(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  const user = requireUser(u);
  const access = await requirePage(req, env, user, id, 'editor');
  if (access.viaShare) throw new HttpError(403, 'share links are only visible to project editors');
  const { results } = await env.DB.prepare(
    `SELECT s.token, s.scope_type, s.page_id, s.project_id, s.workspace_id, s.role, s.include_subpages, s.expires_at, s.created_at, u.name AS created_by_name
     FROM page_shares s LEFT JOIN users u ON u.id = s.created_by WHERE s.scope_type = 'page' AND s.page_id = ? ORDER BY s.created_at DESC`
  ).bind(id).all<ShareRow>();
  return json(results);
}

export async function listProjectShares(env: Env, u: User | null, projectId: string): Promise<Response> {
  const user = requireUser(u);
  await requireProject(env, user, projectId, 'editor');
  const { results } = await env.DB.prepare(
    `SELECT s.token, s.scope_type, s.page_id, s.project_id, s.workspace_id, s.role, s.include_subpages, s.expires_at, s.created_at, u.name AS created_by_name
     FROM page_shares s LEFT JOIN users u ON u.id = s.created_by WHERE s.scope_type = 'project' AND s.project_id = ? ORDER BY s.created_at DESC`
  ).bind(projectId).all<ShareRow>();
  return json(results);
}

export async function listWorkspaceShares(env: Env, u: User | null, workspaceId: string): Promise<Response> {
  const user = requireUser(u);
  await requireWorkspace(env, user, workspaceId, true);
  const { results } = await env.DB.prepare(
    `SELECT s.token, s.scope_type, s.page_id, s.project_id, s.workspace_id, s.role, s.include_subpages, s.expires_at, s.created_at, u.name AS created_by_name
     FROM page_shares s LEFT JOIN users u ON u.id = s.created_by WHERE s.scope_type = 'workspace' AND s.workspace_id = ? ORDER BY s.created_at DESC`
  ).bind(workspaceId).all<ShareRow>();
  return json(results);
}

/** Editors share for viewing or commenting; edit links need admin access. */
export async function createShare(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  return createScopedShare(req, env, u, 'page', id);
}

export async function createScopedShare(
  req: Request,
  env: Env,
  u: User | null,
  scopeType: ShareScopeType,
  scopeId: string
): Promise<Response> {
  const user = requireUser(u);
  const b = await readJson<{ role?: string; includeSubpages?: boolean; expiresInDays?: number | null }>(req);
  const role = isRole(b.role) && SHARE_ROLES.includes(b.role) ? b.role : 'viewer';
  await assertScopeManageAccess(env, user, scopeType, scopeId, role === 'editor' ? 'admin' : 'editor', scopeType === 'page' ? req : undefined);
  const days = Number(b.expiresInDays);
  const expiresAt = days > 0 ? Date.now() + Math.min(days, 3650) * 86_400_000 : null;
  const token = randomToken(24);
  const includeSubpages = scopeType === 'page' ? (b.includeSubpages === false ? 0 : 1) : 1;
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO page_shares (token, scope_type, page_id, project_id, workspace_id, role, include_subpages, expires_at, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      token,
      scopeType,
      scopeType === 'page' ? scopeId : null,
      scopeType === 'project' ? scopeId : null,
      scopeType === 'workspace' ? scopeId : null,
      role,
      includeSubpages,
      expiresAt,
      user.id,
      now
    )
    .run();
  return json(
    {
      token,
      scope_type: scopeType,
      page_id: scopeType === 'page' ? scopeId : null,
      project_id: scopeType === 'project' ? scopeId : null,
      workspace_id: scopeType === 'workspace' ? scopeId : null,
      role,
      include_subpages: includeSubpages,
      expires_at: expiresAt,
    },
    201
  );
}

export async function updateShare(req: Request, env: Env, u: User | null, token: string): Promise<Response> {
  const user = requireUser(u);
  const share = await env.DB.prepare(
    'SELECT token, scope_type, page_id, project_id, workspace_id, role, include_subpages, expires_at, created_at FROM page_shares WHERE token = ?'
  )
    .bind(token)
    .first<ShareRow>();
  if (!share) throw new HttpError(404, 'no such link');
  const scopeId = share.scope_type === 'page' ? share.page_id! : share.scope_type === 'project' ? share.project_id! : share.workspace_id!;
  const b = await readJson<{ role?: string; includeSubpages?: boolean; expiresInDays?: number | null }>(req);
  const nextRole = b.role !== undefined ? (isRole(b.role) && SHARE_ROLES.includes(b.role) ? b.role : share.role) : share.role;
  const needsAdmin = nextRole === 'editor' || share.role === 'editor';
  await assertScopeManageAccess(env, user, share.scope_type, scopeId, needsAdmin ? 'admin' : 'editor');

  const nextIncludeSubpages = share.scope_type === 'page' && b.includeSubpages !== undefined ? (b.includeSubpages ? 1 : 0) : share.include_subpages;
  let nextExpiresAt = share.expires_at;
  if (b.expiresInDays !== undefined) {
    const days = Number(b.expiresInDays);
    nextExpiresAt = b.expiresInDays === null ? null : days > 0 ? Date.now() + Math.min(days, 3650) * 86_400_000 : null;
  }
  await env.DB.prepare('UPDATE page_shares SET role = ?, include_subpages = ?, expires_at = ? WHERE token = ?')
    .bind(nextRole, nextIncludeSubpages, nextExpiresAt, token)
    .run();
  return json({ ...share, role: nextRole, include_subpages: nextIncludeSubpages, expires_at: nextExpiresAt });
}

export async function deleteShare(req: Request, env: Env, u: User | null, token: string): Promise<Response> {
  const user = requireUser(u);
  const share = await env.DB.prepare('SELECT scope_type, page_id, project_id, workspace_id, role FROM page_shares WHERE token = ?')
    .bind(token)
    .first<ShareRow>();
  if (!share) throw new HttpError(404, 'no such link');
  const scopeId = share.scope_type === 'page' ? share.page_id! : share.scope_type === 'project' ? share.project_id! : share.workspace_id!;
  await assertScopeManageAccess(env, user, share.scope_type, scopeId, share.role === 'editor' ? 'admin' : 'editor', share.scope_type === 'page' ? req : undefined);
  await env.DB.prepare('DELETE FROM page_shares WHERE token = ?').bind(token).run();
  return noContent();
}

/**
 * Opens a share link: remembers the token in a cookie (so page data, images
 * and live sync all carry it) and returns the scoped tree with effective document permissions.
 */
export async function openShare(env: Env, u: User | null, token: string): Promise<Response> {
  const { expiresAt, ...tree } = await sharedPages(env, u, token);
  const maxAge = expiresAt ? Math.floor((expiresAt - Date.now()) / 1000) : 30 * 86_400;
  return json(tree, 200, { 'set-cookie': cookie(SHARE_COOKIE, token, maxAge) });
}

export type SharedTree = Awaited<ReturnType<typeof sharedPages>>;

/** What a share link covers, as `u` may see it: 404 once the link is gone. */
export async function sharedPages(env: Env, u: User | null, token: string) {
  const share = await env.DB.prepare(
    'SELECT token, scope_type, page_id, project_id, workspace_id, role, include_subpages, expires_at FROM page_shares WHERE token = ? AND (expires_at IS NULL OR expires_at > ?)'
  )
    .bind(token, Date.now())
    .first<ShareRow>();
  if (!share) throw new HttpError(404, 'this link has expired or was removed');

  type SharedPageRow = {
    id: string;
    project_id: string;
    parent_id: string | null;
    title: string;
    icon: string;
    position: number;
    share_role: 'none' | Role | null;
    link_page_id: string | null;
    updated_at: number;
  };
  let scopeName = '';
  let workspaceStyle = parseWorkspaceStyle(null);
  let projects: { id: string; name: string }[] = [];
  let rawPages: SharedPageRow[] = [];

  if (share.scope_type === 'page') {
    const info = await env.DB.prepare(
      'SELECT pr.workspace_id, w.style_json, pg.title FROM pages pg JOIN projects pr ON pr.id = pg.project_id JOIN workspaces w ON w.id = pr.workspace_id WHERE pg.id = ? AND pr.trash = 0'
    )
      .bind(share.page_id)
      .first<{ workspace_id: string; style_json: string; title: string }>();
    if (!info) throw new HttpError(404, 'this link was removed');
    scopeName = info.title || 'Untitled';
    workspaceStyle = parseWorkspaceStyle(info.style_json);
    rawPages = share.include_subpages
      ? (
          await env.DB.prepare(
            `WITH RECURSIVE sub(id) AS (SELECT ? UNION ALL SELECT p.id FROM pages p JOIN sub ON p.parent_id = sub.id)
             SELECT ${PAGE_COLS} FROM pages WHERE id IN (SELECT id FROM sub) ORDER BY position`
          )
            .bind(share.page_id)
            .all<SharedPageRow>()
        ).results
      : (await env.DB.prepare(`SELECT ${PAGE_COLS} FROM pages WHERE id = ?`).bind(share.page_id).all<SharedPageRow>()).results;
  } else if (share.scope_type === 'project') {
    const proj = await env.DB.prepare(
      'SELECT p.id, p.name, w.style_json FROM projects p JOIN workspaces w ON w.id = p.workspace_id WHERE p.id = ?'
    )
      .bind(share.project_id)
      .first<{ id: string; name: string; style_json: string }>();
    if (!proj) throw new HttpError(404, 'this link was removed');
    scopeName = proj.name;
    workspaceStyle = parseWorkspaceStyle(proj.style_json);
    projects = [{ id: proj.id, name: proj.name }];
    rawPages = (
      await env.DB.prepare(`SELECT ${PAGE_COLS} FROM pages WHERE project_id = ? ORDER BY position`).bind(proj.id).all<SharedPageRow>()
    ).results;
  } else {
    const wsRow = await env.DB.prepare('SELECT id, name, style_json FROM workspaces WHERE id = ?')
      .bind(share.workspace_id)
      .first<{ id: string; name: string; style_json: string }>();
    if (!wsRow) throw new HttpError(404, 'this link was removed');
    scopeName = wsRow.name;
    workspaceStyle = parseWorkspaceStyle(wsRow.style_json);
    projects = (
      await env.DB.prepare('SELECT id, name FROM projects WHERE workspace_id = ? AND trash = 0 ORDER BY created_at').bind(wsRow.id).all<{ id: string; name: string }>()
    ).results;
    rawPages = (
      await env.DB.prepare(
        'SELECT p.id, p.project_id, p.parent_id, p.title, p.icon, p.position, p.share_role, p.link_page_id, p.updated_at FROM pages p JOIN projects pr ON pr.id = p.project_id WHERE pr.workspace_id = ? AND pr.trash = 0 ORDER BY p.position'
      )
        .bind(wsRow.id)
        .all<SharedPageRow>()
    ).results;
  }

  const byId = new Map(rawPages.map((p) => [p.id, p]));
  const effectiveFor = (p: SharedPageRow): 'none' | Role => {
    let cur: SharedPageRow | undefined = p;
    for (let depth = 0; cur && depth < 64; depth++) {
      if (cur.share_role) return cur.share_role;
      if (share.scope_type === 'page' && cur.id === share.page_id) break;
      cur = cur.parent_id ? byId.get(cur.parent_id) : undefined;
    }
    return share.role;
  };

  const allowedPages = rawPages
    .map((p) => ({ ...p, shareRole: effectiveFor(p) }))
    .filter((p): p is SharedPageRow & { shareRole: Role } => p.shareRole !== 'none');
  const hasInteractiveRole =
    atLeast(share.role, 'commenter') || allowedPages.some((p) => p.shareRole === 'commenter' || p.shareRole === 'editor');
  const visiblePages = allowedPages.map((p) => ({ ...p, shareRole: (u ? p.shareRole : 'viewer') as Role }));

  const visibleSet = new Set(visiblePages.map((p) => p.id));
  const rootPageId =
    share.scope_type === 'page'
      ? visibleSet.has(share.page_id!)
        ? share.page_id!
        : visiblePages[0]?.id ?? null
      : (visiblePages.find((p) => !p.parent_id || !visibleSet.has(p.parent_id)) ?? visiblePages[0])?.id ?? null;

  return {
    expiresAt: share.expires_at,
    scopeType: share.scope_type,
    scopeName,
    rootPageId,
    linkRole: share.role,
    role: u ? share.role : 'viewer',
    signedIn: !!u,
    hasInteractiveRole,
    workspaceStyle,
    projects,
    pages: visiblePages,
  };
}

/** Lists PDF (and optionally HTML) note groups across a workspace's visible pages so readers can resume sessions. */
export async function listWorkspacePdfNotes(env: Env, u: User | null, wid: string, reqUrl?: URL): Promise<Response> {
  const user = requireUser(u);
  await requireWorkspace(env, user, wid);
  const projects = await visibleProjects(env, user, wid);
  if (!projects.length) return json([]);
  const includeHtml = reqUrl?.searchParams.get('includeHtml') === '1';
  const projectMap = new Map(projects.map((p) => [p.id, p.name]));
  const projectIdsJson = JSON.stringify(projects.map((p) => p.id));
  const anchorWhere = includeHtml
    ? '(c.quote_page IS NOT NULL OR (c.quote_page IS NULL AND c.quote_start IS NOT NULL AND c.quote_end IS NOT NULL))'
    : 'c.quote_page IS NOT NULL';

  const extractFileId = (raw: string | null) =>
    raw ? (/\/api\/files\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i.exec(raw)?.[1]?.toLowerCase() ?? null) : null;

  const [{ results: rows }, { results: wsFiles }, { results: scrapedClips }] = await Promise.all([
    env.DB.prepare(
      `SELECT c.page_id, p.title AS page_title, p.project_id, c.quote_pdf_url, c.quote_pdf_fingerprint,
              c.quote_page, c.quote, c.body, c.resolved_at, c.created_at, COALESCE(c.edited_at, c.created_at) AS activity_at
       FROM comments c
       JOIN pages p ON p.id = c.page_id
       WHERE c.id = c.thread_id
         AND p.project_id IN (SELECT value FROM json_each(?1))
         AND ${anchorWhere}
         AND (c.quote_pdf_url IS NOT NULL OR c.quote_pdf_fingerprint IS NOT NULL)
         AND (c.visibility = 'public' OR c.author_id = ?2 OR (c.visibility = 'mentioned' AND instr(c.visible_to_json, '"' || ?2 || '"') > 0))
       ORDER BY activity_at DESC
       LIMIT 1000`
    )
      .bind(projectIdsJson, user.id)
      .all<{
        page_id: string;
        page_title: string;
        project_id: string;
        quote_pdf_url: string | null;
        quote_pdf_fingerprint: string | null;
        quote_page: number | null;
        quote: string | null;
        body: string;
        resolved_at: number | null;
        created_at: number;
        activity_at: number;
      }>(),
    env.DB.prepare(
      includeHtml
        ? "SELECT id, name, mime FROM files WHERE workspace_id = ? AND (mime = ? OR mime LIKE 'text/html%' OR lower(name) LIKE ? OR lower(name) LIKE '%.html' OR lower(name) LIKE '%.htm')"
        : 'SELECT id, name, mime FROM files WHERE workspace_id = ? AND (mime = ? OR lower(name) LIKE ?)'
    )
      .bind(wid, 'application/pdf', '%.pdf')
      .all<{ id: string; name: string; mime: string }>(),
    includeHtml
      ? env.DB.prepare("SELECT page_id, file_url, url FROM web_clips WHERE workspace_id = ? AND kind = 'html'")
          .bind(wid)
          .all<{ page_id: string; file_url: string; url: string }>()
      : Promise.resolve({ results: [] as { page_id: string; file_url: string; url: string }[] }),
  ]);

  const fileNames = new Map(wsFiles.map((f) => [f.id.toLowerCase(), f.name]));
  const htmlFileIds = new Set(
    wsFiles
      .filter((f) => f.mime.toLowerCase().startsWith('text/html') || /\.html?$/i.test(f.name))
      .map((f) => f.id.toLowerCase())
  );
  const scrapedFileIds = new Set<string>();
  const scrapedUrls = new Set<string>();
  for (const sc of scrapedClips) {
    if (sc.file_url) {
      scrapedUrls.add(sc.file_url);
      const fid = extractFileId(sc.file_url);
      if (fid) scrapedFileIds.add(fid);
    }
    if (sc.url) scrapedUrls.add(sc.url);
  }

  const groups = new Map<
    string,
    {
      kind: 'pdf' | 'html';
      is_scraped: boolean;
      page_id: string;
      page_title: string;
      project_id: string;
      project_name: string;
      quote_pdf_url: string;
      quote_pdf_fingerprint: string | null;
      file_id: string | null;
      file_name: string | null;
      note_count: number;
      open_count: number;
      latest_at: number;
      preview_quote: string;
      preview_body: string;
    }
  >();

  for (const r of rows) {
    const fileId = extractFileId(r.quote_pdf_url);
    const kind: 'pdf' | 'html' = r.quote_page ? 'pdf' : 'html';
    const isScraped = kind === 'html' && Boolean(
      (fileId && scrapedFileIds.has(fileId)) ||
      (r.quote_pdf_url && scrapedUrls.has(r.quote_pdf_url))
    );
    // Ignore non-HTML page/image comments so normal notes never show up as HTML notes
    if (kind === 'html') {
      if (!r.quote_pdf_url) continue;
      if (fileId && !htmlFileIds.has(fileId) && !scrapedFileIds.has(fileId)) continue;
      const pointsToHtml = isScraped || (!!fileId && htmlFileIds.has(fileId)) || /\.html?(?:$|\?)/i.test(r.quote_pdf_url);
      if (!pointsToHtml) continue;
    }
    const identity = r.quote_pdf_fingerprint || (fileId ? `file:${fileId}` : r.quote_pdf_url || '');
    const key = `${kind}\0${r.page_id}\0${identity}`;
    const existing = groups.get(key);
    if (!existing) {
      groups.set(key, {
        kind,
        is_scraped: isScraped,
        page_id: r.page_id,
        page_title: r.page_title || 'Untitled',
        project_id: r.project_id,
        project_name: projectMap.get(r.project_id) ?? '',
        quote_pdf_url: r.quote_pdf_url ?? '',
        quote_pdf_fingerprint: r.quote_pdf_fingerprint,
        file_id: fileId,
        file_name: fileId ? (fileNames.get(fileId) ?? null) : null,
        note_count: 1,
        open_count: r.resolved_at ? 0 : 1,
        latest_at: r.activity_at,
        preview_quote: (r.quote ?? '').slice(0, 140),
        preview_body: r.body.slice(0, 140),
      });
    } else {
      existing.note_count++;
      if (!r.resolved_at) existing.open_count++;
      if (r.activity_at > existing.latest_at) existing.latest_at = r.activity_at;
      if (!existing.quote_pdf_url && r.quote_pdf_url) existing.quote_pdf_url = r.quote_pdf_url;
      if (!existing.quote_pdf_fingerprint && r.quote_pdf_fingerprint) existing.quote_pdf_fingerprint = r.quote_pdf_fingerprint;
      if (!existing.file_id && fileId) {
        existing.file_id = fileId;
        existing.file_name = fileNames.get(fileId) ?? null;
      }
    }
  }

  return json([...groups.values()].sort((a, b) => b.latest_at - a.latest_at).slice(0, 100));
}

function parseKeywordsJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string' && !!x) : [];
  } catch {
    return [];
  }
}

/** Flushes live bookmark/HTML clip metadata from a page's room into D1 `web_clips`. */
export async function syncPageClips(req: Request, env: Env, u: User | null, id: string): Promise<Response> {
  const user = requireUser(u);
  const access = await requirePage(req, env, user, id, 'editor');
  if (access.viaShare) throw new HttpError(403, 'share links cannot sync clips');
  const response = await (await room(env, id)).fetch(new Request('http://room/sync-clips', { method: 'POST' }));
  if (!response.ok) {
    const result = await response.json().catch(() => ({})) as { error?: string };
    throw new HttpError(response.status, result.error ?? 'could not sync clips');
  }
  return json({ synced: true });
}

/** Lists and searches saved bookmarks and scraped HTML clips across visible projects in a workspace. */
export async function listWorkspaceClips(env: Env, u: User | null, wid: string, reqUrl: URL): Promise<Response> {
  const user = requireUser(u);
  const wsRole = await requireWorkspace(env, user, wid);
  const isWsAdmin = wsRole === 'owner' || wsRole === 'admin';
  const projects = await visibleProjects(env, user, wid);
  if (!projects.length) return json({ clips: [], keywords: [] });
  const projectMap = new Map(projects.map((p) => [p.id, p]));
  const projectIdsJson = JSON.stringify(projects.map((p) => p.id));

  const [{ results: rows }, { results: existingFiles }] = await Promise.all([
    env.DB.prepare(
      `SELECT c.id, c.workspace_id, c.project_id, c.page_id, c.kind, c.title, c.url, c.file_url, c.file_name,
              c.keywords_json, c.note, c.created_by, c.created_at, p.title AS page_title
       FROM web_clips c
       JOIN pages p ON p.id = c.page_id
       WHERE c.workspace_id = ?1
         AND c.project_id IN (SELECT value FROM json_each(?2))
       ORDER BY c.created_at DESC
       LIMIT 500`
    )
      .bind(wid, projectIdsJson)
      .all<{
        id: string;
        workspace_id: string;
        project_id: string;
        page_id: string;
        kind: 'bookmark' | 'html';
        title: string;
        url: string;
        file_url: string;
        file_name: string;
        keywords_json: string;
        note: string;
        created_by: string | null;
        created_at: number;
        page_title: string;
      }>(),
    env.DB.prepare('SELECT id FROM files WHERE workspace_id = ?1')
      .bind(wid)
      .all<{ id: string }>(),
  ]);

  const existingFileIds = new Set(existingFiles.map((f) => f.id.toLowerCase()));
  const clipFileId = (raw: string) => /\/api\/files\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i.exec(raw)?.[1]?.toLowerCase() ?? '';
  const staleClipIds: string[] = [];
  const validRows = rows.filter((r) => {
    if (r.kind !== 'html' || !r.file_url) return true;
    const fid = clipFileId(r.file_url);
    if (fid && !existingFileIds.has(fid)) {
      staleClipIds.push(r.id);
      return false;
    }
    return true;
  });
  if (staleClipIds.length) {
    await env.DB.prepare('DELETE FROM web_clips WHERE id IN (SELECT value FROM json_each(?))')
      .bind(JSON.stringify(staleClipIds))
      .run()
      .catch(() => undefined);
  }

  const allClips = validRows.map((r) => {
    const proj = projectMap.get(r.project_id);
    const canDelete = isWsAdmin || r.created_by === user.id || (!!proj && atLeast(proj.role, 'editor'));
    return {
      id: r.id,
      workspace_id: r.workspace_id,
      project_id: r.project_id,
      project_name: proj?.name ?? '',
      page_id: r.page_id,
      page_title: r.page_title || 'Untitled',
      kind: r.kind,
      title: r.title,
      url: r.url,
      file_url: r.file_url,
      file_name: r.file_name,
      keywords: parseKeywordsJson(r.keywords_json),
      note: r.note,
      created_by: r.created_by,
      created_at: r.created_at,
      can_delete: canDelete,
    };
  });

  const kwCounts = new Map<string, number>();
  for (const c of allClips) {
    for (const kw of c.keywords) {
      kwCounts.set(kw, (kwCounts.get(kw) ?? 0) + 1);
    }
  }
  const keywords = [...kwCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([keyword, count]) => ({ keyword, count }));

  const kindFilter = reqUrl.searchParams.get('kind') || 'all';
  const rawKw = reqUrl.searchParams.get('keyword') || '';
  const kwFilter = normalizeKeywords(rawKw)[0] || rawKw.trim().replace(/^#+/, '').toLocaleLowerCase();
  const rawQuery = (reqUrl.searchParams.get('q') || '').trim().toLocaleLowerCase();
  const terms = rawQuery.split(/\s+/).map((t) => t.replace(/^#+/, '')).filter(Boolean).slice(0, 8);

  const filtered = allClips.filter((c) => {
    if (kindFilter === 'bookmark' && c.kind !== 'bookmark') return false;
    if (kindFilter === 'html' && c.kind !== 'html') return false;
    if (kwFilter && !c.keywords.includes(kwFilter)) return false;
    if (terms.length) {
      const haystack = `${c.title}\n${c.url}\n${c.note}\n${c.page_title}\n${c.project_name}\n${c.file_name}\n${c.keywords.join(' ')}`.toLocaleLowerCase();
      if (!terms.every((t) => haystack.includes(t))) return false;
    }
    return true;
  });

  filtered.sort((a, b) => b.created_at - a.created_at);
  return json({ clips: filtered.slice(0, 300), keywords });
}

/** Deletes a saved bookmark/HTML clip record (editors on the page or workspace admins). */
export async function deleteWebClip(req: Request, env: Env, u: User | null, clipId: string): Promise<Response> {
  const user = requireUser(u);
  const row = await env.DB.prepare('SELECT id, workspace_id, page_id, kind, file_url, created_by FROM web_clips WHERE id = ?')
    .bind(clipId)
    .first<{ id: string; workspace_id: string; page_id: string; kind: 'bookmark' | 'html'; file_url: string; created_by: string | null }>();
  if (!row) throw new HttpError(404, 'no such clip');
  const access = await requirePage(req, env, user, row.page_id, 'viewer');
  const wsRole = await requireWorkspace(env, user, row.workspace_id);
  const canDelete = wsRole === 'owner' || wsRole === 'admin' || row.created_by === user.id || (!access.viaShare && atLeast(access.role, 'editor'));
  if (!canDelete) throw new HttpError(403, 'you may not delete this clip');
  await env.DB.prepare('DELETE FROM web_clips WHERE id = ?').bind(clipId).run();
  if (row.kind === 'html' && row.file_url) {
    const fid = /\/api\/files\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i.exec(row.file_url)?.[1];
    if (fid) await removeUnsharedFile(env, user, fid, row.page_id).catch(() => undefined);
  }
  return noContent();
}
