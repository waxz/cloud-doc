import type { Env } from './env.js';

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

function wrapStatement(stmt: D1PreparedStatement): D1PreparedStatement {
  const wrapped: D1PreparedStatement = {
    bind(...values: unknown[]) {
      return wrapStatement(stmt.bind(...values));
    },
    first<T = unknown>(colName?: string) {
      return retryBusy(() => (colName === undefined ? stmt.first<T>() : stmt.first<T>(colName))) as Promise<T | null>;
    },
    run<T = Record<string, unknown>>() {
      return retryBusy(() => stmt.run<T>());
    },
    all<T = Record<string, unknown>>() {
      return retryBusy(() => stmt.all<T>());
    },
    raw: ((options?: { columnNames?: boolean }) =>
      retryBusy(() => (options === undefined ? stmt.raw() : stmt.raw(options as { columnNames: false })))) as D1PreparedStatement['raw'],
  };
  rawStatements.set(wrapped, stmt);
  return wrapped;
}

function wrapSession(session: D1DatabaseSession): D1DatabaseSession {
  return {
    prepare(query: string) {
      return wrapStatement(session.prepare(query));
    },
    batch<T = unknown>(statements: D1PreparedStatement[]) {
      const raw = statements.map((s) => rawStatements.get(s) ?? s);
      return retryBusy(() => session.batch<T>(raw));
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
export function wrapD1(db: D1Database): D1Database {
  const existing = wrappedDbs.get(db);
  if (existing) return existing;
  const wrapped: D1Database = {
    prepare(query: string) {
      return wrapStatement(db.prepare(query));
    },
    batch<T = unknown>(statements: D1PreparedStatement[]) {
      const raw = statements.map((s) => rawStatements.get(s) ?? s);
      return retryBusy(() => db.batch<T>(raw));
    },
    exec(query: string) {
      return retryBusy(() => db.exec(query));
    },
    withSession(constraintOrBookmark?: D1SessionBookmark | D1SessionConstraint) {
      return wrapSession(db.withSession(constraintOrBookmark));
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
  const db = wrapD1(env.DB);
  return db === env.DB ? env : { ...env, DB: db };
}
