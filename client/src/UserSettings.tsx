import { Alert, Avatar, Button, Divider, Group, Loader, Modal, PasswordInput, Select, Stack, Tabs, Text, TextInput } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { IconDatabase, IconKey, IconTrash, IconUpload, IconUser } from '@tabler/icons-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type Settings, type Workspace } from './api';
import { StoragePanel } from './StoragePanel';
import { colorFor, errorText, getBrowserDefaultWorkspace, setBrowserDefaultWorkspace } from './util';

interface Props {
  opened: boolean;
  tab?: 'profile' | 'storage';
  workspaces?: Workspace[];
  onClose: () => void;
  onChanged: () => void;
  onError: (message: string) => void;
}

/** The signed-in user's own settings: profile, password, storages. */
export function UserSettings({ opened, tab = 'profile', workspaces = [], onClose, onChanged, onError }: Props) {
  const phone = useMediaQuery('(max-width: 48em)');
  const [settings, setSettings] = useState<Settings | null>(null);
  const [active, setActive] = useState<string | null>(tab);
  useEffect(() => setActive(tab), [tab, opened]);

  const load = useCallback(() => api.settings().then(setSettings, (e) => onError(errorText(e))), [onError]);
  useEffect(() => {
    if (opened) load();
  }, [opened, load]);

  return (
    <Modal opened={opened} onClose={onClose} title="Settings" size="lg" fullScreen={phone}>
      {!settings ? (
        <Loader size="sm" />
      ) : (
        <Tabs value={active} onChange={setActive} keepMounted={false}>
          <Tabs.List mb="md" className="admin-tabs-list">
            <Tabs.Tab value="profile" leftSection={<IconUser size={16} />}>
              Profile
            </Tabs.Tab>
            <Tabs.Tab value="mcp" leftSection={<IconKey size={16} />}>
              MCP access
            </Tabs.Tab>
            <Tabs.Tab value="storage" leftSection={<IconDatabase size={16} />}>
              Storage
            </Tabs.Tab>
          </Tabs.List>
          <Tabs.Panel value="profile">
            <Profile settings={settings} workspaces={workspaces} onSaved={() => (load(), onChanged())} onError={onError} />
          </Tabs.Panel>
          <Tabs.Panel value="mcp">
            <McpAccess onError={onError} />
          </Tabs.Panel>
          <Tabs.Panel value="storage">
            <StoragePanel settings={settings} onChanged={() => (load(), onChanged())} onError={onError} onStartBackground={onClose} />
          </Tabs.Panel>
        </Tabs>
      )}
    </Modal>
  );
}

const MAX_AVATAR_BYTES = 128 * 1024;
const AVATAR_SIZE = 160;

