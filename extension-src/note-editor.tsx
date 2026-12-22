import '@mantine/core/styles.css';
import '@blocknote/core/fonts/inter.css';
import '@blocknote/mantine/style.css';
import './note-editor.css';
import { SyntaxHighlightingExtension } from '@blocknote/core/extensions';
import { withCollaboration } from '@blocknote/core/yjs';
import { BlockNoteView } from '@blocknote/mantine';
import { useCreateBlockNote } from '@blocknote/react';
import { MantineProvider } from '@mantine/core';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { createCodeHighlighter } from '../client/src/codeHighlight';
import {
  api,
  base64ToBytes,
  getPrefs,
  getSession,
  openViewerTab,
  savePrefs,
} from '../extension/api.js';
import { ExtensionEditorContext, extensionSchema } from './schema';

interface PageSummary {
  id: string;
  project_id: string;
  parent_id: string | null;
  title: string;
  position: number;
}

interface TreeState {
  projects: { id: string; name: string }[];
  pages: Record<string, PageSummary[]>;
}

interface SessionUser {
  id: string;
  name?: string;
  email?: string;
}

interface ExtensionSession {
  serverUrl: string;
  token: string;
  user?: SessionUser;
  workspaces?: { id: string; name: string; displayName?: string }[];
}

function flattenPages(list: PageSummary[]): { page: PageSummary; depth: number }[] {
  const byParent = new Map<string, PageSummary[]>();
  for (const p of list) {
    const key = p.parent_id || '__root__';
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key)!.push(p);
  }
  for (const arr of byParent.values()) arr.sort((a, b) => (a.position || 0) - (b.position || 0));
  const out: { page: PageSummary; depth: number }[] = [];
  const walk = (pid: string, depth: number) => {
    for (const p of byParent.get(pid) || []) {
      out.push({ page: p, depth });
      walk(p.id, depth + 1);
    }
  };
  walk('__root__', 0);
  return out;
}

const resolvedBlobUrls = new Map<string, string>();

