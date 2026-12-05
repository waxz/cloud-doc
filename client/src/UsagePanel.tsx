import { Alert, Badge, Button, Card, Group, Loader, Progress, Select, SimpleGrid, Stack, Text } from '@mantine/core';
import { IconArchive } from '@tabler/icons-react';
import { useCallback, useEffect, useState } from 'react';
import { type AdminStats, api, type UserUsage } from './api';
import { startBackgroundTask } from './tasks';
import { errorText, formatBytes, timeAgo } from './util';

const HOUR = 3_600_000;
const num = (n: number) => n.toLocaleString();

/** Admin: what each user stores, D1/Durable Object footprint, cold-storage offloading, and request rate. */
export function UsagePanel({ onError, onStartBackground }: { onError: (message: string) => void; onStartBackground?: () => void }) {
  const [stats, setStats] = useState<AdminStats | null>(null);
  const [idleDays, setIdleDays] = useState('30');
  const [offloading, setOffloading] = useState(false);
  const [offloadNote, setOffloadNote] = useState('');

  const load = useCallback(
    () => api.adminStats().then(setStats, (e) => onError(errorText(e))),
    [onError]
  );

  useEffect(() => {
    load();
    // Refreshing costs requests too, so this is slow and only while the tab is visible.
    const timer = window.setInterval(() => document.visibilityState === 'visible' && load(), 60_000);
    return () => window.clearInterval(timer);
  }, [load]);

  if (!stats) return <Loader size="sm" />;

  const total24 = stats.users.reduce((n, u) => n + u.requests_24h, 0);
  const errors24 = stats.users.reduce((n, u) => n + u.errors_24h, 0);
  const stored = stats.users.reduce((n, u) => n + u.storage_used, 0);
  const hours = Array.from({ length: 24 }, (_, i) => {
    const hour = stats.hour - 23 + i;
    const row = stats.series.find((r) => r.hour === hour);
    return { hour, requests: row?.requests ?? 0, errors: row?.errors ?? 0 };
  });
  const peak = Math.max(1, ...hours.map((h) => h.requests));
  const share = (total24 / stats.dailyLimit) * 100;
  const d1Pct = stats.d1.limitBytes ? Math.min(100, (stats.d1.bytes / stats.d1.limitBytes) * 100) : 0;
  const doPct = stats.durableObjects.limitBytes ? Math.min(100, (stats.durableObjects.warmBytes / stats.durableObjects.limitBytes) * 100) : 0;

  const runColdOffload = () => {
    const days = Number(idleDays);
    onStartBackground?.();
    void startBackgroundTask(
      'Offloading cold pages',
      async ({ update }) => {
        try {
          let offloadedPages = 0;
          let freedBytes = 0;
          let prunedRows = 0;
          let remaining = 0;
          for (let i = 0; i < 20; i++) {
            const res = await api.adminOffloadCold(days);
            offloadedPages += res.offloadedPages;
            freedBytes += res.freedBytes;
            if (i === 0) prunedRows = res.prunedRows;
            remaining = res.remainingWarm;
            update({
              detail: `Offloaded ${offloadedPages} page(s) · ${formatBytes(freedBytes)} freed`,
              progress: res.offloadedPages === 0 || remaining === 0 ? 100 : Math.min(95, (i + 1) * 5),
            });
            if (res.offloadedPages === 0 || remaining === 0) break;
          }
          await load();
          return `Offloaded ${offloadedPages} cold page(s) (${formatBytes(freedBytes)}), pruned ${num(prunedRows)} D1 row(s).`;
        } catch (e) {
          onError(errorText(e));
          throw e;
        }
      },
      { detail: 'Scanning idle Durable Objects…', progress: 10 }
    ).catch(() => undefined);
  };

  return (
    <Stack gap="md">
      <SimpleGrid cols={{ base: 2, sm: 4 }} spacing="xs">
        <Stat label="Requests, 24 h" value={num(total24)} />
        <Stat label="Of the free plan's daily 100k" value={`${share < 0.1 && total24 ? '<0.1' : share.toFixed(1)}%`} color={share > 80 ? 'red' : share > 50 ? 'orange' : undefined} />
        <Stat label="Errors, 24 h" value={num(errors24)} color={errors24 ? 'orange' : undefined} />
        <Stat label="Stored in object storage" value={formatBytes(stored)} />
      </SimpleGrid>

      <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="xs">
        <Card withBorder padding="sm" radius="md">
          <Group justify="space-between" mb={4}>
            <Text size="sm" fw={600}>D1 Database</Text>
            <Text size="xs" c="dimmed">
              {formatBytes(stats.d1.bytes)} / {formatBytes(stats.d1.limitBytes)}
            </Text>
          </Group>
          <Progress value={d1Pct} size="sm" color={d1Pct > 80 ? 'red' : d1Pct > 50 ? 'orange' : 'blue'} mb="xs" />
          <Text size="xs" c="dimmed">
            {stats.d1.measuredFromPragma ? 'SQLite pages' : 'Estimated rows'} ({formatBytes(stats.d1.estimatedBytes)} row payload · FTS {formatBytes(stats.d1.rows.ftsBytes)})
          </Text>
          <SimpleGrid cols={3} spacing="xs" mt="xs">
            <Metric label="Pages" value={num(stats.d1.rows.pages)} />
            <Metric label="Comments" value={num(stats.d1.rows.comments)} />
            <Metric label="Files · Vers" value={`${num(stats.d1.rows.files)} · ${num(stats.d1.rows.versions)}`} />
          </SimpleGrid>
        </Card>

        <Card withBorder padding="sm" radius="md">
          <Group justify="space-between" mb={4}>
            <Text size="sm" fw={600}>Durable Objects (PageRoom)</Text>
            <Text size="xs" c="dimmed">
              {formatBytes(stats.durableObjects.warmBytes)} / {formatBytes(stats.durableObjects.limitBytes)}
            </Text>
          </Group>
          <Progress value={doPct} size="sm" color={doPct > 80 ? 'red' : doPct > 50 ? 'orange' : 'teal'} mb="xs" />
          <Text size="xs" c="dimmed">
            {num(stats.durableObjects.warmRooms)} active DO room(s) · {num(stats.durableObjects.coldRooms)} cold page(s) in storage ({formatBytes(stats.durableObjects.coldBytes)})
          </Text>
          <Group gap="xs" mt="xs" align="flex-end" wrap="wrap">
            <Select
              size="xs"
              aria-label="Cold page idle age"
              w={140}
              value={idleDays}
              onChange={(v) => v && setIdleDays(v)}
              data={[
                { value: '30', label: '30+ days idle' },
                { value: '7', label: '7+ days idle' },
                { value: '0', label: 'All inactive' },
              ]}
            />
            <Button size="xs" variant="light" leftSection={<IconArchive size={14} />} loading={offloading} onClick={runColdOffload}>
              Offload cold pages &amp; prune D1
            </Button>
          </Group>
        </Card>
      </SimpleGrid>
      {offloadNote && <Alert color="teal" variant="light" py={6}>{offloadNote}</Alert>}

      <Card withBorder padding="sm" radius="md">
        <Text size="xs" c="dimmed" mb={6}>Requests per hour, last 24 h (peak {num(peak)})</Text>
        <div className="usage-bars" role="img" aria-label="Requests per hour for the last 24 hours">
          {hours.map((h) => (
            <div key={h.hour} className="usage-bar" title={`${new Date(h.hour * HOUR).toLocaleString([], { weekday: 'short', hour: 'numeric' })}: ${num(h.requests)} requests${h.errors ? `, ${num(h.errors)} errors` : ''}`}>
              <div className="usage-bar-fill" style={{ height: `${(h.requests / peak) * 100}%` }} />
            </div>
          ))}
        </div>
      </Card>

      <Stack gap="xs">
        {stats.users.map((u) => <UserRow key={u.id} u={u} />)}
      </Stack>
      <Text size="xs" c="dimmed">
        Counts signed-in API calls and live-sync connections, gathered in memory and saved about once a minute, so recent
        figures are close estimates. Cold pages stay readable transparently on demand from R2/WebDAV storage without keeping
        DO SQLite state warm.
      </Text>
    </Stack>
  );
}

