import { api } from './api.js';
import { localizeHtmlMedia, saveUrlAsBookmark, scrapeAndSaveTab } from './clipper.js';
import { createBackgroundTask, listBackgroundTasks, updateBackgroundTask } from './tasks.js';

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

async function executeBackgroundJob(kind, payload = {}) {
  const label = String(payload.title || payload.url || (kind === 'bookmark' ? 'Save bookmark' : kind === 'media' ? 'Save HTML media' : 'Scrape HTML')).trim();
  const task = await createBackgroundTask({
    kind,
    title: label,
    detail: kind === 'bookmark' ? 'Saving bookmark…' : kind === 'media' ? 'Scanning media…' : 'Capturing HTML…',
  });
  void refreshGlobalActionBadge();

  void (async () => {
    try {
      if (kind === 'bookmark') {
        const res = await saveUrlAsBookmark({
          url: payload.url || '',
          title: payload.title || '',
          note: payload.note || '',
          keywords: payload.keywords || '',
        });
        await updateBackgroundTask(task.id, {
          status: 'done',
          detail: `Bookmarked to "${res.pageTitle}"`,
          cloudUrl: res.cloudUrl || '',
          keywords: res.keywords || [],
        });
        flashBadge(payload.tabId, 'OK', '#16a34a');
      } else if (kind === 'scrape') {
        const res = await scrapeAndSaveTab({
          tabId: payload.tabId,
          url: payload.url || '',
          title: payload.title || '',
          keywords: payload.keywords || '',
          fixUrls: payload.fixUrls,
          downloadMedia: payload.downloadMedia,
          onProgress: (done, total) => {
            void updateBackgroundTask(task.id, {
              detail: `Downloading media ${done}/${total}…`,
              progress: { done, total },
            });
          },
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
        const { pageId, fileId, rawHtml, sourceUrl } = payload;
        const stats = await localizeHtmlMedia(pageId, rawHtml, sourceUrl || '', (done, total) => {
          void updateBackgroundTask(task.id, {
            detail: `Downloading media ${done}/${total}…`,
            progress: { done, total },
          });
        });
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
      } else {
        throw new Error(`Unknown background task "${kind}"`);
      }
    } catch (err) {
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
