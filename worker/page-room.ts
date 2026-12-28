import { logError } from './errors.js';
import { bookmarkKey, type SavedBookmark } from './bookmarks.js';
import type { Connection, ConnectionContext } from 'partyserver';
import { YServer } from 'y-partyserver';
import * as Y from 'yjs';
import { type Role, atLeast } from './access.js';
import type { Env } from './env.js';
import { withD1RetryEnv } from './d1.js';
import { useStorageKey } from './secret.js';
import { HttpError, json, newId, readJson, str } from './http.js';
import { storageClient, checkQuota, checkWorkspaceQuota, historyKey, maxPageBytes, pageDocKey, resolveStorage, storageById, workspaceOfPage, workspacePrimaryStorage, pastStorageLimit } from './storage.js';
import { SYNC_DOC_COOLDOWN_MS, syncPageDocToStorage, syncWorkspaceManifest } from './sync-storage.js';
import { syncFileRefs } from './files.js';
import { type DocumentClipMeta, extractDocumentData, formatHashtags } from './graph.js';
import { deriveId, fileIdsInText, rewriteDocument } from './rewrite.js';

/** BlockNote keeps the document in this XML fragment; the title lives in `meta`. */
export const FRAGMENT = 'document-store';
/** Headers the Worker sets (after stripping client copies) before a connection reaches the room. */
export const ROLE_HEADER = 'x-wiki-role';
export const NAME_HEADER = 'x-wiki-name';

const CHUNK = 1024 * 1024; // SQLite rows are capped at 2 MB, so state is stored in chunks.
const AUTO_SNAPSHOT_EVERY = 10 * 60 * 1000;
/** How many automatic history versions a page keeps. */
const AUTO_KEEP = 30;
/**
 * Search text, title and file references go to D1 (FTS5 rows are many rows written each), so while a
 * page is open they are refreshed at most this often, and at once when the last person leaves.
 * A rename is indexed immediately; only body edits wait.
 */
const INDEX_EVERY = 60 * 1000;
/** A page's room refuses more connections than this (each one is a hibernating socket plus awareness state). */
const MAX_CONNECTIONS = 50;
/** One socket may send this many Yjs sync messages per window before it is closed as abusive. */
const SYNC_WINDOW_MS = 10_000;
const SYNC_WINDOW_MAX = 1500;
/** Awareness (cursors, presence) is dropped, not queued, above this sustained rate per socket. */
const AWARENESS_PER_SEC = 20;
const AWARENESS_BURST = 40;
const MAX_MESSAGE_BYTES = 8 * 1024 * 1024;
/** Between two saves one socket may send this many bytes of edits: a script can't grow a page faster than the size check runs. */
const SYNC_WINDOW_BYTES = 16 * 1024 * 1024;
/** The room keeps at most this much document state; a page this big is not a wiki page. */
const MAX_STATE_BYTES = 40 * 1024 * 1024;
/**
 * Only the first part of a page's text goes into the search index, which keeps each page's share of the database bounded
 * (the index holds the text again, and one database row may not pass 2 MB). Search never read past 200 KB of a page anyway.
 */
const INDEX_TEXT_MAX = 100_000;
/** The updates since the base copy are merged into it after this many rows or bytes, or on leaving after this many rows. */
const COMPACT_ROWS = 120;
const COMPACT_BYTES = 256 * 1024;
const COMPACT_ON_LEAVE = 4;

interface ConnState {
  role: Role;
  name: string;
}

interface Meter {
  tokens: number;
  at: number;
  syncStart: number;
  syncCount: number;
  syncBytes: number;
}

/**
 * One Durable Object per page. y-partyserver handles the Yjs sync protocol
 * and awareness over hibernatable WebSockets. This class loads and saves the
 * document, makes viewer/commenter connections read-only, keeps the page's
 * title and search text in D1, and writes history snapshots to the WebDAV
 * storage of the user who saves them.
 */
