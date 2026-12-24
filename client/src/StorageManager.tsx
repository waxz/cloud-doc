import { ActionIcon, Alert, Badge, Button, Card, Group, Menu, PasswordInput, Progress, SegmentedControl, Select, SimpleGrid, Stack, Text, TextInput } from '@mantine/core';
import { IconCheck, IconDots, IconPencil, IconPlugConnected, IconPlus, IconRefresh, IconStar, IconTrash, IconX } from '@tabler/icons-react';
import { useState } from 'react';
import { api, type ScannedWorkspace, type Storage, type StorageInput, type StorageKind, type StorageScanResult } from './api';
import { startBackgroundTask } from './tasks';
import { errorText, runWorkspaceImport } from './util';

interface Props {
  /** Always `me`: people set up their own storages. */
  uid: string;
  storages: Storage[];
  defaultId: string | null;
  allowR2?: boolean;
  r2BindingAvailable?: boolean;
  targetStorages?: { id: string; name: string }[];
  onChanged: () => void;
  onError: (message: string) => void;
}

export const kindBadgeLabel = (kind?: StorageKind) =>
  kind === 'r2_binding' ? 'R2 Binding' : kind === 'r2_s3' ? 'R2 S3' : 'WebDAV';

/** Inline "Check & scan" results for any storage card, allowing direct 1-click or Restore All recovery. */
export function StorageScanBox({
  storageId,
  scan,
  targetStorages,
  onRestored,
  onError,
  onClose,
  onStartBackground,
}: {
  storageId: string;
  scan: StorageScanResult;
  targetStorages?: { id: string; name: string }[];
  onRestored: () => void;
  onError: (m: string) => void;
  onClose: () => void;
  onStartBackground?: () => void;
}) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [note, setNote] = useState('');
  const defaultTarget =
    targetStorages && targetStorages.length && !targetStorages.some((t) => t.id === storageId)
      ? targetStorages[0]!.id
      : storageId;
  const [targetId, setTargetId] = useState<string>(defaultTarget);
  const [namesByKey, setNamesByKey] = useState<Record<string, string>>({});
  const restorable = scan.items.filter((i) => i.complete);

  const restoreOne = (item: ScannedWorkspace) => {
    const key = `${item.kind}:${item.folder}`;
    const customName = namesByKey[key]?.trim();
    const label = customName || item.name || item.folder;
    onStartBackground?.();
    void startBackgroundTask(
      `Restoring ${label}`,
      async ({ update }) => {
        try {
          const res = await runWorkspaceImport(
            storageId,
            targetId || storageId,
            item,
            false,
            (pct) => update({ detail: 'Importing pages and files…', progress: pct }),
            customName ? { name: customName } : {}
          );
          onRestored();
          return `Restored "${res.name}"${res.failed ? ` (${res.failed} failed)` : ''}.`;
        } catch (e) {
          onError(errorText(e));
          throw e;
        }
      },
      { detail: 'Starting restore…', progress: 0 }
    ).catch(() => undefined);
  };

  const restoreAll = () => {
    if (!restorable.length) return;
    onStartBackground?.();
    void startBackgroundTask(
      `Restoring ${restorable.length} workspace(s)`,
      async ({ update }) => {
        try {
          const names: string[] = [];
          let failed = 0;
          for (let i = 0; i < restorable.length; i++) {
            const res = await runWorkspaceImport(storageId, targetId || storageId, restorable[i]!, false, (pct) =>
              update({
                detail: `Restoring ${i + 1}/${restorable.length}: ${restorable[i]!.name || restorable[i]!.folder}`,
                progress: Math.round(((i + pct / 100) / restorable.length) * 100),
              })
            );
            names.push(res.name);
            failed += res.failed;
          }
          onRestored();
          return `Restored ${names.length} workspace(s)${failed ? ` (${failed} items failed)` : ''}.`;
        } catch (e) {
          onError(errorText(e));
          throw e;
        }
      },
      { detail: 'Starting restore…', progress: 0 }
    ).catch(() => undefined);
  };

  return (
    <Stack gap="xs" mt="xs" pt="xs" style={{ borderTop: '1px solid var(--line)' }}>
      <Group justify="space-between" wrap="nowrap">
        <Text size="xs" fw={600} c={scan.check.ok ? 'teal' : 'red'}>
          {scan.check.ok ? '✓ ' : '✗ '}{scan.check.message}
        </Text>
        <Group gap={6}>
          {scan.check.ok && restorable.length > 1 && (
            <Button size="compact-xs" variant="light" loading={busyId === 'all'} disabled={!!busyId && busyId !== 'all'} onClick={restoreAll}>
              Restore all ({restorable.length})
            </Button>
          )}
          <ActionIcon size="xs" variant="default" aria-label="Close scan" onClick={onClose}>
            <IconX size={13} />
          </ActionIcon>
        </Group>
      </Group>
      {scan.check.ok && restorable.length > 0 && targetStorages && targetStorages.length > 1 && (
        <Select
          size="xs"
          label="Restore into storage"
          value={targetId}
          onChange={(v) => v && setTargetId(v)}
          data={targetStorages.map((s) => ({ value: s.id, label: s.name }))}
        />
      )}
      {scan.check.ok && scan.items.length === 0 && (
        <Text size="xs" c="dimmed">No workspaces belonging to your account were found on this storage yet.</Text>
      )}
      {scan.items.map((item) => {
        const key = `${item.kind}:${item.folder}`;
        return (
          <Stack key={key} gap={4} py={4} style={{ borderBottom: '1px solid var(--line)' }}>
            <Group justify="space-between" wrap="nowrap" gap="xs">
              <div style={{ minWidth: 0 }}>
                <Group gap={6} wrap="wrap">
                  <Text size="xs" fw={500} truncate="end">{item.name || item.folder}</Text>
                  <Badge size="xs" variant="light" color={item.kind === 'live' ? 'blue' : 'violet'}>
                    {item.kind === 'live' ? 'Live mirror' : 'Backup'}
                  </Badge>
                  {item.existsHere && <Badge size="xs" variant="outline" color="gray">In DB</Badge>}
                </Group>
                <Text size="xs" c="dimmed">
                  {item.counts
                    ? `${item.counts.projects ?? 0} projects · ${item.counts.pages ?? 0} pages · ${item.counts.files ?? 0} files`
                    : 'Metadata not synced yet'}
                  {item.timestamp ? ` · ${new Date(item.timestamp).toLocaleString()}` : ''}
                </Text>
              </div>
              {item.complete && (
                <Button
                  size="compact-xs"
                  variant="light"
                  loading={busyId === key}
                  disabled={!!busyId && busyId !== key}
                  onClick={() => restoreOne(item)}
                >
                  Direct restore
                </Button>
              )}
            </Group>
            {item.complete && (
              <TextInput
                size="xs"
                placeholder={`Restored workspace name (default: ${item.name || item.folder})`}
                value={namesByKey[key] ?? ''}
                onChange={(e) => setNamesByKey((prev) => ({ ...prev, [key]: e.currentTarget.value }))}
              />
            )}
          </Stack>
        );
      })}
      {progress !== null && <Progress value={progress} size="xs" animated />}
      {note && <Alert color="teal" variant="light" py={6}>{note}</Alert>}
    </Stack>
  );
}

