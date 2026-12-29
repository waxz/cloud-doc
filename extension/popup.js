import {
  api,
  canonicalPdfUrl,
  ensureHostPermission,
  extractCloudDocFileId,
  getPrefs,
  getReadingProgressMap,
  getSession,
  isHttpUrl,
  isPdfUrl,
  listHiddenManagerKeys,
  listPdfSessions,
  lookupReadingProgress,
  matchCloudPdfFile,
  openNoteEditorTab,
  openViewerTab,
  pdfDisplayNameFromUrl,
  probePdfUrl,
  removePdfSession,
  safeDecodeURIComponent,
  samePdfSessionTarget,
  savePrefs,
} from './api.js';
import { cloudPageUrl, resolveStorageTarget } from './clipper.js';
import { dispatchBackgroundTask, mountBackgroundTasksBar } from './tasks.js';

const loginView = document.getElementById('login-view');
const appView = document.getElementById('app-view');
const settingsView = document.getElementById('settings-view');
const loginForm = document.getElementById('login-form');
const serverInput = document.getElementById('server-url');
const emailInput = document.getElementById('email');
const passwordInput = document.getElementById('password');
const loginError = document.getElementById('login-error');
const loginSubmit = document.getElementById('login-submit');

const userAvatar = document.getElementById('user-avatar');
const userName = document.getElementById('user-name');
const userSub = document.getElementById('user-sub');
const logoutBtn = document.getElementById('logout-btn');
const openSettingsBtn = document.getElementById('open-settings-btn');
const openOverviewBtn = document.getElementById('open-overview-btn');
const closeSettingsBtn = document.getElementById('close-settings-btn');
const openViewerBtn = document.getElementById('open-viewer-btn');
const openEmptyViewerBtn = document.getElementById('open-empty-viewer-btn');
const openNoteEditorBtn = document.getElementById('open-note-editor-btn');
const openServerBtn = document.getElementById('open-server-btn');

const tabPdfCard = document.getElementById('tab-pdf-card');
const tabPdfName = document.getElementById('tab-pdf-name');
const tabPdfBinding = document.getElementById('tab-pdf-binding');
const openTabPdfBtn = document.getElementById('open-tab-pdf-btn');

const tabWebCard = document.getElementById('tab-web-card');
const tabWebTitle = document.getElementById('tab-web-title');
const tabWebUrl = document.getElementById('tab-web-url');
const clipKeywordsInput = document.getElementById('clip-keywords-input');
const bookmarkNoteInput = document.getElementById('bookmark-note-input');
const saveBookmarkBtn = document.getElementById('save-bookmark-btn');
const scrapeHtmlBtn = document.getElementById('scrape-html-btn');
const optScrapeFixUrls = document.getElementById('opt-scrape-fix-urls');
const optScrapeDownloadMedia = document.getElementById('opt-scrape-download-media');
const clipConfigureBtn = document.getElementById('clip-configure-btn');
const clipTargetHint = document.getElementById('clip-target-hint');
const clipStatus = document.getElementById('clip-status');
const bgTasksSection = document.getElementById('bg-tasks-section');

const settingPdfWorkspace = document.getElementById('setting-pdf-workspace');
const settingPdfProject = document.getElementById('setting-pdf-project');
const settingBookmarkWorkspace = document.getElementById('setting-bookmark-workspace');
const settingBookmarkProject = document.getElementById('setting-bookmark-project');
const settingBookmarkPage = document.getElementById('setting-bookmark-page');
const settingScrapeWorkspace = document.getElementById('setting-scrape-workspace');
const settingScrapeProject = document.getElementById('setting-scrape-project');
const settingScrapeFolder = document.getElementById('setting-scrape-folder');
const settingsStatus = document.getElementById('settings-status');

const workspaceSelect = document.getElementById('workspace-select');
const popupTabPdf = document.getElementById('popup-tab-pdf');
const popupTabClips = document.getElementById('popup-tab-clips');
const popupPdfPanel = document.getElementById('popup-pdf-panel');
const popupClipsPanel = document.getElementById('popup-clips-panel');
const refreshFilesBtn = document.getElementById('refresh-files-btn');
const filesList = document.getElementById('files-list');
const clipsSearchInput = document.getElementById('clips-search');
const clipsKindSelect = document.getElementById('clips-kind');
const refreshClipsBtn = document.getElementById('refresh-clips-btn');
const clipsKeywordsWrap = document.getElementById('clips-keywords');
const clipsList = document.getElementById('clips-list');

const POPUP_CACHE_KEY = 'cloudDocPopupCache';
let activeTabPdfUrl = '';
let activeTabInfo = null;
let activeTabMatchedItem = null;
let currentSession = null;
let activePopupTab = 'pdf';
let activeClipKeyword = '';
let clipsSearchTimer = 0;
let lastLoadedItems = [];
let pdfLoadSeq = 0;
const treeCache = new Map();
let settingsStatusTimer = 0;

function showError(msg) {
  loginError.textContent = msg;
  loginError.classList.toggle('hidden', !msg);
}

function formatBytes(n) {
  if (!n) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

async function detectActiveTabPdf() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const rawUrl = tab?.url || '';
  const showDetectedPdf = (url) => {
    activeTabPdfUrl = url;
    tabPdfName.textContent = pdfDisplayNameFromUrl(url);
    tabPdfCard.classList.remove('hidden');
  };
  if (isPdfUrl(rawUrl)) {
    showDetectedPdf(rawUrl);
  } else {
    activeTabPdfUrl = '';
    tabPdfCard.classList.add('hidden');
    if (isHttpUrl(rawUrl)) {
      void probePdfUrl(rawUrl).then((detected) => {
        if (!detected || activeTabInfo?.url !== rawUrl || activeTabPdfUrl) return;
        showDetectedPdf(rawUrl);
        if (lastLoadedItems.length) {
          updateTabPdfBinding(lastLoadedItems);
        }
      });
    }
  }

  if (tab?.id && isHttpUrl(rawUrl)) {
    activeTabInfo = {
      id: tab.id,
      url: rawUrl,
      title: String(tab.title || '').trim() || rawUrl,
    };
    tabWebTitle.textContent = activeTabInfo.title;
    tabWebUrl.textContent = activeTabInfo.url;
    tabWebCard.classList.remove('hidden');
  } else {
    activeTabInfo = null;
    tabWebCard.classList.add('hidden');
  }
}

