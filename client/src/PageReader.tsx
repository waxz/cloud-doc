// A page for reading, without the editor: title and text drawn with the editor's own class names, so the same styles
// apply. It needs Yjs but not BlockNote. Anything it can't show faithfully (images, equations, colours,
// comments and highlights) or can't do (editing, commenting, the side panels) is handed to the editor: see PageOpening.
import { ActionIcon, Breadcrumbs, Button, CloseButton, Divider, Group, SegmentedControl, Stack, Text, UnstyledButton } from '@mantine/core';
import { useMediaQuery } from '@mantine/hooks';
import { IconDots, IconFolder, IconHome, IconShare } from '@tabler/icons-react';
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import * as Y from 'yjs';
import { api, atLeast, type PageInfo } from './api';
import { writeCachedPage } from './cache';
import { CODE_LANGUAGES, codeColouring, highlightCode, resolveCodeLanguage } from './codeHighlight';
import { takeEarlyPage } from './early';
import { announceReaderDrawn } from './pageReady';
import { previewData } from './previewData';
import type { Intent } from './readerIntent';
import { loadReadingSettings } from './readingSettings';
import { href, navigate } from './route';
import { pollWhenVisible, timeAgo } from './util';

const TAGS: Record<string, 'p' | 'blockquote'> = { paragraph: 'p', bulletListItem: 'p', numberedListItem: 'p', checkListItem: 'p', quote: 'blockquote' };

class Unsupported extends Error {}

type Delta = { insert: unknown; attributes?: Record<string, any> }[];

interface Drawn {
  nodes: ReactNode[];
  headings: { id: string; level: number; text: string }[];
  /** Nothing was left out or simplified, so this can stand as the page. */
  complete: boolean;
  stopped: boolean;
}

function Link({ to, children }: { to: string; children: ReactNode }) {
  let url: URL | null = null;
  try {
    url = new URL(to, window.location.origin);
  } catch {
    /* not a URL */
  }
  if (!url || !/^(https?:|mailto:)$/.test(url.protocol)) return <a>{children}</a>;
  const internal = url.origin === window.location.origin;
  return (
    <a
      href={url.href}
      {...(internal ? {} : { target: '_blank', rel: 'noopener noreferrer nofollow' })}
      onClick={(e) => {
        if (!internal || e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0 || url.pathname.startsWith('/api/')) return;
        e.preventDefault();
        navigate(url.pathname + url.search);
      }}
    >
      {children}
    </a>
  );
}

function inline(node: Y.XmlElement, out: Drawn): ReactNode[] {
  return node.toArray().flatMap((child, i) => {
    if (child instanceof Y.XmlElement) {
      if (child.nodeName === 'hardBreak') return [<br key={i} />];
      throw new Unsupported();
    }
    return ((child as Y.XmlText).toDelta() as Delta).map((op, j) => {
      if (typeof op.insert !== 'string') throw new Unsupported();
      if (op.insert.includes('[./')) out.complete = false; // the editor turns these into citations
      let node: ReactNode = op.insert;
      let link = '';
      for (const [mark, value] of Object.entries(op.attributes ?? {})) {
        if (mark === 'code') node = <code>{node}</code>;
        else if (mark === 'bold') node = <strong>{node}</strong>;
        else if (mark === 'italic') node = <em>{node}</em>;
        else if (mark === 'underline') node = <u>{node}</u>;
        else if (mark === 'strike') node = <s>{node}</s>;
        else if (mark === 'link') link = String((value as { href?: unknown })?.href ?? '');
        else out.complete = false; // colours and anything newer
      }
      if (link) node = <Link to={link}>{node}</Link>;
      return <span key={`${i}-${j}`}>{node}</span>;
    });
  });
}

const plainText = (node: Y.XmlElement) =>
  node.toArray().map((c) => (c instanceof Y.XmlText ? (c.toDelta() as Delta).map((op) => (typeof op.insert === 'string' ? op.insert : '')).join('') : '')).join('');

const coloured = (attrs: Record<string, any>) => ['textColor', 'backgroundColor'].some((k) => attrs[k] && attrs[k] !== 'default');

/** Where an image may come from: this site, the web, or inline data. */
const imageSource = (url: string) => /^(https?:\/\/|\/(?!\/)|data:image\/)/i.test(url);