/**
 * A user's or admin's storages (WebDAV drive or Cloudflare R2):
 * add, test, scan & restore, edit, pick the default, remove.
 */
export function StorageManager({ uid, storages, defaultId, allowR2 = false, r2BindingAvailable = false, targetStorages, onChanged, onError }: Props) {
  const [editing, setEditing] = useState<Storage | 'new' | null>(storages.length ? null : 'new');
  const [scans, setScans] = useState<Record<string, StorageScanResult | 'loading'>>({});

  const run = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      onChanged();
    } catch (e) {
      onError(errorText(e));
    }
  };

  const scan = async (id: string) => {
    setScans((s) => ({ ...s, [id]: 'loading' }));
    try {
      const res = await api.scanStorage(id);
      setScans((s) => ({ ...s, [id]: res }));
    } catch (e) {
      setScans((s) => {
        const next = { ...s };
        delete next[id];
        return next;
      });
      onError(errorText(e));
    }
  };

  return (
    <Stack gap="sm">
      {storages.map((s) =>
        editing !== 'new' && editing?.id === s.id ? (
          <StorageForm
            key={s.id}
            storage={s}
            allowR2={allowR2}
            r2BindingAvailable={r2BindingAvailable}
            onCancel={() => setEditing(null)}
            onSaved={() => (setEditing(null), onChanged())}
            uid={uid}
            onError={onError}
          />
        ) : (
          <Card key={s.id} withBorder padding="sm" radius="md">
            <Group justify="space-between" wrap="nowrap" align="flex-start">
              <div style={{ minWidth: 0 }}>
                <Group gap={6}>
                  <Text fw={500}>{s.name}</Text>
                  <Badge size="xs" variant="outline" color={s.kind && s.kind !== 'webdav' ? 'orange' : 'gray'}>
                    {kindBadgeLabel(s.kind)}
                  </Badge>
                  {s.id === defaultId && (
                    <Badge size="xs" variant="light">
                      Default
                    </Badge>
                  )}
                </Group>
                <Text size="xs" c="dimmed" truncate="end">
                  {s.baseUrl ?? s.url}
                  {s.path ? ` · ${s.path}` : ''}
                </Text>
                {s.username && (
                  <Text size="xs" c="dimmed">
                    {s.kind === 'r2_s3' ? `Key ${s.username}` : `as ${s.username}`}
                  </Text>
                )}
              </div>
              <Group gap={4} wrap="nowrap">
                <Button size="compact-xs" variant="light" leftSection={<IconRefresh size={13} />} loading={scans[s.id] === 'loading'} onClick={() => scan(s.id)}>
                  Check
                </Button>
                <Menu position="bottom-end" withinPortal>
                  <Menu.Target>
                    <ActionIcon variant="default" aria-label={`Actions for ${s.name}`}>
                      <IconDots size={16} />
                    </ActionIcon>
                  </Menu.Target>
                  <Menu.Dropdown>
                    <Menu.Item
                      leftSection={<IconPlugConnected size={15} />}
                      onClick={() => scan(s.id)}
                    >
                      Check & scan workspaces
                    </Menu.Item>
                    {s.id !== defaultId && (
                      <Menu.Item leftSection={<IconStar size={15} />} onClick={() => run(() => api.setDefaultStorage(uid, s.id))}>
                        Make default
                      </Menu.Item>
                    )}
                    <Menu.Item leftSection={<IconPencil size={15} />} onClick={() => setEditing(s)}>
                      Edit
                    </Menu.Item>
                    <Menu.Item
                      color="red"
                      leftSection={<IconTrash size={15} />}
                      onClick={() => confirm(`Remove ${s.name}? Its files stay on the server.`) && run(() => api.deleteStorage(s.id))}
                    >
                      Remove
                    </Menu.Item>
                  </Menu.Dropdown>
                </Menu>
              </Group>
            </Group>
            {scans[s.id] && scans[s.id] !== 'loading' && (
              <StorageScanBox
                storageId={s.id}
                scan={scans[s.id] as StorageScanResult}
                targetStorages={targetStorages}
                onRestored={onChanged}
                onError={onError}
                onClose={() => setScans((prev) => { const n = { ...prev }; delete n[s.id]; return n; })}
              />
            )}
          </Card>
        )
      )}
      {editing === 'new' ? (
        <StorageForm
          uid={uid}
          storage={null}
          allowR2={allowR2}
          r2BindingAvailable={r2BindingAvailable}
          onCancel={storages.length ? () => setEditing(null) : undefined}
          onSaved={() => (setEditing(null), onChanged())}
          onError={onError}
        />
      ) : (
        <Button variant="light" leftSection={<IconPlus size={16} />} onClick={() => setEditing('new')} style={{ alignSelf: 'flex-start' }}>
          {allowR2 ? 'Add storage (WebDAV / R2)' : 'Add WebDAV storage'}
        </Button>
      )}
    </Stack>
  );
}

