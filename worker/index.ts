import { appShell, sharePage } from './share-html.js';
import { pageAddress } from './first-view.js';
import { routePartykitRequest } from 'partyserver';
import { atLeast, requirePage } from './access.js';
import { authStatus, bearerToken, currentUser, getMe, login, loginToken, logout, recover, recoverWithLink, recoveryLinkInfo, registrationInfo, sessionHash, signup, type User } from './auth.js';
import type { Env } from './env.js';
import { getCookie, HttpError, json } from './http.js';
import { withD1RetryEnv } from './d1.js';
import { SHARE_COOKIE } from './access.js';
import { Caller } from './load.js';
import { cacheOn, keep, lookUp } from './read-cache.js';
import { ensureSchema } from './migrate.js';
import * as backup from './backup.js';
import * as files from './files.js';
import * as pages from './pages.js';
import * as settings from './settings.js';
import { useStorageKey } from './secret.js';
import { checkRate, noteRefused, refusedBefore } from './ratelimit.js';
import { drainStorageTrash } from './storage.js';
import { clearErrors, listErrors, logError } from './errors.js';
import { cleanMemory } from './maintenance.js';
import { deleteForever, listTrash, restoreFromTrash } from './trash.js';
import { adminStats, flushUsage, offloadColdData, recordUsage } from './usage.js';
import { NAME_HEADER, ROLE_HEADER } from './page-room.js';
import * as mcp from './mcp.js';
import * as ws from './workspaces.js';

export { PageRoom } from './page-room.js';
export { ReadCache } from './read-cache.js';

function isExtensionOrigin(origin: string | null): origin is string {
  return !!origin && /^(?:chrome|moz)-extension:\/\/[a-z0-9-]+$/i.test(origin);
}

function sameSiteOrigin(req: Request, url: URL): boolean {
  if (req.headers.get('sec-fetch-site') === 'cross-site') return false;
  const origin = req.headers.get('origin');
  if (!origin) return true;
  try {
    return new URL(origin).host === url.host;
  } catch {
    return false;
  }
}

function extensionCorsHeaders(origin: string): Record<string, string> {
  return {
    'access-control-allow-origin': origin,
    'access-control-allow-methods': 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS',
    'access-control-allow-headers': 'Authorization, Content-Type, X-Filename, X-Tab-Id, Range',
    'access-control-expose-headers': 'Content-Length, Content-Type, Content-Disposition, ETag, Content-Range, Accept-Ranges',
    'vary': 'Origin',
  };
}

const decodes = (path: string) => {
  try {
    decodeURIComponent(path);
    return true;
  } catch {
    return false;
  }
};

type Handler = (req: Request, env: Env, user: User | null, params: string[], url: URL) => Promise<Response>;

const routes: [string, RegExp, Handler, BatchedHandler?, boolean?][] = [];
const compile = (pattern: string) => new RegExp(`^${pattern.replace(/:\w+/g, '([^/]+)')}$`);
const route = (method: string, pattern: string, handler: Handler) => routes.push([method, compile(pattern), handler]);

/** What opening a page asks for: these read the session in the same D1 batch as their data (see load.ts). */
type BatchedHandler = (req: Request, env: Env, caller: Caller, params: string[], url: URL) => Promise<Response>;
const batched = (pattern: string, handler: BatchedHandler, cacheable = true) =>
  routes.push(['GET', compile(pattern), (req, env, user, params, url) => handler(req, env, new Caller(user), params, url), handler, cacheable]);

/**
 * Runs one of those, from the cache when its flag is down. `Server-Timing` says which answered and how long it took, so
 * the two can be compared in the browser's network panel.
 */
