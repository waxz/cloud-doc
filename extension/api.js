const STORAGE_KEY = 'cloudDocSession';
const PREFS_KEY = 'cloudDocPrefs';

export class ApiError extends Error {
  constructor(status, message, data = {}) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

/** Loopback, link-local and LAN hosts, judged by the address as written (names that resolve there are not seen). */
export function isPrivateAddress(url) {
  let host;
  try {
    host = new URL(url).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return true;
  }
  if (host === 'localhost' || /\.(?:localhost|local|internal|lan|home\.arpa)$/.test(host)) return true;
  if (host.startsWith('[')) return /^\[(?:::|f[cd]|fe[89ab])/.test(host);
  return /^(?:0|10|127)\.|^169\.254\.|^192\.168\.|^172\.(?:1[6-9]|2\d|3[01])\./.test(host);
}

export function normalizeServerUrl(raw) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) throw new Error('Server URL is required');
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error('Enter a valid URL (e.g. https://notes.example.com or http://localhost:8787)');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Server URL must start with http:// or https://');
  }
  // The password and the session token travel with every sign-in and request.
  if (url.protocol === 'http:' && !isPrivateAddress(url.href)) {
    throw new Error('Use https:// (plain http is only allowed for localhost and local network addresses)');
  }
  return url.origin;
}

export async function getSession() {
  const res = await chrome.storage.local.get([STORAGE_KEY]);
  return res[STORAGE_KEY] || null;
}

export async function saveSession(session) {
  await chrome.storage.local.set({ [STORAGE_KEY]: session });
}

export async function clearSession() {
  await chrome.storage.local.remove([STORAGE_KEY]);
}

export async function getPrefs() {
  const res = await chrome.storage.local.get([PREFS_KEY]);
  return {
    lastServerUrl: 'http://localhost:8787',
    workspaceId: '',
    projectId: '',
    pageId: '',
    defaultWorkspaceId: '',
    pdfWorkspaceId: '',
    pdfProjectId: '',
    bookmarkWorkspaceId: '',
    bookmarkProjectId: '',
    bookmarkPageTitle: 'Bookmarks',
    scrapeWorkspaceId: '',
    scrapeProjectId: '',
    scrapeFolderTitle: 'Scraped HTML',
    scrapeFixUrls: true,
    scrapeDownloadMedia: false,
    dark: false,
    ...(res[PREFS_KEY] || {}),
  };
}

let prefsWriteChain = Promise.resolve();

export function savePrefs(patch) {
  prefsWriteChain = prefsWriteChain.then(async () => {
    const cur = await getPrefs();
    const next = { ...cur, ...patch };
    await chrome.storage.local.set({ [PREFS_KEY]: next });
    return next;
  });
  return prefsWriteChain;
}

const TAB_ID = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2);

