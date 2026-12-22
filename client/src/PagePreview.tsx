// The first view of a page while the editor's code is still downloading: title and text, drawn with the same class
// names as the editor so the same styles apply. Read-only, and deliberately small: it needs Yjs but not the editor.
// It stops at the first block it can't draw faithfully (table, image, file, embed, equation), so it is never wrong,
// only shorter.
import { useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import * as Y from 'yjs';
import { previewData, type PreviewData } from './previewData';
import { loadReadingSettings } from './readingSettings';
import { timeAgo } from './util';

const TAGS: Record<string, 'p' | 'blockquote'> = { paragraph: 'p', bulletListItem: 'p', numberedListItem: 'p', checkListItem: 'p', quote: 'blockquote' };

class Unsupported extends Error {}

type Delta = { insert: unknown; attributes?: Record<string, any> }[];

function inline(node: Y.XmlElement): ReactNode[] {
  return node.toArray().flatMap((child, i) => {
    if (child instanceof Y.XmlElement) {
      if (child.nodeName === 'hardBreak') return [<br key={i} />];
      throw new Unsupported();
    }
    return ((child as Y.XmlText).toDelta() as Delta).map((op, j) => {
      if (typeof op.insert !== 'string') throw new Unsupported();
      const marks = op.attributes ?? {};
      let out: ReactNode = op.insert;
      if (marks.code) out = <code>{out}</code>;
      if (marks.bold) out = <strong>{out}</strong>;
      if (marks.italic) out = <em>{out}</em>;
      if (marks.underline) out = <u>{out}</u>;
      if (marks.strike) out = <s>{out}</s>;
      // Links look like links but don't go anywhere until the editor is there.
      if (marks.link) out = <a>{out}</a>;
      return <span key={`${i}-${j}`}>{out}</span>;
    });
  });
}

function blocks(group: Y.XmlElement, out: { nodes: ReactNode[]; stopped: boolean }) {
  let number = 0;
  for (const container of group.toArray()) {
    if (out.stopped) return;
    try {
      if (!(container instanceof Y.XmlElement) || container.nodeName !== 'blockContainer') throw new Unsupported();
      const [content, children] = container.toArray() as Y.XmlElement[];
      if (!content) continue;
      const type = content.nodeName;
      const attrs = content.getAttributes() as Record<string, any>;
      number = type === 'numberedListItem' ? (number ? number + 1 : Number(attrs.start) || 1) : 0;
      let body: ReactNode;
      if (type === 'divider') body = <hr />;
      else if (type === 'codeBlock') body = <pre><code className="bn-inline-content">{inline(content)}</code></pre>;
      else {
        const Tag = type === 'heading' ? (`h${Math.min(6, Number(attrs.level) || 1)}` as 'h1') : TAGS[type];
        if (!Tag || (type === 'heading' && attrs.isToggleable)) throw new Unsupported();
        body = <Tag className="bn-inline-content">{inline(content)}</Tag>;
      }
      const nested = { nodes: [] as ReactNode[], stopped: false };
      if (children) blocks(children, nested);
      out.stopped = nested.stopped;
      out.nodes.push(
        <div className="bn-block-outer" key={out.nodes.length}>
          <div className="bn-block">
            <div
              className="bn-block-content"
              data-content-type={type}
              data-level={type === 'heading' ? attrs.level : undefined}
              data-index={number || undefined}
              data-text-alignment={attrs.textAlignment && attrs.textAlignment !== 'left' ? attrs.textAlignment : undefined}
            >
              {type === 'checkListItem' && <div><input type="checkbox" checked={attrs.checked === true || attrs.checked === 'true'} disabled readOnly /></div>}
              {body}
            </div>
            {nested.nodes.length > 0 && <div className="bn-block-group">{nested.nodes}</div>}
          </div>
        </div>
      );
    } catch (e) {
      if (!(e instanceof Unsupported)) throw e;
      out.stopped = true;
    }
  }
}

function draw({ snapshot }: PreviewData) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, snapshot);
  const meta = doc.getMap<string>('meta');
  const fragment = doc.getXmlFragment('document-store');
  const out = { nodes: [] as ReactNode[], stopped: false };
  const root = fragment.get(0);
  if (root instanceof Y.XmlElement) blocks(root, out);
  const words = fragment.toString().replace(/<[^>]+>/g, ' ').trim().split(/\s+/).filter(Boolean).length;
  const page = { title: meta.get('title') ?? '', icon: meta.get('icon') ?? '', layout: meta.get('layout') ?? '', words, nodes: out.nodes };
  doc.destroy();
  return page;
}

export function PagePreview({ pageId, updatedAt, dark }: { pageId: string; updatedAt?: number; dark: boolean }) {
  const [page, setPage] = useState<ReturnType<typeof draw> | null>(null);
  useEffect(() => {
    let alive = true;
    previewData(pageId).then((data) => {
      if (!alive || !data) return;
      try {
        setPage(draw(data));
      } catch {
        /* no preview: the editor shows the page as usual */
      }
    });
    return () => {
      alive = false;
    };
  }, [pageId]);
  if (!page) return null;
  const settings = loadReadingSettings();
  const font = settings.fontFamily === 'auto' ? '' : ` is-font-${settings.fontFamily}`;
  return (
    <div
      className={`page is-reading${page.layout === 'article' ? ' is-article' : ''}${font}`}
      style={{ '--article-font-size': `${settings.fontSize}px`, '--article-line-height': settings.lineHeight } as CSSProperties}
    >
      <div className="page-bar preview-bar">
        <span className="live-pill is-connecting"><span className="live-dot" /><span className="live-pill-text">Opening…</span></span>
        {/* holds the room the editor's toolbar will take, so the text doesn't move when it appears */}
        <div className="page-bar-tools preview-tools" />
      </div>
      <div className="title-row">
        {page.icon && <span className="page-icon">{page.icon}</span>}
        <div className="title preview-title">{page.title || 'Untitled'}</div>
      </div>
      <div className="page-story-bar">
        <div className="page-story-meta">
          {!!updatedAt && <span>Updated {timeAgo(updatedAt)}</span>}
          {page.words >= 30 && (
            <>
              {!!updatedAt && <span aria-hidden="true">·</span>}
              <span>{Math.max(1, Math.round(page.words / 220))} min read</span>
              <span aria-hidden="true">·</span>
              <span>{page.words.toLocaleString()} words</span>
            </>
          )}
        </div>
        <div className="page-story-actions"><span className="story-bar-btn preview-spacer" /></div>
      </div>
      <div className="bn-root bn-container bn-mantine" data-color-scheme={dark ? 'dark' : 'light'} data-mantine-color-scheme={dark ? 'dark' : 'light'}>
        <div className="bn-editor bn-default-styles">
          <div className="bn-block-group">{page.nodes}</div>
        </div>
      </div>
    </div>
  );
}
