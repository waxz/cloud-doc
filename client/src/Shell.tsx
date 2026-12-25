import {
  ActionIcon,
  AppShell,
  Avatar,
  Badge,
  Breadcrumbs,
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
} from '@mantine/core';
import { useDisclosure, useMediaQuery } from '@mantine/hooks';
import {
  IconAlertCircle,
  IconArrowLeft,
  IconBookmark,
  IconCheck,
  IconChevronDown,
  IconChevronRight,
  IconAffiliate,
  IconFileText,
  IconFolder,
  IconHome,
  IconLock,
  IconLogout,
  IconLayoutSidebarLeftCollapse,
  IconLayoutSidebarLeftExpand,
  IconPaperclip,
  IconPlus,
  IconSearch,
  IconSelector,
  IconSettings,
  IconShare,
  IconShieldLock,
  IconUsersGroup,
  IconX,
  IconArrowsMaximize,
  IconArrowsMinimize,
  IconDots,
  IconFolderOpen,
  IconInbox,
  IconTrash,
} from '@tabler/icons-react';
import { ThemeMenu } from './ThemeMenu';
import { useInbox } from './useInbox';
import { AdminPanel, DeletePageDialog, GraphPanel, InboxDialog, ShareDialog, TrashDialog, WorkspaceForm, Loading, OnceOpened, PageView, ProjectSettings, UserSettings, WebClips, WorkspaceFiles, WorkspaceSettings } from './lazy';
import { getFavorites, markCreatedPageForEdit, requestFind } from './util';
import { startTransition, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, atLeast, type DeletePreview, type Me, type Page, type Project, type SearchHit, type SearchResult, type WebClip, type Workspace } from './api';
import { PageOpening } from './PageOpening';
import { editorShown, onPageReady, onReaderDrawn } from './pageReady';
import { PageTree } from './PageTree';
import { href, navigate } from './route';
import { colorFor, errorText, pollWhenVisible, readStoredWidth, saveStoredWidth, startWidthDrag, timeAgo } from './util';
import { attachMobileSwipeNav } from './viewport';
import { clearFinishedBackgroundTasks, dismissBackgroundTask, useBackgroundTasks } from './tasks';

interface Props {
  me: Me;
  workspace: Workspace;
  pageId?: string;
  projectId?: string;
  commentId?: string;
  dark: boolean;
  /** Reloads the signed-in user's workspaces; resolves once they are in place. */
  onMeChanged: () => void | Promise<unknown>;
  onSignOut: () => void;
  onError: (message: string) => void;
}