async function answer(req: Request, env: Env, ctx: ExecutionContext, caller: Caller, url: URL, run: (req: Request) => Promise<Response>, cacheable: boolean): Promise<Response> {
  const started = Date.now();
  const key = `${caller.session}\n${url.pathname}${url.search}`;
  // A share link adds rights that depend on the visitor's cookie: those are always read fresh.
  const found = cacheable && cacheOn(env) && !getCookie(req, SHARE_COOKIE) ? await lookUp(env, key) : null;
  let res: Response;
  if (found?.answer) {
    caller.user = found.answer.user;
    caller.session = null;
    res = new Response(found.answer.body, { headers: found.answer.headers });
  } else if (found) {
    // ask for the whole answer, not just "unchanged", so there is something to keep
    const whole = new Request(req);
    whole.headers.delete('if-none-match');
    res = await run(whole);
    if (res.status === 200 && caller.user) {
      const body = await res.text();
      const headers = [...res.headers];
      ctx.waitUntil(keep(env, key, found.version, { body, headers, user: caller.user }, caller.sessionEnds));
      res = new Response(body, { headers });
    }
  } else res = await run(req);
  const etag = res.headers.get('etag');
  if (found && etag && res.status === 200 && req.headers.get('if-none-match') === etag) {
    res = new Response(null, { status: 304, headers: { etag, 'cache-control': 'private, no-cache', 'x-content-type-options': 'nosniff' } });
  } else res = new Response(res.body, res);
  res.headers.set('server-timing', `data;desc=${found?.answer ? 'cache' : 'd1'};dur=${Date.now() - started}`);
  return res;
}

route('POST', '/api/auth/signup', (r, e) => signup(r, e));
route('POST', '/api/auth/login', (r, e) => login(r, e));
route('POST', '/api/auth/token', (r, e) => loginToken(r, e));
route('POST', '/api/auth/logout', (r, e) => logout(r, e));
route('POST', '/api/auth/recover', (r, e) => recover(r, e));
route('POST', '/api/auth/recover-link', (r, e) => recoverWithLink(r, e));
route('GET', '/api/auth/status', (r, e) => authStatus(e));
route('GET', '/api/register/:t', (r, e, u, [t]) => registrationInfo(e, t!));
route('GET', '/api/recover/:t', (r, e, u, [t]) => recoveryLinkInfo(e, t!));
batched('/api/me', (r, e, c) => getMe(e, c));
route('GET', '/api/mcp-tokens', (r, e, u) => mcp.listTokens(e, u));
route('POST', '/api/mcp-tokens', (r, e, u) => mcp.createToken(r, e, u));
route('DELETE', '/api/mcp-tokens/:t', (r, e, u, [t]) => mcp.revokeToken(e, u, t!));

route('GET', '/api/settings', (r, e, u) => settings.getSettings(e, u));
route('PATCH', '/api/settings/profile', (r, e, u) => settings.updateProfile(r, e, u));
route('GET', '/api/users/:u/avatar', (r, e, u, [id]) => settings.getUserAvatar(e, u, id!));
route('GET', '/api/users/:u/storages', (r, e, u, [id]) => settings.listStorages(e, u, id!));
route('POST', '/api/users/:u/storages', (r, e, u, [id]) => settings.createStorage(r, e, u, id!));
route('PUT', '/api/users/:u/default-storage', (r, e, u, [id]) => settings.setDefaultStorage(r, e, u, id!));
route('PUT', '/api/users/:u/workspaces/:w/storage', (r, e, u, [id, w]) => settings.setWorkspaceStorage(r, e, u, id!, w!));
route('POST', '/api/storages/test', (r, e, u) => settings.testStorage(r, e, u, null));
route('PATCH', '/api/storages/:s', (r, e, u, [s]) => settings.updateStorage(r, e, u, s!));
route('DELETE', '/api/storages/:s', (r, e, u, [s]) => settings.deleteStorage(e, u, s!));
route('POST', '/api/storages/:s/test', (r, e, u, [s]) => settings.testStorage(r, e, u, s!));

