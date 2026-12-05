import type { User } from './auth.js';
import type { Env } from './env.js';
import { getCookie, HttpError } from './http.js';

export type Role = 'viewer' | 'commenter' | 'editor' | 'admin';
export type WorkspaceRole = 'owner' | 'admin' | 'member';

export const ROLES: Role[] = ['viewer', 'commenter', 'editor', 'admin'];
const RANK: Record<Role, number> = { viewer: 1, commenter: 2, editor: 3, admin: 4 };

export const atLeast = (role: Role | null, needed: Role) => role !== null && RANK[role] >= RANK[needed];
const higher = (a: Role | null, b: Role | null): Role | null => (!a ? b : !b ? a : RANK[a] >= RANK[b] ? a : b);

export const isRole = (v: unknown): v is Role => typeof v === 'string' && (ROLES as string[]).includes(v);

/** Cookie holding the share link token a visitor opened (set by GET /api/share/:token). */
export const SHARE_COOKIE = 'wiki_share';

let playgroundCache: { id: string | null; at: number } | undefined;
const PLAYGROUND_TTL = 15_000;

/** Cached lookup for `playground_workspace` to avoid a subquery on every permission check. */
export async function playgroundWorkspaceId(env: Env): Promise<string | null> {
  if (playgroundCache && Date.now() - playgroundCache.at < PLAYGROUND_TTL) return playgroundCache.id;
  const row = await env.DB.prepare("SELECT value FROM app_settings WHERE key = 'playground_workspace'").first<{ value: string }>();
  const id = row?.value || null;
  playgroundCache = { id, at: Date.now() };
  return id;
}

/** Clears cached `playground_workspace` immediately when admin settings update it. */
export function invalidatePlaygroundCache(): void {
  playgroundCache = undefined;
}

export async function workspaceRole(env: Env, user: User, workspaceId: string): Promise<WorkspaceRole | null> {
  const row = await env.DB.prepare('SELECT role FROM workspace_members WHERE workspace_id = ? AND user_id = ?')
    .bind(workspaceId, user.id)
    .first<{ role: WorkspaceRole }>();
  return row?.role ?? null;
}

export async function requireWorkspace(
  env: Env,
  user: User,
  workspaceId: string,
  admin = false
): Promise<WorkspaceRole> {
  const role = await workspaceRole(env, user, workspaceId);
  if (!role) throw new HttpError(404, 'no such workspace');
  if (admin && role === 'member') throw new HttpError(403, 'workspace admins only');
  return role;
}

/**
 * A user's role in a project: workspace owners/admins administer every
 * project; other members get the higher of their project role and the
 * project's default role. Null when the project is private to them.
 */
export async function projectRole(env: Env, user: User | null, projectId: string): Promise<Role | null> {
  if (!user) return null;
  const [pgId, row] = await Promise.all([
    playgroundWorkspaceId(env),
    env.DB.prepare(
      `SELECT p.workspace_id, p.default_role, p.read_only, wm.role AS ws_role, pm.role AS project_role
       FROM projects p
       JOIN workspace_members wm ON wm.workspace_id = p.workspace_id AND wm.user_id = ?
       LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
       WHERE p.id = ?`
    )
      .bind(user.id, user.id, projectId)
      .first<{ workspace_id: string; default_role: Role | null; read_only: number; ws_role: WorkspaceRole; project_role: Role | null }>(),
  ]);
  if (!row) return null;
  if (row.ws_role === 'owner' || row.ws_role === 'admin') return 'admin';
  const role = higher(row.project_role, row.default_role);
  if (pgId && row.workspace_id === pgId && role !== null) return 'viewer';
  // A read-only project (a demo, say): everyone but its administrators reads it.
  return row.read_only && role !== null && role !== 'admin' ? 'viewer' : role;
}

export async function requireProject(env: Env, user: User | null, projectId: string, needed: Role): Promise<Role> {
  const role = await projectRole(env, user, projectId);
  if (!role) throw new HttpError(404, 'no such project');
  if (!atLeast(role, needed)) throw new HttpError(403, `requires ${needed} access`);
  return role;
}

export interface PageAccess {
  role: Role;
  page: { id: string; project_id: string; parent_id: string | null; title: string; updated_at: number };
  /** True when the role comes from a share link rather than project membership. */
  viaShare: boolean;
}

