import { clearCachedPages } from './cache';
import { noteBrowserError } from './errorLog';

export type Role = 'viewer' | 'commenter' | 'editor' | 'admin';
export type WorkspaceRole = 'owner' | 'admin' | 'member';

export const ROLE_LABEL: Record<Role, string> = {
  viewer: 'Can view',
  commenter: 'Can comment',
  editor: 'Can edit',
  admin: 'Admin',
};
const RANK: Record<Role, number> = { viewer: 1, commenter: 2, editor: 3, admin: 4 };
export const atLeast = (role: Role | null | undefined, needed: Role) => !!role && RANK[role] >= RANK[needed];

export interface User {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'member';
  avatar?: string;
}
export interface WorkspaceStyle {
  font: 'sans' | 'serif' | 'mono';
  margin: 'narrow' | 'medium' | 'wide';
  banner: 'none' | 'tint' | 'mist' | 'sunset' | 'forest' | 'slate';
  background: 'default' | 'warm' | 'cool' | 'paper';
}

export interface Workspace {
  id: string;
  name: string;
  displayName: string;
  ownerName: string;
  role: WorkspaceRole;
  style?: WorkspaceStyle;
}
export interface Me {
  user: User;
  workspaces: Workspace[];
  canCreateWorkspaces: boolean;
}
export interface Project {
  id: string;
  name: string;
  defaultRole: Role | null;
  /** Members can read it but not edit it (workspace and project admins still can). */
  readOnly?: boolean;
  role: Role;
}
export interface Page {
  id: string;
  project_id: string;
  parent_id: string | null;
  title: string;
  icon: string;
  position: number;
  share_role?: SharePageRole | null;
  link_page_id?: string | null;
  link_workspace_id?: string | null;
  updated_at: number;
  /** Sent when the tree is loaded a level at a time: whether the page has children that are not loaded yet. */
  has_children?: number;
}
export interface FileInfo {
  id: string;
  name: string;
  mime: string;
  size: number;
  owner_id: string;
  created_at: number;
  url: string;
}
export type StorageKind = 'webdav' | 'r2_s3' | 'r2_binding';

export interface Storage {
  id: string;
  name: string;
  kind?: StorageKind;
  url: string;
  /** The server address and the folder under it (the folder is made if it doesn't exist). */
  baseUrl?: string;
  path?: string;
  username: string;
  hasPassword: boolean;
}

export interface ScannedWorkspace {
  kind: 'live' | 'backup';
  id: string;
  folder: string;
  name: string;
  timestamp: number;
  complete: boolean;
  existsHere: boolean;
  counts: { projects?: number; pages?: number; comments?: number; files?: number; versions?: number } | null;
}

