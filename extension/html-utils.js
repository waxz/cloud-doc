export const HTML_MARK_STYLE = `
mark.cloud-doc-html-mark {
  color: inherit;
  border-radius: 2px;
  cursor: pointer;
  padding: 0 1px;
  transition: box-shadow .12s ease, background-color .12s ease;
}
mark.cloud-doc-html-mark.shape-highlight {
  background: color-mix(in srgb, var(--highlight-color, #facc15) 42%, transparent);
}
mark.cloud-doc-html-mark.shape-highlight:hover {
  background: color-mix(in srgb, var(--highlight-color, #facc15) 58%, transparent);
}
mark.cloud-doc-html-mark.shape-underline {
  background: transparent;
  text-decoration: none;
  border-bottom: 2px solid var(--highlight-color, #facc15);
  border-radius: 0;
}
mark.cloud-doc-html-mark.shape-strike {
  background: transparent;
  text-decoration: line-through 2px var(--highlight-color, #facc15);
}
mark.cloud-doc-html-mark.shape-box {
  background: color-mix(in srgb, var(--highlight-color, #facc15) 12%, transparent);
  outline: 1.5px solid var(--highlight-color, #facc15);
}
mark.cloud-doc-html-mark.is-active {
  box-shadow: 0 0 0 2px var(--highlight-color, #facc15), 0 2px 8px rgba(0, 0, 0, 0.28);
}
`;

export function isHtmlComment(c) {
  return Boolean(c?.quote_pdf_url && !c?.quote_page && c?.quote_start !== null && c?.quote_end !== null);
}

