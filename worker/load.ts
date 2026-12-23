// What a page needs, read from D1 in one round trip. A request's queries go in one batch, and when the asker is not
// yet known the session lookup travels in the same batch: each query finds the user from the session token itself.
// Nothing may be returned to the caller before it has been checked against what came back.

import { primeSettings } from './access.js';
import { avatarUrl, requireUser, type User } from './auth.js';
import type { Env } from './env.js';
import { primeRateLimits } from './ratelimit.js';

/** A query with its own values numbered ?1, ?2…; `$me` stands for the asker's user id. */
export type Query = [sql: string, ...values: unknown[]];

export class Caller {
  /** `session` is the hash of a session token still to be looked up; `user` is then filled in by `load`. */
  /** The session this request came with, kept after it has been looked up. */
  readonly tried: string;
  /** When the session looked up runs out. */
  sessionEnds = 0;
  constructor(
    public user: User | null,
    public session: string | null = null
  ) {
    this.tried = session ?? '';
  }
}

/** Turns away someone who sent no session at all, without reading anything. */
export function mustSignIn(caller: Caller): void {
  if (!caller.session) requireUser(caller.user);
}

const SESSION_USER = `FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?A AND s.expires_at > ?B AND u.disabled = 0`;

export function statement(env: Env, caller: Caller, [sql, ...values]: Query): D1PreparedStatement {
  if (!sql.includes('$me')) return env.DB.prepare(sql).bind(...values);
  const a = `?${values.length + 1}`;
  if (!caller.session) return env.DB.prepare(sql.replaceAll('$me', a)).bind(...values, caller.user?.id ?? '');
  const me = `(SELECT u.id ${SESSION_USER.replace('?A', a).replace('?B', `?${values.length + 2}`)})`;
  return env.DB.prepare(sql.replaceAll('$me', me)).bind(...values, caller.session, Date.now());
}

/** The instance settings these requests look at, read along with everything else. */
const SETTINGS = ['playground_workspace', 'rate_per_minute', 'rate_per_hour'];

export async function load(env: Env, caller: Caller, queries: Query[]): Promise<unknown[][]> {
  const statements = queries.map((q) => statement(env, caller, q));
  statements.push(env.DB.prepare(`SELECT key, value FROM app_settings WHERE key IN (${SETTINGS.map((k) => `'${k}'`).join(', ')})`));
  if (caller.session) {
    statements.push(
      env.DB.prepare(`SELECT u.id, u.email, u.name, u.role, u.avatar_at, s.expires_at ${SESSION_USER.replace('?A', '?1').replace('?B', '?2')}`).bind(caller.session, Date.now())
    );
  }
  const results = (await env.DB.batch(statements)).map((r) => r.results as unknown[]);
  if (caller.session) {
    const row = (results.pop() as { id: string; email: string; name: string; role: User['role']; avatar_at: number; expires_at: number }[])[0];
    caller.sessionEnds = row?.expires_at ?? 0;
    caller.user = row ? { id: row.id, email: row.email, name: row.name, role: row.role, avatar: avatarUrl(row.id, row.avatar_at) } : null;
    caller.session = null;
  }
  const settings = new Map((results.pop() as { key: string; value: string }[]).map((s) => [s.key, s.value]));
  primeSettings(settings);
  primeRateLimits(settings);
  return results;
}
