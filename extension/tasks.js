import { openViewerTab } from './api.js';

const BG_TASKS_KEY = 'cloudDocBgTasks';
const MAX_TASKS = 20;
const STALE_RUNNING_MS = 10 * 60 * 1000;
const PAYLOAD_DB_NAME = 'cloudDocTaskPayloads';
const PAYLOAD_STORE_NAME = 'payloads';

let writeChain = Promise.resolve();

function openPayloadDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(PAYLOAD_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(PAYLOAD_STORE_NAME)) {
          db.createObjectStore(PAYLOAD_STORE_NAME, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

/** Stashes a large payload (HTML string or PDF bytes) in IndexedDB for handoff to the service worker. */
export async function putTaskPayload(data) {
  const key = makeTaskId();
  const db = await openPayloadDb();
  if (!db) return null;
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(PAYLOAD_STORE_NAME, 'readwrite');
      tx.objectStore(PAYLOAD_STORE_NAME).put({ key, data, createdAt: Date.now() });
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    });
    return key;
  } catch {
    return null;
  } finally {
    db.close();
  }
}

/** Reads and deletes a previously stashed background task payload from IndexedDB. */
export async function takeTaskPayload(key) {
  if (!key) return null;
  const db = await openPayloadDb();
  if (!db) return null;
  try {
    return await new Promise((resolve) => {
      const tx = db.transaction(PAYLOAD_STORE_NAME, 'readwrite');
      const store = tx.objectStore(PAYLOAD_STORE_NAME);
      const getReq = store.get(key);
      let found = null;
      getReq.onsuccess = () => {
        found = getReq.result ? getReq.result.data : null;
        if (getReq.result) store.delete(key);
      };
      tx.oncomplete = () => resolve(found);
      tx.onerror = () => resolve(null);
      tx.onabort = () => resolve(null);
    });
  } finally {
    db.close();
  }
}

