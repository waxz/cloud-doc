import { Alert, Burger, Button, Drawer, Loader, Text } from '@mantine/core';
import { useDisclosure, useMediaQuery } from '@mantine/hooks';
import { IconFileText } from '@tabler/icons-react';
import { useCallback, useEffect, useState } from 'react';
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

/** A page (and maybe its subpages) opened through a share link. */
export function SharedView({ token, pageId, me, dark, onSignIn, onError }: Props) {
  const phone = useMediaQuery('(max-width: 48em)');
  const [treeOpen, nav] = useDisclosure(false);
  const [share, setShare] = useState<OpenedShare | null>(null);
  const [failed, setFailed] = useState('');

  useEffect(() => {
    api.openShare(token).then(setShare, (e) => setFailed(errorText(e)));
  }, [token, me]);

  const onTitle = useCallback(
    (id: string, title: string) => setShare((s) => (s ? { ...s, pages: s.pages.map((p) => (p.id === id ? { ...p, title } : p)) } : s)),
    []
  );

  if (failed) {
    return (
      <div className="empty">
        <Text c="dimmed">{failed}</Text>
      </div>
    );
  }
  if (!share) return <Loader m="xl" size="sm" />;
  const current = pageId ?? share.rootPageId;

  const tree = (parentId: string | null, depth: number): React.ReactNode =>
    share.pages
      .filter((p) => (parentId === null ? p.id === share.rootPageId : p.parent_id === parentId))
      .map((p) => (
        <div key={p.id}>
          <div className={p.id === current ? 'tree-row active' : 'tree-row'} style={{ paddingLeft: 8 + depth * 16 }} onClick={() => { navigate(href.share(token, p.id)); nav.close(); }}>
            <span className="tree-icon">{p.icon || <IconFileText size={16} stroke={1.6} />}</span>
            <span className="tree-title">{p.title || 'Untitled'}</span>
          </div>
          {tree(p.id, depth + 1)}
        </div>
      ));

  const hasTree = share.pages.length > 1;
  return (
    <div className="shared">
      {hasTree && !phone && <aside className="shared-tree">{tree(null, 0)}</aside>}
      {hasTree && phone && (
        <Drawer opened={treeOpen} onClose={nav.close} size={280} title="Pages" padding="sm">
          {tree(null, 0)}
        </Drawer>
      )}
      <main className="shared-main">
        {!me && atLeast(share.linkRole, 'commenter') && (
          <Alert variant="light" m="sm" title={`This link lets you ${ROLE_LABEL[share.linkRole].toLowerCase().replace('can ', '')}`}>
            <Button size="compact-sm" onClick={onSignIn}>
              Sign in to {share.linkRole === 'editor' ? 'edit' : 'comment'}
            </Button>
          </Alert>
        )}
        <Loading>
          <PageView
            key={current}
            pageId={current}
            me={me?.user ?? null}
            dark={dark}
            leading={hasTree && phone ? <Burger opened={treeOpen} onClick={nav.toggle} size="sm" aria-label="Pages" /> : undefined}
            linkFor={(id) => href.share(token, id)}
            onTitle={onTitle}
            onError={onError}
          />
        </Loading>
      </main>
    </div>
  );
}
