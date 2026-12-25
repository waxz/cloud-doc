// A page's text for the first paint, when someone signed in opens its address: the Worker sends the app's HTML at once
// (so the browser starts on its styles and scripts) and, as soon as it has checked access and drawn the page, the page
// itself, drawn exactly as the app's reader (client/src/PageReader.tsx) draws it, in the same markup, so the app's own
// styles lay it out the same. The app removes it once its reader shows the page (client/src/firstView.ts); where the
// reader then leaves the page to the editor, so does this, as before. Anything that goes wrong gets the plain app.
import * as Y from 'yjs';
import { requirePage } from './access.js';
import type { User } from './auth.js';
import type { Env } from './env.js';
import { logError } from './errors.js';
import { HttpError } from './http.js';
import { exportRoom } from './rooms.js';
import { CODE_LANGUAGES, codeColouring, highlightCode, resolveCodeLanguage } from '../client/src/codeHighlight.js';
import { escapeHtml } from './share-html.js';

/** Part of the cache key: change it whenever what `drawForReader` produces changes. */
const VERSION = 4;
/** Bigger pages are left to the app: decoding one could take more CPU time than a free-plan request has. */
const MAX_BYTES = 256 * 1024;

/** A block the reader can't draw: it stops there, and so does this. */
class Unsupported extends Error {}

type Delta = { insert: unknown; attributes?: Record<string, unknown> }[];

interface Drawn {
  title: string;
  icon: string;
  article: boolean;
  words: number;
  html: string;
}

const TAGS: Record<string, string> = { paragraph: 'p', bulletListItem: 'p', numberedListItem: 'p', checkListItem: 'p', quote: 'blockquote' };

// PageReader's `inline`, as HTML: marks it doesn't know (colours, comments) are left out, as there.
function inline(node: Y.XmlElement): string {
  return node
    .toArray()
    .map((child) => {
      if (child instanceof Y.XmlElement) {
        if (child.nodeName === 'hardBreak') return '<br>';
        throw new Unsupported();
      }
      return ((child as Y.XmlText).toDelta() as Delta)
        .map((op) => {
          if (typeof op.insert !== 'string') throw new Unsupported();
          let out = escapeHtml(op.insert);
          let link = '';
          for (const [mark, value] of Object.entries(op.attributes ?? {})) {
            if (mark === 'code') out = `<code>${out}</code>`;
            else if (mark === 'bold') out = `<strong>${out}</strong>`;
            else if (mark === 'italic') out = `<em>${out}</em>`;
            else if (mark === 'underline') out = `<u>${out}</u>`;
            else if (mark === 'strike') out = `<s>${out}</s>`;
            else if (mark === 'link') link = String((value as { href?: unknown })?.href ?? '');
          }
          if (link) out = /^(https?:|mailto:|\/(?!\/))/i.test(link) ? `<a href="${escapeHtml(link)}" rel="noopener noreferrer nofollow">${out}</a>` : `<a>${out}</a>`;
          return `<span>${out}</span>`;
        })
        .join('');
    })
    .join('');
}

const attr = (name: string, value: unknown) => ` ${name}="${escapeHtml(String(value))}"`;

// PageReader's `image`, as HTML, and the settings BlockNote puts on the block (`imageData`).
function image(attrs: Record<string, unknown>): { body: string; data: string } {
  const url = String(attrs.url ?? '');
  if (!url || !/^(https?:\/\/|\/(?!\/)|data:image\/)/i.test(url) || attrs.showPreview === false || attrs.showPreview === 'false') throw new Unsupported();
  const width = Number(attrs.previewWidth) || 0;
  const caption = String(attrs.caption ?? '');
  const wrapper = caption ? 'figure' : 'div';
  const body =
    `<${wrapper} class="bn-file-block-content-wrapper" style="position:relative;width:${width ? `${width}px` : 'fit-content'}">` +
    `<div class="bn-visual-media-wrapper"><img class="bn-visual-media"${attr('src', url)}${attr('alt', attrs.name ?? '')} draggable="false" fetchpriority="low"${width ? attr('width', width) : ''}></div>` +
    (caption ? `<figcaption class="bn-file-caption">${escapeHtml(caption)}</figcaption>` : '') +
    `</${wrapper}>`;
  let data = ' data-file-block=""';
  for (const [key, name] of [['name', 'data-name'], ['url', 'data-url'], ['caption', 'data-caption'], ['previewWidth', 'data-preview-width']]) {
    if (attrs[key!] !== undefined && attrs[key!] !== '' && attrs[key!] !== null) data += attr(name!, attrs[key!]);
  }
  return { body, data };
}

