import { ApiError, api, type ScannedWorkspace } from './api';
const COLORS = ['#e8590c', '#2f9e44', '#1971c2', '#9c36b5', '#c2255c', '#0c8599', '#f08c00', '#5f3dc4'];

/** A stable cursor/avatar color per person. */
export function colorFor(key: string): string {
  let h = 0;
  for (const c of key) h = (h * 31 + c.charCodeAt(0)) | 0;
  return COLORS[Math.abs(h) % COLORS.length]!;
}

export function timeAgo(ms: number): string {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;
  return `${(n / 1073741824).toFixed(1)} GB`;
}

/**
 * Calls `fn` every `ms` while the tab is visible, and when the tab comes back or the window
 * is focused, but never twice within `minGap` ms. Keeps background tabs from burning the
 * Worker request quota. Returns a cleanup function.
 */
export function pollWhenVisible(fn: () => void, ms: number, minGap = ms / 2): () => void {
  let last = Date.now();
  const run = () => {
    if (document.visibilityState === 'hidden' || Date.now() - last < minGap) return;
    last = Date.now();
    fn();
  };
  const timer = window.setInterval(run, ms);
  document.addEventListener('visibilitychange', run);
  window.addEventListener('focus', run);
  return () => {
    window.clearInterval(timer);
    document.removeEventListener('visibilitychange', run);
    window.removeEventListener('focus', run);
  };
}

/** Trailing-edge debounce: bursts of calls become one, `ms` after the last. */
export function debounced<A extends unknown[]>(fn: (...args: A) => void, ms: number): ((...args: A) => void) & { cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const wrapped = (...args: A) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
  wrapped.cancel = () => clearTimeout(timer);
  return wrapped;
}

/** Pages the user starred, kept in this browser. */
const FAVORITES_KEY = 'cloud-doc-favorites';
export function getFavorites(): string[] {
  try {
    const list = JSON.parse(localStorage.getItem(FAVORITES_KEY) ?? '[]');
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}
export function toggleFavorite(pageId: string): boolean {
  const list = getFavorites();
  const on = !list.includes(pageId);
  try {
    localStorage.setItem(FAVORITES_KEY, JSON.stringify(on ? [...list, pageId] : list.filter((id) => id !== pageId)));
  } catch {
    /* storage unavailable: the star just won't stick */
  }
  window.dispatchEvent(new CustomEvent('cloud-doc-favorites'));
  return on;
}

/** Saves text as a file download. */
export function download(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** A search result to jump to once its page is open: which occurrence of the words, plus context to check it. */
export interface FindRequest {
  pageId: string;
  words: string[];
  n: number;
  before: string;
  text: string;
}
let pendingFind: FindRequest | null = null;
export function requestFind(request: FindRequest): void {
  pendingFind = request;
  window.dispatchEvent(new CustomEvent('cloud-doc-find'));
}
export const hasPendingFind = (pageId: string): boolean => pendingFind?.pageId === pageId;
export function takeFind(pageId: string): FindRequest | null {
  if (!pendingFind || pendingFind.pageId !== pageId) return null;
  const request = pendingFind;
  pendingFind = null;
  return request;
}

/** Where each highlight thread sits in the open page (px from the top of the document), for ordering the Highlights panel. */
export const highlightPositions: { current: Record<string, number> } = { current: {} };

export type HighlightOrder = 'newest' | 'oldest' | 'position';
const ORDER_KEY = 'cloud-doc-highlight-order';
export function getHighlightOrder(): HighlightOrder {
  try {
    const v = localStorage.getItem(ORDER_KEY);
    return v === 'oldest' || v === 'position' ? v : 'newest';
  } catch {
    return 'newest';
  }
}
export function setHighlightOrder(order: HighlightOrder): void {
  try {
    localStorage.setItem(ORDER_KEY, order);
  } catch {
    /* the choice just won't be remembered */
  }
}

const clampWidth = (value: number, min: number, max: number) => Math.min(max, Math.max(min, Math.round(value)));

/** Reads a clamped pixel width remembered in `localStorage`. */
export function readStoredWidth(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = Number(localStorage.getItem(key));
    return Number.isFinite(raw) && raw > 0 ? clampWidth(raw, min, max) : fallback;
  } catch {
    return fallback;
  }
}

/** Saves a clamped pixel width in `localStorage`. */
export function saveStoredWidth(key: string, value: number, min: number, max: number): number {
  const next = clampWidth(value, min, max);
  try {
    localStorage.setItem(key, String(next));
  } catch {
    /* storage unavailable */
  }
  return next;
}

/** Starts a horizontal drag-to-resize gesture and persists the final width on release. */
export function startWidthDrag(
  event: React.PointerEvent<HTMLElement>,
  startWidth: number,
  min: number,
  max: number,
  direction: 1 | -1,
  storageKey: string,
  setWidth: (next: number) => void
): void {
  event.preventDefault();
  const originX = event.clientX;
  let latest = startWidth;
  document.body.style.userSelect = 'none';
  document.body.style.cursor = 'col-resize';
  const onMove = (moveEvent: PointerEvent) => {
    latest = clampWidth(startWidth + (moveEvent.clientX - originX) * direction, min, max);
    setWidth(latest);
    window.dispatchEvent(new Event('resize'));
  };
  const onEnd = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onEnd);
    window.removeEventListener('pointercancel', onEnd);
    document.body.style.userSelect = '';
    document.body.style.cursor = '';
    saveStoredWidth(storageKey, latest, min, max);
    window.dispatchEvent(new Event('resize'));
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onEnd);
  window.addEventListener('pointercancel', onEnd);
}

