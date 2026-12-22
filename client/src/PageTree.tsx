import { ActionIcon, Button, Checkbox, Group, Loader, Menu, Modal, Select, Stack, Text } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import {
  IconChevronRight,
  IconCopy,
  IconDots,
  IconFileText,
  IconLink,
  IconLinkPlus,
  IconPlus,
  IconTrash,
  IconArrowsMove,
  IconUpload,
} from '@tabler/icons-react';
import { useEffect, useMemo, useState } from 'react';
import { api, atLeast, type Page, type Project, type Workspace } from './api';
import { startBackgroundTask } from './tasks';
import { errorText } from './util';

type Zone = 'before' | 'inside' | 'after';
type TransferMode = 'move' | 'copy' | 'link';

interface Props {
  workspaceId: string;
  workspaces: Workspace[];
  projects: Project[];
  allPages: Record<string, Page[]>;
  projectId: string;
  pages: Page[];
  canEdit: boolean;
  activeId?: string;
  linkFor: (pageId: string) => string;
  onOpen: (id: string, keepSearch?: boolean, targetWorkspaceId?: string | null) => void;
  onCreate: (parentId: string | null) => void;
  onDelete: (page: Page) => void;
  onMove: (page: Page, parentId: string | null, position?: number, projectId?: string, workspaceId?: string) => Promise<void> | void;
  onCopy: (page: Page, target: { workspaceId: string; projectId: string; parentId: string | null; includeSubpages: boolean }) => Promise<void> | void;
  onLink: (page: Page, target: { workspaceId: string; projectId: string; parentId: string | null }) => Promise<void> | void;
  onUpload: (page: Page) => void;
  /** Called with the pages that are unfolded but whose children haven't been loaded (a big workspace loads its tree a level at a time). */
  onNeedChildren?: (ids: string[]) => void;
}

/** Which pages are expanded, per project, kept across reloads. */
function useExpanded(projectId: string) {
  const key = `cloud-doc:open:${projectId}`;
  const [open, setOpen] = useState<Set<string>>(() => {
    try {
      return new Set(JSON.parse(localStorage.getItem(key) ?? '[]') as string[]);
    } catch {
      return new Set();
    }
  });
  const save = (next: Set<string>) => {
    setOpen(next);
    try {
      localStorage.setItem(key, JSON.stringify([...next]));
    } catch {
      // Private mode: expansion just isn't remembered.
    }
  };
  return [open, save] as const;
}

/** All descendants of a page (to keep moves from creating cycles). */
export function descendants(pages: Page[], id: string): Set<string> {
  const out = new Set<string>([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const p of pages) if (p.parent_id && out.has(p.parent_id) && !out.has(p.id)) (out.add(p.id), (grew = true));
  }
  return out;
}

/**
 * A project's page tree: chevrons to fold, the page's emoji, drag and drop
 * to move or reorder (top or bottom edge = before or after, middle = inside),
 * and a ⋯ menu with the same actions for touch screens.
 */
