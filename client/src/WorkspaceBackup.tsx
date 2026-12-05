import { Alert, Badge, Button, Card, Checkbox, Divider, Group, Progress, Select, Stack, Text } from '@mantine/core';
import { useEffect, useState } from 'react';
import { api, type ScannedWorkspace, type Settings, type StorageScanResult, type Workspace } from './api';
import { startBackgroundTask } from './tasks';
import { errorText, runWorkspaceImport } from './util';

/**
 * Owner workflow for where a workspace's data lives: sync live state (meta, articles, comments) to storage,
 * move files/history between storages, write point-in-time backups, check/scan a storage for workspaces,
 * and restore one or all discovered workspaces cleanly within Free-plan step limits.
 */
export function WorkspaceBackup({ workspace, onChanged, onError, onStartBackground }: { workspace: Workspace; onChanged: () => void; onError: (m: string) => void; onStartBackground?: () => void }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [moveTo, setMoveTo] = useState<string | null>(null);
  const [removeOld, setRemoveOld] = useState(false);
  const [backupTo, setBackupTo] = useState<string | null>(null);
  const [scanFrom, setScanFrom] = useState<string | null>(null);
  const [scanResult, setScanResult] = useState<StorageScanResult | null>(null);
  const [selectedItemKey, setSelectedItemKey] = useState<string | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<string | null>(null);
  const [restoreMembers, setRestoreMembers] = useState(false);
  const [busy, setBusy] = useState<'sync' | 'move' | 'backup' | 'scan' | 'restore' | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [note, setNote] = useState('');

  useEffect(() => {
    api.settings().then((s) => {
      setSettings(s);
      const firstId = s.storages[0]?.id ?? s.sharedStorages[0]?.id ?? null;
      setScanFrom((cur) => cur ?? firstId);
      setRestoreTarget((cur) => cur ?? firstId);
    }, (e) => onError(errorText(e)));
  }, [onError]);

  useEffect(() => {
    setScanResult(null);
    setSelectedItemKey(null);
    if (scanFrom) setRestoreTarget((cur) => cur ?? scanFrom);
  }, [scanFrom]);

  if (!settings) return null;
  const own = settings.storages.map((s) => ({ value: s.id, label: s.name }));
  const usable = [...own, ...settings.sharedStorages.map((s) => ({ value: s.id, label: `${s.name} (shared)` }))];
  const restorable = (scanResult?.items ?? []).filter((i) => i.complete);
  const selectedItem = restorable.find((i) => `${i.kind}:${i.folder}` === selectedItemKey) ?? null;

  const runBackground = (
    title: string,
    job: (update: (patch: { detail?: string; progress?: number | null }) => void) => Promise<string>
  ) => {
    onStartBackground?.();
    void startBackgroundTask(
      title,
      async ({ update }) => {
        try {
          return await job(update);
        } catch (e) {
          onError(errorText(e));
          throw e;
        }
      },
      { detail: 'Working…', progress: 0 }
    ).catch(() => undefined);
  };

  const syncLive = () => runBackground(`Syncing ${workspace.displayName || workspace.name}`, async (update) => {
    let offset = 0;
    let total = 0;
    for (;;) {
      const r = await api.syncStorageStep(workspace.id, offset);
      total = r.total;
      offset = r.nextOffset;
      const pct = total ? Math.round((offset / total) * 100) : 100;
      update({ detail: `${offset}/${total} articles synced`, progress: pct });
      if (r.done) break;
    }
    return `Synced ${total} article(s) and workspace data to storage.`;
  });

  const move = () => runBackground(`Moving files for ${workspace.displayName || workspace.name}`, async (update) => {
    let start = true;
    let total = 0;
    let movedAll = 0;
    const skip: string[] = [];
    for (;;) {
      const r = await api.migrateStep(workspace.id, { toStorageId: moveTo!, removeOld, start, skip });
      start = false;
      movedAll += r.moved;
      for (const f of r.failed) skip.push(f.id);
      total = Math.max(total, movedAll + r.remaining);
      update({ detail: `Moved ${movedAll} of ${total} items`, progress: total ? Math.round((movedAll / total) * 100) : 100 });
      if (r.done || (r.moved === 0 && r.failed.length === 0)) break;
    }
    onChanged();
    return skip.length ? `Moved ${movedAll} items; ${skip.length} could not be moved.` : `Moved ${movedAll} items to new storage.`;
  });

  const backup = () => runBackground(`Backing up ${workspace.displayName || workspace.name}`, async (update) => {
    let r = await api.backupStep(workspace.id, { storageId: backupTo! });
    const totals = r.totals ?? {};
    const sum = Object.values(totals).reduce((a, b) => a + b, 0) || 1;
    const folderName = r.folder;
    let state = r.state as { counts: Record<string, number> };
    while (!r.done) {
      r = await api.backupStep(workspace.id, { storageId: backupTo!, folder: folderName, state });
      state = r.state as typeof state;
      const doneCount = Object.values(state.counts).reduce((a, b) => a + b, 0);
      update({ detail: `Exported ${doneCount} items…`, progress: Math.min(99, Math.round((doneCount / sum) * 100)) });
    }
    return `Backup saved to cloud-doc-backups/${folderName}${r.skipped?.length ? ` (${r.skipped.length} skipped)` : ''}.`;
  });

  const checkAndScan = async () => {
    setBusy('scan');
    setProgress(null);
    setNote('');
    try {
      const res = await api.scanStorage(scanFrom!);
      setScanResult(res);
      const first = res.items.find((i) => i.complete);
      setSelectedItemKey(first ? `${first.kind}:${first.folder}` : null);
      setNote(
        !res.check.ok
          ? `Storage check failed: ${res.check.message}`
          : res.items.length
            ? `${res.check.message}. Found ${res.items.length} workspace item(s) on this storage.`
            : `${res.check.message}. No workspace snapshots or backups found yet.`
      );
    } catch (e) {
      onError(errorText(e));
    } finally {
      setBusy(null);
    }
  };

  const restoreSelected = (item: ScannedWorkspace) => runBackground(`Restoring ${item.name || item.folder}`, async (update) => {
    const res = await runWorkspaceImport(scanFrom!, restoreTarget ?? scanFrom!, item, restoreMembers, (pct) => update({ detail: 'Importing pages and files…', progress: pct }));
    onChanged();
    return `Restored "${res.name}"${res.failed ? ` (${res.failed} items failed)` : ''}.`;
  });

  const restoreAllFound = () => runBackground(`Restoring ${restorable.length} workspace(s)`, async (update) => {
    const names: string[] = [];
    let failed = 0;
    for (let i = 0; i < restorable.length; i++) {
      const res = await runWorkspaceImport(
        scanFrom!,
        restoreTarget ?? scanFrom!,
        restorable[i]!,
        restoreMembers,
        (pct) => update({ detail: `Restoring ${i + 1}/${restorable.length}: ${restorable[i]!.name || restorable[i]!.folder}`, progress: Math.round(((i + pct / 100) / restorable.length) * 100) })
      );
      names.push(res.name);
      failed += res.failed;
    }
    onChanged();
    return `Restored ${names.length} workspace(s)${failed ? ` (${failed} items failed)` : ''}.`;
  });

  return (
    <Stack gap="sm">
      <Divider label="Sync, move, back up and restore" labelPosition="left" />
      <Text size="xs" c="dimmed">
        Workspace metadata, articles, comments, discussions, files, and history sync to your storage under <code>cloud-doc/</code> so checking a storage can discover and restore every workspace.
      </Text>
      <Group justify="space-between" wrap="wrap">
        <Button variant="light" size="xs" loading={busy === 'sync'} disabled={!!busy} onClick={syncLive}>
          Sync live workspace to storage
        </Button>
      </Group>
      <Group align="end" wrap="wrap">
        <Select label="Move files and history to" placeholder="Choose a storage" data={usable} value={moveTo} onChange={setMoveTo} style={{ flex: 1, minWidth: 180 }} disabled={!!busy} />
        <Button disabled={!moveTo || !!busy} loading={busy === 'move'} onClick={move}>Move</Button>
      </Group>
      <Checkbox size="xs" label="Delete the old copies after each file is moved" checked={removeOld} onChange={(e) => setRemoveOld(e.currentTarget.checked)} disabled={!!busy} />
      <Group align="end" wrap="wrap">
        <Select label="Back up snapshot to" placeholder="One of your storages" data={own} value={backupTo} onChange={setBackupTo} style={{ flex: 1, minWidth: 180 }} disabled={!!busy} />
        <Button variant="light" disabled={!backupTo || !!busy} loading={busy === 'backup'} onClick={backup}>Back up</Button>
      </Group>

      <Divider label="Check storage & restore workspaces" labelPosition="left" />
      <Group align="end" wrap="wrap">
        <Select label="Source storage to check" placeholder="Choose a storage" data={usable} value={scanFrom} onChange={setScanFrom} style={{ flex: 1, minWidth: 160 }} disabled={!!busy} />
        <Select label="Restore into storage" placeholder="Target storage" data={usable} value={restoreTarget} onChange={setRestoreTarget} style={{ flex: 1, minWidth: 160 }} disabled={!!busy} />
        <Button variant="light" disabled={!scanFrom || !!busy} loading={busy === 'scan'} onClick={checkAndScan}>
          Check & scan
        </Button>
      </Group>

      {scanResult && scanResult.check.ok && (
        <Card withBorder padding="xs" radius="md">
          <Stack gap="xs">
            <Group justify="space-between" wrap="wrap">
              <Text size="xs" fw={600} c="teal">{scanResult.check.message}</Text>
              {restorable.length > 1 && (
                <Button size="compact-xs" variant="light" disabled={!!busy} loading={busy === 'restore'} onClick={restoreAllFound}>
                  Restore all ({restorable.length})
                </Button>
              )}
            </Group>
            {scanResult.items.length === 0 ? (
              <Text size="xs" c="dimmed">No live workspace snapshots or backups found on this storage yet.</Text>
            ) : (
              <Group align="end" wrap="wrap">
                <Select
                  label="Discovered workspaces"
                  data={restorable.map((i) => ({
                    value: `${i.kind}:${i.folder}`,
                    label: `${i.name || i.folder} (${i.kind === 'live' ? 'Live mirror' : 'Backup'})${i.counts ? ` · ${i.counts.pages ?? 0}p/${i.counts.files ?? 0}f` : ''}`,
                  }))}
                  value={selectedItemKey}
                  onChange={setSelectedItemKey}
                  style={{ flex: 1, minWidth: 200 }}
                  disabled={!!busy || restorable.length === 0}
                />
                <Button variant="light" disabled={!selectedItem || !!busy} loading={busy === 'restore'} onClick={() => selectedItem && restoreSelected(selectedItem)}>
                  Restore selected
                </Button>
              </Group>
            )}
            {selectedItem && (
              <Group gap={6}>
                <Badge size="xs" variant="light" color={selectedItem.kind === 'live' ? 'blue' : 'violet'}>
                  {selectedItem.kind === 'live' ? 'Live workspace mirror' : 'Point-in-time backup'}
                </Badge>
                {selectedItem.existsHere && <Badge size="xs" variant="outline" color="gray">Already exists here (restores as copy)</Badge>}
              </Group>
            )}
          </Stack>
        </Card>
      )}
      <Checkbox size="xs" label="Add the people who were in the snapshot (existing accounts now, others as invites)" checked={restoreMembers} onChange={(e) => setRestoreMembers(e.currentTarget.checked)} disabled={!!busy} />
      {progress !== null && <Progress value={progress} animated />}
      {note && <Alert color={scanResult && !scanResult.check.ok ? 'red' : 'green'} variant="light">{note}</Alert>}
    </Stack>
  );
}
