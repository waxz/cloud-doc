// Opening the app on a page's address: fetch the editor's code and the page's details right away, alongside the
// sign-in check, instead of one after the other once each earlier step has finished.
import { api } from './api';
import { loadPageView } from './pageCode';
import { loadPreview } from './previewCode';
import { previewData } from './previewData';

let early: { id: string; page: ReturnType<typeof api.page> } | undefined;

export function startPageEarly() {
  const id = /^\/w\/[^/]+\/p\/([^/]+)\/?$/.exec(window.location.pathname)?.[1];
  if (!id) return;
  // A failure here is reported by whoever asks for the same thing next.
  // The editor's code is only fetched now for a link to a comment; otherwise PageReader decides whether it is needed.
  if (new URLSearchParams(window.location.search).has('comment')) loadPageView().catch(() => {});
  loadPreview().catch(() => {});
  void previewData(id);
  const page = api.page(id);
  page.catch(() => {});
  early = { id, page };
}

/** The request already made for this page, handed out once. */
export function takeEarlyPage(id: string) {
  if (early?.id !== id) return undefined;
  const { page } = early;
  early = undefined;
  return page;
}