async function getWorkspaceTreeCached(wid) {
  if (!wid) return { projects: [], pages: {} };
  if (treeCache.has(wid)) return treeCache.get(wid);
  const data = await api.tree(wid).catch(() => ({ projects: [], pages: {} }));
  treeCache.set(wid, data);
  return data;
}

function populateWorkspaceOptions(selectEl, workspaces, includeAutoLabel = '') {
  selectEl.innerHTML = '';
  if (includeAutoLabel) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = includeAutoLabel;
    selectEl.appendChild(opt);
  }
  for (const w of workspaces) {
    const opt = document.createElement('option');
    opt.value = w.id;
    opt.textContent = w.displayName || w.name;
    selectEl.appendChild(opt);
  }
}

async function populateProjectOptions(selectEl, wid, selectedPid, autoLabel = '— First project —') {
  selectEl.innerHTML = '';
  if (!wid) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = autoLabel;
    selectEl.appendChild(opt);
    selectEl.disabled = true;
    return '';
  }
  selectEl.disabled = false;
  const tree = await getWorkspaceTreeCached(wid);
  const projects = tree?.projects || [];
  const autoOpt = document.createElement('option');
  autoOpt.value = '';
  autoOpt.textContent = projects.length ? `${autoLabel} (${projects[0].name})` : 'No projects';
  selectEl.appendChild(autoOpt);
  for (const p of projects) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = p.name;
    selectEl.appendChild(opt);
  }
  const valid = selectedPid && projects.some((p) => p.id === selectedPid) ? selectedPid : '';
  selectEl.value = valid;
  return valid;
}

function flashSettingsSaved() {
  if (!settingsStatus) return;
  settingsStatus.classList.remove('hidden');
  clearTimeout(settingsStatusTimer);
  settingsStatusTimer = setTimeout(() => {
    settingsStatus.classList.add('hidden');
  }, 1800);
}

function showClipStatus(msg, { isError = false, linkUrl = '', linkLabel = 'Open ↗', viewerParams = null, keywords = [] } = {}) {
  if (!clipStatus) return;
  clipStatus.innerHTML = '';
  clipStatus.classList.toggle('is-error', isError);
  clipStatus.classList.remove('hidden');
  const top = document.createElement('div');
  top.className = 'clip-status-top';
  const span = document.createElement('span');
  span.textContent = msg;
  top.appendChild(span);
  if (viewerParams) {
    const viewBtn = document.createElement('button');
    viewBtn.type = 'button';
    viewBtn.className = 'link-btn';
    viewBtn.textContent = 'Viewer ↗';
    viewBtn.addEventListener('click', () => {
      void openViewerTab(viewerParams);
      window.close();
    });
    top.appendChild(viewBtn);
  }
  if (linkUrl) {
    const a = document.createElement('a');
    a.href = linkUrl;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = linkLabel;
    a.addEventListener('click', (e) => {
      e.preventDefault();
      void chrome.tabs.create({ url: linkUrl });
      window.close();
    });
    top.appendChild(a);
  }
  clipStatus.appendChild(top);
  if (Array.isArray(keywords) && keywords.length) {
    const kwsRow = document.createElement('div');
    kwsRow.className = 'clip-status-kws';
    for (const kw of keywords) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'clip-item-kw';
      btn.textContent = `#${kw}`;
      btn.title = `Filter Bookmarks & HTML by #${kw}`;
      btn.addEventListener('click', () => {
        activeClipKeyword = kw;
        switchPopupTab('clips');
      });
      kwsRow.appendChild(btn);
    }
    clipStatus.appendChild(kwsRow);
  }
}

async function refreshClipTargetHint() {
  if (!clipTargetHint || !currentSession) return;
  const prefs = await getPrefs();
  const workspaces = currentSession.workspaces || [];
  const wsName = (id) => {
    const w = workspaces.find((item) => item.id === id);
    return w ? (w.displayName || w.name) : '';
  };
  const pdfWid = workspaces.some((w) => w.id === prefs.pdfWorkspaceId)
    ? prefs.pdfWorkspaceId
    : (workspaces.some((w) => w.id === prefs.defaultWorkspaceId) ? prefs.defaultWorkspaceId : (workspaceSelect.value || workspaces[0]?.id || ''));
  const bmWid = workspaces.some((w) => w.id === prefs.bookmarkWorkspaceId)
    ? prefs.bookmarkWorkspaceId
    : pdfWid;
  const scWid = workspaces.some((w) => w.id === prefs.scrapeWorkspaceId)
    ? prefs.scrapeWorkspaceId
    : (workspaces.some((w) => w.id === prefs.bookmarkWorkspaceId) ? prefs.bookmarkWorkspaceId : pdfWid);
  const describe = async (wid, pid) => {
    const wLabel = wsName(wid) || 'Workspace';
    if (!wid) return wLabel;
    const tree = await getWorkspaceTreeCached(wid);
    const projects = tree?.projects || [];
    const proj = (pid && projects.find((p) => p.id === pid)) || projects[0];
    return proj ? `${wLabel} / ${proj.name}` : wLabel;
  };
  const [bmDest, scDest] = await Promise.all([
    describe(bmWid, bmWid === prefs.bookmarkWorkspaceId ? prefs.bookmarkProjectId : (bmWid === prefs.pdfWorkspaceId ? prefs.pdfProjectId : '')),
    describe(scWid, scWid === prefs.scrapeWorkspaceId ? prefs.scrapeProjectId : (scWid === prefs.bookmarkWorkspaceId ? prefs.bookmarkProjectId : (scWid === prefs.pdfWorkspaceId ? prefs.pdfProjectId : ''))),
  ]);
  const scrapeFolder = prefs.scrapeFolderTitle === undefined ? 'Scraped HTML' : String(prefs.scrapeFolderTitle).trim();
  const scFullDest = scrapeFolder ? `${scDest} / ${scrapeFolder}` : scDest;
  const targetSummary = bmDest === scFullDest
    ? `→ ${bmDest}`
    : `BM → ${bmDest} · HTML → ${scFullDest}`;
  clipTargetHint.textContent = targetSummary;
  clipTargetHint.title = bmDest === scFullDest
    ? `Saving bookmarks & HTML to: ${bmDest}`
    : `Bookmarks → ${bmDest} · HTML → ${scFullDest}`;
}

