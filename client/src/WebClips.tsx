import { ActionIcon, Anchor, Badge, Button, Group, Loader, Modal, SegmentedControl, Stack, Text, TextInput, Tooltip } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { IconBookmark, IconExternalLink, IconFileText, IconSearch, IconTrash, IconWorld } from '@tabler/icons-react';
import { useCallback, useEffect, useState } from 'react';
import { api, type WebClip } from './api';
import { errorText, timeAgo } from './util';

/**
 * Browse, filter, and search saved bookmarks and scraped HTML snapshots across a workspace.
 */
export function WebClips({
  workspaceId,
  opened,
  keywordRequest,
  onClose,
  onOpenPage,
  onError,
}: {
  workspaceId: string;
  opened: boolean;
  keywordRequest?: { keyword: string; n: number } | null;
  onClose: () => void;
  onOpenPage: (id: string) => void;
  onError: (message: string) => void;
}) {
  const phone = useMediaQuery('(max-width: 48em)');
  const [clips, setClips] = useState<WebClip[] | null>(null);
  const [keywords, setKeywords] = useState<{ keyword: string; count: number }[]>([]);
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<'all' | 'bookmark' | 'html'>('all');
  const [selectedKeyword, setSelectedKeyword] = useState('');

  useEffect(() => {
    if (keywordRequest?.keyword) {
      setSelectedKeyword(keywordRequest.keyword.replace(/^#+/, '').toLocaleLowerCase());
      setKind('all');
    }
  }, [keywordRequest]);

  const load = useCallback(() => {
    return api
      .workspaceClips(workspaceId, {
        q: query.trim() || undefined,
        kind,
        keyword: selectedKeyword || undefined,
      })
      .then(
        (res) => {
          setClips(res.clips);
          setKeywords(res.keywords);
        },
        (e) => onError(errorText(e))
      );
  }, [workspaceId, query, kind, selectedKeyword, onError]);

  useEffect(() => {
    if (!opened) return;
    const t = setTimeout(() => void load(), query ? 150 : 0);
    return () => clearTimeout(t);
  }, [opened, load, query]);

  const remove = async (clip: WebClip) => {
    try {
      await api.deleteClip(clip.id);
      void load();
    } catch (e) {
      onError(errorText(e));
    }
  };

  return (
    <Modal opened={opened} onClose={onClose} title="Bookmarks & Scraped HTML" size="xl" fullScreen={phone}>
      <Stack gap="sm">
        <Group wrap="wrap" align="center" gap="xs">
          <TextInput
            style={{ flex: 1, minWidth: 180 }}
            size="xs"
            placeholder="Search bookmarks, HTML, URLs, or #keywords…"
            leftSection={<IconSearch size={14} />}
            value={query}
            onChange={(e) => setQuery(e.currentTarget.value)}
          />
          <SegmentedControl
            size="xs"
            fullWidth={phone}
            value={kind}
            onChange={(v) => setKind(v as typeof kind)}
            data={[
              { value: 'all', label: 'All' },
              { value: 'bookmark', label: 'Bookmarks' },
              { value: 'html', label: 'HTML' },
            ]}
          />
        </Group>

        {(keywords.length > 0 || selectedKeyword) && (
          <Group gap={6} wrap="wrap">
            {selectedKeyword && (
              <Button size="compact-xs" variant="subtle" onClick={() => setSelectedKeyword('')}>
                Clear #{selectedKeyword}
              </Button>
            )}
            {keywords.slice(0, 24).map((kw) => {
              const active = selectedKeyword === kw.keyword;
              return (
                <Badge
                  key={kw.keyword}
                  size="sm"
                  variant={active ? 'filled' : 'light'}
                  color={active ? 'blue' : 'gray'}
                  style={{ cursor: 'pointer' }}
                  onClick={() => setSelectedKeyword(active ? '' : kw.keyword)}
                >
                  #{kw.keyword} ({kw.count})
                </Badge>
              );
            })}
          </Group>
        )}

        {!clips ? (
          <Loader size="sm" />
        ) : clips.length === 0 ? (
          <Text size="sm" c="dimmed">
            {query || kind !== 'all' || selectedKeyword
              ? 'No matching bookmarks or HTML snapshots.'
              : 'No saved bookmarks or scraped HTML pages yet. Save them from the Cloud Doc browser extension.'}
          </Text>
        ) : (
          clips.map((c) => {
            const isHtml = c.kind === 'html';
            const externalHref = /^https?:\/\//i.test(c.url) ? c.url : '';
            return (
              <div key={c.id} className="file-row workspace-file">
                <Group gap="xs" wrap={phone ? 'wrap' : 'nowrap'} justify="space-between" align="flex-start">
                  <Group gap="xs" wrap="nowrap" align="flex-start" style={{ flex: 1, minWidth: phone ? '100%' : 180 }}>
                    <div className="file-icon-box">
                      {isHtml ? <IconWorld size={18} stroke={1.6} /> : <IconBookmark size={18} stroke={1.6} />}
                    </div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <Group gap={6} wrap="wrap" align="center">
                        <Anchor
                          component="button"
                          type="button"
                          size="sm"
                          fw={600}
                          ta="left"
                          onClick={() => {
                            onOpenPage(c.page_id);
                            onClose();
                          }}
                        >
                          {c.title || 'Untitled'}
                        </Anchor>
                        <Badge size="xs" variant="light" color={isHtml ? 'teal' : 'blue'}>
                          {isHtml ? 'HTML' : 'Bookmark'}
                        </Badge>
                      </Group>
                      {externalHref && (
                        <Text size="xs" c="dimmed" truncate="end">
                          {externalHref}
                        </Text>
                      )}
                      {c.note && (
                        <Text size="xs" c="dimmed" mt={2}>
                          {c.note}
                        </Text>
                      )}
                      <Group gap={6} mt={4} wrap="wrap" align="center">
                        <Text size="xs" c="dimmed">
                          {c.project_name ? `${c.project_name} / ` : ''}
                          {c.page_title} · {timeAgo(c.created_at)}
                        </Text>
                        {c.keywords.map((kw) => (
                          <Badge
                            key={kw}
                            size="xs"
                            variant={selectedKeyword === kw ? 'filled' : 'outline'}
                            style={{ cursor: 'pointer' }}
                            onClick={() => setSelectedKeyword(selectedKeyword === kw ? '' : kw)}
                          >
                            #{kw}
                          </Badge>
                        ))}
                      </Group>
                    </div>
                  </Group>

                  <Group gap={4} wrap="nowrap" style={{ flex: 'none' }}>
                    <Tooltip label="Open in Cloud Doc page">
                      <ActionIcon
                        variant="default"
                        aria-label={`Open ${c.title} in Cloud Doc`}
                        onClick={() => {
                          onOpenPage(c.page_id);
                          onClose();
                        }}
                      >
                        <IconFileText size={16} />
                      </ActionIcon>
                    </Tooltip>
                    {externalHref && (
                      <Tooltip label="Open source URL">
                        <ActionIcon
                          component="a"
                          href={externalHref}
                          target="_blank"
                          rel="noopener noreferrer"
                          variant="default"
                          aria-label={`Open URL for ${c.title}`}
                        >
                          <IconExternalLink size={16} />
                        </ActionIcon>
                      </Tooltip>
                    )}
                    {c.can_delete && (
                      <Tooltip label="Remove from index">
                        <ActionIcon
                          variant="light"
                          color="red"
                          aria-label={`Delete ${c.title}`}
                          onClick={() => void remove(c)}
                        >
                          <IconTrash size={16} />
                        </ActionIcon>
                      </Tooltip>
                    )}
                  </Group>
                </Group>
              </div>
            );
          })
        )}
      </Stack>
    </Modal>
  );
}
