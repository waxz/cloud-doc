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
      } else if ((name === 'href' || name === 'xlink:href' || name === 'src' || name === 'action' || name === 'formaction' || name === 'poster' || name === 'data') && /^(?:javascript|vbscript|data:\s*text\/html):/i.test(val)) {
        el.removeAttribute(attr.name);
      }
    }
  }
  const head = parsed.head || parsed.documentElement.insertBefore(parsed.createElement('head'), parsed.documentElement.firstChild);
  let base = head.querySelector('base');
  if (!base) {
    base = parsed.createElement('base');
    if (sourceUrl && /^https?:\/\//i.test(sourceUrl)) base.setAttribute('href', sourceUrl);
    base.setAttribute('target', '_blank');
    head.insertBefore(base, head.firstChild);
  } else if (!base.getAttribute('target')) {
    base.setAttribute('target', '_blank');
  }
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

/** Clones documentElement and removes viewer-only mark wrappers and CSP/style injections before saving HTML. */
export function serializeCleanedHtml(doc) {
  const clone = doc.documentElement.cloneNode(true);
  for (const mark of [...clone.querySelectorAll('mark.cloud-doc-html-mark')]) {
    const parent = mark.parentNode;
    if (!parent) continue;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    parent.removeChild(mark);
    parent.normalize();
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
