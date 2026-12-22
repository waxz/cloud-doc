import { Badge, Button, Card, Group, Loader, Stack, Text } from '@mantine/core';
import { IconEraser, IconRefresh, IconTrash } from '@tabler/icons-react';
import { useCallback, useEffect, useState } from 'react';
import { api, type LoggedError } from './api';
import { browserErrors, clearBrowserErrors } from './errorLog';
import { errorText, timeAgo } from './util';

function Entry({ source, context, message, count, at }: { source: string; context: string; message: string; count: number; at: number }) {
  return (
    <Card withBorder padding="xs" radius="md" className="error-entry">
      <Group gap={6}>
        <Badge size="xs" variant="light" color={source === 'request' ? 'red' : 'orange'}>
          {source}
        </Badge>
        {count > 1 && <Badge size="xs" variant="outline">×{count}</Badge>}
        <Text size="xs" c="dimmed" title={new Date(at).toLocaleString()}>
          {timeAgo(at)}
        </Text>
      </Group>
      <Text size="sm" style={{ overflowWrap: 'anywhere' }}>{message}</Text>
      <Text size="xs" c="dimmed" style={{ overflowWrap: 'anywhere' }}>{context}</Text>
    </Card>
  );
}

/** Admin → Errors: recent server failures, what this tab has seen, and a way to free temporary data. */
export function ErrorLog({ onError }: { onError: (message: string) => void }) {
  const [server, setServer] = useState<LoggedError[] | null>(null);
  const [local, setLocal] = useState(browserErrors);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');

  const load = useCallback(() => {
    setLocal(browserErrors());
    api.adminErrors().then(setServer, (e) => (setServer([]), onError(errorText(e))));
  }, [onError]);
  useEffect(load, [load]);

  const run = async (action: () => Promise<string>) => {
    setBusy(true);
    setNote('');
    try {
      setNote(await action());
      load();
    } catch (e) {
      onError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const clearLog = () =>
    run(async () => {
      await api.adminClearErrors();
      clearBrowserErrors();
      return 'Log cleared.';
    });
  const cleanMemory = () =>
    run(async () => {
      const done = await api.adminCleanMemory();
      await api.cleanBrowserMemory();
      clearBrowserErrors();
      return `Memory cleaned: ${done.expiredRows} expired record(s) removed, ${done.queuedDeletes} file deletion(s) still queued.`;
    });

  return (
    <Stack gap="sm">
      <Group gap="xs">
        <Button size="xs" variant="light" leftSection={<IconRefresh size={14} />} onClick={load} disabled={busy}>
          Refresh
        </Button>
        <Button size="xs" variant="light" leftSection={<IconEraser size={14} />} onClick={cleanMemory} loading={busy}>
          Clean memory
        </Button>
        <Button size="xs" variant="subtle" color="red" leftSection={<IconTrash size={14} />} onClick={clearLog} disabled={busy}>
          Clear log
        </Button>
      </Group>
      <Text size="xs" c="dimmed">
        Clean memory drops cached data (in this browser and on the server), removes expired sessions and links, and carries on
        with queued file deletions. Pages, files, comments and accounts are not touched.
      </Text>
      {note && <Text size="sm" c="teal" role="status">{note}</Text>}

      <Text fw={600} size="sm">Server</Text>
      {!server ? <Loader size="sm" /> : !server.length && <Text size="sm" c="dimmed">No errors recorded.</Text>}
      {server?.map((e) => <Entry key={e.id} {...e} />)}

      <Text fw={600} size="sm">This browser tab</Text>
      {!local.length && <Text size="sm" c="dimmed">No errors since the page was loaded.</Text>}
      {local.map((e) => <Entry key={`${e.context}\n${e.message}`} source="browser" {...e} />)}
    </Stack>
  );
}
