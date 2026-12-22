import { Alert, Button, Divider, Group, Loader, Paper, Stack, Text, Title, useComputedColorScheme } from '@mantine/core';
import { IconCloudOff, IconFileText, IconFolderPlus } from '@tabler/icons-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, api, type Me } from './api';
import { AuthScreen, Loading, SharedView, WorkspaceForm } from './lazy';
import { href, navigate, useRoute } from './route';
import { Shell } from './Shell';
import { errorText, getBrowserDefaultWorkspace } from './util';

export function App() {
  const route = useRoute();
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  /** Whether this is a fresh install (no accounts yet), asked when signed out. */
  const [setup, setSetup] = useState<boolean | undefined>(undefined);
  const [contact, setContact] = useState({ adminEmail: '', recovery: false, storageEncryption: false, openSignup: false });
  // Set when the very first requests fail, so the page says so (with a Retry) instead of spinning for ever.
  const [unreachable, setUnreachable] = useState('');
  const [signingIn, setSigningIn] = useState(false);
  const [error, setError] = useState('');
  const dark = useComputedColorScheme('light') === 'dark';
  const onError = useCallback((m: string) => setError(m), []);

  const loadMe = useCallback(
    () =>
      api.me().then((m) => (setUnreachable(''), setMe(m)), (e) => {
        if (e instanceof ApiError && e.status === 401) (setUnreachable(''), setMe(null));
        else setUnreachable(errorText(e));
      }),
    []
  );
  const loadAuthStatus = useCallback(
    () =>
      api.authStatus().then(
        (s) => (
          setUnreachable(''),
          setSetup(s.setup),
          setContact({ adminEmail: s.adminEmail, recovery: s.recovery, storageEncryption: s.storageEncryption, openSignup: s.openSignup })
        ),
        (e) => setUnreachable(errorText(e))
      ),
    []
  );
  useEffect(() => {
    loadMe();
  }, [loadMe]);
  useEffect(() => {
    if (me === null) void loadAuthStatus();
  }, [me, loadAuthStatus]);
  // Freshly initialized instance: direct visitors to the admin registration landing page.
  useEffect(() => {
    if (me === null && setup === true && route.name !== 'admin-register' && route.name !== 'share') {
      navigate(href.adminRegister(), true);
    }
  }, [me, setup, route.name]);
  // Registration pages opened while signed in: nothing to do there.
  useEffect(() => {
    if (me && (route.name === 'register' || route.name === 'recover' || route.name === 'admin-register')) navigate('/', true);
  }, [me, route.name]);

  // Home (or a workspace you're not in): go to your browser default workspace (if set) or first workspace.
  const known = route.name === 'workspace' && !!me?.workspaces.some((w) => w.id === route.wid);
  const browserDefaultWid = getBrowserDefaultWorkspace();
  const firstId = (browserDefaultWid && me?.workspaces.some((w) => w.id === browserDefaultWid))
    ? browserDefaultWid
    : me?.workspaces[0]?.id;
  // A workspace address we don't know yet (just created, or just joined): reload the list once before deciding it isn't there.
  const refreshedFor = useRef('');
  useEffect(() => {
    if (!me || route.name === 'share' || known) return;
    if (route.name === 'workspace' && refreshedFor.current !== route.wid) {
      refreshedFor.current = route.wid;
      void loadMe();
      return;
    }
    if (firstId) {
      if (route.name === 'workspace') setError("That workspace doesn't exist, or you aren't a member of it.");
      navigate(href.workspace(firstId));
    }
  }, [me, route.name, route.name === 'workspace' ? route.wid : '', known, firstId, loadMe]);

  const banner = error && (
    <Alert color="red" variant="filled" className="error" withCloseButton onClose={() => setError('')}>
      {error}
    </Alert>
  );

  const retry = () => {
    setUnreachable('');
    void loadMe();
    if (me === null) void loadAuthStatus();
  };
  if (unreachable && (me === undefined || (me === null && setup === undefined))) {
    return (
      <div className="auth">
        <Paper withBorder radius="lg" p={{ base: 'md', sm: 'xl' }} w={440} maw="100%" className="auth-card">
          <Stack gap="sm">
            <Group gap="sm">
              <div className="brand-mark">
                <IconCloudOff size={22} stroke={1.7} />
              </div>
              <div>
                <Text size="xs" fw={700} tt="uppercase" c="dimmed" lts={0.6}>Cloud Doc</Text>
                <Title order={4}>Can't reach Cloud Doc</Title>
              </div>
            </Group>
            <Text size="sm" c="dimmed">{unreachable}.</Text>
            <Text size="xs" c="dimmed">
              If this keeps happening: on Cloudflare's free plan a Worker stops answering for the rest of the day after 100,000 requests (or when its database allowance is used up), and starts again at 00:00 UTC.
            </Text>
            <Button onClick={retry} mt="xs">Try again</Button>
          </Stack>
        </Paper>
      </div>
    );
  }
  if (me === undefined) return <BootScreen />;

  const signOut = async () => {
    await api.logout();
    setMe(null);
    navigate('/');
  };

  if (route.name === 'share' && !signingIn) {
    return (
      <>
        {banner}
        <Loading label="Loading…"><SharedView token={route.token} pageId={route.pageId} me={me} dark={dark} onSignIn={() => setSigningIn(true)} onError={onError} /></Loading>
      </>
    );
  }

  if (!me) {
    if (setup === undefined) return <BootScreen />;
    const mode = setup
      ? ({ kind: 'setup' } as const)
      : route.name === 'admin-register'
        ? ({ kind: 'admin-closed' } as const)
        : route.name === 'register'
          ? ({ kind: 'register', token: route.token } as const)
          : route.name === 'recover'
            ? ({ kind: 'recover', token: route.token } as const)
            : ({ kind: 'signin' } as const);
    return (
      <>
        {banner}
        <Loading label="Loading…"><AuthScreen
          mode={mode}
          adminEmail={contact.adminEmail}
          recovery={contact.recovery}
          storageEncryption={contact.storageEncryption}
          openSignup={contact.openSignup}
          note={signingIn ? 'Sign in to use this link.' : undefined}
          onGoSignIn={() => {
            void loadAuthStatus();
            navigate('/');
          }}
          onAuthed={(m) => {
            setSetup(false);
            setMe(m);
            setSigningIn(false);
            if (route.name === 'register' || route.name === 'recover' || route.name === 'admin-register') navigate('/', true);
          }}
        /></Loading>
      </>
    );
  }

  if (route.name === 'workspace') {
    const workspace = me.workspaces.find((w) => w.id === route.wid);
    if (workspace) {
      return (
        <>
          {banner}
          <Shell me={me} workspace={workspace} pageId={route.pageId} projectId={route.projectId} commentId={route.commentId} dark={dark} onMeChanged={loadMe} onSignOut={signOut} onError={onError} />
        </>
      );
    }
  }

  if (firstId) return null; // redirecting to it
  return (
    <>
      {banner}
      <FirstWorkspace me={me} canCreate={me.canCreateWorkspaces || me.user.role === 'admin'} onCreated={loadMe} onSignOut={signOut} onError={onError} />
    </>
  );
}