async function request(method, path, body, opts = {}) {
  const session = opts.session ?? (await getSession());
  const serverUrl = opts.serverUrl ?? session?.serverUrl;
  const token = opts.token ?? session?.token;
  if (!serverUrl) throw new ApiError(401, 'Not signed in to a Cloud Doc server');

  const headers = {
    'x-tab-id': TAB_ID,
    ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(opts.headers || {}),
  };

  let payload;
  if (body instanceof Uint8Array || body instanceof ArrayBuffer || body instanceof Blob) {
    payload = body;
  } else if (body !== undefined) {
    headers['content-type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 60_000);
  let res;
  try {
    res = await fetch(`${serverUrl}${path}`, {
      method,
      headers,
      body: payload,
      cache: 'no-store',
      credentials: 'omit',
      signal: controller.signal,
    });
  } catch (err) {
    throw new ApiError(0, err?.name === 'AbortError' ? 'Request timed out' : `Could not reach ${serverUrl} (${err?.message || err})`);
  } finally {
    clearTimeout(timer);
  }

  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    if (res.status === 401 && !opts.skipClearOn401) {
      await clearSession().catch(() => undefined);
    }
    throw new ApiError(res.status, errBody.error || res.statusText || `HTTP ${res.status}`, errBody);
  }

  if (opts.rawResponse) return res;
  if (res.status === 204) return null;
  return res.json();
}

export const api = {
  async login(serverUrlRaw, email, password) {
    const serverUrl = normalizeServerUrl(serverUrlRaw);
    const data = await request(
      'POST',
      '/api/auth/token',
      { email, password },
      { serverUrl, token: '', skipClearOn401: true },
    );
    const session = {
      serverUrl,
      token: data.token,
      expiresAt: data.expiresAt,
      user: data.user,
      workspaces: data.workspaces || [],
      canCreateWorkspaces: !!data.canCreateWorkspaces,
    };
    await saveSession(session);
    await savePrefs({ lastServerUrl: serverUrl });
    return session;
  },

  async logout() {
    const session = await getSession();
    if (session?.token) {
      await request('POST', '/api/auth/logout', undefined, { session, skipClearOn401: true }).catch(() => undefined);
    }
    await clearSession();
  },

  async me() {
    const data = await request('GET', '/api/me');
    const session = await getSession();
    if (session) {
      await saveSession({
        ...session,
        user: data.user,
        workspaces: data.workspaces || [],
        canCreateWorkspaces: !!data.canCreateWorkspaces,
      });
    }
    return data;
  },

  tree: (workspaceId) => request('GET', `/api/workspaces/${encodeURIComponent(workspaceId)}/tree`),
  workspaceFiles: (workspaceId) => request('GET', `/api/workspaces/${encodeURIComponent(workspaceId)}/files`),
  workspacePdfNotes: (workspaceId, { includeHtml = false } = {}) =>
    request('GET', `/api/workspaces/${encodeURIComponent(workspaceId)}/pdf-notes${includeHtml ? '?includeHtml=1' : ''}`),
  workspaceClips: (workspaceId, { q = '', kind = 'all', keyword = '' } = {}) => {
    const qs = new URLSearchParams();
    if (q) qs.set('q', q);
    if (kind && kind !== 'all') qs.set('kind', kind);
    if (keyword) qs.set('keyword', keyword);
    const suffix = qs.toString();
    return request('GET', `/api/workspaces/${encodeURIComponent(workspaceId)}/clips${suffix ? `?${suffix}` : ''}`);
  },
  deleteClip: (clipId) => request('DELETE', `/api/clips/${encodeURIComponent(clipId)}`),
  createPage: (projectId, title, parentId = null) =>
    request('POST', `/api/projects/${encodeURIComponent(projectId)}/pages`, { parentId, title }),
  page: (pageId) => request('GET', `/api/pages/${encodeURIComponent(pageId)}`),
  pageBody: (pageId) => request('GET', `/api/pages/${encodeURIComponent(pageId)}/body`),
  updatePageBody: (pageId, data) => request('PUT', `/api/pages/${encodeURIComponent(pageId)}/body`, data),
  async pageSnapshot(pageId) {
    const res = await request('GET', `/api/pages/${encodeURIComponent(pageId)}/snapshot`, undefined, { rawResponse: true, timeoutMs: 60_000 });
    return new Uint8Array(await res.arrayBuffer());
  },
  syncPageDoc: (pageId, updateBytes, stateVectorBytes) =>
    request('POST', `/api/pages/${encodeURIComponent(pageId)}/sync`, {
      update: bytesToBase64(updateBytes),
      ...(stateVectorBytes ? { stateVector: bytesToBase64(stateVectorBytes) } : {}),
    }),
  comments: (pageId) => request('GET', `/api/pages/${encodeURIComponent(pageId)}/comments`),
  addComment: (pageId, body, opts = {}) =>
    request('POST', `/api/pages/${encodeURIComponent(pageId)}/comments`, { body, ...opts }),
  editComment: (commentId, body) =>
    request('PATCH', `/api/comments/${encodeURIComponent(commentId)}`, { body }),
  setCommentStyle: (commentId, style) =>
    request('PATCH', `/api/comments/${encodeURIComponent(commentId)}`, style),
  resolveComment: (commentId, resolved) =>
    request('PATCH', `/api/comments/${encodeURIComponent(commentId)}`, { resolved }),
  deleteComment: (commentId) =>
    request('DELETE', `/api/comments/${encodeURIComponent(commentId)}`),
  appendNote: (pageId, content, title) =>
    request('POST', `/api/pages/${encodeURIComponent(pageId)}/append`, { content, ...(title !== undefined ? { title } : {}) }),
  pageFiles: (pageId) => request('GET', `/api/pages/${encodeURIComponent(pageId)}/files`),
  uploadPdf: (pageId, filename, bytes) =>
    request('POST', `/api/pages/${encodeURIComponent(pageId)}/files`, bytes, {
      headers: {
        'content-type': 'application/pdf',
        'x-filename': encodeURIComponent(filename || 'document.pdf'),
      },
      timeoutMs: 120_000,
    }),
  uploadFile: async (pageId, file) => {
    const bytes = new Uint8Array(await file.arrayBuffer());
    return request('POST', `/api/pages/${encodeURIComponent(pageId)}/files`, bytes, {
      headers: {
        'content-type': file.type || 'application/octet-stream',
        'x-filename': encodeURIComponent(file.name || 'file'),
      },
      timeoutMs: 120_000,
    });
  },
  uploadAsset: (pageId, filename, bytes, mime = 'application/octet-stream') =>
    request('POST', `/api/pages/${encodeURIComponent(pageId)}/files`, bytes, {
      headers: {
        'content-type': mime || 'application/octet-stream',
        'x-filename': encodeURIComponent(filename || 'asset'),
      },
      timeoutMs: 120_000,
    }),
  uploadHtml: (pageId, filename, htmlText) => {
    const bytes = new TextEncoder().encode(String(htmlText || ''));
    return request('POST', `/api/pages/${encodeURIComponent(pageId)}/files`, bytes, {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'x-filename': encodeURIComponent(filename || 'page.html'),
      },
      timeoutMs: 120_000,
    });
  },
  downloadRemoteFile: (pageId, url, name, referer) =>
    request(
      'POST',
      `/api/pages/${encodeURIComponent(pageId)}/files/remote`,
      { url, ...(name ? { name } : {}), ...(referer ? { referer } : {}) },
      { timeoutMs: 120_000 },
    ),
  downloadRemotePdf: (pageId, url, name) =>
    request('POST', `/api/pages/${encodeURIComponent(pageId)}/files/remote`, { url, ...(name ? { name } : {}) }, { timeoutMs: 120_000 }),
  insertPdfBlock: (pageId, url, name, caption = '') =>
    request('POST', `/api/pages/${encodeURIComponent(pageId)}/blocks/pdf`, { url, name, caption }),
  insertHtmlBlock: (pageId, url, name, sourceUrl = '', caption = '', keywords = [], title = '') =>
    request('POST', `/api/pages/${encodeURIComponent(pageId)}/blocks/html`, {
      url,
      name,
      sourceUrl,
      caption,
      ...(keywords?.length ? { keywords } : {}),
      ...(title ? { title } : {}),
    }),
  /** Null when the address isn't bookmarked, or the server is too old to say. */
  async lookUpBookmark(workspaceId, url) {
    try {
      return (await request('GET', `/api/workspaces/${encodeURIComponent(workspaceId)}/bookmarks/lookup?url=${encodeURIComponent(url)}`))?.bookmark || null;
    } catch (err) {
      if (err?.status === 404) return null;
      throw err;
    }
  },
  insertBookmark: (pageId, { url, title, note = '', keywords = [], replaceNote = false }) =>
    request('POST', `/api/pages/${encodeURIComponent(pageId)}/blocks/bookmark`, {
      url,
      title,
      note,
      ...(keywords?.length ? { keywords } : {}),
      ...(replaceNote ? { replaceNote: true } : {}),
    }),
  deleteFile: (fileId) =>
    request('DELETE', `/api/files/${encodeURIComponent(fileId)}`),
  updateFileHtml: (fileId, htmlText) =>
    request('PUT', `/api/files/${encodeURIComponent(fileId)}`, new TextEncoder().encode(String(htmlText || '')), {
      headers: { 'content-type': 'text/html; charset=utf-8' },
      timeoutMs: 120_000,
    }),
  /** True only when the server says this file no longer exists. Reads one byte at most. */
  async fileGone(filePathOrUrl) {
    const raw = String(filePathOrUrl || '').trim();
    const path = /^https?:/.test(raw) ? new URL(raw).pathname : raw;
    try {
      const res = await request('GET', normalizeCloudFilePath(path), undefined, { rawResponse: true, headers: { range: 'bytes=0-0' } });
      await res.body?.cancel();
      return false;
    } catch (err) {
      return err?.status === 404 || err?.status === 410;
    }
  },
  async fetchFileBytes(filePathOrUrl) {
    const session = await getSession();
    if (!session?.serverUrl) throw new ApiError(401, 'Not signed in');
    const raw = String(filePathOrUrl || '').trim();
    const path = raw.startsWith('http://') || raw.startsWith('https://')
      ? (() => {
          const u = new URL(raw);
          return normalizeCloudFilePath(u.pathname) + u.search;
        })()
      : normalizeCloudFilePath(raw);
    const res = await request('GET', path, undefined, { rawResponse: true, timeoutMs: 120_000 });
    return new Uint8Array(await res.arrayBuffer());
  },
};

