import { api, getCachedLocalPdf, removeCachedLocalPdf, removePdfSession, removeReadingProgress, listPdfSessions, hideManagerKey } from './api.js';
import { bookmarkOutcome, localizeHtmlMedia, saveUrlAsBookmark, scrapeAndSaveTab } from './clipper.js';
import { createBackgroundTask, deleteTaskPayload, listBackgroundTasks, takeTaskPayload, updateBackgroundTask } from './tasks.js';

const MENU_OPEN_PAGE = 'cloud-doc-open-pdf-page';
const MENU_OPEN_LINK = 'cloud-doc-open-pdf-link';
const MENU_BOOKMARK_PAGE = 'cloud-doc-bookmark-page';
const MENU_BOOKMARK_LINK = 'cloud-doc-bookmark-link';
const MENU_SCRAPE_PAGE = 'cloud-doc-scrape-page';

let badgeClearTimer = 0;

function buildViewerUrl(pdfUrl) {
  const base = chrome.runtime.getURL('viewer.html');
  return pdfUrl ? `${base}?url=${encodeURIComponent(pdfUrl)}` : base;
}

function flashBadge(tabId, text, color) {
  if (!chrome.action?.setBadgeText) return;
  clearTimeout(badgeClearTimer);
  const target = tabId ? { tabId } : {};
  void chrome.action.setBadgeBackgroundColor({ ...target, color });
  void chrome.action.setBadgeText({ ...target, text });
  badgeClearTimer = setTimeout(() => {
    void refreshGlobalActionBadge();
  }, 3500);
}

async function refreshGlobalActionBadge() {
  if (!chrome.action?.setBadgeText) return;
  const tasks = await listBackgroundTasks().catch(() => []);
  const running = tasks.filter((t) => t.status === 'running').length;
  if (running > 0) {
    clearTimeout(badgeClearTimer);
    void chrome.action.setBadgeBackgroundColor({ color: '#2563eb' });
    void chrome.action.setBadgeText({ text: String(running) });
  } else {
    void chrome.action.setBadgeText({ text: '' });
  }
}

function createThrottledProgress(taskId, labelFn) {
  let lastAt = 0;
  let pending = null;
  let timer = 0;
  const flush = () => {
    timer = 0;
    if (!pending) return;
    const { done, total } = pending;
    pending = null;
    lastAt = Date.now();
    void updateBackgroundTask(taskId, {
      detail: labelFn(done, total),
      progress: { done, total },
    });
  };
  return (done, total) => {
    pending = { done, total };
    if (done >= total || Date.now() - lastAt >= 250) {
      if (timer) {
        clearTimeout(timer);
        timer = 0;
      }
      flush();
    } else if (!timer) {
      timer = setTimeout(flush, 250 - (Date.now() - lastAt));
    }
  };
}

function defaultLabelForKind(kind) {
  if (kind === 'bookmark') return 'Save bookmark';
  if (kind === 'media') return 'Save HTML media';
  if (kind === 'upload-pdf') return 'Upload PDF';
  if (kind === 'save-html') return 'Save HTML';
  if (kind === 'delete-notes') return 'Delete notes';
  return 'Scrape HTML';
}

function defaultDetailForKind(kind) {
  if (kind === 'bookmark') return 'Saving bookmark…';
  if (kind === 'media') return 'Scanning media…';
  if (kind === 'upload-pdf') return 'Uploading PDF…';
  if (kind === 'save-html') return 'Saving HTML…';
  if (kind === 'delete-notes') return 'Deleting notes…';
  return 'Capturing HTML…';
}

// One bookmark at a time: two at once could each create the Bookmarks page.
let lastBookmark = Promise.resolve();
function inTurn(save) {
  const next = lastBookmark.then(save, save);
  lastBookmark = next.catch(() => {});
  return next;
}