export class PageRoom extends YServer<Env> {
  static options = { hibernate: true };
  static callbackOptions = { debounceWait: 2000, debounceMaxWait: 10_000, timeout: 10_000 };

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, withD1RetryEnv(env));
  }

  private exec(query: string, ...args: unknown[]) {
    return this.ctx.storage.sql.exec(query, ...args);
  }

  private ensureTables(): void {
    this.exec('CREATE TABLE IF NOT EXISTS doc_chunks (i INTEGER PRIMARY KEY, data BLOB NOT NULL)');
    // what changed since the doc_chunks copy was written: one small row per save (see persist)
    this.exec('CREATE TABLE IF NOT EXISTS doc_updates (i INTEGER PRIMARY KEY, data BLOB NOT NULL)');
    this.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)');
  }

  private getKv(k: string): string | undefined {
    return this.exec('SELECT v FROM kv WHERE k = ?', k).toArray()[0]?.v as string | undefined;
  }

  private setKv(k: string, v: string): void {
    this.exec('INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT (k) DO UPDATE SET v = excluded.v', k, v);
  }

  /** Per-socket traffic meters (memory only: they restart when the room wakes from hibernation). */
  private meters = new Map<string, Meter>();
  private lastLive: boolean | undefined;
  /** Set when the page is deleted, so closing its sockets doesn't save it back into existence. */
  private deleted = false;
  /** True when loaded from cold object storage with DO `doc_chunks` empty until next edit. */
  private isCold = false;
  /** Last `doc_bytes` written to D1 so minor edits skip redundant D1 updates. */
  private lastReportedBytes = -1;
  /** Serializes persist/offload mutations so debounced saves, final saves, and offloads cannot interleave. */
  private persistChain: Promise<void> = Promise.resolve();

  onConnect(conn: Connection<ConnState>, ctx: ConnectionContext): void | Promise<void> {
    const role = ctx.request.headers.get(ROLE_HEADER) as Role | null;
    // Only the Worker can open a connection here, and it always sets the role.
    if (!role) {
      conn.close(4403, 'forbidden');
      return;
    }
    if ([...this.getConnections()].length > MAX_CONNECTIONS) {
      conn.close(4429, 'too many people on this page');
      return;
    }
    conn.setState({ role, name: ctx.request.headers.get(NAME_HEADER) ?? '' });
    const result = super.onConnect(conn, ctx);
    this.announceMode(conn);
    if (this.isOversize()) this.sendCustomMessage(conn, this.oversizeNotice());
    return result;
  }

  /**
   * "Live" collaboration (cursors sent as they move, edits sent as they are typed) only matters when two or
   * more people can edit. With one writer, or only readers, clients stop sending cursors and batch their
   * edits, which cuts the messages (and the rows written to save them) a lot. The room tells everyone
   * whenever the answer changes, and tells each new connection at once.
   */
  private isLive(except?: Connection): boolean {
    let writers = 0;
    for (const c of this.getConnections<ConnState>()) {
      if (c.id !== except?.id && c.state && atLeast(c.state.role, 'editor') && ++writers >= 2) return true;
    }
    return false;
  }

  private announceMode(joined?: Connection, leaving?: Connection): void {
    const live = this.isLive(leaving);
    const message = JSON.stringify({ type: 'mode', live });
    if (joined) this.sendCustomMessage(joined, message);
    if (live !== this.lastLive) {
      this.lastLive = live;
      for (const c of this.getConnections()) if (c.id !== joined?.id && c.id !== leaving?.id) this.sendCustomMessage(c, message);
    }
  }

  onClose(conn: Connection, code: number, reason: string, wasClean: boolean): void | Promise<void> {
    this.meters.delete(conn.id);
    const result = super.onClose(conn, code, reason, wasClean);
    this.announceMode(undefined, conn);
    // The last person leaving: write down what they did now rather than waiting out the throttle.
    if (!this.deleted && code !== 4404 && ![...this.getConnections()].some((c) => c.id !== conn.id)) {
      this.ctx.waitUntil(this.persist(true).catch((err) => logError(this.env, 'sync', 'final save failed', err)));
    }
    return result;
  }

  /**
   * Cheap guards in front of the Yjs handler. Viewers and commenters can open a socket (shared links
   * included), and every message they send is billed, so a flood is cut off here: cursor traffic over
   * the allowed rate is dropped, and a socket that keeps sending sync messages is closed.
   */
  onMessage(conn: Connection, message: string | ArrayBuffer | ArrayBufferView): void | Promise<void> {
    if (typeof message !== 'string') {
      const size = message.byteLength;
      if (size === 0) return;
      if (size > MAX_MESSAGE_BYTES) return void conn.close(4413, 'message too large');
      const first = message instanceof ArrayBuffer ? new Uint8Array(message)[0] : new Uint8Array(message.buffer, message.byteOffset, 1)[0];
      const now = Date.now();
      const m = this.meters.get(conn.id) ?? { tokens: AWARENESS_BURST, at: now, syncStart: now, syncCount: 0, syncBytes: 0 };
      this.meters.set(conn.id, m);
      if (first === 1) {
        m.tokens = Math.min(AWARENESS_BURST, m.tokens + ((now - m.at) / 1000) * AWARENESS_PER_SEC);
        m.at = now;
        if (m.tokens < 1) return; // dropped: the next cursor position replaces this one anyway
        m.tokens -= 1;
      } else {
        if (now - m.syncStart > SYNC_WINDOW_MS) {
          m.syncStart = now;
          m.syncCount = 0;
          m.syncBytes = 0;
        }
        m.syncBytes += size;
        if (++m.syncCount > SYNC_WINDOW_MAX || m.syncBytes > SYNC_WINDOW_BYTES) return void conn.close(4429, 'too many messages');
      }
    }
    return super.onMessage(conn, message);
  }

  /**
   * Viewers and commenters receive the document but their edits are ignored. So are an editor's, on a page past the size
   * limit; admins can still edit it, so that someone can cut it back down (a locked page nobody can trim would be stuck).
   */
  isReadOnly(conn: Connection): boolean {
    const state = (conn as Connection<ConnState>).state;
    return !state || !atLeast(state.role, 'editor') || (this.isOversize() && !atLeast(state.role, 'admin'));
  }

  /**
   * A page whose document passed the admin's size limit stops taking edits from editors (what's there is kept), and everyone is
   * told, so nobody types into something that would not be saved. Admins can still edit it to trim it, and restoring an earlier
   * version brings it back under the limit.
   */
  private oversize: boolean | undefined;
  private limitCache: { at: number; bytes: number } | undefined;

  private isOversize(): boolean {
    if (this.oversize === undefined) {
      this.ensureTables();
      this.oversize = this.getKv('oversize') === '1';
    }
    return this.oversize;
  }

  private async pageLimit(): Promise<number> {
    if (!this.limitCache || Date.now() - this.limitCache.at > 60_000) this.limitCache = { at: Date.now(), bytes: await maxPageBytes(this.env) };
    return this.limitCache.bytes;
  }

  private oversizeNotice(): string {
    return JSON.stringify({ type: 'oversize', over: this.isOversize(), limit: Number(this.getKv('oversize_limit') ?? 0) });
  }

  private async checkSize(bytes: number): Promise<void> {
    const limit = await this.pageLimit();
    const over = bytes > limit;
    if (over === this.isOversize()) return;
    this.oversize = over;
    this.setKv('oversize', over ? '1' : '0');
    this.setKv('oversize_limit', String(limit));
    this.broadcastCustomMessage(this.oversizeNotice());
  }

  /** What the room has written down: the base copy, the updates since, and the document as of the last save. */
  private persisted: { sv: Uint8Array; hash: string; baseBytes: number; updateBytes: number; updateRows: number } | undefined;

  async onLoad(): Promise<void> {
    this.ensureTables();
    const base = this.exec('SELECT data FROM doc_chunks ORDER BY i').toArray() as { data: ArrayBuffer }[];
    let baseBytes = 0;
    if (base.length) {
      const state = new Uint8Array(base.reduce((n, r) => n + r.data.byteLength, 0));
      let off = 0;
      for (const r of base) {
        state.set(new Uint8Array(r.data), off);
        off += r.data.byteLength;
      }
      baseBytes = state.byteLength;
      Y.applyUpdate(this.document, state);
    }
    const updates = this.exec('SELECT data FROM doc_updates ORDER BY i').toArray() as { data: ArrayBuffer }[];
    let updateBytes = 0;
    for (const u of updates) {
      updateBytes += u.data.byteLength;
      Y.applyUpdate(this.document, new Uint8Array(u.data));
    }
    this.isCold = false;
    if (base.length === 0 && updates.length === 0) {
      const cold = await this.env.DB.prepare('SELECT cold_storage_id, cold_key, doc_bytes FROM pages WHERE id = ?')
        .bind(this.name)
        .first<{ cold_storage_id: string | null; cold_key: string | null; doc_bytes: number }>();
      if (cold?.cold_storage_id && cold.cold_key) {
        useStorageKey(this.env.STORAGE_KEY);
        const s = await storageById(this.env, cold.cold_storage_id);
        if (!s) throw new Error('cold storage backend not found');
        const res = await storageClient(this.env, s).get(cold.cold_key);
        if (!res.ok) throw new Error(`cold page fetch failed (${res.status})`);
        Y.applyUpdate(this.document, new Uint8Array(await res.arrayBuffer()));
        this.isCold = true;
        this.lastReportedBytes = cold.doc_bytes ?? 0;
      }
    } else {
      this.lastReportedBytes = baseBytes + updateBytes;
    }
    this.persisted = { sv: Y.encodeStateVector(this.document), hash: this.stateMark(), baseBytes, updateBytes, updateRows: updates.length };
    if (this.getKv('clips_sig') === undefined) {
      const { clips } = extractDocumentData(this.document.getXmlFragment(FRAGMENT), INDEX_TEXT_MAX);
      const clipsSig = hashText(JSON.stringify(clips));
      await syncWebClipsForPage(this.env, this.name, clips).then(
        () => this.setKv('clips_sig', clipsSig),
        (err) => logError(this.env, 'sync', 'web clips backfill failed', err)
      );
    }
  }

  async onSave(): Promise<void> {
    await this.persist(false);
  }

  /** The throttled index/refs work runs from an alarm when a body edit had to wait. */
  async onAlarm(): Promise<void> {
    if (this.deleted) return;
    this.ensureTables();
    await this.reindex(true);
  }

  /** Serializes saves so concurrent debounce, disconnect, and offload steps never race. */
  private persist(force: boolean, options?: { skipClipSync?: boolean }): Promise<void> {
    const run = this.persistChain.then(
      () => this.persistInner(force, options),
      () => this.persistInner(force, options)
    );
    this.persistChain = run.catch(() => undefined);
    return run;
  }

  /**
   * Saves the document to the room's own storage when it changed, then refreshes the D1 copy
   * (title, search text, file references) and the history. `force` skips the D1 throttle.
   * Saves are triggered by document edits only; unchanged state writes nothing.
   */
  private async persistInner(force: boolean, options?: { skipClipSync?: boolean }): Promise<void> {
    if (this.deleted) return; // a save still pending when the page was deleted must not bring it back
    this.ensureTables();
    const saved = (this.persisted ??= { sv: new Uint8Array([0]), hash: '', baseBytes: 0, updateBytes: 0, updateRows: 0 });
    const hash = this.stateMark();
    let docChanged = false;
    if (saved.hash !== hash) {
      docChanged = true;
      const wasCold = this.isCold;
      if (wasCold) {
        // Hydrate full cold document back into DO SQLite on first edit so incremental deltas remain self-contained.
        const state = Y.encodeStateAsUpdate(this.document);
        await this.checkSize(state.byteLength);
        if (state.byteLength > MAX_STATE_BYTES) {
          logError(this.env, 'sync', `page ${this.name}`, `page state is too large to save (${state.byteLength} bytes)`);
          return;
        }
        this.compact(state);
        this.isCold = false;
      } else {
        // Only what changed since the last save is written: one small row, instead of the whole document again (which for a
        // big page is many rows and megabytes each time). Every so often (and when the last person leaves) the pieces are
        // merged back into one copy, so that loading a page never has to read a long list.
        const update = Y.encodeStateAsUpdate(this.document, saved.sv);
        const approx = saved.baseBytes + saved.updateBytes + update.byteLength; // an upper bound: updates repeat some of what the copy holds
        if (approx > Math.min(await this.pageLimit(), MAX_STATE_BYTES)) {
          // Near a limit the estimate isn't good enough (many small updates, or a page that has been cut back): measure the
          // real document, and write it whole, which also merges the updates.
          const state = Y.encodeStateAsUpdate(this.document);
          await this.checkSize(state.byteLength);
          if (state.byteLength > MAX_STATE_BYTES) {
            logError(this.env, 'sync', `page ${this.name}`, `page state is too large to save (${state.byteLength} bytes)`);
            return;
          }
          this.compact(state);
        } else {
          await this.checkSize(approx);
          this.exec('INSERT INTO doc_updates (data) VALUES (?)', update);
          saved.updateBytes += update.byteLength;
          saved.updateRows++;
          if (saved.updateRows >= COMPACT_ROWS || saved.updateBytes >= COMPACT_BYTES) this.compact();
        }
      }
      saved.sv = Y.encodeStateVector(this.document);
      saved.hash = hash;
      const currentBytes = saved.baseBytes + saved.updateBytes;
      const now = Date.now();
      if (wasCold || this.lastReportedBytes < 0 || Math.abs(currentBytes - this.lastReportedBytes) >= 4096) {
        this.lastReportedBytes = currentBytes;
        await this.env.DB.prepare(
          'UPDATE pages SET doc_bytes = ?, cold_storage_id = NULL, cold_key = NULL, cold_at = NULL, updated_at = ? WHERE id = ?'
        ).bind(currentBytes, now, this.name).run().catch(() => undefined);
      } else {
        await this.env.DB.prepare('UPDATE pages SET updated_at = ? WHERE id = ?')
          .bind(now, this.name)
          .run()
          .catch(() => undefined);
      }
    }
    // The last person leaving: tidy up a long list of updates now, so the next load reads one copy.
    if (force && saved.updateRows >= COMPACT_ON_LEAVE) this.compact();
    if (docChanged) this.setKv('sync_dirty', '1');
    await this.reindex(force, options);

    // Automatic history: at most every 10 minutes, and only if something changed.
    const last = Number(this.getKv('last_snapshot_at') ?? 0);
    if (Date.now() - last >= AUTO_SNAPSHOT_EVERY && this.getKv('last_snapshot_sv') !== this.stateMark()) {
      // The page itself is already saved; a missed snapshot is retried on the next save.
      await this.snapshot('auto', null, null).catch((err) => {
        // The page was deleted while this save was in flight: nothing to keep.
        if (!(err instanceof HttpError && err.status === 404)) logError(this.env, 'storage', 'auto snapshot failed', err);
      });
    }
  }

  /**
   * Mirrors title, icon, search text and file references into D1. Each of those writes several rows
   * (the search index is FTS5), so body edits are folded together: at most one refresh per INDEX_EVERY
   * while people keep typing, the rest by an alarm, and the final one when the last person leaves.
   * A new title or icon is written straight away so the sidebar follows renames.
   */
  private async reindex(force: boolean, options?: { skipClipSync?: boolean }): Promise<void> {
    const title = this.title();
    const icon = String(this.document.getMap('meta').get('icon') ?? '').slice(0, 16);
    const { body, fileIds: used, graph, clips } = extractDocumentData(this.document.getXmlFragment(FRAGMENT), INDEX_TEXT_MAX);
    const graphJson = JSON.stringify(graph);
    const headSig = hashText(`${title}\u0000${icon}`);
    const graphSig = hashText(graphJson);
    const sig = hashText(`${headSig}\u0000${body}`);
    const refsSig = used.join(',');
    const clipsSig = hashText(JSON.stringify(clips));
    const indexChanged = this.getKv('indexed_sig') !== sig;
    const graphChanged = this.getKv('graph_sig') !== graphSig;
    const refsChanged = this.getKv('refs_sig') !== refsSig;
    const clipsChanged = !options?.skipClipSync && this.getKv('clips_sig') !== clipsSig;
    const syncDirty = this.getKv('sync_dirty') === '1';
    if (options?.skipClipSync) this.setKv('clips_sig', clipsSig);
    if (!indexChanged && !graphChanged && !refsChanged && !clipsChanged && !syncDirty) return;

    const since = Date.now() - Number(this.getKv('indexed_at') ?? 0);
    const renamed = this.getKv('head_sig') !== headSig;
    const throttleFts = !force && !renamed && since < INDEX_EVERY;
    if (indexChanged && !throttleFts) {
      await this.env.DB.batch([
        this.env.DB.prepare('UPDATE pages SET title = ?, icon = ?, graph_json = ?, updated_at = ? WHERE id = ?').bind(title, icon, graphJson, Date.now(), this.name),
        this.env.DB.prepare('DELETE FROM pages_fts WHERE rowid = (SELECT rowid FROM pages WHERE id = ?)').bind(this.name),
        this.env.DB.prepare(
          'INSERT INTO pages_fts (rowid, page_id, project_id, title, body) SELECT rowid, id, project_id, ?, ? FROM pages WHERE id = ?'
        ).bind(title, body, this.name),
      ]);
      this.setKv('indexed_sig', sig);
      this.setKv('head_sig', headSig);
      this.setKv('graph_sig', graphSig);
      this.setKv('indexed_at', String(Date.now()));
    } else {
      if (graphChanged) {
        await this.env.DB.prepare('UPDATE pages SET graph_json = ?, updated_at = ? WHERE id = ?').bind(graphJson, Date.now(), this.name).run();
        this.setKv('graph_sig', graphSig);
      }
      if (indexChanged && throttleFts) {
        if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(Date.now() + (INDEX_EVERY - since));
      }
    }
    // Which files the page uses, so a file can be shared by several pages and survive them.
    if (refsChanged) {
      await syncFileRefs(this.env, this.name, used).then(() => this.setKv('refs_sig', refsSig), (err) => logError(this.env, 'sync', 'file refs failed', err));
    }
    // Keep D1 web_clips keywords/title/url/note in sync whenever bookmark or clipped HTML blocks change.
    if (clipsChanged) {
      await syncWebClipsForPage(this.env, this.name, clips).then(
        () => this.setKv('clips_sig', clipsSig),
        (err) => logError(this.env, 'sync', 'web clips sync failed', err)
      );
    }
    // Mirror live Yjs page bytes (and workspace index when renamed) under the auto-sync rate limiter;
    // if rate-limited, keep `sync_dirty = '1'` and schedule an alarm so trailing edits flush safely.
    const wantSync = syncDirty || (indexChanged && !throttleFts) || (graphChanged && !throttleFts) || force;
    if (wantSync) {
      const status = await syncPageDocToStorage(this.env, this.name, Y.encodeStateAsUpdate(this.document)).catch((err) => {
        logError(this.env, 'storage', `page mirror ${this.name}`, err);
        return 'error' as const;
      });
      if (status === 'synced' || status === 'no_storage' || status === 'missing_page') {
        this.setKv('sync_dirty', '0');
      } else {
        this.setKv('sync_dirty', '1');
        if (status === 'rate_limited' && (await this.ctx.storage.getAlarm()) === null) {
          await this.ctx.storage.setAlarm(Date.now() + SYNC_DOC_COOLDOWN_MS);
        }
      }
      if (renamed || refsChanged) {
        const wid = await workspaceOfPage(this.env, this.name).catch(() => '');
        if (wid) await syncWorkspaceManifest(this.env, wid).catch(() => undefined);
      }
    }
  }

  /** Removes layout entries whose blocks no longer exist in the document. */
  private pruneDeadLayouts(): void {
    const layouts = this.document.getMap<string>('layouts');
    const frag = this.document.getXmlFragment(FRAGMENT);
    if (layouts.size === 0 || frag.length === 0) return;
    const liveIds = new Set<string>();
    const walk = (node: Y.XmlFragment | Y.XmlElement) => {
      if (node instanceof Y.XmlElement) {
        const id = node.getAttribute('id');
        if (typeof id === 'string' && id) liveIds.add(id);
      }
      for (const child of node.toArray()) {
        if (child instanceof Y.XmlElement) walk(child);
      }
    };
    walk(frag);
    const dead = [...layouts.keys()].filter((k) => !liveIds.has(k));
    if (dead.length) {
      this.document.transact(() => {
        for (const k of dead) layouts.delete(k);
      });
    }
  }

  /** Writes the whole document as the base copy and drops the updates it now contains. Returns the document's size in bytes. */
  private compact(known?: Uint8Array): number {
    if (!known) this.pruneDeadLayouts();
    const state = known ?? Y.encodeStateAsUpdate(this.document);
    this.ctx.storage.transactionSync(() => {
      this.exec('DELETE FROM doc_chunks');
      for (let i = 0, off = 0; off < state.byteLength; i++, off += CHUNK) {
        this.exec('INSERT INTO doc_chunks (i, data) VALUES (?, ?)', i, state.subarray(off, off + CHUNK));
      }
      this.exec('DELETE FROM doc_updates');
    });
    if (this.persisted) Object.assign(this.persisted, { baseBytes: state.byteLength, updateBytes: 0, updateRows: 0, sv: Y.encodeStateVector(this.document) });
    return state.byteLength;
  }

  private title(): string {
    return String(this.document.getMap('meta').get('title') ?? '');
  }

  /** A short fingerprint of what the document holds (its state vector can be large, and spreading it into one call overflows the stack). */
  /**
   * A fingerprint of the document's state, to tell whether there is anything to save. It has to cover deletions: the state
   * vector alone doesn't move when something is only removed, so a snapshot (state vector and delete set) is hashed.
   */
  private stateMark(): string {
    const bytes = Y.encodeSnapshot(Y.snapshot(this.document));
    let text = '';
    for (let i = 0; i < bytes.length; i += 0x2000) text += String.fromCharCode(...bytes.subarray(i, i + 0x2000));
    return hashText(text);
  }

  /**
   * The user whose storage holds a snapshot: whoever asked for it, or for
   * automatic snapshots the page's creator, else the workspace owner.
   */
  private async snapshotOwner(userId: string | null): Promise<string | null> {
    if (userId) return userId;
    const row = await this.env.DB.prepare(
      `SELECT COALESCE(p.created_by, (SELECT m.user_id FROM workspace_members m WHERE m.workspace_id = pr.workspace_id AND m.role = 'owner' LIMIT 1)) AS uid
       FROM pages p JOIN projects pr ON pr.id = p.project_id WHERE p.id = ?`
    )
      .bind(this.name)
      .first<{ uid: string | null }>();
    return row?.uid ?? null;
  }

  /**
   * Writes the current document to the owner's storage and records it in
   * page_versions. Automatic snapshots are skipped (returning null) when the
   * owner has no storage or no room; asked-for ones throw.
   */
  private async snapshot(kind: 'auto' | 'manual' | 'before-restore', by: string | null, userId: string | null) {
    useStorageKey(this.env.STORAGE_KEY);
    const state = Y.encodeStateAsUpdate(this.document) as Uint8Array<ArrayBuffer>;
    const owner = await this.snapshotOwner(userId);
    const workspaceId = await workspaceOfPage(this.env, this.name);
    const storage = owner ? await resolveStorage(this.env, owner, workspaceId) : null;
    if (!storage) {
      if (kind === 'auto') return null;
      throw new HttpError(409, 'no storage set up for history: add one in Settings → Storage');
    }
    try {
      await checkQuota(this.env, storage, owner!, workspaceId, state.byteLength);
      await checkWorkspaceQuota(this.env, workspaceId, state.byteLength);
    } catch (err) {
      if (kind === 'auto') return null;
      throw err;
    }
    const id = newId();
    const key = historyKey(workspaceId, this.name, id);
    await storageClient(this.env, storage).put(key, state, 'application/octet-stream', String(state.byteLength));
    const version = { id, kind, title: this.title(), created_by_name: by, size: state.byteLength, created_at: Date.now() };
    await this.env.DB.prepare(
      `INSERT INTO page_versions (id, page_id, kind, title, created_by_name, size, storage_key, storage_id, owner_id, created_at)
       SELECT ?, id, ?, ?, ?, ?, ?, ?, ?, ? FROM pages WHERE id = ?`
    )
      .bind(id, kind, version.title, by, version.size, key, storage.id, owner, version.created_at, this.name)
      .run();
    // Concurrent writes can each pass the check and together not: look again, and take this one back if so.
    if (await pastStorageLimit(this.env, workspaceId, 'version', id)) {
      await this.env.DB.prepare('DELETE FROM page_versions WHERE id = ?').bind(id).run();
      await storageClient(this.env, storage).delete(key).catch(() => undefined);
      if (kind === 'auto') return null;
      throw new HttpError(413, "this workspace's storage limit is reached");
    }
    await syncWorkspaceManifest(this.env, workspaceId).catch(() => undefined);
    if (kind === 'auto') await this.pruneAuto().catch((err) => logError(this.env, 'storage', 'pruning history failed', err));
    this.ensureTables();
    this.setKv('last_snapshot_at', String(version.created_at));
    this.setKv('last_snapshot_sv', this.stateMark());
    this.broadcastCustomMessage(JSON.stringify({ type: 'history' }));
    return version;
  }

  /**
   * Automatic history is a rolling window: only the newest AUTO_KEEP automatic versions stay (named versions and
   * the copy kept before a restore stay for ever), so a page being edited for a year doesn't fill the storage.
   */
  private async pruneAuto(): Promise<void> {
    const { results } = await this.env.DB.prepare(
      "SELECT id, storage_key, storage_id FROM page_versions WHERE page_id = ? AND kind = 'auto' ORDER BY created_at DESC LIMIT 10 OFFSET ?"
    )
      .bind(this.name, AUTO_KEEP)
      .all<{ id: string; storage_key: string; storage_id: string | null }>();
    for (const old of results) {
      const storage = await storageById(this.env, old.storage_id);
      if (storage) await storageClient(this.env, storage).delete(old.storage_key).catch(() => undefined);
      await this.env.DB.prepare('DELETE FROM page_versions WHERE id = ?').bind(old.id).run();
    }
  }

  /**
   * Internal endpoints, reached only through the Worker after its permission
   * checks (the Worker owns all routing to this class):
   *   POST /snapshot      save a manual version        { by, userId }
   *   POST /restore       restore a saved version       { versionId, by, userId }
   *   POST /notify        tell open pages to refresh    { type, from? }
   *   GET  /export        the document as Yjs bytes (workspace backup)
   *   PUT  /load          merge Yjs bytes into the document (workspace import)
   *   DELETE /            wipe the page
   */
  async onRequest(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    useStorageKey(this.env.STORAGE_KEY);
    try {
      if (request.method === 'DELETE') {
        this.deleted = true;
        for (const conn of this.getConnections()) conn.close(4404, 'page deleted');
        await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.deleteAll();
        return new Response(null, { status: 204 });
      }
      // The page went to the trash: close the editors on it, keeping the document.
      if (request.method === 'POST' && path === '/evict') {
        for (const conn of this.getConnections()) conn.close(4404, 'page deleted');
        return new Response(null, { status: 204 });
      }
      // Workspace backups: the page's current document as Yjs bytes, and the way back in.
      if (request.method === 'GET' && path === '/export') {
        return new Response(Y.encodeStateAsUpdate(this.document) as Uint8Array<ArrayBuffer>, { headers: { 'content-type': 'application/octet-stream' } });
      }
      if (request.method === 'PUT' && path === '/load') {
        const raw = new Uint8Array(await request.arrayBuffer());
        // An import (`wid` = the new workspace) or cross-project copy points file and page links at their new ids.
        const url = new URL(request.url);
        const wid = url.searchParams.get('wid');
        const old = url.searchParams.get('old');
        let bytes = raw;
        let rw: {
          fileMap?: Record<string, string>;
          pageMap?: Record<string, string>;
          oldWid?: string;
          newWid?: string;
          oldPageId?: string;
          title?: string;
        } | null = null;
        if (request.headers.get('content-type') === 'application/vnd.cloud-doc.load') {
          if (raw.byteLength < 4) throw new HttpError(400, 'invalid load payload');
          const rwLen = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(0, false);
          if (rwLen > raw.byteLength - 4) throw new HttpError(400, 'invalid framed rewrite payload');
          rw = JSON.parse(new TextDecoder().decode(raw.subarray(4, 4 + rwLen)));
          bytes = raw.subarray(4 + rwLen);
        } else {
          const rewriteHeader = request.headers.get('x-rewrite');
          if (rewriteHeader) rw = JSON.parse(rewriteHeader);
        }
        if (bytes.byteLength > MAX_STATE_BYTES) throw new HttpError(413, 'page is too large to import');
        if (rw) {
          const scratch = new Y.Doc();
          try {
            Y.applyUpdate(scratch, bytes);
            rewriteDocument(
              scratch,
              FRAGMENT,
              new Map(Object.entries(rw.fileMap ?? {})),
              rw.oldPageId ?? this.name,
              this.name,
              {
                pageMap: rw.pageMap ? new Map(Object.entries(rw.pageMap)) : undefined,
                oldWid: rw.oldWid,
                newWid: rw.newWid,
              }
            );
            if (rw.title !== undefined) scratch.getMap('meta').set('title', rw.title);
            Y.applyUpdate(this.document, Y.encodeStateAsUpdate(scratch));
          } finally {
            scratch.destroy();
          }
        } else if (wid && old) {
          const scratch = new Y.Doc();
          try {
            Y.applyUpdate(scratch, bytes);
            const map = new Map<string, string>();
            for (const id of fileIdsInText(scratch.getXmlFragment(FRAGMENT).toString())) map.set(id, await deriveId(wid, id));
            rewriteDocument(scratch, FRAGMENT, map, old, this.name);
            Y.applyUpdate(this.document, Y.encodeStateAsUpdate(scratch));
          } finally {
            scratch.destroy();
          }
        } else Y.applyUpdate(this.document, bytes);
        await this.persist(true);
        return new Response(null, { status: 204 });
      }
      if (request.method === 'POST' && path === '/rewrite') {
        const rw = await readJson<{
          fileMap?: Record<string, string>;
          pageMap?: Record<string, string>;
          oldWid?: string;
          newWid?: string;
        }>(request);
        if (this.isCold) {
          const state = Y.encodeStateAsUpdate(this.document);
          this.compact(state);
          this.isCold = false;
          await this.env.DB.prepare(
            'UPDATE pages SET doc_bytes = ?, cold_storage_id = NULL, cold_key = NULL, cold_at = NULL WHERE id = ?'
          ).bind(state.byteLength, this.name).run();
        }
        this.document.transact(() => {
          rewriteDocument(
            this.document,
            FRAGMENT,
            new Map(Object.entries(rw.fileMap ?? {})),
            this.name,
            this.name,
            {
              pageMap: rw.pageMap ? new Map(Object.entries(rw.pageMap)) : undefined,
              oldWid: rw.oldWid,
              newWid: rw.newWid,
            }
          );
        });
        await this.persist(true);
        return new Response(null, { status: 204 });
      }
      if (request.method === 'POST' && path === '/sync') {
        const body = await readJson<{ update?: unknown; stateVector?: unknown }>(request);
        if (typeof body.update !== 'string') throw new HttpError(400, 'update must be base64 string');
        if (this.isOversize()) throw new HttpError(413, 'this page is over its size limit and cannot be edited');
        const updateBytes = base64ToBytes(body.update);
        if (updateBytes.byteLength > MAX_MESSAGE_BYTES) throw new HttpError(413, 'update too large');
        if (updateBytes.byteLength > 0) {
          Y.applyUpdate(this.document, updateBytes, 'sync-http');
          await this.persist(true);
          await this.reindex(true);
        }
        const sv = typeof body.stateVector === 'string' && body.stateVector ? base64ToBytes(body.stateVector) : undefined;
        const serverUpdate = bytesToBase64(Y.encodeStateAsUpdate(this.document, sv));
        return json({ ok: true, title: this.title(), serverUpdate });
      }
      if (request.method === 'GET' && path === '/body') {
        const frag = this.document.getXmlFragment(FRAGMENT);
        const extracted = extractEditableBody(frag);
        return json({
          title: this.title(),
          content: extracted.content,
          preservedMediaCount: extracted.preservedMediaCount,
        });
      }
      if (request.method === 'PUT' && path === '/body') {
        const body = await readJson<{ title?: unknown; content?: unknown }>(request);
        const title = body.title === undefined ? undefined : str(body.title, 'title', 200);
        const content = body.content === undefined ? undefined : (typeof body.content === 'string' ? body.content.slice(0, 100_000) : null);
        if (content === null) throw new HttpError(400, 'content must be a string');
        if (title === undefined && content === undefined) throw new HttpError(400, 'provide a title or content');
        if (this.isOversize()) throw new HttpError(413, 'this page is over its size limit and cannot be edited');
        const frag = this.document.getXmlFragment(FRAGMENT);
        this.document.transact(() => {
          if (title !== undefined) this.document.getMap('meta').set('title', title);
          if (content !== undefined) replaceEditableBody(frag, content);
        });
        await this.persist(true);
        await this.reindex(true);
        const extracted = extractEditableBody(frag);
        return json({
          title: this.title(),
          content: extracted.content,
          preservedMediaCount: extracted.preservedMediaCount,
        });
      }
      if (request.method === 'POST' && path === '/mcp-edit') {
        const body = await readJson<{ title?: unknown; appendContent?: unknown }>(request);
        const title = body.title === undefined ? undefined : str(body.title, 'title', 200);
        const appendContent = body.appendContent === undefined ? undefined : str(body.appendContent, 'appendContent', 5000);
        if (title === undefined && appendContent === undefined) throw new HttpError(400, 'provide a title or appendContent');
        if (this.isOversize()) throw new HttpError(413, 'this page is over its size limit and cannot be edited');
        this.document.transact(() => {
          if (title !== undefined) this.document.getMap('meta').set('title', title);
          if (appendContent !== undefined) {
            for (const line of appendContent.split(/\r?\n/)) {
              const paragraph = new Y.XmlElement('paragraph');
              if (line) paragraph.insert(0, [new Y.XmlText(line)]);
              appendBlockToFragment(this.document.getXmlFragment(FRAGMENT), paragraph);
            }
          }
        });
        await this.persist(true);
        await this.reindex(true);
        return json({ title: this.title(), appended: appendContent !== undefined });
      }
      if (request.method === 'POST' && path === '/insert-pdf') {
        const body = await readJson<{ url?: unknown; name?: unknown; caption?: unknown }>(request);
        const url = str(body.url, 'url', 2000);
        const name = str(body.name, 'name', 240);
        const caption = typeof body.caption === 'string' ? body.caption.slice(0, 1000) : '';
        if (this.isOversize()) throw new HttpError(413, 'this page is over its size limit and cannot be edited');
        this.document.transact(() => {
          const pdf = new Y.XmlElement('pdf');
          pdf.setAttribute('url', url);
          pdf.setAttribute('name', name);
          pdf.setAttribute('caption', caption);
          pdf.setAttribute('showPreview', true as unknown as string);
          pdf.setAttribute('pageId', this.name);
          pdf.setAttribute('commentable', true as unknown as string);
          appendBlockToFragment(this.document.getXmlFragment(FRAGMENT), pdf);
        });
        await this.persist(true);
        await this.reindex(true);
        return json({ inserted: true, url, name }, 201);
      }
      if (request.method === 'POST' && path === '/insert-html') {
        const body = await readJson<{ url?: unknown; name?: unknown; caption?: unknown; sourceUrl?: unknown; keywords?: unknown }>(request);
        const url = str(body.url, 'url', 2000);
        const name = str(body.name, 'name', 240);
        const caption = typeof body.caption === 'string' ? body.caption.slice(0, 1000) : '';
        const sourceUrl = typeof body.sourceUrl === 'string' ? body.sourceUrl.trim().slice(0, 2000) : '';
        const keywords = Array.isArray(body.keywords)
          ? body.keywords.filter((k): k is string => typeof k === 'string' && !!k.trim()).slice(0, 20)
          : [];
        if (this.isOversize()) throw new HttpError(413, 'this page is over its size limit and cannot be edited');
        this.document.transact(() => {
          const htmlEl = new Y.XmlElement('html');
          htmlEl.setAttribute('url', url);
          htmlEl.setAttribute('name', name);
          htmlEl.setAttribute('caption', caption);
          htmlEl.setAttribute('sourceUrl', sourceUrl);
          if (keywords.length) htmlEl.setAttribute('keywords', keywords.join(', '));
          htmlEl.setAttribute('showPreview', true as unknown as string);
          htmlEl.setAttribute('pageId', this.name);
          appendBlockToFragment(this.document.getXmlFragment(FRAGMENT), htmlEl);
        });
        await this.persist(true, { skipClipSync: true });
        return json({ inserted: true, url, name, sourceUrl, keywords }, 201);
      }
      // A bookmark saved here: an address already on the page gets what is new about it instead of a second copy.
      // `insert: false` only looks for it (and updates it): see insertBookmark in pages.ts.
      if (request.method === 'POST' && path === '/save-bookmark') {
        const body = await readJson<{ url?: unknown; title?: unknown; note?: unknown; keywords?: unknown; insert?: unknown; replaceNote?: unknown; update?: unknown }>(request);
        const url = str(body.url, 'url', 2000);
        const title = str(body.title, 'title', 300);
        const note = typeof body.note === 'string' ? body.note.trim().slice(0, 1000) : '';
        const keywords = Array.isArray(body.keywords)
          ? body.keywords.filter((k): k is string => typeof k === 'string' && !!k.trim()).slice(0, 20)
          : [];
        // nothing below waits until the bookmark is in, so two saves at once can't both find it missing
        const found = findBookmark(this.document.getXmlFragment(FRAGMENT), bookmarkKey(url));
        if (found) {
          const saved = savedBookmark(found);
          const merged = [...new Set([...saved.keywords, ...keywords])].slice(0, 20);
          const conflict = !!note && !!saved.note && note !== saved.note && body.replaceNote !== true;
          const newNote = note && !conflict && note !== saved.note;
          const changed = body.update !== false && !this.isOversize() && (merged.length > saved.keywords.length || !!newNote);
          if (changed) {
            this.document.transact(() => {
              if (newNote) found.setAttribute('note', note);
              if (merged.length) found.setAttribute('keywords', merged.join(', '));
            });
            await this.persist(true);
          }
          return json({ found: true, updated: changed, conflict, existing: savedBookmark(found) });
        }
        if (body.insert !== true) return json({ found: false });
        if (this.isOversize()) throw new HttpError(413, 'this page is over its size limit and cannot be edited');
        let host = '';
        try { host = new URL(url).hostname; } catch { /* ignore */ }
        const dateStr = new Date().toISOString().slice(0, 10);
        this.document.transact(() => {
          const item = new Y.XmlElement('bookmark');
          item.setAttribute('url', url);
          item.setAttribute('title', title);
          if (note) item.setAttribute('note', note);
          if (keywords.length) item.setAttribute('keywords', keywords.join(', '));
          if (host && host !== title) item.setAttribute('host', host);
          item.setAttribute('savedAt', dateStr);
          appendBlockToFragment(this.document.getXmlFragment(FRAGMENT), item);
        });
        await this.persist(true, { skipClipSync: true });
        return json({ inserted: true, url, title, keywords }, 201);
      }
      if (request.method === 'POST' && path === '/sync-clips') {
        await this.persist(true);
        return json({ synced: true });
      }
      const body = (await request.json().catch(() => ({}))) as {
        by?: string;
        userId?: string;
        versionId?: string;
        type?: string;
        from?: string;
      };
      if (request.method === 'POST' && path === '/snapshot') {
        return json(await this.snapshot('manual', body.by ?? null, body.userId ?? null), 201);
      }
      if (request.method === 'POST' && path === '/restore') {
        const row = await this.env.DB.prepare('SELECT storage_key, storage_id FROM page_versions WHERE id = ? AND page_id = ?')
          .bind(body.versionId ?? '', this.name)
          .first<{ storage_key: string; storage_id: string | null }>();
        if (!row) throw new HttpError(404, 'no such version');
        const storage = await storageById(this.env, row.storage_id);
        if (!storage) throw new HttpError(410, 'the storage holding this version was removed');
        const res = await storageClient(this.env, storage).get(row.storage_key);
        if (!res.ok) throw new HttpError(502, `version not available in storage (${res.status})`);
        const snapshot = new Uint8Array(await res.arrayBuffer());
        // Keep what's being replaced, so a restore can be undone.
        await this.snapshot('before-restore', body.by ?? null, body.userId ?? null);
        // Applied as ordinary edits, so everyone on the page sees the restore live.
        const saved = new Y.Doc();
        Y.applyUpdate(saved, snapshot);
        if (saved.share.size === 0) {
          // A version of a page that was still empty has no content to put back, and the replace helper can't cope with
          // that: restoring it means clearing the page.
          this.document.transact(() => {
            const body = this.document.getXmlFragment(FRAGMENT);
            body.delete(0, body.length);
            this.document.getMap('meta').clear();
            this.document.getMap('layouts').clear();
          });
        } else this.unstable_replaceDocument(snapshot, (key) => (key === FRAGMENT ? 'XmlFragment' : 'Map'));
        saved.destroy();
        await this.persist(true);
        return new Response(null, { status: 204 });
      }
      if (request.method === 'POST' && path === '/offload') {
        await this.persistChain.catch(() => undefined);
        if (this.isCold) return json({ offloaded: false, reason: 'already_cold' });
        if ([...this.getConnections()].length > 0) return json({ offloaded: false, reason: 'active_connections' });
        const wid = await workspaceOfPage(this.env, this.name).catch(() => '');
        if (!wid) return json({ offloaded: false, reason: 'missing_page' });
        const storage = await workspacePrimaryStorage(this.env, wid);
        if (!storage) return json({ offloaded: false, reason: 'no_storage' });
        this.ensureTables();
        await this.reindex(true);
        if ([...this.getConnections()].length > 0) return json({ offloaded: false, reason: 'active_connections' });
        const state = Y.encodeStateAsUpdate(this.document) as Uint8Array<ArrayBuffer>;
        const key = pageDocKey(wid, this.name);
        await storageClient(this.env, storage).put(key, state, 'application/octet-stream', String(state.byteLength));
        await this.env.DB.prepare(
          'UPDATE pages SET doc_bytes = ?, cold_storage_id = ?, cold_key = ?, cold_at = ? WHERE id = ?'
        ).bind(state.byteLength, storage.id, key, Date.now(), this.name).run();
        this.ctx.storage.transactionSync(() => {
          this.exec('DELETE FROM doc_chunks');
          this.exec('DELETE FROM doc_updates');
        });
        await this.ctx.storage.deleteAlarm();
        this.isCold = true;
        this.lastReportedBytes = state.byteLength;
        this.persisted = { sv: Y.encodeStateVector(this.document), hash: this.stateMark(), baseBytes: 0, updateBytes: 0, updateRows: 0 };
        this.setKv('sync_dirty', '0');
        return json({ offloaded: true, bytes: state.byteLength, key });
      }
      if (request.method === 'POST' && path === '/notify') {
        // `from` is the browser tab that made the change: it already has the result and skips the refresh.
        this.broadcastCustomMessage(JSON.stringify({ type: body.type ?? 'refresh', ...(body.from ? { from: body.from } : {}) }));
        return new Response(null, { status: 204 });
      }
      return new Response('Not Found', { status: 404 });
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      throw err;
    }
  }
}

