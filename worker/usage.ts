import { requireAdmin, type User } from './auth.js';
import type { Env } from './env.js';
import { json, readJson } from './http.js';
import { room } from './rooms.js';
import { sharedUsageMap } from './storage.js';

/**
 * Request counting, DO/D1 footprint telemetry, and cold storage maintenance for the admin's statistics panel.
 *
 * Writing a row per request would double the D1 writes (the free plan allows 100k a
 * day), so counts are gathered in memory per isolate and written in one batch at most
 * every FLUSH_MS, riding on a request that is happening anyway.
 */
const FLUSH_MS = 60_000;
const KEEP_HOURS = 24 * 31;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const OFFLOAD_BATCH = 15;

interface Bucket {
  requests: number;
  errors: number;
  bytesIn: number;
  bytesOut: number;
}

const pending = new Map<string, Bucket>(); // `${userId}|${hour}`
let lastFlush = 0;

export function recordUsage(user: User | null, req: Request, res: Response): void {
  if (!user) return;
  const hour = Math.floor(Date.now() / HOUR);
  const key = `${user.id}|${hour}`;
  const bucket = pending.get(key) ?? { requests: 0, errors: 0, bytesIn: 0, bytesOut: 0 };
  bucket.requests++;
  if (res.status >= 400) bucket.errors++;
  bucket.bytesIn += Number(req.headers.get('content-length')) || 0;
  bucket.bytesOut += Number(res.headers.get('content-length')) || 0;
  pending.set(key, bucket);
}

/** Prepared cleanup statements for expired/cold ephemeral D1 rows. */
function pruneColdD1Statements(env: Env, now: number): D1PreparedStatement[] {
  const monthAgo = now - 30 * DAY;
  return [
    env.DB.prepare('DELETE FROM usage_hourly WHERE hour < ?').bind(Math.floor(now / HOUR) - KEEP_HOURS),
    env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(now),
    env.DB.prepare('DELETE FROM login_failures WHERE window_start < ?').bind(now - 15 * 60_000),
    env.DB.prepare('DELETE FROM notifications WHERE read_at IS NOT NULL AND read_at < ?').bind(monthAgo),
    env.DB.prepare('DELETE FROM registration_links WHERE (used_at IS NOT NULL AND used_at < ?) OR (expires_at IS NOT NULL AND expires_at < ?)').bind(monthAgo, monthAgo),
    env.DB.prepare('DELETE FROM password_recovery_links WHERE (used_at IS NOT NULL AND used_at < ?) OR expires_at < ?').bind(monthAgo, monthAgo),
  ];
}

/** Removes expired sessions, links, old notices and figures now, and says how many rows went. */
export async function pruneColdD1(env: Env): Promise<number> {
  const results = await env.DB.batch(pruneColdD1Statements(env, Date.now()));
  return results.reduce((n, r) => n + (r.meta?.changes ?? 0), 0);
}

/** Writes the gathered counts if it's been a while. Call with ctx.waitUntil. */
export async function flushUsage(env: Env, force = false): Promise<void> {
  if (!pending.size || (!force && Date.now() - lastFlush < FLUSH_MS)) return;
  lastFlush = Date.now();
  const rows = [...pending];
  pending.clear();
  try {
    const stmt = env.DB.prepare(
      `INSERT INTO usage_hourly (user_id, hour, requests, errors, bytes_in, bytes_out) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id, hour) DO UPDATE SET requests = requests + excluded.requests, errors = errors + excluded.errors,
         bytes_in = bytes_in + excluded.bytes_in, bytes_out = bytes_out + excluded.bytes_out`
    );
    const batch = rows.map(([key, b]) => {
      const [userId, hour] = key.split('|');
      return stmt.bind(userId, Number(hour), b.requests, b.errors, b.bytesIn, b.bytesOut);
    });
    if (Math.random() < 0.02) batch.push(...pruneColdD1Statements(env, Date.now()));
    await env.DB.batch(batch);
  } catch (err) {
    console.error('usage flush failed', err);
    for (const [key, b] of rows) {
      const cur = pending.get(key);
      if (cur) {
        cur.requests += b.requests;
        cur.errors += b.errors;
        cur.bytesIn += b.bytesIn;
        cur.bytesOut += b.bytesOut;
      } else pending.set(key, b);
    }
  }
}