function originOf(url: string | undefined): string {
  try {
    return new URL(url ?? '').origin;
  } catch {
    return '';
  }
}

export function StorageForm({
  uid,
  storage,
  shared = false,
  allowR2 = false,
  r2BindingAvailable = false,
  onCancel,
  onSaved,
  onError,
}: {
  uid: string;
  /** An admin's shared storage rather than one of the user's own. */
  shared?: boolean;
  allowR2?: boolean;
  r2BindingAvailable?: boolean;
  storage: Storage | null;
  onCancel?: () => void;
  onSaved: () => void;
  onError: (message: string) => void;
}) {
  const showR2 = allowR2 || shared || (storage?.kind && storage.kind !== 'webdav');
  const [form, setForm] = useState<StorageInput>({
    kind: storage?.kind ?? 'webdav',
    name: storage?.name ?? '',
    baseUrl: storage?.baseUrl ?? storage?.url ?? '',
    path: storage?.path ?? '',
    username: storage?.username ?? '',
    password: '',
  });
  const [test, setTest] = useState<{ ok: boolean; message: string; missing?: boolean } | null>(null);
  const [busy, setBusy] = useState(false);
  const kind = form.kind ?? 'webdav';
  // The saved password stays with its server: a different one needs it typed again (the Worker insists).
  const moved = !!storage?.hasPassword && kind !== 'r2_binding' && originOf(form.baseUrl) !== originOf(storage.baseUrl ?? storage.url);
  const runTest = async (create: boolean) => {
    try {
      const input = { ...form, create };
      setTest(await (shared ? api.adminTestSharedStorage(storage?.id ?? null, input) : api.testStorage(storage?.id ?? null, input)));
    } catch (err) {
      setTest({ ok: false, message: errorText(err) });
    }
  };
  const set = (k: keyof StorageInput) => (e: React.ChangeEvent<HTMLInputElement>) => {
    setForm({ ...form, [k]: e.currentTarget.value });
    setTest(null);
  };

  const kindOptions = [
    { label: 'WebDAV', value: 'webdav' },
    { label: 'R2 (S3 API)', value: 'r2_s3' },
    ...(r2BindingAvailable || kind === 'r2_binding' ? [{ label: 'R2 (Binding)', value: 'r2_binding' }] : []),
  ];

  return (
    <Card withBorder padding="sm" radius="md">
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          try {
            if (storage) await (shared ? api.adminUpdateSharedStorage(storage.id, form) : api.updateStorage(storage.id, form));
            else await (shared ? api.adminCreateSharedStorage(form) : api.createStorage(uid, form));
            onSaved();
          } catch (err) {
            onError(errorText(err));
          } finally {
            setBusy(false);
          }
        }}
      >
        <Stack gap="xs">
          {showR2 && (
            <SegmentedControl
              size="xs"
              value={kind}
              onChange={(v) => {
                setForm({ ...form, kind: v as StorageKind, ...(v === 'r2_binding' ? { baseUrl: 'r2://binding', username: '', password: '' } : {}) });
                setTest(null);
              }}
              data={kindOptions}
            />
          )}
          <TextInput label="Name" placeholder={kind === 'webdav' ? 'My drive' : 'Cloudflare R2'} value={form.name} onChange={set('name')} required />
          {kind !== 'r2_binding' ? (
            <TextInput
              label={kind === 'r2_s3' ? 'Bucket Endpoint URL' : 'Server URL'}
              placeholder={kind === 'r2_s3' ? 'https://<account-id>.r2.cloudflarestorage.com/<bucket>' : 'https://drive.example.com/remote.php/dav/files/me'}
              description={kind === 'r2_s3' ? 'R2 S3 API endpoint including the bucket name' : 'The WebDAV address of your account on the server'}
              value={form.baseUrl}
              onChange={set('baseUrl')}
              inputMode="url"
              autoCapitalize="off"
              required
            />
          ) : (
            <Text size="xs" c="dimmed">
              Uses the Cloudflare Worker `R2` bucket binding directly with zero S3 keys or outbound fetch subrequests.
            </Text>
          )}
          <TextInput
            label={kind === 'webdav' ? 'Folder' : 'Prefix / Folder'}
            placeholder={kind === 'webdav' ? 'Apps/cloud-doc' : 'team-a (optional)'}
            description={
              kind === 'webdav'
                ? "Where Cloud Doc keeps its data. Created for you if it doesn't exist; leave empty to use the server URL itself."
                : 'Optional prefix inside the R2 bucket so multiple shared storages can live in one bucket.'
            }
            value={form.path}
            onChange={set('path')}
            autoCapitalize="off"
          />
          {kind !== 'r2_binding' && (
            <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="xs">
              <TextInput label={kind === 'r2_s3' ? 'Access Key ID' : 'Username'} value={form.username} onChange={set('username')} autoComplete="off" required={kind === 'r2_s3'} />
              <PasswordInput
                label={kind === 'r2_s3' ? 'Secret Access Key' : 'Password'}
                placeholder={moved ? 'Enter it again for this server' : storage?.hasPassword ? 'Unchanged' : ''}
                value={form.password}
                onChange={set('password')}
                autoComplete="new-password"
                required={moved || (kind === 'r2_s3' && !storage?.hasPassword)}
              />
            </SimpleGrid>
          )}
          {test && (
            <Group gap="xs" align="center">
              <Text size="sm" c={test.ok ? 'teal' : test.missing ? 'orange' : 'red'}>
                {test.ok ? <IconCheck size={14} /> : <IconX size={14} />} {test.message}
              </Text>
              {test.missing && (
                <Button size="compact-xs" variant="light" onClick={() => runTest(true)}>
                  Create folder
                </Button>
              )}
            </Group>
          )}
          <Group justify="flex-end" gap="xs">
            <Button
              variant="default"
              size="xs"
              leftSection={<IconPlugConnected size={15} />}
              onClick={() => runTest(false)}
              disabled={kind !== 'r2_binding' && !form.baseUrl}
            >
              Test
            </Button>
            {onCancel && (
              <Button variant="default" size="xs" onClick={onCancel}>
                Cancel
              </Button>
            )}
            <Button type="submit" size="xs" loading={busy}>
              Save
            </Button>
          </Group>
        </Stack>
      </form>
    </Card>
  );
}