export function PageTree({
  workspaceId,
  workspaces,
  projects,
  allPages,
  projectId,
  pages,
  canEdit,
  activeId,
  linkFor,
  onOpen,
  onCreate,
  onDelete,
  onMove,
  onCopy,
  onLink,
  onUpload,
  onNeedChildren,
}: Props) {
  const phone = useMediaQuery('(max-width: 48em)');
  const [open, setOpen] = useExpanded(projectId);
  const [drag, setDrag] = useState<string | null>(null);
  const [over, setOver] = useState<{ id: string; zone: Zone } | null>(null);
  const [transfer, setTransfer] = useState<{ page: Page; mode: TransferMode } | null>(null);
  const [menuId, setMenuId] = useState<string | null>(null);

  const children = useMemo(() => {
    const m = new Map<string | null, Page[]>();
    for (const p of [...pages].sort((a, b) => a.position - b.position)) {
      const list = m.get(p.parent_id) ?? [];
      list.push(p);
      m.set(p.parent_id, list);
    }
    return m;
  }, [pages]);

  // Unfolded pages whose children aren't loaded yet: ask for them.
  useEffect(() => {
    if (!onNeedChildren) return;
    const need = pages.filter((p) => open.has(p.id) && p.has_children && !(children.get(p.id)?.length)).map((p) => p.id);
    if (need.length) onNeedChildren(need);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pages, open]);

  // Unfold the way to the open page.
  useEffect(() => {
    if (!activeId) return;
    const byId = new Map(pages.map((p) => [p.id, p]));
    const next = new Set(open);
    let p = byId.get(activeId);
    let changed = false;
    while (p?.parent_id) {
      if (!next.has(p.parent_id)) (next.add(p.parent_id), (changed = true));
      p = byId.get(p.parent_id);
    }
    if (changed) setOpen(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId, pages]);

  const toggle = (id: string) => {
    const next = new Set(open);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setOpen(next);
  };

  const drop = (target: Page, zone: Zone) => {
    const page = pages.find((p) => p.id === drag);
    setDrag(null);
    setOver(null);
    if (!page || descendants(pages, page.id).has(target.id)) return;
    if (zone === 'inside') {
      if (!open.has(target.id)) toggle(target.id);
      return onMove(page, target.id);
    }
    const siblings = (children.get(target.parent_id) ?? []).filter((p) => p.id !== page.id);
    const i = siblings.findIndex((p) => p.id === target.id);
    const neighbour = zone === 'before' ? siblings[i - 1] : siblings[i + 1];
    const position = neighbour ? (target.position + neighbour.position) / 2 : target.position + (zone === 'before' ? -1 : 1);
    onMove(page, target.parent_id, position);
  };

  const zoneOf = (e: React.DragEvent<HTMLElement>): Zone => {
    const r = e.currentTarget.getBoundingClientRect();
    const y = (e.clientY - r.top) / r.height;
    return y < 0.28 ? 'before' : y > 0.72 ? 'after' : 'inside';
  };

  const copyLink = (p: Page) => navigator.clipboard?.writeText(new URL(linkFor(p.id), window.location.origin).href);

  const rows = (parentId: string | null, depth: number): React.ReactNode =>
    (children.get(parentId) ?? []).map((p) => {
      const kids = children.get(p.id) ?? [];
      const expandable = kids.length > 0 || !!p.has_children;
      const isOpen = open.has(p.id);
      const isLinked = !!p.link_page_id;
      const openTargetId = p.link_page_id ?? p.id;
      const isActive = p.id === activeId || (!!p.link_page_id && p.link_page_id === activeId);
      const cls = ['tree-row', isActive && 'active', menuId === p.id && 'menu-open', p.id === drag && 'dragging', over?.id === p.id && `drop-${over.zone}`]
        .filter(Boolean)
        .join(' ');
      return (
        <div key={p.id} role="treeitem" aria-expanded={expandable ? isOpen : undefined} aria-selected={isActive}>
          <div
            className={cls}
            style={{ paddingLeft: 4 + depth * 16 }}
            onClick={() => onOpen(openTargetId, false, p.link_workspace_id)}
            draggable={canEdit}
            onDragStart={(e) => {
              setDrag(p.id);
              e.dataTransfer.effectAllowed = 'move';
              e.dataTransfer.setData('text/plain', p.title || 'Untitled');
            }}
            onDragEnd={() => (setDrag(null), setOver(null))}
            onDragOver={(e) => {
              if (!drag || drag === p.id) return;
              e.preventDefault();
              const zone = zoneOf(e);
              if (over?.id !== p.id || over.zone !== zone) setOver({ id: p.id, zone });
            }}
            onDragLeave={() => over?.id === p.id && setOver(null)}
            onDrop={(e) => (e.preventDefault(), drop(p, zoneOf(e)))}
            data-page-id={p.id}
          >
            <button
              className={`tree-chevron${isOpen ? ' open' : ''}${expandable ? '' : ' empty'}`}
              aria-label={isOpen ? 'Collapse' : 'Expand'}
              onClick={(e) => (e.stopPropagation(), expandable && toggle(p.id))}
              tabIndex={expandable ? 0 : -1}
            >
              <IconChevronRight size={phone ? 16 : 14} />
            </button>
            <span className="tree-icon">{p.icon || <IconFileText size={16} stroke={1.6} />}</span>
            <span className="tree-title">{p.title || 'Untitled'}</span>
            {isLinked && (
              <span className="tree-link-badge" title="Linked note">
                <IconLink size={12} />
              </span>
            )}
            {(canEdit || workspaces.length > 0) && (
              <span className="tree-actions" onClick={(e) => e.stopPropagation()}>
                <Menu
                  position="bottom-end"
                  withinPortal
                  width={200}
                  opened={menuId === p.id}
                  onChange={(next) => setMenuId((cur) => (next ? p.id : cur === p.id ? null : cur))}
                >
                  <Menu.Target>
                    <ActionIcon size={phone ? 'lg' : 'md'} variant="default" aria-label={`Actions for ${p.title || 'Untitled'}`}>
                      <IconDots size={phone ? 18 : 16} />
                    </ActionIcon>
                  </Menu.Target>
                  <Menu.Dropdown>
                    {canEdit && !isLinked && (
                      <Menu.Item leftSection={<IconPlus size={15} />} onClick={() => (onCreate(p.id), toggle(p.id))}>
                        Add subpage
                      </Menu.Item>
                    )}
                    {canEdit && !isLinked && (
                      <Menu.Item leftSection={<IconUpload size={15} />} onClick={() => onUpload(p)}>
                        Upload file…
                      </Menu.Item>
                    )}
                    {canEdit && (
                      <Menu.Item leftSection={<IconArrowsMove size={15} />} onClick={() => setTransfer({ page: p, mode: 'move' })}>
                        Move to…
                      </Menu.Item>
                    )}
                    <Menu.Item leftSection={<IconCopy size={15} />} onClick={() => setTransfer({ page: p, mode: 'copy' })}>
                      Copy to…
                    </Menu.Item>
                    <Menu.Item leftSection={<IconLinkPlus size={15} />} onClick={() => setTransfer({ page: p, mode: 'link' })}>
                      Link to…
                    </Menu.Item>
                    <Menu.Item leftSection={<IconLink size={15} />} onClick={() => copyLink(p)}>
                      Copy link
                    </Menu.Item>
                    {canEdit && <Menu.Divider />}
                    {canEdit && (
                      <Menu.Item color="red" leftSection={<IconTrash size={15} />} onClick={() => onDelete(p)}>
                        {isLinked ? 'Remove link' : 'Delete'}
                      </Menu.Item>
                    )}
                  </Menu.Dropdown>
                </Menu>
                {canEdit && !isLinked && (
                  <ActionIcon
                    size={phone ? 'lg' : 'md'}
                    variant="default"
                    aria-label={`Add subpage to ${p.title || 'Untitled'}`}
                    onClick={() => {
                      onCreate(p.id);
                      if (!isOpen) toggle(p.id);
                    }}
                  >
                    <IconPlus size={phone ? 18 : 16} />
                  </ActionIcon>
                )}
              </span>
            )}
          </div>
          {isOpen && kids.length > 0 && (
            // --guide places the line that joins a page's subpages, under its chevron.
            <div role="group" style={{ '--guide': `${15 + depth * 16}px` } as React.CSSProperties}>{rows(p.id, depth + 1)}</div>
          )}
        </div>
      );
    });

  return (
    <div role="tree">
      {rows(null, 0)}
      {pages.length === 0 && (
        <Text size="xs" c="dimmed" px={10} py={4}>
          No pages yet
        </Text>
      )}
      <TransferPageDialog
        transfer={transfer}
        currentWorkspaceId={workspaceId}
        workspaces={workspaces}
        currentProjects={projects}
        currentPages={allPages}
        sourcePages={pages}
        onClose={() => setTransfer(null)}
        onSubmit={async ({ workspaceId: targetWid, projectId: targetPid, parentId, includeSubpages }) => {
          if (!transfer) return;
          if (transfer.mode === 'move') {
            await onMove(transfer.page, parentId, undefined, targetPid, targetWid);
          } else if (transfer.mode === 'copy') {
            await onCopy(transfer.page, { workspaceId: targetWid, projectId: targetPid, parentId, includeSubpages });
          } else {
            await onLink(transfer.page, { workspaceId: targetWid, projectId: targetPid, parentId });
          }
        }}
      />
    </div>
  );
}

/** Picks a destination workspace, project, and parent page for moving or copying an article. */
function TransferPageDialog({
  transfer,
  currentWorkspaceId,
  workspaces,
  currentProjects,
  currentPages,
  sourcePages,
  onClose,
  onSubmit,
}: {
  transfer: { page: Page; mode: TransferMode } | null;
  currentWorkspaceId: string;
  workspaces: Workspace[];
  currentProjects: Project[];
  currentPages: Record<string, Page[]>;
  sourcePages: Page[];
  onClose: () => void;
  onSubmit: (target: { workspaceId: string; projectId: string; parentId: string | null; includeSubpages: boolean }) => Promise<void>;
}) {
  const page = transfer?.page ?? null;
  const mode = transfer?.mode ?? 'move';
  const [targetWid, setTargetWid] = useState(currentWorkspaceId);
  const [targetPid, setTargetPid] = useState('');
  const [targetParent, setTargetParent] = useState('');
  const [includeSubpages, setIncludeSubpages] = useState(true);
  const [remoteTrees, setRemoteTrees] = useState<Record<string, { projects: Project[]; pages: Record<string, Page[]> }>>({});
  const [loadingTree, setLoadingTree] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!transfer) return;
    setTargetWid(currentWorkspaceId);
    const curEditable = currentProjects.some((pr) => pr.id === transfer.page.project_id && atLeast(pr.role, 'editor'));
    const fallbackProject = currentProjects.find((pr) => atLeast(pr.role, 'editor'))?.id ?? '';
    setTargetPid(curEditable ? transfer.page.project_id : fallbackProject);
    setTargetParent(curEditable ? (transfer.page.parent_id ?? '') : '');
    setIncludeSubpages(true);
    setError('');
  }, [transfer, currentWorkspaceId, currentProjects]);

  useEffect(() => {
    if (!transfer || targetWid === currentWorkspaceId || remoteTrees[targetWid]) return;
    let alive = true;
    setLoadingTree(true);
    setError('');
    api
      .tree(targetWid)
      .then((res) => {
        if (!alive) return;
        setRemoteTrees((prev) => ({ ...prev, [targetWid]: { projects: res.projects, pages: res.pages } }));
        const firstEditable = res.projects.find((pr) => atLeast(pr.role, 'editor'))?.id ?? '';
        setTargetPid(firstEditable);
        setTargetParent('');
      })
      .catch((e) => {
        if (alive) setError(errorText(e));
      })
      .finally(() => {
        if (alive) setLoadingTree(false);
      });
    return () => {
      alive = false;
    };
  }, [transfer, targetWid, currentWorkspaceId, remoteTrees]);

  const activeTree =
    targetWid === currentWorkspaceId
      ? { projects: currentProjects, pages: currentPages }
      : remoteTrees[targetWid] ?? { projects: [], pages: {} };

  const editableProjects = useMemo(
    () => activeTree.projects.filter((pr) => atLeast(pr.role, 'editor')),
    [activeTree.projects]
  );

  const projectPages = useMemo(
    () => (targetPid ? activeTree.pages[targetPid] ?? [] : []),
    [activeTree.pages, targetPid]
  );

  const blocked = useMemo(() => {
    if (!page || mode !== 'move' || targetWid !== currentWorkspaceId || targetPid !== page.project_id) {
      return new Set<string>();
    }
    return descendants(projectPages, page.id);
  }, [page, mode, targetWid, currentWorkspaceId, targetPid, projectPages]);

  const parentOptions = useMemo(() => {
    const byId = new Map(projectPages.map((p) => [p.id, p]));
    const label = (p: Page) => {
      const parts: string[] = [];
      for (let q: Page | undefined = p; q; q = q.parent_id ? byId.get(q.parent_id) : undefined) parts.unshift(q.title || 'Untitled');
      return parts.join(' / ');
    };
    return [{ value: '', label: 'Top level of the project' }].concat(
      projectPages
        .filter((p) => !blocked.has(p.id))
        .map((p) => ({ value: p.id, label: label(p) }))
        .sort((a, b) => a.label.localeCompare(b.label))
    );
  }, [projectPages, blocked]);

  const hasSubpages = !!page && (!!page.has_children || sourcePages.some((p) => p.parent_id === page.id));
  const unchangedMove =
    mode === 'move' &&
    !!page &&
    targetWid === currentWorkspaceId &&
    targetPid === page.project_id &&
    (targetParent || null) === (page.parent_id ?? null);

  const actionVerb = mode === 'move' ? 'Move' : mode === 'copy' ? 'Copy' : 'Link';
  const progressVerb = mode === 'move' ? 'Moving' : mode === 'copy' ? 'Copying' : 'Linking';
  const doneVerb = mode === 'move' ? 'Moved' : mode === 'copy' ? 'Copied' : 'Linked';

  const submit = () => {
    if (!page || !targetPid) return;
    const label = page.title || 'Untitled';
    const payload = {
      workspaceId: targetWid,
      projectId: targetPid,
      parentId: targetParent || null,
      includeSubpages: mode === 'copy' ? includeSubpages : true,
    };
    onClose();
    void startBackgroundTask(
      `${progressVerb} “${label}”`,
      async ({ update }) => {
        update({ detail: mode === 'link' ? 'Creating linked shortcut…' : 'Transferring article and attachments…', progress: 35 });
        await onSubmit(payload);
        return `${doneVerb} “${label}”`;
      },
      { detail: 'Starting…', progress: 15 }
    ).catch(() => undefined);
  };

  return (
    <Modal opened={!!page} onClose={onClose} title={`${actionVerb} "${page?.title || 'Untitled'}"`}>
      <Stack>
        {mode === 'link' && (
          <Text size="xs" c="dimmed">
            Creates a linked shortcut under the chosen project or note so all edits stay synchronized.
          </Text>
        )}
        <Select
          label="Workspace"
          data={workspaces.map((w) => ({ value: w.id, label: w.displayName || w.name }))}
          value={targetWid}
          onChange={(nextWid) => {
            if (!nextWid) return;
            setTargetWid(nextWid);
            const nextTree = nextWid === currentWorkspaceId ? { projects: currentProjects } : remoteTrees[nextWid];
            if (nextTree) {
              const nextPid =
                nextWid === currentWorkspaceId && page && nextTree.projects.some((pr) => pr.id === page.project_id && atLeast(pr.role, 'editor'))
                  ? page.project_id
                  : nextTree.projects.find((pr) => atLeast(pr.role, 'editor'))?.id ?? '';
              setTargetPid(nextPid);
              setTargetParent(nextWid === currentWorkspaceId && page && nextPid === page.project_id ? (page.parent_id ?? '') : '');
            } else {
              setTargetPid('');
              setTargetParent('');
            }
          }}
          searchable={workspaces.length > 5}
          allowDeselect={false}
          comboboxProps={{ withinPortal: true }}
        />
        {loadingTree ? (
          <Group gap="xs" py="xs">
            <Loader size="xs" />
            <Text size="xs" c="dimmed">Loading projects…</Text>
          </Group>
        ) : editableProjects.length === 0 ? (
          <Text size="xs" c="dimmed">
            You need editor access to at least one project in this workspace.
          </Text>
        ) : (
          <>
            <Select
              label="Project"
              data={editableProjects.map((pr) => ({ value: pr.id, label: pr.name }))}
              value={targetPid}
              onChange={(nextPid) => {
                if (!nextPid) return;
                setTargetPid(nextPid);
                setTargetParent(targetWid === currentWorkspaceId && page && nextPid === page.project_id ? (page.parent_id ?? '') : '');
              }}
              searchable={editableProjects.length > 5}
              allowDeselect={false}
              comboboxProps={{ withinPortal: true }}
            />
            <Select
              label="Put it under"
              data={parentOptions}
              value={targetParent}
              onChange={(v) => setTargetParent(v ?? '')}
              searchable
              allowDeselect={false}
              comboboxProps={{ withinPortal: true }}
            />
          </>
        )}
        {mode === 'copy' && hasSubpages && (
          <Checkbox
            label="Include subpages"
            checked={includeSubpages}
            onChange={(e) => setIncludeSubpages(e.currentTarget.checked)}
          />
        )}
        {error && (
          <Text size="xs" c="red">
            {error}
          </Text>
        )}
        <Button onClick={submit} loading={busy} disabled={!targetPid || editableProjects.length === 0 || loadingTree || unchangedMove}>
          {actionVerb}
        </Button>
      </Stack>
    </Modal>
  );
}
