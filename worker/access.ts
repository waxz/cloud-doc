import type { User } from './auth.js';
import type { Env } from './env.js';
import { getCookie, HttpError } from './http.js';
import { Caller, statement, type Query } from './load.js';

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

/** Takes the setting from what a request has read anyway. */
export function primeSettings(settings: Map<string, string>): void {
  playgroundCache = { id: settings.get('playground_workspace') || null, at: Date.now() };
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
       WHERE p.id = ? AND p.trash = 0`
    )
      .bind(user.id, user.id, projectId)
      .first<{ workspace_id: string; default_role: Role | null; read_only: number; ws_role: WorkspaceRole; project_role: Role | null }>(),
  ]);
  return row ? roleInProject(row, pgId) : null;
}

function roleInProject(
  row: { workspace_id: string; default_role: Role | null; read_only: number; ws_role: WorkspaceRole; project_role: Role | null },
  pgId: string | null
): Role | null {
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

export type ShareScopeType = 'page' | 'project' | 'workspace';

export interface PageAccess {
  role: Role;
  page: { id: string; project_id: string; parent_id: string | null; title: string; updated_at: number };
  /** True when the role comes from a share link rather than project membership. */
  viaShare: boolean;
  /** Root page id covered by a page-scoped share link when the caller lacks direct project access. */
  shareRootId?: string;
  /** Share token granting access (used for breadcrumb filtering on scoped links). */
  shareToken?: string;
  /** Read along with the permission check, so callers needn't ask again. */
  project: { name: string; workspace_id: string; style_json: string };
  cold: ColdPage | null;
}

/** Where a page's content was moved to when it went unused. */
export interface ColdPage {
  cold_storage_id: string | null;
  cold_key: string | null;
}

/** The role a share link grants on a page, honoring workspace/project scope and per-page permission overrides. */
async function shareRole(
  env: Env,
  token: string | undefined,
  pageId: string,
  user: User | null
): Promise<{ role: Role; rootId?: string; token: string } | null> {
  if (!token) return null;
  const share = await env.DB.prepare(
    'SELECT token, scope_type, page_id, project_id, workspace_id, role, include_subpages FROM page_shares WHERE token = ? AND (expires_at IS NULL OR expires_at > ?)'
  )
    .bind(token, Date.now())
    .first<{
      token: string;
      scope_type: ShareScopeType;
      page_id: string | null;
      project_id: string | null;
      workspace_id: string | null;
      role: Role;
      include_subpages: number;
    }>();
  if (!share) return null;

  const target = await env.DB.prepare(
    'SELECT p.id, p.project_id, pr.workspace_id FROM pages p JOIN projects pr ON pr.id = p.project_id WHERE p.id = ? AND pr.trash = 0'
  )
    .bind(pageId)
    .first<{ id: string; project_id: string; workspace_id: string }>();
  if (!target) return null;

  if (share.scope_type === 'project' && target.project_id !== share.project_id) return null;
  if (share.scope_type === 'workspace' && target.workspace_id !== share.workspace_id) return null;

  const { results: chain } = await env.DB.prepare(
    `WITH RECURSIVE up(id, parent_id, share_role, depth) AS (
       SELECT id, parent_id, share_role, 0 FROM pages WHERE id = ?1
       UNION ALL SELECT p.id, p.parent_id, p.share_role, up.depth + 1 FROM pages p JOIN up ON p.id = up.parent_id
     )
     SELECT id, share_role AS override_role
     FROM up
     ORDER BY depth ASC`
  )
    .bind(pageId)
    .all<{ id: string; override_role: 'none' | Role | null }>();

  let relevantChain = chain;
  let rootId: string | undefined;
  if (share.scope_type === 'page') {
    if (!share.page_id) return null;
    if (share.page_id === pageId) {
      relevantChain = chain.slice(0, 1);
    } else {
      if (!share.include_subpages) return null;
      const rootIdx = chain.findIndex((c) => c.id === share.page_id);
      if (rootIdx < 0) return null;
      relevantChain = chain.slice(0, rootIdx + 1);
    }
    rootId = share.page_id;
  }

  let effective: 'none' | Role = share.role;
  for (const node of relevantChain) {
    if (node.override_role) {
      effective = node.override_role;
      break;
    }
  }
  if (effective === 'none') return null;
  // Commenting and editing need a name to show, so signed-out visitors only read.
  return { role: user ? effective : 'viewer', rootId, token: share.token };
}

/** The page, its project and the person's place in both, in one query. */
export const accessQuery = (pageId: string): Query => [
  `SELECT p.id, p.project_id, p.parent_id, p.title, p.updated_at, p.cold_at, p.cold_storage_id, p.cold_key,
          pr.name AS project_name, pr.read_only, pr.default_role, pr.trash, pr.workspace_id, w.style_json,
          wm.role AS ws_role, pm.role AS project_role
   FROM pages p
   JOIN projects pr ON pr.id = p.project_id
   JOIN workspaces w ON w.id = pr.workspace_id
   LEFT JOIN workspace_members wm ON wm.workspace_id = pr.workspace_id AND wm.user_id = $me
   LEFT JOIN project_members pm ON pm.project_id = pr.id AND pm.user_id = $me
   WHERE p.id = ?1`,
  pageId,
];

type AccessRow = PageAccess['page'] &
  ColdPage & { cold_at: number | null; project_name: string; read_only: number; default_role: Role | null; trash: number; workspace_id: string; style_json: string; ws_role: WorkspaceRole | null; project_role: Role | null };

export async function pageAccess(
  req: Request,
  env: Env,
  user: User | null,
  pageId: string
): Promise<PageAccess | null> {
  const [pgId, row] = await Promise.all([playgroundWorkspaceId(env), statement(env, new Caller(user), accessQuery(pageId)).first<AccessRow>()]);
  return accessFromRow(req, env, user, pageId, pgId, row);
}

async function accessFromRow(req: Request, env: Env, user: User | null, pageId: string, pgId: string | null, row: AccessRow | null | undefined): Promise<PageAccess | null> {
  if (!row) return null;
  const fromProject = user && row.ws_role && !row.trash ? roleInProject({ ...row, ws_role: row.ws_role }, pgId) : null;
  const shareInfo = await shareRole(env, getCookie(req, SHARE_COOKIE), pageId, user);
  const fromShare = shareInfo?.role ?? null;
  const inheritedRole = higher(fromProject, fromShare);
  const locked = (!!pgId && row.workspace_id === pgId) || (!!row.read_only && fromProject !== 'admin');
  const role = locked && inheritedRole !== null && fromProject !== 'admin' ? 'viewer' : inheritedRole;
  if (!role) return null;
  const page = { id: row.id, project_id: row.project_id, parent_id: row.parent_id, title: row.title, updated_at: row.updated_at };
  const viaShare = !atLeast(fromProject, role);
  return {
    role,
    page,
    viaShare,
    shareRootId: !fromProject && shareInfo?.rootId ? shareInfo.rootId : undefined,
    shareToken: viaShare && !fromProject && shareInfo ? shareInfo.token : undefined,
    project: { name: row.project_name, workspace_id: row.workspace_id, style_json: row.style_json },
    cold: row.cold_at ? { cold_storage_id: row.cold_storage_id, cold_key: row.cold_key } : null,
  };
}

function allowed(access: PageAccess | null, user: User | null, needed: Role): PageAccess {
  if (!access) throw new HttpError(user ? 404 : 401, user ? 'no such page' : 'sign in required');
  if (!atLeast(access.role, needed)) throw new HttpError(403, `requires ${needed} access`);
  return access;
}

export async function requirePage(
  req: Request,
  env: Env,
  user: User | null,
  pageId: string,
  needed: Role
): Promise<PageAccess> {
  return allowed(await pageAccess(req, env, user, pageId), user, needed);
}

/** `requirePage` for a row that was read, with `accessQuery`, in a batch with other things. */
export async function requireLoadedPage(req: Request, env: Env, user: User | null, pageId: string, rows: unknown[], needed: Role): Promise<PageAccess> {
  const pgId = await playgroundWorkspaceId(env);
  return allowed(await accessFromRow(req, env, user, pageId, pgId, rows[0] as AccessRow | undefined), user, needed);
}

export const projectsQuery = (wid: string): Query => [
  `SELECT p.id, p.name, p.default_role, p.read_only, pm.role AS member_role
   FROM projects p LEFT JOIN project_members pm ON pm.project_id = p.id AND pm.user_id = $me
   WHERE p.workspace_id = ?1 AND p.trash = 0 ORDER BY p.created_at`,
  wid,
];

type ProjectRow = { id: string; name: string; default_role: Role | null; read_only: number; member_role: Role | null };

/** Which of a workspace's projects (from `projectsQuery`) a member sees, and as what. */
export function visibleFrom(rows: unknown[], wsRole: WorkspaceRole, isPlayground: boolean) {
  const rank = (r: Role | null) => (r ? ['viewer', 'commenter', 'editor', 'admin'].indexOf(r) : -1);
  return (rows as ProjectRow[])
    .map((p) => {
      let role: Role | null =
        wsRole === 'member' ? (rank(p.member_role) >= rank(p.default_role) ? p.member_role : p.default_role) : 'admin';
      if (isPlayground && wsRole === 'member' && role !== null) role = 'viewer';
      else if (p.read_only && role !== null && role !== 'admin') role = 'viewer';
      return { id: p.id, name: p.name, defaultRole: p.default_role, readOnly: !!p.read_only, role };
    })
    .filter((p) => p.role !== null);
}

/** The projects of a workspace the user can see, with their role in each (one query). */
export async function visibleProjects(env: Env, user: User, wid: string) {
  const [wsRole, pgId, { results }] = await Promise.all([
    requireWorkspace(env, user, wid),
    playgroundWorkspaceId(env),
    statement(env, new Caller(user), projectsQuery(wid)).all(),
  ]);
  return visibleFrom(results, wsRole, !!pgId && pgId === wid);
}
