import { ActionIcon, Anchor, Button, FileButton, Group, Stack, Text, TextInput, Tooltip } from '@mantine/core';
import { IconCloudDownload, IconDownload, IconFile, IconFiles, IconFileTypePdf, IconMovie, IconMusic, IconPhoto, IconRowInsertBottom, IconTrash, IconUpload, IconWorld, IconX } from '@tabler/icons-react';
import { useCallback, useEffect, useState } from 'react';
import { api, atLeast, type FileInfo, type Role, type User } from './api';
import { downloadHrefFor } from './blocks';
import type { Editor } from './Editor';
import { startBackgroundTask } from './tasks';
import { blockTypeFor, deleteFileAsking, errorText, formatBytes, timeAgo } from './util';

interface Props {
  pageId: string;
  role: Role;
  me: User | null;
  editor: Editor | null;
  /** Bumped when the page's room reports a file change. */
  refreshKey: number;
  onError: (message: string) => void;
}

const ICON = { image: IconPhoto, video: IconMovie, audio: IconMusic, pdf: IconFileTypePdf, html: IconWorld, file: IconFile };

/** Adds a block showing the file at the end of the page. */
export function insertFile(editor: Editor, f: FileInfo, pageId: string, commentable = false): void {
  const last = editor.document[editor.document.length - 1];
  const block = { type: blockTypeFor(f.mime), props: { url: f.url, name: f.name, ...(blockTypeFor(f.mime) === 'pdf' ? { pageId, commentable } : {}) } } as const;
  if (last) editor.insertBlocks([block as any], last, 'after');
  else editor.replaceBlocks(editor.document, [block as any]);
}

/** Uploads files to a page and adds each to the document, showing progress in the sidebar. */
export async function uploadInto(pageId: string, editor: Editor | null, files: File[], onError: (m: string) => void, commentable = false) {
  if (!files.length) return;
  const label = files.length === 1 ? `Uploading ${files[0]!.name}` : `Uploading ${files.length} files`;
  await startBackgroundTask(
    label,
    async ({ update }) => {
      let done = 0;
      for (const file of files) {
        update({ detail: file.name, progress: Math.round((done / files.length) * 100) });
        try {
          const f = await api.upload(pageId, file);
          if (editor) insertFile(editor, f, pageId, commentable);
        } catch (e) {
          onError(`${file.name}: ${errorText(e)}`);
        }
        done++;
      }
      return `Uploaded ${done} file${done === 1 ? '' : 's'}`;
    },
    { detail: files[0]?.name ?? 'Uploading…', progress: 0 }
  ).catch(() => undefined);
}