async function openSettingsPanel() {
  if (!currentSession) return;
  const prefs = await getPrefs();
  const workspaces = currentSession.workspaces || [];

  populateWorkspaceOptions(settingPdfWorkspace, workspaces, '— Last used workspace —');
  const pdfWid = workspaces.some((w) => w.id === (prefs.pdfWorkspaceId || prefs.defaultWorkspaceId))
    ? (prefs.pdfWorkspaceId || prefs.defaultWorkspaceId)
    : '';
  settingPdfWorkspace.value = pdfWid;

  populateWorkspaceOptions(settingBookmarkWorkspace, workspaces, '— Follow PDF / default —');
  const bmWid = workspaces.some((w) => w.id === prefs.bookmarkWorkspaceId) ? prefs.bookmarkWorkspaceId : '';
  settingBookmarkWorkspace.value = bmWid;
  settingBookmarkPage.value = prefs.bookmarkPageTitle || 'Bookmarks';

  populateWorkspaceOptions(settingScrapeWorkspace, workspaces, '— Follow bookmark / default —');
  const scWid = workspaces.some((w) => w.id === prefs.scrapeWorkspaceId) ? prefs.scrapeWorkspaceId : '';
  settingScrapeWorkspace.value = scWid;
  if (settingScrapeFolder) settingScrapeFolder.value = prefs.scrapeFolderTitle ?? 'Scraped HTML';

  await Promise.all([
    populateProjectOptions(settingPdfProject, pdfWid, prefs.pdfProjectId, '— First project —'),
    populateProjectOptions(settingBookmarkProject, bmWid, prefs.bookmarkProjectId, '— First project —'),
    populateProjectOptions(settingScrapeProject, scWid, prefs.scrapeProjectId, '— First project —'),
  ]);
  appView.classList.add('hidden');
  settingsView.classList.remove('hidden');
}

async function closeSettingsPanel() {
  settingsView.classList.add('hidden');
  appView.classList.remove('hidden');
  const prefs = await getPrefs();
  const workspaces = currentSession?.workspaces || [];
  const defaultWid = prefs.pdfWorkspaceId || prefs.defaultWorkspaceId;
  if (defaultWid && workspaces.some((w) => w.id === defaultWid) && workspaceSelect.value !== defaultWid) {
    workspaceSelect.value = defaultWid;
    await savePrefs({ workspaceId: defaultWid, projectId: prefs.pdfProjectId || '' });
    await Promise.all([
      loadWorkspacePdfs(defaultWid),
      activePopupTab === 'clips' ? loadWorkspaceClips(defaultWid) : Promise.resolve(),
    ]);
  }
  await refreshClipTargetHint();
}

function switchPopupTab(tab) {
  activePopupTab = tab;
  const isPdf = tab === 'pdf';
  popupTabPdf.classList.toggle('is-active', isPdf);
  popupTabPdf.setAttribute('aria-selected', String(isPdf));
  popupTabClips.classList.toggle('is-active', !isPdf);
  popupTabClips.setAttribute('aria-selected', String(!isPdf));
  popupPdfPanel.classList.toggle('hidden', !isPdf);
  popupClipsPanel.classList.toggle('hidden', isPdf);
  if (!isPdf && workspaceSelect.value) {
    void loadWorkspaceClips(workspaceSelect.value);
  }
}