route('GET', '/api/admin/users', (r, e, u) => settings.adminListUsers(e, u));
route('POST', '/api/admin/users', (r, e, u) => settings.adminCreateUser(r, e, u));
route('PATCH', '/api/admin/users/:u', (r, e, u, [id]) => settings.adminUpdateUser(r, e, u, id!));
route('DELETE', '/api/admin/users/:u', (r, e, u, [id]) => settings.adminDeleteUser(e, u, id!));
route('POST', '/api/admin/users/:u/recovery-link', (r, e, u, [id]) => settings.adminCreateRecoveryLink(r, e, u, id!));
route('GET', '/api/admin/shared-storages', (r, e, u) => settings.adminListSharedStorages(e, u));
route('POST', '/api/admin/shared-storages', (r, e, u) => settings.adminCreateSharedStorage(r, e, u));
route('POST', '/api/admin/shared-storages/test', (r, e, u) => settings.adminTestSharedStorage(r, e, u, null));
route('PATCH', '/api/admin/shared-storages/:s', (r, e, u, [s]) => settings.adminUpdateSharedStorage(r, e, u, s!));
route('DELETE', '/api/admin/shared-storages/:s', (r, e, u, [s]) => settings.adminDeleteSharedStorage(e, u, s!));
route('POST', '/api/admin/shared-storages/:s/test', (r, e, u, [s]) => settings.adminTestSharedStorage(r, e, u, s!));
route('PUT', '/api/admin/shared-storages/:s/grants/:u', (r, e, u, [s, id]) => settings.adminSetGrant(r, e, u, s!, id!));
route('DELETE', '/api/admin/shared-storages/:s/grants/:u', (r, e, u, [s, id]) => settings.adminRemoveGrant(e, u, s!, id!));
route('GET', '/api/admin/settings', (r, e, u) => settings.adminGetSettings(e, u));
route('PUT', '/api/admin/settings', (r, e, u) => settings.adminSetSettings(r, e, u));
route('GET', '/api/admin/stats', (r, e, u) => adminStats(e, u));
route('GET', '/api/admin/errors', (r, e, u) => listErrors(e, u));
route('DELETE', '/api/admin/errors', (r, e, u) => clearErrors(e, u));
route('POST', '/api/admin/clean', (r, e, u) => cleanMemory(e, u));
route('POST', '/api/admin/maintenance/offload-cold', (r, e, u) => offloadColdData(r, e, u));
route('GET', '/api/admin/links', (r, e, u) => settings.adminListLinks(e, u));
route('GET', '/api/admin/workspaces', (r, e, u) => settings.adminListWorkspaces(e, u));
route('POST', '/api/admin/links', (r, e, u) => settings.adminCreateLink(r, e, u));
route('DELETE', '/api/admin/links/:t', (r, e, u, [t]) => settings.adminDeleteLink(e, u, t!));

route('POST', '/api/workspaces', (r, e, u) => ws.createWorkspace(r, e, u));
route('PATCH', '/api/workspaces/:w', (r, e, u, [w]) => ws.renameWorkspace(r, e, u, w!));
route('DELETE', '/api/workspaces/:w', (r, e, u, [w]) => ws.deleteWorkspace(e, u, w!));
route('GET', '/api/workspaces/:w/members', (r, e, u, [w]) => ws.listMembers(e, u, w!));
route('GET', '/api/workspaces/:w/available-members', (r, e, u, [w], url) => ws.listAvailableMembers(e, u, w!, url.searchParams.get('q') ?? ''));
route('POST', '/api/workspaces/:w/members', (r, e, u, [w]) => ws.addMember(r, e, u, w!));
route('PATCH', '/api/workspaces/:w/members/:u', (r, e, u, [w, id]) => ws.setMemberRole(r, e, u, w!, id!));
route('DELETE', '/api/workspaces/:w/members/:u', (r, e, u, [w, id]) => ws.removeMember(e, u, w!, id!));
route('DELETE', '/api/workspaces/:w/invites/:email', (r, e, u, [w, m]) => ws.removeInvite(e, u, w!, m!));
route('GET', '/api/workspaces/:w/storages', (r, e, u, [w]) => ws.listWorkspaceStorages(e, u, w!));
route('PUT', '/api/workspaces/:w/storages', (r, e, u, [w]) => ws.setWorkspaceStorages(r, e, u, w!));
route('PUT', '/api/workspaces/:w/storages/:s', (r, e, u, [w, s]) => ws.bindWorkspaceStorage(r, e, u, w!, s!));
route('DELETE', '/api/workspaces/:w/storages/:s', (r, e, u, [w, s]) => ws.unbindWorkspaceStorage(e, u, w!, s!));
route('POST', '/api/workspaces/:w/migrate', (r, e, u, [w]) => backup.migrateStep(r, e, u, w!));
route('POST', '/api/workspaces/:w/backup', (r, e, u, [w]) => backup.backupStep(r, e, u, w!));
route('POST', '/api/workspaces/:w/sync-storage', (r, e, u, [w]) => backup.syncWorkspaceStep(r, e, u, w!));
route('GET', '/api/storages/:s/backups', (r, e, u, [s]) => backup.listBackups(e, u, s!));
route('GET', '/api/storages/:s/scan', (r, e, u, [s]) => backup.scanStorage(e, u, s!));
route('POST', '/api/import', (r, e, u) => backup.importStep(r, e, u));
route('GET', '/api/workspaces/:w/usage', (r, e, u, [w]) => ws.getWorkspaceUsage(e, u, w!));
route('PUT', '/api/workspaces/:w/limits', (r, e, u, [w]) => ws.setWorkspaceLimits(r, e, u, w!));
route('GET', '/api/workspaces/:w/projects', (r, e, u, [w]) => ws.listProjects(e, u, w!));
batched('/api/workspaces/:w/tree', (r, e, c, [w], url) => ws.listWorkspacePages(e, c, w!, url));
route('POST', '/api/workspaces/:w/projects', (r, e, u, [w]) => ws.createProject(r, e, u, w!));
route('GET', '/api/workspaces/:w/search', (r, e, u, [w], url) => pages.search(e, u, w!, url.searchParams.get('q') ?? '', url.searchParams.get('source') ?? 'all'));
route('GET', '/api/workspaces/:w/graph', (r, e, u, [w]) => pages.graph(e, u, w!));
route('GET', '/api/workspaces/:w/pdf-notes', (r, e, u, [w], url) => pages.listWorkspacePdfNotes(e, u, w!, url));
route('GET', '/api/workspaces/:w/bookmarks/lookup', (r, e, u, [w], url) => pages.lookUpBookmark(e, u, w!, url));
route('GET', '/api/workspaces/:w/clips', (r, e, u, [w], url) => pages.listWorkspaceClips(e, u, w!, url));
route('DELETE', '/api/clips/:id', (r, e, u, [id]) => pages.deleteWebClip(r, e, u, id!));