export interface UserUsage {
  id: string;
  name: string;
  email: string;
  role: string;
  disabled: number;
  storage_used: number;
  /** Shared storages allocated to the user: what their workspaces keep there, against the limit. */
  grants: { storage_name: string; limit_bytes: number | null; used: number }[];
  files: number;
  pages_created: number;
  comments: number;
  requests_24h: number;
  requests_7d: number;
  requests_30d: number;
  errors_24h: number;
  bytes_in_24h: number;
  bytes_out_24h: number;
  peak_hour: number;
  last_active: number | null;
}

/** Measures D1 database file size via SQLite pragmas when available, else falls back cleanly. */
async function measureD1FileBytes(env: Env): Promise<number | null> {
  try {
    const [countRow, sizeRow] = await Promise.all([
      env.DB.prepare('PRAGMA page_count').first<{ page_count: number }>(),
      env.DB.prepare('PRAGMA page_size').first<{ page_size: number }>(),
    ]);
    const pages = Number(countRow?.page_count);
    const pageSize = Number(sizeRow?.page_size);
    if (Number.isFinite(pages) && Number.isFinite(pageSize) && pages > 0 && pageSize > 0) return pages * pageSize;
  } catch {
    /* Hosted D1 may restrict PRAGMA calls; estimated payload sum stays available. */
  }
  return null;
}