async function loadWorkspaceClips(workspaceId) {
  if (!workspaceId) {
    clipsList.innerHTML = '<div class="empty-note">Create or join a workspace in Cloud Doc first.</div>';
    clipsKeywordsWrap.classList.add('hidden');
    return;
  }
  clipsList.innerHTML = '<div class="empty-note">Loading bookmarks &amp; HTML…</div>';
  try {
    const q = clipsSearchInput.value.trim();
    const kind = clipsKindSelect.value || 'all';
    const res = await api.workspaceClips(workspaceId, { q, kind, keyword: activeClipKeyword });
    const keywords = res.keywords || [];
    const clips = res.clips || [];

    clipsKeywordsWrap.innerHTML = '';
    if (keywords.length) {
      clipsKeywordsWrap.classList.remove('hidden');
      if (activeClipKeyword) {
        const clearBtn = document.createElement('button');
        clearBtn.type = 'button';
        clearBtn.className = 'kw-chip is-active';
        clearBtn.textContent = `Clear #${activeClipKeyword} ×`;
        clearBtn.addEventListener('click', () => {
          activeClipKeyword = '';
          void loadWorkspaceClips(workspaceSelect.value);
        });
        clipsKeywordsWrap.appendChild(clearBtn);
      }
      for (const kw of keywords.slice(0, 14)) {
        const chip = document.createElement('button');
        chip.type = 'button';
        const isActive = activeClipKeyword === kw.keyword;
        chip.className = `kw-chip${isActive ? ' is-active' : ''}`;
        chip.textContent = `#${kw.keyword} (${kw.count})`;
        chip.addEventListener('click', () => {
          activeClipKeyword = isActive ? '' : kw.keyword;
          void loadWorkspaceClips(workspaceSelect.value);
        });
        clipsKeywordsWrap.appendChild(chip);
      }
    } else {
      clipsKeywordsWrap.classList.add('hidden');
    }

    if (!clips.length) {
      clipsList.innerHTML = `<div class="empty-note">${q || kind !== 'all' || activeClipKeyword ? 'No matching bookmarks or HTML.' : 'No bookmarks or scraped HTML in this workspace yet.'}</div>`;
      return;
    }

    clipsList.innerHTML = '';
    for (const c of clips.slice(0, 40)) {
      const row = document.createElement('div');
      row.className = 'clip-item';
      const main = document.createElement('div');
      main.className = 'clip-item-main';
      main.title = 'Open in Cloud Doc';
      main.addEventListener('click', () => {
        if (currentSession?.serverUrl && c.page_id) {
          const url = `${currentSession.serverUrl}/w/${encodeURIComponent(c.workspace_id)}/p/${encodeURIComponent(c.page_id)}`;
          void chrome.tabs.create({ url });
          window.close();
        }
      });

      const head = document.createElement('div');
      head.className = 'clip-item-head';
      const badge = document.createElement('span');
      badge.className = `clip-kind-badge${c.kind === 'html' ? ' is-html' : ''}`;
      badge.textContent = c.kind === 'html' ? 'HTML' : 'Bookmark';
      const titleEl = document.createElement('div');
      titleEl.className = 'file-item-name';
      titleEl.textContent = c.title || 'Untitled';
      head.append(badge, titleEl);

      const subEl = document.createElement('div');
      subEl.className = 'file-item-sub';
      subEl.textContent = `${c.project_name ? `${c.project_name} / ` : ''}${c.page_title || 'Page'}`;
      main.append(head, subEl);

      if (c.keywords?.length) {
        const kwsEl = document.createElement('div');
        kwsEl.className = 'clip-item-kws';
        for (const kw of c.keywords.slice(0, 5)) {
          const kwBtn = document.createElement('button');
          kwBtn.type = 'button';
          kwBtn.className = 'clip-item-kw';
          kwBtn.textContent = `#${kw}`;
          kwBtn.title = `Filter by #${kw}`;
          kwBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            activeClipKeyword = activeClipKeyword === kw ? '' : kw;
            void loadWorkspaceClips(workspaceSelect.value);
          });
          kwsEl.appendChild(kwBtn);
        }
        main.appendChild(kwsEl);
      }

      const actions = document.createElement('div');
      actions.className = 'clip-item-actions';
      if (c.kind === 'html' && c.file_url) {
        const viewBtn = document.createElement('button');
        viewBtn.type = 'button';
        viewBtn.className = 'clip-ext-btn';
        viewBtn.textContent = 'Viewer';
        viewBtn.title = 'Open & annotate HTML in extension viewer';
        viewBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          void openViewerTab({
            kind: 'html',
            url: c.file_url,
            name: c.file_name || c.title || 'page.html',
            workspaceId: c.workspace_id,
            ...(c.project_id ? { projectId: c.project_id } : {}),
            ...(c.page_id ? { pageId: c.page_id } : {}),
            ...(c.url ? { sourceUrl: c.url } : {}),
          });
          window.close();
        });
        actions.appendChild(viewBtn);
      }
      if (/^https?:\/\//i.test(c.url)) {
        const extLink = document.createElement('a');
        extLink.className = 'clip-ext-link';
        extLink.href = c.url;
        extLink.target = '_blank';
        extLink.rel = 'noopener noreferrer';
        extLink.textContent = 'URL ↗';
        extLink.title = c.url;
        extLink.addEventListener('click', (e) => {
          e.preventDefault();
          void chrome.tabs.create({ url: c.url });
          window.close();
        });
        actions.appendChild(extLink);
      }
      row.append(main, actions);
      clipsList.appendChild(row);
    }
  } catch (err) {
    showEmptyNote(clipsList, err?.message || 'Could not load bookmarks & HTML');
  }
}

/** Error text can come from the server, so it is set as text, never as markup. */
function showEmptyNote(list, message) {
  const el = document.createElement('div');
  el.className = 'empty-note';
  el.textContent = message;
  list.replaceChildren(el);
}

function renderPopupPdfItems(items) {
  lastLoadedItems = items;
  updateTabPdfBinding(items);
  if (!items.length) {
    filesList.innerHTML = '<div class="empty-note">No PDF or HTML notes in this workspace yet. Open a PDF or scraped HTML to start.</div>';
    return;
  }
  const frag = document.createDocumentFragment();
  for (const item of items.slice(0, 30)) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'file-item';
    const meta = document.createElement('div');
    meta.className = 'file-item-meta';
    const nameRow = document.createElement('div');
    nameRow.className = 'clip-item-head';
    const kindBadge = document.createElement('span');
    kindBadge.className = `clip-kind-badge${item.kind === 'html' ? ' is-html' : ''}`;
    kindBadge.textContent = item.kind === 'html' ? 'HTML' : 'PDF';
    const nameEl = document.createElement('div');
    nameEl.className = 'file-item-name';
    nameEl.textContent = item.name;
    nameRow.append(kindBadge, nameEl);
    const bindingEl = document.createElement('div');
    const hasBinding = !!item.pageId && !!item.pageTitle && item.pageTitle !== 'Unused';
    bindingEl.className = `file-item-binding${hasBinding ? '' : ' is-unbound'}`;
    bindingEl.textContent = hasBinding
      ? `Server Note: ${item.pageTitle}`
      : (item.pageTitle === 'Unused' ? 'Server Note: Unused upload' : 'Server Note: Unbound');
    const subEl = document.createElement('div');
    subEl.className = 'file-item-sub';
    const parts = [];
    if (item.progress?.page) {
      parts.push(item.progress.totalPages ? `p.${item.progress.page}/${item.progress.totalPages}` : `p.${item.progress.page}`);
    }
    if (item.noteCount > 0) parts.push(`${item.noteCount} note${item.noteCount === 1 ? '' : 's'}`);
    if (item.isLocalOnly) parts.push('Local file');
    subEl.textContent = parts.join(' · ') || (item.kind === 'html' ? 'HTML' : 'PDF');
    meta.append(nameRow, bindingEl, subEl);

    const openSpan = document.createElement('span');
    openSpan.className = 'file-item-open';
    openSpan.textContent = item.progress?.page > 1 ? 'Resume' : 'Open';
    btn.append(meta, openSpan);
    btn.addEventListener('click', () => {
      const targetUrl = item.url || (item.isLocalOnly && item.name ? `local:${item.name}` : '');
      void openViewerTab({
        ...(item.kind === 'html' ? { kind: 'html' } : {}),
        ...(targetUrl ? { url: targetUrl } : {}),
        name: item.name,
        workspaceId: item.workspaceId,
        ...(item.fingerprint ? { fingerprint: item.fingerprint } : {}),
        ...(item.projectId ? { projectId: item.projectId } : {}),
        ...(item.pageId ? { pageId: item.pageId } : {}),
      });
      window.close();
    });
    frag.appendChild(btn);
  }
  filesList.replaceChildren(frag);
}