const CSS_URL_RE = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
const URL_ATTRS = ['src', 'href', 'poster', 'data', 'xlink:href', 'action'];
const LAZY_SRC_ATTRS = ['data-src', 'data-original', 'data-lazy-src', 'data-actualsrc', 'data-hi-res-src', 'data-url'];
const PLACEHOLDER_IMG_RE = /\/(?:blank|spacer|pixel|loading|spinner|grey|gray|placeholder)\.(?:gif|png|jpe?g|webp|svg)(?:$|[?#])/i;
const MEDIA_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|svg|bmp|ico|mp4|m4v|webm|ogv|mov|mp3|wav|ogg|oga|m4a|aac|flac)(?:$|[?#])/i;

function isSkippableUrl(val) {
  return !val || /^(?:data:|blob:|mailto:|tel:|#|about:|\/api\/files\/)/i.test(val);
}

function isDangerousUrl(val) {
  return /^(?:javascript|vbscript|data:\s*text\/html):/i.test(val);
}

function isPlaceholderImageSrc(cur) {
  if (!cur) return true;
  if (/^data:image\/(?:gif|svg\+xml)/i.test(cur) && cur.length < 300) return true;
  return PLACEHOLDER_IMG_RE.test(cur);
}

export function resolveUrlAgainstBase(raw, baseUrl) {
  const trimmed = String(raw || '').trim();
  if (!trimmed || isSkippableUrl(trimmed)) return trimmed;
  if (isDangerousUrl(trimmed)) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (trimmed.startsWith('//') && /^https?:/i.test(baseUrl)) {
    try {
      return `${new URL(baseUrl).protocol}${trimmed}`;
    } catch {
      return trimmed;
    }
  }
  if (!baseUrl) return trimmed;
  try {
    return new URL(trimmed, baseUrl).href;
  } catch {
    return trimmed;
  }
}

function mapSrcsetUrls(raw, mapper) {
  if (!raw || /^\s*data:/i.test(raw)) return raw;
  return raw
    .split(',')
    .map((part) => {
      const m = /^(\s*)(\S+)([\s\S]*)$/.exec(part);
      if (!m) return part;
      const [, lead, urlPart, tail] = m;
      const next = mapper(urlPart);
      return `${lead}${next || urlPart}${tail}`;
    })
    .join(',');
}

function mapCssUrls(cssText, mapper) {
  CSS_URL_RE.lastIndex = 0;
  return String(cssText || '').replace(CSS_URL_RE, (whole, quote, inner) => {
    const val = inner.trim();
    if (!val || /^(?:data:|blob:|#)/i.test(val)) return whole;
    const next = mapper(val);
    return next && next !== val ? `url(${quote}${next}${quote})` : whole;
  });
}

export function resolveHtmlBaseUrl(doc, fallbackSourceUrl = '') {
  const baseHref = doc.querySelector('base[href]')?.getAttribute('href')?.trim() || '';
  if (/^https?:\/\//i.test(baseHref)) return baseHref;
  const src = String(fallbackSourceUrl || '').trim();
  return /^https?:\/\//i.test(src) ? src : '';
}

/**
 * Rewrites relative HTML/CSS URLs using `<base href>` or `sourceUrl`, promotes lazy images,
 * sets `target="_blank"` on links, and strips `<base>` so CSP `base-uri 'self'` never blocks URLs.
 */
export function fixHtmlDocumentInPlace(doc, sourceUrl = '', options = {}) {
  const baseUrl = resolveHtmlBaseUrl(doc, sourceUrl);
  const fixLazy = options.fixLazy !== false;
  let fixedCount = 0;

  for (const baseEl of [...doc.querySelectorAll('base')]) {
    baseEl.remove();
    fixedCount++;
  }

  const resolveMapper = (val) => resolveUrlAgainstBase(val, baseUrl);

  for (const el of doc.querySelectorAll('*')) {
    if (fixLazy && (el.tagName === 'IMG' || el.tagName === 'SOURCE' || el.tagName === 'VIDEO' || el.tagName === 'AUDIO')) {
      const curSrc = (el.getAttribute('src') || '').trim();
      if (isPlaceholderImageSrc(curSrc)) {
        for (const lazyAttr of LAZY_SRC_ATTRS) {
          const lazyVal = (el.getAttribute(lazyAttr) || '').trim();
          if (lazyVal && !isDangerousUrl(lazyVal)) {
            const abs = resolveMapper(lazyVal);
            if (abs && abs !== curSrc) {
              el.setAttribute('src', abs);
              fixedCount++;
              break;
            }
          }
        }
      }
      const curSrcset = (el.getAttribute('srcset') || '').trim();
      const lazySrcset = (el.getAttribute('data-srcset') || '').trim();
      if (!curSrcset && lazySrcset) {
        el.setAttribute('srcset', mapSrcsetUrls(lazySrcset, resolveMapper));
        fixedCount++;
      }
    }

    for (const attrName of URL_ATTRS) {
      if (!el.hasAttribute(attrName)) continue;
      const raw = el.getAttribute(attrName) || '';
      const resolved = resolveMapper(raw);
      if (resolved !== raw) {
        if (resolved === '') el.removeAttribute(attrName);
        else el.setAttribute(attrName, resolved);
        fixedCount++;
      }
    }

    if (el.hasAttribute('srcset')) {
      const raw = el.getAttribute('srcset') || '';
      const next = mapSrcsetUrls(raw, resolveMapper);
      if (next !== raw) {
        el.setAttribute('srcset', next);
        fixedCount++;
      }
    }

    if (el.hasAttribute('style')) {
      const rawStyle = el.getAttribute('style') || '';
      const nextStyle = mapCssUrls(rawStyle, resolveMapper);
      if (nextStyle !== rawStyle) {
        el.setAttribute('style', nextStyle);
        fixedCount++;
      }
    }

    if (el.tagName === 'A' && el.hasAttribute('href')) {
      const hrefVal = (el.getAttribute('href') || '').trim();
      if (hrefVal && !hrefVal.startsWith('#') && !el.getAttribute('target')) {
        el.setAttribute('target', '_blank');
        el.setAttribute('rel', 'noopener noreferrer');
      }
    }
  }

  for (const styleEl of doc.querySelectorAll('style')) {
    const rawCss = styleEl.textContent || '';
    const nextCss = mapCssUrls(rawCss, resolveMapper);
    if (nextCss !== rawCss) {
      styleEl.textContent = nextCss;
      fixedCount++;
    }
  }

  return fixedCount;
}

export function fixHtmlBaseAndUrls(rawHtml, sourceUrl = '') {
  const parsed = new DOMParser().parseFromString(String(rawHtml || ''), 'text/html');
  const fixedCount = fixHtmlDocumentInPlace(parsed, sourceUrl, { fixLazy: true });
  return { html: `<!doctype html>\n${parsed.documentElement.outerHTML}`, fixedCount };
}

export function collectHtmlMediaUrls(rawHtml, sourceUrl = '', limit = 100) {
  if (typeof DOMParser === 'undefined') {
    const seen = new Set();
    const baseUrl = resolveUrlAgainstBase(sourceUrl, sourceUrl);
    const addCandidate = (raw) => {
      const clean = resolveUrlAgainstBase(String(raw || '').replace(/&amp;/g, '&').trim(), baseUrl);
      if (!/^https?:\/\//i.test(clean) || seen.has(clean)) return;
      if (seen.size < limit) seen.add(clean);
    };
    const srcAttrRe = /\b(?:src|poster|data-src|data-original)\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
    let m;
    while ((m = srcAttrRe.exec(rawHtml)) !== null) addCandidate(m[1] ?? m[2]);
    const srcsetRe = /\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
    while ((m = srcsetRe.exec(rawHtml)) !== null) {
      mapSrcsetUrls(m[1] ?? m[2], (u) => { addCandidate(u); return u; });
    }
    CSS_URL_RE.lastIndex = 0;
    while ((m = CSS_URL_RE.exec(rawHtml)) !== null) {
      if (MEDIA_EXT_RE.test(m[2] || '')) addCandidate(m[2]);
    }
    return [...seen];
  }
  const parsed = new DOMParser().parseFromString(String(rawHtml || ''), 'text/html');
  fixHtmlDocumentInPlace(parsed, sourceUrl, { fixLazy: true });
  const seen = new Set();
  const addUrl = (candidate) => {
    const clean = String(candidate || '').trim();
    if (!/^https?:\/\//i.test(clean) || seen.has(clean)) return;
    if (seen.size < limit) seen.add(clean);
  };

  for (const el of parsed.querySelectorAll('img, audio, video, source, track')) {
    const src = el.getAttribute('src');
    if (src) addUrl(src);
    const poster = el.getAttribute('poster');
    if (poster) addUrl(poster);
    const srcset = el.getAttribute('srcset');
    if (srcset) mapSrcsetUrls(srcset, (u) => { addUrl(u); return u; });
  }
  for (const el of parsed.querySelectorAll('image')) {
    const href = el.getAttribute('href') || el.getAttribute('xlink:href');
    if (href) addUrl(href);
  }
  for (const el of parsed.querySelectorAll('[style]')) {
    mapCssUrls(el.getAttribute('style') || '', (u) => {
      if (MEDIA_EXT_RE.test(u) || el.tagName === 'DIV' || el.tagName === 'SECTION' || el.tagName === 'SPAN' || el.tagName === 'BODY') {
        addUrl(u);
      }
      return u;
    });
  }
  for (const styleEl of parsed.querySelectorAll('style')) {
    mapCssUrls(styleEl.textContent || '', (u) => {
      if (MEDIA_EXT_RE.test(u)) addUrl(u);
      return u;
    });
  }
  return [...seen];
}

/**
 * The service worker has no DOMParser. Rewrite only whole URLs in the places media is loaded from (tag attributes,
 * url() in styles), so links and visible text are left alone and relative addresses are matched too.
 */
function rewriteTagUrls(rawHtml, urlMap, sourceUrl) {
  const baseUrl = resolveUrlAgainstBase(sourceUrl, sourceUrl);
  let replacedCount = 0;
  const swap = (raw) => {
    const value = String(raw).replace(/&amp;/g, '&').trim();
    const mapped = value && (urlMap.get(value) ?? urlMap.get(resolveUrlAgainstBase(value, baseUrl)));
    if (!mapped) return raw;
    replacedCount++;
    return mapped;
  };
  // Inside a style attribute the quotes of url("…") arrive as &quot;.
  const swapCss = (css) => mapCssUrls(css, (url) => {
    const quote = url.startsWith('&quot;') && url.endsWith('&quot;') ? '&quot;' : '';
    const inner = quote ? url.slice(6, -6) : url;
    const next = swap(inner);
    return next === inner ? url : `${quote}${next}${quote}`;
  });
  const swapAttr = (tag, names, fn) =>
    tag.replace(new RegExp(`(\\s(?:${names})\\s*=\\s*)(?:"([^"]*)"|'([^']*)')`, 'gi'), (whole, lead, dq, sq) =>
      dq !== undefined ? `${lead}"${fn(dq)}"` : `${lead}'${fn(sq)}'`);
  const html = rawHtml.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)|<[a-z](?:"[^"]*"|'[^']*'|[^'">])*>/gi, (whole, open, css, close) => {
    if (open) return `${open}${swapCss(css)}${close}`;
    let tag = swapAttr(whole, 'src|poster|data-src|data-original', swap);
    tag = swapAttr(tag, 'srcset', (value) => mapSrcsetUrls(value, swap));
    tag = swapAttr(tag, 'style', swapCss);
    if (/^<image\b/i.test(tag)) tag = swapAttr(tag, 'href|xlink:href', swap);
    return tag;
  });
  return { html, replacedCount };
}

export function rewriteHtmlResourceUrls(rawHtml, urlMap, sourceUrl = '') {
  if (!urlMap || !urlMap.size) return { html: rawHtml, replacedCount: 0 };
  if (typeof DOMParser === 'undefined') return rewriteTagUrls(String(rawHtml || ''), urlMap, sourceUrl);
  const parsed = new DOMParser().parseFromString(String(rawHtml || ''), 'text/html');
  fixHtmlDocumentInPlace(parsed, sourceUrl, { fixLazy: true });
  let replacedCount = 0;

  const replaceFn = (val) => {
    const mapped = urlMap.get(String(val || '').trim());
    if (mapped) {
      replacedCount++;
      return mapped;
    }
    return val;
  };

  for (const el of parsed.querySelectorAll('*')) {
    for (const attrName of ['src', 'poster', 'href', 'xlink:href']) {
      if (!el.hasAttribute(attrName)) continue;
      if ((attrName === 'href' || attrName === 'xlink:href') && el.tagName.toLowerCase() !== 'image') continue;
      const raw = el.getAttribute(attrName) || '';
      const mapped = urlMap.get(raw.trim());
      if (mapped) {
        el.setAttribute(attrName, mapped);
        replacedCount++;
      }
    }
    if (el.hasAttribute('srcset')) {
      const raw = el.getAttribute('srcset') || '';
      const next = mapSrcsetUrls(raw, replaceFn);
      if (next !== raw) el.setAttribute('srcset', next);
    }
    if (el.hasAttribute('style')) {
      const rawStyle = el.getAttribute('style') || '';
      const nextStyle = mapCssUrls(rawStyle, replaceFn);
      if (nextStyle !== rawStyle) el.setAttribute('style', nextStyle);
    }
  }
  for (const styleEl of parsed.querySelectorAll('style')) {
    const rawCss = styleEl.textContent || '';
    const nextCss = mapCssUrls(rawCss, replaceFn);
    if (nextCss !== rawCss) styleEl.textContent = nextCss;
  }

  return { html: `<!doctype html>\n${parsed.documentElement.outerHTML}`, replacedCount };
}

/** Strips active script vectors from HTML so it can be rendered safely inside a sandboxed viewer iframe. */
export function sanitizeHtmlForViewer(rawHtml, sourceUrl = '') {
  const parsed = new DOMParser().parseFromString(String(rawHtml || ''), 'text/html');
  for (const el of parsed.querySelectorAll('script, iframe, frame, frameset, object, embed, applet, meta[http-equiv="refresh" i], meta[http-equiv="content-security-policy" i]')) {
    el.remove();
  }
  for (const el of parsed.querySelectorAll('*')) {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      const val = attr.value.trim();
      if (name.startsWith('on') || name === 'srcdoc') {
        el.removeAttribute(attr.name);
      } else if ((name === 'href' || name === 'xlink:href' || name === 'src' || name === 'action' || name === 'formaction' || name === 'poster' || name === 'data') && isDangerousUrl(val)) {
        el.removeAttribute(attr.name);
      }
    }
  }
  const head = parsed.head || parsed.documentElement.insertBefore(parsed.createElement('head'), parsed.documentElement.firstChild);
  fixHtmlDocumentInPlace(parsed, sourceUrl, { fixLazy: true });
  const csp = parsed.createElement('meta');
  csp.setAttribute('http-equiv', 'Content-Security-Policy');
  csp.setAttribute('content', "script-src 'none'; object-src 'none'; frame-src 'none';");
  head.insertBefore(csp, head.firstChild);
  const referrer = parsed.createElement('meta');
  referrer.setAttribute('name', 'referrer');
  referrer.setAttribute('content', 'no-referrer');
  head.insertBefore(referrer, csp.nextSibling);
  const markStyle = parsed.createElement('style');
  markStyle.setAttribute('data-cloud-doc-marks', 'true');
  markStyle.textContent = HTML_MARK_STYLE;
  head.appendChild(markStyle);
  return `<!doctype html>\n${parsed.documentElement.outerHTML}`;
}

/** Clones documentElement, restores localized `/api/files/` attributes, and removes viewer-only wrappers before saving HTML. */
export function serializeCleanedHtml(doc) {
  const clone = doc.documentElement.cloneNode(true);
  for (const mark of [...clone.querySelectorAll('mark.cloud-doc-html-mark')]) {
    const parent = mark.parentNode;
    if (!parent) continue;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    parent.removeChild(mark);
    parent.normalize();
  }
  for (const el of [...clone.querySelectorAll('[data-cloud-src], [data-cloud-poster], [data-cloud-srcset], [data-cloud-href]')]) {
    if (el.hasAttribute('data-cloud-src')) {
      el.setAttribute('src', el.getAttribute('data-cloud-src'));
      el.removeAttribute('data-cloud-src');
    }
    if (el.hasAttribute('data-cloud-poster')) {
      el.setAttribute('poster', el.getAttribute('data-cloud-poster'));
      el.removeAttribute('data-cloud-poster');
    }
    if (el.hasAttribute('data-cloud-srcset')) {
      el.setAttribute('srcset', el.getAttribute('data-cloud-srcset'));
      el.removeAttribute('data-cloud-srcset');
    }
    if (el.hasAttribute('data-cloud-href')) {
      el.setAttribute('href', el.getAttribute('data-cloud-href'));
      el.removeAttribute('data-cloud-href');
    }
  }
  for (const el of [...clone.querySelectorAll('meta[http-equiv="Content-Security-Policy"], meta[name="referrer"][content="no-referrer"], style[data-cloud-doc-marks="true"]')]) {
    el.remove();
  }
  return `<!doctype html>\n${clone.outerHTML}`;
}

export function walkHtmlTextNodes(body) {
  const doc = body.ownerDocument;
  const out = [];
  const walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      const tag = parent.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') {
        return NodeFilter.FILTER_REJECT;
      }
      return node.nodeValue ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });
  let cur;
  while ((cur = walker.nextNode())) out.push(cur);
  return out;
}

function pointToHtmlOffset(body, nodes, container, offset) {
  if (container.nodeType === Node.TEXT_NODE) {
    let pos = 0;
    for (const node of nodes) {
      if (node === container) return pos + Math.max(0, Math.min(node.nodeValue?.length ?? 0, offset));
      pos += node.nodeValue?.length ?? 0;
    }
    return pos;
  }
  const pt = body.ownerDocument.createRange();
  pt.setStart(container, offset);
  pt.collapse(true);
  let pos = 0;
  for (const node of nodes) {
    if (pt.comparePoint(node, 0) >= 0) return pos;
    pos += node.nodeValue?.length ?? 0;
  }
  return pos;
}

export function rangeToHtmlOffsets(body, range) {
  const nodes = walkHtmlTextNodes(body);
  if (!nodes.length) return null;
  const start = pointToHtmlOffset(body, nodes, range.startContainer, range.startOffset);
  const end = pointToHtmlOffset(body, nodes, range.endContainer, range.endOffset);
  return end > start ? { start, end } : null;
}

export function clearHtmlMarks(body) {
  for (const mark of [...body.querySelectorAll('mark.cloud-doc-html-mark')]) {
    const parent = mark.parentNode;
    if (!parent) continue;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    parent.removeChild(mark);
    parent.normalize();
  }
}

export function applyHtmlMark(body, start, end, comment, colorMap, isActive = false) {
  const doc = body.ownerDocument;
  const nodes = walkHtmlTextNodes(body);
  const segments = [];
  let pos = 0;
  for (const node of nodes) {
    const len = node.nodeValue?.length ?? 0;
    const segStart = Math.max(pos, start);
    const segEnd = Math.min(pos + len, end);
    if (segEnd > segStart) segments.push({ node, from: segStart - pos, to: segEnd - pos });
    pos += len;
  }
  if (!segments.length) return;
  const shape = comment.quote_shape || 'highlight';
  const color = colorMap[comment.quote_color] || '#facc15';
  for (const seg of segments) {
    let target = seg.node;
    if (seg.to < (target.nodeValue?.length ?? 0)) target.splitText(seg.to);
    if (seg.from > 0) target = target.splitText(seg.from);
    if (!target.nodeValue) continue;
    const mark = doc.createElement('mark');
    mark.className = `cloud-doc-html-mark shape-${shape}${isActive ? ' is-active' : ''}`;
    mark.style.setProperty('--highlight-color', color);
    if (shape === 'highlight') mark.style.background = `${color}66`;
    mark.dataset.threadId = comment.thread_id;
    mark.dataset.commentId = comment.id;
    target.parentNode?.insertBefore(mark, target);
    mark.appendChild(target);
  }
}

export function describeHtmlElement(el) {
  const tag = el.tagName.toLowerCase();
  const idPart = el.id ? `#${el.id}` : '';
  const clsList = typeof el.className === 'string'
    ? el.className.trim().split(/\s+/).filter((c) => c && !c.startsWith('cloud-doc-')).slice(0, 2)
    : [];
  const clsPart = clsList.length ? `.${clsList.join('.')}` : '';
  return `${tag}${idPart}${clsPart}`;
}

export function measureInspectBox(wrap, iframe, el) {
  if (!wrap || !iframe || !el || !el.isConnected) return null;
  const wrapRect = wrap.getBoundingClientRect();
  const iframeRect = iframe.getBoundingClientRect();
  const scaleX = iframe.offsetWidth > 0 ? iframeRect.width / iframe.offsetWidth : 1;
  const scaleY = iframe.offsetHeight > 0 ? iframeRect.height / iframe.offsetHeight : 1;
  const mr = el.getBoundingClientRect();
  if (!mr.width && !mr.height) return null;
  return {
    left: iframeRect.left - wrapRect.left + mr.left * scaleX,
    top: iframeRect.top - wrapRect.top + mr.top * scaleY,
    width: Math.max(4, mr.width * scaleX),
    height: Math.max(4, mr.height * scaleY),
    label: describeHtmlElement(el),
  };
}

/** Extracts a nested heading outline (`h1`..`h6`) from a parsed HTML document. */
export function extractHtmlHeadingOutline(doc) {
  const body = doc?.body;
  if (!body) return [];
  const roots = [];
  const stack = [];
  for (const h of body.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
    const title = (h.textContent || '').replace(/\s+/g, ' ').trim();
    if (!title) continue;
    const level = Number(h.tagName.slice(1)) || 1;
    const node = { title, el: h, level, items: [] };
    while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
    if (stack.length) stack[stack.length - 1].items.push(node);
    else roots.push(node);
    stack.push(node);
  }
  return roots;
}
