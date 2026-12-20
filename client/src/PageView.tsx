import { ActionIcon, Breadcrumbs, Button, CloseButton, Drawer, Group, Loader, Menu, Text, Tooltip } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { IconArrowsHorizontal, IconArrowsMinimize, IconChevronRight, IconDots, IconDownload, IconEye, IconEyeOff, IconFolder, IconHistory, IconHome, IconListDetails, IconHighlight, IconMessages, IconPaperclip, IconShare, IconStar, IconStarFilled } from '@tabler/icons-react';
import { useCallback, useEffect, useState, useRef, useMemo } from 'react';
import { api, ApiError, atLeast, type FileInfo, type PageInfo, type User, type WorkspaceStyle } from './api';
import { isHtmlComment } from './blocks';
import { readCachedPage, writeCachedPage } from './cache';
import { CommentsPanel } from './CommentsPanel';
import { type Editor, PageEditor, type Person } from './Editor';
import { FilesPanel, insertFile, uploadInto } from './FilesPanel';
import { HistoryPanel } from './HistoryPanel';
import { OutlinePanel } from './OutlinePanel';
import { href, navigate } from './route';
import { ShareDialog } from './ShareDialog';
import { ThreadPopover } from './ThreadPopover';
import { colorFor, debounced, download, errorText, getFavorites, readStoredWidth, saveStoredWidth, startWidthDrag, toggleFavorite } from './util';

interface Props {
  workspaceId?: string;
  workspaceName?: string;
  workspaceHref?: string;
  workspaceStyle?: WorkspaceStyle;
  workspaceArticles?: { id: string; title: string; project: string }[];
  pageId: string;
  knownUpdatedAt?: number;
  me: User | null;
  dark: boolean;
  /** Shown first in the header (the phone's menu button). */
  leading?: React.ReactNode;
  /** Extra controls at the right of the page header (the light/dark switch). */
  trailing?: React.ReactNode;
  linkFor: (pageId: string) => string;
  projectHref?: (projectId: string) => string;
  onOpenProject?: (projectId: string) => void;
  onTitle?: (pageId: string, title: string) => void;
  onIcon?: (pageId: string, icon: string) => void;
  onError: (message: string) => void;
  /** Files to upload into this page as soon as it's open. */
  pendingUpload?: File[];
  onPendingTaken?: () => void;
  /** Opens storage settings when an upload fails for lack of storage. */
  onNeedStorage?: () => void;
  initialCommentId?: string;
}

type Panel = 'outline' | 'highlights' | 'discussion' | 'history' | 'files';
const PANEL_TITLE: Record<Panel, string> = { outline: 'Outline', highlights: 'Highlights', discussion: 'Discussion', history: 'History', files: 'Files' };

interface QuoteAnchor {
  page?: number;
  rects?: number[][];
  pdfUrl?: string;
  pdfFingerprint?: string;
  start?: number;
  end?: number;
}