function BootScreen() {
  return (
    <div className="boot-screen" role="status" aria-label="Loading Cloud Doc">
      <Stack align="center" gap="sm">
        <div className="brand-mark">
          <IconFileText size={22} stroke={1.7} />
        </div>
        <Group gap="xs">
          <Loader size="xs" />
          <Text size="sm" c="dimmed">Loading Cloud Doc…</Text>
        </Group>
      </Stack>
    </div>
  );
}

function FirstWorkspace({
  me,
  canCreate,
  onCreated,
  onSignOut,
  onError,
}: {
  me: Me;
  canCreate: boolean;
  onCreated: () => void;
  onSignOut: () => void;
  onError: (m: string) => void;
}) {
  if (!canCreate) {
    return (
      <div className="auth">
        <Paper withBorder radius="lg" p={{ base: 'md', sm: 'xl' }} w={440} maw="100%" className="auth-card">
          <Stack gap="md">
            <Group justify="space-between" align="flex-start" wrap="nowrap">
              <Group gap="sm">
                <div className="brand-mark">
                  <IconFolderPlus size={22} stroke={1.7} />
                </div>
                <div>
                  <Text size="xs" fw={700} tt="uppercase" c="dimmed" lts={0.6}>Cloud Doc</Text>
                  <Title order={4}>No workspace yet</Title>
                </div>
              </Group>
              <Button variant="default" size="compact-xs" onClick={onSignOut}>
                Sign out
              </Button>
            </Group>
            <Text size="sm" c="dimmed">
              You're signed in as <strong>{me.user.email}</strong>, but you're not in a workspace yet. Ask someone to add you to theirs, then reload this page.
            </Text>
          </Stack>
        </Paper>
      </div>
    );
  }
  return (
    <div className="auth">
      <Paper withBorder radius="lg" p={{ base: 'md', sm: 'xl' }} w={460} maw="100%" className="auth-card">
        <Stack gap="md">
          <Group justify="space-between" align="flex-start" wrap="nowrap">
            <Group gap="sm">
              <div className="brand-mark">
                <IconFolderPlus size={22} stroke={1.7} />
              </div>
              <div>
                <Text size="xs" fw={700} tt="uppercase" c="dimmed" lts={0.6}>
                  Signed in as {me.user.name}
                </Text>
                <Title order={3}>Create a workspace</Title>
              </div>
            </Group>
            <Button variant="default" size="compact-xs" onClick={onSignOut}>
              Sign out
            </Button>
          </Group>
          <Divider />
          <Loading label="Loading…"><WorkspaceForm onCreated={() => onCreated()} onError={onError}>
            <Text size="sm" c="dimmed">
              A workspace holds your projects and the people you work with. If someone invited you, ask them to add the email you signed up
              with ({me.user.email}).
            </Text>
          </WorkspaceForm></Loading>
        </Stack>
      </Paper>
    </div>
  );
}
