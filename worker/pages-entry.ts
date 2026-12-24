import type { Env } from './env.js';
import worker from './index.js';

export { PageRoom } from './page-room.js';
export { ReadCache } from './read-cache.js';

/** Returns true for paths handled by the Worker rather than static Pages assets. */
function isWorkerRoute(pathname: string): boolean {
  return pathname === '/mcp' || pathname.startsWith('/api/') || pathname.startsWith('/parties/') || pathname.startsWith('/s/');
}

/**
 * Cloudflare Pages Advanced Mode (`_worker.js`) entry script.
 *
 * Routes `/api/*`, `/parties/*`, and `/mcp` to the application Worker handler
 * and delegates all other requests to `env.ASSETS` (static files and SPA fallback).
 *
 * Cloudflare Pages projects cannot host Durable Object classes directly, so
 * `PageRoom` must be bound to the `cloud-doc` Worker script in Pages settings
 * (or locally via `npm run dev:pages`).
 */
export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { pathname } = new URL(req.url);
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
