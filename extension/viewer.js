import * as pdfjsLib from './vendor/pdf.min.mjs';
import {
  api,
  cacheLocalPdf,
  canonicalPdfUrl,
  clearHiddenManagerKeys,
  ensureHostPermission,
  extractCloudDocFileId,
  extractCloudDocFilePath,
  filenameFromContentDisposition,
  getCachedLocalPdf,
  getPrefs,
  getReadingProgress,
  getReadingProgressMap,
  getSession,
  groupRepliesByParent,
  hasPdfMagicBytes,
  hideManagerKey,
  isHtmlUrl,
  isPdfUrl,
  listHiddenManagerKeys,
  listPdfSessions,
  lookupReadingProgress,
  matchCloudPdfFile,
  openNoteEditorTab,
  pdfDisplayNameFromUrl,
  pdfSessionIdFor,
  removeCachedLocalPdf,
  removePdfSession,
  removeReadingProgress,
  safeDecodeURIComponent,
  samePdfSessionTarget,
  savePrefs,
  saveReadingProgress,
  unhideManagerKeys,
  upsertPdfSession,
} from './api.js';
import { dispatchBackgroundTask, mountBackgroundTasksBar, putTaskPayload } from './tasks.js';
import {
  applyHtmlMark,
  clearHtmlMarks,
  describeHtmlElement,
  extractHtmlHeadingOutline,
  fixHtmlBaseAndUrls,
  isHtmlComment,
  measureInspectBox,
  rangeToHtmlOffsets,
  sanitizeHtmlForViewer,
  serializeCleanedHtml,
  walkHtmlTextNodes,
} from './html-utils.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL('vendor/pdf.worker.min.mjs');

const SHAPES = [
  { value: 'highlight', label: 'Highlight' },
  { value: 'underline', label: 'Underline' },
  { value: 'strike', label: 'Strikethrough' },
  { value: 'box', label: 'Box' },
];

const COLORS = [
  { value: 'yellow', label: 'Yellow', color: '#facc15' },
  { value: 'orange', label: 'Orange', color: '#fb923c' },
  { value: 'red', label: 'Red', color: '#fb7185' },
  { value: 'pink', label: 'Pink', color: '#e879f9' },
  { value: 'purple', label: 'Purple', color: '#a78bfa' },
  { value: 'blue', label: 'Blue', color: '#60a5fa' },
  { value: 'green', label: 'Green', color: '#34d399' },
];

const COLOR_MAP = Object.fromEntries(COLORS.map((c) => [c.value, c.color]));

// DOM references
const navOverviewBtn = document.getElementById('nav-overview-btn');
const navDocBtn = document.getElementById('nav-doc-btn');
const navClipsBtn = document.getElementById('nav-clips-btn');
const navManagerBtn = document.getElementById('nav-manager-btn');
const navEditorBtn = document.getElementById('nav-editor-btn');
const navDocPill = document.getElementById('nav-doc-pill');
const navServerLink = document.getElementById('nav-server-link');
const welcomeClips = document.getElementById('welcome-clips');
const welcomeClipsBtn = document.getElementById('welcome-clips-btn');

const pdfPane = document.getElementById('pdf-pane');
const pdfWelcome = document.getElementById('pdf-welcome');
const welcomeRecent = document.getElementById('welcome-recent');
const pdfLoading = document.getElementById('pdf-loading');
const pdfError = document.getElementById('pdf-error');
const pdfPages = document.getElementById('pdf-pages');

const fileInput = document.getElementById('file-input');
const welcomeFileInput = document.getElementById('welcome-file-input');
const browseCloudBtn = document.getElementById('browse-cloud-btn');
const urlForm = document.getElementById('url-form');
const urlInput = document.getElementById('url-input');

const pdfControls = document.getElementById('pdf-controls');
const zoomOutBtn = document.getElementById('zoom-out-btn');
const zoomInBtn = document.getElementById('zoom-in-btn');
const zoomLabel = document.getElementById('zoom-label');
const fitWidthBtn = document.getElementById('fit-width-btn');
const fitPageBtn = document.getElementById('fit-page-btn');
const prevPageBtn = document.getElementById('prev-page-btn');
const nextPageBtn = document.getElementById('next-page-btn');
const pageNumInput = document.getElementById('page-num-input');
const pageTotalLabel = document.getElementById('page-total-label');
const htmlControls = document.getElementById('html-controls');
const htmlZoomOutBtn = document.getElementById('html-zoom-out-btn');
const htmlZoomLabel = document.getElementById('html-zoom-label');
const htmlZoomInBtn = document.getElementById('html-zoom-in-btn');
const htmlZoomResetBtn = document.getElementById('html-zoom-reset-btn');
const htmlInspectBtn = document.getElementById('html-inspect-btn');
const htmlFixUrlsBtn = document.getElementById('html-fix-urls-btn');
const htmlSaveMediaBtn = document.getElementById('html-save-media-btn');
const htmlSourceLink = document.getElementById('html-source-link');
const htmlViewer = document.getElementById('html-viewer');
const htmlInspectorBar = document.getElementById('html-inspector-bar');
const htmlPickToggleBtn = document.getElementById('html-pick-toggle-btn');
const htmlInspectSelection = document.getElementById('html-inspect-selection');
const htmlRemoveElBtn = document.getElementById('html-remove-el-btn');
const htmlKeepElBtn = document.getElementById('html-keep-el-btn');
const htmlUndoElBtn = document.getElementById('html-undo-el-btn');
const htmlResetElBtn = document.getElementById('html-reset-el-btn');
const htmlSaveElBtn = document.getElementById('html-save-el-btn');
const htmlCloseInspectBtn = document.getElementById('html-close-inspect-btn');
const htmlInspectBreadcrumbs = document.getElementById('html-inspect-breadcrumbs');
const htmlInspectMsg = document.getElementById('html-inspect-msg');
const htmlFrameWrap = document.getElementById('html-frame-wrap');
const htmlFrame = document.getElementById('html-frame');
const htmlInspectHover = document.getElementById('html-inspect-hover');
const htmlInspectSelected = document.getElementById('html-inspect-selected');
const outlineSectionTitle = document.getElementById('outline-section-title');

const syncStatus = document.getElementById('sync-status');
const syncNowBtn = document.getElementById('sync-now-btn');
const themeBtn = document.getElementById('theme-btn');
const authBtn = document.getElementById('auth-btn');

const signedOutBox = document.getElementById('signed-out-box');
const openLoginModalBtn = document.getElementById('open-login-modal-btn');
const targetSection = document.getElementById('target-section');
const workspaceSelect = document.getElementById('workspace-select');
const projectSelect = document.getElementById('project-select');
const pageSelect = document.getElementById('page-select');
const newPageBtn = document.getElementById('new-page-btn');
const openCloudPageLink = document.getElementById('open-cloud-page-link');
const newPageForm = document.getElementById('new-page-form');
const newPageTitleInput = document.getElementById('new-page-title');
const cancelNewPageBtn = document.getElementById('cancel-new-page-btn');
const bindingNoteBanner = document.getElementById('binding-note-banner');
const bindingNoteTitle = document.getElementById('binding-note-title');
const bindNoteTriggerBtn = document.getElementById('bind-note-trigger-btn');
const openNoteEditorBannerBtn = document.getElementById('open-note-editor-banner-btn');

const bindNoteModal = document.getElementById('bind-note-modal');
const closeBindModalBtn = document.getElementById('close-bind-modal-btn');
const bindNoteSubtitle = document.getElementById('bind-note-subtitle');
const bindCreateForm = document.getElementById('bind-create-form');
const bindProjectSelect = document.getElementById('bind-project-select');
const bindNewTitle = document.getElementById('bind-new-title');
const bindCreateSubmit = document.getElementById('bind-create-submit');
const bindExistingForm = document.getElementById('bind-existing-form');
const bindExistingPageSelect = document.getElementById('bind-existing-page-select');
const bindExistingSubmit = document.getElementById('bind-existing-submit');
const bindNoteError = document.getElementById('bind-note-error');
const bindSkipBtn = document.getElementById('bind-skip-btn');

const attachBar = document.getElementById('attach-bar');
const pdfSourceLabel = document.getElementById('pdf-source-label');
const uploadCheckStatus = document.getElementById('upload-check-status');
const checkUploadBtn = document.getElementById('check-upload-btn');
const attachExistingBtn = document.getElementById('attach-existing-btn');
const attachPdfBtn = document.getElementById('attach-pdf-btn');

const tabButtons = [...document.querySelectorAll('.tab')];
const tabBodies = {
  highlights: document.getElementById('tab-highlights'),
  outline: document.getElementById('tab-outline'),
  notes: document.getElementById('tab-notes'),
  files: document.getElementById('tab-files'),
  clips: document.getElementById('tab-clips'),
};
const outlineSearch = document.getElementById('outline-search');
const outlineList = document.getElementById('outline-list');
const outlineExpandBtn = document.getElementById('outline-expand-btn');
const outlineCollapseBtn = document.getElementById('outline-collapse-btn');
const hlCountBadge = document.getElementById('hl-count');
const noteCountBadge = document.getElementById('note-count');
const sidebarError = document.getElementById('sidebar-error');
const localResumeBanner = document.getElementById('local-resume-banner');
const localResumeText = document.getElementById('local-resume-text');
const localResumeChooseBtn = document.getElementById('local-resume-choose-btn');
const localResumeDismissBtn = document.getElementById('local-resume-dismiss-btn');

const hlComposer = document.getElementById('hl-composer');
const hlComposerQuote = document.getElementById('hl-composer-quote');
const composerShapes = document.getElementById('composer-shapes');
const composerColors = document.getElementById('composer-colors');
const hlComposerBody = document.getElementById('hl-composer-body');
const hlComposerCancel = document.getElementById('hl-composer-cancel');
const hlComposerSave = document.getElementById('hl-composer-save');

const hlSearch = document.getElementById('hl-search');
const hlThisPdfOnly = document.getElementById('hl-this-pdf-only');
const hlShowResolved = document.getElementById('hl-show-resolved');
const highlightsList = document.getElementById('highlights-list');

const pageBodyPanel = document.getElementById('page-body-panel');
const pageBodyPreviewTitle = document.getElementById('page-body-preview-title');
const pageBodyPreview = document.getElementById('page-body-preview');
const pageBodyStatus = document.getElementById('page-body-status');
const pageBodyReload = document.getElementById('page-body-reload');
const pageBodyHint = document.getElementById('page-body-hint');
const openNoteEditorBtn = document.getElementById('open-note-editor-btn');
const discussionForm = document.getElementById('discussion-form');
const discussionBody = document.getElementById('discussion-body');
const discussionSubmit = document.getElementById('discussion-submit');
const discussionList = document.getElementById('discussion-list');

const refreshCloudPdfsBtn = document.getElementById('refresh-cloud-pdfs-btn');
const managerSearch = document.getElementById('manager-search');
const cloudPdfsList = document.getElementById('cloud-pdfs-list');
const refreshClipsBtn = document.getElementById('refresh-clips-btn');
const clipsSearch = document.getElementById('clips-search');
const clipsKindSelect = document.getElementById('clips-kind');
const clipsKeywordsEl = document.getElementById('clips-keywords');
const clipsList = document.getElementById('clips-list');
const viewerBgTasks = document.getElementById('viewer-bg-tasks');
const settingsBtn = document.getElementById('settings-btn');
const settingsModal = document.getElementById('settings-modal');
const closeSettingsModalBtn = document.getElementById('close-settings-modal-btn');
const vSettingPdfWorkspace = document.getElementById('v-setting-pdf-workspace');
const vSettingPdfProject = document.getElementById('v-setting-pdf-project');
const vSettingBookmarkWorkspace = document.getElementById('v-setting-bookmark-workspace');
const vSettingBookmarkProject = document.getElementById('v-setting-bookmark-project');
const vSettingBookmarkPage = document.getElementById('v-setting-bookmark-page');
const vSettingScrapeWorkspace = document.getElementById('v-setting-scrape-workspace');
const vSettingScrapeProject = document.getElementById('v-setting-scrape-project');
const vSettingScrapeFolder = document.getElementById('v-setting-scrape-folder');
const vSettingsStatus = document.getElementById('v-settings-status');
const highlightPopover = document.getElementById('highlight-popover');
const noteEditorPopup = document.getElementById('note-editor-popup');
const noteEditorPopupHead = document.getElementById('note-editor-popup-head');
const noteEditorPopupTitle = document.getElementById('note-editor-popup-title');
const noteEditorSizeBtn = document.getElementById('note-editor-size-btn');
const noteEditorTabBtn = document.getElementById('note-editor-tab-btn');
const noteEditorCloseBtn = document.getElementById('note-editor-close-btn');
const noteEditorFrame = document.getElementById('note-editor-frame');

const selectionToolbar = document.getElementById('selection-toolbar');
const selShapes = document.getElementById('sel-shapes');
const selColors = document.getElementById('sel-colors');
const selTakeNoteBtn = document.getElementById('sel-take-note-btn');

const loginModal = document.getElementById('login-modal');
const closeLoginModalBtn = document.getElementById('close-login-modal-btn');
const modalLoginForm = document.getElementById('modal-login-form');
const modalServerUrl = document.getElementById('modal-server-url');
const modalEmail = document.getElementById('modal-email');
const modalPassword = document.getElementById('modal-password');
const modalLoginError = document.getElementById('modal-login-error');
const modalLogoutBtn = document.getElementById('modal-logout-btn');
const modalLoginSubmit = document.getElementById('modal-login-submit');

// State
let session = null;
let treeData = null; // { projects, pages }
let comments = [];
let activeTab = 'highlights';

let currentPdfDoc = null;
let currentPdfTask = null;
let currentPdfBytes = null;
let currentPdfName = '';
let currentPdfUrl = ''; // canonical quotePdfUrl
let currentPdfFingerprint = ''; // sha256:<hex> content fingerprint for rename-proof matching
let isCloudDocPdf = false;
let pageCount = 0;
let currentPage = 1;
let zoom = { mode: 'width', scale: 1 };
let shownScale = 1;
let renderSeq = 0;

let activeSelection = null; // { text, page, rects, x, y, bottom, color, shape }
let composerDraft = null; // { text, page, rects, pdfUrl, color, shape }
let activeThreadId = null;
let popoverThreadId = null;
let popoverAnchorRect = null;
let pendingScrollOffset = 0; // fraction inside anchorPage when restoring read progress
let progressTimer = 0;
let cachedManagerItems = [];
let hiddenManagerCount = 0;
let suppressedSessionKey = '';

const MAX_RENDERED_PAGES = 12;
const RENDER_CONCURRENCY = 2;
const pageStates = new Map(); // pageNum -> { el, status: 'idle'|'rendering'|'done', renderTask?, textLayer?, lastUsed }
let pageObserver = null;
let renderQueue = [];
let activeRenderCount = 0;
let activeSelectingLayer = null;
let selectionStartedInPdf = false;
let lastCommentsSig = '';
let uploadedPdfMatch = null; // { file, matchedBy } | null
let uploadedCheckDone = false;
let noteEditorLoadedUrl = '';
let noteEditorReadyPageId = '';
let pendingEditorCite = null;
let pendingExplicitBinding = null; // { workspaceId?, projectId?, pageId } | null
let currentPdfBoundConfirmed = false;
let pendingAfterBindCallback = null;
let isRestoringScroll = false;
let isSwitchingManagerItem = false;
let pendingCachePromise = Promise.resolve();
let pendingScrollTarget = null; // { seq, page, yFraction } | null
let currentPdfOutline = null;
let activeOutlineKey = '';
const outlineCollapsedKeys = new Set();

let docMode = 'none'; // 'none' | 'pdf' | 'html'
let currentHtmlName = '';
let currentHtmlUrl = '';
let currentHtmlSourceUrl = '';
let currentHtmlFingerprint = '';
let currentHtmlRaw = '';
let currentHtmlZoom = 1;
let isCloudDocHtml = false;
let htmlInspecting = false;
let htmlPickMode = true;
let htmlUndoStack = [];
let htmlSelectedEl = null;
let htmlAncestorEls = [];
let htmlLatestSelection = null;
let htmlOutlineNodes = [];
let htmlDetachFrameListeners = null;
let overviewActive = true;
let syncInFlight = false;
let lastSyncAt = 0;
let bootTreePromise = Promise.resolve();

function armInlineConfirm(btn, { confirmText = 'Confirm?', timeoutMs = 4000 } = {}) {
  if (btn.dataset.confirmArmed === '1') {
    const t = Number(btn.dataset.confirmTimer || 0);
    if (t) clearTimeout(t);
    btn.dataset.confirmArmed = '';
    btn.dataset.confirmTimer = '';
    btn.classList.remove('is-confirm-armed');
    if (btn.dataset.confirmOrig) btn.textContent = btn.dataset.confirmOrig;
    return true;
  }
  btn.dataset.confirmOrig = btn.textContent || '';
  btn.dataset.confirmArmed = '1';
  btn.textContent = confirmText;
  btn.classList.add('is-confirm-armed');
  const timer = setTimeout(() => {
    btn.dataset.confirmArmed = '';
    btn.dataset.confirmTimer = '';
    btn.classList.remove('is-confirm-armed');
    if (btn.dataset.confirmOrig) btn.textContent = btn.dataset.confirmOrig;
  }, timeoutMs);
  btn.dataset.confirmTimer = String(timer);
  return false;
}

function hasActiveDocument() {
  return Boolean(currentPdfDoc || docMode === 'html');
}

function currentActiveDocName() {
  return docMode === 'html' ? currentHtmlName : currentPdfName;
}

function updateNavBarUi() {
  const active = hasActiveDocument();
  const inOverview = overviewActive || !active;
  navOverviewBtn?.classList.toggle('is-active', inOverview);
  if (navDocBtn) {
    navDocBtn.classList.toggle('hidden', !active);
    navDocBtn.classList.toggle('is-active', active && !overviewActive);
    navDocBtn.textContent = docMode === 'html' ? 'HTML Viewer' : 'PDF Viewer';
  }
  if (navDocPill) {
    if (active) {
      navDocPill.textContent = currentActiveDocName() || (docMode === 'html' ? 'HTML' : 'PDF');
      navDocPill.classList.remove('hidden');
    } else {
      navDocPill.classList.add('hidden');
    }
  }
  if (navServerLink) {
    const wid = workspaceSelect?.value;
    const pid = pageSelect?.value;
    if (session?.serverUrl && wid) {
      navServerLink.href = pid
        ? `${session.serverUrl}/w/${encodeURIComponent(wid)}/p/${encodeURIComponent(pid)}`
        : `${session.serverUrl}/w/${encodeURIComponent(wid)}`;
      navServerLink.classList.remove('hidden');
    } else if (session?.serverUrl) {
      navServerLink.href = session.serverUrl;
      navServerLink.classList.remove('hidden');
    } else {
      navServerLink.classList.add('hidden');
    }
  }
}

function showOverviewView({ sync = true } = {}) {
  overviewActive = true;
  pdfWelcome?.classList.remove('hidden');
  pdfPages?.classList.add('hidden');
  htmlViewer?.classList.add('hidden');
  pdfPane?.classList.remove('is-html-mode');
  updatePdfControls();
  updateNavBarUi();
  void renderWelcomeRecent();
  if (sync && session?.token) void syncWorkspaceState({ source: 'nav' });
}

function showActiveDocumentView() {
  if (!hasActiveDocument()) {
    showOverviewView({ sync: false });
    return;
  }
  overviewActive = false;
  pdfWelcome?.classList.add('hidden');
  pdfPages?.classList.toggle('hidden', docMode === 'html');
  htmlViewer?.classList.toggle('hidden', docMode !== 'html');
  updatePdfControls();
  updateNavBarUi();
}

function detachActiveDocument(reason = '') {
  if (currentPdfTask) {
    void currentPdfTask.destroy().catch(() => undefined);
    currentPdfTask = null;
  }
  if (htmlDetachFrameListeners) {
    htmlDetachFrameListeners();
    htmlDetachFrameListeners = null;
  }
  closeHighlightPopover();
  cancelPendingPdfRenders();
  docMode = 'none';
  currentPdfDoc = null;
  currentPdfBytes = null;
  currentPdfName = '';
  currentPdfUrl = '';
  currentPdfFingerprint = '';
  isCloudDocPdf = false;
  currentHtmlRaw = '';
  currentHtmlName = '';
  currentHtmlUrl = '';
  currentHtmlSourceUrl = '';
  currentHtmlFingerprint = '';
  isCloudDocHtml = false;
  htmlInspecting = false;
  htmlUndoStack = [];
  htmlSelectedEl = null;
  htmlAncestorEls = [];
  pageCount = 0;
  pdfPages.innerHTML = '';
  if (htmlFrame) htmlFrame.srcdoc = '';
  releaseHtmlMedia();
  resetOutlineState();
  htmlOutlineNodes = [];
  document.title = 'Cloud Doc — Viewer, Notes & Clipper';
  showOverviewView({ sync: false });
  updateAttachBar();
  updateCloudPageLink();
  if (reason) setSidebarError(reason);
}

function setSidebarError(msg) {
  sidebarError.textContent = msg || '';
  sidebarError.classList.toggle('hidden', !msg);
}

function showLocalResumePrompt({ name = 'document.pdf', page = 0 } = {}) {
  if (!localResumeBanner || !localResumeText) return;
  const cleanName = String(name || 'document.pdf').replace(/^local:/, '').trim() || 'document.pdf';
  const pageHint = page > 1 ? ` (saved at p.${page})` : '';
  localResumeText.textContent = `Target note page ready. Choose or drop "${cleanName}"${pageHint} to resume.`;
  localResumeBanner.classList.remove('hidden');
}

function clearLocalResumePrompt() {
  if (!localResumeBanner) return;
  localResumeBanner.classList.add('hidden');
  if (localResumeText) localResumeText.textContent = '';
}

function normalizeLocalFileName(name) {
  return String(name || '').replace(/^local:/, '').trim().toLowerCase();
}

function clearIncompatiblePendingBinding(fileName) {
  if (!pendingExplicitBinding) return;
  const expected = normalizeLocalFileName(pendingExplicitBinding.expectedName);
  const actual = normalizeLocalFileName(fileName);
  if (!expected || !actual || expected !== actual) {
    pendingExplicitBinding = null;
  }
}

async function resolveLocalPdfSource({ name = '', fingerprint = '', pageId = '', workspaceId = '' } = {}) {
  const cleanName = String(name || '').replace(/^local:/, '').trim();
  await pendingCachePromise.catch(() => undefined);
  const cached = await getCachedLocalPdf({ fingerprint, name: cleanName }).catch(() => null);
  if (cached?.bytes?.byteLength) {
    return { kind: 'bytes', bytes: cached.bytes, name: cleanName || cached.name };
  }
  if (session?.token) {
    const wid = workspaceId || workspaceSelect.value;
    if (wid) {
      const filesRes = await api.workspaceFiles(wid).catch(() => ({ files: [] }));
      const matched = matchCloudPdfFile(filesRes.files, { name: cleanName, pageId });
      if (matched?.url) {
        return { kind: 'url', url: matched.url, name: matched.name || cleanName };
      }
    }
    if (pageId) {
      const pageFiles = await api.pageFiles(pageId).catch(() => []);
      const matchedOnPage = matchCloudPdfFile(Array.isArray(pageFiles) ? pageFiles : [], { name: cleanName, pageId });
      if (matchedOnPage?.url) {
        return { kind: 'url', url: matchedOnPage.url, name: matchedOnPage.name || cleanName };
      }
    }
  }
  return null;
}

function setSyncState(state, text) {
  syncStatus.textContent = text;
  syncStatus.classList.remove('is-ok', 'is-error');
  if (state === 'ok') syncStatus.classList.add('is-ok');
  if (state === 'error') syncStatus.classList.add('is-error');
}

function timeAgo(ts) {
  const sec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (sec < 60) return 'just now';
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  return `${day}d ago`;
}

/** Matches Cloud Doc's `cleanRects` in client/src/blocks.tsx for 1:1 coordinate parity. */
function cleanRects(rects) {
  const boxes = rects.filter((r) => r.length === 4 && r[2] > 0.002 && r[3] > 0.002 && r[3] < 0.35 && r[2] < 0.98);
  const inside = (a, b) =>
    b[0] >= a[0] - 0.002 &&
    b[1] >= a[1] - 0.002 &&
    b[0] + b[2] <= a[0] + a[2] + 0.002 &&
    b[1] + b[3] <= a[1] + a[3] + 0.002;
  const lines = boxes.filter((a, i) => !boxes.some((b, j) => i !== j && inside(a, b) && (b[2] * b[3]) < (a[2] * a[3]) * 0.7));
  lines.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  const out = [];
  for (const r of lines) {
    const last = out[out.length - 1];
    const sameLine = last && Math.abs((last[1] + last[3] / 2) - (r[1] + r[3] / 2)) < Math.min(last[3], r[3]) * 0.5;
    if (last && sameLine && r[0] <= last[0] + last[2] + 0.012) {
      const left = Math.min(last[0], r[0]);
      const right = Math.max(last[0] + last[2], r[0] + r[2]);
      const top = Math.min(last[1], r[1]);
      const bottom = Math.max(last[1] + last[3], r[1] + r[3]);
      out[out.length - 1] = [left, top, right - left, bottom - top];
    } else {
      out.push([...r]);
    }
  }
  return out;
}

function updatePdfControls() {
  const isHtml = !overviewActive && docMode === 'html';
  const isPdfView = !overviewActive && docMode === 'pdf';
  pdfControls?.classList.toggle('hidden', !isPdfView);
  htmlControls?.classList.toggle('hidden', !isHtml);
  pdfPane?.classList.toggle('is-html-mode', isHtml);
  htmlViewer?.classList.toggle('hidden', !isHtml);
  pdfPages?.classList.toggle('hidden', overviewActive || isHtml);

  if (isHtml) {
    if (htmlZoomLabel) htmlZoomLabel.textContent = `${Math.round(currentHtmlZoom * 100)}%`;
    if (htmlFrame) {
      if (currentHtmlZoom === 1) {
        htmlFrame.style.width = '100%';
        htmlFrame.style.height = '100%';
        htmlFrame.style.transform = '';
        htmlFrame.style.transformOrigin = '';
      } else {
        htmlFrame.style.width = `${100 / currentHtmlZoom}%`;
        htmlFrame.style.height = `${100 / currentHtmlZoom}%`;
        htmlFrame.style.transform = `scale(${currentHtmlZoom})`;
        htmlFrame.style.transformOrigin = 'top left';
      }
    }
    if (htmlSourceLink) {
      if (currentHtmlSourceUrl && /^https?:\/\//i.test(currentHtmlSourceUrl)) {
        htmlSourceLink.href = currentHtmlSourceUrl;
        htmlSourceLink.classList.remove('hidden');
      } else {
        htmlSourceLink.removeAttribute('href');
        htmlSourceLink.classList.add('hidden');
      }
    }
    const canSaveCloud = Boolean(session?.token && extractCloudDocFileId(currentHtmlUrl));
    if (htmlFixUrlsBtn) {
      htmlFixUrlsBtn.disabled = !canSaveCloud || htmlFixBusy;
      htmlFixUrlsBtn.title = canSaveCloud
        ? 'Resolve relative/lazy image & media URLs and strip <base>'
        : 'Only saved Cloud Doc HTML files can be updated on server';
    }
    if (htmlSaveMediaBtn) {
      htmlSaveMediaBtn.disabled = !canSaveCloud || !pageSelect?.value;
      htmlSaveMediaBtn.title = canSaveCloud && pageSelect?.value
        ? 'Download attached images/audio/video to Cloud Doc & replace links'
        : 'Select a Cloud Doc page holding this HTML to localize its media';
    }
    if (htmlInspectBtn) {
      htmlInspectBtn.classList.toggle('is-active', htmlInspecting);
      htmlInspectBtn.setAttribute('aria-pressed', String(htmlInspecting));
    }
    if (outlineSectionTitle) outlineSectionTitle.textContent = 'HTML Outline';
    return;
  }

  if (outlineSectionTitle) outlineSectionTitle.textContent = 'PDF Outline';
  zoomLabel.textContent = `${Math.round(shownScale * 100)}%`;
  fitWidthBtn.classList.toggle('is-active', zoom.mode === 'width');
  fitPageBtn.classList.toggle('is-active', zoom.mode === 'page');
  pageNumInput.value = pageCount ? String(currentPage) : '0';
  pageTotalLabel.textContent = `/ ${pageCount}`;
  prevPageBtn.disabled = !pageCount || currentPage <= 1;
  nextPageBtn.disabled = !pageCount || currentPage >= pageCount;
  zoomOutBtn.disabled = !pageCount;
  zoomInBtn.disabled = !pageCount;
  fitWidthBtn.disabled = !pageCount;
  fitPageBtn.disabled = !pageCount;
}