/** The files this page uses: upload more, put one in the page, remove. All the workspace's files are in its Files list. */
export function FilesPanel({ pageId, role, me, editor, refreshKey, onError }: Props) {
  const [files, setFiles] = useState<FileInfo[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [remoteOpen, setRemoteOpen] = useState(false);
  const [remoteUrl, setRemoteUrl] = useState('');
  const [remoteBusy, setRemoteBusy] = useState(false);
  const canEdit = atLeast(role, 'editor');
  const canComment = atLeast(role, 'commenter');

  const load = useCallback(() => api.files(pageId).then(setFiles, (e) => onError(errorText(e))), [pageId, onError]);
  useEffect(() => {
    load();
  }, [load, refreshKey]);

  const fetchRemote = async () => {
    const clean = remoteUrl.trim();
    if (!clean || remoteBusy) return;
    setRemoteBusy(true);
    try {
      const f = await startBackgroundTask(
        'Downloading remote file',
        async ({ update }) => {
          update({ detail: clean, progress: 35 });
          const downloaded = await api.downloadRemoteFile(pageId, clean);
          update({ detail: `Saved ${downloaded.name}`, progress: 100 });
          return downloaded;
        },
        { detail: clean, progress: 15 }
      );
      if (editor) insertFile(editor, f, pageId, canComment);
      setRemoteUrl('');
      setRemoteOpen(false);
      load();
    } catch (e) {
      onError(errorText(e));
    } finally {
      setRemoteBusy(false);
    }
  };

  return (
    <Stack gap="xs">
      <Group gap="xs" wrap="wrap">
        {canEdit && (
          <FileButton
            multiple
            onChange={async (list) => {
              setBusy(true);
              await uploadInto(pageId, editor, list, onError, canComment);
              setBusy(false);
              load();
            }}
          >
            {(props) => (
              <Button {...props} size="xs" variant="light" leftSection={<IconUpload size={15} />} loading={busy}>
                Upload files
              </Button>
            )}
          </FileButton>
        )}
        {canEdit && (
          <Button size="xs" variant={remoteOpen ? 'light' : 'default'} leftSection={<IconCloudDownload size={15} />} onClick={() => setRemoteOpen((v) => !v)}>
            From URL
          </Button>
        )}
        <Button size="xs" variant="default" leftSection={<IconFiles size={15} />} onClick={() => window.dispatchEvent(new CustomEvent('cloud-doc-open-workspace-files'))}>
          All files of the workspace…
        </Button>
      </Group>
      {canEdit && remoteOpen && (
        <Group gap={6} wrap="nowrap">
          <TextInput
            size="xs"
            style={{ flex: 1 }}
            placeholder="https://example.com/file.pdf or image"
            aria-label="Remote file URL"
            value={remoteUrl}
            onChange={(e) => setRemoteUrl(e.currentTarget.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void fetchRemote();
              }
            }}
          />
          <Button size="xs" loading={remoteBusy} disabled={!remoteUrl.trim()} onClick={fetchRemote}>
            Save
          </Button>
          <ActionIcon size="md" variant="default" aria-label="Close URL input" onClick={() => setRemoteOpen(false)}>
            <IconX size={16} />
          </ActionIcon>
        </Group>
      )}
      {files?.length === 0 && (
        <div className="panel-empty">
          <IconFiles size={20} stroke={1.5} color="var(--muted)" />
          <Text size="sm" fw={500}>No files on this page yet</Text>
          <Text size="xs" c="dimmed">
            {canEdit ? 'Upload here, drop files into the page, or type / to embed Image, Video or PDF.' : 'Files attached to this page will appear here.'}
          </Text>
        </div>
      )}
      {files?.map((f) => {
        const blockType = blockTypeFor(f.mime);
        const renderable = blockType === 'image' || blockType === 'pdf';
        const Icon = ICON[blockType];
        const hrefUrl = renderable ? f.url : downloadHrefFor(f.url);
        return (
          <Group key={f.id} gap="sm" wrap="nowrap" className="file-row">
            <div className="file-icon-box">
              <Icon size={18} stroke={1.6} />
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <Anchor href={hrefUrl} target={renderable ? '_blank' : undefined} download={renderable ? undefined : f.name} size="sm" fw={500} truncate="end" display="block">
                {f.name}
              </Anchor>
              <Text size="xs" c="dimmed">
                {formatBytes(f.size)} · {timeAgo(f.created_at)}
              </Text>
            </div>
            <Tooltip label={renderable ? 'Download file' : 'Download'}>
              <ActionIcon component="a" href={downloadHrefFor(f.url)} download={f.name} variant="default" aria-label={`Download ${f.name}`}>
                <IconDownload size={16} />
              </ActionIcon>
            </Tooltip>
            {canEdit && editor && (
              <Tooltip label="Add to the page">
                <ActionIcon variant="default" onClick={() => insertFile(editor, f, pageId, canComment)} aria-label={`Add ${f.name} to the page`}>
                  <IconRowInsertBottom size={16} />
                </ActionIcon>
              </Tooltip>
            )}
            {canEdit && (f.owner_id === me?.id || atLeast(role, 'admin')) && (
              <Tooltip label="Delete file">
                <ActionIcon
                  variant="light"
                  color="red"
                  aria-label={`Delete ${f.name}`}
                  onClick={async () => {
                    if (await deleteFileAsking(f, onError)) load();
                  }}
                >
                  <IconTrash size={16} />
                </ActionIcon>
              </Tooltip>
            )}
          </Group>
        );
      })}
    </Stack>
  );
}