export function Shell({ me, workspace, pageId, projectId, commentId, dark, onMeChanged, onSignOut, onError }: Props) {
  const [navOpen, nav] = useDisclosure(false);
  const navOpenRef = useRef(navOpen);
  navOpenRef.current = navOpen;
  useEffect(() => {
    return attachMobileSwipeNav({
      isLeftOpen: () => navOpenRef.current,
      isRightOpen: () => document.body.classList.contains('is-right-drawer-open'),
      onOpenLeft: () => nav.open(),
      onCloseLeft: () => nav.close(),
      onOpenRight: () => window.dispatchEvent(new CustomEvent('cloud-doc-open-right-panel')),
      onCloseRight: () => window.dispatchEvent(new CustomEvent('cloud-doc-close-right-panel')),
    });
    // nav helpers are stable from useDisclosure.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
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
  const setAllCollapsed = (shut: boolean) => {
    const next: Record<string, boolean> = shut ? Object.fromEntries(projects.map((p) => [p.id, true])) : {};
    try { localStorage.setItem('cloud-doc-collapsed', JSON.stringify(next)); } catch { /* not remembered */ }
    setCollapsed(next);
  };
  const ensureProjectOpen = useCallback((id: string) => {
    setCollapsed((c) => {
      if (!c[id]) return c;
      const next = { ...c };
      delete next[id];
      try { localStorage.setItem('cloud-doc-collapsed', JSON.stringify(next)); } catch { /* not remembered */ }
      return next;
    });
  }, []);
  useEffect(() => {
    if (projectId) ensureProjectOpen(projectId);
  }, [projectId, ensureProjectOpen]);
  const searchInput = useRef<HTMLInputElement>(null);
  // Opening the app on a page, the page comes first: the sidebar's contents (explorer, search, menus) render once the
  // page's text is on screen, or after 3 s at most, instead of in the same render, which the page's text waited for.
  // (Opening the menu on a phone shows them at once.)
  const [navReady, setNavReady] = useState(() => !pageId || editorShown());
  useEffect(() => {
    if (navReady) return;
    const show = () => startTransition(() => setNavReady(true));
    const offDrawn = onReaderDrawn(show);
    const offReady = onPageReady(show);
    const timer = setTimeout(show, 3000);
    return () => {
      offDrawn();
      offReady();
      clearTimeout(timer);
    };
  }, [navReady]);
  const inbox = useInbox();
  const [inboxOpen, setInboxOpen] = useState(false);
  const [trashOpen, setTrashOpen] = useState(false);
  const [favorites, setFavorites] = useState(getFavorites);
  useEffect(() => {
    const sync = () => setFavorites(getFavorites());
    window.addEventListener('cloud-doc-favorites', sync);
    // Ctrl/Cmd+K jumps to search from anywhere.
    const onKey = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        const focus = () => {
          searchInput.current?.focus();
          searchInput.current?.select();
        };
        if (searchInput.current) focus();
        else {
          // the sidebar hasn't rendered yet: render it now, then focus its search box
          setNavReady(true);
          requestAnimationFrame(focus);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('cloud-doc-favorites', sync);
      window.removeEventListener('keydown', onKey);
    };
  }, []);
  const [hits, setHits] = useState<SearchResult[] | null>(null);
  const [clipHits, setClipHits] = useState<WebClip[]>([]);
  const [wsSettings, setWsSettings] = useState(false);
  const [graphOpen, setGraphOpen] = useState(false);
  const [projectDialog, setProjectDialog] = useState<{ project: Project | null } | null>(null);
  const [shareProject, setShareProject] = useState<Project | null>(null);
  const [newWorkspace, setNewWorkspace] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [clipsOpen, setClipsOpen] = useState(false);
  const [clipKeywordReq, setClipKeywordReq] = useState<{ keyword: string; n: number } | null>(null);
  const jumpToKeywordFilter = useCallback((rawKw: string) => {
    const clean = rawKw.trim().replace(/^#+/, '').toLocaleLowerCase();
    if (!clean) return;
    setSearchMode('all');
    setQuery(`#${clean}`);
    setClipKeywordReq((prev) => ({ keyword: clean, n: (prev?.n ?? 0) + 1 }));
    setClipsOpen(true);
  }, []);
  useEffect(() => {
    const onKeywordFilter = (event: Event) => {
      const kw = (event as CustomEvent<{ keyword?: string }>).detail?.keyword;
      if (kw) jumpToKeywordFilter(kw);
    };
    window.addEventListener('cloud-doc-filter-keyword', onKeywordFilter);
    return () => window.removeEventListener('cloud-doc-filter-keyword', onKeywordFilter);
  }, [jumpToKeywordFilter]);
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
    if (!query.trim() || searchMode === 'titles') {
      setClipHits([]);
      return setHits(null);
    }
    const source = searchMode === 'comments' ? 'comments' : searchMode === 'pages' ? 'pages' : 'all';
    const t = setTimeout(() => {
      api.search(wid, query, source).then(setHits, (e) => onError(errorText(e)));
      if (searchMode === 'all') {
        api.workspaceClips(wid, { q: query.trim() }).then((r) => setClipHits(r.clips.slice(0, 8)), () => setClipHits([]));
      } else {
        setClipHits([]);
      }
    }, 200);
    return () => clearTimeout(t);
  }, [query, searchMode, wid, onError]);

  /** Opens a page. A search stays up (it only ends with its exit button), so several results can be visited in turn. */
  const open = (id: string | null, keepSearch = false, targetWorkspaceId?: string | null) => {
    navigate(href.workspace(targetWorkspaceId || wid, id ?? undefined));
    if (!keepSearch) setQuery('');
    nav.close();
  };

  const createPage = async (projectId: string, parentId: string | null) => {
    try {
      const page = await api.createPage(projectId, parentId);
      setPages((m) => ({ ...m, [projectId]: [...(m[projectId] ?? []), page] }));
      markCreatedPageForEdit(page.id);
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
  const confirmDelete = async (forever: boolean, deleteFiles: boolean) => {
    if (!deleting) return;
    const { page } = deleting;
    try {
      const files = deleteFiles ? 'delete' : 'keep';
      const outcome = forever ? await api.deletePageForever(page.id, files) : await api.deletePage(page.id);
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

  const linkPage = async (page: Page, target: { workspaceId: string; projectId: string; parentId: string | null }) => {
    await api.linkPage(page.id, {
      projectId: target.projectId,
      parentId: target.parentId,
    });
    if (target.workspaceId !== wid) {
      navigate(href.workspace(target.workspaceId));
    } else {
      refresh();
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
  const allCollapsed = projects.length > 0 && projects.every((p) => collapsed[p.id]);
  const showSidebar = (
    <Tooltip label="Show sidebar (Ctrl+\)">
      <ActionIcon variant="default" size={phone ? 'lg' : 'md'} aria-label="Show sidebar" onClick={() => hideNav(false)}><IconLayoutSidebarLeftExpand size={18} /></ActionIcon>
    </Tooltip>
  );
  const themeToggle = <ThemeMenu size={phone ? 'lg' : 'md'} />;
  const currentProject = pageId ? projects.find((p) => (pages[p.id] ?? []).some((x) => x.id === pageId)) : undefined;
  const pageTrailing = (
    <>
      {!phone && currentProject && atLeast(currentProject.role, 'editor') && (
        <Button size="compact-sm" variant="default" leftSection={<IconPlus size={14} />} onClick={() => createPage(currentProject.id, null)} aria-label="New doc">
          New doc
        </Button>
      )}
      {themeToggle}
    </>
  );
  const burger = phone ? <Burger opened={navOpen} onClick={nav.toggle} size="sm" aria-label="Pages" /> : navHidden ? showSidebar : null;

  return (
    <AppShell navbar={{ width: navWidth, breakpoint: 'sm', collapsed: { mobile: !navOpen, desktop: navHidden } }} padding={0}>
      <AppShell.Navbar className="navbar">
        {(navReady || navOpen) && (
          <>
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
                    <Avatar size={32} radius="md" color={colorFor(wid)} variant="filled" aria-hidden="true">
                      {(workspace.displayName ?? workspace.name).slice(0, 1).toUpperCase()}
                    </Avatar>
                    <span className="ws-names">
                      <Text fw={650} size="sm" truncate="end">
                        {workspace.displayName ?? workspace.name}
                      </Text>
                      <Text size="xs" c="dimmed" truncate="end">
                        {projects.length} {projects.length === 1 ? 'project' : 'projects'}
                      </Text>
                    </span>
                    <IconSelector size={14} />
                  </UnstyledButton>
                </Menu.Target>
                <Menu.Dropdown>
                  <Menu.Label>Workspaces</Menu.Label>
                  {me.workspaces.map((w) => (
                    <Menu.Item
                      key={w.id}
                      onClick={() => navigate(href.workspace(w.id))}
                      fw={w.id === wid ? 600 : 400}
                      aria-current={w.id === wid}
                      leftSection={
                        <Avatar size={22} radius="sm" color={colorFor(w.id)} variant="filled" aria-hidden="true">
                          {(w.displayName ?? w.name).slice(0, 1).toUpperCase()}
                        </Avatar>
                      }
                      rightSection={w.id === wid ? <IconCheck size={14} /> : null}
                    >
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
                <ActionIcon size="lg" variant="default" onClick={nav.close} aria-label="Close pages">
                  <IconX size={20} />
                </ActionIcon>
              )}
            {!phone && (
                <Tooltip label="Hide sidebar (Ctrl+\)">
                  <ActionIcon size="md" variant="default" aria-label="Hide sidebar" onClick={() => hideNav(true)}><IconLayoutSidebarLeftCollapse size={18} /></ActionIcon>
                </Tooltip>
              )}
            </Group>
            <nav className="nav-quick" aria-label="Main">
              <UnstyledButton className={`nav-quick-item${!pageId && !projectId ? ' is-current' : ''}`} onClick={() => open(null)}>
                <IconHome size={17} stroke={1.7} />
                <span>Home</span>
              </UnstyledButton>
              <UnstyledButton className="nav-quick-item" onClick={() => setInboxOpen(true)} aria-label={inbox.unread ? `Inbox, ${inbox.unread} unread` : 'Inbox'}>
                <IconInbox size={17} stroke={1.7} />
                <span>Inbox</span>
                {inbox.unread > 0 && <span className="nav-badge">{inbox.unread}</span>}
              </UnstyledButton>
            </nav>
            <TextInput
              mt={6}
              size="sm"
              placeholder={searchMode === 'titles' ? 'Find a page by title' : searchMode === 'comments' ? 'Search comments' : searchMode === 'pages' ? 'Search articles' : 'Search workspace'}
              ref={searchInput}
              leftSection={<IconSearch size={15} />}
              value={query}
              onChange={(e) => setQuery(e.currentTarget.value)}
              onKeyDown={(e) => { if (e.key === 'Escape') setQuery(''); }}
              rightSectionWidth={query || phone ? undefined : 58}
              rightSection={query
                ? <ActionIcon size="sm" variant="default" aria-label="Exit search" onClick={() => setQuery('')}><IconX size={14} /></ActionIcon>
                : !phone && <kbd className="nav-kbd">{/Mac|iP(hone|ad)/.test(navigator.platform) ? '⌘K' : 'Ctrl K'}</kbd>}
            />
            <SegmentedControl
              mt={6}
              size="xs"
              fullWidth
              className="nav-search-mode"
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
                {hits.length === 0 && clipHits.length === 0 && (
                  <Text size="sm" c="dimmed" p={8}>
                    No matches
                  </Text>
                )}
                {clipHits.map((c) => (
                  <div key={`clip-${c.id}`} className={`hit${c.page_id === pageId ? ' is-active' : ''}`} onClick={() => open(c.page_id, true)}>
                    <div className="hit-title">
                      {c.kind === 'html' ? 'HTML' : 'Bookmark'} · {c.title || 'Untitled'}
                    </div>
                    <div className="hit-project">
                      {c.project_name ? `${c.project_name} · ` : ''}{c.page_title}
                    </div>
                    {c.keywords.length > 0 && (
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 3 }}>
                        {c.keywords.map((kw) => (
                          <button
                            key={kw}
                            type="button"
                            className="html-keyword-chip"
                            onClick={(e) => {
                              e.stopPropagation();
                              jumpToKeywordFilter(kw);
                            }}
                          >
                            #{kw}
                          </button>
                        ))}
                      </div>
                    )}
                    {c.url && <div className="hit-snippet">{c.url}</div>}
                  </div>
                ))}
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
              <div className="explorer-head">
                <span>Projects</span>
                {projects.length > 0 && (
                  <Tooltip label={allCollapsed ? 'Expand all projects' : 'Collapse all projects'}>
                    <ActionIcon size="sm" variant="subtle" color="gray" aria-label={allCollapsed ? 'Expand all projects' : 'Collapse all projects'} onClick={() => setAllCollapsed(!allCollapsed)}>
                      {allCollapsed ? <IconArrowsMaximize size={14} /> : <IconArrowsMinimize size={14} />}
                    </ActionIcon>
                  </Tooltip>
                )}
              </div>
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
                  <Group justify="space-between" className="project-head" wrap="nowrap" gap={4}>
                    <UnstyledButton
                      className="project-toggle"
                      onClick={() => toggleProject(project.id)}
                      aria-expanded={!collapsed[project.id]}
                      aria-label={`${collapsed[project.id] ? 'Expand' : 'Collapse'} ${project.name}`}
                      style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0, flex: 1 }}
                    >
                      <IconChevronRight className={`project-chevron${collapsed[project.id] ? '' : ' open'}`} size={phone ? 16 : 14} />
                      {(() => {
                        const Folder = collapsed[project.id] ? IconFolder : IconFolderOpen;
                        return <Folder size={16} stroke={1.9} className="project-folder" style={{ color: `var(--mantine-color-${colorFor(project.id)}-6)` }} />;
                      })()}
                      <Text size="sm" fw={600} truncate="end">
                        {project.name}
                      </Text>
                      {project.readOnly && (
                        <Tooltip label="Read only">
                          <IconLock size={12} aria-label="Read only" style={{ flex: 'none', opacity: 0.6 }} />
                        </Tooltip>
                      )}
                      <span className="project-count">{(pages[project.id] ?? []).length}</span>
                    </UnstyledButton>
                    <Group gap={phone ? 4 : 3} wrap="nowrap" className="project-actions">
                      {atLeast(project.role, 'editor') && (
                        <Menu position="bottom-end" width={200} withinPortal>
                          <Menu.Target>
                            <ActionIcon size={phone ? 'lg' : 'md'} variant="default" aria-label={`Menu for project ${project.name}`}>
                              <IconDots size={phone ? 17 : 15} />
                            </ActionIcon>
                          </Menu.Target>
                          <Menu.Dropdown>
                            <Menu.Label>{project.name}</Menu.Label>
                            <Menu.Item leftSection={<IconShare size={15} />} onClick={() => setShareProject(project)}>
                              Share project
                            </Menu.Item>
                            {atLeast(project.role, 'admin') && (
                              <Menu.Item leftSection={<IconSettings size={15} />} onClick={() => setProjectDialog({ project })}>
                                Project settings
                              </Menu.Item>
                            )}
                          </Menu.Dropdown>
                        </Menu>
                      )}
                      {atLeast(project.role, 'editor') && (
                        <Tooltip label="New page">
                          <ActionIcon size={phone ? 'lg' : 'md'} variant="default" onClick={() => createPage(project.id, null)} aria-label={`New page in ${project.name}`}>
                            <IconPlus size={phone ? 18 : 16} />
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
                    onLink={linkPage}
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
              <Button className="nav-new-project-btn" variant="default" justify="flex-start" size={phone ? 'md' : 'sm'} leftSection={<IconPlus size={phone ? 17 : 15} />} onClick={() => setProjectDialog({ project: null })} my="xs">
                New project
              </Button>
            )}
          </AppShell.Section>
          <SidebarTasks />
          <AppShell.Section px="xs" py={6} className="nav-places">
            <nav className="nav-quick" aria-label="Workspace">
              {([
                ['Files', 'Workspace files', IconPaperclip, () => setFilesOpen(true)],
                ['Clips', 'Bookmarks and HTML', IconBookmark, () => setClipsOpen(true)],
                ['Graph', 'Open knowledge graph', IconAffiliate, () => setGraphOpen(true)],
                ['Trash', 'Trash', IconTrash, () => setTrashOpen(true)],
                ['Settings', 'Workspace settings', IconUsersGroup, () => setWsSettings(true)],
              ] as const).map(([label, name, Icon, onClick]) => (
                <UnstyledButton key={label} className="nav-quick-item" onClick={onClick} aria-label={name}>
                  <Icon size={17} stroke={1.7} />
                  <span>{label}</span>
                </UnstyledButton>
              ))}
            </nav>
          </AppShell.Section>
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
                <Menu.Label>
                  Signed in as {me.user.email}
                  {me.user.role === 'admin' ? ' · Admin' : ''}
                </Menu.Label>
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
          </>
        )}
      </AppShell.Navbar>
      <AppShell.Main className={`main${workspace.style?.background && workspace.style.background !== 'default' ? ` ws-bg-${workspace.style.background}` : ''}`}>
        {pageId ? (
          <PageOpening
            key={pageId}
            pageId={pageId}
            updatedAt={Object.values(pages).flat().find((p) => p.id === pageId)?.updated_at}
            direct={!!commentId || pendingUpload?.pageId === pageId}
            workspaceName={workspace.displayName ?? workspace.name}
            workspaceHref={href.workspace(wid)}
            projectHref={(pid) => href.workspaceProject(wid, pid)}
            onOpenProject={ensureProjectOpen}
            leading={burger}
            trailing={pageTrailing}
            className={[
              localStorage.getItem('cloud-doc-wide') === '1' ? 'is-wide' : '',
              localStorage.getItem('cloud-doc-hide-annotations') === '1' ? 'hide-annotations' : '',
              workspace.style?.background && workspace.style.background !== 'default' ? `ws-bg-${workspace.style.background}` : '',
              workspace.style?.margin && workspace.style.margin !== 'medium' ? `ws-margin-${workspace.style.margin}` : '',
              workspace.style?.font ? `ws-font-${workspace.style.font}` : '',
            ].filter(Boolean).join(' ')}
          >
          <Loading>
          <PageView
            key={pageId}
            workspaceId={wid}
            workspaceName={workspace.displayName ?? workspace.name}
            workspaceHref={href.workspace(wid)}
            workspaceStyle={workspace.style}
            workspaceArticles={workspaceArticles}
            pageId={pageId}
            knownUpdatedAt={currentPageUpdatedAt}
            initialCommentId={commentId}
            me={me.user}
            dark={dark}
            leading={burger}
            trailing={pageTrailing}
            linkFor={linkFor}
            projectHref={(pid) => href.workspaceProject(wid, pid)}
            onOpenProject={ensureProjectOpen}
            onTitle={onTitle}
            onIcon={onIcon}
            onError={onError}
            pendingUpload={pendingUpload?.pageId === pageId ? pendingUpload.files : undefined}
            onPendingTaken={() => setPendingUpload(null)}
            onNeedStorage={() => setUserSettings('storage')}
          />
          </Loading>
          </PageOpening>
        ) : (() => {
          const activeProject = projectId ? projects.find((p) => p.id === projectId) ?? null : null;
          const displayedProjects = activeProject ? [activeProject] : projects;
          const activeNotes = activeProject ? flattenProjectNotes(pages[activeProject.id] ?? []) : [];
          const workspaceName = workspace.displayName ?? workspace.name;
          const wsHomeHref = href.workspace(wid);
          const rootCrumbs: React.ReactNode[] = [
            <a
              key="workspace-root"
              href={wsHomeHref}
              className={`crumb crumb-root crumb-workspace${activeProject ? '' : ' current'}`}
              title={`Workspace: ${workspaceName}`}
              aria-label={`Workspace ${workspaceName}`}
              onClick={(e) => {
                e.preventDefault();
                navigate(wsHomeHref);
              }}
            >
              <span className="crumb-root-icon" aria-hidden="true">
                <IconHome size={13} stroke={1.9} />
              </span>
              <span className="crumb-root-label">{workspaceName}</span>
            </a>,
          ];
          if (activeProject) {
            rootCrumbs.push(
              <span key="project-root" className="crumb crumb-root crumb-project current" title={`Project: ${activeProject.name}`}>
                <span className="crumb-root-icon" aria-hidden="true">
                  <IconFolder size={13} stroke={1.9} />
                </span>
                <span className="crumb-root-label">{activeProject.name}</span>
              </span>
            );
          }
          return (
          <div className="workspace-landing">
            <Group justify="space-between" className="page-header" wrap="nowrap" gap="xs">
              <Group gap={6} wrap="nowrap" style={{ minWidth: 0, flex: 1 }}>
                {burger}
                <Breadcrumbs separator={<IconChevronRight size={13} className="crumb-sep" />} className="crumbs" separatorMargin={4}>
                  {rootCrumbs}
                </Breadcrumbs>
                {!activeProject && !phone && (
                  <Badge size="xs" variant="light" color="gray" radius="sm" style={{ flex: 'none' }}>
                    Home
                  </Badge>
                )}
              </Group>
              <Group gap={6} wrap="nowrap" style={{ flex: 'none' }}>
                {themeToggle}
              </Group>
            </Group>
            <div className="workspace-landing-body">
              {!treeLoaded ? (
                <Group gap="xs" role="status">
                  <Loader size="sm" />
                  <Text size="sm" c="dimmed">Loading workspace…</Text>
                </Group>
              ) : (
                <Stack gap="lg" className="workspace-hub">
                  {activeProject ? (
                    <div className="workspace-hub-hero">
                      <Stack gap="sm">
                        <div>
                          <Button
                            size="compact-sm"
                            variant="default"
                            leftSection={<IconArrowLeft size={14} />}
                            onClick={() => navigate(wsHomeHref)}
                          >
                            All projects
                          </Button>
                        </div>
                        <Group justify="space-between" align="center" wrap="wrap" gap="md">
                          <Group gap="md" wrap="nowrap" style={{ minWidth: 0 }}>
                            <div className="brand-mark" aria-hidden="true">
                              <IconFolder size={22} stroke={1.7} />
                            </div>
                            <div style={{ minWidth: 0 }}>
                              <Group gap={8} wrap="wrap">
                                <Title order={2} lh={1.2} style={{ overflowWrap: 'anywhere' }}>{activeProject.name}</Title>
                                {activeProject.readOnly && (
                                  <Badge size="xs" variant="light" color="gray" leftSection={<IconLock size={11} />}>
                                    Read only
                                  </Badge>
                                )}
                              </Group>
                              <Text size="sm" c="dimmed" mt={3}>
                                {workspaceName} · {activeNotes.length} {activeNotes.length === 1 ? 'note' : 'notes'}
                              </Text>
                            </div>
                          </Group>
                          <Group gap="xs" wrap="wrap" className="workspace-hub-actions">
                            {atLeast(activeProject.role, 'editor') && (
                              <Button leftSection={<IconPlus size={16} />} onClick={() => createPage(activeProject.id, null)}>
                                New note
                              </Button>
                            )}
                            {atLeast(activeProject.role, 'editor') && (
                              <Button variant="default" leftSection={<IconShare size={15} />} onClick={() => setShareProject(activeProject)}>
                                Share
                              </Button>
                            )}
                            {atLeast(activeProject.role, 'admin') && (
                              <Button variant="default" leftSection={<IconSettings size={15} />} onClick={() => setProjectDialog({ project: activeProject })}>
                                Settings
                              </Button>
                            )}
                          </Group>
                        </Group>
                      </Stack>
                    </div>
                  ) : (
                    <>
                      <div className="workspace-hub-hero">
                        <Group justify="space-between" align="center" wrap="wrap" gap="md">
                          <Group gap="md" wrap="nowrap" style={{ minWidth: 0 }}>
                            <Avatar size={52} radius="lg" color={colorFor(wid)} variant="filled" className="workspace-hero-avatar">
                              {workspaceName.slice(0, 1).toUpperCase()}
                            </Avatar>
                            <div style={{ minWidth: 0 }}>
                              <Title order={2} lh={1.15} style={{ overflowWrap: 'anywhere' }}>{workspaceName}</Title>
                              <Group gap={6} mt={6} wrap="wrap" className="workspace-hero-stats">
                                <span className="studio-stat-pill"><strong>{projects.length}</strong> {projects.length === 1 ? 'project' : 'projects'}</span>
                                <span className="studio-stat-pill"><strong>{totalPages}</strong> {totalPages === 1 ? 'note' : 'notes'}</span>
                                <span className="studio-stat-pill"><strong>{members.current}</strong> {members.current === 1 ? 'member' : 'members'}</span>
                              </Group>
                            </div>
                          </Group>
                          <Group gap="xs" wrap="wrap" className="workspace-hub-actions">
                            {projects[0] && atLeast(projects[0].role, 'editor') && (
                              <Button className="studio-primary-btn" leftSection={<IconPlus size={16} />} onClick={() => createPage(projects[0]!.id, null)} maw="100%">
                                <Text span truncate="end">New page in {projects[0].name}</Text>
                              </Button>
                            )}
                            {canCreateProjects && (
                              <Button variant="default" leftSection={<IconPlus size={15} />} onClick={() => setProjectDialog({ project: null })}>
                                New project
                              </Button>
                            )}
                          </Group>
                        </Group>
                      </div>
                      {recentPages.length > 0 && (
                        <Stack gap={8}>
                          <Text size="xs" fw={650} tt="uppercase" c="dimmed" style={{ letterSpacing: '0.06em' }}>
                            Recent notes
                          </Text>
                          <div className="workspace-recent-grid">
                            {recentPages.slice(0, 4).map((p) => (
                              <button key={p.id} type="button" className="workspace-recent-card-item" onClick={() => open(p.link_page_id ?? p.id, false, p.link_workspace_id)}>
                                <Group gap="sm" wrap="nowrap" align="flex-start" style={{ minWidth: 0, width: '100%' }}>
                                  <span className="workspace-recent-icon">{p.icon || <IconFileText size={16} stroke={1.6} />}</span>
                                  <div style={{ minWidth: 0, flex: 1 }}>
                                    <Group gap={6} wrap="nowrap" align="flex-start">
                                      <Text size="sm" fw={600} truncate={phone ? undefined : 'end'} style={{ overflowWrap: 'anywhere', lineHeight: 1.35 }}>
                                        {p.title || 'Untitled'}
                                      </Text>
                                      {p.link_page_id && (
                                        <Badge size="xs" variant="light" color="gray" style={{ flex: 'none' }}>Linked</Badge>
                                      )}
                                    </Group>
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
                      )}
                    </>
                  )}
                  <Stack gap="sm" className="workspace-projects">
                    <Group justify="space-between" align="center" wrap="wrap" gap="xs">
                      <Group gap={8}>
                        <Text size="xs" fw={650} tt="uppercase" c="dimmed" style={{ letterSpacing: '0.06em' }}>
                          {activeProject ? 'Notes in project' : 'Projects & notes'}
                        </Text>
                        {!activeProject && <Badge size="xs" variant="light" color="gray">{projects.length}</Badge>}
                      </Group>
                      {!activeProject && canCreateProjects && (
                        <Button size="compact-sm" variant="default" leftSection={<IconPlus size={14} />} onClick={() => setProjectDialog({ project: null })}>
                          New project
                        </Button>
                      )}
                    </Group>
                    <div className="workspace-projects-grid">
                    {displayedProjects.map((project) => {
                      const flatNotes = flattenProjectNotes(pages[project.id] ?? []);
                      return (
                        <div key={project.id} className="workspace-project-card">
                          <Group justify="space-between" wrap="wrap" gap="xs" className="workspace-project-head">
                            <Group gap={8} wrap="nowrap" style={{ minWidth: 0 }}>
                              {activeProject ? (
                                <Text fw={650} size="sm" truncate="end">
                                  {project.name}
                                </Text>
                              ) : (
                                <button
                                  type="button"
                                  className="workspace-project-link"
                                  onClick={() => navigate(href.workspaceProject(wid, project.id))}
                                >
                                  <IconFolder size={15} stroke={1.8} />
                                  <span>{project.name}</span>
                                </button>
                              )}
                              {project.readOnly && (
                                <Badge size="xs" variant="light" color="gray" leftSection={<IconLock size={11} />}>
                                  Read only
                                </Badge>
                              )}
                              <Badge size="xs" variant="light" color="indigo">
                                {flatNotes.length} {flatNotes.length === 1 ? 'note' : 'notes'}
                              </Badge>
                            </Group>
                            <Group gap={6} wrap="nowrap">
                              {atLeast(project.role, 'editor') && (
                                <Button
                                  size="compact-xs"
                                  variant="light"
                                  leftSection={<IconPlus size={13} />}
                                  onClick={() => createPage(project.id, null)}
                                >
                                  New note
                                </Button>
                              )}
                              {atLeast(project.role, 'editor') && (
                                <Tooltip label={`Share ${project.name}`}>
                                  <ActionIcon size="sm" variant="default" onClick={() => setShareProject(project)} aria-label={`Share project ${project.name}`}>
                                    <IconShare size={14} />
                                  </ActionIcon>
                                </Tooltip>
                              )}
                              {atLeast(project.role, 'admin') && (
                                <Tooltip label={`Settings for ${project.name}`}>
                                  <ActionIcon size="sm" variant="default" onClick={() => setProjectDialog({ project })} aria-label={`Project settings for ${project.name}`}>
                                    <IconSettings size={14} />
                                  </ActionIcon>
                                </Tooltip>
                              )}
                            </Group>
                          </Group>
                          {flatNotes.length > 0 ? (
                            <div className="workspace-project-notes">
                              {flatNotes.map(({ page: p, depth }) => (
                                <button
                                  key={p.id}
                                  type="button"
                                  className="workspace-project-note"
                                  style={{ paddingLeft: 12 + Math.min(depth, 4) * 18 }}
                                  onClick={() => open(p.link_page_id ?? p.id, false, p.link_workspace_id)}
                                >
                                  {depth > 0 && <span className="workspace-note-branch" aria-hidden="true">↳</span>}
                                  <span className="workspace-note-icon">{p.icon || <IconFileText size={16} stroke={1.6} />}</span>
                                  <span className="workspace-note-title">{p.title || 'Untitled'}</span>
                                  {p.link_page_id && (
                                    <Badge size="xs" variant="light" color="gray" style={{ flex: 'none' }}>Linked</Badge>
                                  )}
                                  <span className="workspace-note-time">{timeAgo(p.updated_at)}</span>
                                  <IconChevronRight size={14} className="workspace-note-arrow" />
                                </button>
                              ))}
                            </div>
                          ) : (
                            <div className="workspace-project-empty">
                              <Text size="xs" c="dimmed">
                                {atLeast(project.role, 'editor') ? 'No notes yet — click “New note” to start writing.' : 'No notes in this project yet.'}
                              </Text>
                            </div>
                          )}
                        </div>
                      );
                    })}
                    </div>
                  </Stack>
                </Stack>
              )}
            </div>
          </div>
          );
        })()}
      </AppShell.Main>
      {phone && (
        <>
          <div className="mobile-edge-hint is-left" aria-hidden="true" />
          {pageId && <div className="mobile-edge-hint is-right" aria-hidden="true" />}
        </>
      )}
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
      <OnceOpened open={inboxOpen}>
      <InboxDialog
        opened={inboxOpen}
        onClose={() => setInboxOpen(false)}
        inbox={inbox}
        onError={onError}
        onOpen={(n) => {
          setInboxOpen(false);
          nav.close();
          navigate(href.workspace(n.workspace_id, n.page_id, n.thread_id));
        }}
      />
      </OnceOpened>
      <OnceOpened open={trashOpen}>
      <TrashDialog
        workspaceId={wid}
        opened={trashOpen}
        onClose={() => setTrashOpen(false)}
        onError={onError}
        onRestored={(id) => {
          setTrashOpen(false);
          // The tree now reads as it did before the deletion, which would be taken for "nothing new".
          lastTree.current = '';
          refresh();
          open(id);
        }}
      />
      </OnceOpened>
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
        <Suspense fallback={null}>
        <ShareDialog
          scope={{ kind: 'project', id: shareProject.id, name: shareProject.name }}
          workspaceId={wid}
          opened={!!shareProject}
          canShareEdit={atLeast(shareProject.role, 'admin')}
          onClose={() => setShareProject(null)}
          onError={onError}
        />
        </Suspense>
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
      <OnceOpened open={!!userSettings}><UserSettings opened={!!userSettings} tab={userSettings ?? 'profile'} workspaces={me.workspaces} onClose={() => setUserSettings(null)} onChanged={onMeChanged} onError={onError} /></OnceOpened>
      {me.user.role === 'admin' && <OnceOpened open={admin}><AdminPanel me={me.user} opened={admin} onClose={() => setAdmin(false)} onChanged={onMeChanged} onError={onError} /></OnceOpened>}
      <OnceOpened open={filesOpen}><WorkspaceFiles workspaceId={wid} opened={filesOpen} onClose={() => setFilesOpen(false)} me={me.user} pageId={pageId ?? null} canInsert={!!pageId} onOpenPage={(id) => open(id)} onError={onError} /></OnceOpened>
      <OnceOpened open={clipsOpen}><WebClips workspaceId={wid} opened={clipsOpen} keywordRequest={clipKeywordReq} onClose={() => setClipsOpen(false)} onOpenPage={(id) => open(id)} onError={onError} /></OnceOpened>
      <Modal opened={graphOpen} onClose={() => setGraphOpen(false)} title="Workspace knowledge graph" size="min(1100px, 94vw)" fullScreen={phone} centered>
        <Suspense fallback={<Loader size="sm" />}>
          <GraphPanel wid={wid} onOpenPage={openGraphTarget} />
        </Suspense>
      </Modal>
      <OnceOpened open={!!deleting}>
        <DeletePageDialog page={deleting?.page ?? null} preview={deleting?.preview ?? null} onCancel={() => setDeleting(null)} onConfirm={confirmDelete} />
      </OnceOpened>
    </AppShell>
  );
}

function SidebarTasks() {
  const tasks = useBackgroundTasks();
  const [expanded, setExpanded] = useState(false);
  if (!tasks.length) return null;
  const runningTasks = tasks.filter((t) => t.status === 'running');
  const running = runningTasks.length;
  const errors = tasks.filter((t) => t.status === 'error').length;
  const finished = tasks.length - running;
  const withPct = runningTasks.filter((t) => t.progress !== null);
  const aggregatePct = withPct.length
    ? Math.round(withPct.reduce((sum, t) => sum + (t.progress ?? 0), 0) / withPct.length)
    : 100;
  const lead = runningTasks[0] ?? tasks[0]!;
  const summary = running > 0
    ? lead.detail || lead.title
    : errors > 0
      ? `${errors} failed`
      : `${finished} done`;
  return (
    <AppShell.Section px="xs" pb="xs" className={`bg-tasks${expanded ? ' is-expanded' : ''}${running > 0 ? ' is-running' : errors > 0 ? ' has-error' : ''}`} aria-label="Background tasks">
      <div className="bg-tasks-head">
        <button
          type="button"
          className="bg-tasks-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          <Group gap={6} wrap="nowrap" style={{ minWidth: 0, flex: 1 }}>
            {running > 0 ? (
              <Loader size={12} style={{ flex: 'none' }} />
            ) : errors > 0 ? (
              <IconAlertCircle size={13} color="var(--mantine-color-red-6)" style={{ flex: 'none' }} />
            ) : (
              <IconCheck size={13} color="var(--mantine-color-teal-6)" style={{ flex: 'none' }} />
            )}
            <Text size="xs" fw={650} tt="uppercase" c="dimmed" style={{ letterSpacing: '0.04em', flex: 'none' }}>
              Background tasks
            </Text>
            <Badge size="xs" variant="light" color={running === 0 && errors > 0 ? 'red' : undefined} style={{ flex: 'none' }}>
              {running > 0 ? running : tasks.length}
            </Badge>
            <Text size="xs" c={running === 0 && errors > 0 ? 'red' : 'dimmed'} truncate="end" className="bg-tasks-summary">
              {summary}
            </Text>
          </Group>
          <IconChevronDown size={13} className={`bg-tasks-caret${expanded ? ' is-open' : ''}`} />
        </button>
        {finished > 0 && (
          <Button size="compact-xs" variant="default" onClick={clearFinishedBackgroundTasks}>
            Clear
          </Button>
        )}
      </div>
      {(running > 0 || errors > 0) && (
        <Progress
          size={4}
          mt={5}
          color={running === 0 && errors > 0 ? 'red' : undefined}
          value={running > 0 ? aggregatePct : 100}
          animated={running > 0}
        />
      )}
      {expanded && (
        <Stack gap={6} mt={6} className="bg-tasks-list">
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
                  <ActionIcon size="sm" variant="default" aria-label={`Dismiss ${task.title}`} onClick={() => dismissBackgroundTask(task.id)}>
                    <IconX size={14} />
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
      )}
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
      {opened && <Suspense fallback={<Loader size="sm" />}><WorkspaceForm onCreated={(w) => { onCreated(w); onClose(); }} onError={onError} /></Suspense>}
    </Modal>
  );
}

/** Orders a project's pages hierarchically (parents before children) for the workspace overview list. */
function flattenProjectNotes(list: Page[]): { page: Page; depth: number }[] {
  const byParent = new Map<string | null, Page[]>();
  const ids = new Set(list.map((p) => p.id));
  for (const p of [...list].sort((a, b) => a.position - b.position)) {
    const key = p.parent_id && ids.has(p.parent_id) ? p.parent_id : null;
    const bucket = byParent.get(key) ?? [];
    bucket.push(p);
    byParent.set(key, bucket);
  }
  const out: { page: Page; depth: number }[] = [];
  const seen = new Set<string>();
  const walk = (parentId: string | null, depth: number) => {
    for (const p of byParent.get(parentId) ?? []) {
      if (seen.has(p.id)) continue;
      seen.add(p.id);
      out.push({ page: p, depth });
      walk(p.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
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