export interface StorageScanResult {
  check: { ok: boolean; message: string };
  items: ScannedWorkspace[];
}
/** A storage the admin shares: users see its name, their limit and their use, never its address. */
export interface SharedStorageForMe {
  id: string;
  name: string;
  kind?: StorageKind;
  limit_bytes: number | null;
  used: number;
}
export interface SharedStorageGrant {
  user_id: string;
  name: string;
  email: string;
  limit_bytes: number | null;
  used: number;
}
export interface SharedStorage extends Storage {
  grants: SharedStorageGrant[];
}
/** A file of a workspace, with the pages that use it. */
export interface WorkspaceFile extends FileInfo {
  owner_name: string | null;
  storage_name: string | null;
  used_count: number;
  used_in: { id: string; title: string }[];
  can_delete: boolean;
}
export interface DeletePreview {
  pages: number;
  files: (FileInfo & { shared: boolean; used_elsewhere: { id: string; title: string }[]; can_delete: boolean })[];
}
export interface InstanceSettings {
  adminEmail: string;
  recoveryEnabled: boolean;
  /** Limits every new workspace starts with (null = none). */
  defaultStorageLimit: number | null;
  defaultMaxPages: number | null;
  defaultMaxComments: number | null;
  /** The most one page's document may weigh before it is locked (default 10 MB). */
  maxPageBytes: number;
  /** A workspace with more pages than this loads its tree a level at a time. */
  treeLazyOver: number;
  /** The most one uploaded file may weigh on this instance. */
  maxFileBytes: number | null;
  /** Requests one person may make per minute (default 600) and per hour; 0 = no limit. */
  ratePerMinute: number;
  ratePerHour: number;
  /** Open registration for a playground: new accounts join this workspace as members. */
  openRegistration: boolean;
  playgroundWorkspace: string | null;
  playgroundMaxUsers: number | null;
  playgroundAutoDeleteHours: number | null;
  accounts: number;
}
export interface WorkspaceUsage {
  files: number;
  history: number;
  bytes: number;
  fileCount: number;
  pages: number;
  storageLimit: number | null;
  maxPages: number | null;
  maxComments: number | null;
  comments: number;
  maxFileBytes: number | null;
}
export interface StorageInput {
  kind?: StorageKind;
  name?: string;
  url?: string;
  baseUrl?: string;
  path?: string;
  /** With a test: create the folder if it's missing. */
  create?: boolean;
  username?: string;
  password?: string;
}
export interface WorkspaceStorageInfo {
  storages: (Pick<Storage, 'id' | 'name'> & Partial<Storage> & { shared?: boolean })[];
  assigned: string[];
}
export interface Settings {
  user: User;
  usage: number;
  defaultStorageId: string | null;
  canCreateWorkspaces: boolean;
  r2BindingAvailable?: boolean;
  storages: Storage[];
  sharedStorages: SharedStorageForMe[];
  workspaces: { id: string; name: string; displayName: string; storage_id: string | null; storage_ids: { id: string; name: string }[] }[];
}
export interface McpToken {
  id: string;
  name: string;
  created_at: number;
  last_used_at: number | null;
}
export interface AdminUser {
  id: string;
  email: string;
  name: string;
  role: 'admin' | 'member';
  avatar?: string;
  can_create_workspaces: number;
  disabled: number;
  created_at: number;
  own_storages: number;
  shared_storages: number;
  usage: number;
}
export interface UserUsage {
  id: string;
  name: string;
  email: string;
  role: 'admin' | 'member';
  disabled: number;
  storage_used: number;
  grants: { storage_name: string; limit_bytes: number | null; used: number }[];
  files: number;
  comments: number;
  requests_24h: number;
  requests_7d: number;
  requests_30d: number;
  errors_24h: number;
  bytes_in_24h: number;
  bytes_out_24h: number;
  peak_hour: number;
  last_active: number | null;
}
export interface AdminStats {
  now: number;
  hour: number;
  users: UserUsage[];
  series: { hour: number; requests: number; errors: number }[];
  dailyLimit: number;
  d1: {
    bytes: number;
    estimatedBytes: number;
    measuredFromPragma: boolean;
    limitBytes: number;
    rows: {
      pages: number;
      comments: number;
      files: number;
      versions: number;
      ftsBytes: number;
      ephemeral: number;
    };
  };
  durableObjects: {
    totalPages: number;
    warmRooms: number;
    warmBytes: number;
    coldRooms: number;
    coldBytes: number;
    storageFilesBytes: number;
    storageVersionsBytes: number;
    limitBytes: number;
  };
}
export interface ColdOffloadResult {
  prunedRows: number;
  offloadedPages: number;
  skippedActive: number;
  freedBytes: number;
  remainingWarm: number;
}
export interface UserPatch {
  name?: string;
  role?: 'admin' | 'member';
  canCreateWorkspaces?: boolean;
  disabled?: boolean;
  password?: string;
}
export interface RegistrationLink {
  token: string;
  email: string | null;
  role: 'admin' | 'member';
  created_at: number;
  expires_at: number | null;
  used_at: number | null;
  used_by_name: string | null;
  workspace_id: string | null;
  workspace_role: string;
  workspace_name: string | null;
  storage_id: string | null;
  storage_name: string | null;
  limit_bytes: number | null;
}
export interface PageInfo {
  page: Page;
  role: Role;
  viaShare: boolean;
  project: { id: string; name: string; workspace_id: string } | null;
  workspaceStyle?: WorkspaceStyle;
  path: { id: string; title: string }[];
  linkTarget?: { id: string; workspace_id: string } | null;
  /** How many comments and highlights this person can see on it. */
  commentCount?: number;
}
export interface SearchHit {
  kind: 'page';
  id: string;
  project_id: string;
  title: string;
  snippet: string;
  matches: { n: number; before: string; text: string; after: string }[];
}
export interface SearchCommentHit {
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
export type SearchResult = SearchHit | SearchCommentHit;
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
export interface WorkspaceGraph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  truncated: boolean;
}
export interface WebClip {
  id: string;
  workspace_id: string;
  project_id: string;
  project_name: string;
  page_id: string;
  page_title: string;
  kind: 'bookmark' | 'html';
  title: string;
  url: string;
  file_url: string;
  file_name: string;
  keywords: string[];
  note: string;
  created_by: string | null;
  created_at: number;
  can_delete: boolean;
}
export interface Member {
  id: string;
  name: string;
  email: string;
  role: WorkspaceRole;
  avatar?: string;
}
export interface Invite {
  email: string;
  role: 'admin' | 'member';
}
export interface RegisteredMember {
  id: string;
  name: string;
  email: string;
  avatar?: string;
}
export interface ProjectMember {
  id: string;
  name: string;
  email: string;
  workspace_role: WorkspaceRole;
  role: Role | null;
}
export interface Version {
  id: string;
  kind: 'auto' | 'manual' | 'before-restore';
  title: string;
  created_by_name: string | null;
  size: number;
  created_at: number;
}
export interface Comment {
  id: string;
  thread_id: string;
  parent_id?: string | null;
  author_id: string | null;
  author_name: string;
  author_avatar?: string;
  quote: string | null;
  body: string;
  created_at: number;
  edited_at: number | null;
  resolved_at: number | null;
  resolved_by_name: string | null;
  visibility: 'public' | 'mentioned';
  quote_page: number | null;
  quote_rects: string | null;
  quote_pdf_url: string | null;
  quote_pdf_fingerprint?: string | null;
  quote_color: string | null;
  quote_shape: string | null;
  quote_start: number | null;
  quote_end: number | null;
}
export interface TrashedPage {
  page_id: string;
  title: string;
  icon: string;
  project_name: string | null;
  deleted_by_name: string;
  deleted_at: number;
}