export function safeDecodeURIComponent(raw) {
  if (!raw || typeof raw !== 'string') return '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export function normalizeCloudFilePath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return '';
  if (!rawPath.startsWith('/api/files/')) return rawPath;
  const qIdx = rawPath.indexOf('?');
  const pathOnly = qIdx >= 0 ? rawPath.slice(0, qIdx) : rawPath;
  const query = qIdx >= 0 ? rawPath.slice(qIdx) : '';
  const encodedPath = pathOnly
    .split('/')
    .map((seg, i) => (i === 0 ? '' : encodeURIComponent(safeDecodeURIComponent(seg))))
    .join('/');
  return `${encodedPath}${query}`;
}

export function canonicalPdfUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('local:')) {
    return `local:${safeDecodeURIComponent(trimmed.slice(6))}`;
  }
  if (trimmed.startsWith('/api/files/')) {
    return normalizeCloudFilePath(trimmed.split('#')[0]);
  }
  try {
    const u = new URL(trimmed);
    if (u.pathname.startsWith('/api/files/')) {
      u.pathname = normalizeCloudFilePath(u.pathname);
    }
    u.hash = '';
    return u.href;
  } catch {
    return trimmed;
  }
}

export function isHttpUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const u = new URL(rawUrl.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

export function isPdfUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('chrome-extension://')) return false;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:' && u.protocol !== 'file:') return false;
    const p = safeDecodeURIComponent(u.pathname).toLowerCase();
    if (p.endsWith('.pdf') || (p.includes('/api/files/') && p.includes('.pdf'))) return true;
    // Extensionless PDF endpoints (e.g. https://arxiv.org/pdf/2407.21781, https://dl.acm.org/doi/pdf/..., https://openreview.net/pdf?id=...)
    if (/(?:^|\/)pdf(?:\/|$)/i.test(p)) return true;
    for (const [k, v] of u.searchParams.entries()) {
      const kl = k.toLowerCase();
      const vl = safeDecodeURIComponent(v).toLowerCase();
      if ((kl === 'format' || kl === 'type' || kl === 'output' || kl === 'download') && vl === 'pdf') return true;
      if ((kl === 'file' || kl === 'filename' || kl === 'doc' || kl === 'name') && vl.endsWith('.pdf')) return true;
    }
    return false;
  } catch {
    return false;
  }
}