function scrollToPageSpot(n, yFraction = null) {
  if (!pageCount) return;
  const target = Math.min(pageCount, Math.max(1, Math.round(Number(n)) || 1));
  const targetSeq = renderSeq;
  pendingScrollTarget = { seq: targetSeq, page: target, yFraction };
  isRestoringScroll = true;
  if (scrollFrame) {
    cancelAnimationFrame(scrollFrame);
    scrollFrame = 0;
  }
  currentPage = target;
  updatePdfControls();
  const el = pageStates.get(target)?.el || pdfPages.querySelector(`.pdf-page[data-page="${target}"]`);
  if (el) {
    const rawTop = yFraction !== null
      ? el.offsetTop + yFraction * el.offsetHeight - pdfPane.clientHeight * 0.4
      : el.offsetTop - 8;
    pdfPane.scrollTop = Math.max(0, rawTop);
  }
  enqueuePageRender(target);
  if (target + 1 <= pageCount) enqueuePageRender(target + 1);
  if (target - 1 >= 1) enqueuePageRender(target - 1);
  if (pageStates.get(target)?.status === 'done') {
    pendingScrollTarget = null;
  }
  scheduleSaveReadingState();
  requestAnimationFrame(() => {
    if (renderSeq === targetSeq) isRestoringScroll = false;
  });
}

function jumpToPage(n) {
  scrollToPageSpot(n, null);
}

function jumpToCommentHighlight(root) {
  if (isHtmlComment(root)) {
    const doc = htmlFrame?.contentDocument;
    if (!doc) return;
    const marks = [...doc.querySelectorAll(`mark.cloud-doc-html-mark[data-thread-id="${CSS.escape(root.thread_id || root.id)}"]`)];
    if (!marks.length) return;
    marks[0].scrollIntoView({ block: 'center', behavior: 'smooth' });
    return;
  }
  if (!root?.quote_page) return;
  let midY = null;
  try {
    const rects = cleanRects(JSON.parse(root.quote_rects || '[]'));
    if (rects.length) {
      const minY = Math.min(...rects.map((r) => r[1]));
      const maxBottom = Math.max(...rects.map((r) => r[1] + r[3]));
      midY = Math.min(1, Math.max(0, (minY + maxBottom) / 2));
    }
  } catch {
    // ignore malformed rects and scroll to top of page
  }
  scrollToPageSpot(root.quote_page, midY);
}

function safeExternalLinkUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'mailto:') return u.href;
  } catch {
    // ignore invalid URLs
  }
  return '';
}

async function resolvePdfDestination(dest) {
  if (!currentPdfDoc || !dest) return null;
  let explicit = dest;
  if (typeof explicit === 'string') {
    explicit = await currentPdfDoc.getDestination(explicit).catch(() => null);
  }
  if (!Array.isArray(explicit) || !explicit.length) return null;
  let pageIdx = null;
  const ref = explicit[0];
  if (Number.isInteger(ref)) {
    pageIdx = ref;
  } else if (ref && typeof ref === 'object') {
    pageIdx = await currentPdfDoc.getPageIndex(ref).catch(() => null);
  }
  if (pageIdx === null || pageIdx < 0 || pageIdx >= currentPdfDoc.numPages) return null;
  return { page: pageIdx + 1, explicit };
}

async function jumpToPdfDestination(dest) {
  const resolved = await resolvePdfDestination(dest);
  if (!resolved) return false;
  jumpToPage(resolved.page);
  return true;
}

function collectCollapsedOutlineKeys(nodes, prefix = 'o') {
  const out = [];
  if (!Array.isArray(nodes)) return out;
  nodes.forEach((node, idx) => {
    const key = `${prefix}-${idx}`;
    if (Array.isArray(node.items) && node.items.length) {
      out.push(key);
      out.push(...collectCollapsedOutlineKeys(node.items, key));
    }
  });
  return out;
}

function outlineNodeMatches(node, q) {
  if (!q) return true;
  if ((node.title || '').toLowerCase().includes(q)) return true;
  return Array.isArray(node.items) && node.items.some((child) => outlineNodeMatches(child, q));
}

function resetOutlineState() {
  currentPdfOutline = null;
  activeOutlineKey = '';
  outlineCollapsedKeys.clear();
  renderOutline();
}

function initOutlineCollapsedState(nodes, prefix = 'o') {
  if (!Array.isArray(nodes)) return;
  nodes.forEach((node, idx) => {
    const key = `${prefix}-${idx}`;
    if (Array.isArray(node.items) && node.items.length) {
      if (typeof node.count === 'number' && node.count < 0) {
        outlineCollapsedKeys.add(key);
      }
      initOutlineCollapsedState(node.items, key);
    }
  });
}

async function loadPdfOutline(pdfDoc) {
  currentPdfOutline = null;
  activeOutlineKey = '';
  outlineCollapsedKeys.clear();
  if (!pdfDoc || typeof pdfDoc.getOutline !== 'function') {
    renderOutline();
    return;
  }
  const outline = await pdfDoc.getOutline().catch(() => null);
  if (pdfDoc !== currentPdfDoc) return;
  currentPdfOutline = Array.isArray(outline) ? outline : [];
  initOutlineCollapsedState(currentPdfOutline);
  renderOutline();
}

function renderOutline() {
  if (!outlineList) return;
  outlineList.innerHTML = '';

  const isHtml = docMode === 'html';
  const activeNodes = isHtml ? htmlOutlineNodes : currentPdfOutline;
  if (!isHtml && !currentPdfDoc) {
    outlineList.innerHTML = '<div class="empty-state">Open a PDF or HTML page to view its outline.</div>';
    return;
  }
  if (!Array.isArray(activeNodes) || !activeNodes.length) {
    outlineList.innerHTML = isHtml
      ? '<div class="empty-state">No headings (h1–h6) found in this HTML page.</div>'
      : '<div class="empty-state">This PDF has no embedded outline (bookmarks). Use clickable links on its table of contents page directly.</div>';
    return;
  }

  const q = (outlineSearch?.value || '').trim().toLowerCase();
  const frag = document.createDocumentFragment();
  const renderedDoc = currentPdfDoc;
  let visibleCount = 0;

  const buildBranch = (nodes, depth, prefix) => {
    const branch = document.createDocumentFragment();
    nodes.forEach((node, idx) => {
      if (q && !outlineNodeMatches(node, q)) return;
      visibleCount++;
      const key = `${prefix}-${idx}`;
      const hasKids = Array.isArray(node.items) && node.items.length > 0;
      const collapsed = !q && outlineCollapsedKeys.has(key);

      const wrap = document.createElement('div');
      wrap.className = 'outline-node';

      const row = document.createElement('div');
      row.className = 'outline-row';
      row.style.setProperty('--depth', String(Math.min(depth, 8)));

      if (hasKids) {
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'outline-toggle';
        toggle.textContent = collapsed ? '▸' : '▾';
        toggle.setAttribute('aria-label', collapsed ? 'Expand section' : 'Collapse section');
        toggle.addEventListener('click', () => {
          if (outlineCollapsedKeys.has(key)) outlineCollapsedKeys.delete(key);
          else outlineCollapsedKeys.add(key);
          renderOutline();
        });
        row.appendChild(toggle);
      } else {
        const spacer = document.createElement('span');
        spacer.className = 'outline-spacer';
        row.appendChild(spacer);
      }

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `outline-item-btn${activeOutlineKey === key ? ' is-active' : ''}`;

      const titleSpan = document.createElement('span');
      titleSpan.className = `outline-item-title${node.bold ? ' is-bold' : ''}${node.italic ? ' is-italic' : ''}`;
      titleSpan.textContent = (node.title || 'Untitled').trim() || 'Untitled';
      btn.appendChild(titleSpan);

      const pageSpan = document.createElement('span');
      pageSpan.className = 'outline-item-page';
      if (isHtml) {
        if (node.level) pageSpan.textContent = `H${node.level}`;
      } else if (typeof node.__resolvedPage === 'number') {
        pageSpan.textContent = `p.${node.__resolvedPage}`;
      } else if (node.dest && visibleCount <= 120) {
        void resolvePdfDestination(node.dest).then((res) => {
          if (renderedDoc !== currentPdfDoc || !res) return;
          node.__resolvedPage = res.page;
          pageSpan.textContent = `p.${res.page}`;
        });
      }
      btn.appendChild(pageSpan);

      btn.addEventListener('click', async () => {
        activeOutlineKey = key;
        for (const el of outlineList.querySelectorAll('.outline-item-btn.is-active')) {
          el.classList.remove('is-active');
        }
        btn.classList.add('is-active');
        if (isHtml && node.el?.isConnected) {
          node.el.scrollIntoView({ block: 'center', behavior: 'smooth' });
        } else if (node.dest) {
          await jumpToPdfDestination(node.dest);
        } else {
          const extUrl = safeExternalLinkUrl(node.url || node.unsafeUrl);
          if (extUrl) window.open(extUrl, '_blank', 'noopener,noreferrer');
        }
      });

      row.appendChild(btn);
      wrap.appendChild(row);

      if (hasKids) {
        const kidsEl = document.createElement('div');
        kidsEl.className = `outline-children${collapsed ? ' hidden' : ''}`;
        kidsEl.appendChild(buildBranch(node.items, depth + 1, key));
        wrap.appendChild(kidsEl);
      }
      branch.appendChild(wrap);
    });
    return branch;
  };

  frag.appendChild(buildBranch(activeNodes, 0, 'o'));
  if (!visibleCount) {
    outlineList.innerHTML = '<div class="empty-state">No outline sections match that filter.</div>';
    return;
  }
  outlineList.appendChild(frag);
}

async function renderPageLinkAnnotations(page, linkEl, viewport, mySeq) {
  if (!linkEl || typeof page.getAnnotations !== 'function') return;
  const anns = await page.getAnnotations({ intent: 'display' }).catch(() => []);
  if (mySeq !== renderSeq || !Array.isArray(anns) || !anns.length) return;
  const frag = document.createDocumentFragment();
  for (const ann of anns) {
    if (!ann || (ann.subtype !== 'Link' && ann.annotationType !== 2) || !Array.isArray(ann.rect) || ann.rect.length < 4) continue;
    const [x1, y1, x2, y2] = ann.rect;
    const p1 = viewport.convertToViewportPoint(x1, y1);
    const p2 = viewport.convertToViewportPoint(x2, y2);
    const left = Math.min(p1[0], p2[0]);
    const top = Math.min(p1[1], p2[1]);
    const width = Math.abs(p2[0] - p1[0]);
    const height = Math.abs(p2[1] - p1[1]);
    if (width < 2 || height < 2) continue;

    const extUrl = safeExternalLinkUrl(ann.url || ann.unsafeUrl);
    if (!extUrl && !ann.dest) continue;

    const a = document.createElement('a');
    a.className = 'pdf-link-annotation';
    a.draggable = false;
    a.style.left = `${left}px`;
    a.style.top = `${top}px`;
    a.style.width = `${width}px`;
    a.style.height = `${height}px`;

    if (extUrl) {
      a.href = extUrl;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.title = extUrl;
      a.addEventListener('click', (e) => {
        if (window.getSelection()?.toString().trim()) {
          e.preventDefault();
        }
      });
    } else {
      a.setAttribute('role', 'link');
      a.tabIndex = 0;
      a.title = 'Go to linked page';
      const activate = () => {
        if (window.getSelection()?.toString().trim()) return;
        void jumpToPdfDestination(ann.dest);
      };
      a.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        activate();
      });
      a.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          activate();
        }
      });
    }
    frag.appendChild(a);
  }
  linkEl.replaceChildren(frag);
}

function updateAttachBar() {
  const showAttach = !!session?.token && !!currentPdfDoc;
  attachBar.classList.toggle('hidden', !showAttach);
  if (!showAttach) return;

  const sourcePrefix = isCloudDocPdf
    ? 'Cloud Doc File'
    : (currentPdfUrl.startsWith('local:') ? 'Local PDF' : 'External PDF');
  pdfSourceLabel.textContent = `${sourcePrefix}: ${currentPdfName || 'document.pdf'}`;

  uploadCheckStatus.classList.remove('is-ok', 'is-warn');
  const pageId = pageSelect.value;
  checkUploadBtn.disabled = !workspaceSelect.value;

  if (uploadedCheckDone && uploadedPdfMatch?.file) {
    const f = uploadedPdfMatch.file;
    const used = Array.isArray(f.used_in) ? f.used_in : [];
    const onThisPage = !!pageId && used.some((p) => p.id === pageId);
    const otherTitles = used.map((p) => p.title || 'Untitled').slice(0, 3).join(', ');
    if (onThisPage) {
      uploadCheckStatus.textContent = `Already uploaded & attached to this page ("${f.name}").`;
      uploadCheckStatus.classList.add('is-ok');
      attachExistingBtn.classList.add('hidden');
      attachPdfBtn.disabled = true;
      attachPdfBtn.textContent = 'Uploaded';
    } else {
      uploadCheckStatus.textContent = used.length
        ? `Already uploaded on Cloud Doc ("${f.name}", in: ${otherTitles}).`
        : `Already uploaded on Cloud Doc ("${f.name}").`;
      uploadCheckStatus.classList.add('is-warn');
      attachExistingBtn.classList.toggle('hidden', !pageId);
      attachExistingBtn.disabled = !pageId;
      attachPdfBtn.disabled = !pageId;
      attachPdfBtn.textContent = 'Upload PDF';
    }
  } else if (uploadedCheckDone) {
    uploadCheckStatus.textContent = pageId
      ? 'Not uploaded to this workspace yet.'
      : 'Not uploaded yet. Create or select a page to upload.';
    attachExistingBtn.classList.add('hidden');
    attachPdfBtn.disabled = !pageId;
    attachPdfBtn.textContent = 'Upload PDF';
  } else if (!pageId) {
    uploadCheckStatus.textContent = 'Create or select a target page above to upload this PDF.';
    attachExistingBtn.classList.add('hidden');
    attachPdfBtn.disabled = true;
    attachPdfBtn.textContent = 'Upload PDF';
  } else if (isCloudDocPdf) {
    uploadCheckStatus.textContent = 'Opened from Cloud Doc. Click Check Upload to verify page links.';
    attachExistingBtn.classList.add('hidden');
    attachPdfBtn.disabled = false;
    attachPdfBtn.textContent = 'Upload PDF';
  } else {
    uploadCheckStatus.textContent = 'Check if already uploaded or upload to Cloud Doc.';
    attachExistingBtn.classList.add('hidden');
    attachPdfBtn.disabled = false;
    attachPdfBtn.textContent = 'Upload PDF';
  }
}

function bytesEqual(a, b) {
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

async function checkUploadedPdfStatus() {
  const wid = workspaceSelect.value;
  if (!session?.token || !wid || !currentPdfDoc) return null;

  const curId = currentPdfIdentity();
  const fp = currentPdfFingerprint || (currentPdfBytes ? await computePdfFingerprint(currentPdfBytes, currentPdfDoc).catch(() => '') : '');
  const size = currentPdfBytes?.byteLength || 0;

  const [filesRes, remoteNotes] = await Promise.all([
    api.workspaceFiles(wid),
    api.workspacePdfNotes(wid).catch(() => []),
  ]);
  const pdfFiles = (filesRes.files || []).filter(
    (f) => f.mime === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf'),
  );

  let matched = null;
  let matchedBy = '';

  if (curId.fileId) {
    matched = pdfFiles.find((f) => f.id.toLowerCase() === curId.fileId) || null;
    if (matched) matchedBy = 'fileId';
  }

  if (!matched && fp) {
    const noteMatch = remoteNotes.find((r) => r.quote_pdf_fingerprint && r.quote_pdf_fingerprint === fp && r.file_id);
    if (noteMatch) {
      matched = pdfFiles.find((f) => f.id.toLowerCase() === noteMatch.file_id.toLowerCase()) || null;
      if (matched) matchedBy = 'fingerprint';
    }
  }

  if (!matched && size > 0) {
    const sameSize = pdfFiles.filter((f) => Number(f.size) === size);
    for (const candidate of sameSize) {
      try {
        const remoteBytes = await api.fetchFileBytes(candidate.url);
        const remoteFp = fp ? await computePdfFingerprint(remoteBytes, null).catch(() => '') : '';
        if ((fp && remoteFp && remoteFp === fp) || bytesEqual(remoteBytes, currentPdfBytes)) {
          matched = candidate;
          matchedBy = 'sha256';
          break;
        }
      } catch {
        // Ignore unreadable candidates and continue checking remaining same-size files
      }
    }
  }

  uploadedPdfMatch = matched ? { file: matched, matchedBy } : null;
  uploadedCheckDone = true;
  updateAttachBar();
  return uploadedPdfMatch;
}

async function linkExistingPdfToPage(file) {
  const pageId = pageSelect.value;
  if (!pageId || !file?.url) return;
  await api.insertPdfBlock(pageId, file.url, file.name);
  currentPdfUrl = file.url;
  isCloudDocPdf = true;
  suppressedSessionKey = '';
  const used = Array.isArray(file.used_in) ? [...file.used_in] : [];
  if (!used.some((p) => p.id === pageId)) {
    used.push({ id: pageId, title: selectedPageTitle() || 'Untitled' });
  }
  uploadedPdfMatch = { file: { ...file, used_in: used }, matchedBy: uploadedPdfMatch?.matchedBy || 'linked' };
  uploadedCheckDone = true;
  updateAttachBar();
  drawAllMarks();
  renderHighlights();
  await persistReadingStateNow({ allowSuppressed: true }).catch(() => undefined);
  if (activeTab === 'files') void loadCloudPdfs();
}

function cancelPendingPdfRenders() {
  renderSeq++;
  renderQueue = [];
  pendingScrollTarget = null;
  if (pageObserver) {
    pageObserver.disconnect();
    pageObserver = null;
  }
  for (const state of pageStates.values()) {
    try {
      state.renderTask?.cancel();
    } catch {
      // ignore
    }
    try {
      state.textLayer?.cancel?.();
    } catch {
      // ignore
    }
  }
  pageStates.clear();
  activeRenderCount = 0;
}

function pageHasSelection(pageEl) {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) return false;
  return (sel.anchorNode && pageEl.contains(sel.anchorNode)) || (sel.focusNode && pageEl.contains(sel.focusNode));
}

function evictDistantPages() {
  const rendered = [...pageStates.entries()].filter(([, s]) => s.status === 'done');
  if (rendered.length <= MAX_RENDERED_PAGES) return;
  rendered.sort((a, b) => Math.abs(b[0] - currentPage) - Math.abs(a[0] - currentPage));
  let toDrop = rendered.length - MAX_RENDERED_PAGES;
  for (const [num, state] of rendered) {
    if (toDrop <= 0) break;
    if (Math.abs(num - currentPage) <= 3 || pageHasSelection(state.el)) continue;
    state.el.replaceChildren();
    state.status = 'idle';
    state.renderTask = null;
    state.textLayer = null;
    toDrop--;
  }
}

function computePageScale(baseViewport) {
  const availWidth = Math.max(240, pdfPane.clientWidth - 40);
  const availHeight = Math.max(240, pdfPane.clientHeight - 40);
  const fitWidth = availWidth / baseViewport.width;
  const fitPage = Math.min(fitWidth, availHeight / baseViewport.height);
  const raw = zoom.mode === 'width' ? fitWidth : zoom.mode === 'page' ? fitPage : zoom.scale;
  return Math.min(5, Math.max(0.25, raw));
}

function enqueuePageRender(pageNum) {
  const state = pageStates.get(pageNum);
  if (!state || state.status !== 'idle') return;
  if (!renderQueue.includes(pageNum)) {
    renderQueue.push(pageNum);
  }
  pumpRenderQueue();
}

function pumpRenderQueue() {
  if (!currentPdfDoc) return;
  const mySeq = renderSeq;
  while (activeRenderCount < RENDER_CONCURRENCY && renderQueue.length > 0) {
    // Prioritize page closest to currentPage
    renderQueue.sort((a, b) => Math.abs(a - currentPage) - Math.abs(b - currentPage));
    const pageNum = renderQueue.shift();
    const state = pageStates.get(pageNum);
    if (!state || state.status !== 'idle') continue;
    activeRenderCount++;
    state.status = 'rendering';
    void renderSinglePage(pageNum, state, mySeq).finally(() => {
      activeRenderCount--;
      if (mySeq === renderSeq) {
        evictDistantPages();
        pumpRenderQueue();
      }
    });
  }
}

async function renderSinglePage(num, state, mySeq) {
  if (!currentPdfDoc || mySeq !== renderSeq) return;
  const pageEl = state.el;
  const dpr = window.devicePixelRatio || 1;
  try {
    const page = await currentPdfDoc.getPage(num);
    if (mySeq !== renderSeq) return;
    const base = page.getViewport({ scale: 1 });
    const clampedScale = computePageScale(base);
    if (num === 1) {
      shownScale = clampedScale;
      updatePdfControls();
    }
    const viewport = page.getViewport({ scale: clampedScale });
    const prevHeight = pageEl.offsetHeight;
    pageEl.style.width = `${viewport.width}px`;
    pageEl.style.height = `${viewport.height}px`;
    if (num < currentPage && prevHeight > 0 && !isRestoringScroll) {
      const nextHeight = pageEl.offsetHeight;
      if (Math.abs(nextHeight - prevHeight) > 0.5) {
        pdfPane.scrollTop = Math.max(0, pdfPane.scrollTop + (nextHeight - prevHeight));
      }
    }

    const frag = document.createDocumentFragment();
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width * dpr);
    canvas.height = Math.floor(viewport.height * dpr);
    canvas.style.width = `${viewport.width}px`;
    canvas.style.height = `${viewport.height}px`;
    frag.appendChild(canvas);

    const textEl = document.createElement('div');
    textEl.className = 'pdf-text-layer';
    textEl.style.setProperty('--scale-factor', String(viewport.scale));
    textEl.style.setProperty('--total-scale-factor', String(viewport.scale));
    textEl.style.setProperty('--scale-round-x', '1px');
    textEl.style.setProperty('--scale-round-y', '1px');
    frag.appendChild(textEl);

    const annEl = document.createElement('div');
    annEl.className = 'pdf-annotation-layer';
    frag.appendChild(annEl);

    const linkEl = document.createElement('div');
    linkEl.className = 'pdf-link-layer';
    frag.appendChild(linkEl);

    pageEl.replaceChildren(frag);

    const ctx = canvas.getContext('2d', { alpha: false });
    const renderTask = ctx
      ? page.render({
          canvas,
          canvasContext: ctx,
          viewport,
          transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined,
        })
      : null;
    state.renderTask = renderTask;

    const textSource = typeof page.streamTextContent === 'function'
      ? page.streamTextContent({ includeMarkedContent: true })
      : await page.getTextContent();
    if (mySeq !== renderSeq) return;

    const textLayer = new pdfjsLib.TextLayer({ textContentSource: textSource, container: textEl, viewport });
    state.textLayer = textLayer;

    await Promise.all([
      renderTask ? renderTask.promise : Promise.resolve(),
      textLayer.render(),
      renderPageLinkAnnotations(page, linkEl, viewport, mySeq),
    ]);
    if (mySeq !== renderSeq) return;

    const end = document.createElement('div');
    end.className = 'endOfContent';
    textEl.appendChild(end);

    state.status = 'done';
    state.lastUsed = Date.now();
    state.renderTask = null;
    state.textLayer = null;
    drawMarksForPage(pageEl);
    if (pendingScrollTarget && pendingScrollTarget.seq === mySeq && pendingScrollTarget.page === num) {
      const yFrac = pendingScrollTarget.yFraction;
      pendingScrollTarget = null;
      isRestoringScroll = true;
      const rawTop = yFrac !== null
        ? pageEl.offsetTop + yFrac * pageEl.offsetHeight - pdfPane.clientHeight * 0.4
        : pageEl.offsetTop - 8;
      pdfPane.scrollTop = Math.max(0, rawTop);
      requestAnimationFrame(() => {
        if (renderSeq === mySeq) isRestoringScroll = false;
      });
    }
  } catch (err) {
    if (err?.name !== 'RenderingCancelledException' && mySeq === renderSeq) {
      state.status = 'idle';
    }
  }
}

function currentPdfIdentity() {
  return {
    fingerprint: currentPdfFingerprint,
    fileId: extractCloudDocFileId(currentPdfUrl),
    pdfUrl: currentPdfUrl,
  };
}

function currentPageScrollOffset() {
  const el = pageStates.get(currentPage)?.el;
  if (!el || !el.offsetHeight) return 0;
  return Math.min(1, Math.max(0, (pdfPane.scrollTop - el.offsetTop) / el.offsetHeight));
}

function currentSessionKey() {
  if (!currentPdfUrl) return '';
  return managerKeyFor({
    fingerprint: currentPdfFingerprint,
    fileId: currentPdfIdentity().fileId,
    url: currentPdfUrl,
    pageId: pageSelect.value || '',
  });
}

function selectedPageTitle() {
  if (!pageSelect.value) return '';
  const selectedOpt = pageSelect.selectedOptions?.[0];
  return selectedOpt ? selectedOpt.textContent.replace(/^(?:—\s+)+/, '') : '';
}

async function persistReadingStateNow({ allowSuppressed = false } = {}) {
  if (!currentPdfDoc || !currentPdfUrl) return;
  const pageOffset = currentPageScrollOffset();
  const id = currentPdfIdentity();
  await saveReadingProgress(id, {
    page: currentPage,
    pageOffset,
    totalPages: pageCount,
    zoom,
  });
  const curKey = currentSessionKey();
  if (!allowSuppressed && suppressedSessionKey && suppressedSessionKey === curKey) return;
  suppressedSessionKey = '';
  const pageId = pageSelect.value || '';
  const matchedNotes = comments.filter((c) => c.id === c.thread_id && !!c.quote && pdfMatchesComment(c)).length;
  await upsertPdfSession({
    name: currentPdfName || 'PDF',
    pdfUrl: currentPdfUrl,
    fingerprint: currentPdfFingerprint,
    fileId: id.fileId,
    workspaceId: workspaceSelect.value || '',
    projectId: projectSelect.value || '',
    pageId,
    pageTitle: selectedPageTitle(),
    lastPage: currentPage,
    totalPages: pageCount,
    noteCount: matchedNotes,
  });
  await unhideManagerKeys([
    curKey,
    managerKeyFor({ fileId: id.fileId, url: currentPdfUrl, pageId }),
  ]).catch(() => undefined);
}

function scheduleSaveReadingState() {
  clearTimeout(progressTimer);
  progressTimer = setTimeout(() => {
    void persistReadingStateNow();
  }, 350);
}

