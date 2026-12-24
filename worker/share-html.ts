// A share link for someone who isn't signed in, as finished HTML: no app, no editor, no script. Who may see what is
// decided on every request by the same code the app's own calls use; only the drawn body of a page is kept, per version
// of the page. Whatever can't be drawn faithfully here is left to the app, which is what `/s/…` served before.
import * as Y from 'yjs';
import { requirePage, SHARE_COOKIE } from './access.js';
import type { Env } from './env.js';
import { sessionHash } from './auth.js';
import { cookie, HttpError } from './http.js';
import { logError } from './errors.js';
import { sharedPages, type SharedTree } from './pages.js';
import { exportRoom } from './rooms.js';

/** Part of the cache key: change it whenever what `drawDocument` produces changes. */
const VERSION = 1;

class Unsupported extends Error {}

type Delta = { insert: unknown; attributes?: Record<string, unknown> }[];

export const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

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
          if (typeof op.insert !== 'string' || op.insert.includes('[./')) throw new Unsupported(); // embeds, citations
          let out = escapeHtml(op.insert);
          let link = '';
          for (const [mark, value] of Object.entries(op.attributes ?? {})) {
            if (mark === 'code') out = `<code>${out}</code>`;
            else if (mark === 'bold') out = `<strong>${out}</strong>`;
            else if (mark === 'italic') out = `<em>${out}</em>`;
            else if (mark === 'underline') out = `<u>${out}</u>`;
            else if (mark === 'strike') out = `<s>${out}</s>`;
            else if (mark === 'link') link = String((value as { href?: unknown })?.href ?? '');
            else throw new Unsupported(); // colours, comment marks and anything newer
          }
          // only addresses that can't run anything; anything else stays plain text
          return /^(https?:|mailto:|\/(?!\/))/i.test(link) ? `<a href="${escapeHtml(link)}" rel="noopener noreferrer nofollow">${out}</a>` : out;
        })
        .join('');
    })
    .join('');
}

const coloured = (attrs: Record<string, unknown>) => ['textColor', 'backgroundColor'].some((k) => attrs[k] && attrs[k] !== 'default');
const LISTS: Record<string, 'ul' | 'ol'> = { bulletListItem: 'ul', numberedListItem: 'ol', checkListItem: 'ul' };

function blocks(group: Y.XmlElement): string {
  let out = '';
  let list = '';
  const closeList = () => {
    if (list) out += `</${list.split(' ')[0]}>`;
    list = '';
  };
  for (const container of group.toArray()) {
    if (!(container instanceof Y.XmlElement) || container.nodeName !== 'blockContainer') throw new Unsupported();
    const [content, children] = container.toArray() as Y.XmlElement[];
    if (!content) continue;
    const type = content.nodeName;
    const attrs = content.getAttributes() as Record<string, unknown>;
    if (coloured(attrs) || coloured(container.getAttributes())) throw new Unsupported();
    const align = ['center', 'right', 'justify'].includes(String(attrs.textAlignment)) ? ` style="text-align:${String(attrs.textAlignment)}"` : '';
    const nested = children ? blocks(children) : '';
    const tag = LISTS[type];
    if (tag) {
      const kind = type === 'checkListItem' ? 'ul class="checks"' : tag;
      if (list !== kind) {
        closeList();
        const start = Math.floor(Number(attrs.start));
        out += type === 'numberedListItem' && start > 1 ? `<ol start="${start}">` : `<${kind}>`;
        list = kind;
      }
      const box = type === 'checkListItem' ? `<input type="checkbox" disabled${attrs.checked === true || attrs.checked === 'true' ? ' checked' : ''}> ` : '';
      out += `<li${align}>${box}${inline(content)}${nested}</li>`;
      continue;
    }
    closeList();
    let body: string;
    if (type === 'divider') body = '<hr>';
    else if (type === 'codeBlock') body = `<pre><code>${inline(content)}</code></pre>`;
    else if (type === 'paragraph') body = `<p${align}>${inline(content) || '<br>'}</p>`;
    else if (type === 'quote') body = `<blockquote${align}>${inline(content)}</blockquote>`;
    else if (type === 'heading' && !attrs.isToggleable) {
      // the page's title is the only h1
      const level = Math.min(6, (Math.floor(Number(attrs.level)) || 1) + 1);
      body = `<h${level}${align}>${inline(content)}</h${level}>`;
    } else throw new Unsupported();
    out += body + (nested ? `<div class="nested">${nested}</div>` : '');
  }
  closeList();
  return out;
}

