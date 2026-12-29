// Telling whether two addresses are the same bookmark, and finding one that is already saved.

/** Query parameters that say how someone arrived, not what they arrived at. */
const TRACKING = /^(utm_\w+|fbclid|gclid|dclid|gbraid|wbraid|msclkid|yclid|igshid|mc_cid|mc_eid|_hsenc|_hsmi)$/i;

/**
 * What two addresses of one bookmark have in common: without `http` vs `https`, a trailing slash, tracking parameters,
 * the order of the others, or an anchor within the page. A fragment that is an app's route (`#/…`, `#!…`) is kept.
 */
export function bookmarkKey(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return raw.trim();
  }
  const query = [...url.searchParams].filter(([name]) => !TRACKING.test(name)).sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0));
  const path = url.pathname.replace(/\/+$/, '');
  const route = url.hash.includes('/') || url.hash.startsWith('#!') ? url.hash : '';
  return `${url.host}${path}${query.length ? `?${new URLSearchParams(query)}` : ''}${route}`;
}

export interface SavedBookmark {
  url: string;
  title: string;
  note: string;
  keywords: string[];
  savedAt: string;
}
