import { api, getPrefs, getSession, isHttpUrl } from './api.js';

function sanitizeHtmlFileName(title, fallbackUrl) {
  let base = String(title || '').trim();
  if (!base && fallbackUrl) {
    try {
      const u = new URL(fallbackUrl);
      base = u.hostname + (u.pathname !== '/' ? u.pathname : '');
    } catch {
      base = 'web-page';
    }
  }
  base = base
    .replace(/[/\\:*?"<>|\u0000-\u001f]+/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 90);
  if (!base) base = 'web-page';
  return /\.html?$/i.test(base) ? base : `${base}.html`;
}

export function normalizeKeywords(raw) {
  const tokens = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === 'string') tokens.push(...item.split(','));
    }
  } else if (typeof raw === 'string') {
    tokens.push(...(raw.includes(',') ? raw.split(',') : raw.split(/\s+/)));
  }
  const seen = new Set();
  const out = [];
  for (const part of tokens) {
    const clean = part
      .trim()
      .replace(/^#+/, '')
      .replace(/\s+/g, '-')
      .replace(/[^\p{L}\p{N}_-]+/gu, '')
      .slice(0, 48)
      .toLocaleLowerCase();
    if (!clean || !/\p{L}|\p{N}/u.test(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 20) break;
  }
  return out;
}

/**
 * Resolves the target workspace and project for pdf, bookmark, or scrape operations,
 * falling back cleanly through configured storage -> PDF default -> active/first workspace.
 */
export async function resolveStorageTarget(kind, sessionOverride = null, prefsOverride = null) {
  const session = sessionOverride || (await getSession());
  if (!session?.token) throw new Error('Sign in to Cloud Doc first.');
  const prefs = prefsOverride || (await getPrefs());
  const workspaces = session.workspaces || [];
  if (!workspaces.length) throw new Error('Create or join a workspace in Cloud Doc first.');

  const hasWs = (id) => !!id && workspaces.some((w) => w.id === id);
  const pdfWid = hasWs(prefs.pdfWorkspaceId) ? prefs.pdfWorkspaceId : (hasWs(prefs.defaultWorkspaceId) ? prefs.defaultWorkspaceId : '');
  let workspaceId = '';
  let preferredProjectId = '';

  if (kind === 'pdf') {
    workspaceId = pdfWid || (hasWs(prefs.workspaceId) ? prefs.workspaceId : workspaces[0].id);
    if (workspaceId === prefs.pdfWorkspaceId) preferredProjectId = prefs.pdfProjectId || '';
    else if (workspaceId === prefs.workspaceId) preferredProjectId = prefs.projectId || '';
  } else if (kind === 'bookmark') {
    workspaceId = hasWs(prefs.bookmarkWorkspaceId)
      ? prefs.bookmarkWorkspaceId
      : pdfWid || (hasWs(prefs.workspaceId) ? prefs.workspaceId : workspaces[0].id);
    if (workspaceId === prefs.bookmarkWorkspaceId) preferredProjectId = prefs.bookmarkProjectId || '';
    else if (workspaceId === prefs.pdfWorkspaceId) preferredProjectId = prefs.pdfProjectId || '';
  } else {
    workspaceId = hasWs(prefs.scrapeWorkspaceId)
      ? prefs.scrapeWorkspaceId
      : hasWs(prefs.bookmarkWorkspaceId)
        ? prefs.bookmarkWorkspaceId
        : pdfWid || (hasWs(prefs.workspaceId) ? prefs.workspaceId : workspaces[0].id);
    if (workspaceId === prefs.scrapeWorkspaceId) preferredProjectId = prefs.scrapeProjectId || '';
    else if (workspaceId === prefs.bookmarkWorkspaceId) preferredProjectId = prefs.bookmarkProjectId || '';
    else if (workspaceId === prefs.pdfWorkspaceId) preferredProjectId = prefs.pdfProjectId || '';
  }

  const tree = await api.tree(workspaceId);
  const projects = tree?.projects || [];
  if (!projects.length) throw new Error('Selected workspace has no projects.');
  const projectId = preferredProjectId && projects.some((p) => p.id === preferredProjectId)
    ? preferredProjectId
    : projects[0].id;

  return { session, prefs, workspaceId, projectId, tree };
}

export function cloudPageUrl(serverUrl, workspaceId, pageId) {
  return `${serverUrl}/w/${encodeURIComponent(workspaceId)}/p/${encodeURIComponent(pageId)}`;
}

/**
 * Saves a URL as a clickable bookmark inside the configured workspace-project's Bookmarks page
 * (creating the Bookmarks page automatically if absent).
 */
export async function saveUrlAsBookmark({ url, title = '', note = '', keywords = '' }) {
  if (!isHttpUrl(url)) throw new Error('Only http(s) pages can be bookmarked.');
  const { session, prefs, workspaceId, projectId, tree } = await resolveStorageTarget('bookmark');
  const bookmarkTitle = String(prefs.bookmarkPageTitle || 'Bookmarks').trim() || 'Bookmarks';
  const pages = tree?.pages?.[projectId] || [];
  const existing = pages.find((p) => String(p.title || '').trim().toLowerCase() === bookmarkTitle.toLowerCase());
  const targetPage = existing || (await api.createPage(projectId, bookmarkTitle));
  const cleanTitle = String(title || '').trim() || url;
  const kwList = normalizeKeywords(keywords);
  await api.insertBookmark(targetPage.id, { url, title: cleanTitle, note, keywords: kwList });
  return {
    workspaceId,
    projectId,
    pageId: targetPage.id,
    pageTitle: existing ? existing.title : bookmarkTitle,
    keywords: kwList,
    cloudUrl: cloudPageUrl(session.serverUrl, workspaceId, targetPage.id),
  };
}

/**
 * Injected into the active browser tab to produce a self-contained static HTML snapshot:
 * resolves relative URLs, inlines accessible stylesheets, and strips scripts/event handlers.
 */
function captureActiveDocumentHtml() {
  const pageUrl = window.location.href;
  const pageTitle = document.title || window.location.hostname || 'Web Page';
  const clone = document.documentElement.cloneNode(true);

  const toAbs = (raw) => {
    if (!raw || typeof raw !== 'string') return raw;
    const trimmed = raw.trim();
    if (!trimmed || /^(?:data:|blob:|mailto:|tel:|#|about:)/i.test(trimmed)) return trimmed;
    if (/^(?:javascript|vbscript):/i.test(trimmed)) return '';
    try {
      return new URL(trimmed, document.baseURI).href;
    } catch {
      return trimmed;
    }
  };

  const rewriteCssUrls = (cssText, sheetHref) => {
    const base = sheetHref || document.baseURI;
    return cssText.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (whole, quote, inner) => {
      const val = inner.trim();
      if (!val || /^(?:data:|blob:|#)/i.test(val)) return whole;
      try {
        return `url(${quote}${new URL(val, base).href}${quote})`;
      } catch {
        return whole;
      }
    });
  };

  // Remove executable scripts and preload hints for scripts
  for (const el of clone.querySelectorAll('script, base, meta[http-equiv="refresh" i], link[rel="preload" i][as="script" i], link[rel="modulepreload" i]')) {
    el.remove();
  }

  // Strip inline event handlers and resolve URL attributes
  for (const el of clone.querySelectorAll('*')) {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on')) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === 'href' || name === 'src' || name === 'poster' || name === 'action') {
        const abs = toAbs(attr.value);
        if (abs === '') el.removeAttribute(attr.name);
        else if (abs !== attr.value) el.setAttribute(attr.name, abs);
      } else if (name === 'srcset') {
        const rewritten = attr.value
          .split(',')
          .map((part) => {
            const pieces = part.trim().split(/\s+/);
            if (!pieces[0]) return part;
            pieces[0] = toAbs(pieces[0]) || pieces[0];
            return pieces.join(' ');
          })
          .join(', ');
        el.setAttribute('srcset', rewritten);
      }
    }
    if (el.tagName === 'IMG') {
      const dataSrc = el.getAttribute('data-src') || el.getAttribute('data-original');
      const curSrc = el.getAttribute('src') || '';
      if (dataSrc && (!curSrc || curSrc.startsWith('data:image/gif'))) {
        const abs = toAbs(dataSrc);
        if (abs) el.setAttribute('src', abs);
      }
    }
  }

  // Inline readable stylesheets so styling survives offline/auth walls
  const head = clone.querySelector('head') || clone.insertBefore(document.createElement('head'), clone.firstChild);
  const charset = document.createElement('meta');
  charset.setAttribute('charset', 'utf-8');
  head.insertBefore(charset, head.firstChild);

  const base = document.createElement('base');
  base.setAttribute('href', pageUrl);
  base.setAttribute('target', '_blank');
  head.insertBefore(base, charset.nextSibling);

  const inlinedLinks = new Set();
  for (const sheet of [...document.styleSheets]) {
    try {
      const rules = sheet.cssRules;
      if (!rules || !rules.length) continue;
      let css = '';
      for (const rule of [...rules]) css += `${rule.cssText}\n`;
      if (!css.trim()) continue;
      const styleEl = document.createElement('style');
      styleEl.setAttribute('data-inlined-from', sheet.href || 'inline');
      styleEl.textContent = rewriteCssUrls(css, sheet.href);
      head.appendChild(styleEl);
      if (sheet.href) inlinedLinks.add(sheet.href);
    } catch {
      // Cross-origin stylesheet without CORS: keep its absolute <link rel="stylesheet">
    }
  }
  if (inlinedLinks.size) {
    for (const link of clone.querySelectorAll('link[rel~="stylesheet" i][href]')) {
      if (inlinedLinks.has(link.getAttribute('href'))) link.remove();
    }
  }

  return {
    title: pageTitle,
    url: pageUrl,
    html: `<!doctype html>\n${clone.outerHTML}`,
  };
}

/**
 * Scrapes the rendered HTML of a browser tab, creates a new page in the configured
 * workspace-project, uploads the `.html` snapshot, and embeds an inline `html` block.
 */
export async function scrapeAndSaveTab({ tabId, url = '', title = '', keywords = '' }) {
  if (!tabId) throw new Error('No active browser tab.');
  if (url && !isHttpUrl(url)) throw new Error('Only http(s) pages can be scraped.');

  let scraped = null;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: captureActiveDocumentHtml,
    });
    scraped = results?.[0]?.result || null;
  } catch (err) {
    throw new Error(`Could not read HTML from this tab (${err?.message || 'restricted page'}).`);
  }
  if (!scraped?.html) throw new Error('Captured HTML was empty.');

  const { session, workspaceId, projectId } = await resolveStorageTarget('scrape');
  const pageTitle = String(scraped.title || title || scraped.url || 'Web Clip').trim().slice(0, 200);
  const sourceUrl = isHttpUrl(scraped.url) ? scraped.url : url;
  const kwList = normalizeKeywords(keywords);
  const created = await api.createPage(projectId, pageTitle);
  const filename = sanitizeHtmlFileName(pageTitle, sourceUrl);
  const uploaded = await api.uploadHtml(created.id, filename, scraped.html);
  await api.insertHtmlBlock(created.id, uploaded.url, uploaded.name, sourceUrl, '', kwList, pageTitle);
  return {
    workspaceId,
    projectId,
    pageId: created.id,
    pageTitle,
    keywords: kwList,
    file: uploaded,
    cloudUrl: cloudPageUrl(session.serverUrl, workspaceId, created.id),
  };
}
