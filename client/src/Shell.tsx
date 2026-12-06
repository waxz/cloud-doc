import {
  ActionIcon,
  AppShell,
  Avatar,
  Badge,
  Burger,
  Button,
  Group,
  Loader,
  Menu,
  Modal,
  Progress,
  ScrollArea,
  SegmentedControl,
  Stack,
  Text,
  TextInput,
  Title,
  Tooltip,
  UnstyledButton,
  useMantineColorScheme,
} from '@mantine/core';
import { useDisclosure, useMediaQuery } from '@mantine/hooks';
import {
  IconAlertCircle,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconAffiliate,
  IconFileText,
  IconLock,
  IconLogout,
  IconMoon,
  IconLayoutSidebarLeftCollapse,
  IconLayoutSidebarLeftExpand,
  IconPaperclip,
  IconPlus,
  IconSearch,
  IconSelector,
  IconSettings,
  IconShare,
  IconShieldLock,
  IconSun,
  IconUsersGroup,
  IconX,
} from '@tabler/icons-react';
import { DeletePageDialog } from './DeletePageDialog';
import { WorkspaceForm } from './WorkspaceForm';
import { AdminPanel, Loading, OnceOpened, PageView, ProjectSettings, UserSettings, WorkspaceFiles, WorkspaceSettings } from './lazy';
import { ShareDialog } from './ShareDialog';
import { getFavorites, requestFind } from './util';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, atLeast, type DeletePreview, type Me, type Page, type Project, type SearchHit, type SearchResult, type Workspace } from './api';
import { PageTree } from './PageTree';
import { href, navigate } from './route';
import { colorFor, errorText, pollWhenVisible, readStoredWidth, saveStoredWidth, startWidthDrag, timeAgo } from './util';
import { GraphPanel } from './GraphPanel';
import { clearFinishedBackgroundTasks, dismissBackgroundTask, useBackgroundTasks } from './tasks';

interface Props {
  me: Me;
  workspace: Workspace;
  pageId?: string;
  commentId?: string;
  dark: boolean;
  /** Reloads the signed-in user's workspaces; resolves once they are in place. */
  onMeChanged: () => void | Promise<unknown>;
  onSignOut: () => void;
  onError: (message: string) => void;
}

