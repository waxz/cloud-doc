import { ActionIcon, Anchor, Badge, Button, Group, Loader, Modal, SegmentedControl, Stack, Text, TextInput, Tooltip } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { IconCopy, IconDownload, IconFile, IconFileTypePdf, IconMovie, IconMusic, IconPhoto, IconRowInsertBottom, IconSearch, IconTrash, IconWorld } from '@tabler/icons-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, type User, type WorkspaceFile } from './api';
import { downloadHrefFor } from './blocks';
import { blockTypeFor, deleteFileAsking, errorText, formatBytes, timeAgo } from './util';

const ICON = { image: IconPhoto, video: IconMovie, audio: IconMusic, pdf: IconFileTypePdf, html: IconWorld, file: IconFile };

/**
 * Everything uploaded to a workspace. A file is not tied to one page: several pages can show it, it survives
 * pages being deleted, and what no page uses any more shows up here as unused, to keep or delete.
 */
export function WorkspaceFiles({ workspaceId, opened, onClose, me, pageId, canInsert, onOpenPage, onError }: {
  workspaceId: string;
  opened: boolean;
  onClose: () => void;
  me: User;
  /** The page open behind this window, if any: files can be added to it. */
  pageId: string | null;
  canInsert: boolean;
  onOpenPage: (id: string) => void;
  onError: (message: string) => void;
}) {
  const phone = useMediaQuery('(max-width: 48em)');
  const [files, setFiles] = useState<WorkspaceFile[] | null>(null);
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'unused' | 'mine'>('all');
  const [openId, setOpenId] = useState<string | null>(null);

  const load = useCallback(() => api.workspaceFiles(workspaceId).then((r) => setFiles(r.files), (e) => onError(errorText(e))), [workspaceId, onError]);
  useEffect(() => {
    if (opened) void load();
  }, [opened, load]);

  const shown = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    return (files ?? []).filter((f) => (filter === 'all' || (filter === 'unused' ? f.used_count === 0 : f.owner_id === me.id)) && (!q || f.name.toLocaleLowerCase().includes(q)));
  }, [files, query, filter, me.id]);
  const unused = (files ?? []).filter((f) => f.used_count === 0);

  return (
    <Modal opened={opened} onClose={onClose} title="Files of this workspace" size="xl" fullScreen={phone}>
      <Stack gap="sm">
        <Group wrap="wrap" align="center" gap="xs">
          <TextInput style={{ flex: 1, minWidth: 180 }} size="xs" placeholder="Search files…" leftSection={<IconSearch size={14} />} value={query} onChange={(e) => setQuery(e.currentTarget.value)} />
          <SegmentedControl
            size="xs"
            fullWidth={phone}
            value={filter}
            onChange={(v) => setFilter(v as typeof filter)}
            data={[
              { value: 'all', label: `All (${files?.length ?? 0})` },
              { value: 'unused', label: `Unused (${unused.length})` },
              { value: 'mine', label: 'Mine' },
            ]}
          />
        </Group>
        {!files ? <Loader size="sm" /> : shown.length === 0 ? (
          <Text size="sm" c="dimmed">{files.length ? 'No file matches.' : 'No files yet. Upload one into a page and it appears here.'}</Text>
        ) : shown.map((f) => {
          const blockType = blockTypeFor(f.mime);
          const renderable = blockType === 'image' || blockType === 'pdf';
          const Icon = ICON[blockType];
          const expanded = openId === f.id;
          return (
            <div key={f.id} className="file-row workspace-file">
              <Group gap="xs" wrap={phone ? 'wrap' : 'nowrap'} justify="space-between">
                <Group gap="xs" wrap="nowrap" style={{ flex: 1, minWidth: phone ? '100%' : 160 }}>
                  <div className="file-icon-box">
                    <Icon size={18} stroke={1.5} />
                  </div>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <Anchor href={renderable ? f.url : downloadHrefFor(f.url)} target={renderable ? '_blank' : undefined} download={renderable ? undefined : f.name} size="sm" fw={500} truncate="end" display="block">{f.name}</Anchor>
                    <Text size="xs" c="dimmed" truncate="end">{formatBytes(f.size)} · {f.owner_name ?? 'someone'} · {timeAgo(f.created_at)}{f.storage_name ? ` · ${f.storage_name}` : ''}</Text>
                  </div>
                </Group>
                <Group gap={6} wrap="nowrap" ml={phone ? 42 : 0} justify={phone ? 'space-between' : 'flex-end'} style={phone ? { width: 'calc(100% - 42px)' } : { flex: 'none' }}>
                  {f.used_count === 0 ? (
                    <Badge size="sm" color="orange" variant="light">Unused</Badge>
                  ) : (
                    <Badge size="sm" variant="light" style={{ cursor: 'pointer' }} onClick={() => setOpenId(expanded ? null : f.id)} title="Show the pages">
                      Used in {f.used_count} page{f.used_count === 1 ? '' : 's'}
                    </Badge>
                  )}
                  <Group gap={4} wrap="nowrap">
                    <Tooltip label="Download">
                      <ActionIcon component="a" href={downloadHrefFor(f.url)} download={f.name} variant="default" aria-label={`Download ${f.name}`}>
                        <IconDownload size={16} />
                      </ActionIcon>
                    </Tooltip>
                    <Tooltip label="Copy link">
                      <ActionIcon variant="default" aria-label={`Copy link to ${f.name}`} onClick={() => navigator.clipboard?.writeText(new URL(f.url, window.location.origin).href).then(() => undefined, () => undefined)}>
                        <IconCopy size={16} />
                      </ActionIcon>
                    </Tooltip>
                    {canInsert && pageId && (
                      <Tooltip label="Add to the open page">
                        <ActionIcon variant="default" aria-label={`Add ${f.name} to the open page`} onClick={() => window.dispatchEvent(new CustomEvent('cloud-doc-insert-file', { detail: f }))}>
                          <IconRowInsertBottom size={16} />
                        </ActionIcon>
                      </Tooltip>
                    )}
                    {f.can_delete && (
                      <Tooltip label="Delete file">
                        <ActionIcon variant="light" color="red" aria-label={`Delete ${f.name}`} onClick={async () => { if (await deleteFileAsking(f, onError)) void load(); }}>
                          <IconTrash size={16} />
                        </ActionIcon>
                      </Tooltip>
                    )}
                  </Group>
                </Group>
              </Group>
              {expanded && (
                <Group gap={6} mt={4} ml={28}>
                  {f.used_in.map((p) => (
                    <Badge key={p.id} size="sm" variant="outline" style={{ cursor: 'pointer' }} onClick={() => { onOpenPage(p.id); onClose(); }}>{p.title || 'Untitled'}</Badge>
                  ))}
                  {f.used_count > f.used_in.length && <Text size="xs" c="dimmed">+ {f.used_count - f.used_in.length} more you can't see</Text>}
                </Group>
              )}
            </div>
          );
        })}
        {unused.length > 0 && filter !== 'unused' && (
          <Group justify="space-between">
            <Text size="xs" c="dimmed">{unused.length} unused file{unused.length === 1 ? '' : 's'} · {formatBytes(unused.reduce((n, f) => n + f.size, 0))}</Text>
            <Button size="compact-xs" variant="light" onClick={() => setFilter('unused')}>Review</Button>
          </Group>
        )}
      </Stack>
    </Modal>
  );
}