const CELL_MIN_WIDTH = 120;
const plainCell = (cell: Y.XmlElement) => Object.entries(cell.getAttributes()).every(([k, v]) => ['colspan', 'rowspan', 'colwidth'].includes(k) || v === undefined || v === null || v === 'default' || v === 'left');

// PageReader's `table`, as HTML.
function table(content: Y.XmlElement): string {
  const rows = content
    .toArray()
    .map((row) => {
      if (!(row instanceof Y.XmlElement) || row.nodeName !== 'tableRow') throw new Unsupported();
      const cells = row.toArray().map((cell) => {
        if (!(cell instanceof Y.XmlElement) || !['tableCell', 'tableHeader'].includes(cell.nodeName) || !plainCell(cell)) throw new Unsupported();
        const tag = cell.nodeName === 'tableHeader' ? 'th' : 'td';
        const paras = cell.toArray().map((para) => {
          if (!(para instanceof Y.XmlElement) || para.nodeName !== 'tableParagraph') throw new Unsupported();
          return `<p>${inline(para)}</p>`;
        });
        const widths = cell.getAttribute('colwidth') as unknown;
        const span = attr('colspan', Number(cell.getAttribute('colspan')) || 1) + attr('rowspan', Number(cell.getAttribute('rowspan')) || 1);
        return `<${tag}${span}${Array.isArray(widths) ? attr('colwidth', widths.join(',')) : ''}>${paras.join('')}</${tag}>`;
      });
      return `<tr>${cells.join('')}</tr>`;
    })
    .join('');
  const first = content.get(0);
  const columns = first instanceof Y.XmlElement
    ? first.toArray().flatMap((cell) => {
        if (!(cell instanceof Y.XmlElement)) return [];
        const widths = cell.getAttribute('colwidth') as unknown;
        return Array.from({ length: Number(cell.getAttribute('colspan')) || 1 }, (_, j) => (Array.isArray(widths) ? Number(widths[j]) || 0 : 0));
      })
    : [];
  const total = columns.reduce((sum, w) => sum + (w || CELL_MIN_WIDTH), 0);
  const style = `--default-cell-min-width:${CELL_MIN_WIDTH}px;${columns.every(Boolean) ? 'width' : 'min-width'}:${total}px`;
  return (
    `<div class="tableWrapper"><div class="tableWrapper-inner"><table style="${style}"><colgroup>` +
    columns.map((w) => (w ? `<col style="width:${w}px">` : '<col>')).join('') +
    `</colgroup><tbody>${rows}</tbody></table></div><div class="table-widgets-container" style="position:relative"></div></div>`
  );
}

// PageReader's `codeBlock`, as HTML (Copy works once the app has taken over).
function codeBlock(content: Y.XmlElement, attrs: Record<string, unknown>): string {
  const ops = content.toArray().flatMap((c) => (c instanceof Y.XmlText ? (c.toDelta() as Delta) : [null]));
  const plain = ops.every((op) => op && typeof op.insert === 'string' && !op.attributes);
  const stored = attrs.language as string | undefined;
  const colouring = codeColouring(stored);
  let code: string;
  if (!plain || colouring === 'unknown') code = inline(content);
  else {
    const text = ops.map((op) => op!.insert as string).join('');
    code =
      colouring === 'plain'
        ? escapeHtml(text)
        : highlightCode(text, stored!)
            .map((line) =>
              line
                .filter((t) => t.content)
                .map((t) => {
                  const style = Object.entries(t.htmlStyle ?? {}).map(([k, v]) => `${k}: ${v};`).join(' ');
                  return `<span class="shiki"${style ? attr('style', style) : ''}>${escapeHtml(t.content)}</span>`;
                })
                .join(''),
            )
            .join('\n');
    if (/(^|\n)$/.test(text)) code += '<br class="ProseMirror-trailingBreak">';
  }
  const lang = resolveCodeLanguage(stored);
  const options = Object.entries(CODE_LANGUAGES).map(([id, info]) => `<option${attr('value', id)}${id === lang ? ' selected' : ''}>${escapeHtml(info.name)}</option>`).join('');
  const other = lang in CODE_LANGUAGES ? '' : `<option${attr('value', lang)} selected>${escapeHtml(lang)}</option>`;
  return (
    `<div class="code-block-lang-wrap" contenteditable="false"><select class="code-language-select" aria-label="Code language" disabled>${options}${other}</select>` +
    `<button type="button" class="code-copy-btn" aria-label="Copy code">Copy</button></div><pre><code class="bn-inline-content">${code}</code></pre>`
  );
}