/** Derives a clean `.pdf` filename from a URL (handles extensionless paths like arXiv `/pdf/2407.21781`). */
export function pdfDisplayNameFromUrl(rawUrl, fallback = 'document.pdf') {
  if (!rawUrl || typeof rawUrl !== 'string') return fallback;
  try {
    const u = new URL(rawUrl.trim());
    const segs = u.pathname.split('/').filter(Boolean);
    let base = segs.length ? safeDecodeURIComponent(segs[segs.length - 1]) : '';
    if (!base || base.toLowerCase() === 'pdf') {
      const param = u.searchParams.get('filename') || u.searchParams.get('file') || u.searchParams.get('id') || u.searchParams.get('paper');
      if (param) base = safeDecodeURIComponent(param);
    }
    base = String(base || '').replace(/[\\/:*?"<>|]+/g, '_').trim();
    if (!base || base.toLowerCase() === 'pdf') return fallback;
    return /\.pdf$/i.test(base) ? base : `${base}.pdf`;
  } catch {
    const rawLast = safeDecodeURIComponent(rawUrl.split('?')[0].split('#')[0].split('/').pop() || '');
    if (!rawLast) return fallback;
    return /\.pdf$/i.test(rawLast) ? rawLast : `${rawLast}.pdf`;
  }
}

/** Checks whether raw bytes start with a `%PDF-` header (within the first 1024 bytes per spec). */
export function hasPdfMagicBytes(bytes) {
  if (!bytes || bytes.byteLength < 5) return false;
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const limit = Math.min(view.byteLength - 5, 1024);
  for (let i = 0; i <= limit; i++) {
    if (
      view[i] === 0x25 && // %
      view[i + 1] === 0x50 && // P
      view[i + 2] === 0x44 && // D
      view[i + 3] === 0x46 && // F
      view[i + 4] === 0x2d // -
    ) {
      return true;
    }
  }
  return false;
}

/** Parses filename from a `Content-Disposition` header if present. */
export function filenameFromContentDisposition(header) {
  if (!header || typeof header !== 'string') return '';
  const utf8 = /filename\*\s*=\s*UTF-8''([^;\s]+)/i.exec(header);
  if (utf8?.[1]) return safeDecodeURIComponent(utf8[1].replace(/^["']|["']$/g, '')).trim();
  const basic = /filename\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(header);
  return String(basic?.[1] || basic?.[2] || '').trim();
}

/** Lightweight HEAD / Range probe to detect PDF URLs served without `.pdf` in the URL path. */
export async function probePdfUrl(rawUrl, { timeoutMs = 2000 } = {}) {
  if (!isHttpUrl(rawUrl)) return false;
  const hasPdfHeaders = (res) => {
    const ctype = (res.headers.get('content-type') || '').toLowerCase();
    if (ctype.includes('application/pdf') || ctype.includes('application/x-pdf')) return true;
    const cd = filenameFromContentDisposition(res.headers.get('content-disposition'));
    return /\.pdf$/i.test(cd);
  };
  const tryFetch = async (init) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetch(rawUrl, { credentials: 'omit', signal: ctrl.signal, ...init });
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
  const head = await tryFetch({ method: 'HEAD' });
  if (head) {
    if (hasPdfHeaders(head)) return true;
    const ctype = (head.headers.get('content-type') || '').toLowerCase();
    if (head.ok && (ctype.includes('text/html') || ctype.includes('application/xhtml'))) return false;
  }
  const ranged = await tryFetch({ method: 'GET', headers: { Range: 'bytes=0-1023' } });
  if (!ranged || (!ranged.ok && ranged.status !== 206)) return false;
  if (hasPdfHeaders(ranged)) return true;
  const bytes = new Uint8Array(await ranged.arrayBuffer().catch(() => new ArrayBuffer(0)));
  return hasPdfMagicBytes(bytes);
}

export function isHtmlUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('chrome-extension://')) return false;
  if (trimmed.startsWith('local:')) {
    return /\.html?$/i.test(safeDecodeURIComponent(trimmed.slice(6)));
  }
  try {
    const u = new URL(trimmed, 'http://local.invalid');
    const p = safeDecodeURIComponent(u.pathname).toLowerCase();
    return p.endsWith('.html') || p.endsWith('.htm');
  } catch {
    return false;
  }
}

export function extractCloudDocFilePath(rawUrl, serverUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('/api/files/')) return normalizeCloudFilePath(trimmed.split('#')[0]);
  try {
    const u = new URL(trimmed);
    if (serverUrl && u.origin === new URL(serverUrl).origin && u.pathname.startsWith('/api/files/')) {
      return normalizeCloudFilePath(u.pathname);
    }
  } catch {
    // ignore
  }
  return null;
}

const CLOUD_FILE_ID_RE = /\/api\/files\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i;

export function extractCloudDocFileId(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  return CLOUD_FILE_ID_RE.exec(rawUrl)?.[1]?.toLowerCase() || '';
}

export async function ensureHostPermission(rawUrl) {
  if (!chrome?.permissions || !rawUrl) return true;
  let originPattern;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return true;
    originPattern = `${u.origin}/*`;
  } catch {
    return true;
  }
  try {
    const granted = await chrome.permissions.contains({ origins: [originPattern] });
    if (granted) return true;
    return await chrome.permissions.request({ origins: [originPattern] });
  } catch {
    return true;
  }
}

export function bytesToBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function base64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function openExtensionPage(pageFile, params = {}) {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
  }
  const query = qs.toString();
  const url = chrome.runtime.getURL(`${pageFile}${query ? `?${query}` : ''}`);
  return chrome.tabs.create({ url });
}

