import { waitUntil } from 'cloudflare:workers';
import { requireAdmin, type User } from './auth.js';
import type { Env } from './env.js';
import { json, noContent, sha256Hex } from './http.js';

const KEEP = 200;
const PER_MINUTE = 20; // per isolate: a failure in a loop must not use up the day's database writes
let windowStart = 0;
let written = 0;

/** Keeps addresses' logins, query strings and the secrets that ride in paths out of the log. */
function redact(text: string): string {
  return text
    .replace(/(https?:\/\/)[^\s/@]+@/gi, '$1')
    .replace(/\?[^\s"')]+/g, '?…')
    .replace(/\/(share|shares|register|recover|links)\/[^/\s?]+/g, '/$1/:token')
    .slice(0, 500);
}

/**
 * Writes a failure to the console and to the log admins see in the app. Never throws, and does not hold up the caller.
 * `context` says what was being done ("GET /api/pages/…", "storage mirror").
 */
export function logError(env: Env, source: 'request' | 'storage' | 'sync', context: string, error: unknown): void {
  console.error(context, error);
  const now = Date.now();
  if (now - windowStart >= 60_000) {
    windowStart = now;
    written = 0;
  }
  if (!env.DB || written >= PER_MINUTE) return;
  written++;
  const message = redact(error instanceof Error ? `${error.name}: ${error.message}` : String(error));
  const where = redact(context);
  const write = async () => {
    const id = (await sha256Hex(`${source}\n${where}\n${message}`)).slice(0, 32);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO error_log (id, source, message, context, first_at, at) VALUES (?1, ?2, ?3, ?4, ?5, ?5)
         ON CONFLICT (id) DO UPDATE SET count = count + 1, at = excluded.at`
      ).bind(id, source, message, where, now),
      env.DB.prepare('DELETE FROM error_log WHERE id IN (SELECT id FROM error_log ORDER BY at DESC LIMIT -1 OFFSET ?)').bind(KEEP),
    ]);
  };
  waitUntil(write().catch((err) => console.error('could not record an error', err)));
}

export async function listErrors(env: Env, user: User | null): Promise<Response> {
  requireAdmin(user);
  const { results } = await env.DB.prepare('SELECT id, source, message, context, count, first_at, at FROM error_log ORDER BY at DESC LIMIT ?')
    .bind(KEEP)
    .all();
  return json(results);
}

export async function clearErrors(env: Env, user: User | null): Promise<Response> {
  requireAdmin(user);
  await env.DB.prepare('DELETE FROM error_log').run();
  return noContent();
}