export interface DrawnDocument {
  title: string;
  icon: string;
  article: boolean;
  html: string;
}

/** The document as HTML, or null when some of it can't be shown here. */
export function drawDocument(snapshot: Uint8Array): DrawnDocument | null {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, snapshot);
    const meta = doc.getMap<string>('meta');
    // blocks arranged side by side
    if (doc.getMap('layouts').size) return null;
    const root = doc.getXmlFragment('document-store').get(0);
    return {
      title: String(meta.get('title') ?? ''),
      icon: String(meta.get('icon') ?? ''),
      article: meta.get('layout') === 'article',
      html: root instanceof Y.XmlElement ? blocks(root) : '',
    };
  } catch (e) {
    if (e instanceof Unsupported) return null;
    throw e;
  } finally {
    doc.destroy();
  }
}

/** `drawDocument` of the page as it is, kept for this version of it (on a custom domain; workers.dev has no cache). */
async function drawnPage(env: Env, ctx: ExecutionContext, id: string, updatedAt: number, cold: Parameters<typeof exportRoom>[2]) {
  const key = `https://share-html.cloud-doc.internal/${VERSION}/${id}/${updatedAt}`;
  const cache = (caches as unknown as { default: Cache }).default;
  const hit = await cache.match(key);
  if (hit) return { drawn: await hit.json<DrawnDocument | null>(), cached: true };
  const drawn = drawDocument(await exportRoom(env, id, cold));
  ctx.waitUntil(cache.put(key, new Response(JSON.stringify(drawn), { headers: { 'content-type': 'application/json', 'cache-control': 'max-age=86400' } })));
  return { drawn, cached: false };
}

const CSS = `
:root{color-scheme:light dark;--bg:#fff;--fg:#1f2328;--muted:#656d76;--line:#e5e7eb;--side:#f7f8fa;--accent:#4f46e5}
@media (prefers-color-scheme:dark){:root{--bg:#0f1218;--fg:#e6e8eb;--muted:#9aa4b2;--line:#252b36;--side:#141820;--accent:#a5b4fc}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.65 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
a{color:var(--accent)}
.layout{display:flex;min-height:100vh}
nav{flex:0 0 260px;border-right:1px solid var(--line);background:var(--side);padding:20px 12px;font-size:14px;overflow:auto}
nav h2{margin:12px 8px 4px;font-size:11px;letter-spacing:.04em;text-transform:uppercase;color:var(--muted)}
nav ul{list-style:none;margin:0;padding:0}nav ul ul{padding-left:14px}
nav a{display:block;padding:4px 8px;border-radius:6px;color:inherit;text-decoration:none;overflow-wrap:anywhere}
nav a[aria-current]{background:var(--line);font-weight:600}
main{flex:1;min-width:0;padding:40px 24px 96px}
article{max-width:720px;margin:0 auto;overflow-wrap:break-word}
article.serif{font-family:Charter,Georgia,"Times New Roman",serif;font-size:18px}
h1{font-size:2.1em;line-height:1.2;margin:0 0 4px}h2,h3,h4{line-height:1.3;margin:1.4em 0 .4em}
p{margin:.35em 0}.meta{color:var(--muted);font-size:13px;margin:0 0 28px}
blockquote{margin:.6em 0;padding-left:14px;border-left:3px solid var(--line);color:var(--muted)}
pre{background:var(--side);border:1px solid var(--line);border-radius:8px;padding:12px;overflow:auto;font-size:13.5px}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.92em}
hr{border:0;border-top:1px solid var(--line);margin:1.4em 0}
.nested{margin-left:1.5em}ul.checks{list-style:none;padding-left:.4em}
.join{max-width:720px;margin:0 auto 24px;font-size:14px;color:var(--muted)}
@media (max-width:48em){.layout{display:block}nav{border-right:0;border-bottom:1px solid var(--line);max-height:40vh}main{padding:24px 16px 72px}}
`;