async function executeBackgroundJob(kind, payload = {}) {
  const label = String(payload.title || payload.name || payload.url || defaultLabelForKind(kind)).trim();
  const task = await createBackgroundTask({
    kind,
    title: label,
    detail: defaultDetailForKind(kind),
  });
  void refreshGlobalActionBadge();

  void (async () => {
    try {
      if (kind === 'bookmark') {
        const res = await inTurn(() => saveUrlAsBookmark({
          url: payload.url || '',
          title: payload.title || '',
          note: payload.note || '',
          keywords: payload.keywords || '',
          replaceNote: payload.replaceNote === true,
        }));
        await updateBackgroundTask(task.id, {
          status: 'done',
          detail: bookmarkOutcome(res),
          cloudUrl: res.cloudUrl || '',
          keywords: res.keywords || [],
        });
        flashBadge(payload.tabId, 'OK', '#16a34a');
      } else if (kind === 'scrape') {
        const reportProgress = createThrottledProgress(task.id, (done, total) => `Downloading media ${done}/${total}…`);
        const res = await scrapeAndSaveTab({
          tabId: payload.tabId,
          url: payload.url || '',
          title: payload.title || '',
          keywords: payload.keywords || '',
          fixUrls: payload.fixUrls,
          downloadMedia: payload.downloadMedia,
          onProgress: reportProgress,
        });
        const mediaNote = res.mediaStats && res.mediaStats.total > 0
          ? ` (${res.mediaStats.savedCount}/${res.mediaStats.total} media saved)`
          : '';
        await updateBackgroundTask(task.id, {
          status: 'done',
          detail: `Saved to "${res.folderTitle || 'Project'}"${mediaNote}`,
          progress: null,
          cloudUrl: res.cloudUrl || '',
          keywords: res.keywords || [],
          viewerParams: res.file?.url ? {
            kind: 'html',
            url: res.file.url,
            name: res.file.name || res.pageTitle,
            workspaceId: res.workspaceId,
            projectId: res.projectId,
            pageId: res.pageId,
            sourceUrl: payload.url || '',
          } : null,
        });
        flashBadge(payload.tabId, 'OK', '#16a34a');
        if (payload.openOnComplete && res?.cloudUrl) {
          void chrome.tabs.create({ url: res.cloudUrl });
        }
      } else if (kind === 'media') {
        const { pageId, fileId, sourceUrl, payloadKey } = payload;
        const rawHtml = payloadKey ? await takeTaskPayload(payloadKey) : payload.rawHtml;
        if (!rawHtml) throw new Error('HTML payload missing');
        const reportProgress = createThrottledProgress(task.id, (done, total) => `Downloading media ${done}/${total}…`);
        const stats = await localizeHtmlMedia(pageId, rawHtml, sourceUrl || '', reportProgress);
        if (!stats.total) {
          await updateBackgroundTask(task.id, { status: 'done', detail: 'No external media found', progress: null });
        } else if (!stats.savedCount) {
          throw new Error(`Failed to download ${stats.failedCount || stats.total} external media asset(s)`);
        } else {
          await api.updateFileHtml(fileId, stats.html);
          await updateBackgroundTask(task.id, {
            status: 'done',
            detail: `Saved ${stats.savedCount}/${stats.total} media (${stats.replacedCount} links replaced)`,
            progress: null,
          });
        }
        flashBadge(payload.tabId, 'OK', '#16a34a');
      } else if (kind === 'upload-pdf') {
        const { pageId, name, fingerprint, payloadKey, workspaceId, projectId } = payload;
        let bytes = null;
        if (payloadKey) {
          const raw = await takeTaskPayload(payloadKey);
          if (raw instanceof Uint8Array) bytes = raw;
          else if (raw instanceof ArrayBuffer) bytes = new Uint8Array(raw);
          else if (raw?.buffer) bytes = new Uint8Array(raw.buffer);
        }
        if (!bytes?.byteLength) {
          const cached = await getCachedLocalPdf({ fingerprint, name });
          bytes = cached?.bytes || null;
        }
        if (!bytes?.byteLength) throw new Error('PDF bytes unavailable for upload');
        const uploaded = await api.uploadPdf(pageId, name || 'document.pdf', bytes);
        await api.insertPdfBlock(pageId, uploaded.url, uploaded.name);
        await updateBackgroundTask(task.id, {
          status: 'done',
          detail: `Uploaded "${uploaded.name}"`,
          progress: null,
          uploadedFile: uploaded,
          pageId,
          workspaceId: workspaceId || '',
          projectId: projectId || '',
          viewerParams: {
            url: uploaded.url,
            name: uploaded.name,
            workspaceId: workspaceId || '',
            projectId: projectId || '',
            pageId,
            ...(fingerprint ? { fingerprint } : {}),
          },
        });
        flashBadge(payload.tabId, 'OK', '#16a34a');
      } else if (kind === 'save-html') {
        const { fileId, payloadKey, actionLabel } = payload;
        const htmlText = payloadKey ? await takeTaskPayload(payloadKey) : payload.html;
        if (typeof htmlText !== 'string' || !fileId) throw new Error('Missing HTML payload or file ID');
        await api.updateFileHtml(fileId, htmlText);
        await updateBackgroundTask(task.id, {
          status: 'done',
          detail: actionLabel || 'Saved HTML changes',
          progress: null,
          fileId,
        });
        flashBadge(payload.tabId, 'OK', '#16a34a');
      } else if (kind === 'delete-notes') {
        const { item, rootIds = [], deleteFile = false } = payload;
        let shouldHideRemote = false;
        let deletedCount = 0;
        let failedCount = 0;
        if (Array.isArray(rootIds) && rootIds.length) {
          const total = rootIds.length;
          const reportProgress = createThrottledProgress(task.id, (done, tot) => `Deleting note ${done}/${tot}…`);
          const queue = [...rootIds];
          const workers = Math.min(4, queue.length);
          let done = 0;
          await Promise.all(
            Array.from({ length: workers }, async () => {
              while (queue.length) {
                const rid = queue.shift();
                try {
                  await api.deleteComment(rid);
                  deletedCount++;
                } catch {
                  failedCount++;
                }
                done++;
                reportProgress(done, total);
              }
            }),
          );
          if (failedCount > 0) shouldHideRemote = true;
        } else if (deleteFile && item?.fileId) {
          try {
            await api.deleteFile(item.fileId);
          } catch (err) {
            if (err?.status === 409) shouldHideRemote = true;
            else throw err;
          }
        }
        await removePdfSession({
          id: item?.localSessionId,
          matchingLocalIds: item?.matchingLocalIds,
          fingerprint: item?.fingerprint,
          fileId: item?.fileId,
          pdfUrl: item?.url,
          pageId: item?.pageId,
        });
        await removeReadingProgress({
          fingerprint: item?.fingerprint,
          fileId: item?.fileId,
          pdfUrl: item?.url,
        });
        const remainingSessions = await listPdfSessions().catch(() => []);
        const normName = String(item?.name || '').replace(/^local:/, '').trim().toLowerCase();
        const cacheStillUsed = remainingSessions.some(
          (s) =>
            (item?.fingerprint && s.fingerprint === item.fingerprint) ||
            (!item?.fingerprint && String(s.name || '').replace(/^local:/, '').trim().toLowerCase() === normName),
        );
        if (!cacheStillUsed && (item?.fingerprint || item?.name)) {
          await removeCachedLocalPdf({ fingerprint: item.fingerprint, name: item.name }).catch(() => undefined);
        }
        if ((shouldHideRemote || (item?.isFromFiles && item?.pageTitle !== 'Unused')) && item?.managerKey) {
          await hideManagerKey(item.managerKey);
        }
        const detail = rootIds.length
          ? (failedCount > 0
              ? `Deleted ${deletedCount} note(s); ${failedCount} belonged to another author`
              : `Deleted ${deletedCount} note thread${deletedCount === 1 ? '' : 's'}`)
          : (deleteFile ? `Deleted "${item?.name || 'file'}"` : `Removed "${item?.name || 'record'}"`);
        await updateBackgroundTask(task.id, {
          status: 'done',
          detail,
          progress: null,
          pageId: item?.pageId || '',
        });
        flashBadge(payload.tabId, 'OK', '#16a34a');
      } else {
        throw new Error(`Unknown background task "${kind}"`);
      }
    } catch (err) {
      if (payload.payloadKey) {
        void deleteTaskPayload(payload.payloadKey).catch(() => undefined);
      }
      await updateBackgroundTask(task.id, {
        status: 'error',
        detail: err?.message || 'Task failed',
        error: err?.message || 'Task failed',
        progress: null,
      });
      flashBadge(payload.tabId, 'ERR', '#dc2626');
    }
  })();

  return task;
}