async function readPopupCache(workspaceId) {
  if (!workspaceId) return null;
  const res = await chrome.storage.local.get([POPUP_CACHE_KEY]).catch(() => ({}));
  const entry = res[POPUP_CACHE_KEY]?.[workspaceId];
  return Array.isArray(entry?.items) ? entry.items : null;
}

function writePopupCache(workspaceId, items) {
  if (!workspaceId) return;
  void chrome.storage.local.get([POPUP_CACHE_KEY]).then((res) => {
    const map = { ...(res[POPUP_CACHE_KEY] || {}) };
    map[workspaceId] = { items: items.slice(0, 30), updatedAt: Date.now() };
    const keys = Object.keys(map);
    if (keys.length > 8) {
      keys.sort((a, b) => (map[b]?.updatedAt || 0) - (map[a]?.updatedAt || 0));
      for (const old of keys.slice(8)) delete map[old];
    }
    return chrome.storage.local.set({ [POPUP_CACHE_KEY]: map });
  }).catch(() => undefined);
}

async function loadWorkspacePdfs(workspaceId, { useCache = true } = {}) {
  const mySeq = ++pdfLoadSeq;
  if (!workspaceId) {
    lastLoadedItems = [];
    filesList.innerHTML = '<div class="empty-note">Create or join a workspace in Cloud Doc first.</div>';
    return;
  }
  let renderedCached = false;
  if (useCache) {
    const cached = await readPopupCache(workspaceId);
    if (mySeq !== pdfLoadSeq) return;
    if (cached) {
      renderedCached = true;
      renderPopupPdfItems(cached);
    }
  }
  if (!renderedCached) {
    filesList.innerHTML = '<div class="empty-note">Loading PDF &amp; HTML notes…</div>';
  }
  try {
    const [remoteNotes, filesRes, treeRes, htmlClipsRes, rawLocalSessions, hiddenKeys, progressMap] = await Promise.all([
      api.workspacePdfNotes(workspaceId, { includeHtml: true }).catch(() => []),
      api.workspaceFiles(workspaceId).catch(() => null),
      api.tree(workspaceId).catch(() => null),
      api.workspaceClips(workspaceId, { kind: 'html' }).catch(() => ({ clips: [] })),
      listPdfSessions().catch(() => []),
      listHiddenManagerKeys().catch(() => []),
      getReadingProgressMap().catch(() => ({})),
    ]);
    if (mySeq !== pdfLoadSeq) return;
    if (treeRes) {
      treeCache.set(workspaceId, treeRes);
    }
    const scrapedHtmlFileIds = new Set();
    const scrapedHtmlUrls = new Set();
    for (const c of (htmlClipsRes?.clips || [])) {
      if (c.file_url) {
        scrapedHtmlUrls.add(c.file_url);
        const fid = extractCloudDocFileId(c.file_url);
        if (fid) scrapedHtmlFileIds.add(fid.toLowerCase());
      }
      if (c.url) scrapedHtmlUrls.add(c.url);
    }
    const filesListData = filesRes?.files || [];
    const serverFileIds = filesRes ? new Set(filesListData.map((f) => f.id.toLowerCase())) : null;
    const serverPageIds = treeRes
      ? new Set(Object.values(treeRes.pages || {}).flat().map((p) => p.id))
      : null;
    const localSessions = [];
    for (const s of rawLocalSessions) {
      if (s.workspaceId === workspaceId && ((s.fileId && serverFileIds && !serverFileIds.has(s.fileId.toLowerCase())) || (s.pageId && serverPageIds && !serverPageIds.has(s.pageId)))) {
        void removePdfSession({ id: s.id }).catch(() => undefined);
        continue;
      }
      localSessions.push(s);
    }
    const hiddenSet = new Set(hiddenKeys);
    const items = [];

    // 1. Remote PDF & Scraped HTML notes sessions from Cloud Doc
    for (const r of remoteNotes) {
      const kind = r.kind === 'html' ? 'html' : 'pdf';
      const rawFileId = (r.file_id || extractCloudDocFileId(r.quote_pdf_url) || '').toLowerCase();
      if (kind === 'html' && !r.is_scraped && !(rawFileId && scrapedHtmlFileIds.has(rawFileId)) && !(r.quote_pdf_url && scrapedHtmlUrls.has(r.quote_pdf_url))) {
        continue;
      }
      const fallbackName = r.file_name || (r.quote_pdf_url ? safeDecodeURIComponent(r.quote_pdf_url.split('?')[0].split('/').pop() || '') : '') || (kind === 'html' ? 'HTML' : 'PDF');
      const matchedCloud = kind === 'pdf' && !rawFileId && (r.quote_pdf_url || '').startsWith('local:')
        ? matchCloudPdfFile(filesListData, { name: fallbackName, pageId: r.page_id })
        : null;
      const fileId = rawFileId || (matchedCloud?.id ? matchedCloud.id.toLowerCase() : '');
      const effectiveUrl = matchedCloud?.url || r.quote_pdf_url || '';
      const localMatch = kind === 'pdf'
        ? localSessions.find((s) =>
            samePdfSessionTarget(s, {
              fingerprint: r.quote_pdf_fingerprint,
              fileId,
              pdfUrl: effectiveUrl,
              pageId: r.page_id,
            }),
          )
        : null;
      const mKey = `${r.page_id || ''}::${r.quote_pdf_fingerprint || (rawFileId ? `fid:${rawFileId}` : r.quote_pdf_url || 'unknown')}`;
      if (hiddenSet.has(mKey)) continue;
      const fingerprint = r.quote_pdf_fingerprint || localMatch?.fingerprint || '';
      const prog = kind === 'pdf'
        ? lookupReadingProgress(progressMap, {
            fingerprint,
            fileId,
            pdfUrl: effectiveUrl || localMatch?.pdfUrl || '',
            extraUrls: [r.quote_pdf_url, localMatch?.pdfUrl].filter(Boolean),
          })
        : null;
      const displayName = r.file_name || matchedCloud?.name || fallbackName || localMatch?.name || (kind === 'html' ? 'HTML' : 'PDF');
      items.push({
        kind,
        name: displayName.replace(/^local:/, ''),
        url: effectiveUrl || localMatch?.pdfUrl || '',
        fingerprint,
        fileId,
        workspaceId,
        projectId: r.project_id,
        pageId: r.page_id,
        pageTitle: r.page_title || 'Untitled',
        noteCount: r.note_count,
        progress: prog,
        updatedAt: Math.max(r.latest_at || 0, localMatch?.updatedAt || 0),
        isLocalOnly: (effectiveUrl || localMatch?.pdfUrl || '').startsWith('local:'),
      });
    }

    // 2. Local PDF sessions in this workspace not yet in remote notes
    for (const s of localSessions) {
      if (s.workspaceId && s.workspaceId !== workspaceId) continue;
      const matchedCloud = !s.fileId && (s.pdfUrl || '').startsWith('local:')
        ? matchCloudPdfFile(filesListData, { name: s.name, pageId: s.pageId })
        : null;
      const resolvedFileId = s.fileId || (matchedCloud?.id ? matchedCloud.id.toLowerCase() : '');
      const resolvedUrl = matchedCloud?.url || s.pdfUrl || '';
      if (items.some((it) => samePdfSessionTarget({ fingerprint: it.fingerprint, fileId: it.fileId, pdfUrl: it.url, pageId: it.pageId }, { ...s, fileId: resolvedFileId, pdfUrl: resolvedUrl }))) {
        continue;
      }
      if (!s.pageId && items.some((it) => it.pageId && samePdfSessionTarget({ fingerprint: it.fingerprint, fileId: it.fileId, pdfUrl: it.url, pageId: '' }, { ...s, fileId: resolvedFileId, pdfUrl: resolvedUrl, pageId: '' }))) {
        continue;
      }
      const mKey = `${s.pageId || ''}::${s.fingerprint || (resolvedFileId ? `fid:${resolvedFileId}` : resolvedUrl || 'unknown')}`;
      if (hiddenSet.has(mKey)) continue;
      const prog = lookupReadingProgress(progressMap, {
        fingerprint: s.fingerprint,
        fileId: resolvedFileId,
        pdfUrl: resolvedUrl,
        extraUrls: s.pdfUrl && s.pdfUrl !== resolvedUrl ? [s.pdfUrl] : undefined,
      });
      items.push({
        name: (s.name || matchedCloud?.name || 'Local PDF').replace(/^local:/, ''),
        url: resolvedUrl,
        fingerprint: s.fingerprint || '',
        fileId: resolvedFileId,
        workspaceId: s.workspaceId || workspaceId,
        projectId: s.projectId || '',
        pageId: s.pageId || '',
        pageTitle: s.pageTitle || 'Page',
        noteCount: s.noteCount || 0,
        progress: prog || (s.lastPage ? { page: s.lastPage, totalPages: s.totalPages || 0 } : null),
        updatedAt: s.updatedAt || 0,
        isLocalOnly: resolvedUrl.startsWith('local:'),
      });
    }

    // 3. Other PDF and genuinely scraped HTML files in workspace without notes yet
    const docs = filesListData.filter((f) => {
      const n = (f.name || '').toLowerCase();
      if (f.mime === 'application/pdf' || n.endsWith('.pdf')) return true;
      return scrapedHtmlFileIds.has(f.id.toLowerCase());
    });
    for (const f of docs) {
      const fKind = (f.mime === 'text/html' || /\.html?$/i.test(f.name || '')) ? 'html' : 'pdf';
      if (items.some((it) => it.fileId && it.fileId === f.id.toLowerCase())) continue;
      const pageId = f.used_in?.[0]?.id || '';
      const mKey = `${pageId}::fid:${f.id.toLowerCase()}`;
      if (hiddenSet.has(mKey)) continue;
      const prog = fKind === 'pdf' ? lookupReadingProgress(progressMap, { fileId: f.id, pdfUrl: f.url }) : null;
      items.push({
        kind: fKind,
        name: f.name,
        url: f.url,
        fingerprint: '',
        fileId: f.id.toLowerCase(),
        workspaceId,
        projectId: '',
        pageId,
        pageTitle: f.used_in?.[0]?.title || 'Unused',
        noteCount: 0,
        progress: prog,
        updatedAt: f.created_at || 0,
        isLocalOnly: false,
      });
    }

    items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    renderPopupPdfItems(items);
    writePopupCache(workspaceId, items);
  } catch (err) {
    if (!renderedCached) {
      showEmptyNote(filesList, err?.message || 'Could not load PDF notes');
    }
  }
}