/** Admin: storage, requests, DO SQLite & D1 database footprint, plus an hourly total for the last 24 h. */
export async function adminStats(env: Env, user: User | null): Promise<Response> {
  requireAdmin(user);
  await flushUsage(env, true); // include this isolate's latest counts
  const now = Date.now();
  const hour = Math.floor(now / HOUR);
  const [userStats, grantResult, usageByKey, seriesResult, infraRow, pragmaBytes] = await Promise.all([
    env.DB.prepare(
      `WITH uh AS (
         SELECT user_id,
           COALESCE(SUM(CASE WHEN hour > ?1 - 24 THEN requests ELSE 0 END), 0) AS requests_24h,
           COALESCE(SUM(CASE WHEN hour > ?1 - 24 * 7 THEN requests ELSE 0 END), 0) AS requests_7d,
           COALESCE(SUM(CASE WHEN hour > ?1 - 24 * 30 THEN requests ELSE 0 END), 0) AS requests_30d,
           COALESCE(SUM(CASE WHEN hour > ?1 - 24 THEN errors ELSE 0 END), 0) AS errors_24h,
           COALESCE(SUM(CASE WHEN hour > ?1 - 24 THEN bytes_in ELSE 0 END), 0) AS bytes_in_24h,
           COALESCE(SUM(CASE WHEN hour > ?1 - 24 THEN bytes_out ELSE 0 END), 0) AS bytes_out_24h,
           COALESCE(MAX(CASE WHEN hour > ?1 - 24 THEN requests ELSE 0 END), 0) AS peak_hour,
           MAX(hour) AS last_hour
         FROM usage_hourly
         GROUP BY user_id
       ),
       fs AS (SELECT owner_id, COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM files GROUP BY owner_id),
       vs AS (SELECT owner_id, COALESCE(SUM(size), 0) AS bytes FROM page_versions GROUP BY owner_id),
       cs AS (SELECT author_id, COUNT(*) AS comments FROM comments GROUP BY author_id)
       SELECT u.id, u.name, u.email, u.role, u.disabled,
         COALESCE(fs.bytes, 0) + COALESCE(vs.bytes, 0) AS storage_used,
         COALESCE(fs.files, 0) AS files,
         COALESCE(cs.comments, 0) AS comments,
         COALESCE(uh.requests_24h, 0) AS requests_24h,
         COALESCE(uh.requests_7d, 0) AS requests_7d,
         COALESCE(uh.requests_30d, 0) AS requests_30d,
         COALESCE(uh.errors_24h, 0) AS errors_24h,
         COALESCE(uh.bytes_in_24h, 0) AS bytes_in_24h,
         COALESCE(uh.bytes_out_24h, 0) AS bytes_out_24h,
         COALESCE(uh.peak_hour, 0) AS peak_hour,
         uh.last_hour
       FROM users u
       LEFT JOIN uh ON uh.user_id = u.id
       LEFT JOIN fs ON fs.owner_id = u.id
       LEFT JOIN vs ON vs.owner_id = u.id
       LEFT JOIN cs ON cs.author_id = u.id
       ORDER BY requests_24h DESC, u.created_at`
    )
      .bind(hour)
      .all<Omit<UserUsage, 'grants' | 'last_active'> & { last_hour: number | null }>(),
    env.DB.prepare(
      `SELECT g.user_id, g.storage_id, s.name AS storage_name, g.limit_bytes FROM storage_grants g JOIN storages s ON s.id = g.storage_id ORDER BY s.name`
    ).all<{ user_id: string; storage_id: string; storage_name: string; limit_bytes: number | null }>(),
    sharedUsageMap(env),
    env.DB.prepare(
      `SELECT hour, SUM(requests) AS requests, SUM(errors) AS errors FROM usage_hourly WHERE hour > ? - 24 GROUP BY hour ORDER BY hour`
    )
      .bind(hour)
      .all<{ hour: number; requests: number; errors: number }>(),
    env.DB.prepare(
      `WITH pg AS (
         SELECT COUNT(*) AS pages_count,
                COALESCE(SUM(LENGTH(title) + LENGTH(COALESCE(graph_json, '')) + LENGTH(COALESCE(cold_key, '')) + 96), 0) AS pages_d1_bytes,
                COALESCE(SUM(CASE WHEN cold_at IS NULL THEN 1 ELSE 0 END), 0) AS warm_rooms,
                COALESCE(SUM(CASE WHEN cold_at IS NULL THEN doc_bytes ELSE 0 END), 0) AS warm_do_bytes,
                COALESCE(SUM(CASE WHEN cold_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS cold_rooms,
                COALESCE(SUM(CASE WHEN cold_at IS NOT NULL THEN doc_bytes ELSE 0 END), 0) AS cold_do_bytes
         FROM pages
       )
       SELECT
         pg.pages_count, pg.pages_d1_bytes, pg.warm_rooms, pg.warm_do_bytes, pg.cold_rooms, pg.cold_do_bytes,
         (SELECT COALESCE(SUM(LENGTH(title) + LENGTH(body) + 32), 0) FROM pages_fts) AS fts_bytes,
         (SELECT COUNT(*) FROM comments) AS comments_count,
         (SELECT COALESCE(SUM(LENGTH(body) + LENGTH(COALESCE(quote, '')) + LENGTH(COALESCE(quote_rects, '')) + LENGTH(COALESCE(visible_to_json, '')) + 128), 0) FROM comments) AS comments_d1_bytes,
         (SELECT COUNT(*) FROM files) AS files_count,
         (SELECT COALESCE(SUM(size), 0) FROM files) AS files_object_bytes,
         (SELECT COUNT(*) FROM page_versions) AS versions_count,
         (SELECT COALESCE(SUM(size), 0) FROM page_versions) AS versions_object_bytes,
         (SELECT COUNT(*) FROM sessions) + (SELECT COUNT(*) FROM notifications) + (SELECT COUNT(*) FROM usage_hourly)
           + (SELECT COUNT(*) FROM login_failures) + (SELECT COUNT(*) FROM registration_links) + (SELECT COUNT(*) FROM password_recovery_links) AS ephemeral_rows
       FROM pg`
    ).first<{
      pages_count: number;
      pages_d1_bytes: number;
      warm_rooms: number;
      warm_do_bytes: number;
      cold_rooms: number;
      cold_do_bytes: number;
      fts_bytes: number;
      comments_count: number;
      comments_d1_bytes: number;
      files_count: number;
      files_object_bytes: number;
      versions_count: number;
      versions_object_bytes: number;
      ephemeral_rows: number;
    }>(),
    measureD1FileBytes(env),
  ]);

  const grantsByUser = new Map<string, { storage_name: string; limit_bytes: number | null; used: number }[]>();
  for (const g of grantResult.results) {
    const list = grantsByUser.get(g.user_id) ?? [];
    list.push({
      storage_name: g.storage_name,
      limit_bytes: g.limit_bytes,
      used: usageByKey.get(`${g.storage_id}|${g.user_id}`) ?? 0,
    });
    grantsByUser.set(g.user_id, list);
  }
  const users = userStats.results.map(({ last_hour, ...rest }) => ({
    ...rest,
    grants: grantsByUser.get(rest.id) ?? [],
    last_active: last_hour == null ? null : Math.min(now, (last_hour + 1) * HOUR),
  }));

  const estimatedD1Bytes =
    (infraRow?.pages_d1_bytes ?? 0) +
    (infraRow?.fts_bytes ?? 0) +
    (infraRow?.comments_d1_bytes ?? 0) +
    (infraRow?.files_count ?? 0) * 180 +
    (infraRow?.versions_count ?? 0) * 160 +
    (infraRow?.ephemeral_rows ?? 0) * 96;

  return json({
    now,
    hour,
    users,
    series: seriesResult.results,
    // Cloudflare's free plan: 100,000 Worker requests per day. Only signed-in API calls are counted here.
    dailyLimit: 100_000,
    d1: {
      bytes: pragmaBytes ?? estimatedD1Bytes,
      estimatedBytes: estimatedD1Bytes,
      measuredFromPragma: pragmaBytes !== null,
      limitBytes: 500 * 1024 * 1024, // 500 MB Cloudflare D1 Free DB size reference
      rows: {
        pages: infraRow?.pages_count ?? 0,
        comments: infraRow?.comments_count ?? 0,
        files: infraRow?.files_count ?? 0,
        versions: infraRow?.versions_count ?? 0,
        ftsBytes: infraRow?.fts_bytes ?? 0,
        ephemeral: infraRow?.ephemeral_rows ?? 0,
      },
    },
    durableObjects: {
      totalPages: infraRow?.pages_count ?? 0,
      warmRooms: infraRow?.warm_rooms ?? 0,
      warmBytes: infraRow?.warm_do_bytes ?? 0,
      coldRooms: infraRow?.cold_rooms ?? 0,
      coldBytes: infraRow?.cold_do_bytes ?? 0,
      storageFilesBytes: infraRow?.files_object_bytes ?? 0,
      storageVersionsBytes: infraRow?.versions_object_bytes ?? 0,
      limitBytes: 5 * 1024 * 1024 * 1024, // 5 GB Cloudflare DO SQLite Free tier reference
    },
  });
}