/** Reads an uploaded avatar image, center-crops & scales it to fit cleanly within 128 KB. */
async function readAvatarDataUrl(file: File): Promise<string> {
  if (!/^image\/(png|jpeg|webp|gif)$/.test(file.type)) {
    throw new Error('Choose a PNG, JPEG, WebP, or GIF image');
  }
  const asDataUrl = () =>
    new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => (typeof reader.result === 'string' ? resolve(reader.result) : reject(new Error('Could not read file')));
      reader.onerror = () => reject(new Error('Could not read file'));
      reader.readAsDataURL(file);
    });
  if (file.type === 'image/gif' && file.size <= MAX_AVATAR_BYTES) return asDataUrl();
  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode image'));
      el.src = objectUrl;
    });
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) throw new Error('Invalid image dimensions');
    const canvas = document.createElement('canvas');
    canvas.width = AVATAR_SIZE;
    canvas.height = AVATAR_SIZE;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      if (file.size <= MAX_AVATAR_BYTES) return asDataUrl();
      throw new Error('Image resizing is unavailable in this browser');
    }
    const side = Math.min(w, h);
    ctx.drawImage(img, (w - side) / 2, (h - side) / 2, side, side, 0, 0, AVATAR_SIZE, AVATAR_SIZE);
    const candidates = [
      canvas.toDataURL('image/webp', 0.88),
      canvas.toDataURL('image/png'),
      canvas.toDataURL('image/jpeg', 0.86),
      canvas.toDataURL('image/jpeg', 0.7),
    ];
    for (const url of candidates) {
      const b64 = url.split(',')[1] ?? '';
      if (Math.ceil((b64.length * 3) / 4) <= MAX_AVATAR_BYTES && /^data:image\/(png|jpeg|webp);base64,/.test(url)) {
        return url;
      }
    }
    throw new Error('Image is still too large after resizing; choose a simpler image');
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function Profile({ settings, workspaces, onSaved, onError }: { settings: Settings; workspaces: Workspace[]; onSaved: () => void; onError: (m: string) => void }) {
  const [name, setName] = useState(settings.user.name);
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [done, setDone] = useState('');
  const [avatarBusy, setAvatarBusy] = useState(false);
  const [defaultWid, setDefaultWid] = useState(() => getBrowserDefaultWorkspace());
  const fileRef = useRef<HTMLInputElement>(null);
  const save = async (patch: Parameters<typeof api.updateProfile>[0], message: string) => {
    try {
      await api.updateProfile(patch);
      setDone(message);
      onSaved();
    } catch (e) {
      onError(errorText(e));
    }
  };
  const uploadAvatar = async (file: File | undefined) => {
    if (!file) return;
    setAvatarBusy(true);
    try {
      const avatar = await readAvatarDataUrl(file);
      await save({ avatar }, 'Avatar updated');
    } catch (e) {
      onError(errorText(e));
    } finally {
      setAvatarBusy(false);
    }
  };
  return (
    <Stack>
      <Group gap="md" align="center">
        <Avatar src={settings.user.avatar || null} size={56} radius="xl" color={colorFor(settings.user.id)} variant="filled">
          {settings.user.name.slice(0, 1).toUpperCase()}
        </Avatar>
        <div style={{ flex: 1, minWidth: 0 }}>
          <Text size="sm" fw={500}>Profile picture</Text>
          <Text size="xs" c="dimmed" mb={6}>PNG, JPEG, WebP, or GIF. Cropped to a square.</Text>
          <Group gap="xs">
            <input
              ref={fileRef}
              type="file"
              accept="image/png,image/jpeg,image/webp,image/gif"
              style={{ display: 'none' }}
              onChange={(e) => {
                const f = e.currentTarget.files?.[0];
                e.currentTarget.value = '';
                void uploadAvatar(f);
              }}
            />
            <Button
              size="xs"
              variant="light"
              leftSection={<IconUpload size={14} />}
              loading={avatarBusy}
              onClick={() => fileRef.current?.click()}
            >
              {settings.user.avatar ? 'Change photo' : 'Upload photo'}
            </Button>
            {settings.user.avatar && (
              <Button
                size="xs"
                variant="light"
                color="red"
                leftSection={<IconTrash size={14} />}
                disabled={avatarBusy}
                onClick={() => save({ avatar: '' }, 'Avatar removed')}
              >
                Remove
              </Button>
            )}
          </Group>
        </div>
      </Group>
      <TextInput label="Email" value={settings.user.email} readOnly variant="filled" />
      <Group align="flex-end" wrap="nowrap">
        <TextInput label="Name" value={name} onChange={(e) => setName(e.currentTarget.value)} style={{ flex: 1 }} />
        <Button onClick={() => save({ name: name.trim() }, 'Name saved')} disabled={!name.trim() || name === settings.user.name}>
          Save
        </Button>
      </Group>
      {workspaces.length > 0 && (
        <Select
          label="Default workspace (this browser)"
          description="Opened automatically when visiting Cloud Doc in this browser."
          data={[
            { value: '', label: 'First workspace (auto)' },
            ...workspaces.map((w) => ({ value: w.id, label: w.displayName || w.name })),
          ]}
          value={workspaces.some((w) => w.id === defaultWid) ? defaultWid : ''}
          onChange={(val) => {
            const nextWid = val ?? '';
            setDefaultWid(nextWid);
            setBrowserDefaultWorkspace(nextWid);
            setDone('Default workspace saved in this browser');
          }}
        />
      )}
      <Divider label="Change password" labelPosition="left" />
      <form
        onSubmit={(e) => {
          e.preventDefault();
          save({ currentPassword: current, newPassword: next }, 'Password changed').then(() => (setCurrent(''), setNext('')));
        }}
      >
        <Stack gap="xs">
          <PasswordInput label="Current password" value={current} onChange={(e) => setCurrent(e.currentTarget.value)} autoComplete="current-password" />
          <PasswordInput
            label="New password"
            description="At least 8 characters"
            value={next}
            onChange={(e) => setNext(e.currentTarget.value)}
            autoComplete="new-password"
          />
          <Button type="submit" variant="light" disabled={!current || next.length < 8} style={{ alignSelf: 'flex-start' }}>
            Change password
          </Button>
        </Stack>
      </form>
      {done && (
        <Text size="sm" c="teal">
          {done}
        </Text>
      )}
    </Stack>
  );
}