route('PATCH', '/api/projects/:p', (r, e, u, [p]) => ws.updateProject(r, e, u, p!));
route('DELETE', '/api/projects/:p', (r, e, u, [p]) => ws.deleteProject(e, u, p!));
route('GET', '/api/projects/:p/members', (r, e, u, [p]) => ws.listProjectMembers(e, u, p!));
route('PUT', '/api/projects/:p/members/:u', (r, e, u, [p, id]) => ws.setProjectMember(r, e, u, p!, id!));
route('GET', '/api/projects/:p/pages', (r, e, u, [p]) => pages.listPages(r, e, u, p!));
route('POST', '/api/projects/:p/pages', (r, e, u, [p]) => pages.createPage(r, e, u, p!));

batched('/api/pages/:id', (r, e, c, [id]) => pages.getPage(r, e, c, id!));
route('GET', '/api/pages/:id/body', (r, e, u, [id]) => pages.getPageBody(r, e, u, id!));
route('PUT', '/api/pages/:id/body', (r, e, u, [id]) => pages.updatePageBody(r, e, u, id!));
route('POST', '/api/pages/:id/sync', (r, e, u, [id]) => pages.syncPageDoc(r, e, u, id!));
route('POST', '/api/pages/:id/sync-clips', (r, e, u, [id]) => pages.syncPageClips(r, e, u, id!));
route('PATCH', '/api/pages/:id', (r, e, u, [id]) => pages.movePage(r, e, u, id!));
route('POST', '/api/pages/:id/append', (r, e, u, [id]) => pages.appendNote(r, e, u, id!));
route('POST', '/api/pages/:id/blocks/pdf', (r, e, u, [id]) => pages.insertPdfBlock(r, e, u, id!));
route('POST', '/api/pages/:id/blocks/html', (r, e, u, [id]) => pages.insertHtmlBlock(r, e, u, id!));
route('POST', '/api/pages/:id/blocks/bookmark', (r, e, u, [id]) => pages.insertBookmark(r, e, u, id!));
route('POST', '/api/pages/:id/copy', (r, e, u, [id]) => pages.copyPage(r, e, u, id!));
route('POST', '/api/pages/:id/link', (r, e, u, [id]) => pages.linkPage(r, e, u, id!));
route('DELETE', '/api/pages/:id', (r, e, u, [id]) => pages.deletePage(r, e, u, id!));
route('POST', '/api/pages/:id/files', (r, e, u, [id]) => files.uploadFile(r, e, u, id!));
route('POST', '/api/pages/:id/files/remote', (r, e, u, [id]) => files.downloadRemoteFile(r, e, u, id!));
route('GET', '/api/workspaces/:w/files', (r, e, u, [w]) => files.listWorkspaceFiles(e, u, w!));
route('GET', '/api/workspaces/:w/trash', (r, e, u, [w]) => listTrash(e, u, w!));
route('POST', '/api/workspaces/:w/trash/:p/restore', (r, e, u, [w, p]) => restoreFromTrash(e, u, w!, p!));
route('DELETE', '/api/workspaces/:w/trash/:p', (r, e, u, [w, p]) => deleteForever(r, e, u, w!, p!));
route('GET', '/api/pages/:id/delete-preview', (r, e, u, [id]) => files.deletePreview(r, e, u, id!));
route('GET', '/api/pages/:id/files', (r, e, u, [id]) => files.listFiles(r, e, u, id!));
route('GET', '/api/files/:f/:name', (r, e, u, [f]) => files.downloadFile(r, e, u, f!));
route('PUT', '/api/files/:f', (r, e, u, [f]) => files.updateFileHtml(r, e, u, f!));
route('DELETE', '/api/files/:f', (r, e, u, [f]) => files.deleteFile(r, e, u, f!));
// (never cached: the page's Durable Object holds newer text than D1 has heard of)
batched('/api/pages/:id/snapshot', (r, e, c, [id]) => pages.pageSnapshot(r, e, c, id!), false);
route('GET', '/api/pages/:id/history-usage', (r, e, u, [id]) => pages.historyUsage(r, e, u, id!));
route('DELETE', '/api/pages/:id/versions', (r, e, u, [id]) => pages.clearHistory(r, e, u, id!));
route('DELETE', '/api/pages/:id/versions/:v', (r, e, u, [id, v]) => pages.deleteVersion(r, e, u, id!, v!));
route('GET', '/api/pages/:id/versions', (r, e, u, [id]) => pages.listVersions(r, e, u, id!));
route('POST', '/api/pages/:id/versions', (r, e, u, [id]) => pages.saveVersion(r, e, u, id!));
route('GET', '/api/pages/:id/versions/:v/content', (r, e, u, [id, v]) => pages.versionContent(r, e, u, id!, v!));
route('POST', '/api/pages/:id/versions/:v/restore', (r, e, u, [id, v]) => pages.restoreVersion(r, e, u, id!, v!));
route('GET', '/api/pages/:id/comments', (r, e, u, [id]) => pages.listComments(r, e, u, id!));
route('POST', '/api/pages/:id/comments', (r, e, u, [id]) => pages.addComment(r, e, u, id!));
route('GET', '/api/pages/:id/comment-members', (r, e, u, [id]) => pages.listCommentMembers(r, e, u, id!));
route('PATCH', '/api/pages/:id/anchors', (r, e, u, [id]) => pages.updateAnchors(r, e, u, id!));
route('PATCH', '/api/comments/:c', (r, e, u, [c]) => pages.updateComment(r, e, u, c!));
route('DELETE', '/api/comments/:c', (r, e, u, [c]) => pages.deleteComment(r, e, u, c!));
batched('/api/inbox', (r, e, c) => pages.inbox(e, c));
route('GET', '/api/notifications', (r, e, u) => pages.listNotifications(e, u));
route('PATCH', '/api/notifications/:n', (r, e, u, [id]) => pages.markNotificationRead(r, e, u, id!));
route('GET', '/api/messages', (r, e, u) => pages.listMessages(e, u));
route('POST', '/api/messages', (r, e, u) => pages.sendMessage(r, e, u));
route('PATCH', '/api/messages/:m', (r, e, u, [id]) => pages.markMessageRead(r, e, u, id!));
route('GET', '/api/todos', (r, e, u) => pages.listTodos(e, u));
route('POST', '/api/todos', (r, e, u) => pages.addTodo(r, e, u));
route('PATCH', '/api/todos/:t', (r, e, u, [id]) => pages.updateTodo(r, e, u, id!));
route('GET', '/api/pages/:id/shares', (r, e, u, [id]) => pages.listShares(r, e, u, id!));
route('POST', '/api/pages/:id/shares', (r, e, u, [id]) => pages.createShare(r, e, u, id!));
route('PATCH', '/api/pages/:id/share-role', (r, e, u, [id]) => pages.setPageShareRole(r, e, u, id!));
route('GET', '/api/projects/:p/shares', (r, e, u, [p]) => pages.listProjectShares(e, u, p!));
route('POST', '/api/projects/:p/shares', (r, e, u, [p]) => pages.createScopedShare(r, e, u, 'project', p!));
route('GET', '/api/workspaces/:w/shares', (r, e, u, [w]) => pages.listWorkspaceShares(e, u, w!));
route('POST', '/api/workspaces/:w/shares', (r, e, u, [w]) => pages.createScopedShare(r, e, u, 'workspace', w!));
route('PATCH', '/api/shares/:t', (r, e, u, [t]) => pages.updateShare(r, e, u, t!));
route('DELETE', '/api/shares/:t', (r, e, u, [t]) => pages.deleteShare(r, e, u, t!));
route('GET', '/api/share/:t', (r, e, u, [t]) => pages.openShare(e, u, t!));

