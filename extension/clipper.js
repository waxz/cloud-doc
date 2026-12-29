import {
  api,
  getPrefs,
  getSession,
  isHttpUrl,
  isPrivateAddress,
} from './api.js';
import { collectHtmlMediaUrls, rewriteHtmlResourceUrls } from './html-utils.js';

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

async function resolveOrCreateRootPage(tree, projectId, folderTitle) {
  const cleanTitle = String(folderTitle || '').trim();
  if (!cleanTitle) return null;
  const pages = tree?.pages?.[projectId] || [];
  const lower = cleanTitle.toLowerCase();
  const rootMatch = pages.find((p) => !p.parent_id && String(p.title || '').trim().toLowerCase() === lower);
  const existing = rootMatch || pages.find((p) => String(p.title || '').trim().toLowerCase() === lower);
  return existing || (await api.createPage(projectId, cleanTitle, null));
}

/**
 * Saves a URL as a clickable bookmark inside the configured workspace-project's Bookmarks page
 * (creating the Bookmarks page automatically if absent).
 */
export async function saveUrlAsBookmark({ url, title = '', note = '', keywords = '', replaceNote = false }) {
  if (!isHttpUrl(url)) throw new Error('Only http(s) pages can be bookmarked.');
  const { session, prefs, workspaceId, projectId, tree } = await resolveStorageTarget('bookmark');
  const bookmarkTitle = String(prefs.bookmarkPageTitle || 'Bookmarks').trim() || 'Bookmarks';
  const targetPage = await resolveOrCreateRootPage(tree, projectId, bookmarkTitle);
  const cleanTitle = String(title || '').trim() || url;
  const kwList = normalizeKeywords(keywords);
  const res = await api.insertBookmark(targetPage.id, { url, title: cleanTitle, note, keywords: kwList, replaceNote });
  // an address that was already bookmarked may be on another page than the one saved to
  const pageId = res?.pageId || targetPage.id;
  return {
    workspaceId,
    projectId,
    pageId,
    pageTitle: res?.pageTitle || targetPage.title || bookmarkTitle,
    keywords: res?.existing?.keywords || kwList,
    duplicate: !!res?.duplicate,
    updated: !!res?.updated,
    conflict: !!res?.conflict,
    cloudUrl: cloudPageUrl(session.serverUrl, workspaceId, pageId),
  };
}

export function bookmarkOutcome({ pageTitle, duplicate, updated, conflict }) {
  if (!duplicate) return `Bookmarked to "${pageTitle}"`;
  if (conflict) return `Already in "${pageTitle}" with another note: kept that note${updated ? ', added the keywords' : ''}`;
  return updated ? `Already in "${pageTitle}": updated it` : `Already in "${pageTitle}": not added again`;
}

/**
 * Injected into the active browser tab to produce a self-contained static HTML snapshot:
 * resolves relative URLs, inlines accessible stylesheets, and strips scripts/event handlers.
 */