/** Small non-cryptographic hash (cyrb53), to tell whether text changed without storing it. */
function hashText(text: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${text.length}:${(4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36)}`;
}

function appendBlockToFragment(frag: Y.XmlFragment, blockEl: Y.XmlElement): void {
  const first = frag.length > 0 ? frag.get(0) : null;
  const container = new Y.XmlElement('blockContainer');
  container.setAttribute('id', newId());
  container.insert(0, [blockEl]);
  if (first instanceof Y.XmlElement && first.nodeName === 'blockGroup') {
    first.push([container]);
  } else if (frag.length === 0) {
    const group = new Y.XmlElement('blockGroup');
    group.insert(0, [container]);
    frag.insert(0, [group]);
  } else {
    frag.push([container]);
  }
}

function findBookmark(node: Y.XmlFragment | Y.XmlElement, key: string): Y.XmlElement | null {
  for (const child of node.toArray()) {
    if (!(child instanceof Y.XmlElement)) continue;
    if (child.nodeName === 'bookmark') {
      const url = child.getAttribute('url');
      if (url && bookmarkKey(url) === key) return child;
      continue;
    }
    const inside = findBookmark(child, key);
    if (inside) return inside;
  }
  return null;
}

const savedBookmark = (el: Y.XmlElement): SavedBookmark => ({
  url: el.getAttribute('url') ?? '',
  title: el.getAttribute('title') ?? '',
  note: el.getAttribute('note') ?? '',
  keywords: (el.getAttribute('keywords') ?? '').split(',').map((k) => k.trim()).filter(Boolean),
  savedAt: el.getAttribute('savedAt') ?? '',
});

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

const PRESERVED_BLOCK_TAGS = new Set(['pdf', 'html', 'image', 'video', 'audio', 'file', 'table']);

function hasPreservedBlock(node: Y.XmlElement | Y.XmlText): boolean {
  if (!(node instanceof Y.XmlElement)) return false;
  if (PRESERVED_BLOCK_TAGS.has(node.nodeName)) return true;
  for (const child of node.toArray()) {
    if (child instanceof Y.XmlElement && hasPreservedBlock(child)) return true;
  }
  return false;
}

/** Extract editable plain text paragraphs from a BlockNote Y.XmlFragment while skipping embedded media blocks. */
export function extractEditableBody(frag: Y.XmlFragment): { content: string; preservedMediaCount: number } {
  const first = frag.length > 0 ? frag.get(0) : null;
  const list = first instanceof Y.XmlElement && first.nodeName === 'blockGroup' ? first.toArray() : frag.toArray();
  const lines: string[] = [];
  let preservedMediaCount = 0;
  for (const child of list) {
    if (child instanceof Y.XmlElement && hasPreservedBlock(child)) {
      preservedMediaCount++;
      continue;
    }
    if (child instanceof Y.XmlElement || child instanceof Y.XmlText) {
      lines.push(fragmentText(child));
    }
  }
  return { content: lines.join('\n'), preservedMediaCount };
}

/** Replace editable text blocks inside a BlockNote Y.XmlFragment while preserving embedded media/file blocks. */
export function replaceEditableBody(frag: Y.XmlFragment, nextContent: string): void {
  const first = frag.length > 0 ? frag.get(0) : null;
  let group: Y.XmlElement;
  if (first instanceof Y.XmlElement && first.nodeName === 'blockGroup') {
    group = first;
  } else {
    group = new Y.XmlElement('blockGroup');
    if (frag.length > 0) frag.delete(0, frag.length);
    frag.insert(0, [group]);
  }

  const editableIndices: number[] = [];
  const children = group.toArray();
  for (let i = 0; i < children.length; i++) {
    const child = children[i];
    if (child instanceof Y.XmlElement && hasPreservedBlock(child)) continue;
    editableIndices.push(i);
  }
  const insertAt = editableIndices.length ? editableIndices[0]! : 0;
  for (let i = editableIndices.length - 1; i >= 0; i--) {
    group.delete(editableIndices[i]!, 1);
  }

  const normalized = nextContent.replace(/\r\n/g, '\n');
  const lines = normalized.length === 0 ? [''] : normalized.split('\n');
  const nodes = lines.map((line) => {
    const container = new Y.XmlElement('blockContainer');
    container.setAttribute('id', newId());
    const paragraph = new Y.XmlElement('paragraph');
    if (line) paragraph.insert(0, [new Y.XmlText(line)]);
    container.insert(0, [paragraph]);
    return container;
  });
  group.insert(Math.min(insertAt, group.length), nodes);
}

/** Plain text of a BlockNote document, one line per block, for search. */
export function fragmentText(node: Y.XmlFragment | Y.XmlElement | Y.XmlText): string {
  if (node instanceof Y.XmlText) {
    return (node.toDelta() as { insert: unknown }[])
      .map((d) => (typeof d.insert === 'string' ? d.insert : ''))
      .join('');
  }
  if (node instanceof Y.XmlElement && node.nodeName === 'bookmark') {
    const title = String(node.getAttribute('title') ?? '');
    const url = String(node.getAttribute('url') ?? '');
    const host = String(node.getAttribute('host') ?? '');
    const savedAt = String(node.getAttribute('savedAt') ?? '');
    const note = String(node.getAttribute('note') ?? '');
    const tags = formatHashtags(node.getAttribute('keywords'));
    return [title, url, host, savedAt, tags, note].filter(Boolean).join(' ');
  }
  const parts: string[] = [];
  for (const child of node.toArray()) {
    if (child instanceof Y.XmlText || child instanceof Y.XmlElement) {
      const text = fragmentText(child);
      if (text) parts.push(text);
    }
  }
  return parts.join('\n');
}

/**
 * Mirrors edited bookmark cards and clipped HTML metadata (keywords, title, URL, note) from the
 * live Yjs document into D1 `web_clips` so keyword filters and clip search always stay current.
 */
async function syncWebClipsForPage(env: Env, pageId: string, clips: DocumentClipMeta[]): Promise<void> {
  const bookmarkBlocks = clips.filter((c): c is Extract<DocumentClipMeta, { kind: 'bookmark' }> => c.kind === 'bookmark');
  const htmlBlocks = clips.filter((c): c is Extract<DocumentClipMeta, { kind: 'html' }> => c.kind === 'html');

  const { results: existing } = await env.DB.prepare(
    `SELECT id, kind, title, url, file_url, note, keywords_json
     FROM web_clips
     WHERE page_id = ?
     ORDER BY created_at ASC, id ASC`
  )
    .bind(pageId)
    .all<{
      id: string;
      kind: 'bookmark' | 'html';
      title: string;
      url: string;
      file_url: string;
      note: string;
      keywords_json: string;
    }>();

  if (!existing.length && !bookmarkBlocks.length) return;

  const stmts: D1PreparedStatement[] = [];
  const usedBmIds = new Set<string>();
  const bmRows = existing.filter((r) => r.kind === 'bookmark');
  const unmatchedBlocks: typeof bookmarkBlocks = [];
  const paired: { row: (typeof bmRows)[number]; block: (typeof bookmarkBlocks)[number] }[] = [];

  // Pass 1: exact URL match.
  for (const block of bookmarkBlocks) {
    const match = bmRows.find((r) => !usedBmIds.has(r.id) && r.url === block.url);
    if (match) {
      usedBmIds.add(match.id);
      paired.push({ row: match, block });
    } else {
      unmatchedBlocks.push(block);
    }
  }
  // Pass 2: exact title match (when URL was edited).
  const stillUnmatched: typeof bookmarkBlocks = [];
  for (const block of unmatchedBlocks) {
    const match = bmRows.find((r) => !usedBmIds.has(r.id) && r.title === block.title);
    if (match) {
      usedBmIds.add(match.id);
      paired.push({ row: match, block });
    } else {
      stillUnmatched.push(block);
    }
  }
  // Pass 3: single remaining bookmark edited in both title and URL.
  const remainingRows = bmRows.filter((r) => !usedBmIds.has(r.id));
  if (stillUnmatched.length === 1 && remainingRows.length === 1) {
    usedBmIds.add(remainingRows[0]!.id);
    paired.push({ row: remainingRows[0]!, block: stillUnmatched.shift()! });
  }

  for (const { row, block } of paired) {
    const kwJson = JSON.stringify(block.keywords);
    if (row.title !== block.title || row.url !== block.url || row.note !== block.note || row.keywords_json !== kwJson) {
      stmts.push(
        env.DB.prepare('UPDATE web_clips SET title = ?, url = ?, note = ?, keywords_json = ? WHERE id = ?')
          .bind(block.title, block.url, block.note, kwJson, row.id)
      );
    }
  }

  if (stillUnmatched.length) {
    const meta = await env.DB.prepare(
      'SELECT p.project_id, pr.workspace_id FROM pages p JOIN projects pr ON pr.id = p.project_id WHERE p.id = ?'
    )
      .bind(pageId)
      .first<{ project_id: string; workspace_id: string }>();
    if (meta) {
      const now = Date.now();
      for (const block of stillUnmatched) {
        stmts.push(
          env.DB.prepare(
            `INSERT INTO web_clips (id, workspace_id, project_id, page_id, kind, title, url, file_url, file_name, keywords_json, note, created_by, created_at)
             VALUES (?, ?, ?, ?, 'bookmark', ?, ?, '', '', ?, ?, NULL, ?)`
          ).bind(newId(), meta.workspace_id, meta.project_id, pageId, block.title, block.url, JSON.stringify(block.keywords), block.note, now)
        );
      }
    }
  }

  // Update metadata for already-indexed clipped HTML rows only (never auto-index plain HTML attachments).
  const usedHtmlIds = new Set<string>();
  const htmlRows = existing.filter((r) => r.kind === 'html');
  for (const block of htmlBlocks) {
    const match = htmlRows.find((r) => !usedHtmlIds.has(r.id) && r.file_url === block.fileUrl)
      ?? (block.sourceUrl ? htmlRows.find((r) => !usedHtmlIds.has(r.id) && r.url === block.sourceUrl) : undefined);
    if (!match) continue;
    usedHtmlIds.add(match.id);
    const kwJson = JSON.stringify(block.keywords);
    if (match.note !== block.caption || match.keywords_json !== kwJson) {
      stmts.push(
        env.DB.prepare('UPDATE web_clips SET note = ?, keywords_json = ? WHERE id = ?')
          .bind(block.caption, kwJson, match.id)
      );
    }
  }

  if (stmts.length) await env.DB.batch(stmts);
}