/** Live sync: only for people who can view the page, with their role passed to the room. */
async function sync(req: Request, env: Env, user: User | null): Promise<Response> {
  // Guests (not signed in) read a one-off snapshot over HTTP instead: a live connection per reader is a billed
  // request stream, and a guest has nothing to share with the people editing.
  if (!user) return new Response('guests read a snapshot of the page; sign in to join it live', { status: 401 });
  // Only this site's pages may open a live connection (the session cookie is Lax, which already
  // keeps it off cross-site sockets; this is the second lock).
  if (!sameSiteOrigin(req, new URL(req.url))) return new Response('forbidden', { status: 403 });
  if (!env.PageRoom) return json({ error: 'PageRoom Durable Object binding is not configured' }, 503);
  const res = await routePartykitRequest(req, env as unknown as Record<string, unknown>, {
    onBeforeConnect: async (r, lobby) => {
      try {
        const access = await requirePage(r, env, user, lobby.name, 'viewer');
        const headers = new Headers(r.headers);
        headers.set(ROLE_HEADER, access.role);
        headers.set(NAME_HEADER, user?.name ?? '');
        return new Request(r, { headers });
      } catch (err) {
        if (err instanceof HttpError) return new Response(err.message, { status: err.status });
        throw err;
      }
    },
    // Plain HTTP to a room is internal only (the Worker calls rooms directly).
    onBeforeRequest: () => new Response('Not Found', { status: 404 }),
  });
  return res ?? json({ error: 'not found' }, 404);
}