function captureActiveDocumentHtml(options) {
  const fixUrls = !options || options.fixUrls !== false;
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

  // Remove executable scripts and preload hints for scripts; remove <base> when resolving URLs so CSP base-uri 'self' never blocks images
  for (const el of clone.querySelectorAll('script, base, meta[http-equiv="refresh" i], link[rel="preload" i][as="script" i], link[rel="modulepreload" i]')) {
    el.remove();
  }

  // What was typed or filled into forms (passwords, hidden tokens) stays out of the saved copy.
  for (const el of clone.querySelectorAll('input')) {
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    if (!['button', 'submit', 'reset', 'checkbox', 'radio', 'image'].includes(type)) el.removeAttribute('value');
  }
  for (const el of clone.querySelectorAll('textarea')) el.textContent = '';

  // Strip inline event handlers and resolve URL attributes
  for (const el of clone.querySelectorAll('*')) {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith('on')) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (!fixUrls) continue;
      if (name === 'href' || name === 'src' || name === 'poster' || name === 'data' || name === 'xlink:href' || name === 'action') {
        const abs = toAbs(attr.value);
        if (abs === '') el.removeAttribute(attr.name);
        else if (abs !== attr.value) el.setAttribute(attr.name, abs);
      } else if (name === 'srcset') {
        if (!/^\s*data:/i.test(attr.value)) {
          const rewritten = attr.value
            .split(',')
            .map((part) => {
              const m = /^(\s*)(\S+)([\s\S]*)$/.exec(part);
              if (!m) return part;
              return `${m[1]}${toAbs(m[2]) || m[2]}${m[3]}`;
            })
            .join(',');
          el.setAttribute('srcset', rewritten);
        }
      } else if (name === 'style') {
        const nextStyle = rewriteCssUrls(attr.value, document.baseURI);
        if (nextStyle !== attr.value) el.setAttribute('style', nextStyle);
      }
    }
    if (fixUrls && (el.tagName === 'IMG' || el.tagName === 'SOURCE' || el.tagName === 'VIDEO' || el.tagName === 'AUDIO')) {
      const curSrc = (el.getAttribute('src') || '').trim();
      const isPlaceholder = !curSrc || (/^data:image\/(?:gif|svg\+xml)/i.test(curSrc) && curSrc.length < 300) || /\/(?:blank|spacer|pixel|loading|spinner|grey|gray|placeholder)\.(?:gif|png|jpe?g|webp|svg)(?:$|[?#])/i.test(curSrc);
      if (isPlaceholder) {
        const dataSrc = el.getAttribute('data-src') || el.getAttribute('data-original') || el.getAttribute('data-lazy-src') || el.getAttribute('data-actualsrc') || el.getAttribute('data-hi-res-src') || el.getAttribute('data-url');
        if (dataSrc) {
          const abs = toAbs(dataSrc);
          if (abs) el.setAttribute('src', abs);
        }
      }
      if (!el.getAttribute('srcset') && el.getAttribute('data-srcset')) {
        const ds = el.getAttribute('data-srcset');
        el.setAttribute('srcset', ds.split(',').map((part) => {
          const m = /^(\s*)(\S+)([\s\S]*)$/.exec(part);
          return m ? `${m[1]}${toAbs(m[2]) || m[2]}${m[3]}` : part;
        }).join(','));
      }
    }
    if (el.tagName === 'A' && el.hasAttribute('href')) {
      const hv = (el.getAttribute('href') || '').trim();
      if (hv && !hv.startsWith('#') && !el.getAttribute('target')) {
        el.setAttribute('target', '_blank');
        el.setAttribute('rel', 'noopener noreferrer');
      }
    }
  }

  // Inline readable stylesheets so styling survives offline/auth walls
  const head = clone.querySelector('head') || clone.insertBefore(document.createElement('head'), clone.firstChild);
  const charset = document.createElement('meta');
  charset.setAttribute('charset', 'utf-8');
  head.insertBefore(charset, head.firstChild);

  const clipMeta = document.createElement('meta');
  clipMeta.setAttribute('name', 'cloud-doc-clip');
  clipMeta.setAttribute('content', 'scraped-html');
  head.insertBefore(clipMeta, charset.nextSibling);

  const sourceMeta = document.createElement('meta');
  sourceMeta.setAttribute('name', 'cloud-doc-source');
  sourceMeta.setAttribute('content', pageUrl);
  head.insertBefore(sourceMeta, clipMeta.nextSibling);

  if (!fixUrls) {
    const base = document.createElement('base');
    base.setAttribute('href', pageUrl);
    base.setAttribute('target', '_blank');
    head.insertBefore(base, charset.nextSibling);
  }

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

  const mediaSeen = new Set();
  const addMedia = (u) => {
    const clean = String(u || '').trim();
    if (/^https?:\/\//i.test(clean) && !mediaSeen.has(clean) && mediaSeen.size < 100) mediaSeen.add(clean);
  };
  for (const el of clone.querySelectorAll('img, audio, video, source, track')) {
    if (el.getAttribute('src')) addMedia(toAbs(el.getAttribute('src')));
    if (el.getAttribute('poster')) addMedia(toAbs(el.getAttribute('poster')));
    const ss = el.getAttribute('srcset');
    if (ss && !/^\s*data:/i.test(ss)) {
      for (const part of ss.split(',')) {
        const m = /^\s*(\S+)/.exec(part);
        if (m) addMedia(toAbs(m[1]));
      }
    }
  }
  for (const el of clone.querySelectorAll('image')) {
    const href = el.getAttribute('href') || el.getAttribute('xlink:href');
    if (href) addMedia(toAbs(href));
  }

  return {
    title: pageTitle,
    url: pageUrl,
    html: `<!doctype html>\n${clone.outerHTML}`,
    mediaUrls: [...mediaSeen],
  };
}

function guessAssetName(assetUrl, contentType) {
  let base = 'media';
  try {
    const u = new URL(assetUrl);
    const seg = u.pathname.split('/').filter(Boolean).pop() || '';
    if (seg) base = decodeURIComponent(seg);
  } catch { /* ignore */ }
  base = base.replace(/[/\\\u0000-\u001f]+/g, '_').slice(-100) || 'media';
  if (/\.[a-z0-9]{2,5}$/i.test(base)) return base;
  const mime = String(contentType || '').split(';')[0].trim().toLowerCase();
  const extMap = {
    'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp',
    'image/avif': '.avif', 'image/svg+xml': '.svg', 'video/mp4': '.mp4', 'video/webm': '.webm',
    'audio/mpeg': '.mp3', 'audio/wav': '.wav', 'audio/ogg': '.ogg',
  };
  return `${base}${extMap[mime] || ''}`;
}

const MEDIA_TYPE = /^\s*(?:(?:image|audio|video|font)\/|application\/octet-stream|text\/vtt)/i;

function sameOrigin(a, b) {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/**
 * Downloads external image/audio/video resources into Cloud Doc storage for `pageId`
 * and rewrites HTML URLs to `/api/files/...`.
 */
export async function localizeHtmlMedia(pageId, rawHtml, sourceUrl = '', onProgress, precollectedUrls = null, { freshScrape = false } = {}) {
  const urls = Array.isArray(precollectedUrls) && precollectedUrls.length
    ? precollectedUrls
    : collectHtmlMediaUrls(rawHtml, sourceUrl);
  if (!urls.length) {
    return { html: rawHtml, total: 0, savedCount: 0, replacedCount: 0, failedCount: 0 };
  }
  const urlMap = new Map();
  let done = 0;
  let failedCount = 0;
  const queue = [...urls];
  const workerCount = Math.min(3, queue.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (queue.length) {
        const nextUrl = queue.shift();
        let saved = null;
        try {
          // The URLs come from the page being saved, so treat them as hostile. The user's cookies go only to the
          // site that was just scraped, and nothing else is fetched from a private address on their behalf.
          const ownSite = freshScrape && sameOrigin(nextUrl, sourceUrl);
          if (!ownSite && isPrivateAddress(nextUrl)) throw new Error('private address');
          const res = await fetch(nextUrl, { credentials: ownSite ? 'include' : 'omit' });
          if (res.ok && (ownSite || !isPrivateAddress(res.url))) {
            const ct = res.headers.get('content-type') || '';
            if (MEDIA_TYPE.test(ct)) {
              const bytes = new Uint8Array(await res.arrayBuffer());
              if (bytes.byteLength > 0 && bytes.byteLength <= 30 * 1024 * 1024) {
                saved = await api.uploadAsset(pageId, guessAssetName(nextUrl, ct), bytes, ct || 'application/octet-stream');
              }
            }
          }
        } catch { /* fall back to server fetch */ }
        if (!saved?.url) {
          try {
            saved = await api.downloadRemoteFile(pageId, nextUrl, undefined, sourceUrl || undefined);
          } catch { /* ignore individual asset failure */ }
        }
        if (saved?.url) urlMap.set(nextUrl, saved.url);
        else failedCount++;
        done++;
        onProgress?.(done, urls.length);
      }
    }),
  );
  if (!urlMap.size) {
    return { html: rawHtml, total: urls.length, savedCount: 0, replacedCount: 0, failedCount };
  }
  const { html: nextHtml, replacedCount } = rewriteHtmlResourceUrls(rawHtml, urlMap, sourceUrl);
  return { html: nextHtml, total: urls.length, savedCount: urlMap.size, replacedCount, failedCount };
}