chrome.runtime.onStartup?.addListener(() => {
  void refreshGlobalActionBadge();
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'cloud-doc-bg-task' && msg.task) {
    executeBackgroundJob(msg.task, msg.payload || {})
      .then((task) => sendResponse({ ok: true, task }))
      .catch((err) => sendResponse({ ok: false, error: err?.message || 'Could not queue task' }));
    return true;
  }
  return false;
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_OPEN_PAGE,
      title: 'Open PDF / HTML in Cloud Doc Viewer',
      contexts: ['page'],
    });
    chrome.contextMenus.create({
      id: MENU_OPEN_LINK,
      title: 'Open link in Cloud Doc Viewer',
      contexts: ['link'],
    });
    chrome.contextMenus.create({
      id: MENU_BOOKMARK_PAGE,
      title: 'Save page as bookmark in Cloud Doc',
      contexts: ['page'],
    });
    chrome.contextMenus.create({
      id: MENU_BOOKMARK_LINK,
      title: 'Save link as bookmark in Cloud Doc',
      contexts: ['link'],
    });
    chrome.contextMenus.create({
      id: MENU_SCRAPE_PAGE,
      title: 'Scrape & save HTML to Cloud Doc',
      contexts: ['page'],
    });
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === MENU_OPEN_LINK && info.linkUrl) {
    void chrome.tabs.create({ url: buildViewerUrl(info.linkUrl) });
    return;
  }
  if (info.menuItemId === MENU_OPEN_PAGE) {
    const targetUrl = info.pageUrl || tab?.url || '';
    void chrome.tabs.create({ url: buildViewerUrl(targetUrl) });
    return;
  }
  if (info.menuItemId === MENU_BOOKMARK_LINK && info.linkUrl) {
    await executeBackgroundJob('bookmark', {
      tabId: tab?.id,
      url: info.linkUrl,
      title: info.linkText || info.linkUrl,
    });
    return;
  }
  if (info.menuItemId === MENU_BOOKMARK_PAGE) {
    const targetUrl = info.pageUrl || tab?.url || '';
    await executeBackgroundJob('bookmark', {
      tabId: tab?.id,
      url: targetUrl,
      title: tab?.title || targetUrl,
    });
    return;
  }
  if (info.menuItemId === MENU_SCRAPE_PAGE && tab?.id) {
    await executeBackgroundJob('scrape', {
      tabId: tab.id,
      url: info.pageUrl || tab.url || '',
      title: tab.title || '',
      openOnComplete: true,
    });
  }
});