let lastDrain = 0;

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    env = withD1RetryEnv(env);
    const url = new URL(req.url);
    const p = url.pathname;
    // Clients never get to set these; only onBeforeConnect does.
    if (req.headers.has(ROLE_HEADER) || req.headers.has(NAME_HEADER)) {
      const headers = new Headers(req.headers);
      headers.delete(ROLE_HEADER);
      headers.delete(NAME_HEADER);
      req = new Request(req, { headers });
    }
    const origin = req.headers.get('origin');
    const extOrigin = isExtensionOrigin(origin) ? origin : null;
    if (p.startsWith('/api/') && req.method === 'OPTIONS' && extOrigin) {
      return new Response(null, {
        status: 204,
        headers: { ...extensionCorsHeaders(extOrigin), 'access-control-max-age': '86400' },
      });
    }
    let user: User | null = null;
    let mcpTokenId: string | null = null;
    let res: Response;
    let caller: Caller | null = null;
    try {
      useStorageKey(env.STORAGE_KEY);
      if (!env.DB) throw new HttpError(503, 'DB D1 database binding is not configured');
      await ensureSchema(env.DB);
      if (p === '/mcp') {
        const auth = await mcp.resolveMcpToken(req, env);
        user = auth?.user ?? null;
        mcpTokenId = auth?.tokenId ?? null;
      }
      // For what a page asks as it opens, the handler looks the session up along with its data.
      const together = req.method === 'GET' ? routes.find(([, re, , h]) => h && re.test(p)) : undefined;
      // (a badly encoded address goes the ordinary way, which answers it with a 400)
      const session = together && decodes(p) ? await sessionHash(req) : null;
      if (together && session) caller = new Caller(null, session);
      else if (p !== '/mcp') user = await currentUser(req, env);
      // a page's address counts only when it has a page to draw: signed out it is just the app's own file
      const drawsPage = !!user && req.method === 'GET' && p.startsWith('/w/') && env.STATIC_PAGES === '1';
      const rate = caller ? refusedBefore(session!) : p === '/mcp' || p.startsWith('/api/') || p.startsWith('/parties/') || p.startsWith('/s/') || drawsPage ? await checkRate(env, user, req) : null;
      const allowExtensionApi =
        (p === '/api/auth/token' && !!extOrigin) ||
        (!!bearerToken(req) && (!origin || !!extOrigin));
      if (rate && !rate.ok && !drawsPage) res = json({ error: rate.message }, 429, { 'retry-after': String(rate.retryAfter) });
      else if (p.startsWith('/parties/')) res = await sync(req, env, user);
      else if (p.startsWith('/s/') && (req.method === 'GET' || req.method === 'HEAD')) {
        const [, token, page] = /^\/s\/([\w-]+)(?:\/([\w-]+))?\/?$/.exec(p) ?? [];
        res = token ? await sharePage(req, env, ctx, token, page) : await appShell(req, env);
      }
      else if (p.startsWith('/w/') && (req.method === 'GET' || req.method === 'HEAD')) {
        // over the limit, the app still opens (and says so itself); only the drawing is left out
        res = await pageAddress(req, env, ctx, rate && !rate.ok ? null : user, p);
        if (drawsPage) {
          recordUsage(user, req, res);
          ctx.waitUntil(flushUsage(env));
        }
      }
      else if (p === '/mcp') res = await mcp.handleMcp(req, env, user, mcpTokenId);
      else if (p.startsWith('/api/') && !['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !sameSiteOrigin(req, url) && !allowExtensionApi) {
        res = json({ error: 'cross-origin request blocked' }, 403);
      } else if (caller) {
        const [, re, , handler, cacheable] = together!;
        const who = caller;
        const params = re.exec(p)!.slice(1).map(decodeURIComponent);
        res = await answer(req, env, ctx, who, url, (r) => handler!(r, env, who, params, url), !!cacheable);
      } else {
        res = json({ error: 'not found' }, 404);
        for (const [method, re, handler] of routes) {
            const m = re.exec(p);
            if (m && (req.method === method || (method === 'GET' && req.method === 'HEAD'))) {
              let params: string[];
              try {
                params = m.slice(1).map(decodeURIComponent);
              } catch {
                res = json({ error: 'invalid URL encoding' }, 400);
                break;
              }
              res = await handler(req, env, user, params, url);
              break;
            }
        }
      }
    } catch (err) {
      if (err instanceof HttpError) {
        res = json({ error: err.message }, err.status);
        if (err.status >= 500) logError(env, 'request', `${req.method} ${p}`, err);
      } else {
        logError(env, 'request', `${req.method} ${p}`, err);
        res = json({ error: 'internal error' }, 500);
      }
    }
    // Looked up with the data, so the limit is applied once who it was is known: before anything is sent.
    if (caller) {
      user = caller.user;
      const session = caller.tried;
      // A parallel request may have been refused while this one ran: its verdict holds for this one too.
      try {
        const prior = refusedBefore(session);
        const rate = prior ?? (await checkRate(env, user, req));
        if (!rate.ok) {
          if (!prior) noteRefused(session, rate);
          res = json({ error: rate.message }, 429, { 'retry-after': String(rate.retryAfter) });
        }
      } catch (err) {
        logError(env, 'request', `${req.method} ${p}`, err);
        res = json({ error: 'internal error' }, 500);
      }
    }
    if (p === '/mcp' || p.startsWith('/api/') || p.startsWith('/parties/') || p.startsWith('/s/')) {
      // Private data must not be kept by caches or sniffed into another type.
      if (!p.startsWith('/s/') && res.status !== 101 && (!res.headers.has('cache-control') || !res.headers.has('x-content-type-options') || (p.startsWith('/api/') && extOrigin))) {
        res = new Response(res.body, res);
        if (!res.headers.has('cache-control')) res.headers.set('cache-control', 'no-store');
        if (!res.headers.has('x-content-type-options')) res.headers.set('x-content-type-options', 'nosniff');
        if (p.startsWith('/api/') && extOrigin) {
          for (const [k, v] of Object.entries(extensionCorsHeaders(extOrigin))) {
            res.headers.set(k, v);
          }
        }
      }
      recordUsage(user, req, res);
      ctx.waitUntil(flushUsage(env));
      // Work off deletions that did not fit in the request that asked for them (at most about once a minute).
      if (user && Date.now() - lastDrain > 60_000) {
        lastDrain = Date.now();
        ctx.waitUntil(drainStorageTrash(env).catch((err) => logError(env, 'storage', 'storage cleanup failed', err)));
      }
    }
    return res;
  },
} satisfies ExportedHandler<Env>;