/** The role a share link grants on a page, if the token is valid and covers it. */
async function shareRole(env: Env, token: string | undefined, pageId: string, user: User | null): Promise<Role | null> {
  if (!token) return null;
  const share = await env.DB.prepare(
    'SELECT page_id, role, include_subpages FROM page_shares WHERE token = ? AND (expires_at IS NULL OR expires_at > ?)'
  )
    .bind(token, Date.now())
    .first<{ page_id: string; role: Role; include_subpages: number }>();
  if (!share) return null;
  let covered = share.page_id === pageId;
  if (!covered && share.include_subpages) {
    covered = !!(await env.DB.prepare(
      `WITH RECURSIVE up(id, parent_id) AS (
         SELECT id, parent_id FROM pages WHERE id = ?
         UNION ALL SELECT p.id, p.parent_id FROM pages p JOIN up ON p.id = up.parent_id)
       SELECT 1 FROM up WHERE id = ?`
    )
      .bind(pageId, share.page_id)
      .first());
  }
  if (!covered) return null;
  // Commenting and editing need a name to show, so signed-out visitors only read.
  return user ? share.role : 'viewer';
}

export async function pageAccess(
  req: Request,
  env: Env,
  user: User | null,
  pageId: string
): Promise<PageAccess | null> {
  const [pgId, row] = await Promise.all([
    playgroundWorkspaceId(env),
    env.DB.prepare(
      `SELECT p.id, p.project_id, p.parent_id, p.title, p.updated_at, pr.read_only, pr.workspace_id
       FROM pages p JOIN projects pr ON pr.id = p.project_id WHERE p.id = ?`
    )
      .bind(pageId)
      .first<PageAccess['page'] & { read_only: number; workspace_id: string }>(),
  ]);
  if (!row) return null;
  const [fromProject, fromShare] = await Promise.all([
    projectRole(env, user, row.project_id),
    shareRole(env, getCookie(req, SHARE_COOKIE), pageId, user),
  ]);
  const inheritedRole = higher(fromProject, fromShare);
  const locked = (!!pgId && row.workspace_id === pgId) || (!!row.read_only && fromProject !== 'admin');
  const role = locked && inheritedRole !== null && fromProject !== 'admin' ? 'viewer' : inheritedRole;
  if (!role) return null;
  const page = { id: row.id, project_id: row.project_id, parent_id: row.parent_id, title: row.title, updated_at: row.updated_at };
  return { role, page, viaShare: !atLeast(fromProject, role) };
}

export async function requirePage(
  req: Request,
  env: Env,
  user: User | null,
  pageId: string,
  needed: Role
): Promise<PageAccess> {
  const access = await pageAccess(req, env, user, pageId);
  if (!access) throw new HttpError(user ? 404 : 401, user ? 'no such page' : 'sign in required');
  if (!atLeast(access.role, needed)) throw new HttpError(403, `requires ${needed} access`);
  return access;
}

/** The projects of a workspace the user can see, with their role in each (one query). */
export async function visibleProjects(env: Env, user: User, wid: string) {
  const [wsRole, pgId] = await Promise.all([requireWorkspace(env, user, wid), playgroundWorkspaceId(env)]);
  const { results } = await env.DB.prepare(
    `SELECT p.id, p.name, p.default_role, p.read_only, pm.role AS member_role
     FROM projects p LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = ?
     WHERE p.workspace_id = ? ORDER BY p.created_at`
  )
    .bind(user.id, wid)
    .all<{ id: string; name: string; default_role: Role | null; read_only: number; member_role: Role | null }>();
  const rank = (r: Role | null) => (r ? ['viewer', 'commenter', 'editor', 'admin'].indexOf(r) : -1);
  const isPlayground = !!pgId && pgId === wid;
  return results
    .map((p) => {
      let role: Role | null =
        wsRole === 'member' ? (rank(p.member_role) >= rank(p.default_role) ? p.member_role : p.default_role) : 'admin';
      if (isPlayground && wsRole === 'member' && role !== null) role = 'viewer';
      else if (p.read_only && role !== null && role !== 'admin') role = 'viewer';
      return { id: p.id, name: p.name, defaultRole: p.default_role, readOnly: !!p.read_only, role };
    })
    .filter((p) => p.role !== null);
}

