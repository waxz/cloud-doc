import {
  api,
  canonicalPdfUrl,
  ensureHostPermission,
  extractCloudDocFileId,
  getPrefs,
  getReadingProgress,
  getSession,
  isPdfUrl,
  listHiddenManagerKeys,
  listPdfSessions,
  matchCloudPdfFile,
  openNoteEditorTab,
  openViewerTab,
  safeDecodeURIComponent,
  samePdfSessionTarget,
  savePrefs,
} from './api.js';

const loginView = document.getElementById('login-view');
const appView = document.getElementById('app-view');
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
const openViewerBtn = document.getElementById('open-viewer-btn');
const openEmptyViewerBtn = document.getElementById('open-empty-viewer-btn');
const openNoteEditorBtn = document.getElementById('open-note-editor-btn');
const openServerBtn = document.getElementById('open-server-btn');

const tabPdfCard = document.getElementById('tab-pdf-card');
const tabPdfName = document.getElementById('tab-pdf-name');
const tabPdfBinding = document.getElementById('tab-pdf-binding');
const openTabPdfBtn = document.getElementById('open-tab-pdf-btn');

const workspaceSelect = document.getElementById('workspace-select');
const refreshFilesBtn = document.getElementById('refresh-files-btn');
const filesList = document.getElementById('files-list');

let activeTabPdfUrl = '';
let activeTabMatchedItem = null;
let currentSession = null;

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
  if (isPdfUrl(rawUrl)) {
    activeTabPdfUrl = rawUrl;
    const cleanName = safeDecodeURIComponent(rawUrl.split('?')[0].split('#')[0].split('/').pop() || 'document.pdf');
    tabPdfName.textContent = cleanName;
    tabPdfCard.classList.remove('hidden');
  } else {
    activeTabPdfUrl = '';
    tabPdfCard.classList.add('hidden');
  }
}