export function PageView({ workspaceId, workspaceName, workspaceHref, workspaceStyle, workspaceArticles, pageId, knownUpdatedAt, me, dark, leading, trailing, linkFor, projectHref, onOpenProject, onTitle, onIcon, onError, pendingUpload, onPendingTaken, onNeedStorage, initialCommentId }: Props) {
  const phone = useMediaQuery('(max-width: 48em)');
  const [panelWidth, setPanelWidth] = useState(() => readStoredWidth('cloud-doc-side-panel-width', 360, 280, 680));
  const [info, setInfo] = useState<PageInfo | null>(null);
  const [missing, setMissing] = useState(false);
  const [panel, setPanel] = useState<Panel | null>(() => {
    if (initialCommentId) return 'highlights';
    if (typeof window !== 'undefined' && window.matchMedia('(max-width: 48em)').matches) return null;
    return 'outline';
  });
  const [hideAnnotations, setHideAnnotations] = useState(() => {
    try { return localStorage.getItem('cloud-doc-hide-annotations') === '1'; } catch { return false; }
  });
  const toggleHideAnnotations = useCallback(() => {
    setHideAnnotations((prev) => {
      const next = !prev;
      try { localStorage.setItem('cloud-doc-hide-annotations', next ? '1' : '0'); } catch { /* ignored */ }
      if (next) setPanel((cur) => (cur === 'highlights' || cur === 'discussion' ? null : cur));
      return next;
    });
  }, []);
  const [shareOpen, setShareOpen] = useState(false);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [keys, setKeys] = useState({ comments: 0, history: 0, files: 0 });
  const [title, setTitle] = useState('');
  // Full-width pages use the whole window instead of a reading column (remembered per browser).
  const [wide, setWide] = useState(() => {
    try { return localStorage.getItem('cloud-doc-wide') === '1'; } catch { return false; }
  });
  const toggleWide = () => setWide((current) => {
    try { localStorage.setItem('cloud-doc-wide', current ? '0' : '1'); } catch { /* not remembered */ }
    return !current;
  });
  // Whether the page has comments to show beside its text: the right column is only kept open for them (or a panel).
  const [hasMargin, setHasMargin] = useState(false);
  useEffect(() => {
    const update = (event: Event) => setHasMargin(((event as CustomEvent<number>).detail ?? 0) > 0);
    window.addEventListener('cloud-doc-margin', update);
    return () => window.removeEventListener('cloud-doc-margin', update);
  }, []);
  // Opening or closing a panel changes `.has-panel` on `.right-col` without resizing it, so nudge Editor to repaint margin cards.
  useEffect(() => {
    window.dispatchEvent(new Event('resize'));
  }, [panel]);
  const [favorites, setFavorites] = useState(getFavorites);
  useEffect(() => {
    const sync = () => setFavorites(getFavorites());
    window.addEventListener('cloud-doc-favorites', sync);
    return () => window.removeEventListener('cloud-doc-favorites', sync);
  }, []);
  const [quoteRequest, setQuoteRequest] = useState<{ text: string; n: number; anchor?: QuoteAnchor; color?: string; shape?: string } | null>(null);
  const clearQuoteRequest = useCallback(() => setQuoteRequest(null), []);

  /**
   * Opens a comment wherever it lives: the right panel, the card in view and, for a highlight,
   * the highlighted text in the page. Used by links to comments, clicks on highlights and bubbles.
   */
  // A file picked in the workspace's Files window is added to this page.
  useEffect(() => {
    const add = (event: Event) => {
      const f = (event as CustomEvent<FileInfo>).detail;
      if (editor && f && atLeast(info?.role, 'editor')) insertFile(editor, f, pageId, !!me && atLeast(info?.role, 'commenter'));
    };
    window.addEventListener('cloud-doc-insert-file', add);
    return () => window.removeEventListener('cloud-doc-insert-file', add);
  }, [editor, pageId, me, info?.role]);

  // Sync mobile right-drawer state with horizontal swipe gestures in Shell.
  useEffect(() => {
    const openRight = () => {
      if (!phone) return;
      const canShowComments = !info?.viaShare || atLeast(info?.role, 'commenter');
      setPanel((cur) => cur ?? (canShowComments ? 'highlights' : 'outline'));
    };
    const closeRight = () => setPanel(null);
    window.addEventListener('cloud-doc-open-right-panel', openRight);
    window.addEventListener('cloud-doc-close-right-panel', closeRight);
    return () => {
      window.removeEventListener('cloud-doc-open-right-panel', openRight);
      window.removeEventListener('cloud-doc-close-right-panel', closeRight);
    };
  }, [phone, info?.viaShare, info?.role]);

  useEffect(() => {
    document.body.classList.toggle('is-right-drawer-open', Boolean(phone && panel));
    return () => document.body.classList.remove('is-right-drawer-open');
  }, [phone, panel]);

  const goToComment = useCallback(async (id: string) => {
    setQuoteRequest(null);
    const list = await api.comments(pageId).catch(() => []);
    const target = list.find((c) => c.id === id);
    const root = target && list.find((c) => c.id === target.thread_id);
    setPanel(root && !root.quote ? 'discussion' : 'highlights');
    if (!root) return;
    // The panel mounts and the page may still be loading: ask again until the page confirms it
    // scrolled to the text, and then stop (a late repeat would drag the page back after the user moved on).
    const ack = { ok: false };
    const show = () => {
      if (!root.quote && !root.quote_pdf_url) return;
      const pdf = !!(root.quote_page && root.quote_pdf_url);
      const html = isHtmlComment(root);
      const detail = pdf
        ? { id: root.thread_id, page: root.quote_page, pdfUrl: root.quote_pdf_url, pdfFingerprint: root.quote_pdf_fingerprint ?? undefined, ack }
        : html
          ? { id: root.thread_id, pdfUrl: root.quote_pdf_url ?? undefined, pdfFingerprint: root.quote_pdf_fingerprint ?? undefined, ack }
          : {
              id: root.thread_id,
              text: root.quote ?? undefined,
              start: root.quote_start ?? undefined,
              end: root.quote_end ?? undefined,
              imageUrl: root.quote_pdf_url ?? undefined,
              ack,
            };
      window.dispatchEvent(new CustomEvent(pdf ? 'cloud-doc-show-pdf-annotation' : html ? 'cloud-doc-show-html-annotation' : 'cloud-doc-show-editor-annotation', { detail }));
    };
    setTimeout(() => window.dispatchEvent(new CustomEvent('cloud-doc-focus-comment', { detail: root.id })), 150);
    let attempt = 0;
    const tick = () => {
      show();
      if (!ack.ok && ++attempt < 8) setTimeout(tick, 400);
    };
    setTimeout(tick, 200);
  }, [pageId]);

  useEffect(() => {
    if (initialCommentId) void goToComment(initialCommentId);
  }, [initialCommentId, goToComment]);

  useEffect(() => {
    const open = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      if (id) void goToComment(id);
    };
    window.addEventListener('cloud-doc-open-comment', open);
    window.addEventListener('cloud-doc-goto-comment', open);
    return () => {
      window.removeEventListener('cloud-doc-open-comment', open);
      window.removeEventListener('cloud-doc-goto-comment', open);
    };
  }, [goToComment]);

  useEffect(() => {
    setInfo(null);
    setMissing(false);
    setTitle('');
    setQuoteRequest(null);
    let cancelled = false;
    void readCachedPage(pageId).then((cached) => {
      if (cancelled || !cached?.info) return;
      setInfo((cur) => cur ?? cached.info!);
      setTitle((cur) => cur || cached.info!.page.title);
    });
    api.page(pageId).then(
      (data) => {
        if (cancelled) return;
        if (data.linkTarget) {
          navigate(href.workspace(data.linkTarget.workspace_id, data.linkTarget.id), true);
          return;
        }
        setInfo(data);
        setTitle((cur) => cur || data.page.title);
        void writeCachedPage(pageId, { updatedAt: data.page.updated_at, info: data });
      },
      (e) => {
        if (cancelled) return;
        if (e instanceof ApiError && (e.status === 404 || e.status === 403)) setMissing(true);
        else onError(errorText(e));
      }
    );
    return () => {
      cancelled = true;
    };
  }, [pageId, onError]);

  useEffect(() => {
    if (panel !== 'outline') return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setPanel(null);
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [panel]);

  // Upload errors that mean "no storage yet" open the storage settings.
  const uploadError = useCallback(
    (m: string) => {
      onError(m);
      if (/Settings → Storage/.test(m)) onNeedStorage?.();
    },
    [onError, onNeedStorage]
  );

  useEffect(() => {
    if (!editor || !pendingUpload?.length) return;
    onPendingTaken?.();
    uploadInto(pageId, editor, pendingUpload, uploadError, !!me && atLeast(info?.role, 'commenter'));
  }, [editor, pendingUpload, pageId, onPendingTaken, uploadError, me, info?.role]);

  const person: Person = me ? { accountId: me.id, name: me.name, color: colorFor(me.id), avatar: me.avatar } : { name: 'Guest', color: '#868e96' };
  // Live notices from other people arrive in bursts (every autosave says "history"), so
  // gather them and refresh each panel at most once per 2 s instead of once per notice.
  const pendingKinds = useRef(new Set<string>());
  const flushKinds = useMemo(() => debounced(() => {
    const kinds = [...pendingKinds.current];
    pendingKinds.current.clear();
    if (kinds.includes('comments')) {
      api.invalidateComments();
      // The page's own highlights, the panels and an open thread all reload from one shared request.
      window.dispatchEvent(new CustomEvent('cloud-doc-comments-changed'));
    }
    setKeys((k) => {
      const next = { ...k };
      for (const kind of kinds as ('comments' | 'history' | 'files')[]) next[kind] = k[kind] + 1;
      return next;
    });
  }, 2000), []);
  useEffect(() => () => flushKinds.cancel(), [flushKinds]);
  const onMessage = useCallback((type: string) => {
    if (type === 'comments' || type === 'history' || type === 'files') {
      pendingKinds.current.add(type);
      flushKinds();
    }
  }, [flushKinds]);
  const handleTitle = useCallback(
    (t: string) => {
      setTitle(t);
      onTitle?.(pageId, t);
    },
    [pageId, onTitle]
  );
  const handleIcon = useCallback((i: string) => onIcon?.(pageId, i), [pageId, onIcon]);
  const canComment = !!me && atLeast(info?.role, 'commenter');
  const onComment = useCallback((text: string, anchor?: QuoteAnchor, color?: string, shape?: string) => {
    setHideAnnotations(false);
    try { localStorage.setItem('cloud-doc-hide-annotations', '0'); } catch { /* ignored */ }
    setPanel('highlights');
    setQuoteRequest((q) => ({ text, n: (q?.n ?? 0) + 1, anchor, color, shape }));
  }, []);

  if (!info && missing) {
    return (
      <div className="empty">
        <Text fw={600}>This page doesn't exist, or you don't have access to it.</Text>
        <Text c="dimmed" size="sm">The link may be old, or the page was deleted.</Text>
        <Button variant="light" onClick={() => navigate('/')}>Go to your pages</Button>
      </div>
    );
  }
  if (!info) return <div className="page-loading page-loading-static" role="status"><Loader size="md" /></div>;
  const crumbs = info.path.map((p) => (p.id === pageId ? { ...p, title } : p));
  const shown = phone ? crumbs.slice(-1) : crumbs;
  const toggle = (p: Panel) => {
    if ((p === 'highlights' || p === 'discussion') && hideAnnotations) {
      setHideAnnotations(false);
      try { localStorage.setItem('cloud-doc-hide-annotations', '0'); } catch { /* ignored */ }
    }
    setPanel(panel === p ? null : p);
  };
  const panels: { key: Panel; icon: React.ReactNode; show: boolean }[] = [
    { key: 'outline', icon: <IconListDetails size={18} />, show: true },
    { key: 'highlights', icon: <IconHighlight size={18} />, show: !info.viaShare || atLeast(info.role, 'commenter') },
    { key: 'discussion', icon: <IconMessages size={18} />, show: !info.viaShare || atLeast(info.role, 'commenter') },
    { key: 'files', icon: <IconPaperclip size={18} />, show: !info.viaShare },
    { key: 'history', icon: <IconHistory size={18} />, show: !info.viaShare },
  ];
  // Everything but the outline sits in a column beside the page; the outline floats.
  const sidePanel = panel !== null && panel !== 'outline';
  const canShare = !!me && !info.viaShare && atLeast(info.role, 'editor');
  // Someone reading through a share link with nothing to comment on or edit: no margin column, the page takes the whole window.
  const reviewOnly = info.viaShare && !atLeast(info.role, 'commenter');

  const fileName = (title || 'Untitled').replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'page';
  const escapeHtmlText = (text: string) => text.replace(/[&<>]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[char]!);
  const exportAs = async (kind: 'md' | 'html' | 'print') => {
    if (!editor) return onError('The page is still loading.');
    // Let the menu finish closing, or its dropdown is still on screen when the print view is taken.
    if (kind === 'print') return void setTimeout(() => window.print(), 400);
    try {
      if (kind === 'md') download(`${fileName}.md`, `# ${title || 'Untitled'}\n\n${await editor.blocksToMarkdownLossy()}`, 'text/markdown');
      else {
        const pageTitle = escapeHtmlText(title || 'Untitled');
        const content = await editor.blocksToFullHTML();
        const html = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; img-src https: data:; media-src https: data:; font-src https: data:;">
    <title>${pageTitle}</title>
    <style>
      :root { color-scheme: light; font-family: 'Charter', 'Source Serif 4', Georgia, 'Iowan Old Style', Cambria, 'Noto Serif', serif; color: #242a35; background: #f3f5f8; }
      * { box-sizing: border-box; }
      body { margin: 0; padding: 48px 20px; line-height: 1.7; }
      .document { width: min(100%, 860px); margin: 0 auto; padding: clamp(28px, 6vw, 72px); background: #fff; border: 1px solid #e6e9ef; border-radius: 12px; box-shadow: 0 12px 40px rgb(24 39 75 / 8%); }
      .document-header { margin-bottom: 36px; padding-bottom: 24px; border-bottom: 1px solid #e6e9ef; }
      h1, h2, h3, h4 { color: #171c25; line-height: 1.25; letter-spacing: -0.025em; }
      h1 { margin: 0; font-size: clamp(1.5rem, 1.3rem + 0.6vw, 1.875rem); font-weight: 720; }
      h2, h3, h4 { margin: 1.8em 0 0.6em; }
      p { margin: 0.8em 0; }
      a { color: #245fcb; text-decoration-thickness: 1px; text-underline-offset: 3px; overflow-wrap: anywhere; }
      img, video, audio, iframe, canvas, svg { max-width: 100%; }
      img { height: auto; border-radius: 8px; }
      figure { margin: 1.5em 0; }
      figcaption { color: #697386; font-size: 0.9em; }
      table { width: 100%; border-collapse: collapse; margin: 1.25em 0; font-size: 0.95em; }
      th, td { padding: 10px 12px; border: 1px solid #dfe3eb; text-align: left; vertical-align: top; }
      th { background: #f6f7fa; font-weight: 650; }
      blockquote { margin: 1.25em 0; padding: 4px 0 4px 18px; border-left: 3px solid #cbd5e1; color: #596579; }
      pre { overflow-x: auto; padding: 16px 18px; border: 1px solid #e4e7ed; border-radius: 8px; background: #f6f7f9; font-size: 0.9em; line-height: 1.55; }
      code { padding: 0.12em 0.35em; border-radius: 4px; background: #f0f2f5; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.9em; }
      pre code { padding: 0; background: transparent; }
      hr { margin: 2em 0; border: 0; border-top: 1px solid #e6e9ef; }
      ul, ol { padding-left: 1.5em; }
      li + li { margin-top: 0.25em; }
      .bn-block-group { min-width: 0; }
      @media (max-width: 600px) {
        body { padding: 0; background: #fff; }
        .document { padding: 28px 22px; border: 0; border-radius: 0; box-shadow: none; }
        .document-header { margin-bottom: 28px; }
        table { display: block; overflow-x: auto; }
      }
      @media print {
        :root { background: #fff; }
        body { padding: 0; background: #fff; }
        .document { width: 100%; padding: 0; border: 0; border-radius: 0; box-shadow: none; }
        a { color: inherit; }
        pre, blockquote, figure, table { break-inside: avoid; }
      }
    </style>
  </head>
  <body>
    <main class="document">
      <article>
        <header class="document-header"><h1>${pageTitle}</h1></header>
        ${content}
      </article>
    </main>
  </body>
</html>`;
        download(`${fileName}.html`, html, 'text/html');
      }
    } catch (e) {
      onError(errorText(e));
    }
  };
  const starred = favorites.includes(pageId);
  const exportItems = (
    <>
      <Menu.Item onClick={() => exportAs('md')}>Download Markdown</Menu.Item>
      <Menu.Item onClick={() => exportAs('html')}>Download HTML</Menu.Item>
      <Menu.Item onClick={() => exportAs('print')}>Print / save as PDF</Menu.Item>
    </>
  );

  const body =
    panel === 'outline' ? (
      <OutlinePanel editor={editor} />
    ) : panel === 'highlights' || panel === 'discussion' ? (
      <CommentsPanel key={panel} mode={panel} pageId={pageId} role={info.role} me={me} dark={dark} editor={editor} refreshKey={keys.comments} quoteRequest={quoteRequest} onQuoteConsumed={clearQuoteRequest} initialCommentId={initialCommentId} onError={onError} />
    ) : panel === 'history' ? (
      <HistoryPanel pageId={pageId} role={info.role} dark={dark} refreshKey={keys.history} onError={onError} />
    ) : panel === 'files' ? (
      <FilesPanel pageId={pageId} role={info.role} me={me} editor={editor} refreshKey={keys.files} onError={uploadError} />
    ) : null;

  const annotationTabs = (panel === 'highlights' || panel === 'discussion') && (
    <div className="reader-panel-tabs" role="group" aria-label="Reader annotations">
      <button
        type="button"
        aria-label="Open highlights view"
        aria-pressed={panel === 'highlights'}
        className="reader-panel-tab"
        onClick={() => setPanel('highlights')}
      >
        <IconHighlight size={15} /> Highlights
      </button>
      <button
        type="button"
        aria-label="Open discussion view"
        aria-pressed={panel === 'discussion'}
        className="reader-panel-tab"
        onClick={() => setPanel('discussion')}
      >
        <IconMessages size={15} /> Discussion
      </button>
    </div>
  );

  const effectiveStyle = workspaceStyle ?? info.workspaceStyle;
  const styleClasses = [
    effectiveStyle?.background && effectiveStyle.background !== 'default' ? `ws-bg-${effectiveStyle.background}` : '',
    effectiveStyle?.margin && effectiveStyle.margin !== 'medium' ? `ws-margin-${effectiveStyle.margin}` : '',
    effectiveStyle?.font ? `ws-font-${effectiveStyle.font}` : '',
  ]
    .filter(Boolean)
    .join(' ');

  const projectLink = info.project
    ? (projectHref?.(info.project.id) ?? (workspaceId ? href.workspaceProject(workspaceId, info.project.id) : undefined))
    : undefined;
  const breadcrumbItems: React.ReactNode[] = [];
  if (workspaceHref && workspaceName) {
    breadcrumbItems.push(
      <a
        key="workspace-root"
        href={workspaceHref}
        className="crumb crumb-root crumb-workspace"
        title={`Workspace: ${workspaceName}`}
        aria-label={`Workspace ${workspaceName}`}
        onClick={(e) => {
          e.preventDefault();
          navigate(workspaceHref);
        }}
      >
        <span className="crumb-root-icon" aria-hidden="true">
          <IconHome size={13} stroke={1.9} />
        </span>
        <span className="crumb-root-label">{workspaceName}</span>
      </a>
    );
  }
  if (info.project) {
    breadcrumbItems.push(
      <a
        key="project-root"
        href={projectLink ?? '#'}
        className="crumb crumb-root crumb-project"
        title={`Project: ${info.project.name}`}
        aria-label={`Project ${info.project.name}`}
        onClick={(e) => {
          e.preventDefault();
          onOpenProject?.(info.project!.id);
          if (projectLink) navigate(projectLink);
        }}
      >
        <span className="crumb-root-icon" aria-hidden="true">
          <IconFolder size={13} stroke={1.9} />
        </span>
        <span className="crumb-root-label">{info.project.name}</span>
      </a>
    );
  }
  for (const p of shown) {
    breadcrumbItems.push(<Crumb key={p.id} title={p.title} link={linkFor(p.id)} current={p.id === pageId} />);
  }

  return (
    <div
      className={`page-layout${wide ? ' is-wide' : ''}${reviewOnly ? ' review-only' : ''}${hideAnnotations ? ' hide-annotations' : ''}${styleClasses ? ` ${styleClasses}` : ''}`}
      style={{ '--side-panel-width': `${panelWidth}px` } as React.CSSProperties}
    >
      <div className="page-main">
        <Group justify="space-between" className="page-header" wrap="nowrap" gap="xs">
          <Group gap={6} wrap="nowrap" style={{ minWidth: 0, flex: 1 }}>
            {leading}
            <Breadcrumbs separator={<IconChevronRight size={13} className="crumb-sep" />} className="crumbs" separatorMargin={4}>
              {breadcrumbItems}
            </Breadcrumbs>
          </Group>
          <Group gap={5} wrap="nowrap" style={{ flex: 'none' }}>
            {trailing}
            {phone ? (
              <Menu position="bottom-end" withinPortal>
                <Menu.Target>
                  <ActionIcon variant="default" size="lg" aria-label="Page actions">
                    <IconDots size={18} />
                  </ActionIcon>
                </Menu.Target>
                <Menu.Dropdown>
                  {panels
                    .filter((p) => p.show)
                    .map((p) => (
                      <Menu.Item key={p.key} leftSection={p.icon} onClick={() => toggle(p.key)}>
                        {PANEL_TITLE[p.key]}
                      </Menu.Item>
                    ))}
                  {me && <Menu.Item leftSection={starred ? <IconStarFilled size={18} /> : <IconStar size={18} />} onClick={() => toggleFavorite(pageId)}>{starred ? 'Remove from favorites' : 'Add to favorites'}</Menu.Item>}
                  <Menu.Item leftSection={wide ? <IconArrowsMinimize size={18} /> : <IconArrowsHorizontal size={18} />} onClick={toggleWide}>{wide ? 'Reading width' : 'Full width'}</Menu.Item>
                  <Menu.Item leftSection={hideAnnotations ? <IconEye size={18} /> : <IconEyeOff size={18} />} onClick={toggleHideAnnotations}>
                    {hideAnnotations ? 'Show annotations' : 'Hide annotations'}
                  </Menu.Item>
                  <Menu.Divider />
                  {exportItems}
                  {canShare && (
                    <Menu.Item leftSection={<IconShare size={18} />} onClick={() => setShareOpen(true)}>
                      Share
                    </Menu.Item>
                  )}
                </Menu.Dropdown>
              </Menu>
            ) : (
              <>
                <Tooltip label={hideAnnotations ? 'Show comments & highlights' : 'Hide comments & highlights'}>
                  <button
                    type="button"
                    className={`annotations-toggle-pill${hideAnnotations ? ' is-hidden' : ''}`}
                    aria-label={hideAnnotations ? 'Show comments & highlights' : 'Hide comments & highlights'}
                    aria-pressed={hideAnnotations}
                    onClick={toggleHideAnnotations}
                  >
                    <span className="annotations-toggle-dot" aria-hidden="true" />
                    {hideAnnotations ? <IconEyeOff size={14} stroke={1.9} /> : <IconHighlight size={14} stroke={1.9} />}
                    <span>{hideAnnotations ? 'Notes off' : 'Notes on'}</span>
                  </button>
                </Tooltip>
                {me && (
                  <Tooltip label={starred ? 'Remove from favorites' : 'Add to favorites'}>
                    <ActionIcon variant={starred ? 'light' : 'default'} color={starred ? 'yellow' : undefined} size="md" aria-label={starred ? 'Remove from favorites' : 'Add to favorites'} aria-pressed={starred} onClick={() => toggleFavorite(pageId)}>
                      {starred ? <IconStarFilled size={17} /> : <IconStar size={17} />}
                    </ActionIcon>
                  </Tooltip>
                )}
                <Tooltip label={wide ? 'Reading width' : 'Full width'}>
                  <ActionIcon variant={wide ? 'light' : 'default'} size="md" aria-label={wide ? 'Reading width' : 'Full width'} aria-pressed={wide} onClick={toggleWide}>
                    {wide ? <IconArrowsMinimize size={17} /> : <IconArrowsHorizontal size={17} />}
                  </ActionIcon>
                </Tooltip>
                <Menu position="bottom-end" withinPortal>
                  <Menu.Target>
                    <Tooltip label="Export"><ActionIcon variant="default" size="md" aria-label="Export page"><IconDownload size={17} /></ActionIcon></Tooltip>
                  </Menu.Target>
                  <Menu.Dropdown>{exportItems}</Menu.Dropdown>
                </Menu>
                <div className="header-panel-group" role="group" aria-label="Page panels">
                  {panels
                    .filter((p) => p.show)
                    .map((p) => (
                      <Tooltip key={p.key} label={PANEL_TITLE[p.key]}>
                        <ActionIcon
                          className="header-panel-btn"
                          variant={panel === p.key ? 'light' : 'subtle'}
                          color={panel === p.key ? undefined : 'gray'}
                          size="sm"
                          onClick={() => toggle(p.key)}
                          aria-label={PANEL_TITLE[p.key]}
                          aria-pressed={panel === p.key}
                        >
                          {p.icon}
                        </ActionIcon>
                      </Tooltip>
                    ))}
                </div>
                {canShare && (
                  <Button size="compact-sm" variant="filled" radius="md" leftSection={<IconShare size={14} />} onClick={() => setShareOpen(true)} ml={2}>
                    Share
                  </Button>
                )}
              </>
            )}
          </Group>
        </Group>
        <PageEditor
          key={pageId}
          workspaceId={workspaceId}
          workspaceStyle={effectiveStyle}
          workspaceArticles={workspaceArticles}
          pageId={pageId}
          knownUpdatedAt={info.page.updated_at ?? knownUpdatedAt}
          me={person}
          canEdit={atLeast(info.role, 'editor')}
          canAdmin={atLeast(info.role, 'admin')}
          canComment={canComment}
          dark={dark}
          hideAnnotations={hideAnnotations}
          onToggleHideAnnotations={toggleHideAnnotations}
          onOpenComments={!info.viaShare || atLeast(info.role, 'commenter') ? () => {
            if (hideAnnotations) toggleHideAnnotations();
            setPanel((cur) => (cur === 'highlights' || cur === 'discussion' ? cur : 'highlights'));
          } : undefined}
          onTitle={handleTitle}
          onIcon={handleIcon}
          onMessage={onMessage}
          onEditor={setEditor}
          onComment={canComment ? onComment : undefined}
          onError={uploadError}
        />
      </div>
      {phone ? (
        <Drawer
          opened={!!panel}
          onClose={() => setPanel(null)}
          position="right"
          size="min(92vw, 400px)"
          title={panel && PANEL_TITLE[panel]}
          transitionProps={{ transition: 'slide-left', duration: 220 }}
          closeButtonProps={{ size: 'lg', 'aria-label': 'Close panel' }}
          classNames={{ body: 'reader-drawer-body', header: 'reader-drawer-head' }}
        >
          <div className="reader-panel reader-drawer-content">
            {annotationTabs}
            {body}
          </div>
        </Drawer>
      ) : (
        <>
          {/* The third column: the margin comments when no panel is open, the panel (covering them) when one is.
              The outline is not one of these: it floats over the page, so opening it never moves the text. */}
          <div className={`right-col${sidePanel ? ' has-panel' : ''}${hasMargin && !hideAnnotations ? ' has-margin' : ''}`}>
            {sidePanel && (
              <aside className="side-panel reader-panel">
                <div
                  className="side-panel-resizer"
                  role="separator"
                  aria-orientation="vertical"
                  aria-label="Resize side panel"
                  aria-valuemin={280}
                  aria-valuemax={680}
                  aria-valuenow={panelWidth}
                  tabIndex={0}
                  onPointerDown={(event) => startWidthDrag(event, panelWidth, 280, 680, -1, 'cloud-doc-side-panel-width', setPanelWidth)}
                  onKeyDown={(event) => {
                    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
                    event.preventDefault();
                    const next = saveStoredWidth('cloud-doc-side-panel-width', panelWidth + (event.key === 'ArrowLeft' ? 16 : -16), 280, 680);
                    setPanelWidth(next);
                    window.dispatchEvent(new Event('resize'));
                  }}
                />
                <div className="side-panel-head reader-panel-head">
                  <Group justify="space-between" wrap="nowrap">
                    <Text fw={650} size="md">{PANEL_TITLE[panel!]}</Text>
                    <CloseButton onClick={() => setPanel(null)} aria-label="Close panel" />
                  </Group>
                  {annotationTabs}
                </div>
                {body}
              </aside>
            )}
          </div>
          {panel === 'outline' && (
            <aside className="outline-float" aria-label="Outline">
              <Group justify="space-between" mb={6}>
                <Text fw={650} size="sm">Outline</Text>
                <CloseButton size="md" onClick={() => setPanel(null)} aria-label="Close outline" />
              </Group>
              {body}
            </aside>
          )}
        </>
      )}
      {canComment && !hideAnnotations && <ThreadPopover pageId={pageId} me={me} role={info.role} dark={dark} onOpenPanel={(id) => window.dispatchEvent(new CustomEvent('cloud-doc-open-comment', { detail: id }))} onError={onError} />}
      <ShareDialog
        scope={{ kind: 'page', id: pageId, name: title || info.page.title || 'Untitled' }}
        workspaceId={workspaceId ?? info.project?.workspace_id}
        opened={shareOpen}
        canShareEdit={atLeast(info.role, 'admin')}
        onClose={() => setShareOpen(false)}
        onError={onError}
      />
    </div>
  );
}

/** A breadcrumb entry that navigates in-app. */
function Crumb({ title, link, current }: { title: string; link: string; current: boolean }) {
  return (
    <a
      href={link}
      className={current ? 'crumb current' : 'crumb'}
      onClick={(e) => {
        e.preventDefault();
        navigate(link);
      }}
    >
      {title || 'Untitled'}
    </a>
  );
}