export interface Notification {
  id: string;
  comment_id: string;
  thread_id: string;
  page_id: string;
  read_at: number | null;
  created_at: number;
  author_name: string;
  body: string;
  page_title: string;
  workspace_id: string;
}
export interface PrivateMessage {
  id: string;
  sender_id: string;
  recipient_id: string;
  sender_name: string;
  recipient_name: string;
  body: string;
  read_at: number | null;
  created_at: number;
}
export interface Todo {
  id: string;
  title: string;
  source_type: string | null;
  source_id: string | null;
  references: { type: 'comment' | 'url'; id?: string; url?: string; label?: string }[];
  completed_at: number | null;
  created_at: number;
}
export type ShareScopeType = 'page' | 'project' | 'workspace';
export type SharePageRole = 'none' | Role;

export interface Share {
  token: string;
  scope_type?: ShareScopeType;
  page_id?: string | null;
  project_id?: string | null;
  workspace_id?: string | null;
  role: Role;
  include_subpages: number;
  expires_at: number | null;
  created_by_name?: string | null;
}
export interface OpenedShare {
  scopeType?: ShareScopeType;
  scopeName?: string;
  rootPageId: string | null;
  linkRole: Role;
  role: Role;
  signedIn: boolean;
  hasInteractiveRole?: boolean;
  workspaceStyle?: WorkspaceStyle;
  projects?: { id: string; name: string }[];
  pages: (Page & { shareRole?: Role })[];
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The rest of the error answer (e.g. the pages still using a file). */
    readonly data: Record<string, unknown> = {}
  ) {
    super(message);
  }
}

/** Names this browser tab, so a live notice about a change can skip the tab that made it. */
export const TAB_ID = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : String(Math.random()).slice(2);

declare global {
  interface Window {
    /** Requests client/boot.js started before this code arrived, by path. */
    __cloudDocBoot?: { at: number; got: Record<string, Promise<Response> | undefined> };
  }
}

/** The answer to a GET that client/boot.js already asked for: handed out once, and only while the page is opening. */
function takeBoot(path: string): Promise<Response> | undefined {
  const boot = typeof window === 'undefined' ? undefined : window.__cloudDocBoot;
  const request = boot?.got[path];
  if (!boot || !request) return undefined;
  delete boot.got[path];
  return Date.now() - boot.at < 20_000 ? request : undefined;
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  // A request that hangs (a stalled connection, a Worker that never answers) must end in an error the page can show,
  // not an endless spinner. Uses AbortController for Safari 15 compatibility.
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, 60_000);
  let res: Response;
  try {
    const early = method === 'GET' ? takeBoot(path) : undefined;
    res = early
      ? await Promise.race([
          early,
          new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(new Error('aborted')))),
        ])
      : await fetch(path, {
          method,
          headers: { 'x-tab-id': TAB_ID, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
          body: body !== undefined ? JSON.stringify(body) : undefined,
          signal: controller.signal,
        });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ApiError(0, timedOut ? 'the server took too long to answer: check your connection and try again' : `could not reach the server (${msg})`);
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { error?: string };
    if (res.status >= 500) noteBrowserError(`${method} ${path}`, `${res.status} ${body.error ?? res.statusText}`);
    throw new ApiError(res.status, body.error ?? res.statusText, body);
  }
  return (res.status === 204 ? undefined : await res.json()) as T;
}

const enc = encodeURIComponent;

/**
 * Shares one request between callers asking for the same thing at about the same time
 * (the editor, the PDF viewer and the panel all load a page's comments after one change),
 * and reuses the answer for `ttl` ms. A write calls `forget` so the next read is fresh.
 */
