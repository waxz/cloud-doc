import { saveUrlAsBookmark, scrapeAndSaveTab } from './clipper.js';

const MENU_OPEN_PAGE = 'cloud-doc-open-pdf-page';
const MENU_OPEN_LINK = 'cloud-doc-open-pdf-link';
const MENU_BOOKMARK_PAGE = 'cloud-doc-bookmark-page';
const MENU_BOOKMARK_LINK = 'cloud-doc-bookmark-link';
const MENU_SCRAPE_PAGE = 'cloud-doc-scrape-page';

function buildViewerUrl(pdfUrl) {
  const base = chrome.runtime.getURL('viewer.html');
  return pdfUrl ? `${base}?url=${encodeURIComponent(pdfUrl)}` : base;
}

function flashBadge(tabId, text, color) {
  if (!chrome.action?.setBadgeText) return;
  const target = tabId ? { tabId } : {};
  void chrome.action.setBadgeBackgroundColor({ ...target, color });
  void chrome.action.setBadgeText({ ...target, text });
  setTimeout(() => {
    void chrome.action.setBadgeText({ ...target, text: '' });
  }, 3500);
}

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
    try {
      await saveUrlAsBookmark({ url: info.linkUrl, title: info.linkText || info.linkUrl });
      flashBadge(tab?.id, 'OK', '#16a34a');
    } catch {
      flashBadge(tab?.id, 'ERR', '#dc2626');
    }
    return;
  }
  if (info.menuItemId === MENU_BOOKMARK_PAGE) {
    const targetUrl = info.pageUrl || tab?.url || '';
    try {
      await saveUrlAsBookmark({ url: targetUrl, title: tab?.title || targetUrl });
      flashBadge(tab?.id, 'OK', '#16a34a');
    } catch {
      flashBadge(tab?.id, 'ERR', '#dc2626');
    }
    return;
  }
  if (info.menuItemId === MENU_SCRAPE_PAGE && tab?.id) {
    try {
      flashBadge(tab.id, '...', '#2563eb');
      const saved = await scrapeAndSaveTab({ tabId: tab.id, url: info.pageUrl || tab.url || '', title: tab.title || '' });
      flashBadge(tab.id, 'OK', '#16a34a');
      if (saved?.cloudUrl) void chrome.tabs.create({ url: saved.cloudUrl });
    } catch {
      flashBadge(tab.id, 'ERR', '#dc2626');
    }
  }
});
