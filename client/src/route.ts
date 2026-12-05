import { useEffect, useState } from 'react';

export type Route =
  | { name: 'home' }
  | { name: 'workspace'; wid: string; pageId?: string; commentId?: string }
  | { name: 'share'; token: string; pageId?: string }
  | { name: 'register'; token: string }
  | { name: 'recover'; token: string }
  | { name: 'admin-register' };

export function parse(path: string): Route {
  let m = /^\/w\/([\w-]+)(?:\/p\/([\w-]+))?\/?$/.exec(path);
  if (m) return { name: 'workspace', wid: m[1]!, pageId: m[2], commentId: new URLSearchParams(window.location.search).get('comment') ?? undefined };
  m = /^\/s\/([\w-]+)(?:\/([\w-]+))?\/?$/.exec(path);
  if (m) return { name: 'share', token: m[1]!, pageId: m[2] };
  m = /^\/register\/([\w-]+)\/?$/.exec(path);
  if (m) return { name: 'register', token: m[1]! };
  m = /^\/recover\/([\w-]+)\/?$/.exec(path);
  if (m) return { name: 'recover', token: m[1]! };
  if (/^\/admin-register\/?$/.test(path)) return { name: 'admin-register' };
  return { name: 'home' };
}

export const href = {
  workspace: (wid: string, pageId?: string, commentId?: string) =>
    pageId ? `/w/${wid}/p/${pageId}${commentId ? `?comment=${encodeURIComponent(commentId)}` : ''}` : `/w/${wid}`,
  share: (token: string, pageId?: string) => (pageId ? `/s/${token}/${pageId}` : `/s/${token}`),
  register: (token: string) => `/register/${token}`,
  recover: (token: string) => `/recover/${token}`,
  adminRegister: () => '/admin-register',
};

export function navigate(to: string, replace = false): void {
  if (to === window.location.pathname + window.location.search) return;
  window.history[replace ? 'replaceState' : 'pushState'](null, '', to);
  window.dispatchEvent(new PopStateEvent('popstate'));
}

export function useRoute(): Route {
  const [route, setRoute] = useState(() => parse(window.location.pathname));
  useEffect(() => {
    const on = () => setRoute(parse(window.location.pathname));
    window.addEventListener('popstate', on);
    return () => window.removeEventListener('popstate', on);
  }, []);
  return route;
}