// An image as the editor draws it when it isn't editable (BlockNote's image block): at its chosen width, or its own.
function image(attrs: Record<string, any>, out: Drawn): ReactNode {
  const url = String(attrs.url ?? '');
  if (!url || !imageSource(url) || attrs.showPreview === false || attrs.showPreview === 'false') throw new Unsupported();
  out.complete = false; // commenting on an image, and the image tools, are the editor's
  // fetched after the editor's code, which this page is waiting for (fetchPriority only orders the downloads)
  const width = Number(attrs.previewWidth) || 0;
  const caption = String(attrs.caption ?? '');
  const Wrapper = caption ? 'figure' : 'div';
  return (
    <Wrapper className="bn-file-block-content-wrapper" style={{ position: 'relative', width: width ? `${width}px` : 'fit-content' }}>
      <div className="bn-visual-media-wrapper">
        <img className="bn-visual-media" src={url} alt={String(attrs.name ?? '')} draggable={false} width={width || undefined} fetchPriority="low" />
      </div>
      {caption && <figcaption className="bn-file-caption">{caption}</figcaption>}
    </Wrapper>
  );
}

/** The image block's settings as BlockNote puts them on it (those that differ from its defaults). */
function imageData(attrs: Record<string, any>): Record<string, string> {
  const data: Record<string, string> = { 'data-file-block': '' };
  for (const [key, name] of [['name', 'data-name'], ['url', 'data-url'], ['caption', 'data-caption'], ['previewWidth', 'data-preview-width']] as const) {
    if (attrs[key] !== undefined && attrs[key] !== '' && attrs[key] !== null) data[name] = String(attrs[key]);
  }
  return data;
}

const CELL_MIN_WIDTH = 120;

/** A table's column widths as the editor sets them (prosemirror-tables): 0 for a column without one. */
function columnWidths(table: Y.XmlElement): number[] {
  const first = table.get(0);
  if (!(first instanceof Y.XmlElement)) return [];
  return first.toArray().flatMap((cell) => {
    if (!(cell instanceof Y.XmlElement)) return [];
    const widths = cell.getAttribute('colwidth') as unknown;
    return Array.from({ length: Number(cell.getAttribute('colspan')) || 1 }, (_, j) => (Array.isArray(widths) ? Number(widths[j]) || 0 : 0));
  });
}

/** The table's width: fixed if every column has one, otherwise at least the columns' widths or minimums. */
function tableStyle(columns: number[]): CSSProperties {
  const total = columns.reduce((sum, w) => sum + (w || CELL_MIN_WIDTH), 0);
  const style: Record<string, string> = { '--default-cell-min-width': `${CELL_MIN_WIDTH}px` };
  if (columns.every(Boolean)) style.width = `${total}px`;
  else style.minWidth = `${total}px`;
  return style as CSSProperties;
}

/** The cells' own settings: anything but their span and width is left to the editor. */
const plainCell = (cell: Y.XmlElement) => Object.entries(cell.getAttributes()).every(([k, v]) => ['colspan', 'rowspan', 'colwidth'].includes(k) || v === undefined || v === null || v === 'default' || v === 'left');

// A table as the editor draws it when it isn't editable: cells of text, each of its paragraphs a <p>.
function table(content: Y.XmlElement, out: Drawn): ReactNode {
  const rows = content.toArray().map((row, r) => {
    if (!(row instanceof Y.XmlElement) || row.nodeName !== 'tableRow') throw new Unsupported();
    return (
      <tr key={r}>
        {row.toArray().map((cell, c) => {
          if (!(cell instanceof Y.XmlElement) || !['tableCell', 'tableHeader'].includes(cell.nodeName) || !plainCell(cell)) throw new Unsupported();
          const Cell = cell.nodeName === 'tableHeader' ? 'th' : 'td';
          const widths = cell.getAttribute('colwidth') as unknown;
          return (
            <Cell
              key={c}
              colSpan={Number(cell.getAttribute('colspan')) || 1}
              rowSpan={Number(cell.getAttribute('rowspan')) || 1}
              {...(Array.isArray(widths) ? { colwidth: widths.join(',') } : {})}
            >
              {cell.toArray().map((para, i) => {
                if (!(para instanceof Y.XmlElement) || para.nodeName !== 'tableParagraph') throw new Unsupported();
                return <p key={i}>{inline(para, out)}</p>;
              })}
            </Cell>
          );
        })}
      </tr>
    );
  });
  const columns = columnWidths(content);
  return (
    <div className="tableWrapper">
      <div className="tableWrapper-inner">
        <table style={tableStyle(columns)}>
          <colgroup>{columns.map((w, i) => <col key={i} style={w ? { width: `${w}px` } : undefined} />)}</colgroup>
          <tbody>{rows}</tbody>
        </table>
      </div>
      <div className="table-widgets-container" style={{ position: 'relative' }} />
    </div>
  );
}