function navigation(share: SharedTree, token: string, current: string): string {
  if (share.pages.length < 2) return '';
  const visible = new Set(share.pages.map((p) => p.id));
  const branch = (pages: SharedTree['pages'], parent: string | null, depth: number): string => {
    const here = pages.filter((p) => (parent === null ? !p.parent_id || !visible.has(p.parent_id) : p.parent_id === parent));
    if (!here.length || depth > 32) return '';
    const items = here.map(
      (p) =>
        `<li><a href="/s/${token}/${escapeHtml(p.id)}"${p.id === current ? ' aria-current="page"' : ''}>${escapeHtml(`${p.icon ? `${p.icon} ` : ''}${p.title || 'Untitled'}`)}</a>${branch(pages, p.id, depth + 1)}</li>`
    );
    return `<ul>${items.join('')}</ul>`;
  };
  const body =
    share.scopeType === 'workspace'
      ? share.projects
          .map((project) => {
            const pages = share.pages.filter((p) => p.project_id === project.id);
            return pages.length ? `<h2>${escapeHtml(project.name)}</h2>${branch(pages, null, 0)}` : '';
          })
          .join('')
      : `<h2>${escapeHtml(share.scopeName)}</h2>${branch(share.pages, null, 0)}`;
  return `<nav aria-label="Pages">${body}</nav>`;
}

function document_(share: SharedTree, token: string, pageId: string, page: DrawnDocument, updatedAt: number): string {
  const title = page.title || 'Untitled';
  const day = new Date(updatedAt).toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
  const join = share.hasInteractiveRole
    ? `<p class="join">This link lets you take part. <a href="/s/${token}/${escapeHtml(pageId)}?app=1">Open in the app and sign in</a></p>`
    : '';
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${escapeHtml(title)} · Cloud Doc</title><link rel="icon" href="data:,"><style>${CSS}</style></head>
<body><div class="layout">${navigation(share, token, pageId)}<main>${join}<article${page.article ? ' class="serif"' : ''}>
<h1>${page.icon ? `${escapeHtml(page.icon)} ` : ''}${escapeHtml(title)}</h1><p class="meta">Updated ${day}</p>
${page.html}
</article></main></div></body></html>`;
}

/** The app's own page, which is what every address outside the API serves. */
export const appShell = (req: Request, env: Env) => env.ASSETS.fetch(new Request(new URL('/', req.url), { method: req.method, headers: req.headers }));

export async function sharePage(req: Request, env: Env, ctx: ExecutionContext, token: string, wanted?: string): Promise<Response> {
  // Signed-in people get the app (they may comment or edit), as does anyone who asks for it with ?app.
  if (env.STATIC_SHARES !== '1' || new URL(req.url).searchParams.has('app') || (await sessionHash(req))) return appShell(req, env);
  const started = Date.now();
  try {
    const share = await sharedPages(env, null, token);
    const id = wanted ?? share.rootPageId;
    const listed = share.pages.find((p) => p.id === id);
    // a linked page shows another page's content: the app knows how
    if (!id || !listed || listed.link_page_id) return appShell(req, env);
    // the check the app's own request for this page would get, as a visitor holding this link
    const access = await requirePage(new Request(req.url, { headers: { cookie: `${SHARE_COOKIE}=${token}` } }), env, null, id, 'viewer');
    const { drawn, cached } = await drawnPage(env, ctx, id, access.page.updated_at, access.cold);
    if (!drawn) return appShell(req, env);
    const maxAge = share.expiresAt ? Math.floor((share.expiresAt - Date.now()) / 1000) : 30 * 86_400;
    return new Response(document_(share, token, id, drawn, access.page.updated_at), {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        // asked for again every time, so a removed link stops working at once
        'cache-control': 'private, no-store',
        'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        'referrer-policy': 'no-referrer',
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        // the app, should it be opened from here, needs the link's cookie as it would have got it itself
        'set-cookie': cookie(SHARE_COOKIE, token, maxAge),
        'server-timing': `share;desc=${cached ? 'cached' : 'drawn'};dur=${Date.now() - started}`,
      },
    });
  } catch (err) {
    // Expired, removed, private, or something went wrong: the app says so in its own words.
    if (!(err instanceof HttpError) || err.status >= 500) logError(env, 'request', 'shared page', err);
    return appShell(req, env);
  }
}