/**
 * Admin maintenance: prunes expired ephemeral rows from D1 and moves cold inactive DO (`PageRoom`)
 * `.ydoc` state out of DO SQLite into the workspace's object storage (`cloud-doc/<wid>/pages/<id>.ydoc`).
 */
export async function offloadColdData(req: Request, env: Env, user: User | null): Promise<Response> {
  requireAdmin(user);
  const b = await readJson<{ minIdleDays?: number }>(req).catch(() => ({ minIdleDays: 30 }));
  const days = Math.max(0, Math.min(3650, Number(b.minIdleDays ?? 30) || 0));
  const now = Date.now();
  const cutoff = now - days * DAY;

  const pruneResults = await env.DB.batch(pruneColdD1Statements(env, now));
  const prunedRows = pruneResults.reduce((sum, r) => sum + (r.meta?.changes ?? 0), 0);

  const { results: candidates } = await env.DB.prepare(
    `SELECT p.id FROM pages p
     JOIN projects pr ON pr.id = p.project_id
     WHERE p.cold_at IS NULL
       AND p.updated_at <= ?1
       AND EXISTS (SELECT 1 FROM workspace_storage_bindings b WHERE b.workspace_id = pr.workspace_id)
     ORDER BY p.updated_at ASC, p.doc_bytes DESC
     LIMIT ?2`
  )
    .bind(cutoff, OFFLOAD_BATCH)
    .all<{ id: string }>();

  let offloadedPages = 0;
  let skippedActive = 0;
  let freedBytes = 0;
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, candidates.length) }, async () => {
      while (next < candidates.length) {
        const row = candidates[next++]!;
        try {
          const stub = await room(env, row.id);
          const res = await stub.fetch(new Request('http://room/offload', { method: 'POST' }));
          if (res.ok) {
            const body = (await res.json()) as { offloaded?: boolean; bytes?: number; reason?: string };
            if (body.offloaded) {
              offloadedPages++;
              freedBytes += body.bytes ?? 0;
            } else if (body.reason === 'active_connections') {
              skippedActive++;
            }
          }
        } catch {
          /* Skip inaccessible rooms cleanly without failing the batch. */
        }
      }
    })
  );
  const rem = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM pages p
     JOIN projects pr ON pr.id = p.project_id
     WHERE p.cold_at IS NULL
       AND p.updated_at <= ?1
       AND EXISTS (SELECT 1 FROM workspace_storage_bindings b WHERE b.workspace_id = pr.workspace_id)`
  )
    .bind(cutoff)
    .first<{ n: number }>();

  return json({
    prunedRows,
    offloadedPages,
    skippedActive,
    freedBytes,
    remainingWarm: rem?.n ?? 0,
  });
}