async function loadWorkspacePdfs(workspaceId) {
  if (!workspaceId) {
    filesList.innerHTML = '<div class="empty-note">Create or join a workspace in Cloud Doc first.</div>';
    return;
  }
  filesList.innerHTML = '<div class="empty-note">Loading PDF notes…</div>';
  try {
    const [remoteNotes, filesRes, localSessions, hiddenKeys] = await Promise.all([
      api.workspacePdfNotes(workspaceId).catch(() => []),
      api.workspaceFiles(workspaceId).catch(() => ({ files: [] })),
      listPdfSessions().catch(() => []),
      listHiddenManagerKeys().catch(() => []),
    ]);
    const hiddenSet = new Set(hiddenKeys);
    const items = [];

    // 1. Remote PDF-notes sessions from Cloud Doc
    for (const r of remoteNotes) {
      const rawFileId = r.file_id || extractCloudDocFileId(r.quote_pdf_url);
      const fallbackName = r.file_name || (r.quote_pdf_url ? safeDecodeURIComponent(r.quote_pdf_url.split('?')[0].split('/').pop() || '') : '') || 'PDF';
      const matchedCloud = !rawFileId && (r.quote_pdf_url || '').startsWith('local:')
        ? matchCloudPdfFile(filesRes.files, { name: fallbackName, pageId: r.page_id })
        : null;
      const fileId = rawFileId || (matchedCloud?.id ? matchedCloud.id.toLowerCase() : '');
      const effectiveUrl = matchedCloud?.url || r.quote_pdf_url || '';
      const localMatch = localSessions.find((s) =>
        samePdfSessionTarget(s, {
          fingerprint: r.quote_pdf_fingerprint,
          fileId,
          pdfUrl: effectiveUrl,
          pageId: r.page_id,
        }),
      );
      const mKey = `${r.page_id || ''}::${r.quote_pdf_fingerprint || (rawFileId ? `fid:${rawFileId}` : r.quote_pdf_url || 'unknown')}`;
      if (hiddenSet.has(mKey)) continue;
      const fingerprint = r.quote_pdf_fingerprint || localMatch?.fingerprint || '';
      const prog = await getReadingProgress({
        fingerprint,
        fileId,
        pdfUrl: effectiveUrl || localMatch?.pdfUrl || '',
        extraUrls: [r.quote_pdf_url, localMatch?.pdfUrl].filter(Boolean),
      });
      const displayName = r.file_name || matchedCloud?.name || fallbackName || localMatch?.name || 'PDF';
      items.push({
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
        ? matchCloudPdfFile(filesRes.files, { name: s.name, pageId: s.pageId })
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
      const prog = await getReadingProgress({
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

    // 3. Other PDFs in workspace without notes yet
    const pdfs = (filesRes.files || []).filter((f) => f.mime === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf'));
    for (const f of pdfs) {
      if (items.some((it) => it.fileId && it.fileId === f.id.toLowerCase())) continue;
      const pageId = f.used_in?.[0]?.id || '';
      const mKey = `${pageId}::fid:${f.id.toLowerCase()}`;
      if (hiddenSet.has(mKey)) continue;
      const prog = await getReadingProgress({ fileId: f.id, pdfUrl: f.url });
      items.push({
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
    updateTabPdfBinding(items);

    if (!items.length) {
      filesList.innerHTML = '<div class="empty-note">No PDF notes in this workspace yet. Open a PDF in the annotator to start.</div>';
      return;
    }

    filesList.innerHTML = '';
    for (const item of items.slice(0, 30)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'file-item';
      const meta = document.createElement('div');
      meta.className = 'file-item-meta';
      const nameEl = document.createElement('div');
      nameEl.className = 'file-item-name';
      nameEl.textContent = item.name;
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
      subEl.textContent = parts.join(' · ') || 'PDF';
      meta.append(nameEl, bindingEl, subEl);

      const openSpan = document.createElement('span');
      openSpan.className = 'file-item-open';
      openSpan.textContent = item.progress?.page > 1 ? 'Resume' : 'Open';
      btn.append(meta, openSpan);
      btn.addEventListener('click', () => {
        const targetUrl = item.url || (item.isLocalOnly && item.name ? `local:${item.name}` : '');
        void openViewerTab({
          ...(targetUrl ? { url: targetUrl } : {}),
          name: item.name,
          workspaceId: item.workspaceId,
          ...(item.fingerprint ? { fingerprint: item.fingerprint } : {}),
          ...(item.projectId ? { projectId: item.projectId } : {}),
          ...(item.pageId ? { pageId: item.pageId } : {}),
        });
        window.close();
      });
      filesList.appendChild(btn);
    }
  } catch (err) {
    filesList.innerHTML = `<div class="empty-note">${err?.message || 'Could not load PDF notes'}</div>`;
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
  loginView.classList.add('hidden');
  appView.classList.remove('hidden');

  userAvatar.textContent = (session.user?.name || session.user?.email || 'U').slice(0, 1).toUpperCase();
  userName.textContent = session.user?.name || session.user?.email || 'Signed in';
  userSub.textContent = `${session.user?.email || ''} · ${session.serverUrl}`;

  const prefs = await getPrefs();
  const workspaces = session.workspaces || [];
  workspaceSelect.innerHTML = '';
  for (const w of workspaces) {
    const opt = document.createElement('option');
    opt.value = w.id;
    opt.textContent = w.displayName || w.name;
    workspaceSelect.appendChild(opt);
  }
  const selectedWs = workspaces.some((w) => w.id === prefs.workspaceId) ? prefs.workspaceId : (workspaces[0]?.id || '');
  if (selectedWs) {
    workspaceSelect.value = selectedWs;
    await savePrefs({ workspaceId: selectedWs });
  }
  await Promise.all([detectActiveTabPdf(), loadWorkspacePdfs(selectedWs)]);
}

async function renderLogin() {
  currentSession = null;
  appView.classList.add('hidden');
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

openViewerBtn.addEventListener('click', () => {
  void openViewerTab(activeTabPdfUrl ? { url: activeTabPdfUrl } : {});
  window.close();
});

openEmptyViewerBtn.addEventListener('click', () => {
  void openViewerTab({});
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
  await savePrefs({ workspaceId: wid, projectId: '', pageId: '' });
  await loadWorkspacePdfs(wid);
});

refreshFilesBtn.addEventListener('click', () => {
  void loadWorkspacePdfs(workspaceSelect.value);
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
