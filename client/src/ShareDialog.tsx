import {
  ActionIcon,
  Badge,
  Button,
  Checkbox,
  CopyButton,
  Divider,
  Group,
  Modal,
  ScrollArea,
  Select,
  SimpleGrid,
  Stack,
  Text,
  TextInput,
  Tooltip,
} from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { IconChevronDown, IconChevronRight } from '@tabler/icons-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, type Page, ROLE_LABEL, type Role, type Share, type SharePageRole, type ShareScopeType } from './api';
import { href } from './route';
import { errorText } from './util';

export interface ShareScope {
  kind: ShareScopeType;
  id: string;
  name?: string;
}

interface ScopedDoc {
  id: string;
  title: string;
  project?: string;
  depth: number;
  shareRole: SharePageRole | null;
}

interface Props {
  scope: ShareScope;
  workspaceId?: string;
  opened: boolean;
  /** Edit links (and per-document editor permissions) require admin access. */
  canShareEdit: boolean;
  onClose: () => void;
  onError: (message: string) => void;
}

const linkUrl = (token: string) => `${window.location.origin}${href.share(token)}`;

function flattenTree(pages: Page[], rootParentId: string | null, depth = 0, project?: string): ScopedDoc[] {
  const out: ScopedDoc[] = [];
  for (const p of pages) {
    if ((p.parent_id ?? null) !== rootParentId) continue;
    out.push({ id: p.id, title: p.title || 'Untitled', project, depth, shareRole: p.share_role ?? null });
    out.push(...flattenTree(pages, p.id, depth + 1, project));
  }
  return out;
}

function flattenSubtree(pages: Page[], rootId: string): ScopedDoc[] {
  const root = pages.find((p) => p.id === rootId);
  if (!root) return [{ id: rootId, title: 'This page', depth: 0, shareRole: null }];
  return [{ id: root.id, title: root.title || 'Untitled', depth: 0, shareRole: root.share_role ?? null }, ...flattenTree(pages, root.id, 1)];
}