async function renderPdfPages() {
  if (!currentPdfDoc) return;
  clearTimeout(progressTimer);
  progressTimer = 0;
  if (scrollFrame) {
    cancelAnimationFrame(scrollFrame);
    scrollFrame = 0;
  }
  isRestoringScroll = true;
  cancelPendingPdfRenders();
  const mySeq = renderSeq;

  try {
    const anchorPage = Math.min(currentPdfDoc.numPages, Math.max(1, currentPage));
    pdfPages.innerHTML = '';
    pageCount = currentPdfDoc.numPages;

    // Fetch page 1 (and anchorPage if resuming) so placeholder sizes at the target scroll spot are exact immediately.
    const firstPage = await currentPdfDoc.getPage(1);
    if (mySeq !== renderSeq) return;
    const firstBase = firstPage.getViewport({ scale: 1 });
    const initialScale = computePageScale(firstBase);
    shownScale = initialScale;
    updatePdfControls();
    const defaultViewport = firstPage.getViewport({ scale: initialScale });

    let anchorViewport = defaultViewport;
    if (anchorPage > 1) {
      const ap = await currentPdfDoc.getPage(anchorPage);
      if (mySeq !== renderSeq) return;
      anchorViewport = ap.getViewport({ scale: computePageScale(ap.getViewport({ scale: 1 })) });
    }

    const frag = document.createDocumentFragment();
    for (let num = 1; num <= pageCount; num++) {
      const vp = num === anchorPage ? anchorViewport : defaultViewport;
      const pageEl = document.createElement('div');
      pageEl.className = 'pdf-page';
      pageEl.dataset.page = String(num);
      pageEl.style.width = `${vp.width}px`;
      pageEl.style.height = `${vp.height}px`;
      pageStates.set(num, { el: pageEl, status: 'idle', renderTask: null, textLayer: null, lastUsed: 0 });
      frag.appendChild(pageEl);
    }
    pdfPages.appendChild(frag);

    if (anchorPage > 1 || pendingScrollOffset > 0) {
      const anchorEl = pageStates.get(anchorPage)?.el;
      if (anchorEl) {
        pdfPane.scrollTop = Math.max(0, anchorEl.offsetTop + pendingScrollOffset * anchorEl.offsetHeight);
      }
      pendingScrollOffset = 0;
    }

    pageObserver = new IntersectionObserver(
      (entries) => {
        if (mySeq !== renderSeq) return;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const num = Number(entry.target.dataset.page);
          if (num) enqueuePageRender(num);
        }
      },
      { root: pdfPane, rootMargin: '700px 0px' },
    );

    for (const state of pageStates.values()) {
      pageObserver.observe(state.el);
    }

    // Kick off the anchor/first visible pages immediately without waiting for observer callback.
    enqueuePageRender(anchorPage);
    if (anchorPage + 1 <= pageCount) enqueuePageRender(anchorPage + 1);
    if (anchorPage - 1 >= 1) enqueuePageRender(anchorPage - 1);
  } finally {
    requestAnimationFrame(() => {
      if (mySeq === renderSeq) isRestoringScroll = false;
    });
  }
}

function commentMatchesPdfTarget(c, target) {
  if (!c?.quote_page || !c?.quote_rects) return false;
  if (!target?.url && !target?.fileId && !target?.fingerprint) return true;
  if (target.url && c.quote_pdf_url) {
    if (c.quote_pdf_url === target.url) return true;
    const cCanon = canonicalPdfUrl(c.quote_pdf_url);
    const tCanon = canonicalPdfUrl(target.url);
    if (cCanon && tCanon && cCanon === tCanon) return true;
  }
  // Match by Cloud Doc immutable file UUID (survives file rename in /api/files/:id/:name)
  const cFileId = extractCloudDocFileId(c.quote_pdf_url);
  const tFileId = (target.fileId || extractCloudDocFileId(target.url) || '').toLowerCase();
  if (cFileId && tFileId && cFileId === tFileId) return true;
  // Match relative vs full Cloud Doc file URL
  const cPath = extractCloudDocFilePath(c.quote_pdf_url, session?.serverUrl);
  const tPath = extractCloudDocFilePath(target.url, session?.serverUrl);
  if (cPath && tPath && cPath === tPath) return true;
  // Match by PDF content fingerprint (survives renaming/moving local PDFs or attaching after taking notes)
  if (target.fingerprint && c.quote_pdf_fingerprint && c.quote_pdf_fingerprint === target.fingerprint) {
    return true;
  }
  return false;
}

function commentMatchesHtmlTarget(c, target) {
  if (!isHtmlComment(c)) return false;
  if (!target?.url && !target?.fileId && !target?.fingerprint) return true;
  if (target.url && c.quote_pdf_url) {
    if (c.quote_pdf_url === target.url) return true;
    const cCanon = canonicalPdfUrl(c.quote_pdf_url);
    const tCanon = canonicalPdfUrl(target.url);
    if (cCanon && tCanon && cCanon === tCanon) return true;
  }
  const cFileId = extractCloudDocFileId(c.quote_pdf_url);
  const tFileId = (target.fileId || extractCloudDocFileId(target.url) || '').toLowerCase();
  if (cFileId && tFileId && cFileId === tFileId) return true;
  const cPath = extractCloudDocFilePath(c.quote_pdf_url, session?.serverUrl);
  const tPath = extractCloudDocFilePath(target.url, session?.serverUrl);
  if (cPath && tPath && cPath === tPath) return true;
  if (target.fingerprint && c.quote_pdf_fingerprint && c.quote_pdf_fingerprint === target.fingerprint) {
    return true;
  }
  return false;
}

function htmlMatchesComment(c) {
  if (!currentHtmlUrl) return isHtmlComment(c);
  return commentMatchesHtmlTarget(c, {
    url: currentHtmlUrl,
    fileId: extractCloudDocFileId(currentHtmlUrl),
    fingerprint: currentHtmlFingerprint,
  });
}

function pdfMatchesComment(c) {
  if (!currentPdfUrl) return !!(c?.quote_page && c?.quote_rects);
  return commentMatchesPdfTarget(c, {
    url: currentPdfUrl,
    fileId: currentPdfIdentity().fileId,
    fingerprint: currentPdfFingerprint,
  });
}

function documentMatchesComment(c) {
  if (docMode === 'html') return htmlMatchesComment(c);
  return pdfMatchesComment(c);
}

function commentMatchesTargetItem(c, item) {
  if (item?.kind === 'html') return commentMatchesHtmlTarget(c, item);
  return commentMatchesPdfTarget(c, item);
}

function drawHtmlMarks() {
  if (docMode !== 'html') return;
  const body = htmlFrame?.contentDocument?.body;
  if (!body) return;
  clearHtmlMarks(body);
  const bodyText = walkHtmlTextNodes(body).map((n) => n.nodeValue ?? '').join('');
  const seen = new Set();
  for (const c of comments) {
    if (!isHtmlComment(c) || c.id !== c.thread_id || seen.has(c.thread_id) || !htmlMatchesComment(c)) continue;
    seen.add(c.thread_id);
    let start = c.quote_start ?? 0;
    let end = c.quote_end ?? 0;
    const needle = (c.quote ?? '').trim();
    const slice = bodyText.slice(start, end);
    if (end <= start || start >= bodyText.length || (needle && slice.trim() !== needle && !slice.includes(needle.slice(0, 24)))) {
      const idx = needle ? bodyText.indexOf(needle) : -1;
      if (idx >= 0) {
        start = idx;
        end = idx + needle.length;
      }
    }
    if (end > start && start < bodyText.length) {
      applyHtmlMark(body, Math.max(0, start), Math.min(bodyText.length, end), c, COLOR_MAP, activeThreadId === c.thread_id);
    }
  }
}

function drawMarksForPage(pageEl) {
  const layer = pageEl.querySelector('.pdf-annotation-layer');
  if (!layer) return;
  layer.replaceChildren();
  const pageNum = Number(pageEl.dataset.page);
  const seen = new Set();
  for (const c of comments) {
    if (c.id !== c.thread_id || seen.has(c.thread_id) || c.quote_page !== pageNum || !pdfMatchesComment(c)) continue;
    seen.add(c.thread_id);
    let rects = [];
    try {
      rects = cleanRects(JSON.parse(c.quote_rects || '[]'));
    } catch {
      continue;
    }
    const shape = c.quote_shape || 'highlight';
    const hex = COLOR_MAP[c.quote_color] || '#facc15';
    for (const [x, y, w, h] of rects) {
      const mark = document.createElement('button');
      mark.type = 'button';
      mark.className = `pdf-highlight shape-${shape}${activeThreadId === c.thread_id ? ' is-active' : ''}`;
      mark.style.setProperty('--highlight-color', hex);
      mark.style.left = `${x * pageEl.clientWidth}px`;
      mark.style.top = `${y * pageEl.clientHeight}px`;
      mark.style.width = `${w * pageEl.clientWidth}px`;
      mark.style.height = `${h * pageEl.clientHeight}px`;
      mark.dataset.threadId = c.thread_id;
      mark.dataset.commentId = c.id;
      layer.appendChild(mark);
    }
  }
}

function drawAllMarks() {
  if (docMode === 'html') {
    drawHtmlMarks();
    return;
  }
  for (const state of pageStates.values()) {
    if (state.status === 'done') drawMarksForPage(state.el);
  }
}

async function computePdfFingerprint(bytes, pdfDoc) {
  if (typeof crypto !== 'undefined' && crypto.subtle && bytes?.byteLength) {
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    return `sha256:${hex}`;
  }
  const fp = pdfDoc?.fingerprints?.find((v) => typeof v === 'string' && v);
  return fp ? `pdfjs:${fp}` : '';
}

async function findExistingBindingForCurrentPdf() {
  const wid = workspaceSelect.value;
  const isHtml = docMode === 'html';
  const docUrl = isHtml ? currentHtmlUrl : currentPdfUrl;
  const docFp = isHtml ? currentHtmlFingerprint : currentPdfFingerprint;
  if ((!isHtml && !currentPdfDoc) || !docUrl) return null;
  const id = isHtml ? { fileId: extractCloudDocFileId(docUrl) } : currentPdfIdentity();
  const target = {
    fingerprint: docFp,
    fileId: id.fileId,
    pdfUrl: docUrl,
  };

  // 1. Check remote PDF / HTML notes on server in current workspace
  if (session?.token && wid) {
    const [remoteNotes, filesRes] = await Promise.all([
      api.workspacePdfNotes(wid, { includeHtml: true }).catch(() => []),
      api.workspaceFiles(wid).catch(() => ({ files: [] })),
    ]);
    for (const r of remoteNotes) {
      const rFid = (r.file_id || extractCloudDocFileId(r.quote_pdf_url) || '').toLowerCase();
      if (
        (docFp && r.quote_pdf_fingerprint && r.quote_pdf_fingerprint === docFp) ||
        (id.fileId && rFid && rFid === id.fileId) ||
        (r.quote_pdf_url && canonicalPdfUrl(r.quote_pdf_url) === canonicalPdfUrl(docUrl))
      ) {
        if (r.page_id) {
          return { workspaceId: wid, projectId: r.project_id || '', pageId: r.page_id };
        }
      }
    }
    if (id.fileId) {
      const fileMatch = (filesRes.files || []).find((f) => f.id.toLowerCase() === id.fileId);
      const firstRef = fileMatch?.used_in?.[0];
      if (firstRef?.id) {
        return { workspaceId: wid, projectId: '', pageId: firstRef.id };
      }
    }
  }

  // 2. Check local sessions that already bound this PDF to a page
  const sessions = await listPdfSessions().catch(() => []);
  for (const s of sessions) {
    if (!s.pageId) continue;
    if (wid && s.workspaceId && s.workspaceId !== wid) continue;
    if (samePdfSessionTarget({ ...s, pageId: '' }, { ...target, pageId: '' })) {
      return { workspaceId: s.workspaceId || wid, projectId: s.projectId || '', pageId: s.pageId };
    }
  }

  return null;
}

function populateBindExistingPages(pid) {
  if (!bindExistingPageSelect) return;
  bindExistingPageSelect.innerHTML = '';
  const list = treeData?.pages?.[pid] || [];
  const flat = flattenPages(list);
  for (const { page, depth } of flat) {
    const opt = document.createElement('option');
    opt.value = page.id;
    opt.textContent = `${'— '.repeat(Math.min(depth, 5))}${page.title || 'Untitled'}`;
    bindExistingPageSelect.appendChild(opt);
  }
  const disabled = !flat.length;
  bindExistingPageSelect.disabled = disabled;
  if (bindExistingSubmit) bindExistingSubmit.disabled = disabled;
}

function closeBindNoteModal({ saveIfUnbound = false } = {}) {
  bindNoteModal?.classList.add('hidden');
  pendingAfterBindCallback = null;
  if (saveIfUnbound && currentPdfDoc && !currentPdfBoundConfirmed) {
    void persistReadingStateNow({ allowSuppressed: true }).catch(() => undefined);
  }
}

function openBindNoteModal({ afterBind = null } = {}) {
  if (!session?.token || !bindNoteModal) {
    openLoginModal('Sign in to bind or create a Cloud Doc note page.');
    return;
  }
  pendingAfterBindCallback = afterBind;
  bindNoteError?.classList.add('hidden');
  if (bindNoteSubtitle) {
    bindNoteSubtitle.textContent = currentPdfName
      ? `"${currentPdfName}" is not bound to a server note yet. Create a dedicated note page or confirm binding to an existing one.`
      : 'Choose a Cloud Doc note page for this PDF.';
  }
  if (bindProjectSelect) {
    bindProjectSelect.innerHTML = '';
    for (const pr of treeData?.projects || []) {
      const opt = document.createElement('option');
      opt.value = pr.id;
      opt.textContent = pr.name;
      bindProjectSelect.appendChild(opt);
    }
    const pid = projectSelect.value || treeData?.projects?.[0]?.id || '';
    if (pid) bindProjectSelect.value = pid;
    if (bindCreateSubmit) bindCreateSubmit.disabled = !pid;
    populateBindExistingPages(pid);
  }
  if (bindNewTitle) {
    bindNewTitle.value = (currentActiveDocName() || (docMode === 'html' ? 'HTML Notes' : 'PDF Notes')).replace(/\.(pdf|html?)$/i, '') || 'Notes';
  }
  bindNoteModal.classList.remove('hidden');
  bindNewTitle?.focus();
  bindNewTitle?.select();
}

async function resolvePdfPageBinding() {
  const explicit = pendingExplicitBinding;
  pendingExplicitBinding = null;
  if (explicit?.pageId) {
    currentPdfBoundConfirmed = true;
    if (pageSelect.value !== explicit.pageId) {
      await loadTreeForWorkspace(explicit.workspaceId || workspaceSelect.value, {
        projectId: explicit.projectId || undefined,
        pageId: explicit.pageId,
      });
    }
    await persistReadingStateNow({ allowSuppressed: true }).catch(() => undefined);
    updatePdfControls();
    return;
  }

  if (!session?.token) {
    currentPdfBoundConfirmed = false;
    await persistReadingStateNow({ allowSuppressed: true }).catch(() => undefined);
    updatePdfControls();
    return;
  }

  const existing = await findExistingBindingForCurrentPdf();
  if (existing?.pageId) {
    currentPdfBoundConfirmed = true;
    await loadTreeForWorkspace(existing.workspaceId || workspaceSelect.value, {
      projectId: existing.projectId || undefined,
      pageId: existing.pageId,
    });
    await persistReadingStateNow({ allowSuppressed: true }).catch(() => undefined);
    updatePdfControls();
    return;
  }

  // New PDF/HTML with no existing binding: keep reading non-blocking; user can bind anytime from the sidebar banner
  currentPdfBoundConfirmed = false;
  pageSelect.value = '';
  updateCloudPageLink();
  updateAttachBar();
  updateNoteEditorPopupTitle();
  updatePdfControls();
  if (currentPdfDoc) void persistReadingStateNow({ allowSuppressed: true }).catch(() => undefined);
  await Promise.all([refreshComments(), loadPageBody()]);
  setSyncState('idle', 'Unbound — click Bind to sync');
}

async function computeSha256Text(text) {
  if (typeof crypto === 'undefined' || !crypto.subtle) return '';
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(text || '')));
  return 'sha256:' + [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function setHtmlInspectMessage(msg = '', isError = false) {
  if (!htmlInspectMsg) return;
  if (!msg) {
    htmlInspectMsg.textContent = '';
    htmlInspectMsg.classList.add('hidden');
    htmlInspectMsg.classList.remove('is-error');
    return;
  }
  htmlInspectMsg.textContent = msg;
  htmlInspectMsg.classList.remove('hidden');
  htmlInspectMsg.classList.toggle('is-error', isError);
}

function renderHtmlInspectBox(elOverlay, box) {
  if (!elOverlay) return;
  if (!box) {
    elOverlay.classList.add('hidden');
    elOverlay.innerHTML = '';
    return;
  }
  elOverlay.style.left = `${box.left}px`;
  elOverlay.style.top = `${box.top}px`;
  elOverlay.style.width = `${box.width}px`;
  elOverlay.style.height = `${box.height}px`;
  elOverlay.innerHTML = '';
  const badge = document.createElement('span');
  badge.className = 'html-inspect-badge';
  badge.textContent = box.label;
  elOverlay.appendChild(badge);
  elOverlay.classList.remove('hidden');
}

function updateHtmlInspectorUi() {
  htmlInspectorBar?.classList.toggle('hidden', !(docMode === 'html' && htmlInspecting));
  if (htmlPickToggleBtn) {
    htmlPickToggleBtn.textContent = htmlPickMode ? 'Picking elements' : 'Pick element';
    htmlPickToggleBtn.classList.toggle('btn-primary', htmlPickMode);
    htmlPickToggleBtn.classList.toggle('btn-secondary', !htmlPickMode);
  }
  const hasSel = Boolean(htmlSelectedEl && htmlSelectedEl.isConnected);
  const hasUndo = htmlUndoStack.length > 0;
  const canSaveCloud = Boolean(session?.token && extractCloudDocFileId(currentHtmlUrl));
  if (htmlRemoveElBtn) htmlRemoveElBtn.disabled = !hasSel;
  if (htmlKeepElBtn) htmlKeepElBtn.disabled = !hasSel;
  if (htmlUndoElBtn) {
    htmlUndoElBtn.disabled = !hasUndo;
    htmlUndoElBtn.textContent = hasUndo ? `Undo (${htmlUndoStack.length})` : 'Undo';
  }
  if (htmlResetElBtn) htmlResetElBtn.disabled = !hasUndo;
  if (htmlSaveElBtn) {
    htmlSaveElBtn.disabled = !hasUndo || !canSaveCloud;
    htmlSaveElBtn.title = canSaveCloud ? 'Save cleaned HTML back to Cloud Doc' : 'Only Cloud Doc HTML files can be saved to server';
  }
  if (htmlInspectSelection) {
    if (hasSel) {
      const label = describeHtmlElement(htmlSelectedEl);
      const preview = (htmlSelectedEl.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80);
      htmlInspectSelection.innerHTML = '';
      const code = document.createElement('code');
      code.textContent = label;
      htmlInspectSelection.appendChild(code);
      if (preview) htmlInspectSelection.appendChild(document.createTextNode(preview));
    } else {
      htmlInspectSelection.textContent = 'Hover & click any element below to inspect or remove it.';
    }
  }
  if (htmlInspectBreadcrumbs) {
    htmlInspectBreadcrumbs.innerHTML = '';
    if (htmlAncestorEls.length > 1) {
      for (let i = 0; i < htmlAncestorEls.length; i++) {
        const node = htmlAncestorEls[i];
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = `html-crumb-btn${i === htmlAncestorEls.length - 1 ? ' is-current' : ''}`;
        btn.textContent = describeHtmlElement(node);
        btn.addEventListener('click', () => selectHtmlInspectElement(node));
        htmlInspectBreadcrumbs.appendChild(btn);
      }
      htmlInspectBreadcrumbs.classList.remove('hidden');
    } else {
      htmlInspectBreadcrumbs.classList.add('hidden');
    }
  }
  if (!htmlInspecting) {
    renderHtmlInspectBox(htmlInspectHover, null);
    renderHtmlInspectBox(htmlInspectSelected, null);
  } else {
    renderHtmlInspectBox(
      htmlInspectSelected,
      hasSel ? measureInspectBox(htmlFrameWrap, htmlFrame, htmlSelectedEl) : null,
    );
  }
  updatePdfControls();
}

function selectHtmlInspectElement(el) {
  const body = htmlFrame?.contentDocument?.body;
  if (!body || !el || !body.contains(el) || el === body) {
    htmlSelectedEl = null;
    htmlAncestorEls = [];
  } else {
    htmlSelectedEl = el;
    const chain = [];
    let cur = el;
    while (cur && cur !== body && body.contains(cur)) {
      chain.unshift(cur);
      cur = cur.parentElement;
    }
    htmlAncestorEls = chain;
  }
  updateHtmlInspectorUi();
}

function setHtmlInspectorOpen(on) {
  htmlInspecting = Boolean(on && docMode === 'html');
  if (htmlInspecting) {
    htmlPickMode = true;
    setHtmlInspectMessage('');
    showSelectionToolbar(null);
  } else {
    htmlSelectedEl = null;
    htmlAncestorEls = [];
  }
  updateHtmlInspectorUi();
}

function removeSelectedHtmlInspectElement() {
  const body = htmlFrame?.contentDocument?.body;
  if (!body || !htmlSelectedEl || htmlSelectedEl === body || !body.contains(htmlSelectedEl)) return;
  htmlUndoStack.push(body.innerHTML);
  const next = htmlSelectedEl.nextElementSibling || htmlSelectedEl.previousElementSibling || (htmlSelectedEl.parentElement !== body ? htmlSelectedEl.parentElement : null);
  htmlSelectedEl.remove();
  renderHtmlInspectBox(htmlInspectHover, null);
  selectHtmlInspectElement(next);
  drawHtmlMarks();
  htmlOutlineNodes = extractHtmlHeadingOutline(htmlFrame.contentDocument);
  renderOutline();
}

function keepOnlySelectedHtmlInspectElement() {
  const body = htmlFrame?.contentDocument?.body;
  if (!body || !htmlSelectedEl || htmlSelectedEl === body || !body.contains(htmlSelectedEl)) return;
  htmlUndoStack.push(body.innerHTML);
  const kept = htmlSelectedEl;
  body.replaceChildren(kept);
  renderHtmlInspectBox(htmlInspectHover, null);
  selectHtmlInspectElement(kept);
  drawHtmlMarks();
  htmlOutlineNodes = extractHtmlHeadingOutline(htmlFrame.contentDocument);
  renderOutline();
}

function undoHtmlInspectChange() {
  const body = htmlFrame?.contentDocument?.body;
  const prev = htmlUndoStack.pop();
  if (!body || prev === undefined) return;
  body.innerHTML = prev;
  renderHtmlInspectBox(htmlInspectHover, null);
  selectHtmlInspectElement(null);
  drawHtmlMarks();
  htmlOutlineNodes = extractHtmlHeadingOutline(htmlFrame.contentDocument);
  renderOutline();
}

function resetHtmlInspectChanges() {
  if (docMode !== 'html' || !currentHtmlRaw) return;
  htmlUndoStack = [];
  setHtmlInspectMessage('');
  selectHtmlInspectElement(null);
  renderHtmlInspectBox(htmlInspectHover, null);
  htmlFrame.srcdoc = sanitizeHtmlForViewer(currentHtmlRaw, currentHtmlSourceUrl);
}

async function saveHtmlInspectChanges() {
  const doc = htmlFrame?.contentDocument;
  const fid = extractCloudDocFileId(currentHtmlUrl);
  if (!doc || !fid || !htmlUndoStack.length) return;
  setHtmlInspectMessage('');
  const cleaned = serializeCleanedHtml(doc);
  currentHtmlRaw = cleaned;
  htmlUndoStack = [];
  selectHtmlInspectElement(null);
  renderHtmlInspectBox(htmlInspectHover, null);
  htmlInspecting = false;
  updateHtmlInspectorUi();
  htmlFrame.srcdoc = sanitizeHtmlForViewer(cleaned, currentHtmlSourceUrl);
  void computeSha256Text(cleaned).then((fp) => {
    if (currentHtmlRaw === cleaned) currentHtmlFingerprint = fp;
  });
  try {
    const payloadKey = await putTaskPayload(cleaned);
    await dispatchBackgroundTask('save-html', {
      title: currentHtmlName || 'Cleaned HTML',
      fileId: fid,
      actionLabel: 'Saved cleaned HTML',
      ...(payloadKey ? { payloadKey } : { html: cleaned }),
    });
    setSyncState('ok', 'Saving HTML in background…');
  } catch (err) {
    setHtmlInspectMessage(err?.message || 'Could not queue HTML save', true);
    setSyncState('error', err?.message || 'Could not save HTML');
  }
}

let htmlFixBusy = false;
const htmlMediaBlobCache = new Map();
const htmlMediaInflight = new Map();
let htmlMediaGeneration = 0;

/** A blob URL keeps the file's bytes in memory until it is revoked: drop them with the document that used them. */
function releaseHtmlMedia() {
  htmlMediaGeneration++;
  for (const url of htmlMediaBlobCache.values()) URL.revokeObjectURL(url);
  htmlMediaBlobCache.clear();
  htmlMediaInflight.clear();
}

async function resolveBlobUrlForCloudPath(cloudPathOrUrl) {
  if (!session?.token || !session?.serverUrl) return '';
  let normalized = '';
  try {
    const u = new URL(cloudPathOrUrl, session.serverUrl);
    if (u.origin !== session.serverUrl || !u.pathname.startsWith('/api/files/')) return '';
    normalized = u.pathname + u.search;
  } catch {
    return '';
  }
  if (htmlMediaBlobCache.has(normalized)) return htmlMediaBlobCache.get(normalized);
  if (htmlMediaInflight.has(normalized)) return htmlMediaInflight.get(normalized);
  const generation = htmlMediaGeneration;
  const task = (async () => {
    try {
      const bytes = await api.fetchFileBytes(normalized);
      if (generation !== htmlMediaGeneration) return ''; // the document was closed meanwhile
      const blobUrl = URL.createObjectURL(new Blob([bytes]));
      htmlMediaBlobCache.set(normalized, blobUrl);
      return blobUrl;
    } catch {
      return '';
    } finally {
      if (generation === htmlMediaGeneration) htmlMediaInflight.delete(normalized);
    }
  })();
  htmlMediaInflight.set(normalized, task);
  return task;
}

async function hydrateCloudMediaInHtmlFrame() {
  const doc = htmlFrame?.contentDocument;
  if (!doc || !session?.token || !session?.serverUrl) return;
  const tasks = [];
  for (const el of doc.querySelectorAll('img, audio, video, source')) {
    const rawSrc = (el.getAttribute('src') || '').trim();
    if (rawSrc && rawSrc.includes('/api/files/')) {
      tasks.push({ el, attr: 'src', dataAttr: 'data-cloud-src', raw: rawSrc });
    }
    const rawPoster = (el.getAttribute('poster') || '').trim();
    if (rawPoster && rawPoster.includes('/api/files/')) {
      tasks.push({ el, attr: 'poster', dataAttr: 'data-cloud-poster', raw: rawPoster });
    }
  }
  if (!tasks.length) return;
  const queue = [...tasks];
  const workers = Math.min(6, queue.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (queue.length) {
        const { el, attr, dataAttr, raw } = queue.shift();
        const blobUrl = await resolveBlobUrlForCloudPath(raw);
        if (blobUrl && htmlFrame.contentDocument === doc) {
          el.setAttribute(dataAttr, raw);
          el.setAttribute(attr, blobUrl);
        }
      }
    }),
  );
}