function updateTabPdfBinding(items) {
  if (!activeTabPdfUrl || !tabPdfBinding) {
    activeTabMatchedItem = null;
    tabPdfBinding?.classList.add('hidden');
    return;
  }
  const cleanTabUrl = canonicalPdfUrl(activeTabPdfUrl) || activeTabPdfUrl.split('#')[0];
  const tabFileId = extractCloudDocFileId(cleanTabUrl);
  const match = items.find((it) =>
    (tabFileId && it.fileId && it.fileId === tabFileId) ||
    (it.url && canonicalPdfUrl(it.url) === cleanTabUrl),
  ) || null;
  activeTabMatchedItem = match;
  if (match?.pageId && match?.pageTitle && match.pageTitle !== 'Unused') {
    tabPdfBinding.textContent = `Server Note: ${match.pageTitle}`;
    tabPdfBinding.classList.remove('hidden');
  } else {
    tabPdfBinding.classList.add('hidden');
  }
}

async function renderApp(session) {
  currentSession = session;
  treeCache.clear();
  loginView.classList.add('hidden');
  settingsView.classList.add('hidden');
  appView.classList.remove('hidden');
  openSettingsBtn.classList.remove('hidden');

  userAvatar.textContent = (session.user?.name || session.user?.email || 'U').slice(0, 1).toUpperCase();
  userName.textContent = session.user?.name || session.user?.email || 'Signed in';
  const serverHost = (() => {
    try { return new URL(session.serverUrl).host; } catch { return session.serverUrl; }
  })();
  userSub.textContent = serverHost;
  userSub.title = `${session.user?.email || ''} · ${session.serverUrl}`;

  const prefs = await getPrefs();
  document.documentElement.classList.toggle('dark', Boolean(prefs.dark));
  if (optScrapeFixUrls) optScrapeFixUrls.checked = prefs.scrapeFixUrls !== false;
  if (optScrapeDownloadMedia) optScrapeDownloadMedia.checked = Boolean(prefs.scrapeDownloadMedia);
  const workspaces = session.workspaces || [];
  populateWorkspaceOptions(workspaceSelect, workspaces);
  const preferredWid = prefs.pdfWorkspaceId || prefs.defaultWorkspaceId;
  const selectedWs = (preferredWid && workspaces.some((w) => w.id === preferredWid))
    ? preferredWid
    : (workspaces.some((w) => w.id === prefs.workspaceId) ? prefs.workspaceId : (workspaces[0]?.id || ''));
  if (selectedWs) {
    workspaceSelect.value = selectedWs;
    void savePrefs({
      workspaceId: selectedWs,
      ...(selectedWs === prefs.pdfWorkspaceId && prefs.pdfProjectId ? { projectId: prefs.pdfProjectId } : {}),
    });
  }
  await Promise.all([detectActiveTabPdf().then(() => void showSavedBookmark()), loadWorkspacePdfs(selectedWs)]);
  void refreshClipTargetHint();
  if (new URLSearchParams(window.location.search).get('settings') === '1') {
    await openSettingsPanel();
  }
}