export function ShareDialog({ scope, workspaceId, opened, canShareEdit, onClose, onError }: Props) {
  const phone = useMediaQuery('(max-width: 48em)');
  const [shares, setShares] = useState<Share[]>([]);
  const [role, setRole] = useState<Role>('viewer');
  const [subpages, setSubpages] = useState(true);
  const [expires, setExpires] = useState('never');
  const [docs, setDocs] = useState<ScopedDoc[]>([]);
  const [customOpen, setCustomOpen] = useState(false);
  const [docFilter, setDocFilter] = useState('');

  const load = useCallback(async () => {
    try {
      const list = await api.shares(scope.id, scope.kind);
      setShares(list);
      if (scope.kind === 'workspace') {
        const tree = await api.tree(scope.id);
        const items: ScopedDoc[] = [];
        for (const proj of tree.projects) {
          items.push(...flattenTree(tree.pages[proj.id] ?? [], null, 0, proj.name));
        }
        setDocs(items);
      } else if (scope.kind === 'project') {
        const listPages = await api.pages(scope.id);
        setDocs(flattenTree(listPages, null, 0));
      } else if (workspaceId) {
        const tree = await api.tree(workspaceId);
        const all = Object.values(tree.pages).flat();
        setDocs(flattenSubtree(all, scope.id));
      } else {
        const info = await api.page(scope.id);
        setDocs([{ id: scope.id, title: info.page.title || scope.name || 'This page', depth: 0, shareRole: info.page.share_role ?? null }]);
      }
    } catch (e) {
      onError(errorText(e));
    }
  }, [scope.id, scope.kind, scope.name, workspaceId, onError]);

  useEffect(() => {
    if (opened) {
      setDocFilter('');
      void load();
    }
  }, [opened, load]);

  const filteredDocs = useMemo(() => {
    const q = docFilter.trim().toLocaleLowerCase();
    if (!q) return docs;
    return docs.filter(
      (d) => d.title.toLocaleLowerCase().includes(q) || (d.project && d.project.toLocaleLowerCase().includes(q))
    );
  }, [docs, docFilter]);

  const customCount = useMemo(() => docs.filter((d) => d.shareRole !== null).length, [docs]);

  const setDocRole = async (pageId: string, val: string | null) => {
    const nextRole: SharePageRole | null = !val || val === 'inherit' ? null : (val as SharePageRole);
    const prev = docs;
    setDocs((cur) => cur.map((d) => (d.id === pageId ? { ...d, shareRole: nextRole } : d)));
    try {
      await api.setPageShareRole(pageId, nextRole ?? 'inherit');
    } catch (e) {
      setDocs(prev);
      onError(errorText(e));
    }
  };

  const create = async () => {
    try {
      await api.createShare(scope.id, role, scope.kind === 'page' ? subpages : true, expires === 'never' ? null : Number(expires), {
        scopeType: scope.kind,
      });
      await load();
    } catch (e) {
      onError(errorText(e));
    }
  };

  const roleOptions = [
    { value: 'inherit', label: 'Inherit link default' },
    { value: 'none', label: 'No access (hide)' },
    ...(['viewer', 'commenter', 'editor'] as Role[]).map((r) => ({
      value: r,
      label: ROLE_LABEL[r],
      disabled: r === 'editor' && !canShareEdit,
    })),
  ];

  const linkRoleOptions = (['viewer', 'commenter', 'editor'] as Role[]).map((r) => ({
    value: r,
    label: ROLE_LABEL[r],
    disabled: r === 'editor' && !canShareEdit,
  }));

  const scopeLabel =
    scope.kind === 'workspace'
      ? `workspace "${scope.name || 'Workspace'}"`
      : scope.kind === 'project'
        ? `project "${scope.name || 'Project'}"`
        : 'this page';

  return (
    <Modal
      opened={opened}
      onClose={onClose}
      title={scope.kind === 'page' ? 'Share and publish' : `Share ${scope.kind}: ${scope.name || ''}`}
      size="lg"
      fullScreen={phone}
    >
      <Stack>
        <Text size="sm" c="dimmed">
          Anyone with a link gets its access across {scopeLabel}, subject to each document&apos;s own permission. <b>Can view</b> links work
          without signing in. Comment and edit links ask people to sign in first.
        </Text>
        <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="sm">
          <Select
            label="Default link access"
            value={role}
            onChange={(v) => v && setRole(v as Role)}
            data={linkRoleOptions}
            allowDeselect={false}
          />
          <Select
            label="Expires"
            value={expires}
            onChange={(v) => v && setExpires(v)}
            data={[
              { value: 'never', label: 'Never' },
              { value: '1', label: 'In 1 day' },
              { value: '7', label: 'In 7 days' },
              { value: '30', label: 'In 30 days' },
            ]}
            allowDeselect={false}
          />
        </SimpleGrid>
        <Group justify="space-between" wrap="wrap">
          <Group gap="md">
            {scope.kind === 'page' && (
              <Checkbox label="Include subpages" checked={subpages} onChange={(e) => setSubpages(e.currentTarget.checked)} />
            )}
            {docs.length > 0 && (
              <Button
                variant="subtle"
                size="compact-xs"
                leftSection={customOpen ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
                onClick={() => setCustomOpen((o) => !o)}
              >
                Per-document permissions{customCount ? ` (${customCount})` : ''}
              </Button>
            )}
          </Group>
          <Button onClick={create}>Create link</Button>
        </Group>

        {customOpen && (
          <Stack gap="xs" p="xs" style={{ border: '1px solid var(--line)', borderRadius: 8, background: 'var(--side)' }}>
            <Text size="xs" c="dimmed">
              Stored on each document and honored by every share link covering it (child pages inherit their parent unless set individually).
            </Text>
            {docs.length > 6 && (
              <TextInput size="xs" placeholder="Filter documents…" value={docFilter} onChange={(e) => setDocFilter(e.currentTarget.value)} />
            )}
            <ScrollArea.Autosize mah={240}>
              <Stack gap={6}>
                {filteredDocs.map((d) => (
                  <Group key={d.id} className="share-doc-row" justify="space-between" gap="xs" wrap="nowrap" style={{ paddingLeft: d.depth * 14 }}>
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <Text size="xs" fw={500} truncate="end">
                        {d.title}
                      </Text>
                      {d.project && (
                        <Text size="10px" c="dimmed" truncate="end">
                          {d.project}
                        </Text>
                      )}
                    </div>
                    <Select
                      size="xs"
                      w={{ base: 132, sm: 165 }}
                      value={d.shareRole ?? 'inherit'}
                      onChange={(val) => void setDocRole(d.id, val)}
                      data={roleOptions}
                      allowDeselect={false}
                    />
                  </Group>
                ))}
              </Stack>
            </ScrollArea.Autosize>
          </Stack>
        )}

        {shares.length > 0 && (
          <Stack gap="xs">
            <Divider />
            <Text size="sm" fw={600}>
              Links
            </Text>
            {shares.map((s) => (
              <Group key={s.token} gap="xs" wrap={phone ? 'wrap' : 'nowrap'}>
                <Badge variant="light" w={phone ? undefined : 106}>
                  {ROLE_LABEL[s.role]}
                </Badge>
                <TextInput
                  size="xs"
                  readOnly
                  value={linkUrl(s.token)}
                  style={{ flex: 1, minWidth: 160 }}
                  onFocus={(e) => e.currentTarget.select()}
                />
                <CopyButton value={linkUrl(s.token)}>
                  {({ copied, copy }) => (
                    <Button size="compact-xs" variant="light" onClick={copy}>
                      {copied ? 'Copied' : 'Copy'}
                    </Button>
                  )}
                </CopyButton>
                <Tooltip
                  label={`${scope.kind === 'page' ? (s.include_subpages ? 'With subpages' : 'This page only') : `Entire ${scope.kind}`}${customCount ? ` · ${customCount} doc rule${customCount === 1 ? '' : 's'}` : ''} · ${s.expires_at ? `expires ${new Date(s.expires_at).toLocaleDateString()}` : 'no expiry'}${s.created_by_name ? ` · by ${s.created_by_name}` : ''}`}
                >
                  <Text size="xs" c="dimmed" w={78} ta="right">
                    {scope.kind === 'page' ? (s.include_subpages ? '+ subpages' : 'page only') : scope.kind}
                  </Text>
                </Tooltip>
                <ActionIcon
                  variant="subtle"
                  color="red"
                  aria-label="Remove link"
                  onClick={async () => {
                    try {
                      await api.deleteShare(s.token);
                      await load();
                    } catch (e) {
                      onError(errorText(e));
                    }
                  }}
                >
                  ×
                </ActionIcon>
              </Group>
            ))}
          </Stack>
        )}
      </Stack>
    </Modal>
  );
}