async function fixHtmlUrlsFromViewer() {
  const fid = extractCloudDocFileId(currentHtmlUrl);
  if (!fid || !currentHtmlRaw || htmlFixBusy) return;
  const { html: fixedHtml, fixedCount } = fixHtmlBaseAndUrls(currentHtmlRaw, currentHtmlSourceUrl);
  currentHtmlRaw = fixedHtml;
  htmlUndoStack = [];
  htmlFrame.srcdoc = sanitizeHtmlForViewer(fixedHtml, currentHtmlSourceUrl);
  void computeSha256Text(fixedHtml).then((fp) => {
    if (currentHtmlRaw === fixedHtml) currentHtmlFingerprint = fp;
  });
  try {
    const payloadKey = await putTaskPayload(fixedHtml);
    await dispatchBackgroundTask('save-html', {
      title: currentHtmlName || 'Fix HTML URLs',
      fileId: fid,
      actionLabel: fixedCount > 0 ? `Fixed ${fixedCount} link(s)` : 'URLs resolved',
      ...(payloadKey ? { payloadKey } : { html: fixedHtml }),
    });
    setSyncState('ok', fixedCount > 0 ? `Fixed ${fixedCount} link(s) (saving…)` : 'Saving resolved URLs…');
  } catch (err) {
    setSyncState('error', err?.message || 'Could not fix URLs');
  }
}

async function downloadMediaFromViewer() {
  const fid = extractCloudDocFileId(currentHtmlUrl);
  const pid = pageSelect?.value;
  if (!fid || !pid || !currentHtmlRaw) return;
  try {
    const payloadKey = await putTaskPayload(currentHtmlRaw);
    await dispatchBackgroundTask('media', {
      title: currentHtmlName || 'HTML media',
      pageId: pid,
      fileId: fid,
      sourceUrl: currentHtmlSourceUrl,
      ...(payloadKey ? { payloadKey } : { rawHtml: currentHtmlRaw }),
    });
    setSyncState('ok', 'Media download running in background');
  } catch (err) {
    setSyncState('error', err?.message || 'Could not queue media task');
  }
}

mountBackgroundTasksBar(viewerBgTasks, {
  onTasksUpdated: (_tasks, completed) => {
    const doneTasks = completed.filter((t) => t.status === 'done');
    const errTasks = completed.filter((t) => t.status === 'error');
    if (errTasks.length) {
      setSyncState('error', errTasks[0].error || 'Background task failed');
    }
    if (!doneTasks.length) return;
    if (doneTasks.some((t) => t.kind === 'bookmark' || t.kind === 'scrape')) {
      if (activeTab === 'clips') void loadClips();
      if (activeTab === 'files') void loadCloudPdfs();
      if (overviewActive) void renderWelcomeRecent();
    }
    const pdfUploadTask = doneTasks.find((t) => t.kind === 'upload-pdf' && t.uploadedFile);
    if (pdfUploadTask) {
      const uploaded = pdfUploadTask.uploadedFile;
      if (pdfUploadTask.pageId && pdfUploadTask.pageId === pageSelect.value && docMode === 'pdf') {
        currentPdfUrl = uploaded.url;
        isCloudDocPdf = true;
        suppressedSessionKey = '';
        uploadedPdfMatch = {
          file: { ...uploaded, used_in: [{ id: pdfUploadTask.pageId, title: selectedPageTitle() || 'Untitled' }] },
          matchedBy: 'uploaded',
        };
        uploadedCheckDone = true;
        updateAttachBar();
        drawAllMarks();
        renderHighlights();
        void persistReadingStateNow({ allowSuppressed: true }).catch(() => undefined);
      }
      if (activeTab === 'files') void loadCloudPdfs();
      setSyncState('ok', `Uploaded "${uploaded.name}"`);
    }
    if (doneTasks.some((t) => t.kind === 'save-html')) {
      const lead = doneTasks.find((t) => t.kind === 'save-html');
      setSyncState('ok', lead?.detail || 'Saved HTML');
      if (activeTab === 'files') void loadCloudPdfs();
    }
    if (doneTasks.some((t) => t.kind === 'delete-notes')) {
      const deletedPages = new Set(doneTasks.filter((t) => t.kind === 'delete-notes' && t.pageId).map((t) => t.pageId));
      if (deletedPages.has(pageSelect.value)) {
        void refreshComments(true);
      }
      if (activeTab === 'files') void loadCloudPdfs();
      if (overviewActive) void renderWelcomeRecent();
    }
    if (doneTasks.some((t) => t.kind === 'media') && docMode === 'html' && currentHtmlUrl) {
      void (async () => {
        try {
          const latestBytes = await api.fetchFileBytes(currentHtmlUrl);
          const latestText = new TextDecoder().decode(latestBytes);
          if (latestText && latestText !== currentHtmlRaw) {
            currentHtmlRaw = latestText;
            currentHtmlFingerprint = await computeSha256Text(latestText);
            htmlFrame.srcdoc = sanitizeHtmlForViewer(latestText, currentHtmlSourceUrl);
          }
        } catch {
          /* viewer may have navigated away */
        }
      })();
    }
  },
});

function bindHtmlFrameEvents() {
  if (htmlDetachFrameListeners) {
    htmlDetachFrameListeners();
    htmlDetachFrameListeners = null;
  }
  const iframe = htmlFrame;
  const iframeDoc = iframe?.contentDocument;
  const iframeWin = iframe?.contentWindow;
  if (!iframe || !iframeDoc || !iframeWin) return;

  const readSelection = () => {
    if (htmlInspecting) return null;
    const body = iframeDoc.body;
    const sel = iframeWin.getSelection();
    const text = sel?.toString().trim() || '';
    if (!sel?.rangeCount || !text || !body) return null;
    const range = sel.getRangeAt(0);
    if (!body.contains(range.startContainer) || !body.contains(range.endContainer)) return null;
    const offsets = rangeToHtmlOffsets(body, range);
    if (!offsets) return null;
    const mr = range.getBoundingClientRect();
    if (!mr.width && !mr.height) return null;
    const iframeRect = iframe.getBoundingClientRect();
    const scaleX = iframe.offsetWidth > 0 ? iframeRect.width / iframe.offsetWidth : 1;
    const scaleY = iframe.offsetHeight > 0 ? iframeRect.height / iframe.offsetHeight : 1;
    return {
      kind: 'html',
      text: text.slice(0, 2000),
      start: offsets.start,
      end: offsets.end,
      x: iframeRect.left + (mr.left + mr.width / 2) * scaleX,
      y: iframeRect.top + mr.top * scaleY,
      bottom: iframeRect.top + mr.bottom * scaleY,
      color: activeSelection?.color || 'yellow',
      shape: activeSelection?.shape || 'highlight',
    };
  };

  const onDown = () => {
    htmlLatestSelection = null;
    showSelectionToolbar(null);
  };
  const onSelChange = () => {
    htmlLatestSelection = readSelection();
  };
  const onMouseUp = (e) => {
    if (htmlInspecting) return;
    if (e.target?.closest?.('#selection-toolbar')) return;
    const picked = readSelection() || htmlLatestSelection;
    htmlLatestSelection = null;
    showSelectionToolbar(picked);
  };
  const onMove = (e) => {
    if (!htmlInspecting || !htmlPickMode || !htmlFrameWrap) return;
    const body = iframeDoc.body;
    const target = e.target instanceof iframeWin.Element ? e.target : null;
    if (!target || !body || target === body || !body.contains(target)) {
      renderHtmlInspectBox(htmlInspectHover, null);
      return;
    }
    renderHtmlInspectBox(htmlInspectHover, measureInspectBox(htmlFrameWrap, iframe, target));
  };
  const onLeave = () => {
    if (htmlInspecting) renderHtmlInspectBox(htmlInspectHover, null);
  };
  const onClick = (e) => {
    if (htmlInspecting && htmlPickMode) {
      const body = iframeDoc.body;
      const target = e.target instanceof iframeWin.Element ? e.target : null;
      if (target && body && target !== body && body.contains(target)) {
        e.preventDefault();
        e.stopPropagation();
        selectHtmlInspectElement(target);
      }
      return;
    }
    if (iframeWin.getSelection()?.toString().trim()) return;
    const hit = e.target?.closest?.('mark.cloud-doc-html-mark');
    if (!hit?.dataset.threadId) return;
    e.preventDefault();
    e.stopPropagation();
    const mr = hit.getBoundingClientRect();
    const iframeRect = iframe.getBoundingClientRect();
    const scaleX = iframe.offsetWidth > 0 ? iframeRect.width / iframe.offsetWidth : 1;
    const scaleY = iframe.offsetHeight > 0 ? iframeRect.height / iframe.offsetHeight : 1;
    openHighlightPopover(hit.dataset.threadId, {
      left: iframeRect.left + mr.left * scaleX,
      top: iframeRect.top + mr.top * scaleY,
      right: iframeRect.left + mr.right * scaleX,
      bottom: iframeRect.top + mr.bottom * scaleY,
      width: mr.width * scaleX,
      height: mr.height * scaleY,
    });
  };
  const onKeyDown = (e) => {
    if (!htmlInspecting) return;
    if ((e.key === 'Delete' || e.key === 'Backspace') && htmlSelectedEl) {
      e.preventDefault();
      removeSelectedHtmlInspectElement();
    } else if (e.key === 'Escape') {
      setHtmlInspectorOpen(false);
    }
  };
  const onScroll = () => {
    if (htmlInspecting && htmlSelectedEl && htmlFrameWrap) {
      renderHtmlInspectBox(htmlInspectSelected, measureInspectBox(htmlFrameWrap, iframe, htmlSelectedEl));
    }
  };

  iframeDoc.addEventListener('mousedown', onDown);
  iframeDoc.addEventListener('selectionchange', onSelChange);
  iframeDoc.addEventListener('mouseup', onMouseUp);
  document.addEventListener('mouseup', onMouseUp);
  iframeDoc.addEventListener('mousemove', onMove);
  iframeDoc.addEventListener('mouseleave', onLeave);
  iframeDoc.addEventListener('click', onClick, true);
  iframeDoc.addEventListener('keydown', onKeyDown);
  iframeDoc.addEventListener('scroll', onScroll, { passive: true });

  htmlDetachFrameListeners = () => {
    iframeDoc.removeEventListener('mousedown', onDown);
    iframeDoc.removeEventListener('selectionchange', onSelChange);
    iframeDoc.removeEventListener('mouseup', onMouseUp);
    document.removeEventListener('mouseup', onMouseUp);
    iframeDoc.removeEventListener('mousemove', onMove);
    iframeDoc.removeEventListener('mouseleave', onLeave);
    iframeDoc.removeEventListener('click', onClick, true);
    iframeDoc.removeEventListener('keydown', onKeyDown);
    iframeDoc.removeEventListener('scroll', onScroll);
  };
}

htmlFrame?.addEventListener('load', () => {
  if (docMode !== 'html' || !htmlFrame.contentDocument) return;
  drawHtmlMarks();
  htmlOutlineNodes = extractHtmlHeadingOutline(htmlFrame.contentDocument);
  renderOutline();
  bindHtmlFrameEvents();
  updateHtmlInspectorUi();
  void hydrateCloudMediaInHtmlFrame();
});

async function openHtmlFromText(rawHtml, name, canonicalUrl, { cloudFile = false, sourceUrl = '' } = {}) {
  setSidebarError('');
  clearLocalResumePrompt();
  clearTimeout(progressTimer);
  progressTimer = 0;
  if (scrollFrame) {
    cancelAnimationFrame(scrollFrame);
    scrollFrame = 0;
  }
  await persistReadingStateNow().catch(() => undefined);
  closeHighlightPopover();
  cancelPendingPdfRenders();
  if (currentPdfTask) {
    await currentPdfTask.destroy().catch(() => undefined);
    currentPdfTask = null;
  }
  if (htmlDetachFrameListeners) {
    htmlDetachFrameListeners();
    htmlDetachFrameListeners = null;
  }
  currentPdfDoc = null;
  currentPdfBytes = null;
  currentPdfName = '';
  currentPdfUrl = '';
  currentPdfFingerprint = '';
  isCloudDocPdf = false;
  pageCount = 0;
  pdfPages.innerHTML = '';
  resetOutlineState();
  htmlOutlineNodes = [];

  docMode = 'html';
  overviewActive = false;
  currentHtmlRaw = String(rawHtml || '');
  currentHtmlName = name || 'page.html';
  releaseHtmlMedia();
  currentHtmlUrl = canonicalUrl || `local:${currentHtmlName}`;
  currentHtmlSourceUrl = sourceUrl || '';
  isCloudDocHtml = !!cloudFile;
  currentHtmlZoom = 1;
  htmlInspecting = false;
  htmlUndoStack = [];
  htmlSelectedEl = null;
  htmlAncestorEls = [];
  currentPdfBoundConfirmed = false;
  document.title = `${currentHtmlName} — Cloud Doc`;

  pdfWelcome.classList.add('hidden');
  pdfError.classList.add('hidden');
  pdfLoading.classList.add('hidden');
  currentHtmlFingerprint = await computeSha256Text(currentHtmlRaw);
  updatePdfControls();
  updateAttachBar();
  updateCloudPageLink();
  updateNavBarUi();
  updateHtmlInspectorUi();
  htmlFrame.srcdoc = sanitizeHtmlForViewer(currentHtmlRaw, currentHtmlSourceUrl);
  renderHighlights();
  await bootTreePromise.catch(() => undefined);
  await resolvePdfPageBinding();
}

async function openPdfFromBytes(bytes, name, canonicalUrl, cloudFile) {
  setSidebarError('');
  clearLocalResumePrompt();
  clearTimeout(progressTimer);
  progressTimer = 0;
  if (scrollFrame) {
    cancelAnimationFrame(scrollFrame);
    scrollFrame = 0;
  }
  await persistReadingStateNow().catch(() => undefined);
  isRestoringScroll = true;
  suppressedSessionKey = '';
  uploadedPdfMatch = null;
  uploadedCheckDone = false;
  currentPdfBoundConfirmed = false;
  closeHighlightPopover();
  cancelPendingPdfRenders();
  if (currentPdfTask) {
    await currentPdfTask.destroy().catch(() => undefined);
    currentPdfTask = null;
  }
  if (htmlDetachFrameListeners) {
    htmlDetachFrameListeners();
    htmlDetachFrameListeners = null;
  }
  docMode = 'pdf';
  overviewActive = false;
  currentHtmlRaw = '';
  releaseHtmlMedia();
  currentHtmlUrl = '';
  currentHtmlFingerprint = '';
  currentHtmlSourceUrl = '';
  htmlInspecting = false;
  currentPdfDoc = null;
  currentPdfBytes = bytes;
  currentPdfName = name || 'document.pdf';
  currentPdfUrl = canonicalUrl || `local:${currentPdfName}`;
  currentPdfFingerprint = '';
  isCloudDocPdf = !!cloudFile;
  document.title = `${currentPdfName} — Cloud Doc`;

  pdfWelcome.classList.add('hidden');
  pdfError.classList.add('hidden');
  pdfLoading.classList.remove('hidden');
  currentPage = 1;
  pendingScrollOffset = 0;
  pageCount = 0;
  pdfPages.innerHTML = '';
  resetOutlineState();
  updatePdfControls();
  updateAttachBar();
  updateNavBarUi();

  try {
    const fpPromise = computePdfFingerprint(bytes, null).catch(() => '');
    currentPdfTask = pdfjsLib.getDocument({
      data: bytes.slice(),
      cMapUrl: chrome.runtime.getURL('vendor/cmaps/'),
      cMapPacked: true,
      standardFontDataUrl: chrome.runtime.getURL('vendor/standard_fonts/'),
      wasmUrl: chrome.runtime.getURL('vendor/wasm/'),
      iccUrl: chrome.runtime.getURL('vendor/iccs/'),
    });
    const [pdf, computedFp] = await Promise.all([currentPdfTask.promise, fpPromise]);
    currentPdfDoc = pdf;
    currentPdfFingerprint = computedFp || (await computePdfFingerprint(null, pdf));
    void loadPdfOutline(pdf);

    const id = currentPdfIdentity();
    let saved = await getReadingProgress(id).catch(() => null);
    if (!saved && currentPdfName && !currentPdfUrl.startsWith('local:')) {
      saved = await getReadingProgress({ pdfUrl: `local:${currentPdfName}` }).catch(() => null);
    }
    if (saved && saved.page >= 1 && saved.page <= pdf.numPages) {
      currentPage = saved.page;
      pendingScrollOffset = saved.pageOffset || 0;
      if (saved.zoom && saved.zoom.mode) {
        zoom = saved.zoom;
      }
    }

    pdfLoading.classList.add('hidden');
    if (!cloudFile && bytes?.byteLength) {
      pendingCachePromise = cacheLocalPdf({ fingerprint: currentPdfFingerprint, name: currentPdfName, bytes });
    }
    updateAttachBar();
    updateCloudPageLink();
    await renderPdfPages();
    drawAllMarks();
    renderHighlights();
    await bootTreePromise.catch(() => undefined);
    await resolvePdfPageBinding();
    if (saved && saved.page > 1) {
      setSyncState('ok', `Resumed p.${saved.page}/${pdf.numPages}`);
    }
  } catch (err) {
    isRestoringScroll = false;
    pdfLoading.classList.add('hidden');
    pdfError.textContent = `Could not open PDF: ${err?.message || err}`;
    pdfError.classList.remove('hidden');
  }
}

async function openPdfFromUrl(rawUrl, explicitName, opts = {}) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return;
  const preferHtml = opts.kind === 'html' || isHtmlUrl(trimmed);
  setSidebarError('');
  clearLocalResumePrompt();
  if (trimmed.startsWith('local:')) {
    const localName = explicitName || safeDecodeURIComponent(trimmed.slice(6)) || 'document.pdf';
    const fp = opts.fingerprint || pendingExplicitBinding?.expectedFingerprint || '';
    const resolved = await resolveLocalPdfSource({
      name: localName,
      fingerprint: fp,
      pageId: opts.pageId || pendingExplicitBinding?.pageId || pageSelect.value || '',
      workspaceId: opts.workspaceId || pendingExplicitBinding?.workspaceId || workspaceSelect.value || '',
    });
    if (resolved?.kind === 'bytes') {
      await openPdfFromBytes(resolved.bytes, resolved.name, canonicalPdfUrl(trimmed) || `local:${resolved.name}`, false);
      return;
    }
    if (resolved?.kind === 'url') {
      await openPdfFromUrl(resolved.url, resolved.name, opts);
      return;
    }
    if (!pendingExplicitBinding && opts.pageId) {
      pendingExplicitBinding = {
        workspaceId: opts.workspaceId || workspaceSelect.value || '',
        projectId: opts.projectId || '',
        pageId: opts.pageId,
        expectedName: localName,
        expectedFingerprint: fp,
      };
    } else if (pendingExplicitBinding && !pendingExplicitBinding.expectedName) {
      pendingExplicitBinding.expectedName = localName;
    }
    showLocalResumePrompt({ name: localName, page: opts.page || 0 });
    return;
  }
  clearTimeout(progressTimer);
  progressTimer = 0;
  if (scrollFrame) {
    cancelAnimationFrame(scrollFrame);
    scrollFrame = 0;
  }
  await persistReadingStateNow().catch(() => undefined);
  isRestoringScroll = true;
  cancelPendingPdfRenders();
  currentPdfDoc = null;
  pageCount = 0;
  const cleanUrl = canonicalPdfUrl(trimmed) || trimmed.split('#')[0];
  const cloudPath = extractCloudDocFilePath(cleanUrl, session?.serverUrl);
  pdfWelcome.classList.add('hidden');
  pdfError.classList.add('hidden');
  pdfLoading.classList.remove('hidden');
  pdfPages.innerHTML = '';

  const fallbackName = explicitName || (preferHtml
    ? safeDecodeURIComponent(cleanUrl.split('?')[0].split('/').pop() || 'page.html')
    : pdfDisplayNameFromUrl(cleanUrl));
  try {
    let bytes;
    if (cloudPath) {
      if (!session?.token) {
        isRestoringScroll = false;
        openLoginModal('Sign in to open files stored on your Cloud Doc server.');
        pdfLoading.classList.add('hidden');
        pdfWelcome.classList.remove('hidden');
        return;
      }
      bytes = await api.fetchFileBytes(cloudPath);
      if (preferHtml && !hasPdfMagicBytes(bytes)) {
        await openHtmlFromText(new TextDecoder().decode(bytes), fallbackName, cloudPath, {
          cloudFile: true,
          sourceUrl: opts.sourceUrl || '',
        });
      } else {
        await openPdfFromBytes(bytes, fallbackName, cloudPath, true);
      }
    } else {
      urlInput.value = cleanUrl;
      const res = await fetch(cleanUrl);
      if (!res.ok) throw new Error(`Server returned HTTP ${res.status}`);
      const ctype = (res.headers.get('content-type') || '').toLowerCase();
      const dispName = filenameFromContentDisposition(res.headers.get('content-disposition'));
      const rawBytes = new Uint8Array(await res.arrayBuffer());
      const isHtmlCtype = ctype.includes('text/html') || ctype.includes('application/xhtml+xml');
      const looksLikePdf = ctype.includes('application/pdf') || ctype.includes('application/x-pdf') || hasPdfMagicBytes(rawBytes) || (isPdfUrl(cleanUrl) && !isHtmlCtype);
      if (looksLikePdf) {
        const pdfName = explicitName || (dispName ? (/\.pdf$/i.test(dispName) ? dispName : `${dispName}.pdf`) : pdfDisplayNameFromUrl(cleanUrl));
        await openPdfFromBytes(rawBytes, pdfName, cleanUrl, false);
      } else if (preferHtml || isHtmlCtype) {
        const htmlText = new TextDecoder().decode(rawBytes);
        await openHtmlFromText(htmlText, fallbackName, cleanUrl, {
          cloudFile: false,
          sourceUrl: opts.sourceUrl || cleanUrl,
        });
      } else {
        await openPdfFromBytes(rawBytes, fallbackName, cleanUrl, false);
      }
    }
  } catch (err) {
    isRestoringScroll = false;
    pdfLoading.classList.add('hidden');
    const isFileUrl = cleanUrl.startsWith('file://');
    pdfError.textContent = isFileUrl
      ? 'Chrome blocked reading this local file:// URL. Enable "Allow access to file URLs" in chrome://extensions for Cloud Doc Notes & Clipper, or click "Open File" / drag & drop the file here.'
      : `Could not load document (${err?.message || err}).`;
    pdfError.classList.remove('hidden');
  }
}

async function openLocalFile(file) {
  if (!file) return;
  if (file.type === 'text/html' || /\.html?$/i.test(file.name)) {
    const htmlText = await file.text();
    await openHtmlFromText(htmlText, file.name, `local:${file.name}`, { cloudFile: false });
    return;
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  await openPdfFromBytes(bytes, file.name, `local:${file.name}`, false);
}

// Selection handling in PDF
function readCurrentPdfSelection() {
  const sel = window.getSelection();
  const text = sel?.toString().trim() || '';
  if (!sel?.rangeCount || !text) return null;
  const anchorNode = sel.anchorNode;
  const el = anchorNode && (anchorNode instanceof Element ? anchorNode : anchorNode.parentElement);
  const pageEl = el?.closest('.pdf-page');
  if (!pageEl || !pdfPages.contains(pageEl)) return null;
  const pageRect = pageEl.getBoundingClientRect();
  const rects = [];
  const range = sel.getRangeAt(0);
  const clientRects = range.getClientRects();
  for (let i = 0; i < clientRects.length; i++) {
    const r = clientRects[i];
    if (!r.width || !r.height) continue;
    rects.push([
      (r.left - pageRect.left) / pageRect.width,
      (r.top - pageRect.top) / pageRect.height,
      r.width / pageRect.width,
      r.height / pageRect.height,
    ]);
  }
  const cleaned = cleanRects(rects);
  if (!cleaned.length) return null;
  const box = range.getBoundingClientRect();
  return {
    text: text.slice(0, 500),
    page: Number(pageEl.dataset.page),
    rects: cleaned.map((r) => r.map((n) => Math.round(n * 10000) / 10000)),
    x: box.left + box.width / 2,
    y: box.top,
    bottom: box.bottom,
    color: activeSelection?.color || 'yellow',
    shape: activeSelection?.shape || 'highlight',
  };
}

function renderMiniStylePickers(shapeContainer, colorContainer, currentShape, currentColor, onShape, onColor) {
  shapeContainer.innerHTML = '';
  colorContainer.innerHTML = '';
  const hex = COLOR_MAP[currentColor] || '#facc15';
  for (const s of SHAPES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `shape-btn${currentShape === s.value ? ' is-selected' : ''}`;
    btn.title = s.label;
    btn.style.setProperty('--hl', hex);
    const span = document.createElement('span');
    span.className = `shape-preview-${s.value}`;
    span.textContent = 'Ab';
    btn.appendChild(span);
    btn.addEventListener('mousedown', (e) => e.preventDefault());
    btn.addEventListener('click', () => onShape(s.value));
    shapeContainer.appendChild(btn);
  }
  for (const c of COLORS) {
    const dot = document.createElement('button');
    dot.type = 'button';
    dot.className = `color-dot${currentColor === c.value ? ' is-selected' : ''}`;
    dot.title = c.label;
    dot.style.setProperty('--hl', c.color);
    dot.addEventListener('mousedown', (e) => e.preventDefault());
    dot.addEventListener('click', () => onColor(c.value));
    colorContainer.appendChild(dot);
  }
}

function showSelectionToolbar(sel) {
  activeSelection = sel;
  if (!sel) {
    selectionToolbar.classList.add('hidden');
    return;
  }
  renderMiniStylePickers(
    selShapes,
    selColors,
    sel.shape,
    sel.color,
    (shape) => {
      activeSelection = { ...activeSelection, shape };
      showSelectionToolbar(activeSelection);
    },
    async (color) => {
      const picked = activeSelection || sel;
      if (!picked) return;
      const isHtmlSel = picked.kind === 'html';
      // Hide toolbar and clear selection immediately so rapid clicks can't stack duplicate highlights
      showSelectionToolbar(null);
      if (isHtmlSel) {
        htmlFrame?.contentWindow?.getSelection()?.removeAllRanges();
      } else {
        window.getSelection()?.collapseToEnd();
      }
      await createPdfComment({
        kind: isHtmlSel ? 'html' : 'pdf',
        text: picked.text,
        ...(isHtmlSel ? { start: picked.start, end: picked.end } : { page: picked.page, rects: picked.rects }),
        pdfUrl: isHtmlSel ? currentHtmlUrl : currentPdfUrl,
        pdfFingerprint: isHtmlSel ? currentHtmlFingerprint : currentPdfFingerprint,
        color,
        shape: picked.shape,
        body: '',
      });
    },
  );
  selectionToolbar.classList.remove('hidden');
  const w = selectionToolbar.offsetWidth || 260;
  const h = selectionToolbar.offsetHeight || 36;
  const left = Math.min(Math.max(sel.x, w / 2 + 8), window.innerWidth - w / 2 - 8);
  const above = sel.y - h - 10 >= 8;
  selectionToolbar.style.left = `${left}px`;
  selectionToolbar.style.top = `${above ? sel.y : sel.bottom + h + 14}px`;
}

function openHighlightComposer(sel) {
  if (!session?.token) {
    openLoginModal('Sign in to save notes to Cloud Doc.');
    return;
  }
  if (!pageSelect.value) {
    openBindNoteModal({ afterBind: () => openHighlightComposer(sel) });
    return;
  }
  setTab('highlights');
  const isHtmlSel = sel.kind === 'html';
  composerDraft = {
    kind: isHtmlSel ? 'html' : 'pdf',
    text: sel.text,
    ...(isHtmlSel ? { start: sel.start, end: sel.end } : { page: sel.page, rects: sel.rects }),
    pdfUrl: isHtmlSel ? currentHtmlUrl : currentPdfUrl,
    pdfFingerprint: isHtmlSel ? currentHtmlFingerprint : currentPdfFingerprint,
    color: sel.color || 'yellow',
    shape: sel.shape || 'highlight',
  };
  renderComposer();
  hlComposerBody.focus();
}

function renderComposer() {
  if (!composerDraft) {
    hlComposer.classList.add('hidden');
    return;
  }
  hlComposer.classList.remove('hidden');
  hlComposerQuote.style.borderLeftColor = COLOR_MAP[composerDraft.color] || '#facc15';
  hlComposerQuote.textContent = composerDraft.kind === 'html'
    ? `HTML · "${composerDraft.text}"`
    : `p.${composerDraft.page} · "${composerDraft.text}"`;
  renderMiniStylePickers(
    composerShapes,
    composerColors,
    composerDraft.shape,
    composerDraft.color,
    (shape) => {
      composerDraft.shape = shape;
      renderComposer();
    },
    (color) => {
      composerDraft.color = color;
      renderComposer();
    },
  );
}

async function createPdfComment({ kind = 'pdf', text, page, rects, start, end, pdfUrl, pdfFingerprint, color, shape, body }) {
  if (!session?.token) {
    openLoginModal('Sign in to sync highlights with Cloud Doc.');
    return;
  }
  const pageId = pageSelect.value;
  if (!pageId) {
    openBindNoteModal({
      afterBind: () => void createPdfComment({ kind, text, page, rects, start, end, pdfUrl, pdfFingerprint, color, shape, body }),
    });
    return;
  }
  setSidebarError('');
  setSyncState('syncing', 'Syncing…');
  try {
    const isHtml = kind === 'html';
    const fp = pdfFingerprint || (isHtml ? currentHtmlFingerprint : currentPdfFingerprint);
    await api.addComment(pageId, body, {
      quote: text,
      ...(isHtml
        ? { quoteStart: start, quoteEnd: end }
        : { quotePage: page, quoteRects: rects }),
      quotePdfUrl: pdfUrl,
      ...(fp ? { quotePdfFingerprint: fp } : {}),
      quoteColor: color,
      quoteShape: shape,
    });
    suppressedSessionKey = '';
    await refreshComments();
    await persistReadingStateNow({ allowSuppressed: true }).catch(() => undefined);
    if (activeTab === 'files') void loadCloudPdfs();
  } catch (err) {
    setSyncState('error', 'Sync failed');
    setSidebarError(err?.message || 'Could not save highlight');
  }
}

// Sidebar Tree & Page Selection
function flattenPages(list) {
  const byParent = new Map();
  for (const p of list) {
    const key = p.parent_id || '__root__';
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key).push(p);
  }
  const out = [];
  const walk = (parentId, depth) => {
    const kids = byParent.get(parentId) || [];
    for (const p of kids) {
      out.push({ page: p, depth });
      walk(p.id, depth + 1);
    }
  };
  walk('__root__', 0);
  return out;
}