async function renderLogin() {
  currentSession = null;
  appView.classList.add('hidden');
  settingsView.classList.add('hidden');
  openSettingsBtn.classList.add('hidden');
  loginView.classList.remove('hidden');
  const prefs = await getPrefs();
  serverInput.value = prefs.lastServerUrl || 'http://localhost:8787';
}

loginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  showError('');
  loginSubmit.disabled = true;
  loginSubmit.textContent = 'Signing in…';
  try {
    await ensureHostPermission(serverInput.value);
    const session = await api.login(serverInput.value, emailInput.value.trim(), passwordInput.value);
    passwordInput.value = '';
    await renderApp(session);
  } catch (err) {
    showError(err?.message || 'Sign in failed');
  } finally {
    loginSubmit.disabled = false;
    loginSubmit.textContent = 'Sign in to Cloud Doc';
  }
});

logoutBtn.addEventListener('click', async () => {
  await api.logout();
  await renderLogin();
});

openOverviewBtn?.addEventListener('click', () => {
  void openViewerTab({ view: 'overview', workspaceId: workspaceSelect.value || '' });
  window.close();
});

openViewerBtn.addEventListener('click', () => {
  void openViewerTab(activeTabPdfUrl ? { url: activeTabPdfUrl } : { view: 'overview', workspaceId: workspaceSelect.value || '' });
  window.close();
});

openEmptyViewerBtn?.addEventListener('click', () => {
  void openViewerTab({ view: 'overview', workspaceId: workspaceSelect.value || '' });
  window.close();
});

openNoteEditorBtn.addEventListener('click', () => {
  void openViewerTab({ openEditor: '1', workspaceId: workspaceSelect.value || '' });
  window.close();
});

openTabPdfBtn.addEventListener('click', async () => {
  if (activeTabPdfUrl) {
    await ensureHostPermission(activeTabPdfUrl);
    void openViewerTab({
      url: activeTabPdfUrl,
      ...(activeTabMatchedItem?.workspaceId ? { workspaceId: activeTabMatchedItem.workspaceId } : {}),
      ...(activeTabMatchedItem?.projectId ? { projectId: activeTabMatchedItem.projectId } : {}),
      ...(activeTabMatchedItem?.pageId ? { pageId: activeTabMatchedItem.pageId } : {}),
    });
    window.close();
  }
});

openServerBtn.addEventListener('click', () => {
  if (currentSession?.serverUrl) {
    void chrome.tabs.create({ url: currentSession.serverUrl });
    window.close();
  }
});

workspaceSelect.addEventListener('change', async () => {
  const wid = workspaceSelect.value;
  activeClipKeyword = '';
  await savePrefs({ workspaceId: wid, projectId: '', pageId: '' });
  await loadWorkspacePdfs(wid);
  if (activePopupTab === 'clips') void loadWorkspaceClips(wid);
  void refreshClipTargetHint();
});

popupTabPdf.addEventListener('click', () => switchPopupTab('pdf'));
popupTabClips.addEventListener('click', () => switchPopupTab('clips'));

refreshFilesBtn.addEventListener('click', () => {
  void loadWorkspacePdfs(workspaceSelect.value);
});

refreshClipsBtn.addEventListener('click', () => {
  void loadWorkspaceClips(workspaceSelect.value);
});

clipsKindSelect.addEventListener('change', () => {
  void loadWorkspaceClips(workspaceSelect.value);
});

clipsSearchInput.addEventListener('input', () => {
  clearTimeout(clipsSearchTimer);
  clipsSearchTimer = setTimeout(() => void loadWorkspaceClips(workspaceSelect.value), 160);
});

openSettingsBtn.addEventListener('click', () => {
  void openSettingsPanel();
});

closeSettingsBtn.addEventListener('click', () => {
  void closeSettingsPanel();
});

clipConfigureBtn.addEventListener('click', () => {
  void openSettingsPanel();
});

settingPdfWorkspace.addEventListener('change', async () => {
  const wid = settingPdfWorkspace.value;
  await savePrefs({ pdfWorkspaceId: wid, pdfProjectId: '', defaultWorkspaceId: wid });
  await populateProjectOptions(settingPdfProject, wid, '', '— First project —');
  flashSettingsSaved();
});