function Stat({ label, value, color }: { label: string; value: string; color?: string }) {
  return (
    <Card withBorder padding="xs" radius="md">
      <Text size="xs" c="dimmed">{label}</Text>
      <Text fw={600} size="lg" c={color}>{value}</Text>
    </Card>
  );
}

function UserRow({ u }: { u: UserUsage }) {
  const perHour = u.requests_24h / 24;
  return (
    <Card withBorder padding="sm" radius="md">
      <Group justify="space-between" wrap="nowrap" align="flex-start">
        <div style={{ minWidth: 0 }}>
          <Group gap={6}>
            <Text fw={500}>{u.name}</Text>
            {u.role === 'admin' && <Badge size="xs" variant="light">Admin</Badge>}
            {!!u.disabled && <Badge size="xs" color="red" variant="light">Disabled</Badge>}
          </Group>
          <Text size="xs" c="dimmed" truncate="end">{u.email}</Text>
        </div>
        <Text size="xs" c="dimmed" style={{ flex: 'none' }}>{u.last_active ? `active ${timeAgo(u.last_active)}` : 'no activity yet'}</Text>
      </Group>
      <SimpleGrid cols={{ base: 2, sm: 4 }} spacing="xs" mt="xs">
        <Metric label="Requests 24 h / 7 d / 30 d" value={`${num(u.requests_24h)} / ${num(u.requests_7d)} / ${num(u.requests_30d)}`} />
        <Metric label="Rate, 24 h average · busiest hour" value={`${perHour < 10 ? perHour.toFixed(1) : Math.round(perHour)}/h · ${num(u.peak_hour)}/h`} />
        <Metric label="Errors · traffic in / out, 24 h" value={`${num(u.errors_24h)} · ${formatBytes(u.bytes_in_24h)} / ${formatBytes(u.bytes_out_24h)}`} />
        <Metric label="Files · comments" value={`${num(u.files)} · ${num(u.comments)}`} />
      </SimpleGrid>
      <Group justify="space-between" mt="xs" mb={2}>
        <Text size="xs" c="dimmed">Stored by them</Text>
        <Text size="xs">{formatBytes(u.storage_used)}</Text>
      </Group>
      {u.grants.map((g) => {
        const pct = g.limit_bytes ? Math.min(100, (g.used / g.limit_bytes) * 100) : 0;
        return (
          <div key={g.storage_name}>
            <Group justify="space-between" mb={2} mt={4}>
              <Text size="xs" c="dimmed">Shared “{g.storage_name}”</Text>
              <Text size="xs">{formatBytes(g.used)}{g.limit_bytes != null && ` / ${formatBytes(g.limit_bytes)}`}</Text>
            </Group>
            {g.limit_bytes != null && <Progress value={pct} size="sm" color={pct > 90 ? 'red' : pct > 70 ? 'orange' : 'blue'} />}
          </div>
        );
      })}
    </Card>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <Text size="xs" c="dimmed">{label}</Text>
      <Text size="sm">{value}</Text>
    </div>
  );
}