export async function deleteTaskPayload(key) {
  if (!key) return;
  const db = await openPayloadDb();
  if (!db) return;
  try {
    await new Promise((resolve) => {
      const tx = db.transaction(PAYLOAD_STORE_NAME, 'readwrite');
      tx.objectStore(PAYLOAD_STORE_NAME).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } finally {
    db.close();
  }
}

function serializeWrite(fn) {
  writeChain = writeChain.then(fn, fn);
  return writeChain;
}

function makeTaskId() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

async function readTasksRaw() {
  const res = await chrome.storage.local.get([BG_TASKS_KEY]);
  return Array.isArray(res[BG_TASKS_KEY]) ? res[BG_TASKS_KEY] : [];
}

function normalizeTasks(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const now = Date.now();
  let changed = false;
  const cleaned = list.map((t) => {
    if (t?.status === 'running' && now - (t.updatedAt || t.createdAt || 0) > STALE_RUNNING_MS) {
      changed = true;
      return { ...t, status: 'error', detail: 'Task interrupted', error: 'Task interrupted', updatedAt: now };
    }
    return t;
  });
  cleaned.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  return { cleaned, changed };
}

/** Lists extension background tasks (newest first), marking orphaned stale runs as interrupted. */
export async function listBackgroundTasks() {
  const raw = await readTasksRaw();
  const { cleaned, changed } = normalizeTasks(raw);
  if (changed) {
    await serializeWrite(() => chrome.storage.local.set({ [BG_TASKS_KEY]: cleaned }));
  }
  return cleaned;
}

export function createBackgroundTask({ kind = 'task', title = 'Background task', detail = 'Starting…' }) {
  const task = {
    id: makeTaskId(),
    kind,
    title: String(title || 'Background task').slice(0, 180),
    status: 'running',
    detail: String(detail || ''),
    progress: null,
    cloudUrl: '',
    viewerParams: null,
    keywords: [],
    error: '',
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  return serializeWrite(async () => {
    const existing = await readTasksRaw();
    const next = [task, ...existing].slice(0, MAX_TASKS);
    await chrome.storage.local.set({ [BG_TASKS_KEY]: next });
    return task;
  });
}

export function updateBackgroundTask(id, patch) {
  return serializeWrite(async () => {
    const existing = await readTasksRaw();
    const idx = existing.findIndex((t) => t.id === id);
    if (idx < 0) return null;
    const updated = { ...existing[idx], ...patch, updatedAt: Date.now() };
    const next = [...existing];
    next[idx] = updated;
    await chrome.storage.local.set({ [BG_TASKS_KEY]: next });
    return updated;
  });
}

export function clearFinishedBackgroundTasks() {
  return serializeWrite(async () => {
    const existing = await readTasksRaw();
    const next = existing.filter((t) => t.status === 'running');
    await chrome.storage.local.set({ [BG_TASKS_KEY]: next });
    return next;
  });
}

export function subscribeBackgroundTasks(onChange) {
  const handler = (changes, areaName) => {
    if (areaName !== 'local' || !changes[BG_TASKS_KEY]) return;
    const { cleaned, changed } = normalizeTasks(changes[BG_TASKS_KEY].newValue);
    if (changed) {
      void serializeWrite(() => chrome.storage.local.set({ [BG_TASKS_KEY]: cleaned }));
    }
    onChange(cleaned);
  };
  chrome.storage.onChanged.addListener(handler);
  void listBackgroundTasks().then(onChange);
  return () => chrome.storage.onChanged.removeListener(handler);
}

/** Sends a job request to the background service worker so it continues even if the popup closes. */
export async function dispatchBackgroundTask(task, payload) {
  const res = await chrome.runtime.sendMessage({ type: 'cloud-doc-bg-task', task, payload });
  if (!res?.ok) throw new Error(res?.error || 'Could not start background task');
  return res.task;
}

const KIND_LABELS = {
  bookmark: 'Bookmark',
  scrape: 'Scrape HTML',
  media: 'Media',
  'upload-pdf': 'Upload PDF',
  'save-html': 'Save HTML',
  'delete-notes': 'Delete',
};

function computeAggregateProgress(tasks) {
  const running = tasks.filter((t) => t.status === 'running');
  if (!running.length) return { runningCount: 0, pct: 100, indeterminate: false };
  const withProgress = running.filter((t) => t.progress && t.progress.total > 0);
  if (!withProgress.length) return { runningCount: running.length, pct: 100, indeterminate: true };
  const total = withProgress.reduce((sum, t) => sum + t.progress.total, 0);
  const done = withProgress.reduce((sum, t) => sum + Math.min(t.progress.done, t.progress.total), 0);
  return {
    runningCount: running.length,
    pct: total > 0 ? Math.max(6, Math.min(100, Math.round((done / total) * 100))) : 100,
    indeterminate: false,
  };
}

/**
 * Mounts a compact, non-blocking collapsible Background Tasks progress bar into `rootEl`.
 * Tasks stay tucked inside the slim progress bar by default and expand on click.
 */
export function mountBackgroundTasksBar(rootEl, { onBeforeNavigate, onTasksUpdated } = {}) {
  if (!rootEl) return () => {};
  rootEl.classList.add('ext-bg-bar', 'hidden');
  let expanded = false;
  let lastTasks = [];
  let prevRunningIds = new Set();

  const toggleBtn = document.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'ext-bg-toggle';
  toggleBtn.setAttribute('aria-expanded', 'false');

  const toggleMain = document.createElement('div');
  toggleMain.className = 'ext-bg-toggle-main';

  const labelEl = document.createElement('span');
  labelEl.className = 'ext-bg-toggle-label';

  const countEl = document.createElement('span');
  countEl.className = 'ext-bg-count';

  const summaryEl = document.createElement('span');
  summaryEl.className = 'ext-bg-summary';

  const caretEl = document.createElement('span');
  caretEl.className = 'ext-bg-caret';
  caretEl.textContent = '▾';

  toggleMain.append(labelEl, countEl, summaryEl);

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'ext-bg-clear';
  clearBtn.textContent = 'Clear';
  clearBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    void clearFinishedBackgroundTasks();
  });

  const headRow = document.createElement('div');
  headRow.className = 'ext-bg-bar-head';
  headRow.append(toggleBtn, clearBtn);
  toggleBtn.append(toggleMain, caretEl);

  const progressTrack = document.createElement('div');
  progressTrack.className = 'ext-bg-progress';
  const progressFill = document.createElement('div');
  progressFill.className = 'ext-bg-progress-fill';
  progressTrack.appendChild(progressFill);

  const listEl = document.createElement('div');
  listEl.className = 'ext-bg-list hidden';

  rootEl.replaceChildren(headRow, progressTrack, listEl);

  const syncExpandedUi = () => {
    toggleBtn.setAttribute('aria-expanded', String(expanded));
    rootEl.classList.toggle('is-expanded', expanded);
    listEl.classList.toggle('hidden', !expanded);
    caretEl.textContent = expanded ? '▴' : '▾';
  };

  toggleBtn.addEventListener('click', () => {
    expanded = !expanded;
    if (expanded) {
      renderBackgroundTaskCards(listEl, lastTasks, { onBeforeNavigate });
    }
    syncExpandedUi();
  });

  const render = (tasks) => {
    const completed = tasks.filter((t) => prevRunningIds.has(t.id) && t.status !== 'running');
    prevRunningIds = new Set(tasks.filter((t) => t.status === 'running').map((t) => t.id));
    lastTasks = tasks;

    if (!tasks.length) {
      rootEl.classList.add('hidden');
      expanded = false;
      syncExpandedUi();
      if (completed.length) onTasksUpdated?.(tasks, completed);
      return;
    }

    rootEl.classList.remove('hidden');
    const { runningCount, pct, indeterminate } = computeAggregateProgress(tasks);
    const errorCount = tasks.filter((t) => t.status === 'error').length;
    const finishedCount = tasks.length - runningCount;

    rootEl.classList.toggle('is-running', runningCount > 0);
    rootEl.classList.toggle('has-error', runningCount === 0 && errorCount > 0);

    labelEl.textContent = 'Background tasks';
    countEl.textContent = runningCount > 0 ? String(runningCount) : String(tasks.length);
    countEl.classList.toggle('is-error', runningCount === 0 && errorCount > 0);

    const lead = tasks.find((t) => t.status === 'running') || tasks[0];
    if (runningCount > 0) {
      summaryEl.textContent = lead.detail || lead.title;
      progressTrack.classList.remove('hidden');
      progressFill.classList.toggle('is-indeterminate', indeterminate);
      progressFill.style.width = indeterminate ? '40%' : `${pct}%`;
    } else if (errorCount > 0) {
      summaryEl.textContent = `${errorCount} failed · ${lead.title}`;
      progressTrack.classList.remove('hidden');
      progressFill.classList.remove('is-indeterminate');
      progressFill.style.width = '100%';
    } else {
      summaryEl.textContent = `${finishedCount} done`;
      progressTrack.classList.add('hidden');
      progressFill.classList.remove('is-indeterminate');
    }

    clearBtn.classList.toggle('hidden', finishedCount === 0);
    if (expanded) {
      renderBackgroundTaskCards(listEl, tasks, { onBeforeNavigate });
    }
    syncExpandedUi();
    if (completed.length) onTasksUpdated?.(tasks, completed);
  };

  return subscribeBackgroundTasks(render);
}

/** Renders background tasks cleanly inside either popup or viewer sidebar. */
export function renderBackgroundTaskCards(listEl, tasks, { onBeforeNavigate } = {}) {
  if (!listEl) return;
  listEl.innerHTML = '';
  for (const t of tasks) {
    const item = document.createElement('div');
    item.className = `ext-bg-task is-${t.status || 'running'}`;

    const head = document.createElement('div');
    head.className = 'ext-bg-task-head';

    const badge = document.createElement('span');
    badge.className = `ext-bg-badge is-${t.kind || 'task'}`;
    badge.textContent = KIND_LABELS[t.kind] || 'Task';

    const titleEl = document.createElement('span');
    titleEl.className = 'ext-bg-task-title';
    titleEl.textContent = t.title || 'Background task';
    titleEl.title = t.title || '';

    const stateEl = document.createElement('span');
    stateEl.className = 'ext-bg-task-state';
    stateEl.textContent = t.status === 'running' ? 'Running' : t.status === 'error' ? 'Failed' : 'Done';

    head.append(badge, titleEl, stateEl);
    item.appendChild(head);

    if (t.detail || t.error) {
      const detailEl = document.createElement('div');
      detailEl.className = 'ext-bg-task-detail';
      detailEl.textContent = t.error || t.detail;
      detailEl.title = t.error || t.detail;
      item.appendChild(detailEl);
    }

    if (t.status === 'running' && t.progress && t.progress.total > 0) {
      const bar = document.createElement('div');
      bar.className = 'ext-bg-progress';
      const fill = document.createElement('div');
      fill.className = 'ext-bg-progress-fill';
      const pct = Math.max(5, Math.min(100, Math.round((t.progress.done / t.progress.total) * 100)));
      fill.style.width = `${pct}%`;
      bar.appendChild(fill);
      item.appendChild(bar);
    }

    if (t.status === 'done' && (t.viewerParams || t.cloudUrl)) {
      const actions = document.createElement('div');
      actions.className = 'ext-bg-task-actions';
      if (t.viewerParams) {
        const viewBtn = document.createElement('button');
        viewBtn.type = 'button';
        viewBtn.className = 'ext-bg-action-btn';
        viewBtn.textContent = 'Viewer';
        viewBtn.addEventListener('click', () => {
          void openViewerTab(t.viewerParams);
          onBeforeNavigate?.();
        });
        actions.appendChild(viewBtn);
      }
      if (t.cloudUrl) {
        const openLink = document.createElement('a');
        openLink.className = 'ext-bg-action-btn';
        openLink.href = t.cloudUrl;
        openLink.target = '_blank';
        openLink.rel = 'noopener noreferrer';
        openLink.textContent = 'Open ↗';
        openLink.addEventListener('click', (e) => {
          e.preventDefault();
          void chrome.tabs.create({ url: t.cloudUrl });
          onBeforeNavigate?.();
        });
        actions.appendChild(openLink);
      }
      item.appendChild(actions);
    }

    listEl.appendChild(item);
  }
}