export function openViewerTab(params = {}) {
  return openExtensionPage('viewer.html', params);
}

export function openNoteEditorTab(params = {}) {
  return openExtensionPage('note-editor.html', params);
}

const PROGRESS_KEY = 'cloudDocReadingProgress';
const SESSIONS_KEY = 'cloudDocPdfSessions';
const HIDDEN_MANAGER_KEY = 'cloudDocHiddenManager';

function progressKeysFor({ fingerprint, fileId, pdfUrl, extraUrls }) {
  const keys = [];
  const addUrl = (raw) => {
    const norm = canonicalPdfUrl(raw);
    if (norm && !keys.includes(`url:${norm}`)) keys.push(`url:${norm}`);
    if (raw && raw !== norm && !keys.includes(`url:${raw}`)) keys.push(`url:${raw}`);
  };
  if (fingerprint) keys.push(`fp:${fingerprint}`);
  if (fileId) keys.push(`fid:${fileId.toLowerCase()}`);
  addUrl(pdfUrl);
  if (Array.isArray(extraUrls)) {
    for (const u of extraUrls) addUrl(u);
  }
  return keys;
}

export async function getReadingProgressMap() {
  const res = await chrome.storage.local.get([PROGRESS_KEY]);
  return res[PROGRESS_KEY] || {};
}

export function lookupReadingProgress(map, identity) {
  const keys = progressKeysFor(identity || {});
  if (!keys.length || !map) return null;
  let best = null;
  for (const k of keys) {
    const entry = map[k];
    if (!entry || !Number.isInteger(entry.page) || entry.page < 1) continue;
    if (!best || (entry.updatedAt || 0) > (best.updatedAt || 0)) {
      best = entry;
    }
  }
  return best;
}