export function Shell({ me, workspace, pageId, commentId, dark, onMeChanged, onSignOut, onError }: Props) {
  const [navOpen, nav] = useDisclosure(false);
  // On a computer the sidebar can be hidden to give the page the whole window (remembered per browser).
  const [navHidden, setNavHidden] = useState(() => {
    try { return localStorage.getItem('cloud-doc-nav-hidden') === '1'; } catch { return false; }
  });
  // lets the stylesheet give the page more room while the explorer is away
  useEffect(() => {
    document.body.classList.toggle('nav-hidden', navHidden);
    return () => document.body.classList.remove('nav-hidden');
  }, [navHidden]);
  const hideNav = useCallback((hidden: boolean) => {
    setNavHidden(hidden);
    try { localStorage.setItem('cloud-doc-nav-hidden', hidden ? '1' : '0'); } catch { /* not remembered */ }
  }, []);
  useEffect(() => {
    // Ctrl/Cmd+\ hides or shows the sidebar
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key === '\\') {
        event.preventDefault();
        hideNav(!navHidden);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [navHidden, hideNav]);
  const phone = useMediaQuery('(max-width: 48em)');
  const [navWidth, setNavWidth] = useState(() => readStoredWidth('cloud-doc-nav-width', 288, 220, 480));
  const { toggleColorScheme } = useMantineColorScheme();
  const [projects, setProjects] = useState<Project[]>([]);
  const [pages, setPages] = useState<Record<string, Page[]>>({});
  const [treeLoaded, setTreeLoaded] = useState(false);
  const [canCreateProjects, setCanCreateProjects] = useState(false);
  const [query, setQuery] = useState('');
  // Search either the words inside pages (on the server) or just page titles (instant, here, no request).
  const [searchMode, setSearchMode] = useState<'all' | 'pages' | 'comments' | 'titles'>(() => {
    try {
      const saved = localStorage.getItem('cloud-doc-search-mode');
      return saved === 'title' || saved === 'titles' ? 'titles' : saved === 'pages' || saved === 'comments' || saved === 'all' ? saved : 'all';
    } catch { return 'all'; }
  });
  const pickSearchMode = (mode: 'all' | 'pages' | 'comments' | 'titles') => {
    setSearchMode(mode);
    try { localStorage.setItem('cloud-doc-search-mode', mode); } catch { /* not remembered */ }
  };
  // Projects folded shut in the explorer (remembered per browser).
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>(() => {
    try { return JSON.parse(localStorage.getItem('cloud-doc-collapsed') ?? '{}') as Record<string, boolean>; } catch { return {}; }
  });
  const toggleProject = (id: string) => setCollapsed((c) => {
    const next = { ...c, [id]: !c[id] };
    if (!next[id]) delete next[id];
    try { localStorage.setItem('cloud-doc-collapsed', JSON.stringify(next)); } catch { /* not remembered */ }
    return next;
  });
  const searchInput = useRef<HTMLInputElement>(null);
  const [favorites, setFavorites] = useState(getFavorites);
  useEffect(() => {
    const sync = () => setFavorites(getFavorites());
    window.addEventListener('cloud-doc-favorites', sync);
    // Ctrl/Cmd+K jumps to search from anywhere.
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        searchInput.current?.focus();
        searchInput.current?.select();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('cloud-doc-favorites', sync);
      window.removeEventListener('keydown', onKey);
    };
  }, []);
  const [hits, setHits] = useState<SearchResult[] | null>(null);
  const [wsSettings, setWsSettings] = useState(false);
  const [graphOpen, setGraphOpen] = useState(false);
  const [projectDialog, setProjectDialog] = useState<{ project: Project | null } | null>(null);
  const [shareProject, setShareProject] = useState<Project | null>(null);
  const [newWorkspace, setNewWorkspace] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  useEffect(() => {
    const open = () => setFilesOpen(true);
    window.addEventListener('cloud-doc-open-workspace-files', open);
    return () => window.removeEventListener('cloud-doc-open-workspace-files', open);
  }, []);
  const [userSettings, setUserSettings] = useState<'profile' | 'storage' | null>(null);
  const [admin, setAdmin] = useState(false);
  /** Files picked from the tree's "Upload file…", handed to the page once it's open. */
  const [pendingUpload, setPendingUpload] = useState<{ pageId: string; files: File[] } | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const uploadTarget = useRef<string | null>(null);
  const wid = workspace.id;

  // The whole tree comes in one request; state is only replaced when something changed, so a
  // poll that finds nothing new doesn't re-render the sidebar.
  const lastTree = useRef('');
  const members = useRef(2);
  // A big workspace sends its tree a level at a time: these are the pages whose children have been asked for.
  const [partial, setPartial] = useState(false);
  const wanted = useRef(new Set<string>());
  const pageIdRef = useRef(pageId);
  pageIdRef.current = pageId;
  useEffect(() => {
    wanted.current = new Set();
    lastTree.current = '';
    setTreeLoaded(false);
    setCanCreateProjects(false);
  }, [wid]);
  const refresh = useCallback(async () => {
    try {
      const tree = await api.tree(wid, [...wanted.current], pageIdRef.current);
      members.current = tree.members;
      setPartial(tree.partial);
      setCanCreateProjects(tree.canCreateProjects);
      setTreeLoaded(true);
      const text = JSON.stringify(tree);
      if (text === lastTree.current) return;
      lastTree.current = text;
      setProjects(tree.projects);
      setPages(tree.pages);
    } catch (e) {
      setTreeLoaded(true);
      onError(errorText(e));
    }
  }, [wid, onError]);

  const needChildren = useCallback(
    (ids: string[]) => {
      const fresh = ids.filter((id) => !wanted.current.has(id));
      if (!fresh.length) return;
      fresh.forEach((id) => wanted.current.add(id));
      void refresh();
    },
    [refresh]
  );

  useEffect(() => {
    refresh();
    // Other people's new pages and renames show up without a reload. Every refresh costs
    // one request per project, so poll slowly, only while the tab is visible, and never
    // twice within 30 s however often the window is focused.
    // On your own there is nobody else to hear from, so it only refreshes when you come back to the tab.
    let last = Date.now();
    return pollWhenVisible(() => {
      if (members.current <= 1 && Date.now() - last < 15 * 60_000) return;
      last = Date.now();
      refresh();
    }, 120_000, 45_000);
  }, [refresh]);


  useEffect(() => {
    if (!query.trim() || searchMode === 'titles') return setHits(null);
    const source = searchMode === 'comments' ? 'comments' : searchMode === 'pages' ? 'pages' : 'all';
    const t = setTimeout(() => api.search(wid, query, source).then(setHits, (e) => onError(errorText(e))), 200);
    return () => clearTimeout(t);
  }, [query, searchMode, wid, onError]);

  /** Opens a page. A search stays up (it only ends with its exit button), so several results can be visited in turn. */
  const open = (id: string | null, keepSearch = false) => {
    navigate(href.workspace(wid, id ?? undefined));
    if (!keepSearch) setQuery('');
    nav.close();
  };

  const createPage = async (projectId: string, parentId: string | null) => {
    try {
      const page = await api.createPage(projectId, parentId);
      setPages((m) => ({ ...m, [projectId]: [...(m[projectId] ?? []), page] }));
      open(page.id);
    } catch (e) {
      onError(errorText(e));
    }
  };

  // Deleting asks first, and says what happens to the page's files (they belong to the workspace).
  const [deleting, setDeleting] = useState<{ page: Page; preview: DeletePreview | null } | null>(null);
  const deletePage = async (page: Page) => {
    setDeleting({ page, preview: null });
    try {
      setDeleting({ page, preview: await api.deletePreview(page.id) });
    } catch (e) {
      setDeleting(null);
      onError(errorText(e));
    }
  };
  const confirmDelete = async (deleteFiles: boolean) => {
    if (!deleting) return;
    const { page } = deleting;
    try {
      const outcome = await api.deletePage(page.id, deleteFiles ? 'delete' : 'keep');
      setDeleting(null);
      const list = pages[page.project_id] ?? [];
      const gone = new Set<string>();
      const collect = (id: string) => (gone.add(id), list.filter((p) => p.parent_id === id).forEach((c) => collect(c.id)));
      collect(page.id);
      setPages((m) => ({ ...m, [page.project_id]: list.filter((p) => !gone.has(p.id)) }));
      if (pageId && gone.has(pageId)) open(null);
      if (deleteFiles && outcome.filesKept > 0) onError(`Deleted. ${outcome.filesKept} file${outcome.filesKept === 1 ? ' was' : 's were'} kept because other pages use ${outcome.filesKept === 1 ? 'it' : 'them'} or you may not delete ${outcome.filesKept === 1 ? 'it' : 'them'}.`);
    } catch (e) {
      onError(errorText(e));
    }
  };

  const movePage = async (page: Page, parentId: string | null, position?: number, targetProjectId?: string, targetWorkspaceId?: string) => {
    if (!targetProjectId || targetProjectId === page.project_id) {
      // Show it right away; the server's answer (or a reload on error) settles it.
      setPages((m) => ({
        ...m,
        [page.project_id]: (m[page.project_id] ?? []).map((p) => (p.id === page.id ? { ...p, parent_id: parentId, position: position ?? Number.MAX_SAFE_INTEGER } : p)),
      }));
      try {
        const moved = await api.movePage(page.id, parentId, position);
        // Only the placement: the title and icon here are fresher than the saved ones.
        setPages((m) => ({
          ...m,
          [page.project_id]: (m[page.project_id] ?? []).map((p) => (p.id === page.id ? { ...p, parent_id: moved.parent_id, position: moved.position } : p)),
        }));
      } catch (e) {
        onError(errorText(e));
        refresh();
      }
      return;
    }
    const list = pages[page.project_id] ?? [];
    const movedTree = new Set<string>();
    const collect = (id: string) => (movedTree.add(id), list.filter((p) => p.parent_id === id).forEach((c) => collect(c.id)));
    collect(page.id);
    await api.movePage(page.id, parentId, position, targetProjectId);
    if (targetWorkspaceId && targetWorkspaceId !== wid) {
      if (pageId && movedTree.has(pageId)) navigate(href.workspace(targetWorkspaceId, page.id));
      else refresh();
    } else {
      refresh();
    }
  };

  const copyPage = async (page: Page, target: { workspaceId: string; projectId: string; parentId: string | null; includeSubpages: boolean }) => {
    const res = await api.copyPage(page.id, {
      projectId: target.projectId,
      parentId: target.parentId,
      includeSubpages: target.includeSubpages,
    });
    if (res.workspaceId !== wid) {
      navigate(href.workspace(res.workspaceId, res.page.id));
    } else {
      refresh();
      open(res.page.id);
    }
  };

  const patchPage = useCallback(
    (id: string, patch: Partial<Page>) =>
      setPages((m) => Object.fromEntries(Object.entries(m).map(([k, list]) => [k, list.map((p) => (p.id === id ? { ...p, ...patch } : p))]))),
    []
  );
  const onTitle = useCallback((id: string, title: string) => patchPage(id, { title }), [patchPage]);
  const onIcon = useCallback((id: string, icon: string) => patchPage(id, { icon }), [patchPage]);

  const favoritePages = useMemo(() => {
    const all = Object.values(pages).flat();
    return favorites.map((id) => all.find((p) => p.id === id)).filter((p): p is Page => !!p);
  }, [favorites, pages]);
  const projectName = useMemo(() => Object.fromEntries(projects.map((p) => [p.id, p.name])), [projects]);
  // A workspace too big to hold whole in the browser looks titles up on the server instead.
  const [serverTitleHits, setServerTitleHits] = useState<SearchHit[] | null>(null);
  useEffect(() => {
    if (!partial || searchMode !== 'titles' || !query.trim()) return setServerTitleHits(null);
    const t = setTimeout(() => api.search(wid, query, 'titles').then((items) => setServerTitleHits(items.filter((hit): hit is SearchHit => hit.kind !== 'comment' && hit.kind !== 'discussion')), (e) => onError(errorText(e))), 200);
    return () => clearTimeout(t);
  }, [partial, searchMode, query, wid, onError]);

  // Title search: matching pages across the workspace, each with the pages above it, found without asking the server.
  const titleHits = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    if (searchMode !== 'titles' || !q) return null;
    if (partial) {
      return (serverTitleHits ?? []).map((h) => ({
        page: { id: h.id, project_id: h.project_id, parent_id: null, title: h.title, icon: (h as { icon?: string }).icon ?? '', position: 0, updated_at: 0 } as Page,
        trail: projectName[h.project_id] ?? '',
      }));
    }
    const all = Object.values(pages).flat();
    const byId = new Map(all.map((p) => [p.id, p]));
    const trail = (p: Page): string => {
      const names: string[] = [];
      for (let up = p.parent_id ? byId.get(p.parent_id) : undefined, n = 0; up && n < 8; up = up.parent_id ? byId.get(up.parent_id) : undefined, n++) names.unshift(up.title || 'Untitled');
      return [projectName[p.project_id] ?? '', ...names].filter(Boolean).join(' / ');
    };
    return all.filter((p) => (p.title || 'Untitled').toLocaleLowerCase().includes(q)).slice(0, 50).map((p) => ({ page: p, trail: trail(p) }));
  }, [query, searchMode, pages, projectName, partial, serverTitleHits]);
  const linkFor = useCallback((id: string) => href.workspace(wid, id), [wid]);
  const workspaceArticles = useMemo(
    () =>
      Object.entries(pages).flatMap(([pid, list]) =>
        list.map((p) => ({ id: p.id, title: p.title || 'Untitled', project: projectName[pid] ?? '' }))
      ),
    [pages, projectName]
  );
  const recentPages = useMemo(
    () =>
      Object.values(pages)
        .flat()
        .sort((a, b) => b.updated_at - a.updated_at)
        .slice(0, 6),
    [pages]
  );
  const totalPages = useMemo(() => Object.values(pages).reduce((sum, list) => sum + list.length, 0), [pages]);
  const currentPageUpdatedAt = useMemo(() => {
    if (!pageId) return undefined;
    for (const list of Object.values(pages)) {
      const hit = list.find((p) => p.id === pageId);
      if (hit) return hit.updated_at;
    }
    return undefined;
  }, [pages, pageId]);
  const openGraphTarget = (id: string, threadId?: string) => {
    navigate(href.workspace(wid, id, threadId));
    setGraphOpen(false);
    nav.close();
  };
  const showSidebar = (
    <Tooltip label="Show sidebar (Ctrl+\)">
      <ActionIcon variant="subtle" color="gray" size={phone ? 'lg' : 'md'} aria-label="Show sidebar" onClick={() => hideNav(false)}><IconLayoutSidebarLeftExpand size={18} /></ActionIcon>
    </Tooltip>
  );
  const themeToggle = (
    <Tooltip label={dark ? 'Light mode' : 'Dark mode'}>
      <ActionIcon variant="subtle" color="gray" size={phone ? 'lg' : 'md'} aria-label={dark ? 'Light mode' : 'Dark mode'} onClick={() => toggleColorScheme()}>
        {dark ? <IconSun size={18} /> : <IconMoon size={18} />}
      </ActionIcon>
    </Tooltip>
  );
  const burger = phone ? <Burger opened={navOpen} onClick={nav.toggle} size="sm" aria-label="Pages" /> : navHidden ? showSidebar : null;

  return (
    <AppShell navbar={{ width: navWidth, breakpoint: 'sm', collapsed: { mobile: !navOpen, desktop: navHidden } }} padding={0}>
      <AppShell.Navbar className="navbar">
        {!phone && !navHidden && (
          <div
            className="nav-resizer"
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize explorer sidebar"
            aria-valuemin={220}
            aria-valuemax={480}
            aria-valuenow={navWidth}
            tabIndex={0}
            onPointerDown={(event) => startWidthDrag(event, navWidth, 220, 480, 1, 'cloud-doc-nav-width', setNavWidth)}
            onKeyDown={(event) => {
              if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
              event.preventDefault();
              const next = saveStoredWidth('cloud-doc-nav-width', navWidth + (event.key === 'ArrowRight' ? 16 : -16), 220, 480);
              setNavWidth(next);
            }}
          />
        )}
        <AppShell.Section p="xs" className="nav-head">
          <Group gap={4} wrap="nowrap">
            <Menu position="bottom-start" width={260} withinPortal>
              <Menu.Target>
                <UnstyledButton className="ws-switch" style={{ flex: 1, minWidth: 0 }}>
                  <Avatar size={26} radius="sm" color={colorFor(wid)} variant="filled">
                    {(workspace.displayName ?? workspace.name).slice(0, 1).toUpperCase()}
                  </Avatar>
                  <Text fw={600} size="sm" truncate="end" style={{ flex: 1 }}>
                    {workspace.displayName ?? workspace.name}
                  </Text>
                  <IconSelector size={14} />
                </UnstyledButton>
              </Menu.Target>
              <Menu.Dropdown>
                <Menu.Label>Workspaces</Menu.Label>
                {me.workspaces.map((w) => (
                  <Menu.Item key={w.id} onClick={() => navigate(href.workspace(w.id))} fw={w.id === wid ? 600 : 400}>
                    {w.displayName ?? w.name}
                  </Menu.Item>
                ))}
                {(me.canCreateWorkspaces || me.user.role === 'admin') && (
                  <Menu.Item leftSection={<IconPlus size={15} />} onClick={() => setNewWorkspace(true)}>
                    New workspace
                  </Menu.Item>
                )}
              </Menu.Dropdown>
            </Menu>
            {phone && (
              <ActionIcon variant="subtle" color="gray" onClick={nav.close} aria-label="Close pages">
                <IconX size={18} />
              </ActionIcon>
            )}
          {!phone && (
              <Tooltip label="Hide sidebar (Ctrl+\)">
                <ActionIcon variant="subtle" color="gray" aria-label="Hide sidebar" onClick={() => hideNav(true)}><IconLayoutSidebarLeftCollapse size={18} /></ActionIcon>
              </Tooltip>
            )}
          </Group>
          <div className="nav-tools">
            <Button variant="subtle" color="gray" size="compact-sm" px={6} styles={{ section: { marginInlineEnd: 4 } }} leftSection={<IconUsersGroup size={15} />} onClick={() => setWsSettings(true)} aria-label="Workspace settings">
              Settings
            </Button>
            <Button variant="subtle" color="gray" size="compact-sm" px={6} styles={{ section: { marginInlineEnd: 4 } }} leftSection={<IconPaperclip size={15} />} onClick={() => setFilesOpen(true)} aria-label="Workspace files">
              Files
            </Button>
            <Button variant="subtle" color="gray" size="compact-sm" px={6} styles={{ section: { marginInlineEnd: 4 } }} leftSection={<IconAffiliate size={15} />} onClick={() => setGraphOpen(true)} aria-label="Open knowledge graph">
              Graph
            </Button>
          </div>
          <TextInput
            mt={6}
            size="sm"
            placeholder={searchMode === 'titles' ? 'Find a page by title' : searchMode === 'comments' ? 'Search comments' : searchMode === 'pages' ? 'Search articles' : 'Search workspace'}
            ref={searchInput}
            leftSection={<IconSearch size={15} />}
            value={query}
            onChange={(e) => setQuery(e.currentTarget.value)}
            onKeyDown={(e) => { if (e.key === 'Escape') setQuery(''); }}
            rightSection={query && <ActionIcon size="sm" variant="subtle" color="gray" aria-label="Exit search" onClick={() => setQuery('')}><IconX size={14} /></ActionIcon>}
          />
          <SegmentedControl
            mt={6}
            size="xs"
            fullWidth
            value={searchMode}
            onChange={(v) => pickSearchMode(v as 'all' | 'pages' | 'comments' | 'titles')}
            data={[{ value: 'all', label: 'All' }, { value: 'pages', label: 'Pages' }, { value: 'comments', label: 'Comments' }, { value: 'titles', label: 'Titles' }]}
            aria-label="What to search"
          />
        </AppShell.Section>
        <AppShell.Section grow component={ScrollArea} px="xs" type="auto">
          {titleHits ? (
            <Stack gap={2}>
              {titleHits.length === 0 && <Text size="sm" c="dimmed" p={8}>No page with that title</Text>}
              {titleHits.map(({ page: p, trail }) => (
                <div key={p.id} className={`hit${p.id === pageId ? ' is-active' : ''}`} onClick={() => open(p.id, true)}>
                  <div className="hit-title">{p.icon ? `${p.icon} ` : ''}{p.title || 'Untitled'}</div>
                  {trail && <div className="hit-project">{trail}</div>}
                </div>
              ))}
            </Stack>
          ) : hits ? (
            <Stack gap={2}>
              {hits.length === 0 && (
                <Text size="sm" c="dimmed" p={8}>
                  No matches
                </Text>
              )}
              {hits.map((h) => (
                h.kind === 'page' ? (
                  <div key={h.id} className={`hit${h.id === pageId ? ' is-active' : ''}`}>
                    <div className="hit-title" onClick={() => open(h.id, true)}>{h.title || 'Untitled'} <span className="hit-project">· {projectName[h.project_id]}</span></div>
                    {h.matches.length > 0 ? h.matches.map((m) => (
                      <div
                        key={m.n}
                        className="hit-match"
                        title="Jump to this match"
                        onClick={() => {
                          requestFind({ pageId: h.id, words: query.split(/\s+/).filter(Boolean), n: m.n, before: m.before, text: m.text });
                          open(h.id, true);
                        }}
                      >
                        <span className="hit-before">…{m.before}</span><mark>{m.text}</mark><span className="hit-after">{m.after}…</span>
                      </div>
                    )) : (
                      <div className="hit-snippet">{renderSnippet(h.snippet)}</div>
                    )}
                  </div>
                ) : (
                  <div
                    key={`${h.kind}-${h.thread_id}`}
                    className="hit hit-annotation"
                    role="button"
                    tabIndex={0}
                    onClick={() => openGraphTarget(h.page_id, h.thread_id)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        openGraphTarget(h.page_id, h.thread_id);
                      }
                    }}
                  >
                    <div className="hit-title">{h.kind === 'comment' ? 'Passage note' : 'Discussion'} · {h.title || 'Untitled'}</div>
                    <div className="hit-project">{h.author_name} · {projectName[h.project_id]}</div>
                    {h.quote && <div className="hit-snippet">“{h.quote}”</div>}
                    <div className="hit-snippet">{h.snippet}</div>
                  </div>
                )
              ))}
            </Stack>
          ) : (
            <>
            {favoritePages.length > 0 && (
              <div className="project">
                <Text size="xs" fw={600} c="dimmed" tt="uppercase" className="project-head">Favorites</Text>
                {favoritePages.map((p) => (
                  <div
                    key={p.id}
                    role="button"
                    tabIndex={0}
                    className={`tree-row${p.id === pageId ? ' active' : ''}`}
                    onClick={() => open(p.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        open(p.id);
                      }
                    }}
                  >
                    <span className="tree-spacer" />
                    <span className="tree-icon">{p.icon || <IconFileText size={15} stroke={1.6} />}</span>
                    <span className="tree-title">{p.title || 'Untitled'}</span>
                  </div>
                ))}
              </div>
            )}
            {projects.map((project) => (
              <div key={project.id} className="project">
                <Group justify="space-between" className="project-head" wrap="nowrap" gap={0}>
                  <UnstyledButton
                    onClick={() => toggleProject(project.id)}
                    aria-expanded={!collapsed[project.id]}
                    aria-label={`${collapsed[project.id] ? 'Expand' : 'Collapse'} ${project.name}`}
                    style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0, flex: 1 }}
                  >
                    {collapsed[project.id] ? <IconChevronRight size={14} /> : <IconChevronDown size={14} />}
                    <Text size="xs" fw={600} c="dimmed" tt="uppercase" truncate="end">
                      {project.name}
                    </Text>
                    {project.readOnly && (
                      <Tooltip label="Read only">
                        <IconLock size={12} aria-label="Read only" style={{ flex: 'none', opacity: 0.6 }} />
                      </Tooltip>
                    )}
                    {collapsed[project.id] && <Text size="xs" c="dimmed">({(pages[project.id] ?? []).length})</Text>}
                  </UnstyledButton>
                  <Group gap={0} wrap="nowrap" className="project-actions">
                    {atLeast(project.role, 'editor') && (
                      <Tooltip label="Share project">
                        <ActionIcon size="sm" variant="subtle" color="gray" onClick={() => setShareProject(project)} aria-label={`Share ${project.name}`}>
                          <IconShare size={13} />
                        </ActionIcon>
                      </Tooltip>
                    )}
                    {atLeast(project.role, 'admin') && (
                      <Tooltip label="Project settings">
                        <ActionIcon size="sm" variant="subtle" color="gray" onClick={() => setProjectDialog({ project })} aria-label={`Settings for ${project.name}`}>
                          <IconSettings size={14} />
                        </ActionIcon>
                      </Tooltip>
                    )}
                    {atLeast(project.role, 'editor') && (
                      <Tooltip label="New page">
                        <ActionIcon size="sm" variant="subtle" color="gray" onClick={() => createPage(project.id, null)} aria-label={`New page in ${project.name}`}>
                          <IconPlus size={14} />
                        </ActionIcon>
                      </Tooltip>
                    )}
                  </Group>
                </Group>
                {!collapsed[project.id] && <PageTree
                  workspaceId={wid}
                  workspaces={me.workspaces}
                  projects={projects}
                  allPages={pages}
                  projectId={project.id}
                  pages={pages[project.id] ?? []}
                  canEdit={atLeast(project.role, 'editor')}
                  activeId={pageId}
                  linkFor={linkFor}
                  onOpen={open}
                  onCreate={(parentId) => createPage(project.id, parentId)}
                  onDelete={deletePage}
                  onMove={movePage}
                  onCopy={copyPage}
                  onUpload={(p) => {
                    uploadTarget.current = p.id;
                    fileInput.current?.click();
                  }}
                  onNeedChildren={partial ? needChildren : undefined}
                />}
              </div>
            ))}
            </>
          )}
          {canCreateProjects && (
            <Button variant="subtle" color="gray" size="compact-sm" leftSection={<IconPlus size={14} />} onClick={() => setProjectDialog({ project: null })} my="xs">
              New project
            </Button>
          )}
        </AppShell.Section>
        <SidebarTasks />
        <AppShell.Section p="xs" className="nav-footer">
          <Menu position="top-start" width={240} withinPortal>
            <Menu.Target>
              <UnstyledButton className="me-button">
                <Avatar src={me.user.avatar || null} size={28} radius="xl" color={colorFor(me.user.id)} variant="filled">
                  {me.user.name.slice(0, 1).toUpperCase()}
                </Avatar>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <Text size="sm" fw={500} truncate="end">
                    {me.user.name}
                  </Text>
                  <Text size="xs" c="dimmed" truncate="end">
                    {me.user.email}
                  </Text>
                </div>
                <IconChevronDown size={14} />
              </UnstyledButton>
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.Item leftSection={<IconSettings size={15} />} onClick={() => setUserSettings('profile')}>
                Settings and storage
              </Menu.Item>
              {me.user.role === 'admin' && (
                <Menu.Item leftSection={<IconShieldLock size={15} />} onClick={() => setAdmin(true)}>
                  Admin
                </Menu.Item>
              )}
              <Menu.Divider />
              <Menu.Item color="red" leftSection={<IconLogout size={15} />} onClick={onSignOut}>
                Sign out
              </Menu.Item>
            </Menu.Dropdown>
          </Menu>
        </AppShell.Section>
      </AppShell.Navbar>
      <AppShell.Main className={`main${workspace.style?.background && workspace.style.background !== 'default' ? ` ws-bg-${workspace.style.background}` : ''}`}>
        {pageId ? (
          <Loading>
          <PageView
            key={pageId}
            workspaceId={wid}
            workspaceStyle={workspace.style}
            workspaceArticles={workspaceArticles}
            pageId={pageId}
            knownUpdatedAt={currentPageUpdatedAt}
            initialCommentId={commentId}
            me={me.user}
            dark={dark}
            leading={burger}
            trailing={themeToggle}
            linkFor={linkFor}
            onTitle={onTitle}
            onIcon={onIcon}
            onError={onError}
            pendingUpload={pendingUpload?.pageId === pageId ? pendingUpload.files : undefined}
            onPendingTaken={() => setPendingUpload(null)}
            onNeedStorage={() => setUserSettings('storage')}
          />
          </Loading>
        ) : (
          <div className="workspace-landing">
            <Group justify="space-between" className="page-header" wrap="nowrap" gap="xs">
              <Group gap={8} wrap="nowrap" style={{ minWidth: 0 }}>
                {burger}
                <Avatar size={22} radius="sm" color={colorFor(wid)} variant="filled">
                  {(workspace.displayName ?? workspace.name).slice(0, 1).toUpperCase()}
                </Avatar>
                <Text size="sm" fw={600} truncate="end">
                  {workspace.displayName ?? workspace.name}
                </Text>
              </Group>
              {themeToggle}
            </Group>
            <div className="workspace-landing-body">
              {!treeLoaded ? (
                <Group gap="xs" role="status">
                  <Loader size="sm" />
                  <Text size="sm" c="dimmed">Loading workspace…</Text>
                </Group>
              ) : (
                <Stack gap="lg" className="workspace-hub">
                  <div className="workspace-hub-hero">
                    <Group justify="space-between" align="center" wrap="wrap" gap="md">
                      <Group gap="md" wrap="nowrap">
                        <Avatar size={48} radius="md" color={colorFor(wid)} variant="filled">
                          {(workspace.displayName ?? workspace.name).slice(0, 1).toUpperCase()}
                        </Avatar>
                        <div>
                          <Title order={2} lh={1.2}>{workspace.displayName ?? workspace.name}</Title>
                          <Text size="sm" c="dimmed" mt={2}>
                            {projects.length} {projects.length === 1 ? 'project' : 'projects'} · {totalPages} {totalPages === 1 ? 'page' : 'pages'}
                          </Text>
                        </div>
                      </Group>
                      <Group gap="xs" wrap="wrap">
                        {projects[0] && atLeast(projects[0].role, 'editor') && (
                          <Button leftSection={<IconPlus size={16} />} onClick={() => createPage(projects[0]!.id, null)}>
                            New page in {projects[0].name}
                          </Button>
                        )}
                        <Button variant="default" leftSection={<IconPaperclip size={15} />} onClick={() => setFilesOpen(true)}>
                          Files
                        </Button>
                        <Button variant="default" leftSection={<IconAffiliate size={15} />} onClick={() => setGraphOpen(true)}>
                          Graph
                        </Button>
                      </Group>
                    </Group>
                  </div>
                  {recentPages.length > 0 ? (
                    <Stack gap={8}>
                      <Text size="xs" fw={650} tt="uppercase" c="dimmed" style={{ letterSpacing: '0.06em' }}>
                        Recent pages
                      </Text>
                      <div className="workspace-recent-grid">
                        {recentPages.map((p) => (
                          <button key={p.id} type="button" className="workspace-recent-card-item" onClick={() => open(p.id)}>
                            <Group gap="sm" wrap="nowrap" align="flex-start" style={{ minWidth: 0, width: '100%' }}>
                              <span className="workspace-recent-icon">{p.icon || <IconFileText size={16} stroke={1.6} />}</span>
                              <div style={{ minWidth: 0, flex: 1 }}>
                                <Text size="sm" fw={600} truncate="end">
                                  {p.title || 'Untitled'}
                                </Text>
                                <Group justify="space-between" gap="xs" mt={4} wrap="nowrap">
                                  <Text size="xs" c="dimmed" truncate="end">
                                    {projectName[p.project_id] ?? ''}
                                  </Text>
                                  <Text size="xs" c="dimmed" style={{ flex: 'none' }}>
                                    {timeAgo(p.updated_at)}
                                  </Text>
                                </Group>
                              </div>
                            </Group>
                          </button>
                        ))}
                      </div>
                    </Stack>
                  ) : (
                    <div className="workspace-empty-box">
                      <Stack align="center" gap="xs">
                        <Text fw={500} size="sm">Pick a page, or start a new one.</Text>
                        <Text size="xs" c="dimmed" ta="center">
                          Use the explorer on the left to organize pages into projects, upload files, and collaborate live.
                        </Text>
                      </Stack>
                    </div>
                  )}
                </Stack>
              )}
            </div>
          </div>
        )}
      </AppShell.Main>
      <input
        ref={fileInput}
        type="file"
        multiple
        hidden
        onChange={(e) => {
          const files = [...(e.currentTarget.files ?? [])];
          e.currentTarget.value = '';
          const target = uploadTarget.current;
          if (!target || !files.length) return;
          setPendingUpload({ pageId: target, files });
          open(target);
        }}
      />
      <OnceOpened open={wsSettings}>
      <WorkspaceSettings
        workspace={workspace}
        me={me.user}
        opened={wsSettings}
        onClose={() => setWsSettings(false)}
        onChanged={onMeChanged}
        onError={onError}
      />
      </OnceOpened>
      <OnceOpened open={!!projectDialog}>
      <ProjectSettings
        project={projectDialog?.project ?? null}
        workspaceId={wid}
        opened={!!projectDialog}
        onClose={() => setProjectDialog(null)}
        onChanged={() => refresh()}
        onError={onError}
      />
      </OnceOpened>
      {shareProject && (
        <ShareDialog
          scope={{ kind: 'project', id: shareProject.id, name: shareProject.name }}
          workspaceId={wid}
          opened={!!shareProject}
          canShareEdit={atLeast(shareProject.role, 'admin')}
          onClose={() => setShareProject(null)}
          onError={onError}
        />
      )}
      <NewWorkspace
        opened={newWorkspace}
        onClose={() => setNewWorkspace(false)}
        onCreated={async (w) => {
          // The new workspace must be in the list before its address opens, or the app thinks it doesn't exist.
          await onMeChanged();
          navigate(href.workspace(w.id));
        }}
        onError={onError}
      />
      <OnceOpened open={!!userSettings}><UserSettings opened={!!userSettings} tab={userSettings ?? 'profile'} onClose={() => setUserSettings(null)} onChanged={onMeChanged} onError={onError} /></OnceOpened>
      {me.user.role === 'admin' && <OnceOpened open={admin}><AdminPanel me={me.user} opened={admin} onClose={() => setAdmin(false)} onChanged={onMeChanged} onError={onError} /></OnceOpened>}
      <OnceOpened open={filesOpen}><WorkspaceFiles workspaceId={wid} opened={filesOpen} onClose={() => setFilesOpen(false)} me={me.user} pageId={pageId ?? null} canInsert={!!pageId} onOpenPage={(id) => open(id)} onError={onError} /></OnceOpened>
      <Modal opened={graphOpen} onClose={() => setGraphOpen(false)} title="Workspace knowledge graph" size="min(1100px, 94vw)" fullScreen={phone} centered>
        <GraphPanel wid={wid} onOpenPage={openGraphTarget} />
      </Modal>
      <DeletePageDialog page={deleting?.page ?? null} preview={deleting?.preview ?? null} onCancel={() => setDeleting(null)} onConfirm={confirmDelete} />
    </AppShell>
  );
}

