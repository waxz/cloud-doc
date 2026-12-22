import { Button, Group, Modal, Stack, Text, UnstyledButton } from '@mantine/core';
import { useCallback, useEffect, useState } from 'react';
import { api, type Notification } from './api';
import { errorText, timeAgo } from './util';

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

export function InboxDialog({ opened, onClose, inbox, onOpen, onError }: {
  opened: boolean;
  onClose: () => void;
  inbox: ReturnType<typeof useInbox>;
  onOpen: (notification: Notification) => void;
  onError: (message: string) => void;
}) {
  const { items, unread, load, markRead } = inbox;
  const report = (e: unknown) => onError(errorText(e));
  useEffect(() => {
    if (opened) load().catch(report);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened, load]);

  return (
    <Modal opened={opened} onClose={onClose} title="Inbox" size="md">
      {!items.length ? (
        <Text size="sm" c="dimmed">Nothing yet. When someone mentions you in a comment, it appears here.</Text>
      ) : (
        <Stack gap={4}>
          {unread > 0 && (
            <Group justify="flex-end">
              <Button size="compact-xs" variant="subtle" onClick={() => markRead(items.filter((n) => !n.read_at).map((n) => n.id)).catch(report)}>
                Mark all as read
              </Button>
            </Group>
          )}
          {items.map((n) => (
            <UnstyledButton
              key={n.id}
              className={`inbox-row${n.read_at ? '' : ' is-unread'}`}
              onClick={() => {
                if (!n.read_at) markRead([n.id]).catch(report);
                onOpen(n);
              }}
            >
              <Text size="sm">
                <b>{n.author_name}</b> mentioned you in <b>{n.page_title || 'Untitled'}</b>
              </Text>
              <Text size="xs" c="dimmed" lineClamp={2}>{n.body}</Text>
              <Text size="xs" c="dimmed">{timeAgo(n.created_at)}</Text>
            </UnstyledButton>
          ))}
        </Stack>
      )}
    </Modal>
  );
}