export async function getReadingProgress(identity) {
  const keys = progressKeysFor(identity || {});
  if (!keys.length) return null;
  const map = await getReadingProgressMap();
  return lookupReadingProgress(map, identity);
}

export async function saveReadingProgress(identity, progress) {
  const keys = progressKeysFor(identity);
  if (!keys.length) return;
  const res = await chrome.storage.local.get([PROGRESS_KEY]);
  const map = { ...(res[PROGRESS_KEY] || {}) };
  const entry = {
    page: Math.max(1, Math.round(progress.page || 1)),
    pageOffset: Math.min(1, Math.max(0, Number(progress.pageOffset) || 0)),
    totalPages: Math.max(0, Math.round(progress.totalPages || 0)),
    zoom: progress.zoom || null,
    updatedAt: Date.now(),
  };
  for (const k of keys) map[k] = entry;
  const entries = Object.entries(map);
  if (entries.length > 240) {
    entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
    await chrome.storage.local.set({ [PROGRESS_KEY]: Object.fromEntries(entries.slice(0, 200)) });
  } else {
    await chrome.storage.local.set({ [PROGRESS_KEY]: map });
  }
}

export async function removeReadingProgress(identity, { keepIfUsedBySessions = true } = {}) {
  const keys = progressKeysFor(identity || {});
  if (!keys.length) return;
  const keepKeys = new Set();
  if (keepIfUsedBySessions) {
    const remaining = await listPdfSessions();
    for (const s of remaining) {
      for (const k of progressKeysFor(s)) keepKeys.add(k);
    }
  }
  const res = await chrome.storage.local.get([PROGRESS_KEY]);
  const map = { ...(res[PROGRESS_KEY] || {}) };
  let changed = false;
  for (const k of keys) {
    if (keepKeys.has(k)) continue;
    if (k in map) {
      delete map[k];
      changed = true;
    }
  }
  if (changed) {
    await chrome.storage.local.set({ [PROGRESS_KEY]: map });
  }
}

export function pdfSessionIdFor({ fingerprint, fileId, pdfUrl, pageId }) {
  const normUrl = canonicalPdfUrl(pdfUrl);
  const docKey = fingerprint || (fileId ? `fid:${fileId.toLowerCase()}` : normUrl || 'unknown');
  return `${docKey}::${pageId || ''}`;
}

export function samePdfSessionTarget(a, b) {
  if (!a || !b) return false;
  if (a.id && b.id && a.id === b.id) return true;
  if ((a.pageId || '') !== (b.pageId || '')) return false;
  const aUrl = canonicalPdfUrl(a.pdfUrl);
  const bUrl = canonicalPdfUrl(b.pdfUrl);
  return (
    (!!a.fingerprint && !!b.fingerprint && a.fingerprint === b.fingerprint) ||
    (!!a.fileId && !!b.fileId && a.fileId.toLowerCase() === b.fileId.toLowerCase()) ||
    (!!aUrl && !!bUrl && aUrl === bUrl)
  );
}

