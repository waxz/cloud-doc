import { Button, Group, Loader, Modal, Stack, Text } from '@mantine/core';
import { IconFileText } from '@tabler/icons-react';
import { useCallback, useEffect, useState } from 'react';
import { api, type TrashedPage } from './api';
import { errorText, timeAgo } from './util';

/** Deleted pages of a workspace: put one back, or remove it for good. */
export function TrashDialog({ workspaceId, opened, onClose, onRestored, onError }: {
  workspaceId: string;
  opened: boolean;
  onClose: () => void;
  onRestored: (pageId: string) => void;
  onError: (message: string) => void;
}) {
  const [rows, setRows] = useState<TrashedPage[] | null>(null);
  const [busy, setBusy] = useState('');
  const load = useCallback(() => {
    api.trash(workspaceId).then(setRows, (e) => (setRows([]), onError(errorText(e))));
  }, [workspaceId, onError]);
  useEffect(() => {
    if (opened) load();
    else setRows(null);
  }, [opened, load]);

  const run = async (id: string, action: () => Promise<unknown>) => {
    setBusy(id);
    try {
      await action();
    } catch (e) {
      onError(errorText(e));
    } finally {
      setBusy('');
      load();
    }
  };

  return (
    <Modal opened={opened} onClose={onClose} title="Trash" size="lg">
      {!rows ? (
        <Loader size="sm" />
      ) : !rows.length ? (
        <Text size="sm" c="dimmed">The Trash is empty. Deleted pages wait here until you restore or remove them.</Text>
      ) : (
        <Stack gap={4}>
          {rows.map((row) => (
            <Group key={row.page_id} className="trash-row" justify="space-between" wrap="wrap" gap="xs">
              <Group gap={8} wrap="nowrap" style={{ minWidth: 0, flex: 1 }}>
                <span className="tree-icon">{row.icon || <IconFileText size={16} />}</span>
                <div style={{ minWidth: 0 }}>
                  <Text size="sm" fw={600} truncate="end">{row.title || 'Untitled'}</Text>
                  <Text size="xs" c="dimmed" truncate="end">
                    {row.project_name ?? 'Deleted project'} · {row.deleted_by_name} · {timeAgo(row.deleted_at)}
                  </Text>
                </div>
              </Group>
              <Group gap={6} wrap="nowrap">
                <Button size="compact-sm" variant="light" loading={busy === row.page_id} aria-label={`Restore ${row.title || 'Untitled'}`}
                  onClick={() => run(row.page_id, async () => (await api.restorePage(workspaceId, row.page_id), onRestored(row.page_id)))}>
                  Restore
                </Button>
                <Button size="compact-sm" variant="subtle" color="red" disabled={!!busy} aria-label={`Delete ${row.title || 'Untitled'} forever`}
                  onClick={() => {
                    if (window.confirm(`Delete “${row.title || 'Untitled'}” forever, with its subpages, history and the files only they use?`))
                      void run(row.page_id, () => api.purgePage(workspaceId, row.page_id));
                  }}>
                  Delete forever
                </Button>
              </Group>
            </Group>
          ))}
        </Stack>
      )}
    </Modal>
  );
}