const shared = new Map<string, { at: number; value: Promise<unknown> }>();
function cachedGet<T>(key: string, ttl: number, load: () => Promise<T>): Promise<T> {
  const hit = shared.get(key);
  if (hit && Date.now() - hit.at < ttl) return hit.value as Promise<T>;
  const value = load();
  shared.set(key, { at: Date.now(), value });
  value.catch(() => shared.delete(key));
  return value;
}
const forget = (prefix: string) => {
  for (const key of shared.keys()) if (key.startsWith(prefix)) shared.delete(key);
};
const afterWrite = <T>(prefix: string, promise: Promise<T>) =>
  promise.finally(() => {
    forget(prefix);
    // Everything showing comments (the page's highlights, the panels, an open thread) reloads from one shared request.
    if (prefix === 'comments:' && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('cloud-doc-comments-changed'));
    if (prefix === 'members:' && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('cloud-doc-members-changed'));
  });

const afterAuthChange = <T>(promise: Promise<T>) =>
  promise.finally(() => {
    forget('');
    void clearCachedPages();
  });

export interface LoggedError {
  id: string;
  source: 'request' | 'storage' | 'sync';
  message: string;
  context: string;
  count: number;
  first_at: number;
  at: number;
}

export const api = {
  me: () => call<Me>('GET', '/api/me'),
  authStatus: () => call<{ setup: boolean; adminEmail: string; recovery: boolean; storageEncryption: boolean; openSignup: boolean }>('GET', '/api/auth/status'),
  recover: (secret: string, email: string, newPassword: string) => afterAuthChange(call<Me>('POST', '/api/auth/recover', { secret, email, newPassword })),
  recoverWithLink: (token: string, newPassword: string) =>
    afterAuthChange(call<Me>('POST', '/api/auth/recover-link', { token, newPassword })),
  adminSettings: () => call<InstanceSettings>('GET', '/api/admin/settings'),
  setAdminSettings: (
    patch: Partial<{
      adminEmail: string;
      defaultStorageLimit: number | null;
      defaultMaxPages: number | null;
      defaultMaxComments: number | null;
      maxPageBytes: number | null;
      treeLazyOver: number | null;
      maxFileBytes: number | null;
      ratePerMinute: number | null;
      ratePerHour: number | null;
      openRegistration: boolean;
      playgroundWorkspace: string | null;
      playgroundMaxUsers: number | null;
      playgroundAutoDeleteHours: number | null;
    }>
  ) => call<InstanceSettings>('PUT', '/api/admin/settings', patch),
  workspaceUsage: (wid: string) => call<WorkspaceUsage>('GET', `/api/workspaces/${wid}/usage`),
  setWorkspaceLimits: (wid: string, limits: { storageLimit?: number | null; maxPages?: number | null; maxComments?: number | null }) =>
    call<{ storageLimit: number | null; maxPages: number | null; maxComments: number | null }>('PUT', `/api/workspaces/${wid}/limits`, limits),
  registration: (token: string) => call<{ email: string | null; workspace: string | null; storage: string | null }>('GET', `/api/register/${enc(token)}`),
  recoveryLink: (token: string) => call<{ name: string; email: string; expiresAt: number }>('GET', `/api/recover/${enc(token)}`),
  signup: (email: string, name: string, password: string, token?: string, secret?: string) =>
    afterAuthChange(call<Me>('POST', '/api/auth/signup', { email, name, password, token, ...(secret ? { secret } : {}) })),
  // Shared reads are per page and kept briefly: never carry them from one account to the next.
  login: (email: string, password: string) => afterAuthChange(call<Me>('POST', '/api/auth/login', { email, password })),
  logout: () => afterAuthChange(call<void>('POST', '/api/auth/logout')),
  mcpTokens: () => call<McpToken[]>('GET', '/api/mcp-tokens'),
  createMcpToken: (name: string) => call<McpToken & { token: string }>('POST', '/api/mcp-tokens', { name }),
  revokeMcpToken: (id: string) => call<void>('DELETE', `/api/mcp-tokens/${enc(id)}`),

  createWorkspace: (name: string, storageId: string) => afterWrite('', call<Workspace>('POST', '/api/workspaces', { name, storageId })),
  renameWorkspace: (wid: string, name: string) => call<void>('PATCH', `/api/workspaces/${wid}`, { name }),
  updateWorkspace: (wid: string, patch: { name?: string; style?: Partial<WorkspaceStyle> }) =>
    call<{ id: string; name: string; style: WorkspaceStyle }>('PATCH', `/api/workspaces/${wid}`, patch),
  deleteWorkspace: (wid: string) => call<void>('DELETE', `/api/workspaces/${wid}`),
  members: (wid: string) => call<{ members: Member[]; invites: Invite[] }>('GET', `/api/workspaces/${wid}/members`),
  availableMembers: (wid: string, q = '') =>
    call<RegisteredMember[]>('GET', `/api/workspaces/${wid}/available-members?q=${enc(q)}`),
  addMember: (wid: string, email: string, role: string) =>
    afterWrite('members:', call<{ added?: boolean; invited?: boolean }>('POST', `/api/workspaces/${wid}/members`, { email, role })),
  setMemberRole: (wid: string, uid: string, role: string) => afterWrite('members:', call<void>('PATCH', `/api/workspaces/${wid}/members/${uid}`, { role })),
  removeMember: (wid: string, uid: string) => afterWrite('members:', call<void>('DELETE', `/api/workspaces/${wid}/members/${uid}`)),
  removeInvite: (wid: string, email: string) => afterWrite('members:', call<void>('DELETE', `/api/workspaces/${wid}/invites/${enc(email)}`)),
  workspaceStorages: (wid: string) => call<WorkspaceStorageInfo>('GET', `/api/workspaces/${wid}/storages`),
  setWorkspaceStorages: (wid: string, storageIds: string[]) =>
    call<void>('PUT', `/api/workspaces/${wid}/storages`, { storageIds }),
  search: (wid: string, q: string, source: 'all' | 'pages' | 'comments' | 'titles' = 'all') =>
    call<SearchResult[]>('GET', `/api/workspaces/${wid}/search?q=${enc(q)}&source=${source}`),
  workspaceClips: (wid: string, opts?: { q?: string; kind?: 'all' | 'bookmark' | 'html'; keyword?: string }) => {
    const qs = new URLSearchParams();
    if (opts?.q) qs.set('q', opts.q);
    if (opts?.kind && opts.kind !== 'all') qs.set('kind', opts.kind);
    if (opts?.keyword) qs.set('keyword', opts.keyword);
    const suffix = qs.toString();
    return call<{ clips: WebClip[]; keywords: { keyword: string; count: number }[] }>(
      'GET',
      `/api/workspaces/${wid}/clips${suffix ? `?${suffix}` : ''}`
    );
  },
  deleteClip: (clipId: string) => call<void>('DELETE', `/api/clips/${enc(clipId)}`),
  syncPageClips: (pageId: string) => call<{ synced: boolean }>('POST', `/api/pages/${enc(pageId)}/sync-clips`),
  graph: (wid: string) => call<WorkspaceGraph>('GET', `/api/workspaces/${wid}/graph`),

  /** The page tree. For a big workspace `partial` is true: only the top level plus the children of `open`, and the way down to `focus`. */
  tree: (wid: string, open: string[] = [], focus?: string) =>
    call<{ projects: Project[]; pages: Record<string, Page[]>; members: number; partial: boolean; canCreateProjects: boolean }>(
      'GET',
      `/api/workspaces/${wid}/tree${open.length || focus ? `?${new URLSearchParams({ ...(open.length ? { open: open.join(',') } : {}), ...(focus ? { focus } : {}) })}` : ''}`
    ),
  projects: (wid: string) => call<Project[]>('GET', `/api/workspaces/${wid}/projects`),
  createProject: (wid: string, name: string, defaultRole: Role | null, readOnly = false) =>
    call<Project>('POST', `/api/workspaces/${wid}/projects`, { name, defaultRole, readOnly }),
  updateProject: (pid: string, patch: { name?: string; defaultRole?: Role | null; readOnly?: boolean }) => call<void>('PATCH', `/api/projects/${pid}`, patch),
  deleteProject: (pid: string) => call<void>('DELETE', `/api/projects/${pid}`),
  projectMembers: (pid: string) => call<ProjectMember[]>('GET', `/api/projects/${pid}/members`),
  setProjectMember: (pid: string, uid: string, role: Role | null) => call<void>('PUT', `/api/projects/${pid}/members/${uid}`, { role }),

  pages: (pid: string) => call<Page[]>('GET', `/api/projects/${pid}/pages`),
  createPage: (pid: string, parentId: string | null) => call<Page>('POST', `/api/projects/${pid}/pages`, { parentId }),
  page: (id: string) => call<PageInfo>('GET', `/api/pages/${id}`),
  movePage: (id: string, parentId: string | null, position?: number, projectId?: string) =>
    call<Page & { workspace_id?: string }>('PATCH', `/api/pages/${id}`, { parentId, position, ...(projectId ? { projectId } : {}) }),
  copyPage: (id: string, target: { projectId?: string; parentId?: string | null; includeSubpages?: boolean }) =>
    call<{ page: Page; workspaceId: string; projectId: string; copiedCount: number }>('POST', `/api/pages/${id}/copy`, target),
  linkPage: (id: string, target: { projectId?: string; parentId?: string | null }) =>
    call<{ page: Page; workspaceId: string; projectId: string }>('POST', `/api/pages/${id}/link`, target),
  deletePage: (id: string, files: 'keep' | 'delete' = 'keep') =>
    call<{ filesDeleted: number; filesKept: number }>('DELETE', `/api/pages/${id}${files === 'delete' ? '?files=delete' : ''}`),
  deletePageForever: (id: string, files: 'keep' | 'delete') =>
    call<{ filesDeleted: number; filesKept: number }>('DELETE', `/api/pages/${id}?forever=1${files === 'delete' ? '&files=delete' : ''}`),
  trash: (wid: string) => call<TrashedPage[]>('GET', `/api/workspaces/${wid}/trash`),
  restorePage: (wid: string, id: string) => call<{ id: string; project_id: string }>('POST', `/api/workspaces/${wid}/trash/${id}/restore`),
  purgePage: (wid: string, id: string) => call<void>('DELETE', `/api/workspaces/${wid}/trash/${id}?files=delete`),
  deletePreview: (id: string) => call<DeletePreview>('GET', `/api/pages/${id}/delete-preview`),
  workspaceFiles: (wid: string) => call<{ files: WorkspaceFile[] }>('GET', `/api/workspaces/${wid}/files`),

  /** The page's current content as Yjs bytes, for readers without a live connection. */
  async pageSnapshot(id: string, version?: number): Promise<Uint8Array> {
    const query = version ? `?v=${encodeURIComponent(String(version))}` : '';
    const path = `/api/pages/${id}/snapshot${query}`;
    const res = await ((!version && takeBoot(path)) ||
      fetch(path, {
        headers: { 'x-tab-id': TAB_ID },
        ...(version ? { cache: 'force-cache' as RequestCache } : {}),
      }));
    if (!res.ok) throw new ApiError(res.status, 'could not load this page');
    return new Uint8Array(await res.arrayBuffer());
  },
  versions: (id: string) => call<Version[]>('GET', `/api/pages/${id}/versions`),
  historyUsage: (id: string) =>
    call<{ versions: number; bytes: number; autoVersions: number; autoBytes: number; workspaceBytes: number; storageLimit: number | null }>('GET', `/api/pages/${id}/history-usage`),
  /** Removes history in steps of a few versions; call again while `remaining` is above zero. */
  clearHistory: (id: string, scope: 'auto' | 'all') => call<{ deleted: number; freed: number; remaining: number }>('DELETE', `/api/pages/${id}/versions?scope=${scope}`),
  deleteVersion: (id: string, vid: string) => call<void>('DELETE', `/api/pages/${id}/versions/${vid}`),
  saveVersion: (id: string) => call<Version>('POST', `/api/pages/${id}/versions`),
  async versionContent(id: string, vid: string): Promise<Uint8Array> {
    const res = await fetch(`/api/pages/${id}/versions/${vid}/content`);
    if (!res.ok) throw new ApiError(res.status, 'could not load this version');
    return new Uint8Array(await res.arrayBuffer());
  },
  restoreVersion: (id: string, vid: string) => call<void>('POST', `/api/pages/${id}/versions/${vid}/restore`),

  invalidateComments: () => forget('comments:'),
  invalidateMembers: () => forget('members:'),
  comments: (id: string) => cachedGet(`comments:${id}`, 2000, () => call<Comment[]>('GET', `/api/pages/${id}/comments`)),
  commentMembers: (id: string) => cachedGet(`members:${id}`, 5000, () => call<RegisteredMember[]>('GET', `/api/pages/${id}/comment-members`)),
  addComment: (id: string, body: string, opts: {
    quote?: string;
    quotePage?: number;
    quoteRects?: number[][];
    quotePdfUrl?: string;
    quotePdfFingerprint?: string;
    quoteColor?: string;
    quoteShape?: string;
    quoteStart?: number;
    quoteEnd?: number;
    threadId?: string;
    parentId?: string;
    mentionIds?: string[];
    visibility?: 'public' | 'mentioned';
  } = {}) =>
    afterWrite('comments:', call<Comment>('POST', `/api/pages/${id}/comments`, { body, ...opts })),
  editComment: (cid: string, body: string, mentionIds?: string[]) =>
    afterWrite('comments:', call<void>('PATCH', `/api/comments/${cid}`, { body, ...(mentionIds ? { mentionIds } : {}) })),
  /** Where highlights now sit after an edit, many in one request (the server answers quietly, with no live notice). */
  updateAnchors: (pageId: string, anchors: { id: string; start: number; end: number; quote?: string }[]) =>
    call<void>('PATCH', `/api/pages/${pageId}/anchors`, { anchors }),
  setCommentVisibility: (cid: string, visibility: 'public' | 'mentioned', mentionIds: string[] = []) => afterWrite('comments:', call<void>('PATCH', `/api/comments/${cid}`, { visibility, mentionIds })),
  setCommentStyle: (cid: string, style: { quoteColor?: string; quoteShape?: string }) => afterWrite('comments:', call<void>('PATCH', `/api/comments/${cid}`, style)),
  resolveComment: (cid: string, resolved: boolean) => afterWrite('comments:', call<void>('PATCH', `/api/comments/${cid}`, { resolved })),
  deleteComment: (cid: string) => afterWrite('comments:', call<void>('DELETE', `/api/comments/${cid}`)),
  inbox: () => call<{ notifications: Notification[] }>('GET', '/api/inbox'),
  notifications: () => call<Notification[]>('GET', '/api/notifications'),
  setNotificationRead: (nid: string, read: boolean) => call<void>('PATCH', `/api/notifications/${nid}`, { read }),
  messages: () => call<PrivateMessage[]>('GET', '/api/messages'),
  sendMessage: (recipientId: string, body: string) => call<PrivateMessage>('POST', '/api/messages', { recipientId, body }),
  setMessageRead: (id: string, read: boolean) => call<void>('PATCH', `/api/messages/${id}`, { read }),
  todos: () => call<Todo[]>('GET', '/api/todos'),
  addTodo: (title: string, sourceType?: string, sourceId?: string, references?: Todo['references']) => call<Todo>('POST', '/api/todos', { title, sourceType, sourceId, references }),
  setTodoCompleted: (id: string, completed: boolean) => call<void>('PATCH', `/api/todos/${id}`, { completed }),

  shares: (id: string, scopeType: ShareScopeType = 'page') =>
    call<Share[]>(
      'GET',
      scopeType === 'page' ? `/api/pages/${id}/shares` : scopeType === 'project' ? `/api/projects/${id}/shares` : `/api/workspaces/${id}/shares`
    ),
  createShare: (
    id: string,
    role: Role,
    includeSubpages: boolean,
    expiresInDays: number | null,
    opts?: { scopeType?: ShareScopeType }
  ) => {
    const scopeType = opts?.scopeType ?? 'page';
    const path =
      scopeType === 'page' ? `/api/pages/${id}/shares` : scopeType === 'project' ? `/api/projects/${id}/shares` : `/api/workspaces/${id}/shares`;
    return call<Share>('POST', path, { role, includeSubpages, expiresInDays });
  },
  updateShare: (token: string, patch: { role?: Role; includeSubpages?: boolean; expiresInDays?: number | null }) =>
    call<Share>('PATCH', `/api/shares/${token}`, patch),
  setPageShareRole: (id: string, role: 'inherit' | SharePageRole) =>
    call<{ id: string; share_role: SharePageRole | null }>('PATCH', `/api/pages/${id}/share-role`, { role }),
  deleteShare: (token: string) => call<void>('DELETE', `/api/shares/${token}`),
  openShare: (token: string) => call<OpenedShare>('GET', `/api/share/${token}`),

  settings: () => call<Settings>('GET', '/api/settings'),
  updateProfile: (patch: { name?: string; currentPassword?: string; newPassword?: string; avatar?: string }) =>
    afterWrite('members:', call<void>('PATCH', '/api/settings/profile', patch)),
  storages: (uid: string) => call<Storage[]>('GET', `/api/users/${uid}/storages`),
  createStorage: (uid: string, s: StorageInput) => call<Storage>('POST', `/api/users/${uid}/storages`, s),
  updateStorage: (sid: string, s: StorageInput) => call<Storage>('PATCH', `/api/storages/${sid}`, s),
  deleteStorage: (sid: string) => call<void>('DELETE', `/api/storages/${sid}`),
  testStorage: (sid: string | null, s: StorageInput) =>
    call<{ ok: boolean; message: string; missing?: boolean; created?: boolean }>('POST', sid ? `/api/storages/${sid}/test` : '/api/storages/test', s),
  setDefaultStorage: (uid: string, storageId: string | null) => call<void>('PUT', `/api/users/${uid}/default-storage`, { storageId }),
  setWorkspaceStorage: (uid: string, wid: string, storageId: string | null) =>
    call<void>('PUT', `/api/users/${uid}/workspaces/${wid}/storage`, { storageId }),

  migrateStep: (wid: string, body: { toStorageId: string; removeOld: boolean; start: boolean; skip: string[] }) =>
    call<{ moved: number; failed: { id: string; error: string }[]; remaining: number; done: boolean }>('POST', `/api/workspaces/${wid}/migrate`, body),
  backupStep: (wid: string, body: { storageId: string; folder?: string; state?: unknown }) =>
    call<{ folder: string; state: unknown; done: boolean; totals?: Record<string, number>; skipped?: { kind: string; id: string; name: string; reason: string }[] }>('POST', `/api/workspaces/${wid}/backup`, body),
  syncStorageStep: (wid: string, offset = 0) =>
    call<{ synced: number; nextOffset: number; total: number; done: boolean }>('POST', `/api/workspaces/${wid}/sync-storage`, { offset }),
  backups: (sid: string) => call<{ folder: string; complete: boolean; name?: string; exportedAt?: number; counts?: Record<string, number> }[]>('GET', `/api/storages/${sid}/backups`),
  scanStorage: (sid: string) => call<StorageScanResult>('GET', `/api/storages/${sid}/scan`),
  importStep: (body: { kind?: 'backup' | 'live'; storageId: string; folder: string; targetStorageId: string; name?: string; restoreMembers?: boolean; state?: unknown }) =>
    call<{ state: { workspaceId: string; failed: { kind: string; id: string; error: string }[] }; done: boolean; totals?: Record<string, number>; workspace?: { id: string; name: string } }>('POST', '/api/import', body),

  adminStats: () => call<AdminStats>('GET', '/api/admin/stats'),
  adminErrors: () => call<LoggedError[]>('GET', '/api/admin/errors'),
  adminClearErrors: () => call<void>('DELETE', '/api/admin/errors'),
  adminCleanMemory: () => call<{ expiredRows: number; queuedDeletes: number }>('POST', '/api/admin/clean'),
  /** Forgets what this tab and browser keep only for speed. */
  cleanBrowserMemory: async () => {
    forget('');
    await clearCachedPages();
  },
  adminOffloadCold: (minIdleDays = 30) => call<ColdOffloadResult>('POST', '/api/admin/maintenance/offload-cold', { minIdleDays }),
  adminUsers: () => call<AdminUser[]>('GET', '/api/admin/users'),
  adminCreateUser: (u: { email: string; name: string; password: string } & UserPatch) => call<{ id: string }>('POST', '/api/admin/users', u),
  adminUpdateUser: (uid: string, patch: UserPatch) => afterWrite('members:', call<void>('PATCH', `/api/admin/users/${uid}`, patch)),
  adminDeleteUser: (uid: string) => afterWrite('members:', call<void>('DELETE', `/api/admin/users/${uid}`)),
  adminCreateRecoveryLink: (uid: string, expiresInHours = 24) =>
    call<{ token: string; email: string; expires_at: number }>('POST', `/api/admin/users/${uid}/recovery-link`, { expiresInHours }),
  adminSharedStorages: () => call<SharedStorage[]>('GET', '/api/admin/shared-storages'),
  adminCreateSharedStorage: (s: StorageInput) => call<SharedStorage>('POST', '/api/admin/shared-storages', s),
  adminUpdateSharedStorage: (sid: string, s: StorageInput) => call<Storage>('PATCH', `/api/admin/shared-storages/${sid}`, s),
  adminDeleteSharedStorage: (sid: string) => call<void>('DELETE', `/api/admin/shared-storages/${sid}`),
  adminTestSharedStorage: (sid: string | null, s: StorageInput) =>
    call<{ ok: boolean; message: string; missing?: boolean; created?: boolean }>('POST', sid ? `/api/admin/shared-storages/${sid}/test` : '/api/admin/shared-storages/test', s),
  adminSetGrant: (sid: string, uid: string, limitBytes: number | null) => call<void>('PUT', `/api/admin/shared-storages/${sid}/grants/${uid}`, { limitBytes }),
  adminRemoveGrant: (sid: string, uid: string) => call<void>('DELETE', `/api/admin/shared-storages/${sid}/grants/${uid}`),
  adminLinks: () => call<RegistrationLink[]>('GET', '/api/admin/links'),
  adminWorkspaces: () => call<{ id: string; name: string }[]>('GET', '/api/admin/workspaces'),
  adminCreateLink: (l: { email?: string; role?: string; expiresInDays?: number | null; workspaceId?: string | null; workspaceRole?: string; storageId?: string | null; limitBytes?: number | null }) => call<RegistrationLink>('POST', '/api/admin/links', l),
  adminDeleteLink: (token: string) => call<void>('DELETE', `/api/admin/links/${enc(token)}`),

  files: (pageId: string) => call<FileInfo[]>('GET', `/api/pages/${pageId}/files`),
  downloadRemoteFile: (pageId: string, url: string, name?: string, referer?: string) =>
    call<FileInfo>('POST', `/api/pages/${pageId}/files/remote`, {
      url,
      ...(name ? { name } : {}),
      ...(referer ? { referer } : {}),
    }),
  deleteFile: (fid: string, force = false) => call<void>('DELETE', `/api/files/${fid}${force ? '?force=1' : ''}`),
  async updateFileHtml(fid: string, html: string): Promise<FileInfo> {
    const res = await fetch(`/api/files/${enc(fid)}`, {
      method: 'PUT',
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: html,
    });
    if (!res.ok) throw new ApiError(res.status, ((await res.json().catch(() => ({}))) as { error?: string }).error ?? 'failed to update HTML');
    return (await res.json()) as FileInfo;
  },
  async upload(pageId: string, file: File): Promise<FileInfo> {
    const res = await fetch(`/api/pages/${pageId}/files`, {
      method: 'POST',
      headers: { 'content-type': file.type || 'application/octet-stream', 'x-filename': encodeURIComponent(file.name) },
      body: file,
    });
    if (!res.ok) throw new ApiError(res.status, ((await res.json().catch(() => ({}))) as { error?: string }).error ?? 'upload failed');
    return (await res.json()) as FileInfo;
  },
};