function updateCloudPageLink() {
  const wid = workspaceSelect.value;
  const pid = pageSelect.value;
  if (session?.serverUrl && wid && pid) {
    const href = `${session.serverUrl}/w/${encodeURIComponent(wid)}/p/${encodeURIComponent(pid)}`;
    openCloudPageLink.href = href;
    openCloudPageLink.classList.remove('hidden');
    if (bindingNoteBanner && bindingNoteTitle) {
      const pageTitle = selectedPageTitle() || 'Untitled';
      const projTitle = projectSelect.selectedOptions?.[0]?.textContent || '';
      bindingNoteTitle.textContent = pageTitle;
      bindingNoteTitle.href = href;
      bindingNoteTitle.classList.remove('is-unbound');
      bindingNoteTitle.title = projTitle ? `${projTitle} / ${pageTitle}` : pageTitle;
      bindNoteTriggerBtn?.classList.add('hidden');
      openNoteEditorBannerBtn?.classList.remove('hidden');
      bindingNoteBanner.classList.remove('hidden');
    }
  } else if (session?.token && hasActiveDocument()) {
    openCloudPageLink.classList.add('hidden');
    if (bindingNoteBanner && bindingNoteTitle) {
      bindingNoteTitle.textContent = 'Unbound (choose or create note)';
      bindingNoteTitle.removeAttribute('href');
      bindingNoteTitle.classList.add('is-unbound');
      bindingNoteTitle.title = 'Bind this document to a Cloud Doc note page';
      bindNoteTriggerBtn?.classList.remove('hidden');
      openNoteEditorBannerBtn?.classList.add('hidden');
      bindingNoteBanner.classList.remove('hidden');
    }
  } else {
    openCloudPageLink.classList.add('hidden');
    bindingNoteBanner?.classList.add('hidden');
  }
}

async function loadWorkspacesAndTree(preferred = {}, opts = {}) {
  if (!session?.token) return;
  const workspaces = session.workspaces || [];
  workspaceSelect.innerHTML = '';
  for (const w of workspaces) {
    const opt = document.createElement('option');
    opt.value = w.id;
    opt.textContent = w.displayName || w.name;
    workspaceSelect.appendChild(opt);
  }
  const prefs = await getPrefs();
  const preferredDefaultWid = prefs.pdfWorkspaceId || prefs.defaultWorkspaceId;
  const wid = preferred.workspaceId && workspaces.some((w) => w.id === preferred.workspaceId)
    ? preferred.workspaceId
    : (preferredDefaultWid && workspaces.some((w) => w.id === preferredDefaultWid)
      ? preferredDefaultWid
      : (prefs.workspaceId && workspaces.some((w) => w.id === prefs.workspaceId) ? prefs.workspaceId : (workspaces[0]?.id || '')));
  if (!wid) {
    projectSelect.innerHTML = '';
    pageSelect.innerHTML = '';
    updateCloudPageLink();
    return;
  }
  workspaceSelect.value = wid;
  await savePrefs({ workspaceId: wid });
  await loadTreeForWorkspace(wid, preferred, opts);
}

async function loadTreeForWorkspace(wid, preferred = {}, opts = {}) {
  if (!wid || !session?.token) return;
  treeData = await api.tree(wid);
  const projects = treeData.projects || [];
  projectSelect.innerHTML = '';
  for (const pr of projects) {
    const opt = document.createElement('option');
    opt.value = pr.id;
    opt.textContent = pr.name;
    projectSelect.appendChild(opt);
  }

  const prefs = await getPrefs();
  const pdfDefaultProj = wid === prefs.pdfWorkspaceId ? prefs.pdfProjectId : '';
  let targetProjectId = preferred.projectId || pdfDefaultProj || prefs.projectId || projects[0]?.id || '';
  if (preferred.pageId) {
    for (const [projId, list] of Object.entries(treeData.pages || {})) {
      if (list.some((p) => p.id === preferred.pageId)) {
        targetProjectId = projId;
        break;
      }
    }
  }
  if (!projects.some((p) => p.id === targetProjectId)) {
    targetProjectId = projects[0]?.id || '';
  }
  if (targetProjectId) {
    projectSelect.value = targetProjectId;
    await savePrefs({ projectId: targetProjectId });
  }
  const allowAutoDefault = opts.allowAutoDefault !== false;
  await populatePagesForProject(targetProjectId, preferred.pageId || (allowAutoDefault ? prefs.pageId : ''), opts);
  if (activeTab === 'files' && !isSwitchingManagerItem) {
    void loadCloudPdfs();
  }
  if (activeTab === 'clips' && !isSwitchingManagerItem) {
    void loadClips();
  }
}

async function populatePagesForProject(pid, preferredPageId, opts = {}) {
  pageSelect.innerHTML = '';
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = '— Unbound (select or create page) —';
  pageSelect.appendChild(placeholder);

  const list = treeData?.pages?.[pid] || [];
  const flat = flattenPages(list);
  for (const { page, depth } of flat) {
    const opt = document.createElement('option');
    opt.value = page.id;
    opt.textContent = `${'— '.repeat(Math.min(depth, 5))}${page.title || 'Untitled'}`;
    pageSelect.appendChild(opt);
  }
  const allowAutoDefault = opts.allowAutoDefault !== false;
  const pageId = preferredPageId && list.some((p) => p.id === preferredPageId)
    ? preferredPageId
    : (allowAutoDefault ? (flat[0]?.page.id || '') : '');
  pageSelect.value = pageId;
  if (pageId) {
    await savePrefs({ pageId });
  }
  updateCloudPageLink();
  updateAttachBar();
  updateNoteEditorPopupTitle();
  updatePdfControls();
  if (currentPdfDoc && currentPdfBoundConfirmed && pageId && !isSwitchingManagerItem) {
    await persistReadingStateNow({ allowSuppressed: true }).catch(() => undefined);
  }
  await Promise.all([refreshComments(), loadPageBody()]);
}

function postToNoteEditor(msg) {
  if (!noteEditorFrame?.contentWindow) return false;
  noteEditorFrame.contentWindow.postMessage(msg, window.location.origin);
  return true;
}

function updateNoteEditorPopupTitle() {
  if (!noteEditorPopupTitle) return;
  const pageTitle = selectedPageTitle();
  noteEditorPopupTitle.textContent = pageTitle ? `Note Editor — ${pageTitle}` : 'Note Editor';
}

function openNoteEditorPopup({ workspaceId, projectId, pageId, citation = null } = {}) {
  if (!session?.token) {
    openLoginModal('Sign in to open the Note Editor.');
    return;
  }
  const wid = workspaceId ?? workspaceSelect.value ?? '';
  const pid = projectId ?? projectSelect.value ?? '';
  const targetPageId = pageId ?? pageSelect.value ?? '';
  if (citation) {
    pendingEditorCite = { pageId: targetPageId, ...citation };
  }
  noteEditorPopup?.classList.remove('hidden');
  updateNoteEditorPopupTitle();

  const qs = new URLSearchParams({ embedded: '1' });
  if (wid) qs.set('workspaceId', wid);
  if (pid) qs.set('projectId', pid);
  if (targetPageId) qs.set('pageId', targetPageId);
  const nextUrl = chrome.runtime.getURL(`note-editor.html?${qs.toString()}`);

  if (!noteEditorLoadedUrl || !noteEditorFrame.getAttribute('src')) {
    noteEditorLoadedUrl = nextUrl;
    noteEditorReadyPageId = '';
    noteEditorFrame.src = nextUrl;
    return;
  }

  if (targetPageId && targetPageId === noteEditorReadyPageId) {
    if (pendingEditorCite) {
      const toSend = pendingEditorCite;
      pendingEditorCite = null;
      postToNoteEditor({ type: 'cite-comment', ...toSend });
    }
  } else {
    noteEditorReadyPageId = '';
    postToNoteEditor({ type: 'switch-page', workspaceId: wid, projectId: pid, pageId: targetPageId });
  }
}

function closeNoteEditorPopup() {
  if (!noteEditorPopup || noteEditorPopup.classList.contains('hidden')) return;
  postToNoteEditor({ type: 'flush-sync' });
  noteEditorPopup.classList.add('hidden');
  void loadPageBody();
}

function openCurrentPageInStandaloneEditor() {
  if (!session?.token) {
    openLoginModal('Sign in to open the Note Editor.');
    return;
  }
  if (!pageSelect.value && currentPdfDoc) {
    openBindNoteModal({ afterBind: openCurrentPageInStandaloneEditor });
    return;
  }
  openNoteEditorPopup({
    workspaceId: workspaceSelect.value || '',
    projectId: projectSelect.value || '',
    pageId: pageSelect.value || '',
  });
}

function citeIntoNoteEditor({ quote = '', quotePage = null, body = '', author = '' }) {
  const targetPageId = pageSelect.value || '';
  if (!targetPageId) {
    if (currentPdfDoc) {
      openBindNoteModal({ afterBind: () => citeIntoNoteEditor({ quote, quotePage, body, author }) });
    } else {
      setSidebarError('Select or create a target Cloud Doc page first.');
    }
    return;
  }
  openNoteEditorPopup({
    workspaceId: workspaceSelect.value || '',
    projectId: projectSelect.value || '',
    pageId: targetPageId,
    citation: { quote, quotePage, body, author },
  });
}

function jumpToClipKeyword(rawKw) {
  const clean = String(rawKw || '').trim().replace(/^#+/, '').toLocaleLowerCase();
  if (!clean) return;
  activeClipKeyword = clean;
  if (clipsSearch) clipsSearch.value = '';
  setTab('clips');
}

function renderTextWithClickableKeywords(container, rawText) {
  container.textContent = '';
  const re = /(^|[^\p{L}\p{N}_:/&=#])#([\p{L}\p{N}_-]{1,48})(?![\p{L}\p{N}_-])/gu;
  let last = 0;
  let m;
  while ((m = re.exec(rawText)) !== null) {
    const hashPos = m.index + (m[1]?.length || 0);
    if (hashPos > last) {
      container.appendChild(document.createTextNode(rawText.slice(last, hashPos)));
    }
    const kw = m[2];
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'clip-kw';
    btn.textContent = `#${kw}`;
    btn.title = `Search #${kw} in Clips`;
    btn.addEventListener('click', () => jumpToClipKeyword(kw));
    container.appendChild(btn);
    last = hashPos + 1 + kw.length;
  }
  if (last < rawText.length) {
    container.appendChild(document.createTextNode(rawText.slice(last)));
  }
}

async function loadPageBody() {
  const pageId = pageSelect.value;
  if (!session?.token || !pageId) {
    pageBodyPreviewTitle.textContent = 'No page selected';
    pageBodyPreview.textContent = session?.token
      ? 'Select or create a Cloud Doc page above, then open the standalone complete editor.'
      : 'Sign in to view or edit the server page main body.';
    pageBodyStatus.textContent = '';
    pageBodyHint.textContent = 'Synced complete BlockNote editor';
    openNoteEditorBtn.disabled = !session?.token;
    return;
  }
  openNoteEditorBtn.disabled = false;
  pageBodyStatus.textContent = 'Loading…';
  try {
    const res = await api.pageBody(pageId);
    if (pageSelect.value !== pageId) return;
    pageBodyPreviewTitle.textContent = res.title || selectedPageTitle() || 'Untitled';
    const raw = (res.content || '').trim();
    if (raw) renderTextWithClickableKeywords(pageBodyPreview, raw);
    else pageBodyPreview.textContent = '(Empty page body — open Standalone Editor to start writing)';
    pageBodyStatus.textContent = res.canEdit ? 'Editor' : `Read-only (${res.role || 'viewer'})`;
    pageBodyHint.textContent = res.preservedMediaCount > 0
      ? `${res.preservedMediaCount} embedded PDF/media block${res.preservedMediaCount === 1 ? '' : 's'} on this page`
      : 'Complete BlockNote editor in dedicated tab';
  } catch (err) {
    pageBodyStatus.textContent = 'Load failed';
    setSidebarError(err?.message || 'Could not load page main body');
  }
}

function commentsSignature(list, pageId) {
  let sig = `${pageId}:${list.length}:`;
  for (const c of list) {
    sig += `${c.id},${c.parent_id || ''},${c.edited_at || 0},${c.resolved_at || 0},${c.quote_color || ''},${c.quote_shape || ''};`;
  }
  return sig;
}

async function refreshComments(forceRender = false) {
  const pageId = pageSelect.value;
  if (!session?.token || !pageId) {
    comments = [];
    lastCommentsSig = '';
    drawAllMarks();
    renderHighlights();
    renderDiscussion();
    setSyncState('idle', 'Idle');
    return;
  }
  setSyncState('syncing', 'Syncing…');
  try {
    const next = await api.comments(pageId);
    const sig = commentsSignature(next, pageId);
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, '0');
    const mm = String(now.getMinutes()).padStart(2, '0');
    setSyncState('ok', `Synced ${hh}:${mm}`);
    setSidebarError('');
    if (!forceRender && sig === lastCommentsSig) return;
    lastCommentsSig = sig;
    comments = next;
  } catch (err) {
    setSyncState('error', 'Sync error');
    setSidebarError(err?.message || 'Could not sync notes');
    if (err?.status === 401) {
      session = null;
      renderAuthUi();
    }
    return;
  }
  drawAllMarks();
  renderHighlights();
  renderDiscussion();
  refreshHighlightPopover();
  if (currentPdfDoc) scheduleSaveReadingState();
}

function buildThreadCard(root, replies, { isHighlight, inPopover = false }) {
  const card = document.createElement('article');
  card.className = `thread-card${activeThreadId === root.id ? ' is-active' : ''}${root.resolved_at ? ' is-resolved' : ''}`;
  card.dataset.threadId = root.id;
  if (isHighlight) {
    card.style.setProperty('--thread-accent', COLOR_MAP[root.quote_color] || '#facc15');
  }

  if (isHighlight && root.quote) {
    const quoteEl = document.createElement('div');
    quoteEl.className = 'thread-quote';
    if (root.quote_page) {
      const pSpan = document.createElement('span');
      pSpan.className = 'thread-quote-page';
      pSpan.textContent = `p.${root.quote_page} ·`;
      quoteEl.appendChild(pSpan);
    } else if (isHtmlComment(root)) {
      const pSpan = document.createElement('span');
      pSpan.className = 'thread-quote-page';
      pSpan.textContent = 'HTML ·';
      quoteEl.appendChild(pSpan);
    }
    const textSpan = document.createElement('span');
    textSpan.className = root.quote_shape ? `shape-preview-${root.quote_shape}` : '';
    textSpan.style.setProperty('--hl', COLOR_MAP[root.quote_color] || '#facc15');
    textSpan.textContent = `“${root.quote}”`;
    quoteEl.appendChild(textSpan);
    card.appendChild(quoteEl);
  }

  const head = document.createElement('div');
  head.className = 'comment-head';
  const author = document.createElement('span');
  author.className = 'comment-author';
  author.textContent = `${root.author_name} `;
  const time = document.createElement('span');
  time.className = 'comment-time';
  time.textContent = `${timeAgo(root.created_at)}${root.edited_at ? ' · edited' : ''}`;
  author.appendChild(time);
  head.appendChild(author);
  card.appendChild(head);

  const bodyEl = document.createElement('div');
  bodyEl.className = `comment-body${root.body ? '' : ' is-empty'}`;
  bodyEl.textContent = root.body || 'Quick highlight (click Edit to add a note)';
  card.appendChild(bodyEl);

  const actions = document.createElement('div');
  actions.className = 'thread-actions';
  actions.addEventListener('click', (e) => e.stopPropagation());

  const replyBtn = document.createElement('button');
  replyBtn.type = 'button';
  replyBtn.className = 'tbtn';
  replyBtn.textContent = replies.length ? `Reply (${replies.length})` : 'Reply';
  actions.appendChild(replyBtn);

  if (root.quote || root.body) {
    const citeBtn = document.createElement('button');
    citeBtn.type = 'button';
    citeBtn.className = 'tbtn';
    citeBtn.textContent = 'Cite';
    citeBtn.title = 'Cite this note in the pop-up editor';
    citeBtn.addEventListener('click', () => {
      citeIntoNoteEditor({
        quote: root.quote || '',
        quotePage: root.quote_page || null,
        body: root.body || '',
        author: root.author_name || '',
      });
    });
    actions.appendChild(citeBtn);
  }

  const createInlineForm = ({ className, initialValue = '', placeholder, submitLabel, onSubmit }) => {
    const form = document.createElement('form');
    form.className = `inline-form ${className}`;
    form.addEventListener('click', (e) => e.stopPropagation());
    const ta = document.createElement('textarea');
    ta.rows = 2;
    ta.value = initialValue;
    ta.placeholder = placeholder;
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        form.requestSubmit();
      }
    });
    const row = document.createElement('div');
    row.className = 'inline-form-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'btn btn-ghost btn-xs';
    cancel.textContent = 'Cancel';
    const save = document.createElement('button');
    save.type = 'submit';
    save.className = 'btn btn-primary btn-xs';
    save.textContent = submitLabel;
    row.append(cancel, save);
    form.append(ta, row);
    cancel.addEventListener('click', () => form.remove());
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const next = ta.value.trim();
      if (!next) return;
      save.disabled = true;
      const keepDisabled = await onSubmit(next);
      if (!keepDisabled) save.disabled = false;
    });
    return { form, ta };
  };

  const openReplyComposer = (container, parentId, beforeEl = null) => {
    const ownExisting = [...container.children].find((el) => el.classList?.contains('reply-inline-form'));
    if (ownExisting) {
      ownExisting.querySelector('textarea')?.focus();
      return;
    }
    card.querySelectorAll('.reply-inline-form').forEach((el) => el.remove());
    const { form, ta } = createInlineForm({
      className: 'reply-inline-form',
      placeholder: 'Write a reply… (Ctrl+Enter to send)',
      submitLabel: 'Reply',
      onSubmit: async (text) => {
        const targetPageId = root.page_id || pageSelect.value;
        if (!targetPageId) {
          setSidebarError('Select a target Cloud Doc page first.');
          return false;
        }
        try {
          await api.addComment(targetPageId, text, {
            threadId: root.thread_id || root.id,
            ...(parentId && parentId !== root.id ? { parentId } : {}),
          });
          await refreshComments(true);
          return true;
        } catch (err) {
          setSidebarError(err?.message || 'Could not post reply');
          return false;
        }
      },
    });
    if (beforeEl && beforeEl.parentElement === container) {
      container.insertBefore(form, beforeEl);
    } else {
      container.appendChild(form);
    }
    ta.focus();
  };

  const isMine = session?.user?.id && root.author_id === session.user.id;
  if (isMine) {
    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'tbtn';
    editBtn.textContent = root.body ? 'Edit' : 'Add note';
    actions.appendChild(editBtn);

    editBtn.addEventListener('click', () => {
      if (card.querySelector(':scope > .edit-inline-form')) return;
      const { form, ta } = createInlineForm({
        className: 'edit-inline-form',
        initialValue: root.body || '',
        placeholder: 'Write your note… (Ctrl+Enter to save)',
        submitLabel: 'Save',
        onSubmit: async (next) => {
          try {
            await api.editComment(root.id, next);
            await refreshComments(true);
            return true;
          } catch (err) {
            setSidebarError(err?.message || 'Could not update note');
            return false;
          }
        },
      });
      card.appendChild(form);
      ta.focus();
    });
  }

  if (isHighlight && isMine) {
    const styleBtn = document.createElement('button');
    styleBtn.type = 'button';
    styleBtn.className = 'tbtn';
    styleBtn.textContent = 'Style';
    actions.appendChild(styleBtn);

    styleBtn.addEventListener('click', () => {
      const existing = card.querySelector('.style-row');
      if (existing) {
        existing.remove();
        return;
      }
      const styleRow = document.createElement('div');
      styleRow.className = 'style-row';
      styleRow.addEventListener('click', (e) => e.stopPropagation());
      const shapesDiv = document.createElement('div');
      shapesDiv.className = 'mini-toolbar';
      const colorsDiv = document.createElement('div');
      colorsDiv.className = 'mini-toolbar';
      const applyStyle = async (patch) => {
        const prevShape = root.quote_shape;
        const prevColor = root.quote_color;
        if (patch.quoteShape !== undefined) root.quote_shape = patch.quoteShape;
        if (patch.quoteColor !== undefined) root.quote_color = patch.quoteColor;
        drawAllMarks();
        renderHighlights();
        if (popoverThreadId === root.id) renderHighlightPopover();
        try {
          await api.setCommentStyle(root.id, patch);
          void refreshComments();
        } catch (err) {
          root.quote_shape = prevShape;
          root.quote_color = prevColor;
          drawAllMarks();
          renderHighlights();
          if (popoverThreadId === root.id) renderHighlightPopover();
          setSidebarError(err?.message || 'Could not update highlight style');
        }
      };
      renderMiniStylePickers(
        shapesDiv,
        colorsDiv,
        root.quote_shape || 'highlight',
        root.quote_color || 'yellow',
        (quoteShape) => void applyStyle({ quoteShape }),
        (quoteColor) => void applyStyle({ quoteColor }),
      );
      styleRow.append(shapesDiv, colorsDiv);
      card.appendChild(styleRow);
    });
  }

  const resolveBtn = document.createElement('button');
  resolveBtn.type = 'button';
  resolveBtn.className = 'tbtn';
  resolveBtn.textContent = root.resolved_at ? 'Reopen' : 'Resolve';
  resolveBtn.addEventListener('click', async () => {
    try {
      await api.resolveComment(root.id, !root.resolved_at);
      await refreshComments();
    } catch (err) {
      setSidebarError(err?.message || 'Could not update thread');
    }
  });
  actions.appendChild(resolveBtn);

  if (isMine) {
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'tbtn tbtn-danger';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', async () => {
      if (!armInlineConfirm(delBtn)) return;
      const prevComments = comments;
      const nextComments = comments.filter((c) => c.thread_id !== root.id && c.id !== root.id);
      comments = nextComments;
      drawAllMarks();
      renderHighlights();
      renderDiscussion();
      try {
        await api.deleteComment(root.id);
        void refreshComments();
      } catch (err) {
        comments = prevComments;
        drawAllMarks();
        renderHighlights();
        renderDiscussion();
        setSidebarError(err?.message || 'Could not delete thread');
      }
    });
    actions.appendChild(delBtn);
  }

  card.appendChild(actions);

  const replyKids = groupRepliesByParent(root.id, replies);

  const renderReplyNode = (r, depth, visited) => {
    visited.add(r.id);
    const item = document.createElement('div');
    item.className = 'reply-item';
    item.dataset.commentId = r.id;

    const rHead = document.createElement('div');
    rHead.className = 'comment-head';
    const rAuthor = document.createElement('span');
    rAuthor.className = 'comment-author';
    rAuthor.textContent = `${r.author_name} `;
    const rTime = document.createElement('span');
    rTime.className = 'comment-time';
    rTime.textContent = `${timeAgo(r.created_at)}${r.edited_at ? ' · edited' : ''}`;
    rAuthor.appendChild(rTime);
    rHead.appendChild(rAuthor);

    const rBody = document.createElement('div');
    rBody.className = 'comment-body';
    rBody.textContent = r.body;

    const rActions = document.createElement('div');
    rActions.className = 'thread-actions reply-actions';
    const rReplyBtn = document.createElement('button');
    rReplyBtn.type = 'button';
    rReplyBtn.className = 'tbtn';
    rReplyBtn.textContent = 'Reply';
    rActions.appendChild(rReplyBtn);

    if (r.body) {
      const rCiteBtn = document.createElement('button');
      rCiteBtn.type = 'button';
      rCiteBtn.className = 'tbtn';
      rCiteBtn.textContent = 'Cite';
      rCiteBtn.title = 'Cite this reply in the pop-up editor';
      rCiteBtn.addEventListener('click', () => {
        citeIntoNoteEditor({
          quote: root.quote || '',
          quotePage: root.quote_page || null,
          body: r.body,
          author: r.author_name || '',
        });
      });
      rActions.appendChild(rCiteBtn);
    }

    const isReplyMine = session?.user?.id && r.author_id === session.user.id;
    let nestedBox = null;
    if (isReplyMine) {
      const rEditBtn = document.createElement('button');
      rEditBtn.type = 'button';
      rEditBtn.className = 'tbtn';
      rEditBtn.textContent = 'Edit';
      rEditBtn.addEventListener('click', () => {
        if ([...item.children].some((el) => el.classList?.contains('edit-inline-form'))) return;
        const { form, ta } = createInlineForm({
          className: 'edit-inline-form',
          initialValue: r.body || '',
          placeholder: 'Edit reply… (Ctrl+Enter to save)',
          submitLabel: 'Save',
          onSubmit: async (next) => {
            try {
              await api.editComment(r.id, next);
              await refreshComments(true);
              return true;
            } catch (err) {
              setSidebarError(err?.message || 'Could not update reply');
              return false;
            }
          },
        });
        if (nestedBox && nestedBox.parentElement === item) {
          item.insertBefore(form, nestedBox);
        } else {
          item.appendChild(form);
        }
        ta.focus();
      });
      rActions.appendChild(rEditBtn);

      const rDel = document.createElement('button');
      rDel.type = 'button';
      rDel.className = 'tbtn tbtn-danger';
      rDel.textContent = 'Delete';
      rDel.title = 'Delete reply';
      rDel.addEventListener('click', async () => {
        try {
          await api.deleteComment(r.id);
          await refreshComments(true);
        } catch (err) {
          setSidebarError(err?.message || 'Could not delete reply');
        }
      });
      rActions.appendChild(rDel);
    }

    item.append(rHead, rBody, rActions);

    const children = (replyKids.get(r.id) || []).filter((c) => !visited.has(c.id));
    if (children.length) {
      nestedBox = document.createElement('div');
      nestedBox.className = depth >= 4 ? 'replies-box replies-box-flat' : 'replies-box';
      for (const child of children) {
        nestedBox.appendChild(renderReplyNode(child, depth + 1, visited));
      }
      item.appendChild(nestedBox);
    }

    rReplyBtn.addEventListener('click', () => {
      openReplyComposer(item, r.id, nestedBox);
    });

    return item;
  };

  let rootRepliesBox = null;
  const topReplies = replyKids.get(root.id) || [];
  if (topReplies.length) {
    rootRepliesBox = document.createElement('div');
    rootRepliesBox.className = 'replies-box';
    rootRepliesBox.addEventListener('click', (e) => e.stopPropagation());
    const visited = new Set([root.id]);
    for (const r of topReplies) {
      if (!visited.has(r.id)) {
        rootRepliesBox.appendChild(renderReplyNode(r, 0, visited));
      }
    }
    card.appendChild(rootRepliesBox);
  }

  replyBtn.addEventListener('click', () => {
    openReplyComposer(card, null, rootRepliesBox);
  });

  if (isHighlight && !inPopover) {
    card.addEventListener('click', (e) => {
      if (e.target.closest?.('button, a, input, textarea, select, form, .style-row, .replies-box')) return;
      activeThreadId = root.id;
      drawAllMarks();
      renderHighlights();
      if (root.quote_page || isHtmlComment(root)) {
        jumpToCommentHighlight(root);
      }
    });
  }

  return card;
}