settingPdfProject.addEventListener('change', async () => {
  await savePrefs({ pdfProjectId: settingPdfProject.value });
  flashSettingsSaved();
});

settingBookmarkWorkspace.addEventListener('change', async () => {
  const wid = settingBookmarkWorkspace.value;
  await savePrefs({ bookmarkWorkspaceId: wid, bookmarkProjectId: '' });
  await populateProjectOptions(settingBookmarkProject, wid, '', '— First project —');
  flashSettingsSaved();
});

settingBookmarkProject.addEventListener('change', async () => {
  await savePrefs({ bookmarkProjectId: settingBookmarkProject.value });
  flashSettingsSaved();
});

settingBookmarkPage.addEventListener('change', async () => {
  const val = settingBookmarkPage.value.trim() || 'Bookmarks';
  settingBookmarkPage.value = val;
  await savePrefs({ bookmarkPageTitle: val });
  flashSettingsSaved();
});

settingScrapeWorkspace.addEventListener('change', async () => {
  const wid = settingScrapeWorkspace.value;
  await savePrefs({ scrapeWorkspaceId: wid, scrapeProjectId: '' });
  await populateProjectOptions(settingScrapeProject, wid, '', '— First project —');
  flashSettingsSaved();
});

settingScrapeProject.addEventListener('change', async () => {
  await savePrefs({ scrapeProjectId: settingScrapeProject.value });
  flashSettingsSaved();
});

settingScrapeFolder?.addEventListener('change', async () => {
  const val = settingScrapeFolder.value.trim();
  settingScrapeFolder.value = val;
  await savePrefs({ scrapeFolderTitle: val });
  flashSettingsSaved();
});

/** The current tab's bookmark, if it is one already (looked up as the popup opens). */
let savedBookmark = null;

async function showSavedBookmark() {
  const url = activeTabInfo?.url;
  savedBookmark = null;
  if (!url || !/^https?:/i.test(url)) return;
  try {
    const { session, workspaceId } = await resolveStorageTarget('bookmark');
    const found = await api.lookUpBookmark(workspaceId, url);
    if (!found || activeTabInfo?.url !== url) return;
    savedBookmark = found;
    showClipStatus(`Already bookmarked in "${found.pageTitle}"${found.note ? `: ${found.note}` : ''}`, {
      linkUrl: cloudPageUrl(session.serverUrl, workspaceId, found.pageId),
      keywords: found.keywords,
    });
  } catch {
    // saving still checks for itself
  }
}

/** A new note for a bookmark that has another one: which to keep is the person's call. */
function askAboutNote(found, payload) {
  showClipStatus(`Already bookmarked with the note "${found.note}". Replace it with yours?`);
  const row = document.createElement('div');
  row.className = 'clip-status-top';
  for (const [label, replaceNote] of [['Replace note', true], ['Keep old note', false]]) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'link-btn';
    button.textContent = label;
    button.addEventListener('click', () => void queueBookmark({ ...payload, replaceNote }));
    row.appendChild(button);
  }
  clipStatus.appendChild(row);
}

async function queueBookmark(payload) {
  bookmarkNoteInput.value = '';
  clipKeywordsInput.value = '';
  clipStatus.classList.add('hidden');
  savedBookmark = null;
  try {
    await dispatchBackgroundTask('bookmark', payload);
  } catch (err) {
    showClipStatus(err?.message || 'Could not queue bookmark task', { isError: true });
  }
}

saveBookmarkBtn.addEventListener('click', async () => {
  if (!activeTabInfo) return;
  const payload = {
    tabId: activeTabInfo.id,
    url: activeTabInfo.url,
    title: activeTabInfo.title,
    note: bookmarkNoteInput.value.trim(),
    keywords: clipKeywordsInput.value.trim(),
  };
  if (savedBookmark?.note && payload.note && payload.note !== savedBookmark.note) askAboutNote(savedBookmark, payload);
  else await queueBookmark(payload);
});

optScrapeFixUrls?.addEventListener('change', () => {
  void savePrefs({ scrapeFixUrls: Boolean(optScrapeFixUrls.checked) });
});

optScrapeDownloadMedia?.addEventListener('change', () => {
  void savePrefs({ scrapeDownloadMedia: Boolean(optScrapeDownloadMedia.checked) });
});

scrapeHtmlBtn.addEventListener('click', async () => {
  if (!activeTabInfo) return;
  const payload = {
    tabId: activeTabInfo.id,
    url: activeTabInfo.url,
    title: activeTabInfo.title,
    keywords: clipKeywordsInput.value.trim(),
    fixUrls: optScrapeFixUrls ? Boolean(optScrapeFixUrls.checked) : true,
    downloadMedia: optScrapeDownloadMedia ? Boolean(optScrapeDownloadMedia.checked) : false,
  };
  clipKeywordsInput.value = '';
  clipStatus.classList.add('hidden');
  try {
    await dispatchBackgroundTask('scrape', payload);
  } catch (err) {
    showClipStatus(err?.message || 'Could not queue scrape task', { isError: true });
  }
});

mountBackgroundTasksBar(bgTasksSection, {
  onBeforeNavigate: () => window.close(),
  onTasksUpdated: (_tasks, completed) => {
    if (!currentSession || !workspaceSelect.value) return;
    if (completed.some((t) => t.status === 'done' && (t.kind === 'bookmark' || t.kind === 'scrape'))) {
      if (activePopupTab === 'clips') void loadWorkspaceClips(workspaceSelect.value);
      void loadWorkspacePdfs(workspaceSelect.value);
    }
  },
});

(async () => {
  const session = await getSession();
  if (!session?.token) {
    await renderLogin();
    return;
  }
  await renderApp(session);
  // Silently refresh account/workspace metadata in background
  api.me().then(async (fresh) => {
    const updated = await getSession();
    if (updated && fresh?.workspaces?.length !== session.workspaces?.length) {
      await renderApp(updated);
    }
  }).catch(async (err) => {
    if (err?.status === 401) await renderLogin();
  });
})();
