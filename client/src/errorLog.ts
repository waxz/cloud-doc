/** Failures seen by this tab, kept in memory only (nothing is sent anywhere). */
export interface BrowserError {
  at: number;
  context: string;
  message: string;
  count: number;
}

const KEEP = 50;
let entries: BrowserError[] = [];

export function noteBrowserError(context: string, message: string): void {
  const clean = (text: string) => text.replace(/\/(share|shares|register|recover|links)\/[^/\s?]+/g, '/$1/:token').slice(0, 500);
  const next = { at: Date.now(), context: clean(context), message: clean(message), count: 1 };
  const same = entries.find((e) => e.context === next.context && e.message === next.message);
  if (same) next.count = same.count + 1;
  entries = [next, ...entries.filter((e) => e !== same)].slice(0, KEEP);
}

export const browserErrors = (): BrowserError[] => entries;

export function clearBrowserErrors(): void {
  entries = [];
}

export function watchBrowserErrors(): void {
  window.addEventListener('error', (e) => noteBrowserError('script', e.message));
  window.addEventListener('unhandledrejection', (e) =>
    noteBrowserError('unhandled', e.reason instanceof Error ? e.reason.message : String(e.reason))
  );
}