export async function listPdfSessions() {
  const res = await chrome.storage.local.get([SESSIONS_KEY]);
  const list = Array.isArray(res[SESSIONS_KEY]) ? res[SESSIONS_KEY] : [];
  return list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export async function upsertPdfSession(item) {
  const id = item.id || pdfSessionIdFor(item);
  const list = await listPdfSessions();
  const cleanName = String(item.name || '').replace(/^local:/, '').trim().toLowerCase();
  const itemAsUnbound = { ...item, id: '', pageId: '' };
  // Deduplicate matching entries for the same PDF + page (and any stale unlinked/legacy entry for the same PDF)
  const filtered = list.filter((s) => {
    if (samePdfSessionTarget(s, { ...item, id })) return false;
    // When saving a bound session, remove any stale unbound session for the same PDF
    if (item.pageId && !s.pageId && samePdfSessionTarget({ ...s, id: '', pageId: '' }, itemAsUnbound)) {
      return false;
    }
    // Upgrade legacy local session that lacked fingerprint/fileId when same pageId & filename
    if (
      cleanName &&
      !s.fingerprint &&
      !s.fileId &&
      (s.pageId || '') === (item.pageId || '') &&
      String(s.pdfUrl || '').startsWith('local:') &&
      String(s.name || '').replace(/^local:/, '').trim().toLowerCase() === cleanName
    ) {
      return false;
    }
    return true;
  });
  const next = [{ ...item, id, updatedAt: Date.now() }, ...filtered].slice(0, 60);
  await chrome.storage.local.set({ [SESSIONS_KEY]: next });
  return next;
}

export async function removePdfSession(target) {
  const criteria = typeof target === 'string' ? { id: target } : (target || {});
  const idsToRemove = new Set(Array.isArray(criteria.matchingLocalIds) ? criteria.matchingLocalIds : []);
  if (criteria.id) idsToRemove.add(criteria.id);
  const list = await listPdfSessions();
  const next = list.filter((s) => {
    if (idsToRemove.has(s.id)) return false;
    if (samePdfSessionTarget(s, criteria)) return false;
    return true;
  });
  await chrome.storage.local.set({ [SESSIONS_KEY]: next });
  return next;
}

export async function listHiddenManagerKeys() {
  const res = await chrome.storage.local.get([HIDDEN_MANAGER_KEY]);
  return Array.isArray(res[HIDDEN_MANAGER_KEY]) ? res[HIDDEN_MANAGER_KEY] : [];
}

export async function hideManagerKey(key) {
  if (!key) return;
  const list = await listHiddenManagerKeys();
  if (!list.includes(key)) {
    await chrome.storage.local.set({ [HIDDEN_MANAGER_KEY]: [key, ...list].slice(0, 200) });
  }
}

export async function unhideManagerKeys(keys) {
  const toRemove = new Set((Array.isArray(keys) ? keys : [keys]).filter(Boolean));
  if (!toRemove.size) return;
  const list = await listHiddenManagerKeys();
  const next = list.filter((k) => !toRemove.has(k));
  if (next.length !== list.length) {
    await chrome.storage.local.set({ [HIDDEN_MANAGER_KEY]: next });
  }
}

export async function clearHiddenManagerKeys() {
  await chrome.storage.local.remove([HIDDEN_MANAGER_KEY]);
}

/**
 * Group thread replies into a parentId -> sorted child array Map.
 * Any reply missing a valid in-thread parent (or pointing to itself) attaches to rootId.
 */
export function groupRepliesByParent(rootId, replies) {
  const validIds = new Set([rootId]);
  for (const r of replies) {
    if (r?.id) validIds.add(r.id);
  }
  const kids = new Map();
  for (const r of replies) {
    if (!r || r.id === rootId) continue;
    const parent = r.parent_id && r.parent_id !== r.id && validIds.has(r.parent_id)
      ? r.parent_id
      : rootId;
    if (!kids.has(parent)) kids.set(parent, []);
    kids.get(parent).push(r);
  }
  for (const bucket of kids.values()) {
    bucket.sort((a, b) => (a.created_at || 0) - (b.created_at || 0));
  }
  return kids;
}

function normalizeMatchName(raw) {
  return safeDecodeURIComponent(String(raw || ''))
    .replace(/^local:/, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function matchCloudPdfFile(files, { fileId = '', name = '', pageId = '' } = {}) {
  const pdfs = (files || []).filter(
    (f) => f && (f.mime === 'application/pdf' || String(f.name || '').toLowerCase().endsWith('.pdf')),
  );
  if (!pdfs.length) return null;

  const cleanFid = String(fileId || '').trim().toLowerCase();
  if (cleanFid) {
    const byId = pdfs.find((f) => String(f.id || '').toLowerCase() === cleanFid);
    if (byId) return byId;
  }

  const cleanName = normalizeMatchName(name);
  const onPage = pageId
    ? pdfs.filter((f) => Array.isArray(f.used_in) && f.used_in.some((p) => p.id === pageId))
    : [];

  if (cleanName && onPage.length) {
    const exactOnPage = onPage.find((f) => normalizeMatchName(f.name) === cleanName);
    if (exactOnPage) return exactOnPage;
  }

  if (cleanName) {
    const byName = pdfs.filter((f) => normalizeMatchName(f.name) === cleanName);
    if (byName.length >= 1) {
      byName.sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
      return byName[0];
    }
  }

  if (onPage.length === 1) {
    return onPage[0];
  }

  return null;
}

const PDF_CACHE_DB = 'cloudDocPdfCache';
const PDF_CACHE_STORE = 'pdfs';
const PDF_CACHE_MAX_ENTRIES = 16;
const PDF_CACHE_MAX_BYTES = 1024 * 1024 * 1024;

function openPdfCacheDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(PDF_CACHE_DB, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(PDF_CACHE_STORE)) {
          db.createObjectStore(PDF_CACHE_STORE, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function pdfCacheKey({ fingerprint = '', name = '' } = {}) {
  if (fingerprint) return `fp:${fingerprint}`;
  const cleanName = String(name || '').replace(/^local:/, '').trim().toLowerCase();
  return cleanName ? `name:${cleanName}` : '';
}

function listPdfCacheMeta(db) {
  return new Promise((resolve) => {
    const meta = [];
    try {
      const tx = db.transaction(PDF_CACHE_STORE, 'readonly');
      const req = tx.objectStore(PDF_CACHE_STORE).openCursor();
      req.onsuccess = () => {
        const cur = req.result;
        if (!cur) return resolve(meta);
        const v = cur.value || {};
        meta.push({
          key: v.key,
          fingerprint: v.fingerprint || '',
          name: v.name || '',
          nameLower: v.nameLower || '',
          size: Number(v.size) || v.blob?.size || v.buffer?.byteLength || 0,
          updatedAt: v.updatedAt || 0,
        });
        cur.continue();
      };
      req.onerror = () => resolve(meta);
    } catch {
      resolve(meta);
    }
  });
}

function getPdfCacheRecord(db, key) {
  if (!key) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(PDF_CACHE_STORE, 'readonly');
      const req = tx.objectStore(PDF_CACHE_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function cacheLocalPdf({ fingerprint = '', name = '', bytes }) {
  if (!(bytes instanceof Uint8Array) || !bytes.byteLength) return false;
  const cleanName = String(name || '').replace(/^local:/, '').trim();
  const key = pdfCacheKey({ fingerprint, name: cleanName });
  if (!key) return false;
  const db = await openPdfCacheDb();
  if (!db) return false;

  try {
    const existing = await listPdfCacheMeta(db);
    const blob = typeof Blob !== 'undefined' ? new Blob([bytes], { type: 'application/pdf' }) : null;
    const nextEntry = {
      key,
      fingerprint: fingerprint || '',
      name: cleanName,
      nameLower: cleanName.toLowerCase(),
      size: bytes.byteLength,
      updatedAt: Date.now(),
      ...(blob ? { blob } : { buffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) }),
    };

    const staleKeys = new Set();
    if (fingerprint && cleanName) {
      staleKeys.add(`name:${cleanName.toLowerCase()}`);
    }
    const kept = existing
      .filter((r) => r.key !== key && !staleKeys.has(r.key))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    let totalBytes = nextEntry.size;
    let keptCount = 1;
    for (const r of kept) {
      if (keptCount < PDF_CACHE_MAX_ENTRIES && totalBytes + r.size <= PDF_CACHE_MAX_BYTES) {
        totalBytes += r.size;
        keptCount++;
      } else {
        staleKeys.add(r.key);
      }
    }

    await new Promise((resolve, reject) => {
      const tx = db.transaction(PDF_CACHE_STORE, 'readwrite');
      const store = tx.objectStore(PDF_CACHE_STORE);
      for (const k of staleKeys) store.delete(k);
      store.put(nextEntry);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    return true;
  } catch {
    return false;
  } finally {
    db.close();
  }
}

export async function getCachedLocalPdf({ fingerprint = '', name = '' } = {}) {
  const cleanName = String(name || '').replace(/^local:/, '').trim().toLowerCase();
  if (!fingerprint && !cleanName) return null;
  const db = await openPdfCacheDb();
  if (!db) return null;

  try {
    let hit = fingerprint ? await getPdfCacheRecord(db, `fp:${fingerprint}`) : null;
    if (!hit && cleanName) {
      hit = await getPdfCacheRecord(db, `name:${cleanName}`);
    }
    if (!hit && cleanName) {
      const meta = await listPdfCacheMeta(db);
      const byName = meta
        .filter((r) => r.nameLower === cleanName)
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
      if (byName?.key) hit = await getPdfCacheRecord(db, byName.key);
    }
    if (!hit) return null;
    const rawBytes = hit.blob
      ? new Uint8Array(await hit.blob.arrayBuffer())
      : hit.buffer
        ? new Uint8Array(hit.buffer)
        : null;
    if (!rawBytes?.byteLength) return null;
    return {
      name: hit.name || name || 'document.pdf',
      fingerprint: hit.fingerprint || '',
      bytes: rawBytes,
    };
  } catch {
    return null;
  } finally {
    db.close();
  }
}

export async function removeCachedLocalPdf({ fingerprint = '', name = '' } = {}) {
  const cleanName = String(name || '').replace(/^local:/, '').trim().toLowerCase();
  if (!fingerprint && !cleanName) return;
  const db = await openPdfCacheDb();
  if (!db) return;

  try {
    const meta = await listPdfCacheMeta(db);
    const toDelete = meta
      .filter((r) => (fingerprint && r.fingerprint === fingerprint) || (cleanName && r.nameLower === cleanName))
      .map((r) => r.key);
    if (!toDelete.length) return;
    await new Promise((resolve) => {
      const tx = db.transaction(PDF_CACHE_STORE, 'readwrite');
      const store = tx.objectStore(PDF_CACHE_STORE);
      for (const k of toDelete) store.delete(k);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } finally {
    db.close();
  }
}