function McpAccess({ onError }: { onError: (message: string) => void }) {
  const [tokens, setTokens] = useState<Awaited<ReturnType<typeof api.mcpTokens>>>([]);
  const [name, setName] = useState('');
  const [createdToken, setCreatedToken] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setTokens(await api.mcpTokens());
    } catch (error) {
      onError(errorText(error));
    } finally {
      setLoading(false);
    }
  }, [onError]);
  useEffect(() => { void load(); }, [load]);

  const create = async () => {
    setBusy(true);
    try {
      const token = await api.createMcpToken(name.trim());
      setCreatedToken(token.token);
      setName('');
      await load();
    } catch (error) {
      onError(errorText(error));
    } finally {
      setBusy(false);
    }
  };
  const revoke = async (id: string) => {
    setBusy(true);
    try {
      await api.revokeMcpToken(id);
      if (tokens.length === 1) setCreatedToken('');
      await load();
    } catch (error) {
      onError(errorText(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Stack>
      <Text size="sm" c="dimmed">
        Connect an MCP-compatible AI client to search, read, and make changes in the workspaces you can access. MCP tools follow your existing Cloud Doc permissions.
      </Text>
      <TextInput label="MCP endpoint" value={`${window.location.origin}/mcp`} readOnly />
      {createdToken && (
        <Alert color="yellow" title="Copy this token now">
          <Stack gap="xs">
            <Text size="sm">It is shown only once. Anyone with this token can read or change content allowed by your Cloud Doc permissions.</Text>
            <TextInput aria-label="New MCP bearer token" value={createdToken} readOnly />
          </Stack>
        </Alert>
      )}
      <Group align="flex-end">
        <TextInput
          label="Token name"
          placeholder="e.g. Claude Desktop"
          value={name}
          onChange={(event) => setName(event.currentTarget.value)}
          style={{ flex: 1 }}
          maxLength={80}
        />
        <Button onClick={() => void create()} disabled={!name.trim() || busy} loading={busy}>Create token</Button>
      </Group>
      <Divider label="Active tokens" labelPosition="left" />
      {loading ? <Loader size="sm" /> : tokens.length === 0 ? (
        <Text size="sm" c="dimmed">No MCP tokens yet.</Text>
      ) : tokens.map((token) => (
        <Group key={token.id} justify="space-between" wrap="nowrap">
          <div style={{ flex: 1, minWidth: 0 }}>
            <Text size="sm" fw={500} truncate="end">{token.name}</Text>
            <Text size="xs" c="dimmed">
              Created {new Date(token.created_at).toLocaleString()}
              {token.last_used_at ? ` · Last used ${new Date(token.last_used_at).toLocaleString()}` : ' · Not used yet'}
            </Text>
          </div>
          <Button size="xs" color="red" variant="light" disabled={busy} onClick={() => void revoke(token.id)}>Revoke</Button>
        </Group>
      ))}
    </Stack>
  );
}