function CopyCode() {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(timer);
  }, [copied]);
  return (
    <button
      type="button"
      className={`code-copy-btn${copied ? ' is-copied' : ''}`}
      aria-label="Copy code"
      onClick={(e) => {
        const code = e.currentTarget.closest('.bn-block-content')?.querySelector('pre code')?.textContent ?? '';
        if (navigator.clipboard?.writeText) navigator.clipboard.writeText(code).then(() => setCopied(true), () => setCopied(true));
        else setCopied(true);
      }}
    >
      {copied ? 'Copied' : 'Copy'}
    </button>
  );
}

// A code block as the editor shows it when it isn't editable (blocks.tsx's codeBlock, coloured by codeHighlight.ts):
// the language (a disabled choice) and Copy above the code, each coloured piece a span.shiki.
function codeBlock(content: Y.XmlElement, attrs: Record<string, any>, out: Drawn): ReactNode {
  const ops = content.toArray().flatMap((c) => (c instanceof Y.XmlText ? (c.toDelta() as Delta) : [null]));
  const plain = ops.every((op) => op && typeof op.insert === 'string' && !op.attributes);
  const colouring = codeColouring(attrs.language);
  let code: ReactNode;
  if (!plain || colouring === 'unknown') {
    out.complete = false; // marks in code, or a language only the editor knows what to do with
    code = inline(content, out);
  } else {
    const text = ops.map((op) => op!.insert as string).join('');
    code = colouring === 'plain' ? text : highlightCode(text, attrs.language).flatMap((line, i) => [
      i > 0 ? '\n' : null,
      ...line.filter((t) => t.content).map((t, j) => (
        <span key={`${i}-${j}`} className="shiki" style={t.htmlStyle && Object.keys(t.htmlStyle).length ? (t.htmlStyle as CSSProperties) : undefined}>{t.content}</span>
      )),
    ]);
  }
  // the editor's extra line break where the code ends with an empty line (or is empty), without which it wouldn't show
  const trailing = plain && colouring !== 'unknown' && /(^|\n)$/.test(ops.map((op) => op!.insert as string).join(''));
  const lang = resolveCodeLanguage(attrs.language);
  return (
    <>
      <div className="code-block-lang-wrap" contentEditable={false}>
        <select className="code-language-select" aria-label="Code language" disabled value={lang} onChange={() => {}}>
          {Object.entries(CODE_LANGUAGES).map(([id, info]) => <option key={id} value={id}>{info.name}</option>)}
          {!(lang in CODE_LANGUAGES) && <option value={lang}>{lang}</option>}
        </select>
        <CopyCode />
      </div>
      <pre><code className="bn-inline-content">{code}{trailing && <br className="ProseMirror-trailingBreak" />}</code></pre>
    </>
  );
}

