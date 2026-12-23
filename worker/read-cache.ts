// A cache of what opening a page asks for, in front of D1. One Durable Object holds the answers; any write to D1 raises
// its flag, which drops them all, so D1 is only asked again after something has changed. Off unless CACHE_READS is "1".

import { DurableObject } from 'cloudflare:workers';
import type { User } from './auth.js';
import type { Env } from './env.js';

/** One stored answer. */
export interface Answer {
  body: string;
  headers: [string, string][];
  user: User;
  expires: number;
}

/** A safety net, should a flag ever be missed; an answer is never kept longer than this. */
const MAX_AGE = 10 * 60_000;
const MAX_ENTRIES = 2000;
const MAX_BYTES = 500_000;

export class ReadCache extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS entries (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER NOT NULL)');
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS flag (id INTEGER PRIMARY KEY, version INTEGER NOT NULL)');
    ctx.storage.sql.exec('INSERT OR IGNORE INTO flag (id, version) VALUES (1, 0)');
  }

  private version(): number {
    return this.ctx.storage.sql.exec<{ version: number }>('SELECT version FROM flag WHERE id = 1').one().version;
  }

  /** The stored answer, if any, and the version to hand back to `put` with a fresh one. */
  get(key: string): { version: number; value: string | null } {
    const row = this.ctx.storage.sql.exec<{ value: string }>('SELECT value FROM entries WHERE key = ? AND expires > ?', key, Date.now()).toArray()[0];
    return { version: this.version(), value: row?.value ?? null };
  }

  /** Keeps an answer, unless something was written while it was being read. */
  put(key: string, version: number, value: string, expires: number): void {
    if (version !== this.version()) return;
    const { n } = this.ctx.storage.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM entries').one();
    if (n >= MAX_ENTRIES) this.ctx.storage.sql.exec('DELETE FROM entries');
    this.ctx.storage.sql.exec('INSERT OR REPLACE INTO entries (key, value, expires) VALUES (?, ?, ?)', key, value, expires);
  }

  /** Something changed: everything stored may be out of date. */
  bump(): void {
    this.ctx.storage.sql.exec('UPDATE flag SET version = version + 1 WHERE id = 1');
    this.ctx.storage.sql.exec('DELETE FROM entries');
  }
}

export const cacheOn = (env: Env) => env.CACHE_READS === '1' && !!env.ReadCache;

function cache(env: Env) {
  const ns = env.ReadCache!;
  const hint = env.CACHE_LOCATION as DurableObjectLocationHint | undefined;
  return ns.get(ns.idFromName('reads'), hint ? { locationHint: hint } : undefined);
}

/** Raises the flag. Done even while the cache is off, so that switching it on finds nothing stale. */
export async function raiseFlag(env: Env): Promise<void> {
  if (!env.ReadCache) return;
  try {
    await cache(env).bump();
  } catch {
    try {
      await cache(env).bump();
    } catch (err) {
      console.error('read cache not cleared; answers may be out of date for a few minutes', err);
    }
  }
}

export async function lookUp(env: Env, key: string): Promise<{ version: number; answer: Answer | null } | null> {
  try {
    const { version, value } = await cache(env).get(key);
    return { version, answer: value ? (JSON.parse(value) as Answer) : null };
  } catch (err) {
    console.error('read cache unavailable', err);
    return null;
  }
}

export async function keep(env: Env, key: string, version: number, answer: Omit<Answer, 'expires'>, sessionEnds: number): Promise<void> {
  const expires = Math.min(Date.now() + MAX_AGE, sessionEnds);
  const value = JSON.stringify({ ...answer, expires });
  if (value.length > MAX_BYTES) return;
  await cache(env)
    .put(key, version, value, expires)
    .catch((err) => console.error('read cache not filled', err));
}
