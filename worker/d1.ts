import type { Env } from './env.js';
import { raiseFlag } from './read-cache.js';

const BUSY_DELAYS_MS = [15, 35, 75, 150, 300];

function isSqliteBusy(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err ?? '');
  return /SQLITE_BUSY|database is locked/i.test(msg);
}

async function retryBusy<T>(fn: () => Promise<T>): Promise<T> {
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (!isSqliteBusy(err) || attempt >= BUSY_DELAYS_MS.length) throw err;
      const base = BUSY_DELAYS_MS[attempt++]!;
      const jitter = Math.floor(Math.random() * 15);
      await new Promise((resolve) => setTimeout(resolve, base + jitter));
    }
  }
}

const rawStatements = new WeakMap<object, D1PreparedStatement>();
const wrappedDbs = new WeakMap<D1Database, D1Database>();

/** Tables that nothing cached is read from, so writing them leaves the cache alone. */
const UNCACHED = new Set(['usage_hourly', 'error_log', 'login_failures', 'storage_trash', 'mcp_tokens', 'pages_fts']);

export function changesCachedData(sql: string): boolean {
  const m = /\b(INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE|DELETE\s+FROM)\s+(\w+)/i.exec(sql);
  if (!m) return false;
  const table = m[2]!.toLowerCase();
  // signing in adds a session without changing anyone else's; signing out removes one, which must be noticed
  return !UNCACHED.has(table) && !(table === 'sessions' && /^INSERT/i.test(m[1]!));
}

type OnWrite = () => Promise<void>;
const writes = new WeakMap<object, boolean>();

function wrapStatement(stmt: D1PreparedStatement, write: boolean, onWrite: OnWrite): D1PreparedStatement {
  // The flag is raised once the write is in, and before whoever asked for it is answered.
  const run = async <R>(fn: () => Promise<R>): Promise<R> => {
    const result = await retryBusy(fn);
    if (write) await onWrite();
    return result;
  };
  const wrapped: D1PreparedStatement = {
    bind(...values: unknown[]) {
      return wrapStatement(stmt.bind(...values), write, onWrite);
    },
    first<T = unknown>(colName?: string) {
      return run(() => (colName === undefined ? stmt.first<T>() : stmt.first<T>(colName))) as Promise<T | null>;
    },
    run<T = Record<string, unknown>>() {
      return run(() => stmt.run<T>());
    },
    all<T = Record<string, unknown>>() {
      return run(() => stmt.all<T>());
    },
    raw: ((options?: { columnNames?: boolean }) =>
      run(() => (options === undefined ? stmt.raw() : stmt.raw(options as { columnNames: false })))) as D1PreparedStatement['raw'],
  };
  rawStatements.set(wrapped, stmt);
  writes.set(wrapped, write);
  return wrapped;
}

async function runBatch<T>(db: Pick<D1Database, 'batch'>, statements: D1PreparedStatement[], onWrite: OnWrite): Promise<D1Result<T>[]> {
  const raw = statements.map((s) => rawStatements.get(s) ?? s);
  const result = await retryBusy(() => db.batch<T>(raw));
  if (statements.some((s) => writes.get(s))) await onWrite();
  return result;
}

function wrapSession(session: D1DatabaseSession, onWrite: OnWrite): D1DatabaseSession {
  return {
    prepare(query: string) {
      return wrapStatement(session.prepare(query), changesCachedData(query), onWrite);
    },
    batch<T = unknown>(statements: D1PreparedStatement[]) {
      return runBatch<T>(session, statements, onWrite);
    },
    getBookmark() {
      return session.getBookmark();
    },
  };
}

/**
 * Wraps a D1Database binding with short backoff retries for transient `SQLITE_BUSY`
 * errors when multiple local Wrangler processes share `.wrangler/state`.
 */
export function wrapD1(db: D1Database, onWrite: OnWrite = async () => {}): D1Database {
  const existing = wrappedDbs.get(db);
  if (existing) return existing;
  const wrapped: D1Database = {
    prepare(query: string) {
      return wrapStatement(db.prepare(query), changesCachedData(query), onWrite);
    },
    batch<T = unknown>(statements: D1PreparedStatement[]) {
      return runBatch<T>(db, statements, onWrite);
    },
    exec(query: string) {
      return retryBusy(() => db.exec(query)).then(async (result) => {
        await onWrite();
        return result;
      });
    },
    withSession(constraintOrBookmark?: D1SessionBookmark | D1SessionConstraint) {
      return wrapSession(db.withSession(constraintOrBookmark), onWrite);
    },
    dump() {
      return retryBusy(() => db.dump());
    },
  };
  wrappedDbs.set(db, wrapped);
  wrappedDbs.set(wrapped, wrapped);
  return wrapped;
}

/** Returns an Env shallow clone whose `DB` binding retries transient SQLITE_BUSY locks. */
export function withD1RetryEnv(env: Env): Env {
  if (!env?.DB) return env;
  const db = wrapD1(env.DB, () => raiseFlag(env));
  return db === env.DB ? env : { ...env, DB: db };
}
