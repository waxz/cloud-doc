import { Alert, Button, Group, Loader, Modal, Select, Stack, Text, TextInput } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, type Settings, type Workspace } from './api';
import { StorageManager } from './StorageManager';
import { errorText, formatBytes } from './util';

/**
 * Creating a workspace: a name and the storage that will hold its files and page history, either one of the
 * user's own or a shared one the admin allocated to them. With neither, there is nothing to create yet.
 */
export function WorkspaceForm({ onCreated, onError, children }: { onCreated: (w: Workspace) => void; onError: (message: string) => void; children?: React.ReactNode }) {
  const phone = useMediaQuery('(max-width: 48em)');
  const [settings, setSettings] = useState<Settings | null>(null);
  const [name, setName] = useState('');
  const [storageId, setStorageId] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [creating, setCreating] = useState(false);

  const load = useCallback(() => api.settings().then((s) => {
    setSettings(s);
    setStorageId((cur) => cur && [...s.storages, ...s.sharedStorages].some((x) => x.id === cur) ? cur : (s.storages[0]?.id ?? s.sharedStorages[0]?.id ?? null));
  }, (e) => onError(errorText(e))), [onError]);
  useEffect(() => { void load(); }, [load]);

  const options = useMemo(() => {
    const groups = [];
    if (settings?.storages.length) groups.push({ group: 'Your storages', items: settings.storages.map((s) => ({ value: s.id, label: s.name })) });
    if (settings?.sharedStorages.length) {
      groups.push({
        group: 'Shared with you by the admin',
        items: settings.sharedStorages.map((s) => ({ value: s.id, label: `${s.name} · ${formatBytes(s.used)}${s.limit_bytes != null ? ` of ${formatBytes(s.limit_bytes)}` : ''}` })),
      });
    }
    return groups;
  }, [settings]);

  if (!settings) {
    return (
      <Group gap="xs" py="sm">
        <Loader size="xs" />
        <Text size="sm" c="dimmed">Loading storages…</Text>
      </Group>
    );
  }
  const none = !settings.storages.length && !settings.sharedStorages.length;

  return (
    <form
      onSubmit={async (e) => {
        e.preventDefault();
        if (!storageId || creating) return;
        setCreating(true);
        try {
          onCreated(await api.createWorkspace(name.trim(), storageId));
          setName('');
        } catch (err) {
          onError(errorText(err));
        } finally {
          setCreating(false);
        }
      }}
    >
      <Stack>
        {children}
        {!settings.canCreateWorkspaces && <Alert color="orange">Your account may not create workspaces. Ask an admin, or ask someone to add you to theirs.</Alert>}
        <TextInput label="Workspace name" placeholder="e.g. Acme Docs or Personal Notes" value={name} onChange={(e) => setName(e.currentTarget.value)} data-autofocus />
        {none ? (
          <Alert color="blue" variant="light" title="A workspace needs a storage">
            Its files and page history are kept in a WebDAV drive or Cloudflare R2 bucket. Add one of your own, or ask the admin to share one with you.
          </Alert>
        ) : (
          <Select label="Storage for its files and history" value={storageId} onChange={setStorageId} data={options} allowDeselect={false} />
        )}
        <Group justify="space-between" wrap="wrap" gap="xs">
          <Button variant="light" onClick={() => setAdding(true)}>{none ? 'Add a storage' : 'Add another storage'}</Button>
          <Button type="submit" loading={creating} disabled={!name.trim() || !storageId || !settings.canCreateWorkspaces}>Create</Button>
        </Group>
      </Stack>
      <Modal opened={adding} onClose={() => { setAdding(false); void load(); }} title="Your storages" size="lg" fullScreen={phone}>
        <StorageManager uid="me" storages={settings.storages} defaultId={settings.defaultStorageId} allowR2={settings.user.role === 'admin'} r2BindingAvailable={settings.r2BindingAvailable} onChanged={load} onError={onError} />
      </Modal>
    </form>
  );
}
