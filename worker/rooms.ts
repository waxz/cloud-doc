import { getServerByName } from 'partyserver';
import type { ColdPage } from './access.js';
import type { Env } from './env.js';
import { HttpError } from './http.js';
import { storageById, storageClient } from './storage.js';

/** The live-editing room (Durable Object) of a page. */
export const room = (env: Env, pageId: string) => {
  if (!env.PageRoom) {
    throw new HttpError(503, 'PageRoom Durable Object binding is not configured');
  }
  return getServerByName(env.PageRoom, pageId);
};

/** Sends an internal request to a page's room (see PageRoom.onRequest). */
export async function tellRoom(env: Env, pageId: string, path: string, body: unknown): Promise<Response> {
  if (path === '/notify') {
    const row = await env.DB.prepare('SELECT cold_at FROM pages WHERE id = ?').bind(pageId).first<{ cold_at: number | null }>();
    if (row?.cold_at != null) return new Response(null, { status: 204 });
  }
  const stub = await room(env, pageId);
  return stub.fetch(
    new Request(`http://room${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    })
  );
}

/** The page's document as Yjs bytes (for workspace backups and guest reads). Skips waking cold DOs when offloaded to storage. */
export async function exportRoom(env: Env, pageId: string, known?: ColdPage | null): Promise<Uint8Array<ArrayBuffer>> {
  const cold =
    known !== undefined
      ? known
      : await env.DB.prepare('SELECT cold_storage_id, cold_key FROM pages WHERE id = ? AND cold_at IS NOT NULL')
          .bind(pageId)
          .first<ColdPage>();
  if (cold?.cold_storage_id && cold.cold_key) {
    const s = await storageById(env, cold.cold_storage_id);
    if (s) {
      const r = await storageClient(env, s).get(cold.cold_key).catch(() => null);
      if (r?.ok) return new Uint8Array(await r.arrayBuffer());
    }
  }
  const res = await (await room(env, pageId)).fetch(new Request('http://room/export'));
  if (!res.ok) throw new Error(`room export failed (${res.status})`);
  return new Uint8Array(await res.arrayBuffer());
}

export interface RoomRewrite {
  fileMap?: Record<string, string>;
  pageMap?: Record<string, string>;
  oldWid?: string;
  newWid?: string;
  oldPageId?: string;
  title?: string;
}

/** Fills a (new) page's room with Yjs bytes from a backup or copy. */
export async function loadRoom(
  env: Env,
  pageId: string,
  state: Uint8Array,
  from?: { workspaceId: string; oldPageId: string },
  rewrite?: RoomRewrite
): Promise<void> {
  const q = from ? `?wid=${encodeURIComponent(from.workspaceId)}&old=${encodeURIComponent(from.oldPageId)}` : '';
  const headers: Record<string, string> = {};
  let body: Uint8Array<ArrayBuffer>;
  if (rewrite) {
    const rwBytes = new TextEncoder().encode(JSON.stringify(rewrite));
    const framed = new Uint8Array(4 + rwBytes.byteLength + state.byteLength);
    new DataView(framed.buffer).setUint32(0, rwBytes.byteLength, false);
    framed.set(rwBytes, 4);
    framed.set(state, 4 + rwBytes.byteLength);
    headers['content-type'] = 'application/vnd.cloud-doc.load';
    body = framed;
  } else {
    body = state as Uint8Array<ArrayBuffer>;
  }
  const res = await (await room(env, pageId)).fetch(new Request(`http://room/load${q}`, { method: 'PUT', headers, body }));
  if (!res.ok) throw new Error(`room import failed (${res.status})`);
}
