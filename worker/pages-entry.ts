import type { Env } from './env.js';
import { pageAddressVia } from './first-view.js';
import worker from './index.js';

export { PageRoom } from './page-room.js';
export { ReadCache } from './read-cache.js';

/** Returns true for paths handled by the Worker rather than static Pages assets. */
function isWorkerRoute(pathname: string): boolean {
  return pathname === '/mcp' || pathname.startsWith('/api/') || pathname.startsWith('/parties/') || pathname.startsWith('/s/') || pathname.startsWith('/w/');
}

/**
 * A share link: the Worker's ready-made page for it, which is self-contained (share-html.ts, under its own
 * `default-src 'none'` policy); where the Worker would answer with the app, this build's app instead, since the
 * Worker's copy of it may be another build's.
 */
async function shareLink(req: Request, env: Env, worker: Fetcher): Promise<Response> {
  const res = await worker.fetch(req);
  const html = res.headers.get('content-type')?.startsWith('text/html');
  if (!html || res.headers.get('content-security-policy')?.startsWith("default-src 'none'")) return res;
  await res.body?.cancel();
  return env.ASSETS.fetch(req);
}

/**
 * Cloudflare Pages Advanced Mode (`_worker.js`) entry script.
 *
 * Routes `/api/*`, `/parties/*`, and `/mcp` to the application Worker handler, answers a page's address (`/w/*`)
 * with this build's app and the page's text from the Worker, and a share link (`/s/*`) with the Worker's ready-made
 * page, and delegates all other requests to `env.ASSETS`
 * (static files and SPA fallback).
 *
 * Cloudflare Pages projects cannot host Durable Object classes directly, so
 * `PageRoom` must be bound to the `cloud-doc` Worker script in Pages settings
 * (or locally via `npm run dev:pages`).
 */
export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(req.url);
    // A page's address: this build's copy of the app's page, with the page's text the Worker draws (see first-view.ts)
    if (pathname.startsWith('/w/') && env.WORKER && env.ASSETS) return pageAddressVia(req, env, ctx, env.WORKER);
    if (pathname.startsWith('/s/') && env.WORKER && env.ASSETS) return shareLink(req, env, env.WORKER);
    if (isWorkerRoute(pathname)) {
      if (env.WORKER) {
        return env.WORKER.fetch(req);
      }
      return worker.fetch(req, env, ctx);
    }
    if (!env.ASSETS) {
      return new Response('ASSETS binding is unavailable', { status: 500 });
    }
    return env.ASSETS.fetch(req);
  },
} satisfies ExportedHandler<Env>;