// PageReader's `blocks`, as HTML: up to the first block it can't draw, at any depth.
function blocks(group: Y.XmlElement, state: { stopped: boolean }): string {
  let out = '';
  let drawn = 0;
  let number = 0;
  for (const container of group.toArray()) {
    if (state.stopped) break;
    try {
      if (!(container instanceof Y.XmlElement) || container.nodeName !== 'blockContainer') throw new Unsupported();
      const [content, children] = container.toArray() as Y.XmlElement[];
      if (!content) continue;
      const type = content.nodeName;
      const attrs = content.getAttributes() as Record<string, unknown>;
      const id = escapeHtml(String(container.getAttribute('id') ?? drawn));
      number = type === 'numberedListItem' ? (number ? number + 1 : Number(attrs.start) || 1) : 0;
      let body: string;
      let data = '';
      if (type === 'divider') body = '<hr>';
      else if (type === 'image') ({ body, data } = image(attrs));
      else if (type === 'table') body = table(content);
      else if (type === 'codeBlock') {
        body = codeBlock(content, attrs);
        data = attr('data-language', resolveCodeLanguage(attrs.language as string | undefined));
      }
      else {
        const tag = type === 'heading' ? `h${Math.min(6, Number(attrs.level) || 1)}` : TAGS[type];
        if (!tag || (type === 'heading' && attrs.isToggleable)) throw new Unsupported();
        body = `<${tag} class="bn-inline-content">${inline(content)}</${tag}>`;
      }
      const check = type === 'checkListItem' ? `<div><input type="checkbox" disabled${attrs.checked === true || attrs.checked === 'true' ? ' checked' : ''}></div>` : '';
      const align = attrs.textAlignment && attrs.textAlignment !== 'left' ? ` data-text-alignment="${escapeHtml(String(attrs.textAlignment))}"` : '';
      const level = type === 'heading' && attrs.level !== undefined ? ` data-level="${escapeHtml(String(attrs.level))}"` : '';
      const nested = children ? blocks(children, state) : '';
      out +=
        `<div class="bn-block-outer" data-id="${id}"><div class="bn-block" data-id="${id}">` +
        `<div class="bn-block-content" data-content-type="${escapeHtml(type)}"${level}${number ? ` data-index="${number}"` : ''}${align}${data}>${check}${body}</div>` +
        (nested ? `<div class="bn-block-group">${nested}</div>` : '') +
        `</div></div>`;
      drawn++;
    } catch (e) {
      if (!(e instanceof Unsupported)) throw e;
      state.stopped = true;
    }
  }
  return out;
}

/** The page as the reader draws it; null for a page with nothing of its own (a link to another page shows that one). */
export function drawForReader(snapshot: Uint8Array): Drawn | null {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, snapshot);
    const meta = doc.getMap<string>('meta');
    const fragment = doc.getXmlFragment('document-store');
    const root = fragment.get(0);
    const page = {
      title: String(meta.get('title') ?? ''),
      icon: String(meta.get('icon') ?? ''),
      article: meta.get('layout') === 'article',
      // counted as the reader counts
      words: fragment.toString().replace(/<[^>]+>/g, ' ').trim().split(/\s+/).filter(Boolean).length,
      html: root instanceof Y.XmlElement ? blocks(root, { stopped: false }) : '',
    };
    return page.html || page.title ? page : null;
  } finally {
    doc.destroy();
  }
}

/** `drawForReader` of the page as it is, kept for this version of it (on a custom domain; workers.dev has no cache). */
async function drawn(env: Env, ctx: ExecutionContext, id: string, updatedAt: number, cold: Parameters<typeof exportRoom>[2]): Promise<Drawn | null> {
  const key = `https://first-view.cloud-doc.internal/${VERSION}/${id}/${updatedAt}`;
  const cache = (caches as unknown as { default: Cache }).default;
  const hit = await cache.match(key);
  if (hit) return hit.json<Drawn | null>();
  const snapshot = await exportRoom(env, id, cold);
  const page = snapshot.byteLength > MAX_BYTES ? null : drawForReader(snapshot);
  ctx.waitUntil(cache.put(key, new Response(JSON.stringify(page), { headers: { 'content-type': 'application/json', 'cache-control': 'max-age=86400' } })));
  return page;
}