/** Restores a discovered workspace (live storage mirror or snapshot backup) step-by-step. */
export async function runWorkspaceImport(
  storageId: string,
  targetStorageId: string,
  item: Pick<ScannedWorkspace, 'kind' | 'folder' | 'name'>,
  restoreMembers: boolean,
  onProgress?: (pct: number) => void,
  opts?: { name?: string }
): Promise<{ name: string; failed: number }> {
  let r = await api.importStep({
    kind: item.kind,
    storageId,
    folder: item.folder,
    targetStorageId,
    restoreMembers,
    ...(opts?.name ? { name: opts.name } : {}),
  });
  const sum = Object.values(r.totals ?? {}).reduce((a, b) => a + b, 0) || 1;
  const name = r.workspace?.name ?? item.name;
  let step = 0;
  onProgress?.(5);
  while (!r.done) {
    r = await api.importStep({
      kind: item.kind,
      storageId,
      folder: item.folder,
      targetStorageId,
      state: r.state,
    });
    onProgress?.(Math.min(99, Math.round(((++step * 8) / sum) * 100)));
  }
  onProgress?.(100);
  return { name, failed: r.state.failed.length };
}

let openInEditPageId: string | null = null;
/** Marks a newly created page ID so the editor opens directly in Edit mode once. */
export function markCreatedPageForEdit(pageId: string): void {
  openInEditPageId = pageId;
}
/** Whether this page was just made here and is about to open for editing (does not consume the flag). */
export const isNewPageForEdit = (pageId: string): boolean => openInEditPageId === pageId;
/** Consumes the one-shot edit-mode flag for newly created pages; opened pages default to Read mode. */
export function takeCreatedPageForEdit(pageId: string): boolean {
  if (openInEditPageId !== pageId) return false;
  openInEditPageId = null;
  return true;
}

/** The block type for an uploaded file: images, PDFs, and HTML render inline; all other files use a download link block. */
export function blockTypeFor(mime: string): 'image' | 'pdf' | 'html' | 'file' {
  const clean = mime.split(';')[0]!.trim().toLowerCase();
  if (clean.startsWith('image/')) return 'image';
  if (clean === 'application/pdf') return 'pdf';
  if (clean === 'text/html' || clean === 'application/xhtml+xml') return 'html';
  return 'file';
}

const DEFAULT_WORKSPACE_KEY = 'cloud-doc-default-workspace';

/** Returns the browser-local default workspace ID, or empty string if unset. */
export function getBrowserDefaultWorkspace(): string {
  try {
    return localStorage.getItem(DEFAULT_WORKSPACE_KEY) || '';
  } catch {
    return '';
  }
}

/** Saves or clears the browser-local default workspace ID. */
export function setBrowserDefaultWorkspace(workspaceId: string): void {
  try {
    if (workspaceId) localStorage.setItem(DEFAULT_WORKSPACE_KEY, workspaceId);
    else localStorage.removeItem(DEFAULT_WORKSPACE_KEY);
  } catch {
    /* localStorage may be unavailable */
  }
}

/**
 * Deletes a file, asking first when pages still use it (the answer lists them). Resolves true when it was deleted.
 */
export async function deleteFileAsking(f: { id: string; name: string }, onError: (m: string) => void): Promise<boolean> {
  try {
    await api.deleteFile(f.id);
    return true;
  } catch (e) {
    if (e instanceof ApiError && e.status === 409 && Array.isArray(e.data.used_in)) {
      const used = e.data.used_in as { id: string; title: string }[];
      const where = used.slice(0, 5).map((p) => `• ${p.title || 'Untitled'}`).join('\n');
      if (!confirm(`“${f.name}” is used in ${used.length} page${used.length === 1 ? '' : 's'}:\n${where}\n\nDelete it anyway? Those pages will show a broken file.`)) return false;
      try {
        await api.deleteFile(f.id, true);
        return true;
      } catch (err) {
        onError(errorText(err));
        return false;
      }
    }
    onError(errorText(e));
    return false;
  }
}

