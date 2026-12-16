import { BlockNoteSchema, createCodeBlockSpec, defaultBlockSpecs, defaultInlineContentSpecs } from '@blocknote/core';
import { createReactBlockSpec, createReactInlineContentSpec, ResizableFileBlockWrapper } from '@blocknote/react';
import { IconFileTypePdf, IconPhoto, IconWorld } from '@tabler/icons-react';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { CODE_LANGUAGES, resolveCodeLanguage } from '../client/src/codeHighlight';
import { createBookmarkBlockSpec } from '../client/src/bookmarkCard';
import { api, openViewerTab } from '../extension/api.js';

export interface ExtensionEditorContextValue {
  pageId: string;
  workspaceId: string;
  projectId: string;
  canEdit: boolean;
}

export const ExtensionEditorContext = createContext<ExtensionEditorContextValue>({
  pageId: '',
  workspaceId: '',
  projectId: '',
  canEdit: false,
});

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch] ?? ch));
}

function PdfBlockView(props: { url: string; name: string; caption?: string; pageId?: string }) {
  const ctx = useContext(ExtensionEditorContext);
  const { url, name, caption, pageId } = props;
  return (
    <div className="ext-pdf-card" contentEditable={false}>
      <div className="ext-pdf-card-left">
        <IconFileTypePdf size={22} />
        <div className="ext-pdf-card-meta">
          <div className="ext-pdf-card-name">{name || 'Embedded PDF'}</div>
          {caption ? <div className="ext-pdf-card-cap">{caption}</div> : null}
        </div>
      </div>
      {url ? (
        <button
          type="button"
          className="ext-btn ext-btn-secondary ext-btn-xs"
          onClick={() => {
            void openViewerTab({
              url,
              name: name || 'document.pdf',
              workspaceId: ctx.workspaceId,
              projectId: ctx.projectId,
              pageId: pageId || ctx.pageId,
            });
          }}
        >
          Open in Viewer
        </button>
      ) : null}
    </div>
  );
}