function renderHighlights() {
  const q = hlSearch.value.trim().toLowerCase();
  const thisPdfOnly = hlThisPdfOnly.checked;
  const showResolved = hlShowResolved.checked;

  const roots = comments.filter((c) => c.id === c.thread_id && !!c.quote);
  const matching = roots.filter((root) => {
    if (!showResolved && root.resolved_at) return false;
    if (thisPdfOnly && (currentPdfUrl || currentHtmlUrl) && !documentMatchesComment(root)) return false;
    if (!q) return true;
    const replies = comments.filter((c) => c.thread_id === root.id && c.id !== root.id);
    return [root, ...replies].some((c) => `${c.quote || ''} ${c.body} ${c.author_name}`.toLowerCase().includes(q));
  });

  matching.sort((a, b) => (a.quote_page || 9999) - (b.quote_page || 9999) || (a.quote_start || 0) - (b.quote_start || 0) || a.created_at - b.created_at);
  hlCountBadge.textContent = String(matching.length);

  highlightsList.innerHTML = '';
  if (!matching.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = roots.length
      ? 'No highlights match the current filter.'
      : 'Select text in the PDF or HTML viewer to highlight a passage or take a synced note.';
    highlightsList.appendChild(empty);
    return;
  }

  let lastGroup = '';
  for (const root of matching) {
    const group = root.quote_page ? `PDF · page ${root.quote_page}` : isHtmlComment(root) ? 'HTML' : 'Page text';
    if (group !== lastGroup) {
      lastGroup = group;
      const lbl = document.createElement('div');
      lbl.className = 'group-label';
      lbl.textContent = group;
      highlightsList.appendChild(lbl);
    }
    const replies = comments.filter((c) => c.thread_id === root.id && c.id !== root.id);
    highlightsList.appendChild(buildThreadCard(root, replies, { isHighlight: true }));
  }
}

function renderDiscussion() {
  const roots = comments.filter((c) => c.id === c.thread_id && !c.quote);
  roots.sort((a, b) => b.created_at - a.created_at);
  noteCountBadge.textContent = String(roots.length);

  discussionList.innerHTML = '';
  if (!roots.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'No page discussion notes yet.';
    discussionList.appendChild(empty);
    return;
  }
  for (const root of roots) {
    const replies = comments.filter((c) => c.thread_id === root.id && c.id !== root.id);
    discussionList.appendChild(buildThreadCard(root, replies, { isHighlight: false }));
  }
}

function closeHighlightPopover() {
  popoverThreadId = null;
  popoverAnchorRect = null;
  highlightPopover.classList.add('hidden');
  highlightPopover.innerHTML = '';
}

function positionHighlightPopover(anchorRect) {
  if (!anchorRect || highlightPopover.classList.contains('hidden')) return;
  const w = highlightPopover.offsetWidth || 360;
  const h = highlightPopover.offsetHeight || 220;
  const margin = 10;
  const center = anchorRect.left + anchorRect.width / 2;
  const left = Math.min(Math.max(margin, center - w / 2), window.innerWidth - w - margin);
  const spaceBelow = window.innerHeight - anchorRect.bottom - margin;
  const top = spaceBelow >= Math.min(h, 220) || anchorRect.top < h + margin
    ? Math.min(anchorRect.bottom + 8, window.innerHeight - Math.min(h, 240) - margin)
    : Math.max(60, anchorRect.top - h - 8);
  highlightPopover.style.left = `${left}px`;
  highlightPopover.style.top = `${Math.max(60, top)}px`;
}

function renderHighlightPopover() {
  if (!popoverThreadId) {
    closeHighlightPopover();
    return;
  }
  const root = comments.find((c) => c.id === popoverThreadId && c.id === c.thread_id)
    || comments.find((c) => c.id === popoverThreadId);
  if (!root) {
    closeHighlightPopover();
    return;
  }
  const replies = comments.filter((c) => c.thread_id === root.thread_id && c.id !== root.id);

  highlightPopover.innerHTML = '';
  const head = document.createElement('div');
  head.className = 'highlight-popover-head';
  const left = document.createElement('div');
  left.className = 'target-links';
  const showSidebarBtn = document.createElement('button');
  showSidebarBtn.type = 'button';
  showSidebarBtn.className = 'link-btn';
  showSidebarBtn.textContent = 'Show in sidebar';
  showSidebarBtn.addEventListener('click', () => {
    setTab('highlights');
    activeThreadId = root.id;
    renderHighlights();
    const card = highlightsList.querySelector(`.thread-card[data-thread-id="${root.id}"]`);
    card?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    closeHighlightPopover();
  });
  left.appendChild(showSidebarBtn);

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'icon-btn';
  closeBtn.setAttribute('aria-label', 'Close');
  closeBtn.textContent = '×';
  closeBtn.addEventListener('click', () => closeHighlightPopover());

  head.append(left, closeBtn);
  highlightPopover.appendChild(head);
  highlightPopover.appendChild(buildThreadCard(root, replies, { isHighlight: true, inPopover: true }));
  highlightPopover.classList.remove('hidden');
  positionHighlightPopover(popoverAnchorRect);
}

function openHighlightPopover(threadId, anchorRect) {
  if (popoverThreadId === threadId) {
    closeHighlightPopover();
    activeThreadId = null;
    drawAllMarks();
    renderHighlights();
    return;
  }
  popoverThreadId = threadId;
  popoverAnchorRect = anchorRect;
  activeThreadId = threadId;
  drawAllMarks();
  renderHighlights();
  renderHighlightPopover();
}

function refreshHighlightPopover() {
  if (popoverThreadId) renderHighlightPopover();
}

async function openManagerItem(item) {
  setSidebarError('');
  clearLocalResumePrompt();
  clearTimeout(progressTimer);
  progressTimer = 0;
  await persistReadingStateNow().catch(() => undefined);

  const prevLoaded = currentPdfBytes?.byteLength
    ? {
        bytes: currentPdfBytes,
        name: currentPdfName,
        url: currentPdfUrl,
        fingerprint: currentPdfFingerprint,
        fileId: extractCloudDocFileId(currentPdfUrl),
        isCloudDocPdf,
      }
    : null;
  const prevMatchesItem =
    !!prevLoaded &&
    ((item.fingerprint && prevLoaded.fingerprint && item.fingerprint === prevLoaded.fingerprint) ||
      (item.fileId && prevLoaded.fileId && item.fileId.toLowerCase() === prevLoaded.fileId.toLowerCase()) ||
      (item.url && prevLoaded.url && canonicalPdfUrl(item.url) === canonicalPdfUrl(prevLoaded.url)) ||
      (item.name && normalizeLocalFileName(item.name) === normalizeLocalFileName(prevLoaded.name)));

  // Detach any previously open PDF before switching target workspace/page so it never cross-binds to the new item's page
  isSwitchingManagerItem = true;
  try {
    currentPdfBoundConfirmed = false;
    closeHighlightPopover();
    cancelPendingPdfRenders();
    if (currentPdfTask) {
      await currentPdfTask.destroy().catch(() => undefined);
      currentPdfTask = null;
    }
    currentPdfDoc = null;
    currentPdfBytes = null;
    currentPdfName = '';
    currentPdfUrl = '';
    currentPdfFingerprint = '';
    pageCount = 0;
    pdfPages.innerHTML = '';
    resetOutlineState();
    pdfWelcome.classList.remove('hidden');
    updatePdfControls();

    const targetWid = item.workspaceId || workspaceSelect.value || '';
    if (item.workspaceId && item.workspaceId !== workspaceSelect.value && [...workspaceSelect.options].some((o) => o.value === item.workspaceId)) {
      workspaceSelect.value = item.workspaceId;
      void savePrefs({ workspaceId: item.workspaceId });
    }

    pendingExplicitBinding = item.pageId
      ? {
          workspaceId: targetWid,
          projectId: item.projectId || '',
          pageId: item.pageId,
          expectedName: item.name || '',
          expectedFingerprint: item.fingerprint || '',
        }
      : null;
    if (item.workspaceId && item.workspaceId !== workspaceSelect.value) {
      await loadTreeForWorkspace(item.workspaceId, { projectId: item.projectId || undefined, pageId: item.pageId || undefined }, { allowAutoDefault: !!item.pageId });
    } else if (item.pageId || item.workspaceId) {
      await loadTreeForWorkspace(targetWid, { projectId: item.projectId || undefined, pageId: item.pageId || undefined }, { allowAutoDefault: !!item.pageId });
    } else {
      pageSelect.value = '';
      updateCloudPageLink();
      updateAttachBar();
    }

    if (prevMatchesItem) {
      await openPdfFromBytes(
        prevLoaded.bytes,
        item.name || prevLoaded.name,
        item.url || prevLoaded.url || `local:${item.name}`,
        !!prevLoaded.isCloudDocPdf || (!item.isLocalOnly && !!extractCloudDocFilePath(item.url, session?.serverUrl)),
      );
      setTab('highlights');
      return;
    }

    if (item.url && !item.isLocalOnly) {
      await ensureHostPermission(item.url);
      await openPdfFromUrl(item.url, item.name, { kind: item.kind || undefined, sourceUrl: item.sourceUrl || undefined });
      setTab('highlights');
      return;
    }

    const resolved = await resolveLocalPdfSource({
      name: item.name,
      fingerprint: item.fingerprint || '',
      pageId: item.pageId || '',
      workspaceId: targetWid,
    });
    if (resolved?.kind === 'bytes') {
      await openPdfFromBytes(resolved.bytes, item.name, item.url || `local:${item.name}`, false);
      setTab('highlights');
      return;
    }
    if (resolved?.kind === 'url') {
      await openPdfFromUrl(resolved.url, item.name);
      setTab('highlights');
      return;
    }

    // Local PDF session without cached or server-hosted file bytes: switch to target page & show prompt with Choose button
    setTab('highlights');
    showLocalResumePrompt({ name: item.name, page: item.progress?.page || 0 });
  } finally {
    isSwitchingManagerItem = false;
  }
}

function createManagerCard(item, { compact = false, onRemoved } = {}) {
  const card = document.createElement('div');
  card.className = `manager-card${item.isCurrent ? ' is-current' : ''}`;

  const top = document.createElement('div');
  top.className = 'manager-card-top';
  const titleRow = document.createElement('div');
  titleRow.className = 'manager-card-title-row';
  const kindPill = document.createElement('span');
  kindPill.className = `clip-badge${item.kind === 'html' ? ' is-html' : ''}`;
  kindPill.textContent = item.kind === 'html' ? 'HTML' : 'PDF';
  titleRow.appendChild(kindPill);
  const title = document.createElement('div');
  title.className = 'manager-card-title';
  title.textContent = item.name;
  titleRow.appendChild(title);
  if (item.isCurrent) {
    const curBadge = document.createElement('span');
    curBadge.className = 'manager-current-badge';
    curBadge.textContent = 'Current';
    titleRow.appendChild(curBadge);
  }
  const openBtn = document.createElement('button');
  openBtn.type = 'button';
  openBtn.className = 'btn btn-primary btn-xs';
  openBtn.textContent = item.progress?.page > 1 ? `Resume p.${item.progress.page}` : 'Open';
  openBtn.addEventListener('click', () => void openManagerItem(item));
  top.append(titleRow, openBtn);
  card.appendChild(top);

  const bindingRow = document.createElement('div');
  bindingRow.className = 'manager-card-binding';
  const bindingTag = document.createElement('span');
  bindingTag.className = 'manager-binding-tag';
  bindingTag.textContent = 'Server Note';
  const hasBoundPage = !!item.pageId && !!item.pageTitle && item.pageTitle !== 'Unused';
  let bindingTitleEl;
  if (hasBoundPage && session?.serverUrl && item.workspaceId) {
    bindingTitleEl = document.createElement('a');
    bindingTitleEl.className = 'manager-binding-title';
    bindingTitleEl.href = `${session.serverUrl}/w/${encodeURIComponent(item.workspaceId)}/p/${encodeURIComponent(item.pageId)}`;
    bindingTitleEl.target = '_blank';
    bindingTitleEl.rel = 'noopener noreferrer';
  } else {
    bindingTitleEl = document.createElement('span');
    bindingTitleEl.className = `manager-binding-title${hasBoundPage ? '' : ' is-unbound'}`;
  }
  bindingTitleEl.textContent = hasBoundPage
    ? (item.projectName ? `${item.projectName} · ${item.pageTitle}` : item.pageTitle)
    : (item.pageTitle === 'Unused' ? 'Not attached to a note page' : 'Unbound (local only)');
  bindingTitleEl.title = bindingTitleEl.textContent;
  bindingRow.append(bindingTag, bindingTitleEl);
  card.appendChild(bindingRow);

  const metaParts = [];
  if (item.progress?.page) {
    metaParts.push(item.progress.totalPages ? `Page ${item.progress.page} / ${item.progress.totalPages}` : `Page ${item.progress.page}`);
  }
  if (item.noteCount > 0) metaParts.push(`${item.noteCount} note${item.noteCount === 1 ? '' : 's'}`);
  if (item.isLocalOnly) metaParts.push('Local file');
  if (item.updatedAt) metaParts.push(timeAgo(item.updatedAt));

  const meta = document.createElement('div');
  meta.className = 'manager-card-meta';
  meta.textContent = metaParts.join(' · ') || (item.kind === 'html' ? 'HTML' : 'PDF');
  card.appendChild(meta);

  if (item.progress?.page && item.progress?.totalPages > 0) {
    const pct = Math.min(100, Math.max(4, Math.round((item.progress.page / item.progress.totalPages) * 100)));
    const bar = document.createElement('div');
    bar.className = 'manager-progress';
    const fill = document.createElement('span');
    fill.style.width = `${pct}%`;
    bar.appendChild(fill);
    card.appendChild(bar);
  }

  if (!compact && (item.previewQuote || item.previewBody)) {
    const prev = document.createElement('div');
    prev.className = 'manager-card-preview';
    prev.textContent = item.previewBody || `“${item.previewQuote}”`;
    card.appendChild(prev);
  }

  if (!compact) {
    const actions = document.createElement('div');
    actions.className = 'manager-card-actions';
    const tag = document.createElement('span');
    tag.className = 'hint-text';
    tag.textContent = item.isRemote ? 'Synced with Cloud Doc' : (item.isLocalOnly ? 'Local PDF' : 'Saved locally');

    const btnGroup = document.createElement('div');
    btnGroup.className = 'manager-card-btn-group';

    if (item.pageId && session?.token) {
      const editNoteBtn = document.createElement('button');
      editNoteBtn.type = 'button';
      editNoteBtn.className = 'tbtn';
      editNoteBtn.textContent = 'Edit Note';
      editNoteBtn.addEventListener('click', () => {
        openNoteEditorPopup({
          workspaceId: item.workspaceId || workspaceSelect.value || '',
          projectId: item.projectId || projectSelect.value || '',
          pageId: item.pageId,
        });
      });
      btnGroup.appendChild(editNoteBtn);
    }

    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'tbtn';
    rmBtn.textContent = 'Remove from recent';
    rmBtn.addEventListener('click', async () => {
      if (item.isCurrent) {
        suppressedSessionKey = currentSessionKey();
      }
      await removePdfSession({
        id: item.localSessionId,
        matchingLocalIds: item.matchingLocalIds,
        fingerprint: item.fingerprint,
        fileId: item.fileId,
        pdfUrl: item.url,
        pageId: item.pageId,
      });
      if (item.isRemote && item.managerKey) {
        await hideManagerKey(item.managerKey);
      }
      onRemoved?.();
    });

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'tbtn tbtn-danger';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', async () => {
      const confirmLabel = item.isRemote && item.noteCount > 0
        ? `Delete ${item.noteCount}?`
        : 'Confirm?';
      if (!armInlineConfirm(delBtn, { confirmText: confirmLabel })) return;

      delBtn.disabled = true;
      rmBtn.disabled = true;

      try {
        if (item.isCurrent) {
          suppressedSessionKey = currentSessionKey();
        }
        let rootIds = [];
        let shouldDeleteFile = false;
        if (item.isRemote && item.noteCount > 0 && item.pageId && session?.token) {
          const pageComments = await api.comments(item.pageId);
          rootIds = pageComments
            .filter((c) => c.id === c.thread_id && !!c.quote && commentMatchesTargetItem(c, item))
            .map((c) => c.id);
        } else if (item.isFromFiles && item.fileId && !item.noteCount && session?.token && item.pageTitle === 'Unused') {
          shouldDeleteFile = true;
        }
        await dispatchBackgroundTask('delete-notes', {
          title: item.name || 'PDF notes',
          item: {
            name: item.name,
            url: item.url,
            fingerprint: item.fingerprint,
            fileId: item.fileId,
            pageId: item.pageId,
            pageTitle: item.pageTitle,
            isFromFiles: !!item.isFromFiles,
            managerKey: item.managerKey,
            localSessionId: item.localSessionId,
            matchingLocalIds: item.matchingLocalIds,
          },
          rootIds,
          deleteFile: shouldDeleteFile,
        });
        // Optimistically remove from current list immediately
        cachedManagerItems = cachedManagerItems.filter((it) => it.managerKey !== item.managerKey);
        renderManagerList();
        setSyncState('ok', 'Deleting in background…');
      } catch (err) {
        setSidebarError(err?.message || 'Could not queue delete task');
        delBtn.disabled = false;
        rmBtn.disabled = false;
      }
    });

    btnGroup.append(rmBtn, delBtn);
    actions.append(tag, btnGroup);
    card.appendChild(actions);
  }

  return card;
}

function managerKeyFor({ fingerprint, fileId, url, pageId }) {
  const normUrl = canonicalPdfUrl(url);
  const docKey = fingerprint || (fileId ? `fid:${fileId.toLowerCase()}` : normUrl || 'unknown');
  return `${pageId || ''}::${docKey}`;
}

async function gatherManagerItems() {
  const wid = workspaceSelect.value;
  const [remoteNotes, filesRes, treeRes, htmlClipsRes, rawLocalSessions, hiddenKeys, progressMap] = await Promise.all([
    session?.token && wid ? api.workspacePdfNotes(wid, { includeHtml: true }).catch(() => []) : Promise.resolve([]),
    session?.token && wid ? api.workspaceFiles(wid).catch(() => null) : Promise.resolve(null),
    session?.token && wid ? api.tree(wid).catch(() => null) : Promise.resolve(null),
    session?.token && wid ? api.workspaceClips(wid, { kind: 'html' }).catch(() => ({ clips: [] })) : Promise.resolve({ clips: [] }),
    listPdfSessions().catch(() => []),
    listHiddenManagerKeys().catch(() => []),
    getReadingProgressMap().catch(() => ({})),
  ]);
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
  const serverPageIds = treeRes ? new Set(Object.values(treeRes.pages || {}).flat().map((p) => p.id)) : null;
  const localSessions = [];
  for (const s of rawLocalSessions) {
    if (wid && s.workspaceId === wid && ((s.fileId && serverFileIds && !serverFileIds.has(s.fileId.toLowerCase())) || (s.pageId && serverPageIds && !serverPageIds.has(s.pageId)))) {
      void removePdfSession({ id: s.id }).catch(() => undefined);
      continue;
    }
    localSessions.push(s);
  }
  const hiddenSet = new Set(hiddenKeys);
  hiddenManagerCount = hiddenSet.size;

  const isHtmlCur = docMode === 'html' && !!currentHtmlUrl;
  const curId = isHtmlCur ? { fileId: extractCloudDocFileId(currentHtmlUrl) } : currentPdfIdentity();
  const projectNameForId = (pid) => (treeData?.projects || []).find((p) => p.id === pid)?.name || '';
  const curTarget = isHtmlCur
    ? {
        kind: 'html',
        fingerprint: currentHtmlFingerprint,
        fileId: curId.fileId,
        pdfUrl: currentHtmlUrl,
        pageId: pageSelect.value || '',
      }
    : currentPdfDoc && currentPdfUrl
      ? {
          kind: 'pdf',
          fingerprint: currentPdfFingerprint,
          fileId: curId.fileId,
          pdfUrl: currentPdfUrl,
          pageId: pageSelect.value || '',
        }
      : null;
  const curKey = curTarget ? managerKeyFor({ ...curTarget, url: curTarget.pdfUrl }) : '';
  const curSuppressed = !curTarget || (!!suppressedSessionKey && suppressedSessionKey === curKey);
  const isCurrentTarget = (candidate) => !curSuppressed && samePdfSessionTarget(candidate, curTarget);

  const items = [];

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

    // Merge remote note rows that resolve to the same (kind, page, file) via matched fileId/fingerprint/URL
    const existingRemote = items.find((it) =>
      it.kind === kind &&
      it.pageId === r.page_id &&
      (
        (fileId && it.fileId && it.fileId === fileId) ||
        (r.quote_pdf_fingerprint && it.fingerprint && it.fingerprint === r.quote_pdf_fingerprint) ||
        (effectiveUrl && it.url && canonicalPdfUrl(effectiveUrl) === canonicalPdfUrl(it.url))
      ),
    );
    if (existingRemote) {
      existingRemote.noteCount = (existingRemote.noteCount || 0) + (r.note_count || 0);
      existingRemote.updatedAt = Math.max(existingRemote.updatedAt || 0, r.latest_at || 0);
      if (!existingRemote.fingerprint && r.quote_pdf_fingerprint) existingRemote.fingerprint = r.quote_pdf_fingerprint;
      if (!existingRemote.fileId && fileId) existingRemote.fileId = fileId;
      if (existingRemote.isLocalOnly && effectiveUrl && !effectiveUrl.startsWith('local:')) {
        existingRemote.url = effectiveUrl;
        existingRemote.isLocalOnly = false;
      }
      continue;
    }

    const matches = kind === 'pdf'
      ? localSessions.filter((s) =>
          samePdfSessionTarget(s, {
            fingerprint: r.quote_pdf_fingerprint,
            fileId,
            pdfUrl: effectiveUrl,
            pageId: r.page_id,
          }) ||
          samePdfSessionTarget(s, {
            fingerprint: r.quote_pdf_fingerprint,
            fileId: rawFileId,
            pdfUrl: r.quote_pdf_url,
            pageId: r.page_id,
          }),
        )
      : [];
    const localMatch = matches[0] || null;
    // Compute managerKey strictly from remote fields so deleting localMatch never changes the key
    const mKey = managerKeyFor({
      fingerprint: r.quote_pdf_fingerprint || '',
      fileId: rawFileId,
      url: r.quote_pdf_url,
      pageId: r.page_id,
    });
    const fingerprint = r.quote_pdf_fingerprint || localMatch?.fingerprint || '';
    const finalUrl = effectiveUrl || localMatch?.pdfUrl || '';
    const isCurrent = (!curTarget || curTarget.kind === kind) && isCurrentTarget({
      fingerprint,
      fileId,
      pdfUrl: finalUrl,
      pageId: r.page_id,
    });
    if (!isCurrent && hiddenSet.has(mKey)) continue;
    const prog = kind === 'pdf'
      ? lookupReadingProgress(progressMap, {
          fingerprint,
          fileId,
          pdfUrl: finalUrl,
          extraUrls: [r.quote_pdf_url, localMatch?.pdfUrl].filter(Boolean),
        })
      : null;
    const displayName = r.file_name || matchedCloud?.name || (r.quote_pdf_url ? safeDecodeURIComponent(r.quote_pdf_url.split('?')[0].split('/').pop() || '') : '') || localMatch?.name || (kind === 'html' ? 'HTML' : 'PDF');
    items.push({
      kind,
      managerKey: mKey,
      name: displayName.replace(/^local:/, ''),
      url: finalUrl,
      fingerprint,
      fileId,
      workspaceId: wid,
      projectId: r.project_id,
      projectName: r.project_name || projectNameForId(r.project_id),
      pageId: r.page_id,
      pageTitle: r.page_title || 'Untitled',
      noteCount: r.note_count,
      progress: prog || (localMatch?.lastPage ? { page: localMatch.lastPage, totalPages: localMatch.totalPages || 0 } : null),
      updatedAt: Math.max(r.latest_at || 0, localMatch?.updatedAt || 0),
      previewQuote: r.preview_quote || '',
      previewBody: r.preview_body || '',
      isLocalOnly: finalUrl.startsWith('local:'),
      isRemote: true,
      isCurrent,
      localSessionId: localMatch?.id || '',
      matchingLocalIds: matches.map((m) => m.id),
    });
  }

  for (const s of localSessions) {
    if (wid && s.workspaceId && s.workspaceId !== wid) continue;
    const matchedCloud = !s.fileId && (s.pdfUrl || '').startsWith('local:')
      ? matchCloudPdfFile(filesListData, { name: s.name, pageId: s.pageId })
      : null;
    const resolvedFileId = s.fileId || (matchedCloud?.id ? matchedCloud.id.toLowerCase() : '');
    const resolvedUrl = matchedCloud?.url || s.pdfUrl || '';
    const existing = items.find((it) =>
      samePdfSessionTarget(
        { fingerprint: it.fingerprint, fileId: it.fileId, pdfUrl: it.url, pageId: it.pageId },
        { ...s, fileId: resolvedFileId, pdfUrl: resolvedUrl },
      ),
    );
    if (existing) {
      if (!existing.matchingLocalIds.includes(s.id)) existing.matchingLocalIds.push(s.id);
      if (isCurrentTarget({ ...s, fileId: resolvedFileId, pdfUrl: resolvedUrl })) existing.isCurrent = true;
      continue;
    }
    // Suppress stale unbound local sessions when the exact same PDF already has a bound record
    if (!s.pageId) {
      const boundExisting = items.find((it) =>
        it.pageId &&
        samePdfSessionTarget(
          { fingerprint: it.fingerprint, fileId: it.fileId, pdfUrl: it.url, pageId: '' },
          { ...s, fileId: resolvedFileId, pdfUrl: resolvedUrl, pageId: '' },
        ),
      );
      if (boundExisting) {
        if (!boundExisting.matchingLocalIds.includes(s.id)) boundExisting.matchingLocalIds.push(s.id);
        continue;
      }
    }
    const mKey = managerKeyFor({ fingerprint: s.fingerprint, fileId: resolvedFileId, url: resolvedUrl, pageId: s.pageId });
    const isCurrent = isCurrentTarget({ ...s, fileId: resolvedFileId, pdfUrl: resolvedUrl });
    if (!isCurrent && hiddenSet.has(mKey)) continue;
    const prog = lookupReadingProgress(progressMap, {
      fingerprint: s.fingerprint,
      fileId: resolvedFileId,
      pdfUrl: resolvedUrl,
      extraUrls: s.pdfUrl && s.pdfUrl !== resolvedUrl ? [s.pdfUrl] : undefined,
    });
    items.push({
      managerKey: mKey,
      name: (s.name || matchedCloud?.name || 'Local PDF').replace(/^local:/, ''),
      url: resolvedUrl,
      fingerprint: s.fingerprint || '',
      fileId: resolvedFileId,
      workspaceId: s.workspaceId || wid,
      projectId: s.projectId || '',
      projectName: projectNameForId(s.projectId),
      pageId: s.pageId || '',
      pageTitle: s.pageTitle || '',
      noteCount: s.noteCount || 0,
      progress: prog || (s.lastPage ? { page: s.lastPage, totalPages: s.totalPages || 0 } : null),
      updatedAt: s.updatedAt || 0,
      isLocalOnly: resolvedUrl.startsWith('local:'),
      isRemote: !!matchedCloud,
      isCurrent,
      localSessionId: s.id,
      matchingLocalIds: [s.id],
    });
  }

  const docs = filesListData.filter((f) => {
    const n = (f.name || '').toLowerCase();
    if (f.mime === 'application/pdf' || n.endsWith('.pdf')) return true;
    return scrapedHtmlFileIds.has(f.id.toLowerCase());
  });
  for (const f of docs) {
    const fKind = (f.mime === 'text/html' || /\.html?$/i.test(f.name || '')) ? 'html' : 'pdf';
    const fIdLower = f.id.toLowerCase();
    const fNormUrl = canonicalPdfUrl(f.url);
    if (items.some((it) => (it.fileId && it.fileId === fIdLower) || (fNormUrl && it.url && canonicalPdfUrl(it.url) === fNormUrl))) {
      continue;
    }
    const pageId = f.used_in?.[0]?.id || '';
    // If this uploaded doc is currently open (possibly bound to another page or pending bind), let curTarget represent it
    if (curTarget && !curSuppressed && curTarget.fileId === fIdLower && curTarget.pageId !== pageId) {
      continue;
    }
    const mKey = managerKeyFor({ fileId: f.id, url: f.url, pageId });
    const isCurrent = (!curTarget || curTarget.kind === fKind) && isCurrentTarget({ fileId: fIdLower, pdfUrl: f.url, pageId });
    if (!isCurrent && hiddenSet.has(mKey)) continue;
    const prog = fKind === 'pdf' ? lookupReadingProgress(progressMap, { fileId: f.id, pdfUrl: f.url }) : null;
    items.push({
      kind: fKind,
      managerKey: mKey,
      name: f.name,
      url: f.url,
      fingerprint: '',
      fileId: fIdLower,
      workspaceId: wid,
      projectId: '',
      projectName: '',
      pageId,
      pageTitle: f.used_in?.[0]?.title || 'Unused',
      noteCount: 0,
      progress: prog,
      updatedAt: f.created_at || 0,
      isLocalOnly: false,
      isRemote: true,
      isFromFiles: true,
      isCurrent,
      matchingLocalIds: [],
    });
  }

  // Always include the currently active open PDF or HTML record unless just removed/deleted
  if (curTarget && !curSuppressed && !items.some((it) => it.isCurrent)) {
    const matchedNotes = comments.filter((c) => c.id === c.thread_id && !!c.quote && documentMatchesComment(c)).length;
    const activeName = isHtmlCur ? currentHtmlName : currentPdfName;
    const activeUrl = isHtmlCur ? currentHtmlUrl : currentPdfUrl;
    items.push({
      kind: isHtmlCur ? 'html' : 'pdf',
      managerKey: curKey,
      name: (activeName || (isHtmlCur ? 'HTML' : 'PDF')).replace(/^local:/, ''),
      url: activeUrl,
      fingerprint: curTarget.fingerprint,
      fileId: curId.fileId,
      workspaceId: wid,
      projectId: projectSelect.value || '',
      projectName: projectNameForId(projectSelect.value || ''),
      pageId: curTarget.pageId,
      pageTitle: selectedPageTitle(),
      noteCount: matchedNotes,
      progress: isHtmlCur ? null : { page: currentPage, totalPages: pageCount },
      updatedAt: Date.now(),
      isLocalOnly: activeUrl.startsWith('local:'),
      isRemote: isHtmlCur ? isCloudDocHtml : isCloudDocPdf,
      isCurrent: true,
      localSessionId: isHtmlCur ? '' : pdfSessionIdFor(curTarget),
      matchingLocalIds: isHtmlCur ? [] : [pdfSessionIdFor(curTarget)],
    });
  }

  items.sort((a, b) => (b.isCurrent ? 1 : 0) - (a.isCurrent ? 1 : 0) || (b.updatedAt || 0) - (a.updatedAt || 0));
  return items;
}

