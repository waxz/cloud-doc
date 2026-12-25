import type { PageInfo } from './api';

export interface CachedPage {
  id: string;
  updatedAt: number;
  info?: PageInfo;
  snapshot?: Uint8Array;
  cachedAt: number;
}

const DB_NAME = 'cloud-doc-cache';
const STORE_NAME = 'pages';
const MAX_CACHED_PAGES = 120;
/** The ids of the pages kept here, newest last, where the boot script (client/boot.js) can read them at once: for a
 * page not among them it fetches the content straight away instead of first asking IndexedDB, whose answer can wait
 * behind the app's code. Only a hint: a page missing from either side is fetched, as without it. */
const INDEX_KEY = 'cloud-doc-cached-ids';

function noteCached(id: string): void {
  try {
    const ids = (JSON.parse(localStorage.getItem(INDEX_KEY) ?? '[]') as unknown[]).filter((x) => typeof x === 'string' && x !== id);
    ids.push(id);
    localStorage.setItem(INDEX_KEY, JSON.stringify(ids.slice(-MAX_CACHED_PAGES)));
  } catch {
    /* without the hint the boot script asks IndexedDB */
  }
}

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openCacheDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

/** Reads cached page metadata and Yjs snapshot from IndexedDB. */
export async function readCachedPage(id: string): Promise<CachedPage | null> {
  const db = await openCacheDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(id);
      req.onsuccess = () => resolve((req.result as CachedPage | undefined) ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/** Merges updated page metadata or Yjs snapshot into IndexedDB and prunes stale entries. */
export async function writeCachedPage(
  id: string,
  patch: { updatedAt?: number; info?: PageInfo; snapshot?: Uint8Array }
): Promise<void> {
  const db = await openCacheDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const getReq = store.get(id);
      getReq.onsuccess = () => {
        const prev = (getReq.result as CachedPage | undefined) ?? { id, updatedAt: 0, cachedAt: 0 };
        const next: CachedPage = {
          id,
          updatedAt: patch.updatedAt ?? prev.updatedAt,
          info: patch.info ?? prev.info,
          snapshot: patch.snapshot ?? prev.snapshot,
          cachedAt: Date.now(),
        };
        store.put(next);
      };
      tx.oncomplete = () => {
        if (patch.snapshot?.byteLength) noteCached(id);
        resolve();
      };
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
  // Quietly trim oldest cached entries if the store grows past MAX_CACHED_PAGES.
  try {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    const store = tx.objectStore(STORE_NAME);
    // Count first: reading every entry (each with its page snapshot) on every write is the costly part.
    const countReq = store.count();
    countReq.onsuccess = () => {
      if (countReq.result <= MAX_CACHED_PAGES) return;
      const allReq = store.getAll();
      allReq.onsuccess = () => {
        const list = (allReq.result as CachedPage[]) ?? [];
        list.sort((a, b) => a.cachedAt - b.cachedAt);
        for (const old of list.slice(0, list.length - MAX_CACHED_PAGES)) store.delete(old.id);
      };
    };
  } catch {
    // Ignore background prune errors.
  }
}

/** Clears all cached page snapshots and metadata (e.g., on sign-out or account switch). */
export async function clearCachedPages(): Promise<void> {
  try {
    localStorage.removeItem(INDEX_KEY);
  } catch {
    /* nothing kept */
  }
  const db = await openCacheDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}