function HtmlBlockView(props: { url: string; name: string; caption?: string; sourceUrl?: string; keywords?: string; pageId?: string }) {
  const ctx = useContext(ExtensionEditorContext);
  const { url, name, caption, sourceUrl, keywords, pageId } = props;
  const kwList = keywords ? keywords.split(/[,\s]+/).map((k) => k.replace(/^#+/, '').trim()).filter(Boolean) : [];
  return (
    <div className="ext-pdf-card" contentEditable={false}>
      <div className="ext-pdf-card-left">
        <IconWorld size={22} />
        <div className="ext-pdf-card-meta">
          <div className="ext-pdf-card-name">{name || 'Saved HTML Page'}</div>
          {(caption || sourceUrl) ? <div className="ext-pdf-card-cap">{caption || sourceUrl}</div> : null}
          {kwList.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, marginTop: 4 }}>
              {kwList.map((kw) => (
                <button
                  key={kw}
                  type="button"
                  className="ext-btn ext-btn-secondary ext-btn-xs"
                  onClick={() => {
                    if (window.parent && window.parent !== window) {
                      window.parent.postMessage({ type: 'filter-keyword', keyword: kw }, window.location.origin);
                    } else {
                      void openViewerTab({ tab: 'clips', keyword: kw, workspaceId: ctx.workspaceId });
                    }
                  }}
                >
                  #{kw}
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
      {url ? (
        <button
          type="button"
          className="ext-btn ext-btn-secondary ext-btn-xs"
          onClick={() => {
            void openViewerTab({
              kind: 'html',
              url,
              name: name || 'page.html',
              ...(sourceUrl ? { sourceUrl } : {}),
              workspaceId: ctx.workspaceId,
              projectId: ctx.projectId,
              pageId: pageId || ctx.pageId,
            });
          }}
        >
          View HTML
        </button>
      ) : null}
    </div>
  );
}

export const htmlBlock = createReactBlockSpec(
  {
    type: 'html',
    propSchema: {
      name: { default: '' as const },
      url: { default: '' as const },
      caption: { default: '' as const },
      sourceUrl: { default: '' as const },
      keywords: { default: '' as const },
      showPreview: { default: true },
      previewWidth: { default: undefined, type: 'number' },
      pageId: { default: '' as const },
    },
    content: 'none',
    meta: { fileBlockAccept: ['text/html'] },
  },
  {
    render: (props) => (
      <ResizableFileBlockWrapper {...(props as any)} buttonIcon={<IconWorld size={24} />}>
        <HtmlBlockView
          url={props.block.props.url}
          name={props.block.props.name}
          caption={props.block.props.caption}
          sourceUrl={props.block.props.sourceUrl}
          keywords={props.block.props.keywords}
          pageId={props.block.props.pageId}
        />
      </ResizableFileBlockWrapper>
    ),
  },
);

export const pdfBlock = createReactBlockSpec(
  {
    type: 'pdf',
    propSchema: {
      name: { default: '' as const },
      url: { default: '' as const },
      caption: { default: '' as const },
      showPreview: { default: true },
      previewWidth: { default: undefined, type: 'number' },
      pageId: { default: '' as const },
      commentable: { default: false },
    },
    content: 'none',
    meta: { fileBlockAccept: ['application/pdf'] },
  },
  {
    render: (props) => (
      <ResizableFileBlockWrapper {...(props as any)} buttonIcon={<IconFileTypePdf size={24} />}>
        <PdfBlockView
          url={props.block.props.url}
          name={props.block.props.name}
          caption={props.block.props.caption}
          pageId={props.block.props.pageId}
        />
      </ResizableFileBlockWrapper>
    ),
  },
);

export const latexBlock = createReactBlockSpec(
  {
    type: 'latex',
    propSchema: { source: { default: '' as const } },
    content: 'none',
  },
  {
    render: ({ block, editor }) => {
      const source = block.props.source;
      let html = '';
      try {
        html = katex.renderToString(source || '\\text{LaTeX block}', {
          displayMode: true,
          throwOnError: false,
          maxExpand: 1000,
          maxSize: 500,
        });
      } catch {
        html = `<code>${escapeHtml(source)}</code>`;
      }
      return (
        <div className="ext-latex-block" contentEditable={false}>
          {editor.isEditable ? (
            <textarea
              className="ext-latex-source"
              aria-label="LaTeX formula"
              rows={2}
              value={source}
              placeholder="Write LaTeX formula (e.g. E = mc^2)…"
              onMouseDown={(e) => e.stopPropagation()}
              onChange={(e) => editor.updateBlock(block.id, { props: { source: e.currentTarget.value } })}
            />
          ) : null}
          <div className="ext-latex-preview" dangerouslySetInnerHTML={{ __html: html }} />
        </div>
      );
    },
  },
);

export const latexInline = createReactInlineContentSpec(
  {
    type: 'latex-inline',
    propSchema: { source: { default: '' as const } },
    content: 'none',
  },
  {
    render: ({ inlineContent, updateInlineContent, editor }) => {
      const source = inlineContent.props.source;
      const inputRef = useRef<HTMLInputElement>(null);
      let html = '';
      try {
        html = katex.renderToString(source || '\\text{LaTeX}', {
          displayMode: false,
          throwOnError: false,
          maxExpand: 1000,
          maxSize: 500,
        });
      } catch {
        html = `<code>${escapeHtml(source)}</code>`;
      }
      return (
        <span className="latex-inline">
          {editor.isEditable ? (
            <input
              ref={inputRef}
              aria-label="Inline LaTeX source"
              value={source}
              placeholder="LaTeX"
              onMouseDown={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                e.stopPropagation();
                if (e.key === 'Enter' || e.key === 'Escape') {
                  e.preventDefault();
                  editor.focus();
                }
              }}
              onChange={(e) => updateInlineContent({ type: 'latex-inline', props: { source: e.currentTarget.value } })}
            />
          ) : null}
          <span dangerouslySetInnerHTML={{ __html: html }} />
        </span>
      );
    },
  },
);

const inlineBlobCache = new Map<string, string>();

function InlineImageView({
  inlineContent,
  updateInlineContent,
  editor,
}: {
  inlineContent: { props: { url: string; name: string; width: number } };
  updateInlineContent: (update: { type: 'inline-image'; props: { url: string; name: string; width: number } }) => void;
  editor: { isEditable: boolean; focus: () => void };
}) {
  const ctx = useContext(ExtensionEditorContext);
  const { url, name, width } = inlineContent.props;
  const [resolvedSrc, setResolvedSrc] = useState(url);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let active = true;
    if (!url || !url.startsWith('/api/files/')) {
      setResolvedSrc(url);
      return;
    }
    const cached = inlineBlobCache.get(url);
    if (cached) {
      setResolvedSrc(cached);
      return;
    }
    api.fetchFileBytes(url).then((bytes) => {
      if (!active) return;
      const blobUrl = URL.createObjectURL(new Blob([bytes.slice()]));
      inlineBlobCache.set(url, blobUrl);
      setResolvedSrc(blobUrl);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [url]);

  if (!url) {
    if (!editor.isEditable) return null;
    return (
      <span className="inline-image-picker" contentEditable={false} onMouseDown={(e) => e.stopPropagation()}>
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          style={{ display: 'none' }}
          onChange={(e) => {
            const file = e.currentTarget.files?.[0];
            e.currentTarget.value = '';
            if (!file || !ctx.pageId) return;
            setBusy(true);
            api.uploadFile(ctx.pageId, file).then(
              (res) => updateInlineContent({ type: 'inline-image', props: { url: res.url, name: file.name, width: width || 180 } }),
              () => undefined,
            ).finally(() => setBusy(false));
          }}
        />
        <button type="button" className="ext-btn ext-btn-secondary ext-btn-xs" disabled={busy} onClick={() => fileRef.current?.click()}>
          <IconPhoto size={13} /> {busy ? 'Uploading…' : 'Upload image'}
        </button>
      </span>
    );
  }

  return (
    <span className="inline-image-wrap" contentEditable={false} onMouseDown={(e) => e.stopPropagation()}>
      <img src={resolvedSrc} alt={name || 'image'} style={{ width: `${Math.max(48, Math.min(640, width || 180))}px` }} />
    </span>
  );
}

export const inlineImage = createReactInlineContentSpec(
  {
    type: 'inline-image',
    propSchema: {
      url: { default: '' as const },
      name: { default: '' as const },
      width: { default: 180 },
    },
    content: 'none',
  },
  {
    render: (props) => <InlineImageView {...props} />,
  },
);

export const inlineCheckbox = createReactInlineContentSpec(
  {
    type: 'inline-checkbox',
    propSchema: { checked: { default: false } },
    content: 'none',
  },
  {
    render: ({ inlineContent, updateInlineContent, editor }) => {
      const checked = !!inlineContent.props.checked;
      return (
        <input
          type="checkbox"
          className="inline-checkbox"
          checked={checked}
          disabled={!editor.isEditable}
          onMouseDown={(e) => e.stopPropagation()}
          onChange={(e) => updateInlineContent({ type: 'inline-checkbox', props: { checked: e.currentTarget.checked } })}
        />
      );
    },
  },
);

function editableCodeBlockSpec() {
  return createCodeBlockSpec({
    defaultLanguage: 'text',
    supportedLanguages: CODE_LANGUAGES,
  });
}

const bookmarkBlock = createBookmarkBlockSpec();

export const extensionSchema = BlockNoteSchema.create({
  blockSpecs: {
    ...defaultBlockSpecs,
    codeBlock: editableCodeBlockSpec(),
    pdf: pdfBlock(),
    html: htmlBlock(),
    bookmark: bookmarkBlock(),
    latex: latexBlock(),
  },
  inlineContentSpecs: {
    ...defaultInlineContentSpecs,
    'latex-inline': latexInline,
    'inline-image': inlineImage,
    'inline-checkbox': inlineCheckbox,
  },
});

export type ExtensionSchema = typeof extensionSchema;
export { resolveCodeLanguage };