function renderManagerList() {
  const q = (managerSearch?.value || '').trim().toLowerCase();
    const filtered = q
      ? cachedManagerItems.filter((it) => `${it.name} ${it.projectName || ''} ${it.pageTitle} ${it.previewQuote || ''} ${it.previewBody || ''}`.toLowerCase().includes(q))
      : cachedManagerItems;
  cloudPdfsList.innerHTML = '';
  if (!filtered.length) {
    cloudPdfsList.innerHTML = `<div class="empty-state">${cachedManagerItems.length ? 'No PDF notes match that filter.' : 'No PDF-note sessions yet. Open any PDF and highlight or take a note to track it here.'}</div>`;
  } else {
    for (const item of filtered) {
      cloudPdfsList.appendChild(createManagerCard(item, { onRemoved: () => void loadCloudPdfs() }));
    }
  }
  if (hiddenManagerCount > 0) {
    const restoreBtn = document.createElement('button');
    restoreBtn.type = 'button';
    restoreBtn.className = 'link-btn';
    restoreBtn.style.alignSelf = 'flex-end';
    restoreBtn.textContent = `Restore hidden (${hiddenManagerCount})`;
    restoreBtn.addEventListener('click', async () => {
      await clearHiddenManagerKeys();
      await loadCloudPdfs();
    });
    cloudPdfsList.appendChild(restoreBtn);
  }
}

async function renderWelcomeRecent() {
  const wid = workspaceSelect?.value;
  const [items, clipsRes] = await Promise.all([
    welcomeRecent ? gatherManagerItems().catch(() => []) : Promise.resolve(null),
    welcomeClips && wid && session?.token ? api.workspaceClips(wid).catch(() => null) : Promise.resolve(null),
  ]);

  if (welcomeRecent && items) {
    cachedManagerItems = items;
    const recent = items.slice(0, 6);
    if (!recent.length) {
      welcomeRecent.classList.add('hidden');
      welcomeRecent.innerHTML = '';
    } else {
      welcomeRecent.innerHTML = '<div class="welcome-recent-title">Continue PDF &amp; HTML Notes</div>';
      for (const item of recent) {
        welcomeRecent.appendChild(createManagerCard(item, { compact: true }));
      }
      welcomeRecent.classList.remove('hidden');
    }
  }

  if (welcomeClips) {
    if (!wid || !session?.token) {
      welcomeClips.classList.add('hidden');
      welcomeClips.innerHTML = '';
      return;
    }
    const clips = (clipsRes?.clips || []).slice(0, 6);
    if (!clips.length) {
      welcomeClips.classList.add('hidden');
      welcomeClips.innerHTML = '';
    } else {
      welcomeClips.innerHTML = '<div class="welcome-recent-title">Recent Bookmarks &amp; Scraped HTML</div>';
      for (const c of clips) {
        welcomeClips.appendChild(buildClipCard(c, { onRefresh: () => void syncWorkspaceState({ source: 'clip-change' }) }));
      }
      welcomeClips.classList.remove('hidden');
    }
  }
}

let activeClipKeyword = '';
let clipsSearchTimer = 0;
let vSettingsStatusTimer = 0;
const settingsTreeCache = new Map();

async function getSettingsTreeCached(wid) {
  if (!wid) return { projects: [], pages: {} };
  if (settingsTreeCache.has(wid)) return settingsTreeCache.get(wid);
  const data = await api.tree(wid).catch(() => ({ projects: [], pages: {} }));
  settingsTreeCache.set(wid, data);
  return data;
}

function fillWorkspaceSelect(selectEl, workspaces, autoLabel) {
  selectEl.innerHTML = '';
  const autoOpt = document.createElement('option');
  autoOpt.value = '';
  autoOpt.textContent = autoLabel;
  selectEl.appendChild(autoOpt);
  for (const w of workspaces) {
    const opt = document.createElement('option');
    opt.value = w.id;
    opt.textContent = w.displayName || w.name;
    selectEl.appendChild(opt);
  }
}

async function fillProjectSelect(selectEl, wid, selectedPid, autoLabel = '— First project —') {
  selectEl.innerHTML = '';
  if (!wid) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = autoLabel;
    selectEl.appendChild(opt);
    selectEl.disabled = true;
    return;
  }
  selectEl.disabled = false;
  const tree = await getSettingsTreeCached(wid);
  const projects = tree?.projects || [];
  const autoOpt = document.createElement('option');
  autoOpt.value = '';
  autoOpt.textContent = projects.length ? `${autoLabel} (${projects[0].name})` : 'No projects';
  selectEl.appendChild(autoOpt);
  for (const pr of projects) {
    const opt = document.createElement('option');
    opt.value = pr.id;
    opt.textContent = pr.name;
    selectEl.appendChild(opt);
  }
  selectEl.value = selectedPid && projects.some((p) => p.id === selectedPid) ? selectedPid : '';
}

function flashViewerSettingsSaved() {
  if (!vSettingsStatus) return;
  vSettingsStatus.classList.remove('hidden');
  clearTimeout(vSettingsStatusTimer);
  vSettingsStatusTimer = setTimeout(() => vSettingsStatus.classList.add('hidden'), 1800);
}

async function openViewerSettingsModal() {
  if (!session?.token || !settingsModal) return;
  settingsTreeCache.clear();
  const prefs = await getPrefs();
  const workspaces = session.workspaces || [];

  fillWorkspaceSelect(vSettingPdfWorkspace, workspaces, '— Last used workspace —');
  const pdfWid = workspaces.some((w) => w.id === (prefs.pdfWorkspaceId || prefs.defaultWorkspaceId))
    ? (prefs.pdfWorkspaceId || prefs.defaultWorkspaceId)
    : '';
  vSettingPdfWorkspace.value = pdfWid;

  fillWorkspaceSelect(vSettingBookmarkWorkspace, workspaces, '— Follow PDF / default —');
  const bmWid = workspaces.some((w) => w.id === prefs.bookmarkWorkspaceId) ? prefs.bookmarkWorkspaceId : '';
  vSettingBookmarkWorkspace.value = bmWid;
  vSettingBookmarkPage.value = prefs.bookmarkPageTitle || 'Bookmarks';

  fillWorkspaceSelect(vSettingScrapeWorkspace, workspaces, '— Follow bookmark / default —');
  const scWid = workspaces.some((w) => w.id === prefs.scrapeWorkspaceId) ? prefs.scrapeWorkspaceId : '';
  vSettingScrapeWorkspace.value = scWid;
  if (vSettingScrapeFolder) vSettingScrapeFolder.value = prefs.scrapeFolderTitle ?? 'Scraped HTML';

  await Promise.all([
    fillProjectSelect(vSettingPdfProject, pdfWid, prefs.pdfProjectId),
    fillProjectSelect(vSettingBookmarkProject, bmWid, prefs.bookmarkProjectId),
    fillProjectSelect(vSettingScrapeProject, scWid, prefs.scrapeProjectId),
  ]);
  settingsModal.classList.remove('hidden');
}

function closeViewerSettingsModal() {
  settingsModal?.classList.add('hidden');
}

function buildClipCard(c, { onRefresh } = {}) {
  const card = document.createElement('div');
  card.className = 'clip-card';

  const head = document.createElement('div');
  head.className = 'clip-card-head';
  const badge = document.createElement('span');
  badge.className = `clip-badge${c.kind === 'html' ? ' is-html' : ''}`;
  badge.textContent = c.kind === 'html' ? 'HTML' : 'Bookmark';
  const title = document.createElement('div');
  title.className = 'clip-card-title';
  title.textContent = c.title || 'Untitled';
  title.title = c.title || '';
  head.append(badge, title);
  card.appendChild(head);

  if (/^https?:\/\//i.test(c.url)) {
    const urlEl = document.createElement('div');
    urlEl.className = 'clip-card-url';
    urlEl.textContent = c.url;
    urlEl.title = c.url;
    card.appendChild(urlEl);
  }

  if (c.note) {
    const noteEl = document.createElement('div');
    noteEl.className = 'clip-card-url';
    noteEl.textContent = c.note;
    card.appendChild(noteEl);
  }

  if (c.keywords?.length) {
    const kws = document.createElement('div');
    kws.className = 'clip-card-kws';
    for (const kw of c.keywords) {
      const kwBtn = document.createElement('button');
      kwBtn.type = 'button';
      kwBtn.className = 'clip-kw';
      kwBtn.textContent = `#${kw}`;
      kwBtn.addEventListener('click', () => {
        activeClipKeyword = activeClipKeyword === kw ? '' : kw;
        setTab('clips');
      });
      kws.appendChild(kwBtn);
    }
    card.appendChild(kws);
  }

  const footer = document.createElement('div');
  footer.className = 'clip-card-actions';
  const where = document.createElement('span');
  where.textContent = `${c.project_name ? `${c.project_name} / ` : ''}${c.page_title || 'Page'}`;
  const btns = document.createElement('div');
  btns.className = 'clip-card-btns';

  if (c.kind === 'html' && c.file_url) {
    const viewBtn = document.createElement('button');
    viewBtn.type = 'button';
    viewBtn.className = 'link-btn';
    viewBtn.textContent = 'View & Note';
    viewBtn.title = 'Open & annotate HTML inside this extension viewer';
    viewBtn.addEventListener('click', () => {
      void openManagerItem({
        kind: 'html',
        url: c.file_url,
        name: c.file_name || c.title || 'page.html',
        workspaceId: c.workspace_id,
        projectId: c.project_id || '',
        pageId: c.page_id || '',
        sourceUrl: c.url || '',
      });
    });
    btns.appendChild(viewBtn);
  }
  if (session?.serverUrl && c.page_id) {
    const openPageA = document.createElement('a');
    openPageA.className = 'link-btn';
    openPageA.href = `${session.serverUrl}/w/${encodeURIComponent(c.workspace_id)}/p/${encodeURIComponent(c.page_id)}`;
    openPageA.target = '_blank';
    openPageA.rel = 'noopener noreferrer';
    openPageA.textContent = 'Page ↗';
    btns.appendChild(openPageA);
  }
  if (/^https?:\/\//i.test(c.url)) {
    const openUrlA = document.createElement('a');
    openUrlA.className = 'link-btn';
    openUrlA.href = c.url;
    openUrlA.target = '_blank';
    openUrlA.rel = 'noopener noreferrer';
    openUrlA.textContent = 'URL ↗';
    btns.appendChild(openUrlA);
  }
  if (c.can_delete) {
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'link-btn';
    delBtn.textContent = 'Delete';
    delBtn.addEventListener('click', async () => {
      await api.deleteClip(c.id).catch(() => undefined);
      const curFid = extractCloudDocFileId(docMode === 'html' ? currentHtmlUrl : currentPdfUrl);
      const delFid = extractCloudDocFileId(c.file_url);
      if (curFid && delFid && curFid === delFid) {
        detachActiveDocument('This HTML file was deleted.');
      }
      onRefresh?.();
    });
    btns.appendChild(delBtn);
  }
  footer.append(where, btns);
  card.appendChild(footer);
  return card;
}

/** Whether the URL points at a file on the signed-in server (not an outside site with a similar path). */
function isOwnFileUrl(url) {
  if (url.startsWith('/api/files/')) return true;
  try {
    return new URL(url).origin === new URL(session.serverUrl).origin;
  } catch {
    return false;
  }
}

async function loadClips({ quiet = false } = {}) {
  if (!clipsList) return;
  const wid = workspaceSelect.value;
  if (!wid || !session?.token) {
    clipsList.innerHTML = '<div class="empty-state">Sign in and select a workspace to view bookmarks &amp; HTML.</div>';
    clipsKeywordsEl?.classList.add('hidden');
    return;
  }
  // A background refresh keeps what is on screen (and the scroll position) until the new list is ready.
  if (!quiet) clipsList.innerHTML = '<div class="empty-state">Loading bookmarks &amp; HTML…</div>';
  try {
    const q = clipsSearch?.value.trim() || '';
    const kind = clipsKindSelect?.value || 'all';
    const res = await api.workspaceClips(wid, { q, kind, keyword: activeClipKeyword });
    const keywords = res.keywords || [];
    const clips = res.clips || [];

    if (clipsKeywordsEl) {
      clipsKeywordsEl.innerHTML = '';
      if (keywords.length) {
        clipsKeywordsEl.classList.remove('hidden');
        if (activeClipKeyword) {
          const clr = document.createElement('button');
          clr.type = 'button';
          clr.className = 'kw-chip is-active';
          clr.textContent = `Clear #${activeClipKeyword} ×`;
          clr.addEventListener('click', () => {
            activeClipKeyword = '';
            void loadClips();
          });
          clipsKeywordsEl.appendChild(clr);
        }
        for (const kw of keywords.slice(0, 20)) {
          const chip = document.createElement('button');
          chip.type = 'button';
          const active = activeClipKeyword === kw.keyword;
          chip.className = `kw-chip${active ? ' is-active' : ''}`;
          chip.textContent = `#${kw.keyword} (${kw.count})`;
          chip.addEventListener('click', () => {
            activeClipKeyword = active ? '' : kw.keyword;
            void loadClips();
          });
          clipsKeywordsEl.appendChild(chip);
        }
      } else {
        clipsKeywordsEl.classList.add('hidden');
      }
    }

    if (!clips.length) {
      clipsList.innerHTML = `<div class="empty-state">${q || kind !== 'all' || activeClipKeyword ? 'No matching bookmarks or HTML.' : 'No bookmarks or scraped HTML in this workspace yet.'}</div>`;
      return;
    }

    clipsList.innerHTML = '';
    for (const c of clips) {
      clipsList.appendChild(buildClipCard(c, { onRefresh: () => void syncWorkspaceState({ source: 'clip-change' }) }));
    }
  } catch (err) {
    if (!quiet) showEmptyState(clipsList, err?.message || 'Could not load bookmarks & HTML');
  }
}

/** Error text can come from the server, so it is set as text, never as markup. */
function showEmptyState(list, message) {
  const el = document.createElement('div');
  el.className = 'empty-state';
  el.textContent = message;
  list.replaceChildren(el);
}

async function loadCloudPdfs({ quiet = false } = {}) {
  if (!quiet) cloudPdfsList.innerHTML = '<div class="empty-state">Loading PDF-notes manager…</div>';
  try {
    await persistReadingStateNow().catch(() => undefined);
    cachedManagerItems = await gatherManagerItems();
    renderManagerList();
  } catch (err) {
    if (!quiet) showEmptyState(cloudPdfsList, err?.message || 'Could not load PDF-notes manager');
  }
}

function setTab(name) {
  activeTab = name;
  for (const btn of tabButtons) {
    const on = btn.dataset.tab === name;
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-selected', String(on));
  }
  for (const [k, el] of Object.entries(tabBodies)) {
    el.classList.toggle('hidden', k !== name);
  }
  if (name === 'notes') {
    void loadPageBody();
  } else if (name === 'files') {
    void loadCloudPdfs();
  } else if (name === 'clips') {
    void loadClips();
  } else if (name === 'outline') {
    renderOutline();
  }
}

function renderAuthUi() {
  const signedIn = !!session?.token;
  signedOutBox.classList.toggle('hidden', signedIn);
  targetSection.classList.toggle('hidden', !signedIn);
  settingsBtn?.classList.toggle('hidden', !signedIn);
  authBtn.textContent = signedIn ? (session.user?.name || 'Account') : 'Sign in';
  modalLogoutBtn.classList.toggle('hidden', !signedIn);
  updateAttachBar();
}

function openLoginModal(hintError = '') {
  modalLoginError.textContent = hintError;
  modalLoginError.classList.toggle('hidden', !hintError);
  getPrefs().then((prefs) => {
    modalServerUrl.value = session?.serverUrl || prefs.lastServerUrl || 'http://localhost:8787';
    modalEmail.value = session?.user?.email || '';
    modalPassword.value = '';
  });
  loginModal.classList.remove('hidden');
}

function closeLoginModal() {
  loginModal.classList.add('hidden');
}

// Event Listeners
for (const btn of tabButtons) {
  btn.addEventListener('click', () => setTab(btn.dataset.tab));
}

browseCloudBtn.addEventListener('click', () => {
  if (!session?.token) openLoginModal('Sign in to browse Cloud Doc PDFs.');
  else setTab('files');
});

localResumeChooseBtn?.addEventListener('click', () => {
  fileInput.click();
});

localResumeDismissBtn?.addEventListener('click', () => {
  clearLocalResumePrompt();
});

fileInput.addEventListener('change', () => {
  const f = fileInput.files?.[0];
  if (f) {
    clearIncompatiblePendingBinding(f.name);
    void openLocalFile(f);
  }
  fileInput.value = '';
});

welcomeFileInput.addEventListener('change', () => {
  const f = welcomeFileInput.files?.[0];
  if (f) {
    clearIncompatiblePendingBinding(f.name);
    void openLocalFile(f);
  }
  welcomeFileInput.value = '';
});

urlForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const raw = urlInput.value.trim();
  if (!raw) return;
  pendingExplicitBinding = null;
  const normalized = canonicalPdfUrl(raw) || raw;
  await ensureHostPermission(normalized);
  void openPdfFromUrl(normalized);
});

pdfPane.addEventListener('dragover', (e) => {
  e.preventDefault();
  pdfPane.classList.add('is-dragover');
});

pdfPane.addEventListener('dragleave', () => {
  pdfPane.classList.remove('is-dragover');
});

pdfPane.addEventListener('drop', (e) => {
  e.preventDefault();
  pdfPane.classList.remove('is-dragover');
  const file = [...(e.dataTransfer?.files || [])].find((f) => {
    const n = (f.name || '').toLowerCase();
    return f.type === 'application/pdf' || n.endsWith('.pdf') || f.type === 'text/html' || n.endsWith('.html') || n.endsWith('.htm');
  });
  if (file) {
    clearIncompatiblePendingBinding(file.name);
    void openLocalFile(file);
  }
});

htmlZoomOutBtn?.addEventListener('click', () => {
  currentHtmlZoom = Math.max(0.5, Math.round((currentHtmlZoom - 0.1) * 100) / 100);
  updatePdfControls();
});

htmlZoomInBtn?.addEventListener('click', () => {
  currentHtmlZoom = Math.min(2, Math.round((currentHtmlZoom + 0.1) * 100) / 100);
  updatePdfControls();
});

htmlZoomResetBtn?.addEventListener('click', () => {
  currentHtmlZoom = 1;
  updatePdfControls();
});

htmlInspectBtn?.addEventListener('click', () => {
  setHtmlInspectorOpen(!htmlInspecting);
});
htmlFixUrlsBtn?.addEventListener('click', () => void fixHtmlUrlsFromViewer());
htmlSaveMediaBtn?.addEventListener('click', () => void downloadMediaFromViewer());

htmlPickToggleBtn?.addEventListener('click', () => {
  htmlPickMode = !htmlPickMode;
  updateHtmlInspectorUi();
});

htmlRemoveElBtn?.addEventListener('click', () => removeSelectedHtmlInspectElement());
htmlKeepElBtn?.addEventListener('click', () => keepOnlySelectedHtmlInspectElement());
htmlUndoElBtn?.addEventListener('click', () => undoHtmlInspectChange());
htmlResetElBtn?.addEventListener('click', () => resetHtmlInspectChanges());
htmlSaveElBtn?.addEventListener('click', () => void saveHtmlInspectChanges());
htmlCloseInspectBtn?.addEventListener('click', () => setHtmlInspectorOpen(false));

zoomOutBtn.addEventListener('click', () => {
  pendingScrollOffset = currentPageScrollOffset();
  zoom = { mode: 'custom', scale: Math.max(0.25, shownScale / 1.2) };
  scheduleSaveReadingState();
  void renderPdfPages();
});

zoomInBtn.addEventListener('click', () => {
  pendingScrollOffset = currentPageScrollOffset();
  zoom = { mode: 'custom', scale: Math.min(5, shownScale * 1.2) };
  scheduleSaveReadingState();
  void renderPdfPages();
});

fitWidthBtn.addEventListener('click', () => {
  pendingScrollOffset = currentPageScrollOffset();
  zoom = { mode: 'width', scale: 1 };
  scheduleSaveReadingState();
  void renderPdfPages();
});

fitPageBtn.addEventListener('click', () => {
  pendingScrollOffset = currentPageScrollOffset();
  zoom = { mode: 'page', scale: 1 };
  scheduleSaveReadingState();
  void renderPdfPages();
});

prevPageBtn.addEventListener('click', () => jumpToPage(currentPage - 1));
nextPageBtn.addEventListener('click', () => jumpToPage(currentPage + 1));
pageNumInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    jumpToPage(pageNumInput.value);
    pageNumInput.blur();
  }
});
pageNumInput.addEventListener('blur', () => {
  if (Number(pageNumInput.value) !== currentPage) jumpToPage(pageNumInput.value);
});

function findPageAtScrollMid() {
  if (!pageCount) return 1;
  const targetY = pdfPane.scrollTop + pdfPane.clientHeight * 0.4;
  let lo = 1;
  let hi = pageCount;
  let best = 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const el = pageStates.get(mid)?.el;
    if (!el) break;
    const top = el.offsetTop;
    const bottom = top + el.offsetHeight;
    if (targetY < top) {
      best = mid;
      hi = mid - 1;
    } else if (targetY > bottom) {
      best = mid;
      lo = mid + 1;
    } else {
      return mid;
    }
  }
  return best;
}

let scrollFrame = 0;
pdfPane.addEventListener('scroll', () => {
  if (!isRestoringScroll) pendingScrollTarget = null;
  if (scrollFrame || !pageCount || !currentPdfDoc || isRestoringScroll) return;
  scrollFrame = requestAnimationFrame(() => {
    scrollFrame = 0;
    if (!pageCount || !currentPdfDoc || isRestoringScroll) return;
    const best = findPageAtScrollMid();
    if (best !== currentPage) {
      currentPage = best;
      updatePdfControls();
      suppressedSessionKey = '';
      scheduleSaveReadingState();
    } else if (!suppressedSessionKey || suppressedSessionKey !== currentSessionKey()) {
      scheduleSaveReadingState();
    }
  });
});

let resizeTimer = 0;
let lastPaneWidth = 0;
new ResizeObserver(() => {
  if (!currentPdfDoc || (zoom.mode !== 'width' && zoom.mode !== 'page')) return;
  const w = Math.round(pdfPane.clientWidth);
  if (Math.abs(w - lastPaneWidth) < 16) return;
  lastPaneWidth = w;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (currentPdfDoc && (zoom.mode === 'width' || zoom.mode === 'page')) {
      void renderPdfPages();
    }
  }, 180);
}).observe(pdfPane);

// Selection mouse tracking
pdfPages.addEventListener('mousedown', (e) => {
  selectionStartedInPdf = true;
  const layer = e.target.closest?.('.pdf-text-layer');
  if (layer) {
    activeSelectingLayer = layer;
    layer.classList.add('selecting');
  }
  showSelectionToolbar(null);
});

