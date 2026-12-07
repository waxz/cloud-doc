import { ActionIcon, Button, Group, Text } from '@mantine/core';
import { IconLayoutSidebarRight, IconX } from '@tabler/icons-react';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { api, type Comment, type RegisteredMember, type Role, type User } from './api';
import { Thread } from './CommentsPanel';
import { errorText } from './util';

/** `below`: the marker is text in the page, so the card goes under it; otherwise it is in the margin and the card goes to its left. */
interface Anchor { id: string; left: number; top: number; right: number; bottom: number; below?: boolean }

const WIDTH = 360;

/**
 * One comment thread as a card next to its marker in the page: opened by a click on a highlight, a margin
 * comment or its bubble. It is the same card as in the panel (reply, resolve, edit, delete), and a button opens
 * the whole panel.
 */
export function ThreadPopover({ pageId, me, role, dark = false, onOpenPanel, onError }: {
  pageId: string;
  me: User | null;
  role: Role;
  dark?: boolean;
  onOpenPanel: (commentId: string) => void;
  onError: (message: string) => void;
}) {
  const [anchor, setAnchor] = useState<Anchor | null>(null);
  const [comments, setComments] = useState<Comment[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [members, setMembers] = useState<RegisteredMember[]>([]);
  const box = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ left: number; top: number; width: number } | null>(null);

  const load = useCallback(() => {
    setLoaded(false);
    return api.comments(pageId).then(
      (rows) => {
        setComments(rows);
        setLoaded(true);
      },
      (e) => onError(errorText(e))
    );
  }, [pageId, onError]);

  useEffect(() => {
    const peek = (event: Event) => {
      const detail = (event as CustomEvent<Anchor>).detail;
      if (!detail?.id) return;
      // the same marker again closes it; clear loaded synchronously so stale comments from an earlier open never dismiss a new thread
      setLoaded(false);
      setAnchor((current) => (current && current.id === detail.id ? null : detail));
    };
    window.addEventListener('cloud-doc-peek-comment', peek);
    return () => window.removeEventListener('cloud-doc-peek-comment', peek);
  }, []);

  useEffect(() => {
    if (!anchor) {
      setLoaded(false);
      return;
    }
    void load();
    const loadMembers = () => api.commentMembers(pageId).then(setMembers, () => undefined);
    loadMembers();
    window.addEventListener('cloud-doc-comments-changed', load);
    window.addEventListener('cloud-doc-members-changed', loadMembers);
    const close = (event: MouseEvent | KeyboardEvent) => {
      if (event instanceof KeyboardEvent) {
        if (event.key === 'Escape') setAnchor(null);
        return;
      }
      const target = event.target as Element | null;
      // clicks inside the card, on a marker (which decides for itself) or in a menu belonging to the card don't close it
      if (target?.closest?.('.thread-popover, .comment-brief, .comment-bubble, .mantine-Menu-dropdown, .mantine-Popover-dropdown, .bn-suggestion-menu')) return;
      setAnchor(null);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('cloud-doc-comments-changed', load);
      window.removeEventListener('cloud-doc-members-changed', loadMembers);
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [anchor, pageId, load]);

  // Margin cards expand in place in the right column; inline highlight clicks open right below the passage.
  useLayoutEffect(() => {
    if (!anchor || !box.current) return setPlace(null);
    const width = anchor.below
      ? Math.min(WIDTH, window.innerWidth - 16)
      : Math.max(anchor.right - anchor.left, Math.min(WIDTH, window.innerWidth - anchor.left - 12));
    const height = box.current.offsetHeight;
    const wantLeft = anchor.below ? anchor.left - width / 2 : anchor.left;
    const left = Math.max(8, Math.min(wantLeft, window.innerWidth - width - 8));
    const wantTop = anchor.below ? anchor.bottom + 8 : anchor.top;
    const top = Math.max(60, Math.min(wantTop, window.innerHeight - height - 12));
    setPlace({ left, top, width });
  }, [anchor, comments]);

  const root = anchor ? (comments.find((c) => c.id === anchor.id && c.id === c.thread_id) ?? comments.find((c) => c.id === anchor.id)) : undefined;
  const thread = root && comments.find((c) => c.id === root.thread_id);
  useEffect(() => {
    if (anchor && loaded && !thread) setAnchor(null);
  }, [anchor, loaded, thread]);

  if (!anchor) return null;
  if (loaded && !thread) return null;
  const run = async (action: () => Promise<unknown>) => {
    try {
      await action();
      window.dispatchEvent(new CustomEvent('cloud-doc-comments-changed'));
      return true;
    } catch (e) {
      onError(errorText(e));
      return false;
    }
  };

  return (
    <div ref={box} className={`thread-popover${anchor.below ? '' : ' is-expanded-side'}`} style={{ left: place?.left ?? -9999, top: place?.top ?? 0, width: place?.width ?? WIDTH, maxWidth: 'calc(100vw - 16px)', visibility: place ? 'visible' : 'hidden' }} role="dialog" aria-label="Comment thread">
      <Group justify="space-between" mb={6} wrap="nowrap">
        <Button size="compact-xs" variant="light" leftSection={<IconLayoutSidebarRight size={14} />} onClick={() => { onOpenPanel(anchor.id); setAnchor(null); }}>
          Open all comments
        </Button>
        <ActionIcon size="sm" variant="subtle" color="gray" aria-label="Close" onClick={() => setAnchor(null)}><IconX size={14} /></ActionIcon>
      </Group>
      {thread ? (
        <Thread
          root={thread}
          replies={comments.filter((c) => c.thread_id === thread.id && c.id !== thread.id)}
          focused={false}
          me={me}
          role={role}
          dark={dark}
          run={run}
          pageId={pageId}
          members={members}
          token={null}
          onToken={() => undefined}
        />
      ) : (
        <Text size="sm" c="dimmed">Loading…</Text>
      )}
    </div>
  );
}
