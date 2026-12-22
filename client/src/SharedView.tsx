import { ActionIcon, Alert, Badge, Burger, Button, Drawer, Group, Loader, Text, Tooltip } from '@mantine/core';
import { ThemeMenu } from './ThemeMenu';
import { useDisclosure, useMediaQuery } from '@mantine/hooks';
import { IconFileText, IconLayoutSidebarLeftCollapse, IconLayoutSidebarLeftExpand } from '@tabler/icons-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, atLeast, type Me, type OpenedShare, ROLE_LABEL } from './api';
import { Loading, PageView } from './lazy';
import { href, navigate } from './route';
import { errorText } from './util';

interface Props {
  token: string;
  pageId?: string;
  me: Me | null;
  dark: boolean;
  onSignIn: () => void;
  onError: (message: string) => void;
}

/** A page, project, or workspace opened through a share link. */
export function SharedView({ token, pageId, me, dark, onSignIn, onError }: Props) {
  const phone = useMediaQuery('(max-width: 48em)');
  const [treeOpen, nav] = useDisclosure(false);
  const [treeHidden, setTreeHidden] = useState(() => {
    try {
      return localStorage.getItem('cloud-doc-shared-nav-hidden') === '1';
    } catch {
      return false;
    }
  });
  const hideTree = useCallback((hidden: boolean) => {
    setTreeHidden(hidden);
    try {
      localStorage.setItem('cloud-doc-shared-nav-hidden', hidden ? '1' : '0');
    } catch {
      // Optional UI preference
    }
  }, []);
  const [share, setShare] = useState<OpenedShare | null>(null);
  const [failed, setFailed] = useState('');

  useEffect(() => {
    api.openShare(token).then(setShare, (e) => setFailed(errorText(e)));
  }, [token, me]);

  const onTitle = useCallback(
    (id: string, title: string) => setShare((s) => (s ? { ...s, pages: s.pages.map((p) => (p.id === id ? { ...p, title } : p)) } : s)),
    []
  );

  const visibleIds = useMemo(() => new Set(share?.pages.map((p) => p.id) ?? []), [share]);

  if (failed) {
    return (
      <div className="empty">
        <Text c="dimmed">{failed}</Text>
      </div>
    );
  }
  if (!share) return <Loader m="xl" size="sm" />;
  const current = pageId ?? share.rootPageId;

  const renderPages = (items: OpenedShare['pages'], parentId: string | null, depth: number): React.ReactNode => {
    const rootsForParent = items.filter((p) =>
      parentId === null
        ? share.scopeType === 'page'
          ? p.id === share.rootPageId || (!p.parent_id && p.id !== share.rootPageId) || (p.parent_id !== null && !visibleIds.has(p.parent_id))
          : !p.parent_id || !visibleIds.has(p.parent_id)
        : p.parent_id === parentId
    );
    return rootsForParent.map((p) => (
      <div key={p.id}>
        <div
          className={p.id === current ? 'tree-row active' : 'tree-row'}
          style={{ paddingLeft: 8 + depth * 16 }}
          onClick={() => {
            navigate(href.share(token, p.id));
            nav.close();
          }}
        >
          <span className="tree-icon">{p.icon || <IconFileText size={16} stroke={1.6} />}</span>
          <span className="tree-title">{p.title || 'Untitled'}</span>
          {p.shareRole && p.shareRole !== share.role && (
            <Badge size="xs" variant="light" color="gray" mr={4} style={{ flex: 'none' }}>
              {ROLE_LABEL[p.shareRole].replace('Can ', '')}
            </Badge>
          )}
        </div>
        {renderPages(items, p.id, depth + 1)}
      </div>
    ));
  };

  const renderTree = () => {
    if (share.scopeType === 'workspace' && share.projects?.length) {
      return (
        <>
          {share.projects.map((proj) => {
            const projPages = share.pages.filter((p) => p.project_id === proj.id);
            if (!projPages.length) return null;
            return (
              <div key={proj.id} className="project">
                <Text size="xs" fw={600} c="dimmed" tt="uppercase" px={8} pb={4} truncate="end">
                  {proj.name}
                </Text>
                {renderPages(projPages, null, 0)}
              </div>
            );
          })}
        </>
      );
    }
    return renderPages(share.pages, null, 0);
  };

  const hasTree = share.pages.length > 1 || share.scopeType !== 'page';
  const showInteractivePrompt = !me && (share.hasInteractiveRole || atLeast(share.linkRole, 'commenter'));
  const bgClass = share.workspaceStyle?.background && share.workspaceStyle.background !== 'default' ? ` ws-bg-${share.workspaceStyle.background}` : '';
  const leading =
    hasTree && phone ? (
      <Burger opened={treeOpen} onClick={nav.toggle} size="sm" aria-label="Pages" />
    ) : hasTree && !phone && treeHidden ? (
      <Tooltip label="Show sidebar">
        <ActionIcon variant="default" size="md" aria-label="Show sidebar" onClick={() => hideTree(false)}>
          <IconLayoutSidebarLeftExpand size={18} />
        </ActionIcon>
      </Tooltip>
    ) : undefined;

  return (
    <div className="shared">
      {hasTree && !phone && !treeHidden && (
        <aside className="shared-tree">
          <Group className="shared-tree-head" justify="space-between" align="center" gap={6} wrap="nowrap">
            <Text size="xs" fw={650} c="dimmed" tt="uppercase" truncate="end" style={{ flex: 1 }}>
              {share.scopeName || 'Pages'}
            </Text>
            <Tooltip label="Hide sidebar">
              <ActionIcon variant="default" size="sm" aria-label="Hide sidebar" onClick={() => hideTree(true)}>
                <IconLayoutSidebarLeftCollapse size={17} />
              </ActionIcon>
            </Tooltip>
          </Group>
          {renderTree()}
        </aside>
      )}
      {hasTree && phone && (
        <Drawer opened={treeOpen} onClose={nav.close} size={280} title={share.scopeName || 'Pages'} padding="sm">
          {renderTree()}
        </Drawer>
      )}
      <main className={`shared-main${bgClass}`}>
        {showInteractivePrompt && (
          <Alert variant="light" m="sm" title={`This link allows ${atLeast(share.linkRole, 'editor') ? 'editing' : 'commenting'} on included documents`}>
            <Group gap="xs">
              <Button size="compact-sm" onClick={onSignIn}>
                Sign in to participate
              </Button>
            </Group>
          </Alert>
        )}
        {!current ? (
          <div className="empty">
            <Text c="dimmed">No documents are currently shared by this link.</Text>
          </div>
        ) : (
          <Loading>
            <PageView
              key={current}
              workspaceName={share.scopeType === 'workspace' ? (share.scopeName || 'Workspace') : undefined}
              workspaceHref={share.scopeType === 'workspace' ? href.share(token) : undefined}
              workspaceStyle={share.workspaceStyle}
              pageId={current}
              me={me?.user ?? null}
              dark={dark}
              leading={leading}
              trailing={<ThemeMenu size="md" />}
              linkFor={(id) => href.share(token, id)}
              onTitle={onTitle}
              onError={onError}
            />
          </Loading>
        )}
      </main>
    </div>
  );
}