document.addEventListener('mouseup', (e) => {
  if (activeSelectingLayer) {
    activeSelectingLayer.classList.remove('selecting');
    activeSelectingLayer = null;
  }
  if (!selectionStartedInPdf) return;
  selectionStartedInPdf = false;
  if (e.target.closest?.('#selection-toolbar')) return;
  const sel = readCurrentPdfSelection();
  showSelectionToolbar(sel);
});

pdfPages.addEventListener('click', (e) => {
  if (window.getSelection()?.toString()) return;
  const hit = [...pdfPages.querySelectorAll('.pdf-highlight')].find((m) => {
    const r = m.getBoundingClientRect();
    return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
  });
  if (!hit?.dataset.threadId) return;
  e.stopPropagation();
  openHighlightPopover(hit.dataset.threadId, hit.getBoundingClientRect());
});

document.addEventListener('mousedown', (e) => {
  if (!popoverThreadId) return;
  if (e.target.closest?.('#highlight-popover')) return;
  const hit = [...pdfPages.querySelectorAll('.pdf-highlight')].find((m) => {
    const r = m.getBoundingClientRect();
    return e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
  });
  if (!hit) closeHighlightPopover();
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (popoverThreadId) closeHighlightPopover();
    else if (bindNoteModal && !bindNoteModal.classList.contains('hidden')) closeBindNoteModal({ saveIfUnbound: true });
  }
});

selTakeNoteBtn.addEventListener('mousedown', (e) => e.preventDefault());
selTakeNoteBtn.addEventListener('click', () => {
  if (!activeSelection) return;
  const picked = activeSelection;
  if (picked.kind === 'html') {
    htmlFrame?.contentWindow?.getSelection()?.removeAllRanges();
  } else {
    window.getSelection()?.collapseToEnd();
  }
  showSelectionToolbar(null);
  openHighlightComposer(picked);
});

hlComposerCancel.addEventListener('click', () => {
  composerDraft = null;
  renderComposer();
});

hlComposerBody.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    hlComposer.requestSubmit();
  }
});

hlComposer.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!composerDraft) return;
  const body = hlComposerBody.value.trim();
  if (!body) return;
  hlComposerSave.disabled = true;
  await createPdfComment({
    ...composerDraft,
    body,
  });
  hlComposerSave.disabled = false;
  hlComposerBody.value = '';
  composerDraft = null;
  renderComposer();
});

hlSearch.addEventListener('input', renderHighlights);
hlThisPdfOnly.addEventListener('change', renderHighlights);
hlShowResolved.addEventListener('change', renderHighlights);

bindNoteTriggerBtn?.addEventListener('click', () => openBindNoteModal());
closeBindModalBtn?.addEventListener('click', () => closeBindNoteModal({ saveIfUnbound: true }));
bindSkipBtn?.addEventListener('click', () => closeBindNoteModal({ saveIfUnbound: true }));
bindProjectSelect?.addEventListener('change', () => {
  populateBindExistingPages(bindProjectSelect.value);
});

bindCreateForm?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const pid = bindProjectSelect?.value || projectSelect.value;
  const wid = workspaceSelect.value;
  const title = bindNewTitle?.value.trim() || '';
  if (!pid || !title) return;
  const cb = pendingAfterBindCallback;
  bindNoteError?.classList.add('hidden');
  // Dismiss floating card immediately so PDF stays fully interactive while creating the page
  closeBindNoteModal();
  setSyncState('syncing', 'Creating note page…');
  try {
    const created = await api.createPage(pid, title);
    currentPdfBoundConfirmed = true;
    await loadTreeForWorkspace(wid, { projectId: pid, pageId: created.id });
    if (currentPdfDoc) void persistReadingStateNow({ allowSuppressed: true }).catch(() => undefined);
    if (activeTab === 'files') void loadCloudPdfs();
    setSyncState('ok', `Bound to "${title}"`);
    cb?.();
  } catch (err) {
    setSyncState('error', err?.message || 'Could not create page');
    setSidebarError(err?.message || 'Could not create page');
  }
});

bindExistingForm?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const pid = bindProjectSelect?.value || projectSelect.value;
  const chosenPageId = bindExistingPageSelect?.value || '';
  if (!pid || !chosenPageId) return;
  const cb = pendingAfterBindCallback;
  closeBindNoteModal();
  currentPdfBoundConfirmed = true;
  await loadTreeForWorkspace(workspaceSelect.value, { projectId: pid, pageId: chosenPageId });
  if (currentPdfDoc) await persistReadingStateNow({ allowSuppressed: true }).catch(() => undefined);
  if (activeTab === 'files') void loadCloudPdfs();
  cb?.();
});

openNoteEditorBannerBtn?.addEventListener('click', openCurrentPageInStandaloneEditor);
openNoteEditorBtn?.addEventListener('click', openCurrentPageInStandaloneEditor);
pageBodyReload?.addEventListener('click', () => {
  void loadPageBody();
});

noteEditorCloseBtn?.addEventListener('click', closeNoteEditorPopup);
noteEditorSizeBtn?.addEventListener('click', () => {
  if (!noteEditorPopup) return;
  const wide = noteEditorPopup.classList.toggle('is-wide');
  noteEditorPopup.style.left = '';
  noteEditorPopup.style.top = '';
  noteEditorPopup.style.width = '';
  noteEditorPopup.style.height = '';
  noteEditorSizeBtn.textContent = wide ? 'Compact' : 'Wide';
});
noteEditorTabBtn?.addEventListener('click', () => {
  void openNoteEditorTab({
    workspaceId: workspaceSelect.value || '',
    projectId: projectSelect.value || '',
    pageId: pageSelect.value || '',
  });
  closeNoteEditorPopup();
});

// Drag support on pop-up editor header
if (noteEditorPopup && noteEditorPopupHead) {
  let dragState = null;
  noteEditorPopupHead.addEventListener('mousedown', (e) => {
    if (e.target.closest?.('button, a, input, select')) return;
    e.preventDefault();
    const rect = noteEditorPopup.getBoundingClientRect();
    noteEditorPopup.classList.remove('is-wide');
    if (noteEditorSizeBtn) noteEditorSizeBtn.textContent = 'Wide';
    noteEditorPopup.classList.add('is-dragging');
    noteEditorPopup.style.left = `${rect.left}px`;
    noteEditorPopup.style.top = `${rect.top}px`;
    noteEditorPopup.style.width = `${rect.width}px`;
    noteEditorPopup.style.height = `${rect.height}px`;
    dragState = { startX: e.clientX, startY: e.clientY, origLeft: rect.left, origTop: rect.top };
  });
  window.addEventListener('mousemove', (e) => {
    if (!dragState) return;
    const dx = e.clientX - dragState.startX;
    const dy = e.clientY - dragState.startY;
    const maxLeft = Math.max(8, window.innerWidth - 180);
    const maxTop = Math.max(54, window.innerHeight - 80);
    noteEditorPopup.style.left = `${Math.min(maxLeft, Math.max(8, dragState.origLeft + dx))}px`;
    noteEditorPopup.style.top = `${Math.min(maxTop, Math.max(54, dragState.origTop + dy))}px`;
  });
  window.addEventListener('mouseup', () => {
    if (!dragState) return;
    dragState = null;
    noteEditorPopup.classList.remove('is-dragging');
  });
}

window.addEventListener('message', (e) => {
  if (e.origin !== window.location.origin) return;
  const msg = e.data;
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'note-editor-ready') {
    noteEditorReadyPageId = msg.pageId || '';
    if (pendingEditorCite && (!pendingEditorCite.pageId || pendingEditorCite.pageId === noteEditorReadyPageId)) {
      const toSend = pendingEditorCite;
      pendingEditorCite = null;
      postToNoteEditor({ type: 'cite-comment', ...toSend });
    }
  } else if (msg.type === 'note-saved') {
    if (msg.pageId && msg.pageId === pageSelect.value && typeof msg.title === 'string' && msg.title.trim()) {
      const opt = pageSelect.selectedOptions?.[0];
      if (opt) {
        const prefix = /^(?:—\s+)+/.exec(opt.textContent || '')?.[0] || '';
        opt.textContent = `${prefix}${msg.title}`;
      }
      const memPage = treeData?.pages?.[projectSelect.value]?.find((p) => p.id === msg.pageId);
      if (memPage) memPage.title = msg.title;
      updateCloudPageLink();
      updateNoteEditorPopupTitle();
    }
    void loadPageBody();
    if (activeTab === 'files') void loadCloudPdfs();
  } else if (msg.type === 'filter-keyword' && typeof msg.keyword === 'string') {
    jumpToClipKeyword(msg.keyword);
  }
});

discussionBody.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault();
    discussionForm.requestSubmit();
  }
});

discussionForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (!session?.token) return openLoginModal('Sign in to post discussion notes.');
  const pageId = pageSelect.value;
  const body = discussionBody.value.trim();
  if (!pageId || !body) return;
  discussionSubmit.disabled = true;
  setSyncState('syncing', 'Syncing…');
  try {
    await api.addComment(pageId, body);
    discussionBody.value = '';
    suppressedSessionKey = '';
    await refreshComments();
    await persistReadingStateNow({ allowSuppressed: true }).catch(() => undefined);
    if (activeTab === 'files') void loadCloudPdfs();
  } catch (err) {
    setSyncState('error', 'Sync failed');
    setSidebarError(err?.message || 'Could not post discussion note');
  } finally {
    discussionSubmit.disabled = false;
  }
});

workspaceSelect.addEventListener('change', () => {
  uploadedPdfMatch = null;
  uploadedCheckDone = false;
  updateAttachBar();
  const autoBind = !hasActiveDocument();
  void loadTreeForWorkspace(workspaceSelect.value, {}, { allowAutoDefault: autoBind }).then(() => {
    if (hasActiveDocument()) return resolvePdfPageBinding();
  });
});

projectSelect.addEventListener('change', () => {
  const pid = projectSelect.value;
  void savePrefs({ projectId: pid });
  void populatePagesForProject(pid, undefined, { allowAutoDefault: !hasActiveDocument() || currentPdfBoundConfirmed });
});

pageSelect.addEventListener('change', () => {
  const pageId = pageSelect.value;
  currentPdfBoundConfirmed = !!pageId;
  suppressedSessionKey = '';
  if (pageId) void savePrefs({ pageId });
  updateCloudPageLink();
  updateAttachBar();
  updateNoteEditorPopupTitle();
  updatePdfControls();
  if (noteEditorPopup && !noteEditorPopup.classList.contains('hidden') && pageId) {
    noteEditorReadyPageId = '';
    postToNoteEditor({
      type: 'switch-page',
      workspaceId: workspaceSelect.value || '',
      projectId: projectSelect.value || '',
      pageId,
    });
  }
  void Promise.all([refreshComments(), loadPageBody()]).then(() => {
    if (currentPdfDoc) return persistReadingStateNow({ allowSuppressed: true });
  }).then(() => {
    if (activeTab === 'files') void loadCloudPdfs();
  });
});

newPageBtn.addEventListener('click', () => {
  if (!projectSelect.value) {
    setSidebarError('Select a project first.');
    return;
  }
  newPageForm.classList.remove('hidden');
  newPageTitleInput.value = currentActiveDocName()
    ? currentActiveDocName().replace(/\.(pdf|html?)$/i, '')
    : (docMode === 'html' ? 'HTML Notes' : 'PDF Notes');
  newPageTitleInput.focus();
  newPageTitleInput.select();
});

cancelNewPageBtn.addEventListener('click', () => {
  newPageForm.classList.add('hidden');
});

newPageForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const pid = projectSelect.value;
  const title = newPageTitleInput.value.trim();
  if (!pid || !title) return;
  try {
    const created = await api.createPage(pid, title);
    newPageForm.classList.add('hidden');
    currentPdfBoundConfirmed = true;
    await loadTreeForWorkspace(workspaceSelect.value, { projectId: pid, pageId: created.id });
    if (currentPdfDoc) await persistReadingStateNow({ allowSuppressed: true }).catch(() => undefined);
    if (activeTab === 'files') void loadCloudPdfs();
  } catch (err) {
    setSidebarError(err?.message || 'Could not create page');
  }
});

checkUploadBtn.addEventListener('click', async () => {
  if (!currentPdfDoc || !workspaceSelect.value) return;
  checkUploadBtn.disabled = true;
  checkUploadBtn.textContent = 'Checking…';
  setSidebarError('');
  try {
    const match = await checkUploadedPdfStatus();
    setSyncState('ok', match ? 'Already uploaded' : 'Not uploaded yet');
  } catch (err) {
    setSidebarError(err?.message || 'Could not check upload status');
  } finally {
    checkUploadBtn.disabled = false;
    checkUploadBtn.textContent = 'Check Upload';
  }
});

attachExistingBtn.addEventListener('click', async () => {
  if (!uploadedPdfMatch?.file) return;
  attachExistingBtn.disabled = true;
  attachExistingBtn.textContent = 'Attaching…';
  setSyncState('syncing', 'Linking PDF…');
  try {
    await linkExistingPdfToPage(uploadedPdfMatch.file);
    setSyncState('ok', 'PDF attached');
    setSidebarError('');
  } catch (err) {
    setSyncState('error', 'Attach failed');
    setSidebarError(err?.message || 'Could not attach existing PDF');
  } finally {
    attachExistingBtn.disabled = false;
    attachExistingBtn.textContent = 'Attach Existing';
  }
});

attachPdfBtn.addEventListener('click', async () => {
  const pageId = pageSelect.value;
  if (!pageId || !currentPdfBytes) return;
  attachPdfBtn.disabled = true;
  checkUploadBtn.disabled = true;
  attachPdfBtn.textContent = 'Checking…';
  try {
    if (!uploadedCheckDone) {
      await checkUploadedPdfStatus().catch(() => null);
    }
    if (uploadedPdfMatch?.file) {
      await linkExistingPdfToPage(uploadedPdfMatch.file);
      setSyncState('ok', 'Linked existing PDF');
      setSidebarError('');
      return;
    }
    const fp = currentPdfFingerprint || '';
    const pdfName = currentPdfName || 'document.pdf';
    await pendingCachePromise.catch(() => undefined);
    const cachedOk = await cacheLocalPdf({ fingerprint: fp, name: pdfName, bytes: currentPdfBytes });
    const payloadKey = !cachedOk ? await putTaskPayload(currentPdfBytes.slice()) : null;
    await dispatchBackgroundTask('upload-pdf', {
      title: pdfName,
      name: pdfName,
      fingerprint: fp,
      pageId,
      workspaceId: workspaceSelect.value || '',
      projectId: projectSelect.value || '',
      ...(payloadKey ? { payloadKey } : {}),
    });
    setSyncState('ok', 'Uploading PDF in background…');
    setSidebarError('');
  } catch (err) {
    setSyncState('error', 'Upload failed');
    setSidebarError(err?.message || 'Could not queue PDF upload');
  } finally {
    checkUploadBtn.disabled = false;
    updateAttachBar();
  }
});

async function syncWorkspaceState({ source = 'poll' } = {}) {
  if (!session?.token || syncInFlight) return;
  if ((source === 'focus' || source === 'visibility') && Date.now() - lastSyncAt < 3000) return;
  const wid = workspaceSelect?.value;
  if (!wid) return;
  syncInFlight = true;
  lastSyncAt = Date.now();
  try {
    const [freshTree, filesRes] = await Promise.all([
      api.tree(wid).catch(() => null),
      api.workspaceFiles(wid).catch(() => null),
    ]);
    if (freshTree) {
      treeData = freshTree;
      let pid = projectSelect.value;
      const curPageId = pageSelect.value;
      const pageEntries = Object.entries(freshTree.pages || {});
      const matchedEntry = curPageId ? pageEntries.find(([, list]) => list.some((p) => p.id === curPageId)) : null;
      if (matchedEntry && matchedEntry[0] !== pid) {
        pid = matchedEntry[0];
        if ([...projectSelect.options].some((o) => o.value === pid)) projectSelect.value = pid;
      }
      const nextProjPages = freshTree.pages?.[pid] || [];
      const curOptIds = [...pageSelect.options].slice(1).map((o) => `${o.value}:${o.textContent}`).join('|');
      const nextIds = flattenPages(nextProjPages).map(({ page, depth }) => `${page.id}:${'— '.repeat(Math.min(depth, 5))}${page.title || 'Untitled'}`).join('|');
      if (curOptIds !== nextIds || (curPageId && !matchedEntry)) {
        await populatePagesForProject(pid, matchedEntry ? curPageId : '', { allowAutoDefault: false });
      }
      if (curPageId && !matchedEntry) {
        pageSelect.value = '';
        currentPdfBoundConfirmed = false;
        updateCloudPageLink();
        updateAttachBar();
        updateNoteEditorPopupTitle();
        setSidebarError('The bound page was deleted on the server.');
      }
      updateNavBarUi();
    }
    if (filesRes) {
      const fileIds = new Set((filesRes.files || []).map((f) => f.id.toLowerCase()));
      const activeDocUrl = docMode === 'html' ? currentHtmlUrl : (docMode === 'pdf' ? currentPdfUrl : '');
      const activeFid = extractCloudDocFileId(activeDocUrl);
      // The list is one workspace's (and capped), so absence alone doesn't mean deleted: ask for the file itself.
      if (activeFid && !fileIds.has(activeFid) && isOwnFileUrl(activeDocUrl) && await api.fileGone(activeDocUrl)) {
        const sessions = await listPdfSessions().catch(() => []);
        for (const s of sessions) {
          if (s.fileId?.toLowerCase() === activeFid) void removePdfSession({ id: s.id }).catch(() => undefined);
        }
        detachActiveDocument('This file was deleted on the server.');
      } else if (docMode === 'html' && activeFid && (source === 'manual' || source === 'focus') && htmlUndoStack.length === 0) {
        try {
          const latestBytes = await api.fetchFileBytes(currentHtmlUrl);
          const latestText = new TextDecoder().decode(latestBytes);
          if (latestText && latestText !== currentHtmlRaw) {
            currentHtmlRaw = latestText;
            currentHtmlFingerprint = await computeSha256Text(latestText);
            htmlFrame.srcdoc = sanitizeHtmlForViewer(latestText, currentHtmlSourceUrl);
          }
        } catch (err) {
          if (err?.status === 404 || err?.status === 410) {
            detachActiveDocument('This HTML file was deleted on the server.');
          }
        }
      }
    }
    const tasks = [];
    if (pageSelect.value) {
      tasks.push(refreshComments(), loadPageBody());
    } else {
      comments = [];
      drawAllMarks();
      renderHighlights();
      renderDiscussion();
    }
    const quiet = source === 'poll' || source === 'focus';
    if (activeTab === 'clips') tasks.push(loadClips({ quiet }));
    if (activeTab === 'files') tasks.push(loadCloudPdfs({ quiet }));
    if (overviewActive || !hasActiveDocument()) tasks.push(renderWelcomeRecent());
    await Promise.allSettled(tasks);
  } finally {
    syncInFlight = false;
  }
}

syncNowBtn.addEventListener('click', () => {
  void syncWorkspaceState({ source: 'manual' });
});

navOverviewBtn?.addEventListener('click', () => {
  showOverviewView({ sync: true });
});

navDocBtn?.addEventListener('click', () => {
  showActiveDocumentView();
});

navClipsBtn?.addEventListener('click', () => {
  setTab('clips');
});

navManagerBtn?.addEventListener('click', () => {
  setTab('files');
});

navEditorBtn?.addEventListener('click', () => {
  openCurrentPageInStandaloneEditor();
});

welcomeClipsBtn?.addEventListener('click', () => {
  setTab('clips');
});

refreshCloudPdfsBtn.addEventListener('click', () => {
  void loadCloudPdfs();
});

refreshClipsBtn?.addEventListener('click', () => {
  void loadClips();
});

clipsKindSelect?.addEventListener('change', () => {
  void loadClips();
});

clipsSearch?.addEventListener('input', () => {
  clearTimeout(clipsSearchTimer);
  clipsSearchTimer = setTimeout(() => void loadClips(), 160);
});

settingsBtn?.addEventListener('click', () => {
  void openViewerSettingsModal();
});

closeSettingsModalBtn?.addEventListener('click', closeViewerSettingsModal);
settingsModal?.addEventListener('click', (e) => {
  if (e.target === settingsModal) closeViewerSettingsModal();
});

vSettingPdfWorkspace?.addEventListener('change', async () => {
  const wid = vSettingPdfWorkspace.value;
  await savePrefs({ pdfWorkspaceId: wid, pdfProjectId: '', defaultWorkspaceId: wid });
  await fillProjectSelect(vSettingPdfProject, wid, '');
  flashViewerSettingsSaved();
});

vSettingPdfProject?.addEventListener('change', async () => {
  await savePrefs({ pdfProjectId: vSettingPdfProject.value });
  flashViewerSettingsSaved();
});

vSettingBookmarkWorkspace?.addEventListener('change', async () => {
  const wid = vSettingBookmarkWorkspace.value;
  await savePrefs({ bookmarkWorkspaceId: wid, bookmarkProjectId: '' });
  await fillProjectSelect(vSettingBookmarkProject, wid, '');
  flashViewerSettingsSaved();
});

vSettingBookmarkProject?.addEventListener('change', async () => {
  await savePrefs({ bookmarkProjectId: vSettingBookmarkProject.value });
  flashViewerSettingsSaved();
});

vSettingBookmarkPage?.addEventListener('change', async () => {
  const val = vSettingBookmarkPage.value.trim() || 'Bookmarks';
  vSettingBookmarkPage.value = val;
  await savePrefs({ bookmarkPageTitle: val });
  flashViewerSettingsSaved();
});

vSettingScrapeWorkspace?.addEventListener('change', async () => {
  const wid = vSettingScrapeWorkspace.value;
  await savePrefs({ scrapeWorkspaceId: wid, scrapeProjectId: '' });
  await fillProjectSelect(vSettingScrapeProject, wid, '');
  flashViewerSettingsSaved();
});

vSettingScrapeProject?.addEventListener('change', async () => {
  await savePrefs({ scrapeProjectId: vSettingScrapeProject.value });
  flashViewerSettingsSaved();
});

vSettingScrapeFolder?.addEventListener('change', async () => {
  const val = vSettingScrapeFolder.value.trim();
  vSettingScrapeFolder.value = val;
  await savePrefs({ scrapeFolderTitle: val });
  flashViewerSettingsSaved();
});

managerSearch?.addEventListener('input', renderManagerList);
outlineSearch?.addEventListener('input', renderOutline);
outlineExpandBtn?.addEventListener('click', () => {
  outlineCollapsedKeys.clear();
  renderOutline();
});
outlineCollapseBtn?.addEventListener('click', () => {
  for (const k of collectCollapsedOutlineKeys(currentPdfOutline)) {
    outlineCollapsedKeys.add(k);
  }
  renderOutline();
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden && currentPdfDoc) {
    void persistReadingStateNow();
  }
});

window.addEventListener('pagehide', () => {
  if (currentPdfDoc) {
    void persistReadingStateNow();
  }
});

themeBtn.addEventListener('click', async () => {
  const isDark = document.documentElement.classList.toggle('dark');
  postToNoteEditor({ type: 'set-theme', dark: isDark });
  await savePrefs({ dark: isDark });
});

authBtn.addEventListener('click', () => openLoginModal());
openLoginModalBtn.addEventListener('click', () => openLoginModal());
closeLoginModalBtn.addEventListener('click', closeLoginModal);

modalLoginForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  modalLoginError.classList.add('hidden');
  modalLoginSubmit.disabled = true;
  modalLoginSubmit.textContent = 'Signing in…';
  try {
    await ensureHostPermission(modalServerUrl.value);
    session = await api.login(modalServerUrl.value, modalEmail.value.trim(), modalPassword.value);
    closeLoginModal();
    renderAuthUi();
    await loadWorkspacesAndTree({}, { allowAutoDefault: !hasActiveDocument() });
    if (hasActiveDocument()) {
      await resolvePdfPageBinding();
    }
    if (activeTab === 'files') void loadCloudPdfs();
  } catch (err) {
    modalLoginError.textContent = err?.message || 'Sign in failed';
    modalLoginError.classList.remove('hidden');
  } finally {
    modalLoginSubmit.disabled = false;
    modalLoginSubmit.textContent = 'Sign in';
  }
});

modalLogoutBtn.addEventListener('click', async () => {
  await api.logout();
  session = null;
  comments = [];
  closeLoginModal();
  renderAuthUi();
  drawAllMarks();
  renderHighlights();
  renderDiscussion();
  refreshHighlightPopover();
  if (currentPdfDoc) scheduleSaveReadingState();
});

// Periodic bi-directional sync with server while visible
setInterval(() => {
  if (!document.hidden && session?.token) {
    void syncWorkspaceState({ source: 'poll' });
  }
}, 30_000);

window.addEventListener('focus', () => {
  if (session?.token) {
    void syncWorkspaceState({ source: 'focus' });
  }
});

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && session?.token) {
    void syncWorkspaceState({ source: 'visibility' });
  }
});

// Boot
(async () => {
  const [prefs, initialSession] = await Promise.all([getPrefs(), getSession()]);
  if (prefs.dark) document.documentElement.classList.add('dark');

  session = initialSession;
  renderAuthUi();

  const qs = new URLSearchParams(window.location.search);
  const initialUrl = qs.get('url') || '';
  const initialName = qs.get('name') || '';
  const initialFingerprint = qs.get('fingerprint') || '';
  const initialKind = qs.get('kind') || '';
  const initialSourceUrl = qs.get('sourceUrl') || '';
  const initialView = qs.get('view') || '';
  const initialTab = qs.get('tab') || '';
  const preferred = {
    workspaceId: qs.get('workspaceId') || undefined,
    projectId: qs.get('projectId') || undefined,
    pageId: qs.get('pageId') || undefined,
  };

  if (session?.token) {
    bootTreePromise = loadWorkspacesAndTree(preferred, { allowAutoDefault: !(initialUrl && !preferred.pageId) }).catch((err) => {
      if (err?.status === 401) {
        session = null;
        renderAuthUi();
      } else {
        setSidebarError(err?.message || 'Could not reach Cloud Doc server');
      }
    });
    // Silently refresh account/workspace metadata in background without blocking load
    api.me().then(async (fresh) => {
      const updated = await getSession();
      if (!updated) return;
      const prevCount = session?.workspaces?.length || 0;
      session = updated;
      renderAuthUi();
      if ((fresh?.workspaces?.length || 0) !== prevCount) {
        await loadWorkspacesAndTree(preferred, { allowAutoDefault: !(initialUrl && !preferred.pageId) });
      }
    }).catch((err) => {
      if (err?.status === 401) {
        session = null;
        renderAuthUi();
      }
    });
  }

  if (initialTab === 'manager') {
    setTab('files');
  } else if (initialTab === 'clips') {
    const kwParam = qs.get('keyword') || '';
    if (kwParam) activeClipKeyword = kwParam.replace(/^#+/, '').toLocaleLowerCase();
    setTab('clips');
  }

  if (qs.get('openEditor') === '1' && session?.token) {
    openNoteEditorPopup({
      workspaceId: preferred.workspaceId || workspaceSelect.value || '',
      projectId: preferred.projectId || projectSelect.value || '',
      pageId: preferred.pageId || pageSelect.value || '',
    });
  }

  if (initialUrl && initialView !== 'overview') {
    pendingExplicitBinding = preferred.pageId
      ? {
          workspaceId: preferred.workspaceId || '',
          projectId: preferred.projectId || '',
          pageId: preferred.pageId,
          expectedName: initialName,
          expectedFingerprint: initialFingerprint,
        }
      : null;
    await openPdfFromUrl(initialUrl, initialName, {
      kind: initialKind || undefined,
      sourceUrl: initialSourceUrl || undefined,
      fingerprint: initialFingerprint,
      workspaceId: preferred.workspaceId,
      projectId: preferred.projectId,
      pageId: preferred.pageId,
    });
  } else {
    void bootTreePromise.then(() => {
      if (overviewActive) void renderWelcomeRecent();
    });
    showOverviewView({ sync: false });
  }
})();
