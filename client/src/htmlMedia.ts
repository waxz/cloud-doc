const CSS_URL_RE = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi;
const URL_ATTRS = ['src', 'href', 'poster', 'data', 'xlink:href', 'action'] as const;
const LAZY_SRC_ATTRS = ['data-src', 'data-original', 'data-lazy-src', 'data-actualsrc', 'data-hi-res-src', 'data-url'] as const;
const PLACEHOLDER_IMG_RE = /\/(?:blank|spacer|pixel|loading|spinner|grey|gray|placeholder)\.(?:gif|png|jpe?g|webp|svg)(?:$|[?#])/i;
const MEDIA_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|svg|bmp|ico|mp4|m4v|webm|ogv|mov|mp3|wav|ogg|oga|m4a|aac|flac)(?:$|[?#])/i;

function isSkippableUrl(val: string): boolean {
  return !val || /^(?:data:|blob:|mailto:|tel:|#|about:|\/api\/files\/)/i.test(val);
}

function isDangerousUrl(val: string): boolean {
  return /^(?:javascript|vbscript|data:\s*text\/html):/i.test(val);
}

function isPlaceholderImageSrc(cur: string): boolean {
  if (!cur) return true;
  if (/^data:image\/(?:gif|svg\+xml)/i.test(cur) && cur.length < 300) return true;
  return PLACEHOLDER_IMG_RE.test(cur);
}

/** Resolves a potentially relative URL string against an explicit base URL. */
export function resolveUrlAgainstBase(raw: string, baseUrl: string): string {
  const trimmed = raw.trim();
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

function mapSrcsetUrls(raw: string, mapper: (url: string) => string): string {
  if (!raw || /^\s*data:/i.test(raw)) return raw;
  return raw
    .split(',')
    .map((part) => {
      const m = /^(\s*)(\S+)([\s\S]*)$/.exec(part);
      if (!m) return part;
      const [, lead, urlPart, tail] = m;
      const next = mapper(urlPart!);
      return `${lead}${next || urlPart}${tail}`;
    })
    .join(',');
}

function mapCssUrls(cssText: string, mapper: (url: string) => string): string {
  CSS_URL_RE.lastIndex = 0;
  return cssText.replace(CSS_URL_RE, (whole, quote: string, inner: string) => {
    const val = inner.trim();
    if (!val || /^(?:data:|blob:|#)/i.test(val)) return whole;
    const next = mapper(val);
    return next && next !== val ? `url(${quote}${next}${quote})` : whole;
  });
}

/** Finds the effective HTTP(S) base URL from any `<base href>` inside a parsed HTML document or explicit fallback. */
export function resolveHtmlBaseUrl(doc: Document, fallbackSourceUrl = ''): string {
  const baseHref = doc.querySelector('base[href]')?.getAttribute('href')?.trim() ?? '';
  if (/^https?:\/\//i.test(baseHref)) return baseHref;
  if (/^https?:\/\//i.test(fallbackSourceUrl.trim())) return fallbackSourceUrl.trim();
  return '';
}

/**
 * Rewrites relative HTML/CSS URLs using `<base href>` or `sourceUrl`, promotes lazy `data-src`
 * image/media URLs, sets `target="_blank"` on external links, and removes `<base>` elements so
 * CSP `base-uri 'self'` never blocks asset URLs inside sandboxed viewers.
 */
export function fixHtmlDocumentInPlace(doc: Document, sourceUrl = '', options?: { fixLazy?: boolean }): number {
  const baseUrl = resolveHtmlBaseUrl(doc, sourceUrl);
  const fixLazy = options?.fixLazy !== false;
  let fixedCount = 0;

  for (const baseEl of [...doc.querySelectorAll('base')]) {
    baseEl.remove();
    fixedCount++;
  }

  const resolveMapper = (val: string) => resolveUrlAgainstBase(val, baseUrl);

  for (const el of doc.querySelectorAll('*')) {
    if (fixLazy && (el.tagName === 'IMG' || el.tagName === 'SOURCE' || el.tagName === 'VIDEO' || el.tagName === 'AUDIO')) {
      const curSrc = (el.getAttribute('src') ?? '').trim();
      if (isPlaceholderImageSrc(curSrc)) {
        for (const lazyAttr of LAZY_SRC_ATTRS) {
          const lazyVal = (el.getAttribute(lazyAttr) ?? '').trim();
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
      const curSrcset = (el.getAttribute('srcset') ?? '').trim();
      const lazySrcset = (el.getAttribute('data-srcset') ?? '').trim();
      if (!curSrcset && lazySrcset) {
        el.setAttribute('srcset', mapSrcsetUrls(lazySrcset, resolveMapper));
        fixedCount++;
      }
    }

    for (const attrName of URL_ATTRS) {
      if (!el.hasAttribute(attrName)) continue;
      const raw = el.getAttribute(attrName) ?? '';
      const resolved = resolveMapper(raw);
      if (resolved !== raw) {
        if (resolved === '') el.removeAttribute(attrName);
        else el.setAttribute(attrName, resolved);
        fixedCount++;
      }
    }

    if (el.hasAttribute('srcset')) {
      const raw = el.getAttribute('srcset') ?? '';
      const next = mapSrcsetUrls(raw, resolveMapper);
      if (next !== raw) {
        el.setAttribute('srcset', next);
        fixedCount++;
      }
    }

    if (el.hasAttribute('style')) {
      const rawStyle = el.getAttribute('style') ?? '';
      const nextStyle = mapCssUrls(rawStyle, resolveMapper);
      if (nextStyle !== rawStyle) {
        el.setAttribute('style', nextStyle);
        fixedCount++;
      }
    }

    if (el.tagName === 'A' && el.hasAttribute('href')) {
      const hrefVal = (el.getAttribute('href') ?? '').trim();
      if (hrefVal && !hrefVal.startsWith('#') && !el.getAttribute('target')) {
        el.setAttribute('target', '_blank');
        el.setAttribute('rel', 'noopener noreferrer');
      }
    }
  }

  for (const styleEl of doc.querySelectorAll('style')) {
    const rawCss = styleEl.textContent ?? '';
    const nextCss = mapCssUrls(rawCss, resolveMapper);
    if (nextCss !== rawCss) {
      styleEl.textContent = nextCss;
      fixedCount++;
    }
  }

  return fixedCount;
}

/** String-to-string wrapper for `fixHtmlDocumentInPlace`. */
export function fixHtmlBaseAndUrls(rawHtml: string, sourceUrl = ''): { html: string; fixedCount: number } {
  if (typeof DOMParser === 'undefined') return { html: rawHtml, fixedCount: 0 };
  const parsed = new DOMParser().parseFromString(rawHtml, 'text/html');
  const fixedCount = fixHtmlDocumentInPlace(parsed, sourceUrl, { fixLazy: true });
  return { html: `<!doctype html>\n${parsed.documentElement.outerHTML}`, fixedCount };
}

/** Collects deduplicated external HTTP(S) image, audio, and video URLs from HTML. */
export function collectHtmlMediaUrls(rawHtml: string, sourceUrl = '', limit = 100): string[] {
  if (typeof DOMParser === 'undefined') return [];
  const parsed = new DOMParser().parseFromString(rawHtml, 'text/html');
  fixHtmlDocumentInPlace(parsed, sourceUrl, { fixLazy: true });
  const seen = new Set<string>();
  const addUrl = (candidate: string) => {
    const clean = candidate.trim();
    if (!/^https?:\/\//i.test(clean) || seen.has(clean)) return;
    if (seen.size < limit) seen.add(clean);
  };

  for (const el of parsed.querySelectorAll('img, audio, video, source, track')) {
    const src = el.getAttribute('src');
    if (src) addUrl(src);
    const poster = el.getAttribute('poster');
    if (poster) addUrl(poster);
    const srcset = el.getAttribute('srcset');
    if (srcset) {
      mapSrcsetUrls(srcset, (u) => {
        addUrl(u);
        return u;
      });
    }
  }
  for (const el of parsed.querySelectorAll('image')) {
    const href = el.getAttribute('href') || el.getAttribute('xlink:href');
    if (href) addUrl(href);
  }
  for (const el of parsed.querySelectorAll('[style]')) {
    mapCssUrls(el.getAttribute('style') ?? '', (u) => {
      if (MEDIA_EXT_RE.test(u) || el.tagName === 'DIV' || el.tagName === 'SECTION' || el.tagName === 'SPAN' || el.tagName === 'BODY') {
        addUrl(u);
      }
      return u;
    });
  }
  for (const styleEl of parsed.querySelectorAll('style')) {
    mapCssUrls(styleEl.textContent ?? '', (u) => {
      if (MEDIA_EXT_RE.test(u)) addUrl(u);
      return u;
    });
  }
  return [...seen];
}

/** Replaces mapped external media URLs inside HTML attributes, srcsets, and CSS `url(...)`. */
export function rewriteHtmlResourceUrls(
  rawHtml: string,
  urlMap: Map<string, string>,
  sourceUrl = ''
): { html: string; replacedCount: number } {
  if (typeof DOMParser === 'undefined' || !urlMap.size) return { html: rawHtml, replacedCount: 0 };
  const parsed = new DOMParser().parseFromString(rawHtml, 'text/html');
  fixHtmlDocumentInPlace(parsed, sourceUrl, { fixLazy: true });
  let replacedCount = 0;

  const replaceFn = (val: string) => {
    const mapped = urlMap.get(val.trim());
    if (mapped) {
      replacedCount++;
      return mapped;
    }
    return val;
  };

  for (const el of parsed.querySelectorAll('*')) {
    for (const attrName of ['src', 'poster', 'href', 'xlink:href'] as const) {
      if (!el.hasAttribute(attrName)) continue;
      if (attrName === 'href' || attrName === 'xlink:href') {
        if (el.tagName.toLowerCase() !== 'image') continue;
      }
      const raw = el.getAttribute(attrName) ?? '';
      const mapped = urlMap.get(raw.trim());
      if (mapped) {
        el.setAttribute(attrName, mapped);
        replacedCount++;
      }
    }
    if (el.hasAttribute('srcset')) {
      const raw = el.getAttribute('srcset') ?? '';
      const next = mapSrcsetUrls(raw, replaceFn);
      if (next !== raw) el.setAttribute('srcset', next);
    }
    if (el.hasAttribute('style')) {
      const rawStyle = el.getAttribute('style') ?? '';
      const nextStyle = mapCssUrls(rawStyle, replaceFn);
      if (nextStyle !== rawStyle) el.setAttribute('style', nextStyle);
    }
  }
  for (const styleEl of parsed.querySelectorAll('style')) {
    const rawCss = styleEl.textContent ?? '';
    const nextCss = mapCssUrls(rawCss, replaceFn);
    if (nextCss !== rawCss) styleEl.textContent = nextCss;
  }

  return { html: `<!doctype html>\n${parsed.documentElement.outerHTML}`, replacedCount };
}
