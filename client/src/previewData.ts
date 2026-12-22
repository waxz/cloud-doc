import { api } from './api';
import { readCachedPage } from './cache';

export interface PreviewData {
  snapshot: Uint8Array;
  updatedAt?: number;
}

const requests = new Map<string, Promise<PreviewData | null>>();

/** The page's content for the first view: this browser's copy if it has one, else the server's. Null if neither. */
export function previewData(pageId: string): Promise<PreviewData | null> {
  let request = requests.get(pageId);
  if (!request) {
    request = readCachedPage(pageId)
      .then(async (cached) =>
        cached?.snapshot?.byteLength ? { snapshot: cached.snapshot, updatedAt: cached.updatedAt } : { snapshot: await api.pageSnapshot(pageId) }
      )
      .catch(() => null);
    requests.set(pageId, request);
    // Only for the moment of opening; later visits must not see an old copy from here.
    void request.then(() => setTimeout(() => requests.delete(pageId), 10_000));
  }
  return request;
}
