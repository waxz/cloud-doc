import { Alert, Anchor, Badge, Button, Divider, Group, Loader, Paper, PasswordInput, Stack, Text, TextInput, Title } from '@mantine/core';
import { IconCheck, IconDatabase, IconFileText, IconKey, IconLock, IconShieldCheck } from '@tabler/icons-react';
import { useEffect, useState } from 'react';
import { api, type Me } from './api';
import { errorText } from './util';

type Mode = { kind: 'signin' } | { kind: 'setup' } | { kind: 'admin-closed' } | { kind: 'register'; token: string };

interface Props {
  mode: Mode;
  /** The admin's contact address, shown for people who forgot their password. */
  adminEmail?: string;
  /** Open registration is on: anyone may create an account (a limited playground). */
  openSignup?: boolean;
  /** Whether the Worker has a RECOVERY_SECRET, which switches on the admin recovery form. */
  recovery?: boolean;
  /** Whether STORAGE_KEY is set on the Worker to encrypt saved WebDAV passwords. */
  storageEncryption?: boolean;
  note?: string;
  onGoSignIn?: () => void;
  onAuthed: (me: Me) => void;
}

/**
 * Sign in; or, on a fresh install, create the first account (the admin);
 * or create an account from an admin's registration link.
 */
export function AuthScreen({ mode, adminEmail, recovery, storageEncryption, openSignup, note, onGoSignIn, onAuthed }: Props) {
  const [recovering, setRecovering] = useState(false);
  const [joining, setJoining] = useState(false);
  const [secret, setSecret] = useState('');
  const [email, setEmail] = useState('');
  const [lockedEmail, setLockedEmail] = useState(false);
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [joins, setJoins] = useState('');
  const [linkState, setLinkState] = useState<'loading' | 'ok' | string>(mode.kind === 'register' ? 'loading' : 'ok');
  const creating = mode.kind === 'setup' || mode.kind === 'register' || joining;
  const token = mode.kind === 'register' ? mode.token : undefined;
  const setupNeedsSecret = mode.kind === 'setup' && Boolean(recovery);

  useEffect(() => {
    setError('');
  }, [mode.kind]);

  useEffect(() => {
    if (!token) return;
    api.registration(token).then(
      (info) => {
        if (info.email) (setEmail(info.email), setLockedEmail(true));
        setJoins([info.workspace && `You'll join the workspace “${info.workspace}”`, info.storage && `with the shared storage “${info.storage}” ready to use`].filter(Boolean).join(' '));
        setLinkState('ok');
      },
      (e) => setLinkState(errorText(e))
    );
  }, [token]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      onAuthed(
        recovering
          ? await api.recover(secret, email, password)
          : creating
            ? await api.signup(email, name, password, token, setupNeedsSecret ? secret : undefined)
            : await api.login(email, password)
      );
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  if (mode.kind === 'admin-closed') {
    return (
      <div className="auth">
        <Paper withBorder radius="lg" p={{ base: 'md', sm: 'xl' }} w={420} maw="100%" shadow="sm">
          <Stack gap="sm" align="center">
            <IconLock size={34} stroke={1.5} />
            <Badge color="gray" variant="light">
              Closed
            </Badge>
            <Title order={3} ta="center">
              Admin setup is closed
            </Title>
            <Text size="sm" c="dimmed" ta="center">
              An administrator account has already been registered on this Cloud Doc instance. Public admin registration is permanently closed.
            </Text>
            <Text size="xs" c="dimmed" ta="center">
              {openSignup
                ? 'Need an account? Ask an admin for a registration link, or create a playground account from the sign-in page.'
                : 'Need an account? Ask an admin for a registration link.'}
            </Text>
            <Button fullWidth mt="xs" onClick={onGoSignIn}>
              Go to Sign in
            </Button>
          </Stack>
        </Paper>
      </div>
    );
  }

  const formFields = (
    <form onSubmit={submit}>
      <Stack gap="sm">
        {(recovering || setupNeedsSecret) && (
          <PasswordInput
            label="Recovery secret"
            description={setupNeedsSecret ? 'Required because RECOVERY_SECRET is configured on this Worker' : undefined}
            autoComplete="off"
            value={secret}
            onChange={(e) => setSecret(e.currentTarget.value)}
            required
          />
        )}
        <TextInput
          label={recovering ? 'Admin email (if there is more than one admin)' : 'Email'}
          type="email"
          autoComplete="email"
          value={email}
          readOnly={lockedEmail}
          variant={lockedEmail ? 'filled' : 'default'}
          onChange={(e) => setEmail(e.currentTarget.value)}
          required={!recovering}
        />
        {creating && <TextInput label="Name" autoComplete="name" value={name} onChange={(e) => setName(e.currentTarget.value)} required />}
        <PasswordInput
          label={recovering ? 'New password' : 'Password'}
          autoComplete={creating || recovering ? 'new-password' : 'current-password'}
          description={creating || recovering ? 'At least 8 characters' : undefined}
          value={password}
          onChange={(e) => setPassword(e.currentTarget.value)}
          required
        />
        {error && (
          <Text size="sm" c="red">
            {error}
          </Text>
        )}
        <Button type="submit" loading={busy} fullWidth mt="xs">
          {recovering ? 'Reset password and sign in' : creating ? 'Create account' : 'Sign in'}
        </Button>
        {mode.kind === 'setup' && error && onGoSignIn && (
          <Text size="xs" ta="center">
            <Anchor component="button" type="button" onClick={onGoSignIn}>
              Refresh status / Go to Sign in
            </Anchor>
          </Text>
        )}
        {mode.kind === 'signin' && joining && (
          <Text size="sm" ta="center">
            <Anchor component="button" type="button" onClick={() => setJoining(false)}>
              Back to sign in
            </Anchor>
          </Text>
        )}
        {mode.kind === 'signin' && !recovering && !joining && (
          <Stack gap={2}>
            <Text size="sm" c="dimmed" ta="center">
              {openSignup ? (
                <>
                  New here?{' '}
                  <Anchor component="button" type="button" onClick={() => setJoining(true)}>
                    Create an account
                  </Anchor>{' '}
                  to try the playground.
                </>
              ) : (
                'New here? Ask an admin for a registration link.'
              )}
            </Text>
            <Text size="sm" c="dimmed" ta="center">
              Forgot your password?{' '}
              {adminEmail ? (
                <>
                  Email the admin at{' '}
                  <Anchor href={`mailto:${adminEmail}?subject=${encodeURIComponent('Cloud Doc: please reset my password')}`}>{adminEmail}</Anchor>.
                </>
              ) : (
                'Ask the admin to reset it.'
              )}
            </Text>
            {recovery && (
              <Text size="sm" ta="center">
                <Anchor component="button" type="button" onClick={() => setRecovering(true)}>
                  I am the admin: use recovery mode
                </Anchor>
              </Text>
            )}
          </Stack>
        )}
        {recovering && (
          <Text size="sm" ta="center">
            <Anchor component="button" type="button" onClick={() => setRecovering(false)}>
              Back to sign in
            </Anchor>
          </Text>
        )}
      </Stack>
    </form>
  );

  if (mode.kind === 'setup') {
    return (
      <div className="auth">
        <Paper withBorder radius="lg" p={{ base: 'md', sm: 'xl' }} w={760} maw="100%" shadow="sm">
          <div className="auth-setup-grid">
            <Stack gap="md">
              <Group gap="xs">
                <IconFileText size={30} stroke={1.5} />
                <Badge color="teal" variant="light">
                  Initialized
                </Badge>
              </Group>
              <div>
                <Title order={3}>Set up Cloud Doc</Title>
                <Text size="sm" c="dimmed" mt={4}>
                  Your instance is initialized and ready. Create the first admin account to claim this deployment and close this setup page.
                </Text>
              </div>
              <Divider />
              <Stack gap="xs">
                <Text size="xs" fw={600} tt="uppercase" c="dimmed">
                  Initialization checks
                </Text>
                <Paper withBorder radius="md" p="xs">
                  <Group justify="space-between" wrap="nowrap" gap="xs">
                    <Group gap="xs" wrap="nowrap" style={{ minWidth: 0 }}>
                      <IconCheck size={16} style={{ flex: 'none' }} color="var(--mantine-color-teal-6)" />
                      <Text size="xs" fw={500}>
                        Database & schema
                      </Text>
                    </Group>
                    <Badge size="xs" color="teal" variant="light" style={{ flex: 'none' }}>
                      Ready
                    </Badge>
                  </Group>
                  <Text size="xs" c="dimmed" mt={4}>
                    D1 migrations are applied and awaiting the initial administrator.
                  </Text>
                </Paper>
                <Paper withBorder radius="md" p="xs">
                  <Group justify="space-between" wrap="nowrap" gap="xs">
                    <Group gap="xs" wrap="nowrap" style={{ minWidth: 0 }}>
                      <IconDatabase size={16} style={{ flex: 'none' }} />
                      <Text size="xs" fw={500}>
                        Storage key (STORAGE_KEY)
                      </Text>
                    </Group>
                    <Badge size="xs" color={storageEncryption ? 'teal' : 'gray'} variant="light" style={{ flex: 'none' }}>
                      {storageEncryption ? 'Configured' : 'Not set'}
                    </Badge>
                  </Group>
                  <Text size="xs" c="dimmed" mt={4}>
                    {storageEncryption
                      ? 'WebDAV passwords saved in D1 will be encrypted with AES-256-GCM.'
                      : 'Optional locally; recommended before saving WebDAV passwords in production.'}
                  </Text>
                </Paper>
                <Paper withBorder radius="md" p="xs">
                  <Group justify="space-between" wrap="nowrap" gap="xs">
                    <Group gap="xs" wrap="nowrap" style={{ minWidth: 0 }}>
                      <IconKey size={16} style={{ flex: 'none' }} />
                      <Text size="xs" fw={500}>
                        Recovery secret (RECOVERY_SECRET)
                      </Text>
                    </Group>
                    <Badge size="xs" color={recovery ? 'teal' : 'yellow'} variant="light" style={{ flex: 'none' }}>
                      {recovery ? 'Configured' : 'Optional'}
                    </Badge>
                  </Group>
                  <Text size="xs" c="dimmed" mt={4}>
                    {recovery
                      ? '16+ character secret is set. Entering RECOVERY_SECRET is required to register the admin and enables password recovery from Sign in.'
                      : 'Optional, worth doing once: set a 16+ character RECOVERY_SECRET in the Cloudflare dashboard (see README.md) to guard setup and recover a forgotten admin password.'}
                  </Text>
                </Paper>
              </Stack>
              <Group gap="xs" align="flex-start" wrap="nowrap">
                <IconShieldCheck size={16} style={{ flex: 'none', marginTop: 2 }} />
                <Text size="xs" c="dimmed">
                  Once the admin account is created, /admin-register closes permanently and new users will require an admin registration link.
                </Text>
              </Group>
            </Stack>
            <Stack gap="xs">
              <div>
                <Text fw={600} size="sm">
                  Register admin account
                </Text>
                <Text size="xs" c="dimmed">
                  Next: connect a WebDAV drive and create your first workspace.
                </Text>
              </div>
              {formFields}
            </Stack>
          </div>
        </Paper>
      </div>
    );
  }

  const heading = recovering ? 'Admin recovery' : joining ? 'Join the playground' : mode.kind === 'register' ? 'Create your account' : 'Sign in';

  return (
    <div className="auth">
      <Paper withBorder radius="lg" p={{ base: 'md', sm: 'xl' }} w={400} maw="100%" shadow="sm">
        <Stack gap={4} mb="lg" align="center">
          <IconFileText size={36} stroke={1.4} />
          <Title order={3}>{heading}</Title>
          {recovering && (
            <Text size="sm" c="dimmed" ta="center">
              Enter the recovery secret set for this Worker in the Cloudflare dashboard, and choose a new password for the admin account.
            </Text>
          )}
          {joins && (
            <Text size="sm" c="dimmed" ta="center">
              {joins}.
            </Text>
          )}
          {note && (
            <Text size="sm" c="dimmed" ta="center">
              {note}
            </Text>
          )}
        </Stack>
        {linkState === 'loading' ? (
          <Loader size="sm" mx="auto" display="block" />
        ) : linkState !== 'ok' ? (
          <Alert color="red" variant="light" title="Can't use this link">
            {linkState}. Ask your admin for a new one.
          </Alert>
        ) : (
          formFields
        )}
      </Paper>
    </div>
  );
}