/**
 * Scrapes the rendered HTML of a browser tab, creates a new page in the configured
 * workspace-project, optionally localizes media assets, uploads the `.html` snapshot,
 * and embeds an inline `html` block.
 */
export async function scrapeAndSaveTab({ tabId, url = '', title = '', keywords = '', fixUrls, downloadMedia, onProgress }) {
  if (!tabId) throw new Error('No active browser tab.');
  if (url && !isHttpUrl(url)) throw new Error('Only http(s) pages can be scraped.');

  const prefs = await getPrefs();
  const useFixUrls = typeof fixUrls === 'boolean' ? fixUrls : prefs.scrapeFixUrls !== false;
  const useDownloadMedia = typeof downloadMedia === 'boolean' ? downloadMedia : Boolean(prefs.scrapeDownloadMedia);

  let scraped = null;
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: captureActiveDocumentHtml,
      args: [{ fixUrls: useFixUrls }],
    });
    scraped = results?.[0]?.result || null;
  } catch (err) {
    throw new Error(`Could not read HTML from this tab (${err?.message || 'restricted page'}).`);
  }
  if (!scraped?.html) throw new Error('Captured HTML was empty.');

  const { session, prefs: storagePrefs, workspaceId, projectId, tree } = await resolveStorageTarget('scrape');
  const pageTitle = String(scraped.title || title || scraped.url || 'Web Clip').trim().slice(0, 200);
  const sourceUrl = isHttpUrl(scraped.url) ? scraped.url : url;
  const kwList = normalizeKeywords(keywords);
  const scrapeFolderTitle = storagePrefs.scrapeFolderTitle === undefined ? 'Scraped HTML' : String(storagePrefs.scrapeFolderTitle).trim();
  const folderPage = scrapeFolderTitle ? await resolveOrCreateRootPage(tree, projectId, scrapeFolderTitle) : null;
  const created = await api.createPage(projectId, pageTitle, folderPage?.id ?? null);
  let finalHtml = scraped.html;
  let mediaStats = null;
  if (useDownloadMedia) {
    mediaStats = await localizeHtmlMedia(created.id, finalHtml, sourceUrl, onProgress, scraped.mediaUrls, { freshScrape: true });
    finalHtml = mediaStats.html;
  }
  const filename = sanitizeHtmlFileName(pageTitle, sourceUrl);
  const uploaded = await api.uploadHtml(created.id, filename, finalHtml);
  await api.insertHtmlBlock(created.id, uploaded.url, uploaded.name, sourceUrl, '', kwList, pageTitle);
  return {
    workspaceId,
    projectId,
    pageId: created.id,
    folderId: folderPage?.id ?? null,
    folderTitle: scrapeFolderTitle,
    pageTitle,
    keywords: kwList,
    file: uploaded,
    mediaStats,
    cloudUrl: cloudPageUrl(session.serverUrl, workspaceId, created.id),
  };
}
