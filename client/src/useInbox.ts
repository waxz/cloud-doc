import { useCallback, useEffect, useState } from 'react';
import { api, type Notification } from './api';

/**
 * The mentions of the signed-in user. Refreshed when the tab comes back and every five minutes while it is
 * in front (each request counts against the server's daily allowance).
 */
export function useInbox() {
  const [items, setItems] = useState<Notification[]>([]);
  const load = useCallback(() => api.inbox().then((r) => setItems(r.notifications)), []);
  useEffect(() => {
    const refresh = () => {
      if (document.visibilityState === 'visible') load().catch(() => undefined);
    };
    refresh();
    const timer = window.setInterval(refresh, 5 * 60_000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [load]);
  const markRead = (ids: string[]) => {
    const now = Date.now();
    setItems((list) => list.map((n) => (ids.includes(n.id) ? { ...n, read_at: n.read_at ?? now } : n)));
    return Promise.all(ids.map((id) => api.setNotificationRead(id, true)));
  };
  return { items, unread: items.filter((n) => !n.read_at).length, load, markRead };
}
