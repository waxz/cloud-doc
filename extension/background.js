const MENU_OPEN_PAGE = 'cloud-doc-open-pdf-page';
const MENU_OPEN_LINK = 'cloud-doc-open-pdf-link';

function buildViewerUrl(pdfUrl) {
  const base = chrome.runtime.getURL('viewer.html');
  return pdfUrl ? `${base}?url=${encodeURIComponent(pdfUrl)}` : base;
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: MENU_OPEN_PAGE,
      title: 'Open PDF in Cloud Doc Annotator',
      contexts: ['page'],
    });
    chrome.contextMenus.create({
      id: MENU_OPEN_LINK,
      title: 'Open link in Cloud Doc Annotator',
      contexts: ['link'],
    });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === MENU_OPEN_LINK && info.linkUrl) {
    void chrome.tabs.create({ url: buildViewerUrl(info.linkUrl) });
    return;
  }
  if (info.menuItemId === MENU_OPEN_PAGE) {
    const targetUrl = info.pageUrl || tab?.url || '';
    void chrome.tabs.create({ url: buildViewerUrl(targetUrl) });
  }
});
