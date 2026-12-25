// The editor says when it has a page on screen, so the simple first view of it (PagePreview) can step aside.
const EVENT = 'cloud-doc-page-ready';
let shown = false;

/** Whether the editor has already been on screen since the app was opened (its code is here: no preview needed). */
export const editorShown = () => shown;

/** `failed`: the page screen couldn't be shown at all, so the preview must get out of the way of the message. */
export function announcePageReady(failed = false) {
  if (!failed) shown = true;
  window.dispatchEvent(new Event(EVENT));
}

export function onPageReady(fn: () => void) {
  window.addEventListener(EVENT, fn);
  return () => window.removeEventListener(EVENT, fn);
}

// The reader says when a page's text is on screen, so what can wait (the sidebar's contents) renders after it.
const DRAWN = 'cloud-doc-reader-drawn';

export function announceReaderDrawn() {
  window.dispatchEvent(new Event(DRAWN));
}

export function onReaderDrawn(fn: () => void) {
  window.addEventListener(DRAWN, fn);
  return () => window.removeEventListener(DRAWN, fn);
}