function DocSurface({
  pageId,
  workspaceId,
  projectId,
  session,
  dark,
  onTitleSynced,
  onStatusChange,
  onError,
  onBoundPdfFound,
  registerActions,
}: {
  pageId: string;
  workspaceId: string;
  projectId: string;
  session: ExtensionSession;
  dark: boolean;
  onTitleSynced: (title: string) => void;
  onStatusChange: (kind: 'ok' | 'warn' | 'error' | 'idle', label: string) => void;
  onError: (msg: string) => void;
  onBoundPdfFound: (pdf: { url: string; name: string } | null) => void;
  registerActions: (
    actions: {
      save: () => Promise<void>;
      reload: () => Promise<void>;
      copyMarkdown: () => Promise<void>;
      insertCitation: (c: { quote?: string; quotePage?: number | null; body?: string; author?: string }) => void;
    } | null,
  ) => void;
}) {
  const [{ doc, awareness, provider }] = useState(() => {
    const doc = new Y.Doc();
    const awareness = new Awareness(doc);
    const provider = {
      awareness,
      on: () => undefined,
      off: () => undefined,
      destroy: () => awareness.destroy(),
    } as any;
    return { doc, awareness, provider };
  });

  const meta = useMemo(() => doc.getMap<string>('meta'), [doc]);
  const [loaded, setLoaded] = useState(false);
  const [canEdit, setCanEdit] = useState(false);
  const [role, setRole] = useState('viewer');
  const [title, setTitle] = useState('');
  const [path, setPath] = useState<{ id: string; title: string }[]>([]);

  const syncedSvRef = useRef<Uint8Array>(Y.encodeStateVector(doc));
  const dirtyRef = useRef(false);
  const editsRef = useRef(0);
  const syncRef = useRef<((onlyIfDirty?: boolean) => Promise<void>) | null>(null);
  const syncingRef = useRef(false);
  const canEditRef = useRef(false);
  const roleRef = useRef('viewer');
  const debounceTimerRef = useRef<number>(0);
  const callbacksRef = useRef({
    onTitleSynced,
    onStatusChange,
    onError,
    onBoundPdfFound,
    registerActions,
  });
  callbacksRef.current = {
    onTitleSynced,
    onStatusChange,
    onError,
    onBoundPdfFound,
    registerActions,
  };

  const editor = useCreateBlockNote(
    {
      ...withCollaboration({
        schema: extensionSchema,
        extensions: [SyntaxHighlightingExtension({ createHighlighter: createCodeHighlighter })],
        collaboration: {
          provider,
          fragment: doc.getXmlFragment('document-store'),
          user: {
            name: session.user?.name || session.user?.email || 'Extension User',
            color: '#2563eb',
          },
        },
        uploadFile: async (file: File) => {
          const uploaded = await api.uploadFile(pageId, file);
          return uploaded.url;
        },
        resolveFileUrl: async (url: string) => {
          if (!url || !url.startsWith('/api/files/')) return url;
          const cached = resolvedBlobUrls.get(url);
          if (cached) return cached;
          const bytes = await api.fetchFileBytes(url);
          const blobUrl = URL.createObjectURL(new Blob([bytes.slice()]));
          resolvedBlobUrls.set(url, blobUrl);
          return blobUrl;
        },
      }),
    },
    [pageId],
  );

  const editorRef = useRef<typeof editor | null>(null);
  editorRef.current = editor;

  const scanBoundPdf = useCallback(() => {
    try {
      const blocks = editorRef.current?.document || [];
      for (const b of blocks) {
        if (b.type === 'pdf' && b.props?.url) {
          callbacksRef.current.onBoundPdfFound({ url: String(b.props.url), name: String(b.props.name || 'document.pdf') });
          return;
        }
      }
      callbacksRef.current.onBoundPdfFound(null);
    } catch {
      callbacksRef.current.onBoundPdfFound(null);
    }
  }, []);

  const syncWithServer = useCallback(async (onlyIfDirty = false) => {
    if (syncingRef.current) return;
    if (onlyIfDirty && !dirtyRef.current) return;
    syncingRef.current = true;
    const sentEdits = editsRef.current;
    if (dirtyRef.current) callbacksRef.current.onStatusChange('warn', 'Saving…');
    try {
      const update = dirtyRef.current && canEditRef.current
        ? Y.encodeStateAsUpdate(doc, syncedSvRef.current)
        : new Uint8Array(0);
      if (canEditRef.current) {
        // Remember what this request carries: edits typed while it is in flight must go with the next one.
        const sentSv = Y.encodeStateVector(doc);
        const res = await api.syncPageDoc(pageId, update, sentSv);
        if (res?.serverUpdate) {
          const remoteDelta = base64ToBytes(res.serverUpdate);
          if (remoteDelta.byteLength > 0) {
            Y.applyUpdate(doc, remoteDelta, 'sync-remote');
          }
        }
        syncedSvRef.current = sentSv;
        dirtyRef.current = editsRef.current !== sentEdits;
        if (dirtyRef.current) {
          window.clearTimeout(debounceTimerRef.current);
          debounceTimerRef.current = window.setTimeout(() => void syncRef.current?.(true), 900);
        }
        callbacksRef.current.onStatusChange(dirtyRef.current ? 'warn' : 'ok', dirtyRef.current ? 'Unsaved changes' : 'Saved');
        callbacksRef.current.onError('');
        if (window.parent && window.parent !== window) {
          window.parent.postMessage({ type: 'note-saved', pageId, title: String(meta.get('title') ?? res.title ?? '') }, window.location.origin);
        }
      } else {
        const bytes = await api.pageSnapshot(pageId);
        Y.applyUpdate(doc, bytes, 'sync-remote');
        syncedSvRef.current = Y.encodeStateVector(doc);
        callbacksRef.current.onStatusChange('idle', `Read-only (${roleRef.current})`);
      }
      scanBoundPdf();
    } catch (err: any) {
      callbacksRef.current.onStatusChange('error', 'Sync error');
      callbacksRef.current.onError(err?.message || 'Could not sync note edits');
    } finally {
      syncingRef.current = false;
    }
  }, [doc, pageId, scanBoundPdf]);
  syncRef.current = syncWithServer;

  const loadInitial = useCallback(async (isCancelled?: () => boolean) => {
    callbacksRef.current.onStatusChange('warn', 'Loading…');
    callbacksRef.current.onError('');
    try {
      const [metaRes, snapshotBytes] = await Promise.all([
        api.page(pageId),
        api.pageSnapshot(pageId),
      ]);
      if (isCancelled?.()) return;
      Y.applyUpdate(doc, snapshotBytes, 'snapshot');
      syncedSvRef.current = Y.encodeStateVector(doc);
      dirtyRef.current = false;

      const editable = !metaRes.viaShare && (metaRes.role === 'editor' || metaRes.role === 'admin' || metaRes.role === 'owner');
      const nextRole = metaRes.role || 'viewer';
      const docTitle = String(meta.get('title') ?? metaRes.page?.title ?? 'Untitled');
      canEditRef.current = editable;
      roleRef.current = nextRole;
      setCanEdit(editable);
      setRole(nextRole);
      setTitle(docTitle);
      setPath(Array.isArray(metaRes.path) ? metaRes.path : []);
      callbacksRef.current.onTitleSynced(docTitle);
      document.title = `${docTitle || 'Untitled'} — Cloud Doc Note Editor`;
      setLoaded(true);
      callbacksRef.current.onStatusChange(editable ? 'ok' : 'idle', editable ? 'Synced' : `Read-only (${nextRole})`);
      scanBoundPdf();
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: 'note-editor-ready', pageId }, window.location.origin);
      }
    } catch (err: any) {
      if (isCancelled?.()) return;
      callbacksRef.current.onStatusChange('error', 'Load failed');
      callbacksRef.current.onError(err?.message || 'Could not load Cloud Doc note');
    }
  }, [doc, meta, pageId, scanBoundPdf]);

  useEffect(() => {
    let cancelled = false;
    void loadInitial(() => cancelled);
    return () => {
      cancelled = true;
      window.clearTimeout(debounceTimerRef.current);
      // Switching pages right after typing: send what is left before the document is destroyed.
      if (dirtyRef.current && canEditRef.current) {
        dirtyRef.current = false;
        void api.syncPageDoc(pageId, Y.encodeStateAsUpdate(doc, syncedSvRef.current), Y.encodeStateVector(doc))
          .catch((err: unknown) => console.error('could not save the last note edits', err));
      }
    };
  }, [loadInitial, doc, pageId]);

  useEffect(() => {
    return () => {
      awareness.destroy();
      doc.destroy();
      // The next page resolves its own files; holding these would keep every page's media in memory.
      for (const url of resolvedBlobUrls.values()) URL.revokeObjectURL(url);
      resolvedBlobUrls.clear();
    };
  }, [awareness, doc]);

  useEffect(() => {
    const onMeta = () => {
      const next = String(meta.get('title') ?? '');
      setTitle(next);
      callbacksRef.current.onTitleSynced(next);
      document.title = `${next || 'Untitled'} — Cloud Doc Note Editor`;
    };
    const onUpdate = (_u: Uint8Array, origin: unknown) => {
      if (origin === 'snapshot' || origin === 'sync-remote') return;
      dirtyRef.current = true;
      editsRef.current++;
      callbacksRef.current.onStatusChange('warn', 'Unsaved changes');
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = window.setTimeout(() => {
        void syncWithServer(true);
      }, 900);
    };
    meta.observe(onMeta);
    doc.on('update', onUpdate);
    return () => {
      meta.unobserve(onMeta);
      doc.off('update', onUpdate);
    };
  }, [doc, meta, syncWithServer]);

  useEffect(() => {
    const id = window.setInterval(() => {
      if (!document.hidden && loaded) {
        void syncWithServer(false);
      }
    }, 15_000);
    const onVisibility = () => {
      if (document.hidden && dirtyRef.current) {
        void syncWithServer(true);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        void syncWithServer(false);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.clearInterval(id);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [loaded, syncWithServer]);

  useEffect(() => {
    callbacksRef.current.registerActions({
      save: async () => { await syncWithServer(false); },
      reload: async () => { await loadInitial(); },
      copyMarkdown: async () => {
        const md = await editor.blocksToMarkdownLossy();
        const text = `# ${String(meta.get('title') ?? 'Untitled')}\n\n${md}`;
        await navigator.clipboard.writeText(text);
        callbacksRef.current.onStatusChange('ok', 'Copied Markdown');
      },
      insertCitation: ({ quote, quotePage, body, author }) => {
        if (!canEditRef.current) {
          callbacksRef.current.onError('Read-only page: cannot insert citation.');
          return;
        }
        const blocksToInsert: any[] = [];
        const cleanQuote = (quote || '').trim();
        const cleanBody = (body || '').trim();
        if (cleanQuote) {
          blocksToInsert.push({
            type: 'quote',
            content: [
              { type: 'text', text: `“${cleanQuote}”`, styles: { italic: true } },
              ...(quotePage ? [{ type: 'text', text: ` — p.${quotePage}`, styles: {} }] : []),
            ],
          });
        }
        if (cleanBody) {
          blocksToInsert.push({
            type: 'paragraph',
            content: [
              {
                type: 'text',
                text: author && !cleanQuote ? `${author}: ${cleanBody}` : cleanBody,
                styles: {},
              },
            ],
          });
        }
        if (!blocksToInsert.length) return;
        try {
          const docBlocks = editor.document;
          let refBlock = docBlocks[docBlocks.length - 1];
          try {
            const cur = editor.getTextCursorPosition()?.block;
            if (cur) refBlock = cur;
          } catch {
            /* fall back to end of document */
          }
          if (refBlock) {
            const inserted = editor.insertBlocks(blocksToInsert, refBlock, 'after');
            const last = inserted[inserted.length - 1];
            if (last) editor.setTextCursorPosition(last.id, 'end');
          }
          editor.focus();
        } catch (err: any) {
          callbacksRef.current.onError(err?.message || 'Could not insert citation');
        }
      },
    });
    return () => callbacksRef.current.registerActions(null);
  }, [editor, loadInitial, meta, syncWithServer]);

  const ctxValue = useMemo(
    () => ({ pageId, workspaceId, projectId, canEdit }),
    [pageId, workspaceId, projectId, canEdit],
  );

  return (
    <ExtensionEditorContext.Provider value={ctxValue}>
      <div className="ext-paper">
        {path.length > 0 && (
          <div className="ext-breadcrumb">
            {path.map((item, idx) => (
              <span key={item.id}>
                {idx > 0 ? ' / ' : ''}
                {item.title || 'Untitled'}
              </span>
            ))}
          </div>
        )}

        <input
          type="text"
          className="ext-doc-title"
          value={title}
          placeholder="Untitled note"
          aria-label="Note title"
          readOnly={!canEdit}
          onChange={(e) => {
            if (!canEdit) return;
            const next = e.currentTarget.value;
            setTitle(next);
            doc.transact(() => {
              meta.set('title', next);
            }, 'local-title');
          }}
        />

        {loaded && !canEdit && (
          <div className="ext-readonly-banner">
            Read-only mode ({role}). Ask a project admin for Editor permission to edit this note.
          </div>
        )}

        <BlockNoteView
          editor={editor}
          editable={loaded && canEdit}
          theme={dark ? 'dark' : 'light'}
        />
      </div>
    </ExtensionEditorContext.Provider>
  );
}

function App() {
  const qs = useMemo(() => new URLSearchParams(window.location.search), []);
  const embedded = qs.get('embedded') === '1';
  const [session, setSession] = useState<ExtensionSession | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [dark, setDark] = useState(false);
  const [workspaceId, setWorkspaceId] = useState(qs.get('workspaceId') || '');
  const [projectId, setProjectId] = useState(qs.get('projectId') || '');
  const [pageId, setPageId] = useState(qs.get('pageId') || '');
  const [tree, setTree] = useState<TreeState>({ projects: [], pages: {} });
  const [status, setStatus] = useState<{ kind: 'ok' | 'warn' | 'error' | 'idle'; label: string }>({ kind: 'idle', label: 'Idle' });
  const [error, setError] = useState('');
  const [boundPdf, setBoundPdf] = useState<{ url: string; name: string } | null>(null);
  const [creatingPage, setCreatingPage] = useState(false);
  const [newPageTitle, setNewPageTitle] = useState('');
  const [creatingBusy, setCreatingBusy] = useState(false);
  const actionsRef = useRef<{
    save: () => Promise<void>;
    reload: () => Promise<void>;
    copyMarkdown: () => Promise<void>;
    insertCitation: (c: { quote?: string; quotePage?: number | null; body?: string; author?: string }) => void;
  } | null>(null);

  useEffect(() => {
    void (async () => {
      const [s, prefs] = await Promise.all([getSession(), getPrefs()]);
      const isDark = !!prefs?.dark;
      setDark(isDark);
      document.documentElement.classList.toggle('dark', isDark);

      if (s?.token) {
        // Render immediately with cached session so editor loads fast
        setSession(s);
        const wid = qs.get('workspaceId') || prefs.pdfWorkspaceId || prefs.defaultWorkspaceId || prefs.workspaceId || s.workspaces?.[0]?.id || '';
        setWorkspaceId(wid);
        setAuthChecked(true);
        // Silently refresh account/workspaces in background
        api.me().then(async (fresh) => {
          const updated = (await getSession()) as ExtensionSession | null;
          if (!updated) return;
          setSession(updated);
          if (!wid && fresh?.workspaces?.[0]?.id) {
            setWorkspaceId(fresh.workspaces[0].id);
          }
        }).catch((err: any) => {
          if (err?.status === 401) setSession(null);
        });
        return;
      }
      setAuthChecked(true);
    })();
  }, [qs]);

  const loadTree = useCallback(async (wid: string, preferredProjectId?: string, preferredPageId?: string) => {
    if (!wid || !session?.token) return;
    try {
      const [data, prefs] = await Promise.all([api.tree(wid), getPrefs()]);
      const nextTree: TreeState = {
        projects: data.projects || [],
        pages: data.pages || {},
      };
      setTree(nextTree);

      const pdfProj = wid === prefs.pdfWorkspaceId ? prefs.pdfProjectId : '';
      let nextPid = preferredProjectId || pdfProj || prefs.projectId || nextTree.projects[0]?.id || '';
      const targetPage = preferredPageId || prefs.pageId || '';
      if (targetPage) {
        for (const [pid, list] of Object.entries(nextTree.pages)) {
          if (list.some((p) => p.id === targetPage)) {
            nextPid = pid;
            break;
          }
        }
      }
      if (!nextTree.projects.some((p) => p.id === nextPid)) {
        nextPid = nextTree.projects[0]?.id || '';
      }
      setProjectId(nextPid);
      const flat = flattenPages(nextTree.pages[nextPid] || []);
      const nextPageId = targetPage && flat.some((x) => x.page.id === targetPage) ? targetPage : (flat[0]?.page.id || '');
      setPageId(nextPageId);
      await savePrefs({ workspaceId: wid, projectId: nextPid, pageId: nextPageId });
    } catch (err: any) {
      setError(err?.message || 'Could not load workspace pages');
    }
  }, [session?.token]);

  useEffect(() => {
    if (session?.token && workspaceId) {
      void loadTree(workspaceId, qs.get('projectId') || undefined, qs.get('pageId') || undefined);
    }
  }, [session?.token, workspaceId]);

  const pagesInProject = useMemo(
    () => flattenPages(tree.pages[projectId] || []),
    [tree.pages, projectId],
  );

  const handleCreatePage = () => {
    if (!projectId) return;
    setNewPageTitle('');
    setCreatingPage(true);
  };

  const handleSubmitNewPage = async (e: React.FormEvent) => {
    e.preventDefault();
    const title = newPageTitle.trim();
    if (!projectId || !title || creatingBusy) return;
    setCreatingBusy(true);
    try {
      const created = await api.createPage(projectId, title);
      setCreatingPage(false);
      setNewPageTitle('');
      await loadTree(workspaceId, projectId, created.id);
    } catch (err: any) {
      setError(err?.message || 'Could not create page');
    } finally {
      setCreatingBusy(false);
    }
  };

  const handleToggleTheme = async () => {
    const next = !dark;
    setDark(next);
    document.documentElement.classList.toggle('dark', next);
    await savePrefs({ dark: next });
  };

  const handleTitleSynced = useCallback((nextTitle: string) => {
    if (!pageId || !projectId) return;
    setTree((prev) => {
      const list = prev.pages[projectId];
      if (!list) return prev;
      const cur = list.find((p) => p.id === pageId);
      if (!cur || cur.title === nextTitle) return prev;
      return {
        ...prev,
        pages: {
          ...prev.pages,
          [projectId]: list.map((p) => (p.id === pageId ? { ...p, title: nextTitle } : p)),
        },
      };
    });
  }, [pageId, projectId]);

  const handleStatusChange = useCallback((kind: 'ok' | 'warn' | 'error' | 'idle', label: string) => {
    setStatus((prev) => (prev.kind === kind && prev.label === label ? prev : { kind, label }));
  }, []);

  const handleBoundPdfFound = useCallback((pdf: { url: string; name: string } | null) => {
    setBoundPdf((prev) => {
      if (!prev && !pdf) return prev;
      if (prev && pdf && prev.url === pdf.url && prev.name === pdf.name) return prev;
      return pdf;
    });
  }, []);

  const handleRegisterActions = useCallback(
    (
      a: {
        save: () => Promise<void>;
        reload: () => Promise<void>;
        copyMarkdown: () => Promise<void>;
        insertCitation: (c: { quote?: string; quotePage?: number | null; body?: string; author?: string }) => void;
      } | null,
    ) => {
      actionsRef.current = a;
    },
    [],
  );

  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== window.location.origin) return;
      const msg = e.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'set-theme') {
        const nextDark = !!msg.dark;
        setDark(nextDark);
        document.documentElement.classList.toggle('dark', nextDark);
      } else if (msg.type === 'cite-comment') {
        actionsRef.current?.insertCitation({
          quote: typeof msg.quote === 'string' ? msg.quote : '',
          quotePage: typeof msg.quotePage === 'number' ? msg.quotePage : null,
          body: typeof msg.body === 'string' ? msg.body : '',
          author: typeof msg.author === 'string' ? msg.author : '',
        });
      } else if (msg.type === 'flush-sync') {
        void actionsRef.current?.save();
      } else if (msg.type === 'switch-page') {
        const nextWid = typeof msg.workspaceId === 'string' ? msg.workspaceId : '';
        const nextPid = typeof msg.projectId === 'string' ? msg.projectId : '';
        const nextPage = typeof msg.pageId === 'string' ? msg.pageId : '';
        if (nextWid && nextWid !== workspaceId) {
          setWorkspaceId(nextWid);
        }
        if (nextPid) setProjectId(nextPid);
        if (nextPage) setPageId(nextPage);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [workspaceId]);

  const cloudUrl = session?.serverUrl && workspaceId && pageId
    ? `${session.serverUrl}/w/${encodeURIComponent(workspaceId)}/p/${encodeURIComponent(pageId)}`
    : '';

  return (
    <MantineProvider forceColorScheme={dark ? 'dark' : 'light'}>
      <div className="ext-shell">
        <header className="ext-topbar">
          <div className="ext-topbar-left">
            {!embedded && (
              <>
                <span className="ext-brand">
                  <img src="icons/icon48.png" alt="" />
                  Cloud Doc Note Editor
                </span>
                <span className="ext-sep" />
              </>
            )}
            {session?.token && (
              <>
                {!embedded && (
                  <>
                    <select
                      className="ext-select"
                      aria-label="Workspace"
                      value={workspaceId}
                      onChange={(e) => {
                        const wid = e.currentTarget.value;
                        setWorkspaceId(wid);
                      }}
                    >
                      {(session.workspaces || []).map((w) => (
                        <option key={w.id} value={w.id}>{w.displayName || w.name}</option>
                      ))}
                    </select>
                    <select
                      className="ext-select"
                      aria-label="Project"
                      value={projectId}
                      onChange={(e) => {
                        const pid = e.currentTarget.value;
                        setProjectId(pid);
                        const firstPage = flattenPages(tree.pages[pid] || [])[0]?.page.id || '';
                        setPageId(firstPage);
                        void savePrefs({ projectId: pid, pageId: firstPage });
                      }}
                    >
                      {tree.projects.map((p) => (
                        <option key={p.id} value={p.id}>{p.name}</option>
                      ))}
                    </select>
                  </>
                )}
                <select
                  className="ext-select"
                  aria-label="Page"
                  value={pageId}
                  onChange={(e) => {
                    const nextPage = e.currentTarget.value;
                    setPageId(nextPage);
                    void savePrefs({ pageId: nextPage });
                  }}
                >
                  {pagesInProject.map(({ page, depth }) => (
                    <option key={page.id} value={page.id}>
                      {`${'— '.repeat(Math.min(depth, 5))}${page.title || 'Untitled'}`}
                    </option>
                  ))}
                </select>
                {creatingPage ? (
                  <form className="ext-inline-create" onSubmit={(e) => void handleSubmitNewPage(e)}>
                    <input
                      type="text"
                      className="ext-input"
                      autoFocus
                      placeholder="New page title…"
                      maxLength={200}
                      value={newPageTitle}
                      onChange={(e) => setNewPageTitle(e.currentTarget.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Escape') {
                          setCreatingPage(false);
                          setNewPageTitle('');
                        }
                      }}
                    />
                    <button type="submit" className="ext-btn ext-btn-primary ext-btn-xs" disabled={creatingBusy || !newPageTitle.trim()}>
                      {creatingBusy ? 'Creating…' : 'Create'}
                    </button>
                    <button
                      type="button"
                      className="ext-btn ext-btn-ghost ext-btn-xs"
                      onClick={() => {
                        setCreatingPage(false);
                        setNewPageTitle('');
                      }}
                    >
                      Cancel
                    </button>
                  </form>
                ) : (
                  <button type="button" className="ext-btn ext-btn-ghost ext-btn-xs" onClick={handleCreatePage}>
                    + Page
                  </button>
                )}
              </>
            )}
          </div>

          <div className="ext-topbar-right">
            <span className={`ext-status-pill is-${status.kind}`}>{status.label}</span>
            {pageId && (
              <>
                <button type="button" className="ext-btn ext-btn-secondary ext-btn-xs" onClick={() => void actionsRef.current?.reload()}>
                  Reload
                </button>
                <button type="button" className="ext-btn ext-btn-primary ext-btn-xs" onClick={() => void actionsRef.current?.save()}>
                  Save
                </button>
                <button type="button" className="ext-btn ext-btn-ghost ext-btn-xs" onClick={() => void actionsRef.current?.copyMarkdown()}>
                  Copy MD
                </button>
              </>
            )}
            {!embedded && (
              <button
                type="button"
                className="ext-btn ext-btn-secondary ext-btn-xs"
                onClick={() => {
                  void openViewerTab({
                    ...(boundPdf?.url ? { url: boundPdf.url, name: boundPdf.name } : {}),
                    workspaceId,
                    projectId,
                    pageId,
                  });
                }}
              >
                {boundPdf ? 'Open Bound PDF' : 'PDF Viewer'}
              </button>
            )}
            {cloudUrl && (
              <a className="ext-btn ext-btn-ghost ext-btn-xs" href={cloudUrl} target="_blank" rel="noopener noreferrer">
                Open in Cloud Doc ↗
              </a>
            )}
            {!embedded && (
              <button type="button" className="ext-btn ext-btn-ghost ext-btn-xs" onClick={() => void handleToggleTheme()}>
                Theme
              </button>
            )}
          </div>
        </header>

        {error && <div className="ext-error-banner" role="alert">{error}</div>}

        <main className="ext-main">
          {!authChecked ? (
            <div className="ext-empty-card">Loading Cloud Doc Note Editor…</div>
          ) : !session?.token ? (
            <div className="ext-empty-card">
              <strong>Sign in to Cloud Doc</strong>
              <span>Open the Cloud Doc Viewer or extension popup to sign in to your server first.</span>
              <button type="button" className="ext-btn ext-btn-primary" onClick={() => void openViewerTab({})}>
                Open Cloud Doc Viewer
              </button>
            </div>
          ) : !pageId ? (
            <div className="ext-empty-card">
              <strong>No page selected</strong>
              <span>Select a project or create a new page above to start writing notes.</span>
            </div>
          ) : (
            <DocSurface
              key={pageId}
              pageId={pageId}
              workspaceId={workspaceId}
              projectId={projectId}
              session={session}
              dark={dark}
              onTitleSynced={handleTitleSynced}
              onStatusChange={handleStatusChange}
              onError={setError}
              onBoundPdfFound={handleBoundPdfFound}
              registerActions={handleRegisterActions}
            />
          )}
        </main>
      </div>
    </MantineProvider>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
