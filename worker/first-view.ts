// A page's text for the first paint, when someone signed in opens its address: the Worker sends the app's HTML at once
// (so the browser starts on its styles and scripts) and, as soon as it has checked access and drawn the page, the page
// itself, drawn exactly as the app's reader (client/src/PageReader.tsx) draws it, in the same markup, so the app's own
// styles lay it out the same. The app removes it once its reader shows the page (client/src/firstView.ts); where the
// reader then leaves the page to the editor, so does this, as before. Anything that goes wrong gets the plain app.
import { requirePage } from './access.js';
import { hasSession, type User } from './auth.js';
import type { Env } from './env.js';
import { logError } from './errors.js';
import { drawForReader, markup, type Drawn } from './first-view-draw.js';
import { getCookie, HttpError } from './http.js';
import { exportRoom } from './rooms.js';

/** Set by the app once it has the stylesheets: client/src/lateStyles.ts. */
const STYLES_COOKIE = 'cloud-doc-css';

/** Part of the cache key: change it whenever what `drawForReader` produces changes. */
const VERSION = 5;
/** Bigger pages are left to the app: decoding one could take more CPU time than a free-plan request has. */
const MAX_BYTES = 256 * 1024;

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

/** What goes before the app's root for this page: nothing unless the person may read it. */
async function firstView(req: Request, env: Env, ctx: ExecutionContext, user: User, wid: string, pid: string): Promise<string> {
  try {
    const access = await requirePage(req, env, user, pid, 'viewer');
    if (access.project.workspace_id !== wid) return '';
    const page = await drawn(env, ctx, pid, access.page.updated_at, access.cold);
    if (!page) return '';
    // someone here through a share link isn't told the project (as getPage doesn't)
    return markup(page, access.viaShare ? '' : access.project.name, access.page.updated_at, access.project.style_json, ['editor', 'admin'].includes(access.role));
  } catch (err) {
    // no access, or gone: the app says so in its own words
    if (!(err instanceof HttpError) || err.status >= 500) logError(env, 'request', 'first view', err);
    return '';
  }
}

const PAGE_PATH = /^\/w\/([\w-]+)\/p\/([\w-]+)\/?$/;
/** Asks the Worker for the page's view alone, which Pages (worker/pages-entry.ts) puts into its own copy of the app. */
const FRAGMENT_HEADER = 'x-cloud-doc-first-view';

/**
 * The app's page for a page's address (`/w/:wid/p/:pid`), with the page's text in it for someone signed in.
 * Anything else, and STATIC_PAGES off, is the app's page as it is.
 */
export async function pageAddress(req: Request, env: Env, ctx: ExecutionContext, user: User | null, path: string): Promise<Response> {
  const m = PAGE_PATH.exec(path);
  if (env.STATIC_PAGES !== '1' || !user || !m || req.method !== 'GET') return plainApp(req, env);
  const view = () => firstView(req, env, ctx, user, m[1]!, m[2]!);
  if (req.headers.get(FRAGMENT_HEADER) === '1') {
    return new Response(await view(), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-store', [FRAGMENT_HEADER]: '1' } });
  }
  return appWithView(req, env, ctx, view);
}

/**
 * The same on Cloudflare Pages, whose files are its own build's: its own copy of the app's page, with the view the
 * Worker behind `worker` draws (asked for alone: the Worker's copy of the app may be another build's). Signed out, the
 * app's page as it is; a Worker that doesn't draw views (STATIC_PAGES off, or older) leaves it without one.
 */
export function pageAddressVia(req: Request, env: Env, ctx: ExecutionContext, worker: Fetcher): Promise<Response> {
  if (!PAGE_PATH.test(new URL(req.url).pathname) || req.method !== 'GET' || !hasSession(req)) return env.ASSETS.fetch(req);
  return appWithView(req, env, ctx, async () => {
    const headers = new Headers(req.headers);
    headers.set(FRAGMENT_HEADER, '1');
    const res = await worker.fetch(new Request(req.url, { headers }));
    if (res.ok && res.headers.get(FRAGMENT_HEADER) === '1') return res.text();
    await res.body?.cancel();
    return '';
  });
}

const plainApp = (req: Request, env: Env) => env.ASSETS.fetch(new Request(new URL('/', req.url), { method: req.method, headers: req.headers }));

/** The app's page with `view` (once drawn: the head goes at once) before its root; without, if `view` is empty. */
async function appWithView(req: Request, env: Env, ctx: ExecutionContext, view: () => Promise<string>): Promise<Response> {
  // the app's page for this address (page-shell.html: it paints without waiting for the stylesheets; see pageShell in
  // vite.config.ts), never a "not modified": what follows the head differs from one visit to the next
  let app = await env.ASSETS.fetch(new Request(new URL('/page-shell', req.url)));
  let html = app.ok && app.headers.get('content-type')?.startsWith('text/html') ? await app.text() : '';
  // a browser that already keeps these stylesheets (client/src/lateStyles.ts) gets them from its cache, not inline too
  const version = /<style id="critical-css" data-version="(\w+)">/.exec(html)?.[1];
  if (!html || (version && getCookie(req, STYLES_COOKIE) === version)) {
    app = await env.ASSETS.fetch(new Request(new URL('/', req.url)));
    if (!app.ok) return plainApp(req, env);
    html = await app.text();
  }
  const at = html.indexOf('<div id="root">');
  const boot = /<script src="(\/assets\/boot-[\w-]+\.js)"><\/script>/.exec(html)?.[1];
  if (at < 0 || !boot) return plainApp(req, env);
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
      const drawn = await view().catch(() => '');
      // boot.js, run again after the view, fits it to this browser's settings (theme, reading font, sidebar width)
      await writer.write(encoder.encode((drawn ? `${drawn}<script src="${boot}"></script>` : '') + html.slice(at)));
      await writer.close();
    })().catch(() => writer.abort())
  );
  return new Response(readable, { status: 200, headers });
}