function blocks(group: Y.XmlElement, out: Drawn): ReactNode[] {
  const nodes: ReactNode[] = [];
  let number = 0;
  for (const container of group.toArray()) {
    if (out.stopped) break;
    try {
      if (!(container instanceof Y.XmlElement) || container.nodeName !== 'blockContainer') throw new Unsupported();
      const [content, children] = container.toArray() as Y.XmlElement[];
      if (!content) continue;
      const type = content.nodeName;
      const attrs = content.getAttributes() as Record<string, any>;
      const id = String(container.getAttribute('id') ?? nodes.length);
      if (coloured(attrs) || coloured(container.getAttributes())) out.complete = false;
      number = type === 'numberedListItem' ? (number ? number + 1 : Number(attrs.start) || 1) : 0;
      let body: ReactNode;
      if (type === 'divider') body = <hr />;
      else if (type === 'codeBlock') body = codeBlock(content, attrs, out); else if (type === 'image') body = image(attrs, out);
      else if (type === 'table') body = table(content, out);
      else {
        const Tag = type === 'heading' ? (`h${Math.min(6, Number(attrs.level) || 1)}` as 'h1') : TAGS[type];
        if (!Tag || (type === 'heading' && attrs.isToggleable)) throw new Unsupported();
        body = <Tag className="bn-inline-content">{inline(content, out)}</Tag>;
        const text = type === 'heading' ? plainText(content).trim() : '';
        if (text) out.headings.push({ id, level: Number(attrs.level) || 1, text });
      }
      const nested = children ? blocks(children, out) : [];
      nodes.push(
        <div className="bn-block-outer" data-id={id} key={id}>
          <div className="bn-block" data-id={id}>
            <div
              className="bn-block-content"
              data-content-type={type}
              data-level={type === 'heading' ? attrs.level : undefined}
              data-index={number || undefined}
              data-text-alignment={attrs.textAlignment && attrs.textAlignment !== 'left' ? attrs.textAlignment : undefined}
              data-language={type === 'codeBlock' ? resolveCodeLanguage(attrs.language) : undefined}
              {...(type === 'image' ? imageData(attrs) : {})}
            >
              {type === 'checkListItem' && <div><input type="checkbox" checked={attrs.checked === true || attrs.checked === 'true'} disabled readOnly /></div>}
              {body}
            </div>
            {nested.length > 0 && <div className="bn-block-group">{nested}</div>}
          </div>
        </div>
      );
    } catch (e) {
      if (!(e instanceof Unsupported)) throw e;
      out.stopped = true;
      out.complete = false;
    }
  }
  return nodes;
}

function draw(snapshot: Uint8Array) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, snapshot);
  const meta = doc.getMap<string>('meta');
  const fragment = doc.getXmlFragment('document-store');
  const out: Drawn = { nodes: [], headings: [], complete: true, stopped: false };
  const root = fragment.get(0);
  if (root instanceof Y.XmlElement) out.nodes = blocks(root, out);
  const words = fragment.toString().replace(/<[^>]+>/g, ' ').trim().split(/\s+/).filter(Boolean).length;
  const page = { ...out, title: meta.get('title') ?? '', icon: meta.get('icon') ?? '', layout: meta.get('layout') ?? '', words };
  doc.destroy();
  return page;
}

