import { Badge, Button, Card, Divider, Group, Loader, Progress, Select, Stack, Text, Title } from '@mantine/core';
import { IconRefresh } from '@tabler/icons-react';
import { useCallback, useEffect, useState } from 'react';
import { api, type Settings, type StorageScanResult } from './api';
import { SharedStorages } from './SharedStorages';
import { kindBadgeLabel, StorageManager, StorageScanBox } from './StorageManager';
import { errorText, formatBytes } from './util';

/**
 * Unified storage management panel rendered in both Settings → Storage and Admin → Storage.
 * Shows personal storages (with R2 support for admins), shared allocations, and—for admins—shared
 * storage grants, plus direct tenant-isolated scan & workspace restore tools.
 */
export function StoragePanel({
  settings: initialSettings,
  onChanged,
  onError,
  onStartBackground,
}: {
  settings?: Settings;
  onChanged?: () => void;
  onError: (message: string) => void;
  onStartBackground?: () => void;
}) {
  const [loaded, setLoaded] = useState<Settings | null>(initialSettings ?? null);
  const [sharedScans, setSharedScans] = useState<Record<string, StorageScanResult | 'loading'>>({});
  const [toolSourceId, setToolSourceId] = useState<string | null>(null);
  const [toolScan, setToolScan] = useState<StorageScanResult | null>(null);
  const [toolBusy, setToolBusy] = useState(false);

  useEffect(() => {
    if (initialSettings) setLoaded(initialSettings);
  }, [initialSettings]);

  const reload = useCallback(async () => {
    try {
      const next = await api.settings();
      setLoaded(next);
      onChanged?.();
    } catch (e) {
      onError(errorText(e));
    }
  }, [onChanged, onError]);

  useEffect(() => {
    if (!initialSettings) {
      api.settings().then(setLoaded, (e) => onError(errorText(e)));
    }
  }, [initialSettings, onError]);

  if (!loaded) return <Loader size="sm" />;
  const isAdmin = loaded.user.role === 'admin';
  const targetStorages = [
    ...loaded.storages.map((s) => ({ id: s.id, name: `${s.name} (${kindBadgeLabel(s.kind)})` })),
    ...loaded.sharedStorages.map((s) => ({ id: s.id, name: `${s.name} (Shared)` })),
  ];

  const scanShared = async (id: string) => {
    setSharedScans((s) => ({ ...s, [id]: 'loading' }));
    try {
      const res = await api.scanStorage(id);
      setSharedScans((s) => ({ ...s, [id]: res }));
    } catch (e) {
      setSharedScans((s) => {
        const next = { ...s };
        delete next[id];
        return next;
      });
      onError(errorText(e));
    }
  };

  const activeSourceId = toolSourceId ?? targetStorages[0]?.id ?? null;

  return (
    <Stack>
      <Group justify="space-between">
        <Text size="sm" fw={500}>Stored by you</Text>
        <Text size="sm" c="dimmed">{formatBytes(loaded.usage)} in total</Text>
      </Group>
      <Text size="sm" c="dimmed">
        A workspace keeps its files, page history, and synced workspace/article/comment snapshots in a WebDAV drive or Cloudflare R2 bucket.
        Scanning any storage only reveals your own workspaces, even when multiple users share the same storage.
      </Text>

      {targetStorages.length > 0 && (
        <Card withBorder padding="sm" radius="md">
          <Stack gap="xs">
            <Group justify="space-between" align="flex-end" wrap="wrap" gap="xs">
              <Select
                size="xs"
                label="Direct workspace restore (scan any storage)"
                placeholder="Choose storage"
                style={{ flex: 1, minWidth: 220 }}
                value={activeSourceId}
                onChange={(v) => { setToolSourceId(v); setToolScan(null); }}
                data={targetStorages.map((s) => ({ value: s.id, label: s.name }))}
              />
              <Button
                size="xs"
                variant="light"
                leftSection={<IconRefresh size={14} />}
                loading={toolBusy}
                disabled={!activeSourceId}
                onClick={async () => {
                  if (!activeSourceId) return;
                  setToolBusy(true);
                  try {
                    setToolScan(await api.scanStorage(activeSourceId));
                  } catch (e) {
                    onError(errorText(e));
                  } finally {
                    setToolBusy(false);
                  }
                }}
              >
                Scan &amp; restore
              </Button>
            </Group>
            {toolScan && activeSourceId && (
              <StorageScanBox
                storageId={activeSourceId}
                scan={toolScan}
                targetStorages={targetStorages}
                onRestored={reload}
                onError={onError}
                onClose={() => setToolScan(null)}
                onStartBackground={onStartBackground}
              />
            )}
          </Stack>
        </Card>
      )}

      {loaded.sharedStorages.length > 0 && (
        <>
          <Title order={6}>Shared with you by the admin</Title>
          {loaded.sharedStorages.map((s) => (
            <Card key={s.id} withBorder padding="sm" radius="md">
              <Group justify="space-between" mb={4} wrap="nowrap">
                <Group gap={6} style={{ minWidth: 0 }}>
                  <Text size="sm" fw={500} truncate="end">{s.name}</Text>
                  <Badge size="xs" variant="outline" color={s.kind && s.kind !== 'webdav' ? 'orange' : 'gray'}>
                    {kindBadgeLabel(s.kind)}
                  </Badge>
                </Group>
                <Group gap="xs" wrap="nowrap">
                  <Text size="xs" c="dimmed">{formatBytes(s.used)} {s.limit_bytes != null ? `of ${formatBytes(s.limit_bytes)}` : '· no limit'}</Text>
                  <Button
                    size="compact-xs"
                    variant="light"
                    leftSection={<IconRefresh size={13} />}
                    loading={sharedScans[s.id] === 'loading'}
                    onClick={() => scanShared(s.id)}
                  >
                    Check
                  </Button>
                </Group>
              </Group>
              {s.limit_bytes != null && <Progress value={s.limit_bytes ? Math.min(100, (s.used / s.limit_bytes) * 100) : 100} color={s.used >= s.limit_bytes ? 'red' : 'blue'} />}
              {sharedScans[s.id] && sharedScans[s.id] !== 'loading' && (
                <StorageScanBox
                  storageId={s.id}
                  scan={sharedScans[s.id] as StorageScanResult}
                  targetStorages={targetStorages}
                  onRestored={reload}
                  onError={onError}
                  onClose={() => setSharedScans((prev) => { const n = { ...prev }; delete n[s.id]; return n; })}
                  onStartBackground={onStartBackground}
                />
              )}
            </Card>
          ))}
        </>
      )}
      <Title order={6}>{isAdmin ? 'Your storages (WebDAV & R2)' : 'Your storages'}</Title>
      <StorageManager
        uid="me"
        storages={loaded.storages}
        defaultId={loaded.defaultStorageId}
        allowR2={isAdmin}
        r2BindingAvailable={loaded.r2BindingAvailable}
        targetStorages={targetStorages}
        onChanged={reload}
        onError={onError}
      />
      {isAdmin && (
        <>
          <Divider label="Shared & Admin R2 storages" labelPosition="left" mt="xs" />
          <SharedStorages r2BindingAvailable={loaded.r2BindingAvailable} targetStorages={targetStorages} onChanged={reload} onError={onError} />
        </>
      )}
    </Stack>
  );
}