// util.timeAgo, as of now
function ago(ms: number): string {
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(ms).toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

const STYLE_KEYS = ['background', 'margin', 'font'] as const;

function markup(page: Drawn, projectName: string, updatedAt: number, styleJson: string, editor: boolean): string {
  let style: Partial<Record<(typeof STYLE_KEYS)[number], string>> = {};
  try {
    style = JSON.parse(styleJson || '{}') ?? {};
  } catch {
    /* default style */
  }
  const word = (v: unknown) => (typeof v === 'string' && /^[\w-]+$/.test(v) ? v : '');
  const bg = word(style.background) && style.background !== 'default' ? ` ws-bg-${word(style.background)}` : '';
  const margin = word(style.margin) && style.margin !== 'medium' ? ` ws-margin-${word(style.margin)}` : '';
  const font = word(style.font) ? ` ws-font-${word(style.font)}` : '';
  const title = escapeHtml(page.title);
  const meta = [`<time class="page-updated">Updated ${ago(updatedAt)}</time>`];
  if (page.words >= 30) meta.push(`<span aria-hidden="true">·</span><span>${Math.max(1, Math.round(page.words / 220))} min read</span><span aria-hidden="true">·</span><span>${page.words.toLocaleString('en-US')} words</span>`);
  return (
    `<div id="first-view" class="first-view" aria-hidden="true"><div class="first-view-nav"></div>` +
    `<div class="main first-view-main${bg}"><div class="page-opening"><div class="page-reader page-layout${bg}${margin}${font}"><div class="page-main">` +
    `<div class="page-header first-view-header"><span class="crumb crumb-root">${escapeHtml(projectName)}</span><span class="crumb-sep">/</span><span class="crumb current">${title || 'Untitled'}</span></div>` +
    `<div class="page is-reading${page.article ? ' is-article' : ''}">` +
    `<div class="page-bar first-view-bar"><span class="live-pill is-reading"><span class="live-dot"></span><span class="live-pill-text">Reading</span></span><div class="page-bar-tools first-view-tools">${editor ? '<span class="first-view-modes"></span>' : ''}</div></div>` +
    `<div class="title-row">${page.icon ? `<span class="page-icon">${escapeHtml(page.icon)}</span>` : ''}<div class="title">${title}</div></div>` +
    `<div class="page-story-bar"><div class="page-story-meta">${meta.join('')}</div><div class="page-story-actions"><span class="story-bar-btn reader-spacer"></span></div></div>` +
    `<div class="bn-root bn-container bn-mantine"><div class="bn-editor bn-default-styles"><div class="bn-block-group">${page.html}</div></div></div>` +
    `</div></div><div class="right-col"></div></div></div></div></div>`
  );
}

/** What goes before the app's root for this page: nothing unless the person may read it. */
async function firstView(req: Request, env: Env, ctx: ExecutionContext, user: User, wid: string, pid: string): Promise<string> {
  try {
    const access = await requirePage(req, env, user, pid, 'viewer');
    if (access.project.workspace_id !== wid) return '';
    const page = await drawn(env, ctx, pid, access.page.updated_at, access.cold);
    if (!page) return '';
    return markup(page, access.project.name, access.page.updated_at, access.project.style_json, ['editor', 'admin'].includes(access.role));
  } catch (err) {
    // no access, or gone: the app says so in its own words
    if (!(err instanceof HttpError) || err.status >= 500) logError(env, 'request', 'first view', err);
    return '';
  }
}

/**
 * The app's page for a page's address (`/w/:wid/p/:pid`), with the page's text in it for someone signed in.
 * Anything else, and STATIC_PAGES off, is the app's page as it is.
 */
export async function pageAddress(req: Request, env: Env, ctx: ExecutionContext, user: User | null, path: string): Promise<Response> {
  const shell = () => env.ASSETS.fetch(new Request(new URL('/', req.url), { method: req.method, headers: req.headers }));
  const m = /^\/w\/([\w-]+)\/p\/([\w-]+)\/?$/.exec(path);
  if (env.STATIC_PAGES !== '1' || !user || !m || req.method !== 'GET') return shell();
  // the app's page as it is, never a "not modified": what follows the head differs from one visit to the next
  const app = await env.ASSETS.fetch(new Request(new URL('/', req.url)));
  if (!app.ok) return shell();
  const html = await app.text();
  const at = html.indexOf('<div id="root">');
  const boot = /<script src="(\/assets\/boot-[\w-]+\.js)"><\/script>/.exec(html)?.[1];
  if (at < 0 || !boot) return shell();
  const headers = new Headers(app.headers);
  // it holds the page's text: for this person only, asked for again every time
  headers.set('cache-control', 'private, no-store');
  for (const h of ['content-length', 'etag', 'last-modified']) headers.delete(h);
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  const encoder = new TextEncoder();
  // the head right away, so the browser starts on the styles and scripts while the page is looked up
  void writer.write(encoder.encode(html.slice(0, at)));
  ctx.waitUntil(
    (async () => {
      const view = await firstView(req, env, ctx, user, m[1]!, m[2]!);
      // boot.js, run again after the view, fits it to this browser's settings (theme, reading font, sidebar width)
      await writer.write(encoder.encode((view ? `${view}<script src="${boot}"></script>` : '') + html.slice(at)));
      await writer.close();
    })().catch(() => writer.abort())
  );
  return new Response(readable, { status: 200, headers });
}