const fitHeight = (el: HTMLTextAreaElement | null) => {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${el.scrollHeight}px`;
};

export interface ReaderProps {
  pageId: string;
  /** The page's last change as the sidebar knows it: a newer one is fetched. */
  updatedAt?: number;
  dark: boolean;
  workspaceName: string;
  workspaceHref: string;
  projectHref: (projectId: string) => string;
  onOpenProject: (projectId: string) => void;
  leading: ReactNode;
  trailing: ReactNode;
}

export function PageReader({ pageId, updatedAt, dark, workspaceName, workspaceHref, projectHref, onOpenProject, leading, trailing, interactive, onNeedEditor }: ReaderProps & {
  /** False once the editor has been asked for: this is then only what shows until it arrives. */
  interactive: boolean;
  onNeedEditor: (intent?: Intent) => void;
}) {
  const phone = useMediaQuery('(max-width: 48em)');
  const [info, setInfo] = useState<PageInfo | null>(null);
  const [page, setPage] = useState<ReturnType<typeof draw> | null>(null);
  const [outline, setOutline] = useState(true);
  const needEditor = useRef(onNeedEditor);
  needEditor.current = onNeedEditor;
  const hasPage = page !== null;
  useEffect(() => {
    if (hasPage) announceReaderDrawn();
  }, [hasPage]);

  // Loads what there is to read, and again every minute while the tab is visible (or when the sidebar hears of a change).
  const version = useRef(0);
  const reload = useRef(() => {});
  useEffect(() => {
    if (!interactive) return;
    let alive = true;
    const load = async (first: boolean) => {
      const nextInfo = await ((first && takeEarlyPage(pageId)) || api.page(pageId));
      if (!alive) return;
      if (nextInfo.linkTarget) return needEditor.current();
      setInfo(nextInfo);
      const changed = nextInfo.page.updated_at ?? 0;
      if (first || changed !== version.current) {
        const data = first ? await previewData(pageId) : null;
        // Without a date it has just come from the server; with one it is this browser's copy, good only if unchanged.
        const fresh = data && (data.updatedAt === undefined || data.updatedAt === changed) ? data.snapshot : await api.pageSnapshot(pageId, changed || undefined);
        if (!alive) return;
        const drawn = draw(fresh);
        version.current = changed;
        setPage(drawn);
        if (changed) void writeCachedPage(pageId, { updatedAt: changed, info: nextInfo, snapshot: fresh });
        if (!drawn.complete) return needEditor.current();
      }
      // Comments and highlights are the editor's to show.
      if (nextInfo.commentCount) needEditor.current();
    };
    reload.current = () => void load(false).catch(() => {});
    // Whatever goes wrong, the editor's page screen knows how to say so.
    load(true).catch(() => alive && needEditor.current());
    const stop = pollWhenVisible(() => void load(false).catch(() => {}), 60_000, 15_000);
    return () => {
      alive = false;
      stop();
    };
  }, [pageId, interactive]);
  // The sidebar hears of a change before the next check is due.
  useEffect(() => {
    if (updatedAt && version.current && updatedAt > version.current) reload.current();
  }, [updatedAt]);

  // Something first drawn from this browser's copy, before the server has answered.
  useEffect(() => {
    let alive = true;
    previewData(pageId).then((data) => {
      if (!alive || !data) return;
      try {
        const drawn = draw(data.snapshot);
        setPage((current) => current ?? drawn);
      } catch {
        /* the editor shows the page instead */
      }
    });
    return () => {
      alive = false;
    };
  }, [pageId]);

  // Selecting text to comment on or highlight needs the editor; the selection is handed over to it.
  const canComment = !!info && atLeast(info.role, 'commenter');
  useEffect(() => {
    if (!interactive || !canComment) return;
    let timer = 0;
    const check = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        const selection = window.getSelection();
        if (!selection?.rangeCount || !selection.toString().trim()) return;
        const range = selection.getRangeAt(0);
        const point = (node: Node, offset: number) => {
          const content = (node instanceof Element ? node : node.parentElement)?.closest('.page-reader .bn-block-content');
          const id = content?.closest('[data-id]')?.getAttribute('data-id');
          if (!content || !id) return null;
          const before = document.createRange();
          before.selectNodeContents(content);
          before.setEnd(node, offset);
          return { id, offset: before.toString().length };
        };
        const start = point(range.startContainer, range.startOffset);
        const end = point(range.endContainer, range.endOffset);
        if (start && end) needEditor.current({ type: 'select', start, end });
      }, 600);
    };
    document.addEventListener('selectionchange', check);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('selectionchange', check);
    };
  }, [interactive, canComment]);

  if (!page) return <div className="page-main"><div className="page-loading page-loading-static" role="status">Opening page…</div></div>;

  const settings = loadReadingSettings();
  const font = settings.fontFamily === 'auto' ? '' : ` is-font-${settings.fontFamily}`;
  const open = (selector: string) => onNeedEditor({ type: 'click', selector });
  const changed = info?.page.updated_at ?? updatedAt;
  const top = Math.min(3, ...page.headings.map((h) => h.level));
  const crumb = (key: string, to: string, label: string, icon: ReactNode, onClick?: () => void) => (
    <a
      key={key}
      href={to}
      className={`crumb crumb-root crumb-${key}`}
      title={label}
      onClick={(e) => {
        e.preventDefault();
        onClick?.();
        navigate(to);
      }}
    >
      <span className="crumb-root-icon" aria-hidden="true">{icon}</span>
      <span className="crumb-root-label">{label}</span>
    </a>
  );

  return (
    <>
      <div className="page-main">
        <Group justify="space-between" className="page-header" wrap="nowrap" gap="xs">
          <Group gap={6} wrap="nowrap" style={{ minWidth: 0, flex: 1 }}>
            {leading}
            <Breadcrumbs separator={<span className="crumb-sep" aria-hidden="true">/</span>} className="crumbs" separatorMargin={4}>
              {[
                crumb('workspace', workspaceHref, workspaceName, <IconHome size={13} stroke={1.9} />),
                ...(info?.project ? [crumb('project', projectHref(info.project.id) ?? href.workspace(info.project.workspace_id), info.project.name, <IconFolder size={13} stroke={1.9} />, () => onOpenProject(info.project!.id))] : []),
                <span key="title" className="crumb current">{page.title || 'Untitled'}</span>,
              ]}
            </Breadcrumbs>
          </Group>
          <Group gap={5} wrap="nowrap" style={{ flex: 'none' }}>
            {trailing}
            <ActionIcon variant="default" size={phone ? 'lg' : 'md'} aria-label={phone ? 'Page actions' : 'Page options'} onClick={() => open('[aria-label="Page options"], [aria-label="Page actions"]')}>
              <IconDots size={phone ? 18 : 17} />
            </ActionIcon>
            {!phone && info && atLeast(info.role, 'editor') && (
              <Button size="compact-sm" radius="md" ml={2} leftSection={<IconShare size={14} />} onClick={() => open('.page-header [data-share]')}>
                Share
              </Button>
            )}
          </Group>
        </Group>
        <div
          className={`page is-reading${page.layout === 'article' ? ' is-article' : ''}${font}`}
          style={{ '--article-font-size': `${settings.fontSize}px`, '--article-line-height': settings.lineHeight } as CSSProperties}
        >
          <Group justify="space-between" className="page-bar" wrap="nowrap">
            <span className={`live-pill ${interactive ? 'is-reading' : 'is-connecting'}`}>
              <span className="live-dot" aria-hidden="true" />
              <span className="live-pill-text">{interactive ? 'Reading' : 'Opening editor…'}</span>
            </span>
            <Group gap="xs" wrap="nowrap" className="page-bar-tools">
              {info && atLeast(info.role, 'editor') && (
                <SegmentedControl
                  size="xs"
                  value="read"
                  onChange={(mode) => open(`.page-bar input[value="${mode}"]`)}
                  data={[
                    { value: 'edit', label: 'Edit' },
                    { value: 'markdown', label: 'Markdown' },
                    { value: 'read', label: 'Read' },
                  ]}
                />
              )}
            </Group>
          </Group>
          <div className="title-row">
            {page.icon && <span className="page-icon">{page.icon}</span>}
            {/* the editor's own title box, read-only, so it looks and wraps the same */}
            <textarea className="title" placeholder="Untitled" rows={1} readOnly aria-label="Page title" value={page.title} ref={fitHeight} />
          </div>
          <div className="page-story-bar">
            <div className="page-story-meta">
              {!!changed && <time className="page-updated" dateTime={new Date(changed).toISOString()}>Updated {timeAgo(changed)}</time>}
              {page.words >= 30 && (
                <>
                  {!!changed && <span aria-hidden="true">·</span>}
                  <span>{Math.max(1, Math.round(page.words / 220))} min read</span>
                  <span aria-hidden="true">·</span>
                  <span>{page.words.toLocaleString()} words</span>
                </>
              )}
            </div>
            {/* room for the editor's highlight switch, so the text doesn't move when it takes over */}
            <div className="page-story-actions"><span className="story-bar-btn reader-spacer" /></div>
          </div>
          <div className="bn-root bn-container bn-mantine" data-color-scheme={dark ? 'dark' : 'light'} data-mantine-color-scheme={dark ? 'dark' : 'light'}>
            <div className="bn-editor bn-default-styles">
              <div className="bn-block-group">{page.nodes}</div>
            </div>
          </div>
        </div>
      </div>
      <div className="right-col" />
      {outline && !phone && interactive && (
        <aside className="outline-float" aria-label="Outline">
          <Group justify="space-between" mb={6}>
            <Text fw={650} size="sm">Outline</Text>
            <CloseButton size="md" onClick={() => setOutline(false)} aria-label="Close outline" />
          </Group>
          <Stack gap={2}>
            {page.headings.length === 0 && <Text size="sm" c="dimmed" py={4}>No headings yet.</Text>}
            {page.headings.map((h) => (
              <UnstyledButton
                key={h.id}
                className="outline-item"
                style={{ paddingLeft: 8 + Math.max(0, Math.min(h.level, 3) - top) * 14 }}
                onClick={() => document.querySelector(`.page [data-id="${CSS.escape(h.id)}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' })}
              >
                {h.text}
              </UnstyledButton>
            ))}
            <Divider my={6} />
            <Group justify="space-between" px={4}>
              <Text size="xs" c="dimmed">{page.words.toLocaleString()} words</Text>
              {page.words > 0 && <Text size="xs" c="dimmed">~{Math.max(1, Math.round(page.words / 220))} min read</Text>}
            </Group>
          </Stack>
        </aside>
      )}
    </>
  );
}