function SidebarTasks() {
  const tasks = useBackgroundTasks();
  if (!tasks.length) return null;
  const running = tasks.filter((t) => t.status === 'running').length;
  const finished = tasks.length - running;
  return (
    <AppShell.Section px="xs" pb="xs" className="bg-tasks" aria-label="Background tasks">
      <Group justify="space-between" mb={4} wrap="nowrap">
        <Group gap={6} wrap="nowrap">
          <Text size="xs" fw={650} tt="uppercase" c="dimmed" style={{ letterSpacing: '0.05em' }}>
            Background tasks
          </Text>
          {running > 0 && <Badge size="xs" variant="light">{running}</Badge>}
        </Group>
        {finished > 0 && (
          <Button size="compact-xs" variant="subtle" color="gray" onClick={clearFinishedBackgroundTasks}>
            Clear
          </Button>
        )}
      </Group>
      <Stack gap={6}>
        {tasks.map((task) => (
          <div key={task.id} className={`bg-task-item is-${task.status}`}>
            <Group justify="space-between" wrap="nowrap" gap={6}>
              <Group gap={6} wrap="nowrap" style={{ minWidth: 0, flex: 1 }}>
                {task.status === 'running' ? (
                  <Loader size={12} style={{ flex: 'none' }} />
                ) : task.status === 'done' ? (
                  <IconCheck size={13} color="var(--mantine-color-teal-6)" style={{ flex: 'none' }} />
                ) : (
                  <IconAlertCircle size={13} color="var(--mantine-color-red-6)" style={{ flex: 'none' }} />
                )}
                <Text size="xs" fw={600} truncate="end">{task.title}</Text>
              </Group>
              {task.status !== 'running' && (
                <ActionIcon size="xs" variant="subtle" color="gray" aria-label={`Dismiss ${task.title}`} onClick={() => dismissBackgroundTask(task.id)}>
                  <IconX size={12} />
                </ActionIcon>
              )}
            </Group>
            {task.detail && (
              <Text size="xs" c={task.status === 'error' ? 'red' : 'dimmed'} className="bg-task-detail">
                {task.detail}
              </Text>
            )}
            {task.status === 'running' && (
              <Progress size={4} mt={4} value={task.progress ?? 100} animated />
            )}
          </div>
        ))}
      </Stack>
    </AppShell.Section>
  );
}

export function NewWorkspace({
  opened,
  onClose,
  onCreated,
  onError,
}: {
  opened: boolean;
  onClose: () => void;
  onCreated: (w: Workspace) => void;
  onError: (message: string) => void;
}) {
  return (
    <Modal opened={opened} onClose={onClose} title="New workspace">
      {opened && <WorkspaceForm onCreated={(w) => { onCreated(w); onClose(); }} onError={onError} />}
    </Modal>
  );
}

/** Renders FTS5 <mark> highlights cleanly as JSX without dangerouslySetInnerHTML. */
function renderSnippet(s: string) {
  const parts = s.split(/(<mark>|<\/mark>)/);
  const out = [];
  let marked = false;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (p === '<mark>') marked = true;
    else if (p === '</mark>') marked = false;
    else if (p) out.push(marked ? <mark key={i}>{p}</mark> : p);
  }
  return out;
}
