import { getServerByName } from 'partyserver';
import type { Env } from './env.js';
import { storageById, storageClient } from './storage.js';

/** The live-editing room (Durable Object) of a page. */
export const room = (env: Env, pageId: string) => getServerByName(env.PageRoom, pageId);

/** Sends an internal request to a page's room (see PageRoom.onRequest). */
export async function tellRoom(env: Env, pageId: string, path: string, body: unknown): Promise<Response> {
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
export async function exportRoom(env: Env, pageId: string): Promise<Uint8Array<ArrayBuffer>> {
  const cold = await env.DB.prepare('SELECT cold_storage_id, cold_key FROM pages WHERE id = ? AND cold_at IS NOT NULL')
    .bind(pageId)
    .first<{ cold_storage_id: string | null; cold_key: string | null }>();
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
  const q = from ? `?wid=${from.workspaceId}&old=${encodeURIComponent(from.oldPageId)}` : '';
  const headers: Record<string, string> = {};
  if (rewrite) headers['x-rewrite'] = JSON.stringify(rewrite);
  const res = await (await room(env, pageId)).fetch(new Request(`http://room/load${q}`, { method: 'PUT', headers, body: state as Uint8Array<ArrayBuffer> }));
  if (!res.ok) throw new Error(`room import failed (${res.status})`);
}
