import { invalidatePlaygroundCache } from './access.js';
import { requireAdmin, type User } from './auth.js';
import type { Env } from './env.js';
import { json } from './http.js';
import { drainStorageTrash, forgetAllStorageDirs } from './storage.js';
import { pruneColdD1 } from './usage.js';

/**
 * Frees what is only kept for speed or until later: this Worker instance's caches, expired rows and queued storage
 * deletions. Pages, files, comments and accounts are never touched, and request-limit counters stay (clearing them
 * would lift the limits).
 */
export async function cleanMemory(env: Env, user: User | null): Promise<Response> {
  requireAdmin(user);
  invalidatePlaygroundCache();
  forgetAllStorageDirs();
  const expiredRows = await pruneColdD1(env);
  await drainStorageTrash(env);
  const left = await env.DB.prepare('SELECT COUNT(*) AS n FROM storage_trash').first<{ n: number }>();
  return json({ expiredRows, queuedDeletes: left?.n ?? 0 });
}
