import { type BlockNoteEditor, insertOrUpdateBlockForSlashMenu } from '@blocknote/core';
import { filterSuggestionItems, SyntaxHighlightingExtension } from '@blocknote/core/extensions';
import { withCollaboration } from '@blocknote/core/yjs';
import { BlockNoteView } from '@blocknote/mantine';
import {
  BasicTextStyleButton,
  blockTypeSelectItems,
  ComponentsContext,
  FormattingToolbar,
  FormattingToolbarController,
  getDefaultReactSlashMenuItems,
  getFormattingToolbarItems,
  LinkToolbarController,
  useBlockNoteEditor,
  useEditorSelectionChange,
  useEditorState,
  usePortalElement,
  useSelectedBlocks,
  SuggestionMenuController,
  useComponentsContext,
  useCreateBlockNote,
  useUIMode,
} from '@blocknote/react';
import { ActionIcon, Alert, Avatar, Button, Checkbox, Group, Loader, Menu, Modal, Popover, SegmentedControl, Slider, Stack, Switch, Text, Textarea, TextInput, Tooltip, UnstyledButton } from '@mantine/core';
import { EmojiGrid } from './EmojiPicker';
import { blocksToMarkdown, RichText } from './richText';
import {
  clipboardToMarkdownWithLatex,
  hasRichSemanticHtml,
  looksLikeMarkdownOrLatex,
  parseHtmlWithMath,
  parseMarkdownWithLatex,
} from './markdownLatex';
import {
  IconArrowBackUp,
  IconArrowForwardUp,
  IconBlockquote,
  IconBookmark,
  IconClearFormatting,
  IconCloudDownload,
  IconCode,
  IconCopy,
  IconFileText,
  IconFileTypePdf,
  IconH1,
  IconH2,
  IconH3,
  IconH4,
  IconHighlight,
  IconList,
  IconListCheck,
  IconListNumbers,
  IconMarkdown,
  IconMathFunction,
  IconMessagePlus,
  IconMoodSmile,
  IconPhoto,
  IconPilcrow,
  IconWorld,
} from '@tabler/icons-react';
import { useMediaQuery } from '@mantine/hooks';
import { forwardRef, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ButtonHTMLAttributes, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import YProvider from 'y-partyserver/provider';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { api, TAB_ID, type Comment, type WorkspaceStyle } from './api';
import { readCachedPage, writeCachedPage } from './cache';
import { attachLiveMode } from './liveMode';
import { href, navigate } from './route';
import { IconArticle, IconEyeOff, IconKeyboardHide, IconLayoutColumns, IconLink, IconMessageCircle, IconTextSize } from '@tabler/icons-react';
import { COMMENT_COLORS, getHtmlHighlightViewportRect, HIGHLIGHT_SHAPES, isHtmlComment, PageContext, type HighlightShape, schema, type Schema } from './blocks';
import { createCodeHighlighter } from './codeHighlight';
import { startBackgroundTask } from './tasks';
import { errorText, formatBytes, highlightPositions, pollWhenVisible, takeCreatedPageForEdit, takeFind, timeAgo } from './util';

export interface Person {
  accountId?: string;
  name: string;
  color: string;
  avatar?: string;
}

export type Editor = BlockNoteEditor<Schema['blockSchema'], Schema['inlineContentSchema'], Schema['styleSchema']>;

interface ReadingSettings {
  fontSize: number;
  lineHeight: number;
  fontFamily: 'auto' | 'serif' | 'sans';
}

const READING_SETTINGS_KEY = 'cloud-doc-reading-settings';

function defaultReadingSettings(): ReadingSettings {
  const mobile = window.matchMedia('(max-width: 48em)').matches;
  return { fontSize: mobile ? 16 : 19, lineHeight: mobile ? 1.65 : 1.8, fontFamily: 'auto' };
}

function loadReadingSettings(): ReadingSettings {
  const defaults = defaultReadingSettings();
  try {
    const stored = JSON.parse(localStorage.getItem(READING_SETTINGS_KEY) ?? 'null') as Partial<ReadingSettings> | null;
    if (
      stored
      && Number.isInteger(stored.fontSize) && stored.fontSize! >= 16 && stored.fontSize! <= 24
      && Number.isFinite(stored.lineHeight) && stored.lineHeight! >= 1.5 && stored.lineHeight! <= 2.2
    ) {
      const fontFamily = stored.fontFamily === 'serif' || stored.fontFamily === 'sans' ? stored.fontFamily : 'auto';
      return { fontSize: stored.fontSize!, lineHeight: stored.lineHeight!, fontFamily };
    }
  } catch {
    // Reading preferences are optional when browser storage is unavailable or malformed.
  }
  return defaults;
}

/** Prevent the `/` slash menu from hijacking an in-progress `[./note.md]` citation. */
const shouldOpenSlashMenu = (tr: { selection: { $from: { parent: { textBetween(from: number, to: number): string }; parentOffset: number } } }) => {
  const { $from } = tr.selection;
  return !/\[[^\]]*$/.test($from.parent.textBetween(0, $from.parentOffset));
};

function citationKey(raw: string): string {
  let clean = raw.trim().split('#')[0]!.split('?')[0]!.trim();
  try {
    clean = decodeURIComponent(clean);
  } catch {
    /* keep raw string */
  }
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  if (slash >= 0) clean = clean.slice(slash + 1);
  return clean.replace(/^\.{1,2}/, '').replace(/\.md$/i, '').trim().toLocaleLowerCase();
}

function citedTargetFromText(text: string, offset: number): string | null {
  for (const m of text.matchAll(/\[((?:\.\.?\/)[^\]\n]+?)\]|\[\[([^\]|\n#]+?)(?:#[^\]|\n]*)?(?:\|[^\]|\n]*)?\]\]/g)) {
    const start = m.index ?? -1;
    if (start < 0) continue;
    const end = start + m[0].length;
    if (offset >= start && offset <= end) return citationKey(m[1] ?? m[2] ?? '');
  }
  return null;
}

const KEYWORD_TAG_RE = /(^|[^\p{L}\p{N}_:/&=#])#([\p{L}\p{N}_-]{1,48})(?![\p{L}\p{N}_-])/gu;

function keywordAtTextOffset(text: string, offset: number): string | null {
  KEYWORD_TAG_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = KEYWORD_TAG_RE.exec(text)) !== null) {
    const hashStart = (m.index ?? 0) + (m[1]?.length ?? 0);
    const end = hashStart + 1 + m[2]!.length;
    if (offset >= hashStart && offset <= end) {
      return m[2]!.toLocaleLowerCase();
    }
  }
  return null;
}

function inlineTextOffsetAtPoint(inline: Element, clientX: number, clientY: number): number | null {
  const doc = inline.ownerDocument;
  let container: Node | null = null;
  let nodeOffset = 0;
  if (typeof doc.caretRangeFromPoint === 'function') {
    const range = doc.caretRangeFromPoint(clientX, clientY);
    if (range && inline.contains(range.startContainer)) {
      container = range.startContainer;
      nodeOffset = range.startOffset;
    }
  } else if (typeof (doc as Document & { caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null }).caretPositionFromPoint === 'function') {
    const pos = (doc as Document & { caretPositionFromPoint: (x: number, y: number) => { offsetNode: Node; offset: number } | null }).caretPositionFromPoint(clientX, clientY);
    if (pos && inline.contains(pos.offsetNode)) {
      container = pos.offsetNode;
      nodeOffset = pos.offset;
    }
  }
  if (!container) return null;
  const pre = doc.createRange();
  pre.selectNodeContents(inline);
  pre.setEnd(container, nodeOffset);
  return pre.toString().length;
}

interface WorkspaceArticle {
  id: string;
  title: string;
  project: string;
}

interface Props {
  workspaceId?: string;
  workspaceStyle?: WorkspaceStyle;
  workspaceArticles?: WorkspaceArticle[];
  pageId: string;
  knownUpdatedAt?: number;
  me: Person;
  canEdit: boolean;
  /** An admin of the page: can still edit it when it is past the size limit, to cut it down. */
  canAdmin?: boolean;
  /** Commenters get a "Comment" button on selected text. */
  canComment: boolean;
  dark: boolean;
  hideAnnotations?: boolean;
  onToggleHideAnnotations?: () => void;
  onOpenComments?: () => void;
  onTitle?: (title: string) => void;
  onIcon?: (icon: string) => void;
  /** Notices from the page's room, e.g. `comments`, `history`, `files`. */
  onMessage?: (type: string) => void;
  onEditor?: (editor: Editor | null) => void;
  /** Start a comment on the selected text. */
  onComment?: (quote: string, anchor?: { page?: number; rects?: number[][]; pdfUrl?: string; pdfFingerprint?: string; start?: number; end?: number }, color?: string, shape?: string) => void;
  onError: (message: string) => void;
}

interface Peer extends Person {
  id: number;
  accountId?: string;
}

function sameMediaUrl(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  try {
    const ua = new URL(a, window.location.origin);
    const ub = new URL(b, window.location.origin);
    if (ua.origin === ub.origin && ua.pathname === ub.pathname) return true;
    return ua.href === ub.href;
  } catch {
    return false;
  }
}

function findImageInEditor(editorEl: HTMLElement, url: string): HTMLImageElement | null {
  for (const img of editorEl.querySelectorAll<HTMLImageElement>('img')) {
    if (img.closest('.pdf-reader')) continue;
    const raw = img.getAttribute('src') ?? '';
    if (sameMediaUrl(raw, url) || sameMediaUrl(img.src, url)) return img;
  }
  return null;
}

/** Converts inline link items to Markdown `[description](url)` text so URLs survive inside code blocks. */
function inlineWithMarkdownLinks(content: unknown): unknown {
  if (!Array.isArray(content)) return content;
  let changed = false;
  const out: unknown[] = [];
  for (const item of content as { type?: string; href?: string; text?: string; content?: { text?: string }[] }[]) {
    if (item?.type === 'link') {
      changed = true;
      const desc = (item.content ?? []).map((c) => c.text ?? '').join('').trim();
      const href = String(item.href ?? '').trim();
      const text = desc && href && desc !== href ? `[${desc}](${href})` : href || desc;
      if (text) out.push({ type: 'text', text, styles: {} });
    } else {
      out.push(item);
    }
  }
  return changed ? out : content;
}

/** Returns true when a BlockNote block list contains display `latex` blocks or inline `latex-inline` spans. */
function blocksContainLatex(blocks: any[]): boolean {
  for (const b of blocks) {
    if (!b) continue;
    if (b.type === 'latex') return true;
    if (Array.isArray(b.content) && b.content.some((c: { type?: string }) => c?.type === 'latex-inline')) return true;
    if (Array.isArray(b.children) && blocksContainLatex(b.children)) return true;
  }
  return false;
}

/** Inserts parsed BlockNote blocks smoothly at the active cursor position (inline when appropriate). */
function insertBlocksAtCursor(
  editor: Editor,
  current: { id: string; type: string; content?: unknown },
  parsedBlocks: any[]
): void {
  if (!parsedBlocks.length) return;
  const isEmptyPara =
    current.type === 'paragraph' &&
    (!Array.isArray(current.content) || current.content.length === 0 || (current.content.length === 1 && !(current.content[0] as { text?: string })?.text));
  if (
    !isEmptyPara &&
    parsedBlocks.length === 1 &&
    parsedBlocks[0]?.type === 'paragraph' &&
    Array.isArray(parsedBlocks[0].content) &&
    parsedBlocks[0].content.length > 0 &&
    (!Array.isArray(parsedBlocks[0].children) || parsedBlocks[0].children.length === 0)
  ) {
    try {
      editor.insertInlineContent(parsedBlocks[0].content);
      return;
    } catch {
      /* fallback to block insert below */
    }
  }
  if (isEmptyPara) {
    editor.replaceBlocks([current.id], parsedBlocks);
  } else {
    editor.insertBlocks(parsedBlocks, current.id, 'after');
  }
}

/** Converts pasted HTML anchors `<a href="...">desc</a>` into `[desc](url)` text for code blocks. */
function htmlLinksToMarkdown(html: string): string | null {
  if (!/<a\b[^>]*href=/i.test(html)) return null;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  for (const a of doc.querySelectorAll('a[href]')) {
    const href = (a.getAttribute('href') ?? '').trim();
    const desc = (a.textContent ?? '').trim();
    const md = desc && href && desc !== href ? `[${desc}](${href})` : href || desc;
    a.replaceWith(doc.createTextNode(md));
  }
  return doc.body.textContent ?? null;
}

/** Resolves an image's best source URL from pasted HTML (supporting GitHub data-canonical-src and <picture>). */
function imageSrcFromElement(img: HTMLImageElement): string {
  const canonical = img.getAttribute('data-canonical-src')?.trim();
  const src = img.getAttribute('src')?.trim() ?? '';
  if (canonical && /^https?:\/\//i.test(canonical)) return canonical;
  if (/^(https?:\/\/|\/|data:image\/)/i.test(src)) return src;
  return canonical || src;
}

/**
 * Parses pasted HTML containing <table><img>...</table> (such as GitHub README galleries and tables)
 * so images inside table cells are preserved as real image blocks instead of being stripped.
 */
async function blocksFromHtmlWithTableImages(
  editor: Editor,
  html: string
): Promise<{ blocks: any[]; columnGroups: number[][] }> {
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  for (const pic of parsed.body.querySelectorAll('picture')) {
    const img = pic.querySelector('img');
    if (img) pic.replaceWith(img);
  }
  for (const anchor of parsed.body.querySelectorAll('a.anchor')) {
    if (!anchor.textContent?.trim()) anchor.remove();
  }

  const blocks: any[] = [];
  const columnGroups: number[][] = [];
  let htmlBuffer = '';

  const flushHtml = async () => {
    const chunk = htmlBuffer.trim();
    htmlBuffer = '';
    if (!chunk) return;
    const part = await editor.tryParseHTMLToBlocks(chunk);
    blocks.push(...part);
  };

  for (const node of [...parsed.body.childNodes]) {
    if (node instanceof HTMLTableElement && node.querySelector('img')) {
      await flushHtml();
      const rows = [...node.querySelectorAll('tr')];
      const extractedImages: { url: string; caption: string; name: string }[] = [];
      let hasMixedDataCell = false;

      for (const tr of rows) {
        const cells = [...tr.querySelectorAll('th, td')];
        const rowImgs = cells.filter((c) => c.querySelector('img'));
        const rowTextOnly = cells.filter((c) => !c.querySelector('img') && c.textContent?.trim());
        const isHeaderOnlyRow = cells.length > 0 && cells.every((c) => c.tagName === 'TH') && rowImgs.length === 0;
        if (rowTextOnly.length > 0 && !isHeaderOnlyRow) {
          hasMixedDataCell = true;
        }
      }

      if (hasMixedDataCell) {
        const clone = node.cloneNode(true) as HTMLTableElement;
        for (const img of clone.querySelectorAll('img')) {
          const url = imageSrcFromElement(img);
          const alt = (img.getAttribute('alt') ?? '').trim();
          if (url) {
            extractedImages.push({ url, caption: alt, name: alt || 'image' });
            const link = parsed.createElement('a');
            link.href = url;
            link.textContent = alt || 'Image';
            img.replaceWith(link);
          } else {
            img.remove();
          }
        }
        const tableBlocks = await editor.tryParseHTMLToBlocks(clone.outerHTML);
        blocks.push(...tableBlocks);
        for (const img of extractedImages) {
          blocks.push({ type: 'image', props: { url: img.url, caption: img.caption, name: img.name } });
        }
      } else {
        let pendingHeaders: string[] = [];
        for (const tr of rows) {
          const cells = [...tr.querySelectorAll('th, td')];
          const rowHasImages = cells.some((c) => c.querySelector('img'));
          if (!rowHasImages) {
            pendingHeaders = cells.map((c) => (c.textContent ?? '').trim());
            continue;
          }
          const rowIndices: number[] = [];
          cells.forEach((cell, idx) => {
            const imgs = [...cell.querySelectorAll('img')];
            const cellText = (cell.textContent ?? '').trim();
            const headerText = pendingHeaders[idx] ?? '';
            for (const img of imgs) {
              const url = imageSrcFromElement(img);
              if (!url) continue;
              const alt = (img.getAttribute('alt') ?? '').trim();
              const caption = cellText || headerText || alt;
              rowIndices.push(blocks.length);
              blocks.push({ type: 'image', props: { url, caption, name: alt || headerText || 'image' } });
            }
          });
          if (rowIndices.length >= 2 && rowIndices.length <= MAX_COLUMNS) {
            columnGroups.push(rowIndices);
          }
          pendingHeaders = [];
        }
      }
      continue;
    }

    if (node instanceof Element) htmlBuffer += node.outerHTML;
    else if (node.textContent?.trim()) htmlBuffer += node.textContent;
  }

  await flushHtml();
  return { blocks, columnGroups };
}

function isInTableCell(editor: { prosemirrorState?: Editor['prosemirrorState'] }): boolean {
  try {
    const $from = editor.prosemirrorState?.selection.$from;
    if (!$from) return false;
    for (let d = $from.depth; d > 0; d--) {
      const name = $from.node(d).type.name;
      if (name === 'tableCell' || name === 'tableHeader') return true;
    }
  } catch { /* ignore */ }
  return false;
}

function nextTableListNumber($from: Editor['prosemirrorState']['selection']['$from']): number {
  for (let d = $from.depth; d > 0; d--) {
    const cell = $from.node(d);
    if (cell.type.name === 'tableCell' || cell.type.name === 'tableHeader') {
      const curIdx = $from.index(d);
      for (let k = curIdx - 1; k >= 0; k--) {
        const m = /^(\d+)\.\s/.exec(cell.child(k).textContent);
        if (m) return Number(m[1]) + 1;
      }
      break;
    }
  }
  return 1;
}

function insertCellListItem(editor: Editor, kind: 'bullet' | 'numbered' | 'check') {
  const view = editor.prosemirrorView;
  if (!view) return;
  const { state, dispatch } = view;
  const { $from } = state.selection;
  if ($from.parent.type.name !== 'tableParagraph') return;
  const paraStart = $from.start();
  const paraText = $from.parent.textContent;
  const tr = state.tr;
  if (kind === 'check') {
    const cbType = state.schema.nodes['inline-checkbox'];
    if (!cbType) return;
    if ($from.parent.firstChild?.type.name === 'inline-checkbox') {
      tr.split($from.pos);
      const nextPos = tr.selection.from;
      tr.insert(nextPos, cbType.create({ checked: false }));
      tr.insertText(' ', nextPos + 1);
    } else {
      tr.insert(paraStart, cbType.create({ checked: false }));
      if (!paraText.startsWith(' ')) tr.insertText(' ', paraStart + 1);
    }
    dispatch(tr.scrollIntoView());
    view.focus();
    return;
  }
  const prefix = kind === 'bullet' ? '• ' : `${nextTableListNumber($from)}. `;
  if (/^(?:•|\d+\.)\s/.test(paraText)) {
    tr.split($from.pos);
    tr.insertText(prefix, tr.selection.from);
  } else {
    tr.insertText(prefix, paraStart);
  }
  dispatch(tr.scrollIntoView());
  view.focus();
}

function uploadAndInsertCellImages(editor: Editor, pageId: string, files: File[], onError: (m: string) => void) {
  for (const file of files) {
    if (!file.type.startsWith('image/')) continue;
    void api.upload(pageId, file).then(
      (res) => {
        editor.focus();
        editor.insertInlineContent([{ type: 'inline-image', props: { url: res.url, name: file.name, width: 180 } }]);
      },
      (e) => onError(`${file.name}: ${errorText(e)}`),
    );
  }
}

/** A comment's text for a short preview: formatting marks and links reduced to the words. */
function briefText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s*(#{1,3}\s+|[-*+]\s+(\[[ xX]\]\s+)?|\d+\.\s+|>\s?)/gm, '')
    .replace(/[|*_`~$]|---+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
}

export function getEditorFullText(root: HTMLElement): string {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let text = '';
  let node: Text | null;
  while ((node = walker.nextNode() as Text | null)) {
    text += node.textContent ?? '';
  }
  return text;
}

function getTextNodeAndOffset(container: Node, offset: number, isEnd: boolean): { node: Text; offset: number } | null {
  if (container.nodeType === Node.TEXT_NODE) {
    return { node: container as Text, offset };
  }
  if (offset < container.childNodes.length) {
    const child = container.childNodes[offset];
    if (child.nodeType === Node.TEXT_NODE) return { node: child as Text, offset: 0 };
    const walker = document.createTreeWalker(child, NodeFilter.SHOW_TEXT);
    const textNode = walker.nextNode() as Text | null;
    if (textNode) return { node: textNode, offset: 0 };
  } else if (container.childNodes.length > 0) {
    const child = container.childNodes[container.childNodes.length - 1];
    if (child.nodeType === Node.TEXT_NODE) return { node: child as Text, offset: child.textContent?.length ?? 0 };
    const walker = document.createTreeWalker(child, NodeFilter.SHOW_TEXT);
    let lastText: Text | null = null;
    let curr: Text | null;
    while ((curr = walker.nextNode() as Text | null)) lastText = curr;
    if (lastText) return { node: lastText, offset: lastText.textContent?.length ?? 0 };
  }
  return null;
}

export function getSelectionOffsets(root: HTMLElement, range: Range): { start: number; end: number; text: string } | null {
  const startTarget = getTextNodeAndOffset(range.startContainer, range.startOffset, false);
  const endTarget = getTextNodeAndOffset(range.endContainer, range.endOffset, true);
  if (!startTarget || !endTarget) return null;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let currentOffset = 0;
  let start = -1;
  let end = -1;
  let node: Text | null;

  while ((node = walker.nextNode() as Text | null)) {
    const len = node.textContent?.length ?? 0;
    if (start === -1 && node === startTarget.node) {
      start = currentOffset + startTarget.offset;
    }
    if (end === -1 && node === endTarget.node) {
      end = currentOffset + endTarget.offset;
      break;
    }
    currentOffset += len;
  }

  if (start >= 0 && end >= 0) {
    const fullText = getEditorFullText(root);
    return { start, end, text: fullText.slice(start, end) };
  }
  return null;
}

export function createRangeFromOffsets(root: HTMLElement, start: number, end: number): Range | null {
  if (start < 0 || end <= start) return null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let currentOffset = 0;
  let startNode: Text | null = null;
  let startOffset = 0;
  let endNode: Text | null = null;
  let endOffset = 0;
  let node: Text | null;

  while ((node = walker.nextNode() as Text | null)) {
    const len = node.textContent?.length ?? 0;
    if (!startNode && currentOffset + len >= start) {
      startNode = node;
      startOffset = Math.max(0, start - currentOffset);
    }
    if (!endNode && currentOffset + len >= end) {
      endNode = node;
      endOffset = Math.min(len, end - currentOffset);
      break;
    }
    currentOffset += len;
  }

  if (startNode && endNode) {
    const range = document.createRange();
    range.setStart(startNode, startOffset);
    range.setEnd(endNode, endOffset);
    return range;
  }
  return null;
}

function findTextChange(oldText: string, newText: string) {
  let start = 0;
  while (start < oldText.length && start < newText.length && oldText[start] === newText[start]) {
    start++;
  }
  let oldEnd = oldText.length;
  let newEnd = newText.length;
  while (oldEnd > start && newEnd > start && oldText[oldEnd - 1] === newText[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  const delta = (newEnd - start) - (oldEnd - start);
  return { start, oldEnd, newEnd, delta };
}

function findClosestMatch(text: string, query: string, targetIndex: number, maxDist = 2000): { start: number; end: number } | null {
  if (!query || !text) return null;
  const qLower = query.toLowerCase();
  const tLower = text.toLowerCase();
  let bestPos = -1;
  let bestDist = Infinity;
  let from = 0;

  while (from < tLower.length) {
    const idx = tLower.indexOf(qLower, from);
    if (idx === -1) break;
    const dist = Math.abs(idx - targetIndex);
    if (dist < bestDist && dist <= maxDist) {
      bestDist = dist;
      bestPos = idx;
    }
    from = idx + 1;
  }

  if (bestPos >= 0) {
    return { start: bestPos, end: bestPos + query.length };
  }
  return null;
}

function mapHighlight(
  start: number,
  end: number,
  quote: string,
  change: { start: number; oldEnd: number; newEnd: number; delta: number },
  newText: string
): { newStart: number; newEnd: number; newQuote: string; changed: boolean } {
  const { start: chStart, oldEnd: chOldEnd, delta } = change;
  let newStart = start;
  let newEnd = end;

  if (chOldEnd <= start) {
    newStart = Math.max(0, start + delta);
    newEnd = Math.max(newStart, end + delta);
  } else if (chStart >= end) {
    newStart = start;
    newEnd = end;
  } else if (chStart >= start && chOldEnd <= end) {
    newStart = start;
    newEnd = Math.max(newStart, end + delta);
  } else {
    newStart = Math.max(0, start + delta);
    newEnd = Math.max(newStart, end + delta);
  }

  let newQuote = newText.slice(newStart, newEnd);
  if (quote && newQuote !== quote) {
    const nearby = findClosestMatch(newText, quote, newStart, 50 + Math.abs(delta));
    if (nearby) {
      newStart = nearby.start;
      newEnd = nearby.end;
      newQuote = quote;
    }
  }

  const changed = newStart !== start || newEnd !== end || (Boolean(newQuote) && newQuote !== quote);
  return { newStart, newEnd, newQuote: newQuote || quote, changed };
}

const noLiveMode = { setLive() {}, isLive: () => false, flush() {}, dispose() {} };

/**
 * Stands in for the live connection when a guest reads a page: loads the page once over HTTP, then again when the
 * tab is shown after a while (a few minutes at most), applying what's new. Same surface as the live provider
 * (sync event, awareness, destroy) for the parts of the editor that use it, but nothing is ever sent.
 */
function snapshotProvider(doc: Y.Doc, pageId: string, getUpdatedAt: () => number | undefined): YProvider & { checkVersion: () => void } {
  const listeners = new Map<string, Set<(...args: any[]) => void>>();
  const awareness = new Awareness(doc);
  awareness.setLocalState(null); // a guest is not announced to anyone
  let stopped = false;
  let loadedVersion = 0;
  let inFlight: Promise<void> | null = null;
  const emitSync = () => listeners.get('sync')?.forEach((fn) => fn(true));
  const load = (force = false) => {
    if (inFlight) return inFlight;
    inFlight = (async () => {
      try {
        const version = getUpdatedAt();
        if (!force && version && loadedVersion === version) return;
        const cached = await readCachedPage(pageId);
        if (stopped) return;
        if (cached?.snapshot?.byteLength && loadedVersion === 0) {
          Y.applyUpdate(doc, cached.snapshot, 'cache');
          emitSync();
        }
        if (!force && version && cached?.snapshot?.byteLength && cached.updatedAt === version) {
          loadedVersion = version;
          return;
        }
        const bytes = await api.pageSnapshot(pageId, version);
        if (stopped) return;
        Y.applyUpdate(doc, bytes, 'snapshot');
        loadedVersion = version ?? cached?.updatedAt ?? Date.now();
        void writeCachedPage(pageId, { updatedAt: loadedVersion, snapshot: Y.encodeStateAsUpdate(doc) });
        emitSync();
      } catch {
        // Ignore transient network failures; retried on poll.
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  };
  void load(true);
  // once more shortly after opening: the author's last few seconds of typing may still have been on their way to the room
  const again = setTimeout(() => void load(true), 4000);
  const stopPolling = pollWhenVisible(() => void load(true), 180_000, 60_000);
  return {
    awareness,
    checkVersion: () => {
      const version = getUpdatedAt();
      if (version && version !== loadedVersion) void load();
    },
    on: (event: string, fn: (...args: any[]) => void) => (listeners.get(event) ?? listeners.set(event, new Set()).get(event)!).add(fn),
    off: (event: string, fn: (...args: any[]) => void) => listeners.get(event)?.delete(fn),
    destroy: () => {
      stopped = true;
      clearTimeout(again);
      stopPolling();
      awareness.destroy();
    },
  } as unknown as YProvider & { checkVersion: () => void };
}

/**
 * One page: a Yjs document synced through the page's Durable Object. The
 * title and emoji are fields in the same document, so they sync like the
 * body. Mount with `key={pageId}` so each page gets a fresh connection.
 */
export function PageEditor({ workspaceId, workspaceStyle, workspaceArticles, pageId, knownUpdatedAt, me, canEdit, canAdmin, canComment, dark, hideAnnotations, onToggleHideAnnotations, onOpenComments, onTitle, onIcon, onMessage, onEditor, onComment, onError }: Props) {
  const phone = useMediaQuery('(max-width: 48em)', undefined, { getInitialValueInEffect: false });
  // A guest (not signed in) reads a snapshot fetched over HTTP and opens no live connection, so they send
  // nothing to the room and never show up in anyone's list of who is on the page.
  const guest = !me.accountId;
  const knownUpdatedAtRef = useRef(knownUpdatedAt);
  knownUpdatedAtRef.current = knownUpdatedAt;
  const [{ doc, provider, liveMode }] = useState(() => {
    const doc = new Y.Doc();
    if (guest) return { doc, provider: snapshotProvider(doc, pageId, () => knownUpdatedAtRef.current), liveMode: noLiveMode };
    const provider = new YProvider(window.location.host, pageId, doc, {
      party: 'page-room',
      protocol: window.location.protocol === 'https:' ? 'wss' : 'ws',
    });
    // Quiet (batched edits, no cursors) until the room says two or more people are editing.
    const liveMode = attachLiveMode(provider, doc, canEdit);
    return { doc, provider, liveMode };
  });
  const meta = doc.getMap<string>('meta');
  const [title, setTitle] = useState('');
  const titleRef = useRef<HTMLTextAreaElement>(null);
  const [icon, setIcon] = useState('');
  // How the page is typeset ('article': a serif reading layout), kept in the document so everyone sees it.
  const [layout, setLayout] = useState('');
  // Set when the room says the page is past the size limit (editors are locked out of it, admins can trim it).
  const [oversize, setOversize] = useState<{ limit: number } | null>(null);
  const [layoutOpen, setLayoutOpen] = useState(false);
  const [readingSettingsOpen, setReadingSettingsOpen] = useState(false);
  const [readingSettings, setReadingSettings] = useState(loadReadingSettings);
  const [synced, setSynced] = useState(false);
  const [cacheReady, setCacheReady] = useState(false);
  const syncedRef = useRef(false);
  const [peers, setPeers] = useState<Peer[]>([]);
  const [selectedMemberId, setSelectedMemberId] = useState<number | null>(null);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const [viewMode, setViewMode] = useState<'edit' | 'markdown' | 'read'>(() => (takeCreatedPageForEdit(pageId) ? 'edit' : 'read'));

  useEffect(() => {
    const el = titleRef.current;
    if (!el) return;
    const resize = () => {
      el.style.height = 'auto';
      el.style.height = `${el.scrollHeight}px`;
    };
    resize();
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(resize) : null;
    ro?.observe(el);
    window.addEventListener('orientationchange', resize);
    void document.fonts?.ready?.then(resize);
    return () => {
      ro?.disconnect();
      window.removeEventListener('orientationchange', resize);
    };
  }, [title, viewMode, layout]);
  const [markdownOpen, setMarkdownOpen] = useState(false);
  const [markdownDraft, setMarkdownDraft] = useState('');
  const [markdownTab, setMarkdownTab] = useState<'edit' | 'preview'>('edit');
  const [markdownModeText, setMarkdownModeText] = useState('');
  const [markdownModeDirty, setMarkdownModeDirty] = useState(false);
  const [markdownPaneView, setMarkdownPaneView] = useState<'split' | 'write' | 'preview'>('split');
  const [markdownModeBusy, setMarkdownModeBusy] = useState(false);
  const [linkDraft, setLinkDraft] = useState<{ url: string; existingUrl: string; text: string; from: number; to: number } | null>(null);
  const [markdownBusy, setMarkdownBusy] = useState(false);
  const [highlightComments, setHighlightComments] = useState<Comment[]>([]);
  const [hasSelection, setHasSelection] = useState(false);
  const [activeThread, setActiveThread] = useState<string | null>(null);
  const lastDocTextRef = useRef<string>('');
  const hasTextAnchorsRef = useRef(false);
  const pendingAnchorSaves = useRef<Map<string, { start: number; end: number; quote?: string; timer: any }>>(new Map());

  useEffect(() => {
    try {
      localStorage.setItem(READING_SETTINGS_KEY, JSON.stringify(readingSettings));
    } catch {
      // Reading preferences are optional when browser storage is unavailable.
    }
  }, [readingSettings]);

  // What the server already has for each comment, so unchanged positions are never re-sent.
  // Moves are gathered and sent as one request: a single edit can shift every highlight below it.
  const savedAnchors = useRef<Map<string, string>>(new Map());
  const anchorTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const sendAnchors = useCallback(() => {
    clearTimeout(anchorTimer.current);
    const batch = [...pendingAnchorSaves.current].map(([id, v]) => ({ id, start: v.start, end: v.end, quote: v.quote }));
    pendingAnchorSaves.current.clear();
    for (let i = 0; i < batch.length; i += 40) {
      const part = batch.slice(i, i + 40);
      for (const a of part) savedAnchors.current.set(a.id, `${a.start}:${a.end}:${a.quote ?? ''}`);
      api.updateAnchors(pageId, part).catch(() => {});
    }
  }, [pageId]);
  const scheduleAnchorSave = useCallback((cid: string, start: number, end: number, quote?: string) => {
    // Only people who can edit move highlights on the server (they are the ones changing the text).
    if (!canEdit) return;
    if (savedAnchors.current.get(cid) === `${start}:${end}:${quote ?? ''}`) return;
    pendingAnchorSaves.current.set(cid, { start, end, quote, timer: undefined });
    clearTimeout(anchorTimer.current);
    anchorTimer.current = setTimeout(sendAnchors, 5000);
  }, [canEdit, sendAnchors]);

  const flushAnchorSaves = sendAnchors;
  useEffect(() => {
    window.addEventListener('pagehide', sendAnchors);
    return () => {
      window.removeEventListener('pagehide', sendAnchors);
      sendAnchors(); // leaving the page: don't lose highlight moves still waiting
    };
  }, [sendAnchors]);

  useEffect(() => {
    flushAnchorSaves();
    const editorEl = document.querySelector<HTMLElement>('.page .bn-editor');
    if (editorEl) {
      lastDocTextRef.current = getEditorFullText(editorEl);
    }
  }, [viewMode, flushAnchorSaves]);

  useEffect(() => {
    if (synced) {
      const editorEl = document.querySelector<HTMLElement>('.page .bn-editor');
      if (editorEl) {
        lastDocTextRef.current = getEditorFullText(editorEl);
      }
    }
  }, [synced]);

  useEffect(() => {
    const onMeta = () => {
      const t = meta.get('title') ?? '';
      const i = meta.get('icon') ?? '';
      setTitle(t);
      setIcon(i);
      setLayout(meta.get('layout') ?? '');
      // Until the document has synced, `meta` is empty: telling the sidebar then would blank
      // the page's title and icon there for as long as it takes to load.
      if (!syncedRef.current) return;
      onTitle?.(t);
      onIcon?.(i);
    };
    const onSync = (isSynced: boolean) => {
      syncedRef.current = isSynced;
      setSynced(isSynced);
      if (isSynced) {
        onMeta();
        void writeCachedPage(pageId, {
          snapshot: Y.encodeStateAsUpdate(doc),
          ...(knownUpdatedAtRef.current ? { updatedAt: knownUpdatedAtRef.current } : {}),
        });
      }
    };
    const onAwareness = () => {
      const list: Peer[] = [];
      const seenIds = new Set<string>();
      provider.awareness.getStates().forEach((state, id) => {
        const u = state.user as Partial<Person> | undefined;
        const name = u?.name?.trim();
        // only signed-in people are listed (a guest has no account, and connects to nothing anyway)
        if (id !== doc.clientID && u && name && u.accountId?.trim()) {
          const key = u.accountId.trim();
          if (!seenIds.has(key)) {
            seenIds.add(key);
            list.push({ id, accountId: u.accountId?.trim(), name, color: u.color ?? '#888', avatar: u.avatar?.trim() || undefined });
          }
        }
      });
      setPeers(list);
    };
    const onCustom = (message: string) => {
      try {
        const notice = JSON.parse(message) as { type: string; live?: boolean; from?: string; over?: boolean; limit?: number };
        if (notice.type === 'mode') return liveMode.setLive(!!notice.live);
        if (notice.type === 'oversize') return setOversize(notice.over ? { limit: notice.limit ?? 0 } : null);
        // The tab that made a change already has it.
        if (notice.from && notice.from === TAB_ID) return;
        if (notice.type === 'files') window.dispatchEvent(new CustomEvent('cloud-doc-files-changed'));
        onMessage?.(notice.type);
      } catch {
        // Not one of ours.
      }
    };
    let saveCacheTimer: ReturnType<typeof setTimeout> | undefined;
    const onDocUpdate = (_u: Uint8Array, origin: unknown) => {
      if (!syncedRef.current || origin === 'cache') return;
      clearTimeout(saveCacheTimer);
      saveCacheTimer = setTimeout(() => {
        void writeCachedPage(pageId, {
          snapshot: Y.encodeStateAsUpdate(doc),
          updatedAt: Date.now(),
        });
      }, 1500);
    };
    doc.on('update', onDocUpdate);
    if (!guest) {
      void readCachedPage(pageId).then((cached) => {
        if (syncedRef.current || !cached?.snapshot?.byteLength) return;
        Y.applyUpdate(doc, cached.snapshot, 'cache');
        onMeta();
        setCacheReady(true);
      });
    }
    meta.observe(onMeta);
    provider.on('sync', onSync);
    provider.on('custom-message', onCustom);
    provider.awareness.on('change', onAwareness);
    onMeta();
    return () => {
      clearTimeout(saveCacheTimer);
      doc.off('update', onDocUpdate);
      if (syncedRef.current && !guest) {
        void writeCachedPage(pageId, { snapshot: Y.encodeStateAsUpdate(doc) });
      }
      meta.unobserve(onMeta);
      provider.off('sync', onSync);
      provider.off('custom-message', onCustom);
      provider.awareness.off('change', onAwareness);
      liveMode.dispose();
      provider.destroy();
      doc.destroy();
    };
    // The doc and provider live as long as this component (keyed by page).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Flush quiet-mode Yjs edits and D1 web_clips right away when a bookmark card is saved.
  useEffect(() => {
    if (!canEdit || guest) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onBookmarkUpdated = () => {
      liveMode.flush();
      clearTimeout(timer);
      timer = setTimeout(() => {
        void api.syncPageClips(pageId).catch(() => undefined);
      }, 150);
    };
    window.addEventListener('cloud-doc-bookmark-updated', onBookmarkUpdated);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('cloud-doc-bookmark-updated', onBookmarkUpdated);
    };
  }, [liveMode, canEdit, guest, pageId]);

  useEffect(() => {
    if (guest && 'checkVersion' in provider) {
      (provider as { checkVersion: () => void }).checkVersion();
    }
  }, [guest, provider, knownUpdatedAt]);

  // The page's block layouts become a stylesheet that follows the shared document, so everyone sees the same arrangement.
  useEffect(() => {
    const layouts = doc.getMap<string>('layouts');
    const style = document.createElement('style');
    style.setAttribute('data-block-layouts', pageId);
    document.head.appendChild(style);
    const frag = doc.getXmlFragment('document-store');
    const apply = () => { style.textContent = layoutCss(doc); };
    layouts.observe(apply);
    frag.observeDeep(apply); // moving a block changes which blocks are neighbours
    apply();
    return () => {
      layouts.unobserve(apply);
      frag.unobserveDeep(apply);
      style.remove();
    };
  }, [doc, pageId]);

  const editor = useCreateBlockNote(
    ({
      ...withCollaboration({
        schema,
        extensions: [SyntaxHighlightingExtension({ createHighlighter: createCodeHighlighter })],
        collaboration: {
          provider,
          fragment: doc.getXmlFragment('document-store'),
          user: { accountId: me.accountId, name: me.name, color: me.color, avatar: me.avatar },
        },
        // Files go to the uploader's own storage; the server explains if there's none.
        uploadFile: async (file: File) => {
          try {
            return (await api.upload(pageId, file)).url;
          } catch (e) {
            onError(`${file.name}: ${errorText(e)}`);
            throw e;
          }
        },
      }),
    }) as any,
    []
  ) as unknown as Editor;

  useEffect(() => {
    const origUpdate = editor.updateBlock.bind(editor);
    editor.updateBlock = ((blockIdentifier: Parameters<Editor['updateBlock']>[0], update: Parameters<Editor['updateBlock']>[1]) => {
      if (update?.type === 'codeBlock' && update.content === undefined) {
        const cur = editor.getBlock(blockIdentifier as any);
        if (cur && Array.isArray((cur as { content?: unknown }).content)) {
          const converted = inlineWithMarkdownLinks((cur as { content?: unknown }).content);
          if (converted !== (cur as { content?: unknown }).content) {
            return origUpdate(blockIdentifier, { ...update, content: converted as any });
          }
        }
      }
      return origUpdate(blockIdentifier, update);
    }) as Editor['updateBlock'];
    return () => {
      editor.updateBlock = origUpdate;
    };
  }, [editor]);

  const editable = synced && canEdit && viewMode === 'edit' && (!oversize || !!canAdmin);
  // "Last updated": the saved time, moved on by edits made here since the page was opened.
  const [editedAt, setEditedAt] = useState(0);
  useEffect(() => {
    const onUpdate = (_update: Uint8Array, _origin: unknown, _doc: unknown, transaction: { local: boolean }) => {
      if (transaction.local && synced) setEditedAt((at) => (Date.now() - at > 30_000 ? Date.now() : at));
    };
    doc.on('update', onUpdate);
    return () => doc.off('update', onUpdate);
  }, [doc, synced]);
  const updatedAt = Math.max(knownUpdatedAt ?? 0, editedAt);

  const readStats = useMemo(() => {
    if (editable || !synced) return null;
    const plain = doc.getXmlFragment('document-store').toString().replace(/<[^>]+>/g, ' ').trim();
    const words = plain ? plain.split(/\s+/).length : 0;
    if (words < 30) return null;
    return { words, minutes: Math.max(1, Math.round(words / 220)) };
  }, [editable, synced, doc]);
  const fontOverrideClass = readingSettings.fontFamily === 'serif' ? ' is-font-serif' : readingSettings.fontFamily === 'sans' ? ' is-font-sans' : '';

  useEffect(() => {
    for (const sel of document.querySelectorAll('.page .bn-block-content[data-content-type="codeBlock"] select.code-language-select')) {
      if (sel instanceof HTMLSelectElement) sel.disabled = !editable;
    }
  }, [editable]);
  const [saveNote, setSaveNote] = useState('');
  const lastManualSave = useRef(0);
  // The editor's built-in undo (y-undo) ends up with an empty stack here, so the page keeps
  // its own history: one manager for the body, one for the title and icon. Both record every
  // change made in this browser (origin-agnostic) and none made by other people.
  const [undoMeta, undoBody] = useMemo(() => {
    const make = (scope: Y.Map<string> | Y.XmlFragment) => {
      const manager = new Y.UndoManager(scope, { captureTimeout: 600, trackedOrigins: new Set() });
      doc.on('beforeTransaction', (tr: Y.Transaction) => {
        if (tr.local && tr.origin !== manager) manager.trackedOrigins.add(tr.origin);
      });
      return manager;
    };
    return [make(doc.getMap('meta')), make(doc.getXmlFragment('document-store'))] as const;
  }, [doc]);
  const [historyScope, setHistoryScope] = useState<'meta' | 'body'>('body');
  const [, setHistoryRevision] = useState(0);
  useEffect(() => {
    const update = () => setHistoryRevision((revision) => revision + 1);
    const events = ['stack-item-added', 'stack-item-popped', 'stack-cleared'] as const;
    for (const manager of [undoMeta, undoBody]) {
      for (const event of events) manager.on(event, update);
    }
    return () => {
      for (const manager of [undoMeta, undoBody]) {
        for (const event of events) manager.off(event, update);
      }
    };
  }, [undoMeta, undoBody]);
  const activeUndo = historyScope === 'meta' ? undoMeta : undoBody;
  const canUndo = activeUndo.undoStack.length > 0;
  const canRedo = activeUndo.redoStack.length > 0;
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (synced) return setSlow(false);
    const t = setTimeout(() => setSlow(true), 8000);
    return () => clearTimeout(t);
  }, [synced]);

  // Ctrl/Cmd+Z undo, Shift+Z / Ctrl+Y redo, Ctrl/Cmd+S save. Text inside the editor already has
  // its own undo; this covers the title (a plain textarea bound to the shared doc, which loses
  // the browser's undo) and focus anywhere else on the page.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      const key = event.key.toLowerCase();
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (key === 's') {
        event.preventDefault();
        if (!synced) return setSaveNote('Not connected yet');
        flushAnchorSaves();
        if (!canEdit) return setSaveNote('Up to date');
        if (Date.now() - lastManualSave.current < 5000) return setSaveNote('Saved');
        lastManualSave.current = Date.now();
        setSaveNote('Saving…');
        api.saveVersion(pageId).then(
          () => setSaveNote('Saved'),
          (e) => (setSaveNote(''), onError(errorText(e))),
        );
        return;
      }
      const redo = (key === 'z' && event.shiftKey) || key === 'y';
      if (key !== 'z' && key !== 'y') return;
      if (!editable) return;
      if (target?.closest('.comment-editor, .comment-reply-editor, input')) return; // those keep their own history
      event.preventDefault();
      event.stopImmediatePropagation(); // before the editor's own (empty) undo swallows the key
      const isTitle = !!target?.classList.contains('title');
      setHistoryScope(isTitle ? 'meta' : 'body');
      const manager = isTitle ? undoMeta : undoBody;
      if (redo) manager.redo();
      else manager.undo();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [synced, canEdit, editable, pageId, undoMeta, undoBody, flushAnchorSaves, onError]);
  useEffect(() => {
    if (!saveNote || saveNote === 'Saving…') return;
    const t = setTimeout(() => setSaveNote(''), 2500);
    return () => clearTimeout(t);
  }, [saveNote]);
  // A read-only ProseMirror view still takes over mouse selection, and it can only
  // draw a selection while the DOM selection is already inside it. After the comment box
  // took the focus, text could no longer be selected, so no further highlight or comment.
  // Leave the mouse to the browser while reading.
  useEffect(() => {
    if (editable) return;
    const el = document.querySelector<HTMLElement>('.page .bn-editor');
    if (!el) return;
    // (A PDF viewer handles its own mouse, see PdfReader.)
    const keepNative = (event: MouseEvent) => {
      if (!(event.target instanceof Element && event.target.closest('.pdf-pages'))) event.stopPropagation();
    };
    el.addEventListener('mousedown', keepNative, true);
    return () => el.removeEventListener('mousedown', keepNative, true);
  }, [editable, synced]);

  useEffect(() => {
    if (!editable || !synced) return;
    if (!window.matchMedia('(max-width: 48em), (pointer: coarse)').matches) return;
    let raf = 0;
    const timers: number[] = [];

    const keepLineClear = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => {
        if (window.matchMedia('(max-width: 48em)').matches && (window.scrollY !== 0 || window.scrollX !== 0)) {
          window.scrollTo(0, 0);
        }
        const scroller = document.querySelector<HTMLElement>('.main, .shared-main');
        if (!scroller) return;
        const activeEl = document.activeElement;
        const isPageInput = activeEl instanceof HTMLElement && !!activeEl.closest('.page') && (activeEl.matches('textarea, input') || activeEl.classList.contains('title'));
        if (!isPageInput && !editor.isFocused()) return;

        let rect: { top: number; bottom: number } | null = null;
        if (isPageInput) {
          rect = activeEl.getBoundingClientRect();
        } else {
          try {
            rect = editor.prosemirrorView.coordsAtPos(editor.prosemirrorState.selection.head);
          } catch {
            return;
          }
        }
        if (!rect) return;

        const scrollerRect = scroller.getBoundingClientRect();
        const headerBottom = scroller.querySelector<HTMLElement>('.page-header')?.getBoundingClientRect().bottom ?? scrollerRect.top;
        const mobileBar = document.querySelector<HTMLElement>('.bn-mobile-formatting-toolbar');
        const floatingBar = !mobileBar
          ? document.querySelector<HTMLElement>('.bn-link-toolbar, .bn-suggestion-menu')
          : null;
        const vv = window.visualViewport;
        const vvBottom = vv ? vv.offsetTop + vv.height : window.innerHeight;
        const bottomLimit = mobileBar ? Math.min(mobileBar.getBoundingClientRect().top, vvBottom) - 20 : vvBottom - 24;
        const topLimit = headerBottom + 10;

        if (rect.bottom > bottomLimit) {
          scroller.scrollTop += rect.bottom - bottomLimit;
        } else if (rect.top < topLimit) {
          scroller.scrollTop -= topLimit - rect.top;
        }

        if (floatingBar) {
          const barRect = floatingBar.getBoundingClientRect();
          if (barRect.width > 0 && barRect.height > 0 && rect.bottom > barRect.top + 2 && rect.top < barRect.bottom - 2) {
            const needed = rect.bottom - barRect.top + 12;
            if (needed > 0 && rect.top - needed >= topLimit) {
              scroller.scrollTop += needed;
            }
          }
        }
      });
    };

    const scheduleSettle = () => {
      keepLineClear();
      timers.push(window.setTimeout(keepLineClear, 100));
      timers.push(window.setTimeout(keepLineClear, 320));
    };

    const pageEl = document.querySelector<HTMLElement>('.page');
    const onFocusIn = () => scheduleSettle();
    pageEl?.addEventListener('focusin', onFocusIn);

    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (
            node instanceof HTMLElement &&
            (node.matches('.bn-mobile-formatting-toolbar, .bn-link-toolbar, .bn-suggestion-menu') ||
              node.querySelector('.bn-mobile-formatting-toolbar, .bn-link-toolbar, .bn-suggestion-menu'))
          ) {
            keepLineClear();
            return;
          }
        }
      }
    });
    observer.observe(document.body, { childList: true });

    const offChange = editor.onChange(keepLineClear);
    const offSel = editor.onSelectionChange(keepLineClear);
    window.visualViewport?.addEventListener('resize', scheduleSettle);
    window.visualViewport?.addEventListener('scroll', keepLineClear);
    return () => {
      cancelAnimationFrame(raf);
      for (const id of timers) clearTimeout(id);
      pageEl?.removeEventListener('focusin', onFocusIn);
      observer.disconnect();
      offChange();
      offSel();
      window.visualViewport?.removeEventListener('resize', scheduleSettle);
      window.visualViewport?.removeEventListener('scroll', keepLineClear);
    };
  }, [editor, editable, synced]);

  // Kept stable: a new component on each render (cursor moves re-render this)
  // would remount the toolbar between mousedown and click.
  const commentRef = useRef(onComment);
  commentRef.current = onComment;
  const errorRef = useRef(onError);
  errorRef.current = onError;
  const hasComment = !!onComment;
  const handleToolbarComment = useCallback(() => {
    const text = editor.getSelectedText();
    if (text) {
      const sel = window.getSelection();
      const editorEl = document.querySelector<HTMLElement>('.page .bn-editor');
      const offsets = sel?.rangeCount && editorEl ? getSelectionOffsets(editorEl, sel.getRangeAt(0)) : null;
      return commentRef.current?.(
        (offsets?.text || text).slice(0, 2000),
        offsets ? { start: offsets.start, end: offsets.end } : undefined,
        'yellow',
        'highlight'
      );
    }
    const selected = editor.getSelection()?.blocks ?? [editor.getTextCursorPosition().block];
    const imgBlock = selected.find((b) => b.type === 'image' && String((b.props as { url?: string }).url ?? '').trim());
    if (imgBlock) {
      const props = imgBlock.props as { url?: string; caption?: string; name?: string };
      const label = (props.caption || props.name || 'image').trim();
      commentRef.current?.(`Image: ${label}`.slice(0, 2000), { pdfUrl: String(props.url ?? '') }, 'yellow', 'box');
    }
  }, [editor]);
  const toolbar = useCallback(
    () => (
      <ToolbarContent
        editor={editor}
        doc={doc}
        pageId={pageId}
        hasComment={hasComment}
        onError={(m) => errorRef.current?.(m)}
        onOpenLink={(draft) => setLinkDraft(draft)}
        onComment={handleToolbarComment}
        phone={phone}
      />
    ),
    [editor, hasComment, doc, pageId, handleToolbarComment, phone]
  );

  const members = useMemo(() => {
    const ownId = me.accountId?.trim();
    const list: Peer[] = guest ? [] : [{ id: -1, name: me.name, color: me.color, avatar: me.avatar }];
    peers.forEach((peer) => {
      if (!ownId || peer.accountId !== ownId) list.push(peer);
    });
    return list;
  }, [me, peers, guest]);

  // Handed out once the document has loaded, so blocks added from outside
  // (uploads, quotes) land in the real document.
  useEffect(() => {
    onEditor?.(synced ? editor : null);
    return () => onEditor?.(null);
  }, [editor, synced, onEditor]);

  useEffect(() => {
    const load = () => {
      api.comments(pageId).then(
        // A reload must not undo a highlight move that hasn't been saved yet (the saved
        // position and quote are stale, so the edited highlight would stop matching).
        (list) => setHighlightComments(list.map((c) => {
          const moved = pendingAnchorSaves.current.get(c.id);
          return moved ? { ...c, quote_start: moved.start, quote_end: moved.end, quote: moved.quote ?? c.quote } : c;
        })),
        () => setHighlightComments([]),
      );
    };
    load();
    window.addEventListener('cloud-doc-comments-changed', load);
    return () => window.removeEventListener('cloud-doc-comments-changed', load);
  }, [pageId]);

  useEditorSelectionChange(() => setHasSelection(!editor.prosemirrorState.selection.empty), editor);

  // Reading the whole text on every keystroke is only worth it while some highlight can move with it.
  useEffect(() => {
    const has = highlightComments.some((c) => !c.quote_pdf_url && c.quote_start !== null && c.quote_end !== null);
    if (has && !hasTextAnchorsRef.current) {
      const editorEl = document.querySelector<HTMLElement>('.page .bn-editor');
      if (editorEl) lastDocTextRef.current = getEditorFullText(editorEl);
    }
    hasTextAnchorsRef.current = has;
  }, [highlightComments]);

  useEffect(() => {
    const unsub = editor.onChange(() => {
      // Preserve link URLs + descriptions as `[desc](url)` inside code blocks instead of stripping links.
      const walk = (blocks: typeof editor.document) => {
        for (const b of blocks) {
          if (b.type === 'codeBlock' && Array.isArray(b.content) && b.content.some((c: { type?: string }) => c?.type === 'link')) {
            const converted = inlineWithMarkdownLinks(b.content);
            if (converted !== b.content) {
              editor.updateBlock(b, { content: converted as any });
              return true;
            }
          }
          if (b.children?.length && walk(b.children)) return true;
        }
        return false;
      };
      if (walk(editor.document)) return;
      if (!hasTextAnchorsRef.current) return;
      const editorEl = document.querySelector<HTMLElement>('.page .bn-editor');
      if (!editorEl) return;
      const newText = getEditorFullText(editorEl);
      const oldText = lastDocTextRef.current;
      lastDocTextRef.current = newText;
      if (!oldText || oldText === newText) return;

      const change = findTextChange(oldText, newText);
      setHighlightComments((currentList) => {
        let changedAny = false;
        const updated = currentList.map((c) => {
          if (c.quote_pdf_url || c.quote_start === null || c.quote_end === null) return c;
          const { newStart, newEnd, newQuote, changed } = mapHighlight(
            c.quote_start,
            c.quote_end,
            c.quote ?? '',
            change,
            newText
          );
          if (changed) {
            changedAny = true;
            scheduleAnchorSave(c.id, newStart, newEnd, newQuote);
            return { ...c, quote_start: newStart, quote_end: newEnd, quote: newQuote };
          }
          return c;
        });
        return changedAny ? updated : currentList;
      });
    });
    return () => unsub();
  }, [editor, scheduleAnchorSave]);

  useEffect(() => {
    const existingLayer = document.querySelector<HTMLElement>('.editor-highlight-layer');
    if (hideAnnotations) {
      existingLayer?.replaceChildren();
      window.dispatchEvent(new CustomEvent('cloud-doc-margin', { detail: 0 }));
      return;
    }
    const editorEl = document.querySelector<HTMLElement>(`.page .bn-editor`);
    if (!editorEl) return;
    // Overlays don't take the mouse (they'd block selecting text under a highlight), so
    // a plain click on highlighted text is matched against their rects instead.
    let hitRects: { id: string; left: number; top: number; right: number; bottom: number }[] = [];
    const onClick = (event: MouseEvent) => {
      if (event.detail > 1 || window.getSelection()?.toString()) return;
      const hit = hitRects.find((r) => event.clientX >= r.left && event.clientX <= r.right && event.clientY >= r.top && event.clientY <= r.bottom);
      if (hit) window.dispatchEvent(new CustomEvent('cloud-doc-peek-comment', { detail: { id: hit.id, left: event.clientX, top: hit.top, right: hit.right, bottom: hit.bottom, below: true } }));
    };
    editorEl.addEventListener('click', onClick);
    // Finding where each highlight sits means walking the document's text, so that happens
    // when the comments or the text change. Scrolling and resizing only re-read the rects of
    // the ranges found, and only the ones on screen are drawn.
    interface Placed { comment: Comment; range?: Range; el?: HTMLElement; color: string; shape: string }
    let placed: Placed[] = [];
    const resolve = () => {
      placed = [];
      const fullText = highlightComments.length ? getEditorFullText(editorEl) : '';
      const lower = fullText.toLocaleLowerCase();
      for (const comment of highlightComments) {
        if (comment.quote_pdf_url && !comment.quote_page) {
          if (isHtmlComment(comment)) continue;
          const img = findImageInEditor(editorEl, comment.quote_pdf_url);
          if (!img) continue;
          placed.push({
            comment,
            el: img,
            color: COMMENT_COLORS.find((item) => item.value === comment.quote_color)?.color ?? '#facc15',
            shape: comment.quote_shape || 'box',
          });
          continue;
        }
        const needle = comment.quote?.trim();
        if (!needle || comment.quote_pdf_url) continue;
        let range: Range | null = null;
        if (comment.quote_start !== null && comment.quote_end !== null) {
          if (fullText.slice(comment.quote_start, comment.quote_end) === needle) {
            range = createRangeFromOffsets(editorEl, comment.quote_start, comment.quote_end);
          } else {
            const best = findClosestMatch(fullText, needle, comment.quote_start, 600);
            if (best) {
              range = createRangeFromOffsets(editorEl, best.start, best.end);
              // Found again by its text: draw it there, but don't write it back. The offsets
              // shift whenever embedded content (PDF text, equations) finishes rendering.
              comment.quote_start = best.start;
              comment.quote_end = best.end;
            } else if (comment.quote_start < fullText.length && comment.quote_end > comment.quote_start) {
              range = createRangeFromOffsets(editorEl, Math.max(0, comment.quote_start), Math.min(fullText.length, comment.quote_end));
            }
          }
        } else {
          const idx = lower.indexOf(needle.toLocaleLowerCase());
          if (idx >= 0) {
            range = createRangeFromOffsets(editorEl, idx, idx + needle.length);
            scheduleAnchorSave(comment.id, idx, idx + needle.length); // first time only: it had no position
            comment.quote_start = idx;
            comment.quote_end = idx + needle.length;
          }
        }
        if (!range) continue;
        placed.push({
          comment,
          range,
          color: COMMENT_COLORS.find((item) => item.value === comment.quote_color)?.color ?? '#facc15',
          shape: comment.quote_shape || 'highlight',
        });
      }
    };
    let layer = document.querySelector<HTMLElement>('.editor-highlight-layer');
    if (!layer) {
      layer = document.createElement('div');
      layer.className = 'editor-highlight-layer';
      document.body.appendChild(layer);
    }
    // Two parts: the highlight shapes, redrawn on every paint, and the margin cards, which are kept.
    const overlayLayer = document.createElement('div');
    const marginLayer = document.createElement('div');
    layer.replaceChildren(overlayLayer, marginLayer);
    const margin = new Map<string, HTMLButtonElement>();
    const rectsFor = (item: Placed): DOMRect[] => {
      if (item.el) {
        const r = item.el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 ? [r] : [];
      }
      return item.range ? Array.from(item.range.getClientRects()) : [];
    };
    const paint = () => {
      hitRects = [];
      const fragment = document.createDocumentFragment();
      const viewport = window.innerHeight;
      for (const item of placed) {
        const { comment, color, shape, el } = item;
        for (const rect of rectsFor(item)) {
          if (!rect.width || !rect.height || rect.bottom < 0 || rect.top > viewport) continue;
          const overlay = document.createElement('div');
          overlay.className = `editor-comment-highlight-overlay shape-${shape}${el ? ' is-image' : ''}${comment.thread_id === activeThread ? ' is-active' : ''}`;
          overlay.dataset.threadId = comment.thread_id;
          overlay.dataset.commentId = comment.id;
          const imageBg = el && shape === 'highlight' ? `;box-shadow:inset 0 0 0 3px ${color}` : '';
          overlay.style.cssText = `left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px;--highlight-color:${color}${shape === 'highlight' && !el ? `;background:${color}36` : imageBg}`;
          hitRects.push({ id: comment.id, left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom });
          fragment.appendChild(overlay);
        }
      }
      // The right margin: for each highlight with written comments, a short card (who said what, and how many
      // replies) beside the text it is about. Clicking one opens the full card in the panel. Where the margin is
      // too narrow for cards, a numbered bubble stands in.
      // The margin comments live in the layout's right column (see .right-col), which the open panel replaces. With
      // no such column (a small window) there is only the numbered bubble beside the text.
      const column = document.querySelector<HTMLElement>('.right-col');
      const columnRect = column?.getBoundingClientRect();
      const showCards = !!columnRect && columnRect.width >= 240 && !column?.classList.contains('has-panel');
      const hideAll = !!column?.classList.contains('has-panel');
      const editorRect = editorEl.getBoundingClientRect();
      const contentRight = editorRect.right - (parseFloat(getComputedStyle(editorEl).paddingRight) || 0);
      const left = showCards ? columnRect!.left + 8 : contentRight + 10;
      const room = showCards ? columnRect!.width - 16 : 0;
      const entries: { thread: string; commentId: string; top: number; height: number }[] = [];
      const seen = new Set<string>();
      for (const item of placed) {
        const { comment } = item;
        if (seen.has(comment.thread_id)) continue;
        const first = rectsFor(item)[0];
        if (!first || first.bottom < 0 || first.top > viewport) continue;
        seen.add(comment.thread_id);
        entries.push({ thread: comment.thread_id, commentId: comment.id, top: first.top, height: first.height });
      }
      // highlights on PDFs or HTML viewers: beside the mark inside the viewer, while it is in view
      for (const c of highlightComments) {
        if (!c.quote_pdf_url || c.id !== c.thread_id || seen.has(c.thread_id)) continue;
        if (isHtmlComment(c)) {
          const rect = getHtmlHighlightViewportRect(c.thread_id);
          if (!rect || rect.bottom < 0 || rect.top > viewport) continue;
          seen.add(c.thread_id);
          entries.push({ thread: c.thread_id, commentId: c.id, top: rect.top, height: rect.height });
          continue;
        }
        const mark = document.querySelector<HTMLElement>(`.pdf-highlight[data-thread-id="${CSS.escape(c.thread_id)}"]`);
        const rect = mark?.getBoundingClientRect();
        const clip = mark?.closest('.pdf-pages')?.getBoundingClientRect();
        if (!rect || !clip || rect.bottom < clip.top || rect.top > clip.bottom || rect.bottom < 0 || rect.top > viewport) continue;
        seen.add(c.thread_id);
        entries.push({ thread: c.thread_id, commentId: c.id, top: rect.top, height: rect.height });
      }
      if (hideAll) entries.length = 0;
      entries.sort((x, y) => x.top - y.top);
      const CARD = 74;
      const outlineRect = document.querySelector<HTMLElement>('.outline-float')?.getBoundingClientRect();
      let nextFree = showCards && outlineRect && outlineRect.width > 0 ? outlineRect.bottom + 12 : -Infinity;
      const wanted = new Set<string>();
      for (const entry of entries) {
        const written = highlightComments.filter((c) => c.thread_id === entry.thread && c.body.trim()).sort((x, y) => x.created_at - y.created_at);
        if (!written.length) continue;
        const root = highlightComments.find((c) => c.id === entry.thread);
        const active = entry.thread === activeThread;
        const cardMode = showCards;
        const key = `${cardMode ? 'card' : 'bubble'}:${entry.thread}`;
        let top = entry.top + entry.height / 2 - (cardMode ? CARD / 2 : 11);
        if (cardMode) {
          top = Math.max(top, nextFree);
          nextFree = top + CARD + 8;
          if (top > viewport) continue;
        }
        wanted.add(key);
        // These are updated in place, never rebuilt: a click is a mouse-down and a mouse-up on the same element,
        // and repainting between them (a hover animation ending, a scroll) used to swallow the click.
        let el = margin.get(key);
        if (!el) {
          el = document.createElement('button');
          el.type = 'button';
          el.addEventListener('click', () => {
            if (!el!.dataset.commentId) return;
            const r = el!.getBoundingClientRect();
            window.dispatchEvent(new CustomEvent('cloud-doc-peek-comment', { detail: { id: el!.dataset.commentId, left: r.left, top: r.top, right: r.right, bottom: r.bottom } }));
          });
          margin.set(key, el);
          marginLayer.appendChild(el);
        }
        el.dataset.commentId = entry.commentId;
        el.classList.toggle('is-active', active);
        if (cardMode) {
          el.className = `comment-brief${active ? ' is-active' : ''}`;
          el.style.cssText = `left:${left}px;top:${top}px;width:${Math.min(room, 340)}px;min-height:${CARD}px;--brief-color:${COMMENT_COLORS.find((item) => item.value === root?.quote_color)?.color ?? '#facc15'}`;
          const quoteSnippet = (root?.quote ?? '').replace(/\s+/g, ' ').trim();
          const authorName = written[0]!.author_name;
          const bodySnippet = briefText(written[0]!.body);
          const timeLabel = timeAgo(written[0]!.created_at);
          const label = `${quoteSnippet}\u0000${authorName}\u0000${bodySnippet}\u0000${timeLabel}\u0000${written.length}`;
          if (el.dataset.label !== label) {
            el.dataset.label = label;
            const parts: HTMLElement[] = [];
            if (quoteSnippet) {
              const qEl = document.createElement('span');
              qEl.className = 'comment-brief-quote';
              qEl.textContent = `“${quoteSnippet}”`;
              parts.push(qEl);
            }
            const head = document.createElement('span');
            head.className = 'comment-brief-head';
            const who = document.createElement('b');
            who.textContent = authorName;
            const time = document.createElement('span');
            time.className = 'comment-brief-time';
            time.textContent = timeLabel;
            const count = document.createElement('em');
            count.textContent = String(written.length);
            head.replaceChildren(who, time, count);
            parts.push(head);
            const said = document.createElement('span');
            said.className = 'comment-brief-body';
            said.textContent = bodySnippet;
            parts.push(said);
            el.replaceChildren(...parts);
            el.setAttribute('aria-label', `${quoteSnippet ? `"${quoteSnippet}" — ` : ''}Comment by ${authorName}: ${bodySnippet}`);
          }
        } else {
          el.className = `comment-bubble${active ? ' is-active' : ''}`;
          el.style.cssText = `left:${Math.min(contentRight + 8, window.innerWidth - 40)}px;top:${top}px`;
          el.dataset.label = '';
          el.textContent = String(written.length);
          el.setAttribute('aria-label', `${written.length} comment${written.length === 1 ? '' : 's'}`);
        }
      }
      for (const [key, el] of margin) {
        if (wanted.has(key)) continue;
        el.remove();
        margin.delete(key);
      }
      overlayLayer.replaceChildren(fragment);
    };
    // A pointer over highlighted text says it can be opened.
    const onMove = (event: MouseEvent) => {
      const over = hitRects.some((r) => event.clientX >= r.left && event.clientX <= r.right && event.clientY >= r.top && event.clientY <= r.bottom);
      editorEl.classList.toggle('over-highlight', over);
    };
    editorEl.addEventListener('mousemove', onMove);
    // Tell the Highlights panel where each highlight is in the document (its order by position).
    let publishedPositions = '';
    let publishedMargin = -1;
    const publishPositions = () => {
      const base = editorEl.getBoundingClientRect().top;
      const map: Record<string, number> = {};
      for (const item of placed) {
        const r = item.el ? item.el.getBoundingClientRect() : (item.range?.getClientRects()[0] ?? item.range?.getBoundingClientRect());
        if (r) map[item.comment.thread_id] = Math.round(r.top - base);
      }
      for (const c of highlightComments) {
        if (!c.quote_pdf_url || c.id !== c.thread_id) continue;
        if (isHtmlComment(c)) {
          const rect = getHtmlHighlightViewportRect(c.thread_id);
          if (rect) map[c.thread_id] = Math.round(rect.top - base);
          continue;
        }
        const mark = document.querySelector<HTMLElement>(`.pdf-highlight[data-thread-id="${CSS.escape(c.thread_id)}"]`);
        if (mark) map[c.thread_id] = Math.round(mark.getBoundingClientRect().top - base);
      }
      const withWords = Object.keys(map).filter((id) => highlightComments.some((c) => c.thread_id === id && c.body.trim())).length;
      if (withWords !== publishedMargin) {
        publishedMargin = withWords;
        window.dispatchEvent(new CustomEvent('cloud-doc-margin', { detail: withWords }));
      }
      const text = JSON.stringify(map);
      if (text === publishedPositions) return;
      publishedPositions = text;
      highlightPositions.current = map;
      window.dispatchEvent(new CustomEvent('cloud-doc-highlight-positions'));
    };
    let frame = 0;
    let needResolve = false;
    const schedule = (again = false) => {
      needResolve ||= again;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const changed = needResolve;
        if (needResolve) resolve();
        needResolve = false;
        paint();
        if (changed) publishPositions();
      });
    };
    resolve();
    paint();
    publishPositions();
    // Anything that moves the text (scrolling the page, resizing, the side panel opening or
    // closing, images loading) repaints; edits find the highlights again first.
    const onScroll = (event: Event) => {
      const t = event.target;
      if (t === document || (t instanceof Node && (t.contains(editorEl) || editorEl.contains(t)))) schedule();
    };
    const repaint = () => schedule();
    const marksDrawn = () => requestAnimationFrame(() => { publishPositions(); schedule(); });
    window.addEventListener('cloud-doc-marks-drawn', marksDrawn);
    // Layout has just changed when this runs: find the highlights again, then tell the panel where they are.
    const observer = new ResizeObserver(() => {
      schedule(true);
    });
    observer.observe(editorEl);
    const layout = editorEl.closest('.page-layout');
    if (layout) observer.observe(layout);
    window.addEventListener('resize', repaint);
    document.addEventListener('scroll', onScroll, true);
    const onTransition = (event: Event) => {
      if (!(event.target instanceof Node && layer.contains(event.target))) schedule();
    };
    const onMediaLoad = (event: Event) => {
      if (event.target instanceof HTMLImageElement) schedule(true);
    };
    editorEl.addEventListener('load', onMediaLoad, true);
    window.addEventListener('transitionend', onTransition, true);
    const unsubscribe = editor.onChange(() => schedule(true));
    return () => {
      cancelAnimationFrame(frame);
      unsubscribe();
      editorEl.removeEventListener('load', onMediaLoad, true);
      editorEl.removeEventListener('click', onClick);
      editorEl.removeEventListener('mousemove', onMove);
      editorEl.classList.remove('over-highlight');
      observer.disconnect();
      window.removeEventListener('resize', repaint);
      window.removeEventListener('cloud-doc-marks-drawn', marksDrawn);
      document.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('transitionend', onTransition, true);
      layer.replaceChildren();
      margin.clear();
    };
  }, [highlightComments, synced, activeThread, editor, scheduleAnchorSave, editable, hideAnnotations]);

  // Jump to a search result: find the matching occurrence in the page text, scroll to it and mark it.
  useEffect(() => {
    if (!synced) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fold = (t: string) => Array.from(t, (c) => { const b = c.normalize('NFD')[0] ?? c; const l = b.toLowerCase(); return l.length === b.length ? l : b; }).join('');
    let current: ReturnType<typeof takeFind> = null;
    const run = (attempt = 0) => {
      const request = current ?? takeFind(pageId);
      current = request;
      const editorEl = document.querySelector<HTMLElement>('.page .bn-editor');
      if (!request || !editorEl) return;
      const text = getEditorFullText(editorEl);
      const folded = fold(text);
      const escape = (w: string) => fold(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // No word-start check: this text has no gaps between blocks, so a word starting a block looks mid-word.
      // The occurrence number can then differ from the server's, which is why the context is compared too.
      const pattern = new RegExp(`(?:${request.words.map(escape).join('|')})[\\p{L}\\p{N}]*`, 'gu');
      const found = [...folded.matchAll(pattern)].map((m) => ({ start: m.index!, end: m.index! + m[0].length }));
      const alnum = (t: string) => fold(t).replace(/[^\p{L}\p{N}]+/gu, '');
      const ctx = alnum(request.before).slice(-10);
      const sameContext = (at: { start: number }) => !ctx || alnum(text.slice(Math.max(0, at.start - 60), at.start)).endsWith(ctx);
      // The counts can differ a little (embedded content adds text), so check the context too.
      const exact = found[request.n] && sameContext(found[request.n]!) ? found[request.n] : found.find(sameContext);
      // The document renders in pieces after it syncs; until the right occurrence shows up, try again.
      if (!exact && attempt < 12) return void setTimeout(() => run(attempt + 1), 250);
      const hit = exact ?? found[0];
      current = null;
      if (!hit) return;
      const range = createRangeFromOffsets(editorEl, hit.start, hit.end);
      if (!range) return;
      const target = range.startContainer.nodeType === Node.TEXT_NODE ? range.startContainer.parentElement : (range.startContainer as Element);
      target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      const registry = (CSS as unknown as { highlights?: Map<string, unknown> }).highlights;
      const HighlightCtor = (window as unknown as { Highlight?: new (...r: Range[]) => unknown }).Highlight;
      if (registry && HighlightCtor) {
        registry.set('search-hit', new HighlightCtor(range));
        clearTimeout(timer);
        timer = setTimeout(() => registry.delete('search-hit'), 5000);
      } else {
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      }
    };
    // The page may still be laying out (images, PDFs), so wait a beat.
    const later = () => setTimeout(() => run(), 250);
    const first = later();
    window.addEventListener('cloud-doc-find', later);
    return () => {
      clearTimeout(first);
      clearTimeout(timer);
      window.removeEventListener('cloud-doc-find', later);
    };
  }, [synced, pageId]);

  useEffect(() => {
    const saveOrOpen = (
      text: string,
      anchor: { page?: number; rects?: number[][]; pdfUrl: string; pdfFingerprint?: string; start?: number; end?: number },
      color?: string,
      shape?: string,
      instant?: boolean
    ) => {
      if (instant) {
        api.addComment(pageId, '', {
          quote: text,
          ...(anchor.page !== undefined ? { quotePage: anchor.page } : {}),
          ...(anchor.rects !== undefined ? { quoteRects: anchor.rects } : {}),
          quotePdfUrl: anchor.pdfUrl,
          ...(anchor.pdfFingerprint ? { quotePdfFingerprint: anchor.pdfFingerprint } : {}),
          ...(anchor.start !== undefined ? { quoteStart: anchor.start } : {}),
          ...(anchor.end !== undefined ? { quoteEnd: anchor.end } : {}),
          quoteColor: color,
          quoteShape: shape,
        }).then(() => {
          window.dispatchEvent(new CustomEvent('cloud-doc-comments-changed'));
        }).catch((err) => onError(errorText(err)));
      } else {
        onComment?.(text, anchor, color, shape);
      }
    };
    const onPdfComment = (event: Event) => {
      const detail = (event as CustomEvent<{
        text: string;
        page: number;
        rects: number[][];
        pdfUrl: string;
        pdfFingerprint?: string;
        color?: string;
        shape?: string;
        instant?: boolean;
      }>).detail;
      if (!detail?.text) return;
      saveOrOpen(
        detail.text,
        { page: detail.page, rects: detail.rects, pdfUrl: detail.pdfUrl, ...(detail.pdfFingerprint ? { pdfFingerprint: detail.pdfFingerprint } : {}) },
        detail.color,
        detail.shape,
        detail.instant
      );
    };
    const onHtmlComment = (event: Event) => {
      const detail = (event as CustomEvent<{
        text: string;
        start: number;
        end: number;
        pdfUrl: string;
        pdfFingerprint?: string;
        color?: string;
        shape?: string;
        instant?: boolean;
      }>).detail;
      if (!detail?.text) return;
      saveOrOpen(
        detail.text,
        { start: detail.start, end: detail.end, pdfUrl: detail.pdfUrl, ...(detail.pdfFingerprint ? { pdfFingerprint: detail.pdfFingerprint } : {}) },
        detail.color,
        detail.shape,
        detail.instant
      );
    };
    window.addEventListener('cloud-doc-pdf-comment', onPdfComment);
    window.addEventListener('cloud-doc-html-comment', onHtmlComment);
    return () => {
      window.removeEventListener('cloud-doc-pdf-comment', onPdfComment);
      window.removeEventListener('cloud-doc-html-comment', onHtmlComment);
    };
  }, [onComment, pageId, onError]);

  useEffect(() => {
    let clearTimer: ReturnType<typeof setTimeout> | undefined;
    const showEditorAnnotation = (event: Event) => {
      const detail = (event as CustomEvent<{ id?: string; text?: string; start?: number; end?: number; imageUrl?: string; ack?: { ok: boolean } }>).detail;
      if (!detail) return;
      const editorEl = document.querySelector<HTMLElement>(`.page .bn-editor`);
      if (!editorEl) return;
      const comment = detail.id ? highlightComments.find((c) => c.id === detail.id || c.thread_id === detail.id) : undefined;
      if (comment && isHtmlComment(comment)) {
        window.dispatchEvent(new CustomEvent('cloud-doc-show-html-annotation', {
          detail: {
            id: comment.thread_id,
            pdfUrl: comment.quote_pdf_url ?? undefined,
            pdfFingerprint: comment.quote_pdf_fingerprint ?? undefined,
            ack: detail.ack,
          },
        }));
        return;
      }
      const imgUrl = comment?.quote_pdf_url || detail.imageUrl;
      if (imgUrl && !comment?.quote_page) {
        const img = findImageInEditor(editorEl, imgUrl);
        if (!img) return;
        if (detail.ack) detail.ack.ok = true;
        img.scrollIntoView({ block: 'center', behavior: 'smooth' });
        setActiveThread(comment?.thread_id ?? detail.id ?? null);
        clearTimeout(clearTimer);
        clearTimer = setTimeout(() => setActiveThread(null), 2500);
        return;
      }
      const fullText = getEditorFullText(editorEl);
      const rawStart = comment?.quote_start ?? detail.start ?? null;
      const rawEnd = comment?.quote_end ?? detail.end ?? null;
      let range: Range | null = null;
      if (rawStart !== null && rawEnd !== null && rawEnd > rawStart && rawStart < fullText.length) {
        range = createRangeFromOffsets(editorEl, Math.max(0, rawStart), Math.min(fullText.length, rawEnd));
      } else {
        const needle = (comment?.quote ?? detail.text ?? '').replace(/\s+/g, ' ').trim();
        const near = needle ? findClosestMatch(fullText, needle, 0, Number.MAX_SAFE_INTEGER) : null;
        if (near) range = createRangeFromOffsets(editorEl, near.start, near.end);
      }
      if (!range) return;
      if (detail.ack) detail.ack.ok = true;
      // The overlays are fixed-position, so scroll the anchored range into center view, then flash the highlight.
      const target = range.startContainer.nodeType === Node.TEXT_NODE ? range.startContainer.parentElement : (range.startContainer as Element);
      target?.scrollIntoView({ block: 'center', behavior: 'smooth' });
      setActiveThread(comment?.thread_id ?? detail.id ?? null);
      clearTimeout(clearTimer);
      clearTimer = setTimeout(() => setActiveThread(null), 2500);
    };
    window.addEventListener('cloud-doc-show-editor-annotation', showEditorAnnotation);
    return () => {
      clearTimeout(clearTimer);
      window.removeEventListener('cloud-doc-show-editor-annotation', showEditorAnnotation);
    };
  }, [highlightComments]);

  const articlesRef = useRef(workspaceArticles);
  articlesRef.current = workspaceArticles;

  const getCitationItems = useCallback(
    async (rawQuery: string) => {
      if (!workspaceId) return [];
      const needle = rawQuery.replace(/^\[+/, '').replace(/^\.{1,2}\//, '').replace(/^\//, '').replace(/\.md$/i, '').replace(/\]+$/, '').trim().toLocaleLowerCase();
      const map = new Map<string, WorkspaceArticle>();
      for (const a of articlesRef.current ?? []) map.set(a.id, a);
      const match = (a: WorkspaceArticle) => a.id !== pageId && (!needle || a.title.toLocaleLowerCase().includes(needle) || a.project.toLocaleLowerCase().includes(needle));
      let candidates = [...map.values()].filter(match);
      if (needle && candidates.length === 0) {
        try {
          const hits = await api.search(workspaceId, needle, 'titles');
          for (const h of hits) {
            if (h.kind === 'page' && !map.has(h.id)) map.set(h.id, { id: h.id, title: h.title || 'Untitled', project: '' });
          }
          candidates = [...map.values()].filter(match);
        } catch {
          /* fall back to cached workspace pages */
        }
      }
      return candidates.slice(0, 15).map((item) => ({
        title: `[./${item.title || 'Untitled'}.md]`,
        subtext: item.project ? `Cite article in ${item.project}` : 'Cite article',
        group: 'Article citations',
        icon: <IconFileText size={16} />,
        onItemClick: () => {
          editor.insertInlineContent([
            { type: 'link', href: href.workspace(workspaceId, item.id), content: `[./${item.title || 'Untitled'}.md]` },
            ' ',
          ]);
        },
      }));
    },
    [workspaceId, workspaceArticles, pageId, editor]
  );

  const handleCitationClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;
      const follow = !editable || event.metaKey || event.ctrlKey;
      const anchor = target.closest('a');
      if (anchor) {
        const rawHref = anchor.getAttribute('href') ?? '';
        try {
          const url = new URL(rawHref, window.location.origin);
          if (url.origin === window.location.origin && /^\/w\/[\w-]+\/p\/[\w-]+/.test(url.pathname)) {
            if (!follow && !/^\[(?:\.\.?\/)?[^\]]+\.md\]$/i.test((anchor.textContent ?? '').trim())) return;
            if (!follow) return;
            event.preventDefault();
            navigate(url.pathname + url.search);
            return;
          }
        } catch {
          /* check relative .md href below */
        }
        if (follow && rawHref && !/^(?:https?|mailto):/i.test(rawHref) && rawHref.toLowerCase().includes('.md')) {
          const key = citationKey(rawHref);
          const match = workspaceArticles?.find((a) => citationKey(a.title) === key);
          if (match && workspaceId) {
            event.preventDefault();
            navigate(href.workspace(workspaceId, match.id));
            return;
          }
        }
      }
      if (!follow) return;
      const inline = target.closest('.bn-inline-content');
      if (!inline) return;
      const sel = window.getSelection();
      if (sel && !sel.isCollapsed) return;
      const text = inline.textContent ?? '';
      const pointOffset = inlineTextOffsetAtPoint(inline, event.clientX, event.clientY);
      let offset = pointOffset;
      if (offset === null && sel && sel.rangeCount > 0 && inline.contains(sel.anchorNode)) {
        const range = sel.getRangeAt(0);
        const pre = document.createRange();
        pre.selectNodeContents(inline);
        pre.setEnd(range.startContainer, range.startOffset);
        offset = pre.toString().length;
      }

      if (!anchor && offset !== null) {
        const clickedKw = keywordAtTextOffset(text, offset);
        if (clickedKw) {
          event.preventDefault();
          window.dispatchEvent(new CustomEvent('cloud-doc-filter-keyword', { detail: { keyword: clickedKw } }));
          return;
        }
      }

      if (!workspaceId || !workspaceArticles?.length) return;
      const matchedKey = citedTargetFromText(text, offset ?? 0);
      if (!matchedKey) return;
      const article = workspaceArticles.find((a) => citationKey(a.title) === matchedKey);
      if (article) {
        event.preventDefault();
        navigate(href.workspace(workspaceId, article.id));
      }
    },
    [editable, workspaceId, workspaceArticles]
  );

  // Highlight #keyword tokens cleanly using CSS Custom Highlight API when supported
  useEffect(() => {
    const HighlightCtor = (globalThis as { Highlight?: new (...ranges: Range[]) => unknown }).Highlight;
    const cssHighlights = (globalThis.CSS as { highlights?: Map<string, unknown> } | undefined)?.highlights;
    if (!synced || typeof HighlightCtor !== 'function' || !cssHighlights) return;
    const editorEl = document.querySelector<HTMLElement>('.page .bn-editor');
    if (!editorEl) return;

    let frame = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const updateHighlights = () => {
      const targetEl = document.querySelector<HTMLElement>('.page .bn-editor');
      if (!targetEl) return;
      const ranges: Range[] = [];
      const walker = document.createTreeWalker(targetEl, NodeFilter.SHOW_TEXT);
      let node: Node | null;
      while ((node = walker.nextNode())) {
        const parentEl = node.parentElement;
        if (!parentEl || parentEl.closest('a, code, pre, .pdf-reader, .html-reader')) continue;
        const val = node.nodeValue ?? '';
        KEYWORD_TAG_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = KEYWORD_TAG_RE.exec(val)) !== null) {
          const start = (m.index ?? 0) + (m[1]?.length ?? 0);
          const end = start + 1 + m[2]!.length;
          const r = document.createRange();
          r.setStart(node, start);
          r.setEnd(node, end);
          ranges.push(r);
        }
      }
      if (ranges.length) cssHighlights.set('cloud-doc-keyword', new HighlightCtor(...ranges));
      else cssHighlights.delete('cloud-doc-keyword');
    };
    const schedule = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = 0;
        updateHighlights();
      });
    };

    updateHighlights();
    schedule();
    timer = setTimeout(updateHighlights, 80);
    const observer = new MutationObserver(schedule);
    observer.observe(editorEl, { childList: true, subtree: true, characterData: true });
    const unsub = editor.onChange(schedule);
    return () => {
      if (frame) cancelAnimationFrame(frame);
      clearTimeout(timer);
      observer.disconnect();
      unsub();
      cssHighlights.delete('cloud-doc-keyword');
    };
  }, [editor, synced, pageId, editable]);

  const handleKeywordHover = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      const el = event.currentTarget;
      if (editable && !event.metaKey && !event.ctrlKey) {
        if (el.style.cursor) el.style.cursor = '';
        return;
      }
      const target = event.target as HTMLElement | null;
      const inline = target?.closest('.bn-inline-content');
      if (!inline || target?.closest('a')) {
        if (el.style.cursor) el.style.cursor = '';
        return;
      }
      const offset = inlineTextOffsetAtPoint(inline, event.clientX, event.clientY);
      const hit = offset !== null ? keywordAtTextOffset(inline.textContent ?? '', offset) : null;
      el.style.cursor = hit ? 'pointer' : '';
    },
    [editable]
  );

  const applyMarkdownToDocument = useCallback(
    async (sourceMarkdown: string) => {
      const parsed = await parseMarkdownWithLatex(editor as any, sourceMarkdown);
      editor.replaceBlocks(
        editor.document,
        parsed.length ? parsed : [{ type: 'paragraph', content: '' } as any]
      );
    },
    [editor]
  );

  const switchViewMode = useCallback(
    async (nextMode: 'edit' | 'markdown' | 'read') => {
      if (nextMode === viewMode) return;
      if (nextMode === 'markdown') {
        if (!canEdit || !synced) return;
        setMarkdownModeText(blocksToMarkdown(editor.document as any));
        setMarkdownModeDirty(false);
        setMarkdownPaneView(phone ? 'write' : 'split');
        setViewMode('markdown');
        return;
      }
      if (viewMode === 'markdown' && markdownModeDirty && !markdownModeBusy) {
        setMarkdownModeBusy(true);
        try {
          await applyMarkdownToDocument(markdownModeText);
          setMarkdownModeDirty(false);
        } catch (err) {
          onError?.(errorText(err));
          setMarkdownModeBusy(false);
          return;
        } finally {
          setMarkdownModeBusy(false);
        }
      }
      setViewMode(nextMode);
    },
    [viewMode, canEdit, synced, editor, phone, markdownModeDirty, markdownModeBusy, applyMarkdownToDocument, markdownModeText, onError]
  );

  const phoneFloatingUIOptions = useMemo(
    () => (phone ? { useFloatingOptions: { placement: 'bottom-start' as const } } : undefined),
    [phone]
  );

  return (
    <div
      className={`${synced || cacheReady ? 'page' : 'page is-loading'}${layout === 'article' ? ' is-article' : ''}${!editable && synced ? ' is-reading' : ''}${fontOverrideClass}`}
      aria-busy={!synced && !cacheReady}
      onClick={handleCitationClick}
      onMouseMove={handleKeywordHover}
      onMouseLeave={(e) => { e.currentTarget.style.cursor = ''; }}
      onCopyCapture={(event) => {
        if (viewMode === 'markdown') return;
        const active = document.activeElement;
        if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return;
        let selected: { blocks?: any[] } | undefined;
        try {
          selected = editor.getSelection() as { blocks?: any[] } | undefined;
        } catch {
          return;
        }
        if (selected?.blocks?.length && blocksContainLatex(selected.blocks)) {
          const md = blocksToMarkdown(selected.blocks as any);
          if (md && event.clipboardData) {
            event.preventDefault();
            event.clipboardData.setData('text/plain', md);
          }
        }
      }}
      onPasteCapture={(event) => {
        if (!editable) return;
        const active = document.activeElement;
        if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) return;
        let current: { id: string; type: string; content?: unknown } | undefined;
        try {
          current = editor.getTextCursorPosition().block as { id: string; type: string; content?: unknown };
        } catch {
          return;
        }
        const html = event.clipboardData?.getData('text/html') ?? '';
        const plain = event.clipboardData?.getData('text/plain') ?? '';
        const files = [...(event.clipboardData?.files ?? [])];
        if (isInTableCell(editor)) {
          const imgFiles = files.filter((f) => f.type.startsWith('image/'));
          if (imgFiles.length) {
            event.preventDefault();
            event.stopPropagation();
            uploadAndInsertCellImages(editor, pageId, imgFiles, onError);
            return;
          }
          if (html && !/<table\b/i.test(html) && /<img\b/i.test(html)) {
            const docHtml = new DOMParser().parseFromString(html, 'text/html');
            const imgs = [...docHtml.body.querySelectorAll('img')];
            const items = imgs
              .map((img) => ({ url: imageSrcFromElement(img), name: (img.getAttribute('alt') ?? '').trim() || 'image' }))
              .filter((x) => x.url);
            if (items.length) {
              event.preventDefault();
              event.stopPropagation();
              editor.insertInlineContent(items.map((x) => ({ type: 'inline-image' as const, props: { url: x.url, name: x.name, width: 180 } })));
              return;
            }
          }
        }
        if (current?.type === 'codeBlock') {
          if (!html) return;
          const converted = htmlLinksToMarkdown(html);
          if (!converted) return;
          event.preventDefault();
          event.stopPropagation();
          editor.insertInlineContent([{ type: 'text', text: converted, styles: {} }]);
          return;
        }
        if (html && /<table\b/i.test(html) && /<img\b/i.test(html)) {
          event.preventDefault();
          event.stopPropagation();
          const anchorId = current.id;
          const isEmptyPara = current.type === 'paragraph' && (!Array.isArray(current.content) || current.content.length === 0);
          void blocksFromHtmlWithTableImages(editor, html).then(({ blocks: parsedBlocks, columnGroups }) => {
            if (!parsedBlocks.length) return;
            let inserted: { id: string }[] = [];
            if (isEmptyPara) {
              inserted = editor.replaceBlocks([anchorId], parsedBlocks).insertedBlocks;
            } else {
              inserted = editor.insertBlocks(parsedBlocks, anchorId, 'after');
            }
            for (const group of columnGroups) {
              const firstId = inserted[group[0]!]?.id;
              if (!firstId) continue;
              for (let k = 1; k < group.length; k++) {
                const nextId = inserted[group[k]!]?.id;
                if (nextId) dropBeside(editor, doc, nextId, firstId, 'right');
              }
            }
          });
          return;
        }

        // Google AI Mode / KaTeX / MathJax / literal LaTeX inside rich HTML clipboard content
        const hasMathInHtml = html && (
          /<annotation\b[^>]*encoding=["']application\/x-tex["']|class=["'][^"']*\bkatex\b|mjx-container|data-math=|data-tex=/i.test(html) ||
          /(?:\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\))/.test(html)
        );
        if (html && hasMathInHtml && hasRichSemanticHtml(html)) {
          event.preventDefault();
          event.stopPropagation();
          const targetBlock = current;
          void parseHtmlWithMath(editor as any, html).then((parsedBlocks) => {
            if (!parsedBlocks.length) return;
            insertBlocksAtCursor(editor, targetBlock, parsedBlocks);
          }).catch((err) => onError?.(errorText(err)));
          return;
        }

        // Plain-text Markdown + LaTeX paste (Google AI Mode Copy button, Gemini, Markdown sources)
        if (plain && (!html.trim() || !hasRichSemanticHtml(html) || hasMathInHtml) && looksLikeMarkdownOrLatex(plain)) {
          event.preventDefault();
          event.stopPropagation();
          const targetBlock = current;
          void parseMarkdownWithLatex(editor as any, plain).then((parsedBlocks) => {
            if (!parsedBlocks.length) return;
            insertBlocksAtCursor(editor, targetBlock, parsedBlocks);
          }).catch((err) => onError?.(errorText(err)));
          return;
        }
      }}
      onDropCapture={(event) => {
        if (!editable) return;
        const files = [...(event.dataTransfer?.files ?? [])].filter((f) => f.type.startsWith('image/'));
        if (!files.length) return;
        const targetEl = event.target instanceof Element ? event.target : null;
        if (!targetEl?.closest('td, th') && !isInTableCell(editor)) return;
        event.preventDefault();
        event.stopPropagation();
        const coords = editor.prosemirrorView?.posAtCoords({ left: event.clientX, top: event.clientY });
        if (coords && editor.prosemirrorView) {
          const tr = editor.prosemirrorView.state.tr;
          const sel = tr.doc.resolve(coords.pos);
          if (sel.parent.inlineContent) {
            editor.prosemirrorView.dispatch(tr.setSelection((editor.prosemirrorView.state.selection.constructor as any).near(sel)));
          }
        }
        uploadAndInsertCellImages(editor, pageId, files, onError);
      }}
      onKeyDownCapture={(event) => {
        if (!editable || !isInTableCell(editor)) return;
        const view = editor.prosemirrorView;
        if (!view) return;
        const { state, dispatch } = view;
        const { $from, empty } = state.selection;
        if (!empty || $from.parent.type.name !== 'tableParagraph') return;
        const paraStart = $from.start();
        const before = $from.parent.textBetween(0, $from.parentOffset);
        if (event.key === ' ' && !event.ctrlKey && !event.metaKey && !event.altKey) {
          if (before === '-' || before === '*') {
            event.preventDefault();
            event.stopPropagation();
            dispatch(state.tr.insertText('• ', paraStart, $from.pos));
            return;
          }
          if (before === '[]' || before === '[ ]') {
            const cbType = state.schema.nodes['inline-checkbox'];
            if (cbType) {
              event.preventDefault();
              event.stopPropagation();
              const tr = state.tr.delete(paraStart, $from.pos);
              tr.insert(paraStart, cbType.create({ checked: false }));
              tr.insertText(' ', paraStart + 1);
              dispatch(tr);
              return;
            }
          }
        }
        if (event.key === 'Enter' && event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
          const text = $from.parent.textContent;
          const hasCheckbox = $from.parent.firstChild?.type.name === 'inline-checkbox';
          const numMatch = /^(\d+)\.\s/.exec(text);
          const isBullet = /^•\s/.test(text);
          if (hasCheckbox || numMatch || isBullet) {
            event.preventDefault();
            event.stopPropagation();
            const isEmptyMarker = (isBullet && text.trim() === '•')
              || (numMatch && text.trim() === `${numMatch[1]}.`)
              || (hasCheckbox && !text.trim());
            if (isEmptyMarker) {
              dispatch(state.tr.delete(paraStart, paraStart + $from.parent.content.size));
              return;
            }
            const tr = state.tr.split($from.pos);
            const nextStart = tr.selection.from;
            if (hasCheckbox) {
              const cbType = state.schema.nodes['inline-checkbox'];
              if (cbType) {
                tr.insert(nextStart, cbType.create({ checked: false }));
                tr.insertText(' ', nextStart + 1);
              }
            } else if (isBullet) {
              tr.insertText('• ', nextStart);
            } else if (numMatch) {
              tr.insertText(`${Number(numMatch[1]) + 1}. `, nextStart);
            }
            dispatch(tr.scrollIntoView());
          }
        }
      }}
      onFocusCapture={(event) => {
        const target = event.target;
        if (target instanceof HTMLElement && target.classList.contains('title')) setHistoryScope('meta');
        else if (target instanceof HTMLElement && target.closest('.bn-editor')) setHistoryScope('body');
      }}
      style={layout === 'article' || !editable ? {
        '--article-font-size': `${readingSettings.fontSize}px`,
        '--article-line-height': readingSettings.lineHeight,
      } as React.CSSProperties : undefined}
    >
      {!synced && !cacheReady && (
        <div className="page-loading" role="status">
          <Loader size="md" />
          <Text size="sm" c="dimmed">{slow ? 'Still connecting… check your network' : 'Loading page…'}</Text>
        </div>
      )}
      {workspaceStyle?.banner && workspaceStyle.banner !== 'none' && (
        <div className={`ws-banner ws-banner-${workspaceStyle.banner}`} aria-hidden="true" />
      )}
      <Group justify="space-between" className="page-bar" wrap={phone ? 'wrap' : 'nowrap'} gap="xs">
        <span className={`live-pill${!synced ? ' is-connecting' : editable ? ' is-editing' : !guest ? ' is-reading' : ''}`}>
          <span className="live-dot" aria-hidden="true" />
          <span className="live-pill-text">
            {!synced ? (cacheReady ? 'Syncing…' : 'Connecting…') : saveNote || (guest ? 'Shared page' : editable ? 'Live · editing' : 'Live · reading')}
          </span>
        </span>
        <Group gap={phone ? 4 : 'xs'} wrap="nowrap" className="page-bar-tools">
          {editable && (
            <>
              <Tooltip label="Undo">
                <ActionIcon
                  variant="default"
                  size={phone ? 'sm' : 'md'}
                  aria-label="Undo"
                  disabled={!canUndo}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => activeUndo.undo()}
                >
                  <IconArrowBackUp size={phone ? 16 : 18} />
                </ActionIcon>
              </Tooltip>
              <Tooltip label="Redo">
                <ActionIcon
                  variant="default"
                  size={phone ? 'sm' : 'md'}
                  aria-label="Redo"
                  disabled={!canRedo}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => activeUndo.redo()}
                >
                  <IconArrowForwardUp size={phone ? 16 : 18} />
                </ActionIcon>
              </Tooltip>
            </>
          )}
          {canEdit && synced && (
            <Tooltip label="Edit Markdown">
              <ActionIcon
                variant="default"
                size={phone ? 'sm' : 'md'}
                aria-label="Edit Markdown"
                onClick={() => {
                  setMarkdownDraft(blocksToMarkdown(editor.document as any));
                  setMarkdownTab('edit');
                  setMarkdownOpen(true);
                }}
              >
                <IconMarkdown size={phone ? 16 : 18} />
              </ActionIcon>
            </Tooltip>
          )}
          {canEdit && synced && (
            <Popover opened={layoutOpen} onChange={setLayoutOpen} position="bottom-end" shadow="md" withinPortal>
              <Popover.Target>
                <Tooltip label="Page layout">
                  <ActionIcon variant={layout ? 'light' : 'default'} size={phone ? 'sm' : 'md'} aria-label="Page layout" onClick={() => setLayoutOpen((o) => !o)}>
                    <IconArticle size={phone ? 16 : 18} />
                  </ActionIcon>
                </Tooltip>
              </Popover.Target>
              <Popover.Dropdown w={260}>
                <Stack gap="xs">
                  <Text size="sm" fw={600}>Page layout</Text>
                  <SegmentedControl
                    size="xs"
                    value={layout || 'standard'}
                    onChange={(v) => (v === 'article' ? meta.set('layout', 'article') : meta.delete('layout'))}
                    data={[{ value: 'standard', label: 'Standard' }, { value: 'article', label: 'Article' }]}
                  />
                  <Text size="xs" c="dimmed">
                    Article sets the page in a serif reading layout. Select a picture to float it left or right so the text wraps around it; its caption sits beneath it.
                  </Text>
                </Stack>
              </Popover.Dropdown>
            </Popover>
          )}
          {(layout === 'article' || !canEdit || viewMode === 'read') && (
            <Popover opened={readingSettingsOpen} onChange={setReadingSettingsOpen} position="bottom-end" shadow="md" withinPortal>
              <Popover.Target>
                <Tooltip label="Reading settings">
                  <ActionIcon
                    variant={readingSettingsOpen ? 'light' : 'default'}
                    size={phone ? 'sm' : 'md'}
                    aria-label="Reading settings"
                    onClick={() => setReadingSettingsOpen((open) => !open)}
                  >
                    <IconTextSize size={phone ? 16 : 18} />
                  </ActionIcon>
                </Tooltip>
              </Popover.Target>
              <Popover.Dropdown w={280}>
                <Stack gap="md">
                  <Group justify="space-between">
                    <Text size="sm" fw={600}>Reading settings</Text>
                    <Button
                      size="compact-xs"
                      variant="light"
                      onClick={() => setReadingSettings(defaultReadingSettings())}
                    >
                      Reset
                    </Button>
                  </Group>
                  <div>
                    <Text size="xs" mb={6}>Typeface</Text>
                    <SegmentedControl
                      fullWidth
                      size="xs"
                      value={readingSettings.fontFamily}
                      onChange={(fontFamily) => setReadingSettings((current) => ({ ...current, fontFamily: fontFamily as ReadingSettings['fontFamily'] }))}
                      data={[
                        { value: 'auto', label: 'Auto' },
                        { value: 'serif', label: 'Serif' },
                        { value: 'sans', label: 'Sans' },
                      ]}
                    />
                  </div>
                  <div>
                    <Group justify="space-between" mb={4}>
                      <Text size="xs">Text size</Text>
                      <Text size="xs" c="dimmed">{readingSettings.fontSize}px</Text>
                    </Group>
                    <Slider
                      min={16}
                      max={24}
                      step={1}
                      value={readingSettings.fontSize}
                      thumbLabel="Reading text size"
                      onChange={(fontSize) => setReadingSettings((current) => ({ ...current, fontSize }))}
                    />
                  </div>
                  <div>
                    <Group justify="space-between" mb={4}>
                      <Text size="xs">Line spacing</Text>
                      <Text size="xs" c="dimmed">{readingSettings.lineHeight.toFixed(1)}</Text>
                    </Group>
                    <Slider
                      min={1.5}
                      max={2.2}
                      step={0.1}
                      value={readingSettings.lineHeight}
                      thumbLabel="Reading line spacing"
                      onChange={(lineHeight) => setReadingSettings((current) => ({ ...current, lineHeight: Math.round(lineHeight * 10) / 10 }))}
                    />
                  </div>
                  {onToggleHideAnnotations && (
                    <Switch
                      size="xs"
                      label="Hide comments & highlights"
                      checked={!!hideAnnotations}
                      onChange={onToggleHideAnnotations}
                    />
                  )}
                  <Text size="xs" c="dimmed">Saved only in this browser.</Text>
                </Stack>
              </Popover.Dropdown>
            </Popover>
          )}
          {canEdit && synced && (
            <SegmentedControl
              size="xs"
              value={viewMode}
              onChange={(value) => void switchViewMode(value as 'edit' | 'markdown' | 'read')}
              data={[
                { value: 'edit', label: 'Edit' },
                { value: 'markdown', label: 'Markdown' },
                { value: 'read', label: 'Read' },
              ]}
            />
          )}
          {members.length > 0 && (
            <Avatar.Group>
              {members.slice(0, 3).map((p) => (
              <Popover
                key={p.id}
                opened={selectedMemberId === p.id}
                onChange={(opened) => setSelectedMemberId(opened ? p.id : null)}
                position="bottom-end"
                shadow="md"
                withinPortal
              >
                <Popover.Target>
                  <UnstyledButton
                    aria-label={`${p.name} member details`}
                  >
                    <Tooltip label={p.name} withArrow>
                      <Avatar src={p.avatar || null} size="sm" radius="xl" color={p.color} variant="filled" styles={{ root: { background: p.color } }}>
                        {p.name.slice(0, 1).toUpperCase()}
                      </Avatar>
                    </Tooltip>
                  </UnstyledButton>
                </Popover.Target>
                <Popover.Dropdown w={220}>
                  <Stack gap={4}>
                    <Text fw={600} size="sm">{p.name}</Text>
                    <Text size="xs" c="dimmed">{p.id === -1 ? 'You · Viewing this page' : 'Viewing this page'}</Text>
                    <Text size="xs" c="dimmed">{p.id === -1 ? 'Local participant' : 'Live collaborator'}</Text>
                  </Stack>
                </Popover.Dropdown>
              </Popover>
              ))}
              {members.length > 3 && (
              <Popover opened={overflowOpen} onChange={setOverflowOpen} position="bottom-end" shadow="md" withinPortal>
                <Popover.Target>
                  <UnstyledButton aria-label={`View ${members.length - 3} more members`}>
                    <Avatar size="sm" radius="xl" color="gray" variant="filled">
                      +{members.length - 3}
                    </Avatar>
                  </UnstyledButton>
                </Popover.Target>
                <Popover.Dropdown w={220}>
                  <Stack gap="xs">
                    {members.slice(3).map((p) => (
                      <Group key={p.id} gap="sm" wrap="nowrap">
                        <Avatar src={p.avatar || null} size="sm" radius="xl" color={p.color} variant="filled" styles={{ root: { background: p.color } }}>
                          {p.name.slice(0, 1).toUpperCase()}
                        </Avatar>
                        <div>
                          <Text size="sm" fw={500}>{p.name}</Text>
                          <Text size="xs" c="dimmed">Viewing this page</Text>
                        </div>
                      </Group>
                    ))}
                  </Stack>
                </Popover.Dropdown>
              </Popover>
              )}
            </Avatar.Group>
          )}
        </Group>
      </Group>
      {oversize && (
        <Alert color="orange" variant="light" mx={{ base: 16, sm: 54 }} mb="xs" title="This page is too big">
          <Text size="sm">
            It is larger than this server allows{oversize.limit ? ` (${formatBytes(oversize.limit)})` : ''}.{' '}
            {canAdmin
              ? 'As an admin you can still edit it: cut it down, split it into several pages, or restore an earlier version from History.'
              : 'It can be edited again once an admin has cut it down or restored an earlier version from History.'}
          </Text>
        </Alert>
      )}
      <div className="title-row">
        <IconPicker icon={icon} editable={editable} onPick={(i) => (i ? meta.set('icon', i) : meta.delete('icon'))} />
        <textarea
          ref={titleRef}
          className="title"
          placeholder="Untitled"
          rows={1}
          value={title}
          readOnly={!editable}
          onChange={(e) => meta.set('title', e.target.value.replace(/\n/g, ' '))}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              editor.focus();
            }
          }}
        />
      </div>
      {(updatedAt > 0 || readStats || highlightComments.some((c) => c.id === c.thread_id)) && (() => {
        const threadCount = new Set(highlightComments.map((c) => c.thread_id)).size;
        return (
          <div className="page-story-bar">
            <div className="page-story-meta">
              {updatedAt > 0 && (
                <time className="page-updated" dateTime={new Date(updatedAt).toISOString()} title={new Date(updatedAt).toLocaleString()}>
                  Updated {timeAgo(updatedAt)}
                </time>
              )}
              {readStats && (
                <>
                  {updatedAt > 0 && <span aria-hidden="true">·</span>}
                  <span>{readStats.minutes} min read</span>
                  <span aria-hidden="true">·</span>
                  <span>{readStats.words.toLocaleString()} words</span>
                </>
              )}
            </div>
            <div className="page-story-actions">
              {threadCount > 0 && onOpenComments && (
                <button
                  type="button"
                  className="story-bar-btn"
                  aria-label={`${threadCount} comment thread${threadCount === 1 ? '' : 's'}`}
                  onClick={onOpenComments}
                >
                  <IconMessageCircle size={15} stroke={1.8} />
                  <span>{threadCount}</span>
                </button>
              )}
              {onToggleHideAnnotations && (threadCount > 0 || !editable) && (
                <button
                  type="button"
                  className={`story-bar-btn${hideAnnotations ? ' is-off' : ' is-on'}`}
                  aria-label={hideAnnotations ? 'Show story annotations' : 'Hide story annotations'}
                  onClick={onToggleHideAnnotations}
                >
                  {hideAnnotations ? <IconEyeOff size={15} stroke={1.8} /> : <IconHighlight size={15} stroke={1.8} />}
                  <span>{hideAnnotations ? 'Clean read' : 'Highlights on'}</span>
                </button>
              )}
            </div>
          </div>
        );
      })()}
      {viewMode === 'markdown' && canEdit && synced && (
        <div className="markdown-mode-workspace">
          <div className="markdown-mode-bar">
            <Group gap="xs" wrap="wrap">
              <SegmentedControl
                size="xs"
                value={markdownPaneView}
                onChange={(v) => setMarkdownPaneView(v as 'split' | 'write' | 'preview')}
                data={[
                  { value: 'write', label: 'Write' },
                  ...(!phone ? [{ value: 'split', label: 'Split' }] : []),
                  { value: 'preview', label: 'Preview' },
                ]}
              />
              <Text size="xs" c="dimmed">
                {markdownModeText ? markdownModeText.split('\n').length : 0} lines · {markdownModeText.length} chars
              </Text>
              <Text size="xs" c="dimmed">
                Supports Markdown + LaTeX (<code>$...$</code>, <code>$$...$$</code>, <code>\(...\)</code>, <code>\[...\]</code>)
              </Text>
            </Group>
            <Group gap="xs" wrap="nowrap">
              <Button
                size="compact-xs"
                variant="default"
                onClick={() => navigator.clipboard?.writeText(markdownModeText).catch(() => undefined)}
              >
                Copy Markdown
              </Button>
              {markdownModeDirty && (
                <Button
                  size="compact-xs"
                  variant="subtle"
                  color="gray"
                  onClick={() => {
                    setMarkdownModeText(blocksToMarkdown(editor.document as any));
                    setMarkdownModeDirty(false);
                  }}
                >
                  Discard
                </Button>
              )}
              <Button
                size="compact-xs"
                loading={markdownModeBusy}
                disabled={!markdownModeDirty}
                onClick={async () => {
                  if (markdownModeBusy) return;
                  setMarkdownModeBusy(true);
                  try {
                    await applyMarkdownToDocument(markdownModeText);
                    setMarkdownModeDirty(false);
                  } catch (err) {
                    onError?.(errorText(err));
                  } finally {
                    setMarkdownModeBusy(false);
                  }
                }}
              >
                Apply
              </Button>
            </Group>
          </div>
          <div className={`markdown-mode-panes is-${markdownPaneView}`}>
            {markdownPaneView !== 'preview' && (
              <textarea
                aria-label="Markdown mode editor"
                className="markdown-mode-textarea"
                placeholder="# Title&#10;&#10;Paste Markdown or Google AI Mode content with $...$ or $$...$$ formulas…"
                value={markdownModeText}
                onChange={(e) => {
                  setMarkdownModeText(e.currentTarget.value);
                  setMarkdownModeDirty(true);
                }}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
                    e.preventDefault();
                    if (!markdownModeBusy) {
                      setMarkdownModeBusy(true);
                      void applyMarkdownToDocument(markdownModeText)
                        .then(() => setMarkdownModeDirty(false))
                        .catch((err) => onError?.(errorText(err)))
                        .finally(() => setMarkdownModeBusy(false));
                    }
                    return;
                  }
                  if (e.key === 'Tab') {
                    e.preventDefault();
                    const el = e.currentTarget;
                    const start = el.selectionStart ?? 0;
                    const end = el.selectionEnd ?? start;
                    const nextVal = `${el.value.slice(0, start)}  ${el.value.slice(end)}`;
                    setMarkdownModeText(nextVal);
                    setMarkdownModeDirty(true);
                    requestAnimationFrame(() => {
                      el.selectionStart = start + 2;
                      el.selectionEnd = start + 2;
                    });
                  }
                }}
                onPaste={(e) => {
                  const html = e.clipboardData?.getData('text/html') ?? '';
                  const plain = e.clipboardData?.getData('text/plain') ?? '';
                  if (!html) return;
                  const hasMathDom = /<annotation\b[^>]*encoding=["']application\/x-tex["']|class=["'][^"']*\bkatex\b|mjx-container|data-math=|data-tex=/i.test(html);
                  if (!hasMathDom && !hasRichSemanticHtml(html)) return;
                  e.preventDefault();
                  const el = e.currentTarget;
                  const start = el.selectionStart ?? 0;
                  const end = el.selectionEnd ?? start;
                  void clipboardToMarkdownWithLatex(editor as any, html, plain, (b) => blocksToMarkdown(b)).then((md) => {
                    setMarkdownModeText((cur) => `${cur.slice(0, start)}${md}${cur.slice(end)}`);
                    setMarkdownModeDirty(true);
                    requestAnimationFrame(() => {
                      el.selectionStart = start + md.length;
                      el.selectionEnd = start + md.length;
                    });
                  });
                }}
              />
            )}
            {markdownPaneView !== 'write' && (
              <div className="markdown-mode-preview">
                <RichText text={markdownModeText} members={[]} active={null} onToken={() => undefined} />
              </div>
            )}
          </div>
        </div>
      )}
      <div style={viewMode === 'markdown' ? { display: 'none' } : undefined}>
      <PageContext.Provider value={{ pageId, canComment: canComment && !!onComment, canEdit }}>
      <BlockNoteView editor={editor} theme={dark ? 'dark' : 'light'} editable={editable} formattingToolbar={false} slashMenu={false} linkToolbar={false}>
        {/* With text selected the formatting toolbar is up (link button included); the link popup would cover it. */}
        {(!editable || !hasSelection) && <LinkToolbarController />}
        {editable && (
          <FormattingToolbarController
            formattingToolbar={toolbar}
            floatingUIOptions={phoneFloatingUIOptions}
          />
        )}
        <SuggestionMenuController
          triggerCharacter="/"
          shouldOpen={shouldOpenSlashMenu}
          getItems={async (query) =>
            filterSuggestionItems(
              [
                ...getDefaultReactSlashMenuItems(editor).map((item) => {
                  const key = (item as { key?: string }).key;
                  const origClick = item.onItemClick;
                  if (key === 'image') {
                    return {
                      ...item,
                      onItemClick: () => {
                        if (isInTableCell(editor)) {
                          editor.insertInlineContent([{ type: 'inline-image', props: { url: '', name: '', width: 180 } }]);
                          return;
                        }
                        origClick();
                      },
                    };
                  }
                  if (key === 'bullet_list' || key === 'numbered_list' || key === 'check_list') {
                    const kind = key === 'bullet_list' ? 'bullet' : key === 'numbered_list' ? 'numbered' : 'check';
                    return {
                      ...item,
                      onItemClick: () => {
                        if (isInTableCell(editor)) {
                          insertCellListItem(editor, kind);
                          return;
                        }
                        origClick();
                      },
                    };
                  }
                  return item;
                }),
                {
                  title: 'PDF',
                  subtext: 'Embed a PDF document',
                  aliases: ['pdf', 'document', 'embed'],
                  group: 'Media',
                  icon: <IconFileTypePdf size={18} />,
                  onItemClick: () => insertOrUpdateBlockForSlashMenu(editor, { type: 'pdf', props: { pageId, commentable: canComment } }),
                },
                {
                  title: 'HTML',
                  subtext: 'Embed an HTML page snapshot',
                  aliases: ['html', 'webpage', 'web', 'embed'],
                  group: 'Media',
                  icon: <IconWorld size={18} />,
                  onItemClick: () => insertOrUpdateBlockForSlashMenu(editor, { type: 'html', props: { pageId } }),
                },
                {
                  title: 'Bookmark',
                  subtext: 'Insert a bookmark card with callout note and tags',
                  aliases: ['bookmark', 'link', 'card', 'callout'],
                  group: 'Media',
                  icon: <IconBookmark size={18} />,
                  onItemClick: () =>
                    insertOrUpdateBlockForSlashMenu(editor, {
                      type: 'bookmark',
                      props: { savedAt: new Date().toISOString().slice(0, 10) },
                    }),
                },
                {
                  title: 'LaTeX',
                  subtext: 'Insert a rendered LaTeX equation',
                  aliases: ['latex', 'math', 'equation'],
                  group: 'Media',
                  onItemClick: () => {
                    if (isInTableCell(editor)) {
                      editor.insertInlineContent([{ type: 'latex-inline', props: { source: '' } }]);
                      return;
                    }
                    insertOrUpdateBlockForSlashMenu(editor, { type: 'latex', props: { source: '' } });
                  },
                },
                {
                  title: 'Inline LaTeX',
                  subtext: 'Insert LaTeX inside text, including table cells',
                  aliases: ['inline', 'math', 'equation'],
                  group: 'Media',
                  onItemClick: () => editor.insertInlineContent([{ type: 'latex-inline', props: { source: '' } }]),
                },
                ...(workspaceId
                  ? [
                      {
                        title: 'Cite article',
                        subtext: 'Insert an Obsidian-style [./note.md] link (or type [)',
                        aliases: ['cite', 'citation', 'obsidian', 'note', 'reference'],
                        group: 'Basic blocks',
                        icon: <IconFileText size={18} />,
                        onItemClick: () => editor.insertInlineContent(['[']),
                      },
                    ]
                  : []),
              ],
              query
            )
          }
        />
        {editable && workspaceId && (
          <SuggestionMenuController
            triggerCharacter="["
            getItems={getCitationItems}
          />
        )}
        {editable && !phone && synced && (
          <DesktopQuickEditBar
            editor={editor}
            doc={doc}
            pageId={pageId}
            hasComment={hasComment}
            onError={(m) => errorRef.current?.(m)}
            onOpenLink={(draft) => setLinkDraft(draft)}
            onComment={handleToolbarComment}
          />
        )}
      </BlockNoteView>
      </PageContext.Provider>
      </div>
      {synced && viewMode !== 'markdown' && <ColumnsLayer editor={editor} doc={doc} canEdit={editable} />}
      {canComment && onComment && (!canEdit || viewMode === 'read') && (
        <SelectionComment editor={editor} onComment={onComment} pageId={pageId} onError={onError} />
      )}
      <Modal
        opened={!!linkDraft}
        onClose={() => setLinkDraft(null)}
        title="Link"
        size="sm"
        centered
      >
        {linkDraft && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              const href = normalizeLinkHref(linkDraft.url);
              if (!href) return;
              const nextText = linkDraft.text || href;
              const { from, to } = linkDraft;
              setLinkDraft(null);
              editor.focus();
              editor._tiptapEditor.commands.setTextSelection({ from, to });
              editor.editLink(href, nextText, from);
            }}
          >
            <Stack gap="sm">
              <TextInput
                label="URL"
                placeholder="https://example.com"
                value={linkDraft.url}
                onChange={(e) => {
                  const v = e.currentTarget.value;
                  setLinkDraft((d) => (d ? { ...d, url: v } : d));
                }}
                autoFocus
                data-autofocus
              />
              <TextInput
                label="Text"
                placeholder="Link text"
                value={linkDraft.text}
                onChange={(e) => {
                  const v = e.currentTarget.value;
                  setLinkDraft((d) => (d ? { ...d, text: v } : d));
                }}
              />
              <Group justify="space-between" mt={4}>
                {linkDraft.existingUrl ? (
                  <Button
                    type="button"
                    variant="light"
                    color="red"
                    size="xs"
                    onClick={() => {
                      const { from, to } = linkDraft;
                      setLinkDraft(null);
                      editor.focus();
                      editor._tiptapEditor.commands.setTextSelection({ from, to });
                      editor.deleteLink(from);
                    }}
                  >
                    Remove
                  </Button>
                ) : (
                  <span />
                )}
                <Group gap="xs">
                  <Button type="button" variant="default" size="xs" onClick={() => setLinkDraft(null)}>
                    Cancel
                  </Button>
                  <Button type="submit" size="xs" disabled={!normalizeLinkHref(linkDraft.url)}>
                    Apply
                  </Button>
                </Group>
              </Group>
            </Stack>
          </form>
        )}
      </Modal>
      <Modal
        opened={markdownOpen}
        onClose={() => setMarkdownOpen(false)}
        title="Edit Markdown"
        size="lg"
        fullScreen={phone}
        centered
      >
        <Stack gap="sm">
          <Group justify="space-between" wrap="wrap" gap="xs">
            <SegmentedControl
              size="xs"
              value={markdownTab}
              onChange={(v) => setMarkdownTab(v as 'edit' | 'preview')}
              data={[{ value: 'edit', label: 'Markdown' }, { value: 'preview', label: 'Preview' }]}
            />
            <Group gap="xs">
              <Text size="xs" c="dimmed">
                {markdownDraft ? markdownDraft.split('\n').length : 0} lines · {markdownDraft.length} chars
              </Text>
              <Button
                size="compact-xs"
                variant="default"
                onClick={() => navigator.clipboard?.writeText(markdownDraft).catch(() => undefined)}
              >
                Copy
              </Button>
            </Group>
          </Group>
          {markdownTab === 'edit' ? (
            <Textarea
              aria-label="Markdown source"
              placeholder="# Heading&#10;&#10;Write Markdown here…"
              autosize
              minRows={14}
              maxRows={24}
              value={markdownDraft}
              onChange={(e) => setMarkdownDraft(e.currentTarget.value)}
              styles={{
                input: {
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                  fontSize: phone ? 16 : 13.5,
                  lineHeight: 1.55,
                },
              }}
            />
          ) : (
            <div style={{ minHeight: 280, maxHeight: '56vh', overflowY: 'auto', padding: '10px 12px', border: '1px solid var(--line)', borderRadius: 10 }}>
              <RichText text={markdownDraft} members={[]} active={null} onToken={() => undefined} />
            </div>
          )}
          <Group justify="flex-end" gap="xs">
            <Button variant="default" onClick={() => setMarkdownOpen(false)}>
              Cancel
            </Button>
            <Button
              loading={markdownBusy}
              onClick={async () => {
                if (markdownBusy) return;
                setMarkdownBusy(true);
                try {
                  await applyMarkdownToDocument(markdownDraft);
                  setMarkdownOpen(false);
                } catch (e) {
                  onError?.(errorText(e));
                } finally {
                  setMarkdownBusy(false);
                }
              }}
            >
              Apply to page
            </Button>
          </Group>
        </Stack>
      </Modal>
    </div>
  );
}

type LinkDraft = { url: string; existingUrl: string; text: string; from: number; to: number };

function normalizeLinkHref(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/^(?:https?:|mailto:|tel:|\/|#)/i.test(trimmed)) return trimmed;
  return `https://${trimmed}`;
}

interface QuickToolbarButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'onClick'> {
  className?: string;
  children?: ReactNode;
  mainTooltip?: string;
  secondaryTooltip?: string;
  icon?: ReactNode;
  isSelected?: boolean;
  isDisabled?: boolean;
  onClick?: (e: ReactMouseEvent<HTMLButtonElement>) => void;
  label?: string;
  variant?: 'compact';
  'data-test'?: string;
}

/**
 * Toolbar button wrapper preserving editor focus/selection across pointer clicks (`mousedown` preventDefault)
 * and omitting hover Tooltips on touch devices where Safari cancels first taps on tooltip mount.
 */
function makeQuickToolbarButton(showTooltip: boolean) {
  return forwardRef<HTMLButtonElement, QuickToolbarButtonProps>(function QuickToolbarButton(
    { className, children, mainTooltip, secondaryTooltip, icon, isSelected, isDisabled, onClick, label, variant, 'data-test': explicitTest, ...rest },
    ref
  ) {
    const dataTest =
      explicitTest ?? (mainTooltip ? mainTooltip.slice(0, 1).toLowerCase() + mainTooltip.replace(/\s+/g, '').slice(1) : undefined);
    const prevent = (e: ReactMouseEvent<HTMLButtonElement>) => e.preventDefault();
    const control = children ? (
      <Button
        ref={ref}
        aria-label={label}
        className={className}
        onMouseDown={prevent}
        onClick={onClick}
        aria-pressed={isSelected}
        data-selected={isSelected || undefined}
        data-test={dataTest}
        size={variant === 'compact' ? 'compact-xs' : 'xs'}
        disabled={Boolean(isDisabled)}
        {...rest}
      >
        {children}
      </Button>
    ) : (
      <ActionIcon
        ref={ref}
        className={className}
        aria-label={label}
        onMouseDown={prevent}
        onClick={onClick}
        aria-pressed={isSelected}
        data-selected={isSelected || undefined}
        data-test={dataTest}
        size={variant === 'compact' ? 20 : 30}
        disabled={Boolean(isDisabled)}
        {...rest}
      >
        {icon}
      </ActionIcon>
    );
    if (!showTooltip || !mainTooltip) return control;
    const tip = secondaryTooltip ? (
      <Stack gap={0} className="bn-tooltip">
        <Text size="sm" lineClamp={5}>{mainTooltip}</Text>
        <Text size="xs" lineClamp={5}>{secondaryTooltip}</Text>
      </Stack>
    ) : (
      mainTooltip
    );
    return (
      <Tooltip label={tip} openDelay={350} withinPortal={false}>
        {control}
      </Tooltip>
    );
  });
}

const MobileToolbarButton = makeQuickToolbarButton(false);
const DesktopQuickToolbarButton = makeQuickToolbarButton(true);

function buildBottomToolbarComponents(
  baseComponents: ReturnType<typeof useComponentsContext>,
  { forceTopPopups, disableTooltips }: { forceTopPopups: boolean; disableTooltips: boolean }
) {
  if (!baseComponents) return baseComponents;
  return {
    ...baseComponents,
    FormattingToolbar: {
      ...baseComponents.FormattingToolbar,
      Button: (disableTooltips ? MobileToolbarButton : DesktopQuickToolbarButton) as typeof baseComponents.FormattingToolbar.Button,
    },
    Generic: {
      ...baseComponents.Generic,
      Menu: {
        ...baseComponents.Generic.Menu,
        // Bottom-docked bars force dropdown menus upward so menus stay visible above keyboards / viewport bottom.
        Root: ((props: any) => {
          if (!forceTopPopups || props.sub) {
            const Orig = baseComponents.Generic.Menu.Root;
            return <Orig {...props} />;
          }
          const { children, onOpenChange, position, portalElement, preventFocusOnOpen } = props;
          return (
            <Menu
              withinPortal={!!portalElement}
              portalProps={portalElement ? { target: portalElement } : undefined}
              trapFocus={preventFocusOnOpen ? false : undefined}
              floatingStrategy="fixed"
              middlewares={{ flip: false, shift: { padding: 8 }, inline: false, size: true }}
              onChange={onOpenChange}
              position={position ?? 'top'}
              returnFocus={false}
            >
              {children}
            </Menu>
          );
        }) as typeof baseComponents.Generic.Menu.Root,
      },
      Popover: {
        ...baseComponents.Generic.Popover,
        Root: ((props: any) => {
          if (!forceTopPopups) {
            const Orig = baseComponents.Generic.Popover.Root;
            return <Orig {...props} />;
          }
          const { open, onOpenChange, position, portalElement, children } = props;
          return (
            <Popover
              middlewares={{ flip: false, shift: { padding: 8 }, size: { padding: 12 } }}
              floatingStrategy="fixed"
              withinPortal={!!portalElement}
              portalProps={portalElement ? { target: portalElement } : undefined}
              trapFocus={false}
              hideDetached={false}
              opened={open}
              onChange={onOpenChange}
              position={position ?? 'top'}
            >
              {children}
            </Popover>
          );
        }) as typeof baseComponents.Generic.Popover.Root,
      },
    },
  };
}

function buildQuickToolbarContent({
  editor,
  doc,
  pageId,
  hasComment,
  directStyles,
  forceTopColumns,
  columnsTestId,
  onError,
  onOpenLink,
  onComment,
}: {
  editor: Editor;
  doc: Y.Doc;
  pageId: string;
  hasComment: boolean;
  directStyles: boolean;
  forceTopColumns?: boolean;
  columnsTestId?: string;
  onError: (m: string) => void;
  onOpenLink: (draft: LinkDraft) => void;
  onComment: () => void;
}) {
  const items = getFormattingToolbarItems([
    ...blockTypeSelectItems(editor as any),
    { name: 'Code Block', type: 'codeBlock', icon: IconCode as any },
  ]);
  const filtered = directStyles
    ? items.flatMap((item) => {
        const key = (item as { key?: string } | null)?.key;
        if (key === 'blockTypeSelect') return [];
        if (key === 'createLinkButton') return [<QuickLinkButton key="createLinkButton" onOpen={onOpenLink} />];
        return [item];
      })
    : items;

  const extraTools = (
    <>
      <TableCellTools key="table-cell-tools" />
      <BasicTextStyleButton basicTextStyle="code" key="codeStyleButton" />
      <QuickHighlightButton key="quick-highlight" />
      <InlineLatexButton key="inline-latex" />
      <ClearFormattingButton key="clear-formatting" />
      <ImageSizeButtons key="size" />
      <SaveRemoteFileButton key="save-remote" pageId={pageId} onError={onError} />
      <DuplicateBlockButton key="duplicate-block" />
    </>
  );

  return (
    <>
      {directStyles && <QuickStyleButtons key="quick-styles" />}
      {directStyles && <ColumnsButton key="columns" doc={doc} forceTop={forceTopColumns} testId={columnsTestId} />}
      {directStyles && hasComment && <CommentButton key="comment" onClick={onComment} />}
      {...filtered}
      {extraTools}
      {!directStyles && <ColumnsButton key="columns" doc={doc} forceTop={forceTopColumns} testId={columnsTestId} />}
      {!directStyles && hasComment && <CommentButton key="comment" onClick={onComment} />}
    </>
  );
}

/** Persistent bottom quick-edit bar on laptops/desktops so one-click styles and tools stay available without selecting text. */
function DesktopQuickEditBar({
  editor,
  doc,
  pageId,
  hasComment,
  onError,
  onOpenLink,
  onComment,
}: {
  editor: Editor;
  doc: Y.Doc;
  pageId: string;
  hasComment: boolean;
  onError: (m: string) => void;
  onOpenLink: (draft: LinkDraft) => void;
  onComment: () => void;
}) {
  const baseComponents = useComponentsContext();
  const quickComponents = useMemo(
    () => buildBottomToolbarComponents(baseComponents, { forceTopPopups: true, disableTooltips: false }),
    [baseComponents]
  );
  if (!baseComponents || !quickComponents) return null;
  const ToolbarRoot = quickComponents.Generic.Toolbar.Root;
  return (
    <ComponentsContext.Provider value={quickComponents}>
      <div className="quick-edit-bar">
        <ToolbarRoot className="bn-toolbar quick-edit-toolbar" aria-label="Quick edit toolbar">
          {buildQuickToolbarContent({
            editor,
            doc,
            pageId,
            hasComment,
            directStyles: true,
            forceTopColumns: true,
            columnsTestId: 'quick-columns',
            onError,
            onOpenLink,
            onComment,
          })}
        </ToolbarRoot>
      </div>
    </ComponentsContext.Provider>
  );
}

/** Toolbar items: replaces the tall block-type dropdown with direct one-tap style buttons on mobile, and keeps clear of the left sidebar. */
function ToolbarContent({
  editor,
  doc,
  pageId,
  hasComment,
  onError,
  onOpenLink,
  onComment,
  phone,
}: {
  editor: Editor;
  doc: Y.Doc;
  pageId: string;
  hasComment: boolean;
  onError: (m: string) => void;
  onOpenLink: (draft: LinkDraft) => void;
  onComment: () => void;
  phone: boolean;
}) {
  const uiMode = useUIMode();
  const directStyles = phone || uiMode === 'mobile';
  const baseComponents = useComponentsContext();
  const blocks = useSelectedBlocks(editor);

  const mobileComponents = useMemo(() => {
    if (!baseComponents || !directStyles) return baseComponents;
    return buildBottomToolbarComponents(baseComponents, { forceTopPopups: uiMode === 'mobile', disableTooltips: true });
  }, [baseComponents, directStyles, uiMode]);

  useLayoutEffect(() => {
    if (directStyles) return;
    const adjust = () => {
      const bar = document.querySelector<HTMLElement>('.bn-formatting-toolbar');
      const navEl = document.querySelector<HTMLElement>('.navbar');
      if (!bar || !navEl) return;
      bar.style.marginLeft = '';
      const navRect = navEl.getBoundingClientRect();
      if (navRect.width <= 0 || navRect.right <= 0) return;
      const r = bar.getBoundingClientRect();
      if (r.left < navRect.right + 8) {
        const availableRight = window.innerWidth - 12 - r.right;
        const shift = Math.min(navRect.right + 8 - r.left, Math.max(0, availableRight));
        if (shift > 0) bar.style.marginLeft = `${shift}px`;
      }
    };
    const id = requestAnimationFrame(adjust);
    return () => cancelAnimationFrame(id);
  }, [directStyles, blocks]);

  const bar = (
    <>
      <FormattingToolbar>
        {buildQuickToolbarContent({
          editor,
          doc,
          pageId,
          hasComment,
          directStyles,
          onError,
          onOpenLink,
          onComment,
        })}
      </FormattingToolbar>
      {uiMode === 'mobile' && <HideKeyboardButton key="hide-keyboard" />}
    </>
  );

  return mobileComponents ? <ComponentsContext.Provider value={mobileComponents}>{bar}</ComponentsContext.Provider> : bar;
}

/** Modal-backed link button that preserves selection across keyboard/toolbar transitions and works at a cursor. */
function QuickLinkButton({ onOpen }: { onOpen: (draft: LinkDraft) => void }) {
  const Components = useComponentsContext()!;
  const editor = useBlockNoteEditor<any, any, any>();
  const linkState = useEditorState({
    editor,
    selector: ({ editor: ed }) => {
      if (!ed.isEditable) return undefined;
      const sel = ed.prosemirrorState.selection;
      const blocks = ed.getSelection()?.blocks || [ed.getTextCursorPosition().block];
      if (!blocks.some((b) => b.content !== undefined)) return undefined;
      const existingUrl = ed.getSelectedLinkUrl() || '';
      return { url: existingUrl, existingUrl, text: ed.getSelectedText(), from: sel.from, to: sel.to };
    },
  });
  if (!linkState) return null;
  return (
    <Components.FormattingToolbar.Button
      className="bn-button"
      label="Insert link"
      mainTooltip="Insert or edit link"
      isSelected={!!linkState.existingUrl}
      icon={<IconLink size={16} />}
      onClick={() => onOpen(linkState)}
    />
  );
}

const QUICK_STYLES: {
  key: string;
  label: string;
  type: string;
  props?: Record<string, unknown>;
  icon: typeof IconPilcrow;
}[] = [
  { key: 'paragraph', label: 'Paragraph', type: 'paragraph', icon: IconPilcrow },
  { key: 'h1', label: 'Heading 1', type: 'heading', props: { level: 1 }, icon: IconH1 },
  { key: 'h2', label: 'Heading 2', type: 'heading', props: { level: 2 }, icon: IconH2 },
  { key: 'h3', label: 'Heading 3', type: 'heading', props: { level: 3 }, icon: IconH3 },
  { key: 'h4', label: 'Heading 4', type: 'heading', props: { level: 4 }, icon: IconH4 },
  { key: 'bullet', label: 'Bullet List', type: 'bulletListItem', icon: IconList },
  { key: 'numbered', label: 'Numbered List', type: 'numberedListItem', icon: IconListNumbers },
  { key: 'check', label: 'Check List', type: 'checkListItem', icon: IconListCheck },
  { key: 'quote', label: 'Quote', type: 'quote', icon: IconBlockquote },
  { key: 'code', label: 'Code Block', type: 'codeBlock', icon: IconCode },
];

/** Direct one-tap block style buttons on phones so users never have to hunt through a dropdown above the keyboard. */
function QuickStyleButtons() {
  const Components = useComponentsContext()!;
  const editor = useBlockNoteEditor<any, any, any>();
  const blocks = useSelectedBlocks(editor);
  const current = blocks[0];
  if (!current || !QUICK_STYLES.some((s) => s.type === current.type)) return null;
  return (
    <>
      {QUICK_STYLES.map((style) => {
        const Icon = style.icon;
        const active =
          current.type === style.type &&
          (!style.props || Object.entries(style.props).every(([k, v]) => (current.props as Record<string, unknown>)?.[k] === v));
        return (
          <Components.FormattingToolbar.Button
            key={style.key}
            className="bn-button"
            label={style.label}
            mainTooltip={style.label}
            isSelected={active}
            onClick={() => {
              editor.focus();
              const targetBlocks = editor.getSelection()?.blocks || [editor.getTextCursorPosition().block];
              editor.transact(() => {
                for (const b of targetBlocks) {
                  const nextContent = style.type === 'codeBlock' ? inlineWithMarkdownLinks((b as { content?: unknown }).content) : undefined;
                  editor.updateBlock(b, {
                    type: style.type,
                    props: style.props,
                    ...(nextContent !== undefined && nextContent !== (b as { content?: unknown }).content ? { content: nextContent as any } : {}),
                  });
                }
              });
            }}
            icon={<Icon size={16} />}
          />
        );
      })}
    </>
  );
}

/** Quick cell actions shown when the cursor is inside a table cell (lists + inline image). */
function TableCellTools() {
  const Components = useComponentsContext()!;
  const editor = useBlockNoteEditor<any, any, any>();
  const blocks = useSelectedBlocks(editor);
  const inCell = !!blocks.length && isInTableCell(editor as unknown as Editor);
  if (!inCell || !editor.isEditable) return null;
  return (
    <>
      <Components.FormattingToolbar.Button
        className="bn-button"
        label="Cell Bullet List"
        mainTooltip="Bullet list in cell"
        onClick={() => insertCellListItem(editor as unknown as Editor, 'bullet')}
        icon={<IconList size={16} />}
      />
      <Components.FormattingToolbar.Button
        className="bn-button"
        label="Cell Numbered List"
        mainTooltip="Numbered list in cell"
        onClick={() => insertCellListItem(editor as unknown as Editor, 'numbered')}
        icon={<IconListNumbers size={16} />}
      />
      <Components.FormattingToolbar.Button
        className="bn-button"
        label="Cell Check List"
        mainTooltip="Checklist in cell"
        onClick={() => insertCellListItem(editor as unknown as Editor, 'check')}
        icon={<IconListCheck size={16} />}
      />
      <Components.FormattingToolbar.Button
        className="bn-button"
        label="Cell Image"
        mainTooltip="Insert image in cell"
        onClick={() => {
          editor.focus();
          editor.insertInlineContent([{ type: 'inline-image', props: { url: '', name: '', width: 180 } }]);
        }}
        icon={<IconPhoto size={16} />}
      />
    </>
  );
}

/** For a selected picture or video: its width, as presets (dragging its edges still works for anything in between). */
function ImageSizeButtons() {
  const Components = useComponentsContext()!;
  const editor = useBlockNoteEditor<any, any, any>();
  const blocks = useSelectedBlocks(editor);
  const block = blocks.length === 1 ? blocks[0] : undefined;
  if (!block || !editor.isEditable || (block.type !== 'image' && block.type !== 'video')) return null;
  const width = Number((block.props as { previewWidth?: number }).previewWidth) || 512;
  const sizes = [
    { label: 'Small', text: 'S', px: 240 },
    { label: 'Medium', text: 'M', px: 400 },
    { label: 'Large', text: 'L', px: 640 },
    // wider than any column: the picture then fills the width it is given
    { label: 'Full width', text: 'XL', px: 4000 },
  ];
  const nearest = sizes.reduce((best, o) => (Math.abs(o.px - width) < Math.abs(best.px - width) ? o : best));
  return (
    <>
      {sizes.map((o) => (
        <Components.FormattingToolbar.Button
          key={o.label}
          className="bn-button"
          label={`${o.label} picture`}
          mainTooltip={`${o.label}${o.px < 4000 ? ` (${o.px}px)` : ''}`}
          icon={<span style={{ fontSize: 12, fontWeight: 700, width: 18, textAlign: 'center' }}>{o.text}</span>}
          isSelected={nearest === o}
          onClick={() => editor.updateBlock(block, { props: { previewWidth: o.px } } as any)}
        />
      ))}
    </>
  );
}

/**
 * Columns, the way Anytype does it: drag a block to the left or right edge of another block and the two sit side by
 * side in a row; drag the gap between columns to resize them; drag a block back between rows to stack it again.
 * (There is no text wrapping, so nothing flows around anything and layouts can't fight each other.)
 *
 * A row is a run of neighbouring top-level blocks that share a row id. That, and each column's width in twelfths of
 * the page column, is kept in the document next to the text by block id (not inside the blocks), so it works for
 * every kind of block, everyone sees it live, and pages that never use columns are untouched. Phones show every
 * block full width.
 */
interface Slot {
  /** row id */
  r: string;
  /** width in twelfths; all columns of a row have one and they add up to 12, or none (equal widths) */
  s?: number;
}

const MAX_COLUMNS = 4;
const MIN_SPAN = 2;

const parseSlot = (raw: string | undefined): Slot | null => {
  try {
    const v = JSON.parse(raw ?? 'null') as Slot | null;
    return v && typeof v.r === 'string' && v.r ? { r: v.r.slice(0, 40), s: typeof v.s === 'number' ? Math.round(v.s) : undefined } : null;
  } catch {
    return null;
  }
};

interface PlacedRow {
  id: string;
  /** block ids, left to right */
  members: string[];
  /** twelfths per member */
  spans: number[];
}

/** The rows of a page, from the document's block order and its slots. Runs of one block are not rows. */
export function placedRows(doc: Y.Doc): PlacedRow[] {
  const layouts = doc.getMap<string>('layouts');
  if (layouts.size === 0) return [];
  const group = doc.getXmlFragment('document-store').get(0);
  if (!(group instanceof Y.XmlElement)) return [];
  const rows: PlacedRow[] = [];
  let run: { id: string; ids: string[]; slots: Slot[] } | null = null;
  const close = () => {
    if (run && run.ids.length >= 2 && run.ids.length <= MAX_COLUMNS) {
      const given = run.slots.map((x) => x.s);
      const ok = given.every((v) => typeof v === 'number' && v >= MIN_SPAN) && given.reduce<number>((a, b) => a + (b ?? 0), 0) === 12;
      rows.push({ id: run.id, members: run.ids, spans: ok ? (given as number[]) : run.ids.map(() => 12 / run!.ids.length) });
    }
    run = null;
  };
  for (const child of group.toArray()) {
    const id = child instanceof Y.XmlElement ? String(child.getAttribute('id') ?? '') : '';
    const slot = id ? parseSlot(layouts.get(id)) : null;
    if (!slot) {
      close();
      continue;
    }
    if (run && run.id === slot.r) {
      run.ids.push(id);
      run.slots.push(slot);
    } else {
      close();
      run = { id: slot.r, ids: [id], slots: [slot] };
    }
  }
  close();
  return rows;
}

/** The stylesheet that lays the rows out: the page's top-level blocks become a 12-column grid, and each column spans its share. */
export function layoutCss(doc: Y.Doc): string {
  const rows = placedRows(doc);
  if (!rows.length) return '';
  const rules = ['.page .bn-editor > .bn-block-group{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));column-gap:28px;align-items:start}', '.page .bn-editor > .bn-block-group > .bn-block-outer{grid-column:1/-1;min-width:0}'];
  for (const row of rows) {
    row.members.forEach((id, i) => {
      if (/^[\w-]{1,80}$/.test(id)) rules.push(`.page .bn-editor > .bn-block-group > .bn-block-outer[data-id="${id}"]{grid-column:${i === 0 ? '1 / ' : ''}span ${row.spans[i]}}`);
    });
  }
  // On a phone the columns stack. While editing, a bar on the left shows which blocks belong to one row.
  const marks: string[] = [];
  for (const row of rows) {
    row.members.forEach((id, i) => {
      if (!/^[\w-]{1,80}$/.test(id)) return;
      const sel = `.page .bn-editor[contenteditable="true"] > .bn-block-group > .bn-block-outer[data-id="${id}"]`;
      marks.push(`${sel}{border-left:3px solid color-mix(in srgb, var(--accent) 55%, transparent);padding-left:10px;margin-left:2px}`);
      if (i === 0) marks.push(`${sel}::before{content:'Columns \\00B7 side by side on wider screens';display:block;font:600 10.5px/1.6 var(--mantine-font-family);color:var(--muted);letter-spacing:.02em}`);
    });
  }
  return `@media (min-width: 48.01em){${rules.join('')}}@media (max-width: 48em){${marks.join('')}}`;
}

/** ProseMirror draws its own drop line while a block is dragged; when we take the drop over, it has to be told to let go. */
const clearDropCursor = () => document.querySelector('.page .bn-editor')?.dispatchEvent(new DragEvent('dragleave', { bubbles: true }));

const topBlocks = () => [...document.querySelectorAll<HTMLElement>('.page .bn-editor > .bn-block-group > .bn-block-outer')];

/** Puts `moved` beside `target` (left or right), in the target's row if it has one, with equal widths. */
function dropBeside(editor: BlockNoteEditor<any, any, any>, doc: Y.Doc, movedId: string, targetId: string, side: 'left' | 'right'): void {
  const layouts = doc.getMap<string>('layouts');
  const row = placedRows(doc).find((r) => r.members.includes(targetId));
  const rowId = row?.id ?? crypto.randomUUID().slice(0, 8);
  const moved = editor.getBlock(movedId);
  const target = editor.getBlock(targetId);
  if (!moved || !target) return;
  doc.transact(() => {
    editor.removeBlocks([moved]);
    editor.insertBlocks([moved as any], target, side === 'left' ? 'before' : 'after');
    // everyone in the row goes back to equal widths
    for (const id of row?.members ?? [targetId]) layouts.set(id, JSON.stringify({ r: rowId }));
    layouts.set(movedId, JSON.stringify({ r: rowId }));
  });
  // the move drops the selection; keep the cursor in the block that was moved
  try {
    editor.setTextCursorPosition(movedId, 'end');
  } catch {
    /* a block without text (a picture) has no cursor */
  }
}

function leaveRow(doc: Y.Doc, id: string): void {
  const layouts = doc.getMap<string>('layouts');
  const row = placedRows(doc).find((r) => r.members.includes(id));
  doc.transact(() => {
    layouts.delete(id);
    if (row && row.members.length === 2) for (const other of row.members) layouts.delete(other); // a lone column is just a block
    else if (row) for (const other of row.members.filter((m) => m !== id)) layouts.set(other, JSON.stringify({ r: row.id }));
  });
}

/** The drag-and-drop part: a drop line on the edge being aimed at, the drop itself, and handles to resize columns. */
function ColumnsLayer({ editor, doc, canEdit }: { editor: BlockNoteEditor<any, any, any>; doc: Y.Doc; canEdit: boolean }) {
  const phone = useMediaQuery('(max-width: 48em)');
  const [hint, setHint] = useState<{ top: number; left: number; height: number } | null>(null);
  const [handles, setHandles] = useState<{ row: PlacedRow; index: number; x: number; top: number; height: number }[]>([]);
  const dragged = useRef<string | null>(null);

  // Handles sit in the gaps between the columns of each row.
  const measure = useCallback(() => {
    const rows = placedRows(doc);
    const out: typeof handles = [];
    for (const row of rows) {
      const boxes = row.members.map((id) => document.querySelector<HTMLElement>(`.page .bn-block-outer[data-id="${id}"]`)?.getBoundingClientRect());
      for (let i = 0; i < boxes.length - 1; i++) {
        const a = boxes[i];
        const b = boxes[i + 1];
        if (!a || !b) continue;
        out.push({ row, index: i, x: (a.right + b.left) / 2, top: Math.min(a.top, b.top), height: Math.max(a.bottom, b.bottom) - Math.min(a.top, b.top) });
      }
    }
    setHandles((current) => (current.length === 0 && out.length === 0 ? current : out));
  }, [doc]);
  useEffect(() => {
    const layouts = doc.getMap<string>('layouts');
    const frag = doc.getXmlFragment('document-store');
    let frame = 0;
    const later = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    layouts.observe(later);
    if (layouts.size) frag.observeDeep(later);
    const unsub = editor.onChange(later);
    window.addEventListener('resize', later);
    window.addEventListener('scroll', later, true);
    later();
    return () => {
      layouts.unobserve(later);
      frag.unobserveDeep(later);
      unsub();
      window.removeEventListener('resize', later);
      window.removeEventListener('scroll', later, true);
      cancelAnimationFrame(frame);
    };
  }, [doc, editor, measure]);

  // Drag a block (by BlockNote's own handle) to a block's left or right edge.
  useEffect(() => {
    if (!canEdit || phone) return;
    const rowSizeOf = (id: string) => placedRows(doc).find((r) => r.members.includes(id))?.members.length ?? 1;
    const aim = (e: DragEvent): { id: string; side: 'left' | 'right'; rect: DOMRect } | null => {
      const moved = dragged.current;
      if (!moved) return null;
      for (const el of topBlocks()) {
        const r = el.getBoundingClientRect();
        if (e.clientY < r.top || e.clientY > r.bottom) continue;
        const id = el.getAttribute('data-id') ?? '';
        if (!id || id === moved) return null;
        const edge = Math.min(64, r.width * 0.2);
        const side = e.clientX <= r.left + edge && e.clientX >= r.left - 60 ? 'left' : e.clientX >= r.right - edge && e.clientX <= r.right + 60 ? 'right' : null;
        if (!side) return null;
        const inRow = placedRows(doc).find((x) => x.members.includes(id));
        if (!inRow?.members.includes(moved) && rowSizeOf(id) >= MAX_COLUMNS) return null;
        return { id, side, rect: r };
      }
      return null;
    };
    const onStart = () => {
      try {
        dragged.current = editor.getTextCursorPosition().block.id;
      } catch {
        dragged.current = null;
      }
    };
    const onOver = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes('blocknote/html')) return;
      const hit = aim(e);
      if (!hit) return setHint(null);
      clearDropCursor();
      e.preventDefault();
      e.stopPropagation();
      setHint({ left: hit.side === 'left' ? hit.rect.left - 14 : hit.rect.right + 12, top: hit.rect.top, height: hit.rect.height });
    };
    const onDrop = (e: DragEvent) => {
      const hit = e.dataTransfer?.types.includes('blocknote/html') ? aim(e) : null;
      setHint(null);
      if (!hit || !dragged.current) return;
      e.preventDefault();
      e.stopPropagation();
      clearDropCursor();
      dropBeside(editor, doc, dragged.current, hit.id, hit.side);
      dragged.current = null;
    };
    const onEnd = () => {
      dragged.current = null;
      setHint(null);
    };
    // bubbling: BlockNote's drag handle has already selected the block it is dragging by the time this runs
    document.addEventListener('dragstart', onStart);
    document.addEventListener('dragover', onOver, true);
    document.addEventListener('drop', onDrop, true);
    document.addEventListener('dragend', onEnd);
    return () => {
      document.removeEventListener('dragstart', onStart);
      document.removeEventListener('dragover', onOver, true);
      document.removeEventListener('drop', onDrop, true);
      document.removeEventListener('dragend', onEnd);
    };
  }, [editor, doc, canEdit, phone]);

  // Drag a gap to resize the two columns beside it (snapping to twelfths).
  const resize = (h: (typeof handles)[number]) => (down: React.PointerEvent) => {
    down.preventDefault();
    const layouts = doc.getMap<string>('layouts');
    const start = down.clientX;
    const grid = document.querySelector<HTMLElement>('.page .bn-editor > .bn-block-group')?.getBoundingClientRect().width ?? 1;
    const unit = grid / 12;
    const base = h.row.spans.slice();
    const move = (e: PointerEvent) => {
      const step = Math.round((e.clientX - start) / unit);
      const left = Math.min(Math.max(base[h.index]! + step, MIN_SPAN), base[h.index]! + base[h.index + 1]! - MIN_SPAN);
      const spans = base.slice();
      spans[h.index + 1] = base[h.index]! + base[h.index + 1]! - left;
      spans[h.index] = left;
      doc.transact(() => h.row.members.forEach((id, i) => layouts.set(id, JSON.stringify({ r: h.row.id, s: spans[i] }))));
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  if (phone || !canEdit) return null;
  return (
    <>
      {hint && <div className="column-drop-hint" style={{ left: hint.left, top: hint.top, height: hint.height }} />}
      {handles.map((h) => (
        <div
          key={`${h.row.id}-${h.index}`}
          className="column-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize columns"
          style={{ left: h.x - 7, top: h.top, height: h.height }}
          onPointerDown={resize(h)}
        >
          <span />
        </div>
      ))}
    </>
  );
}

/** The same thing without dragging, for the selected block: put it beside the block above, or back to full width. */
function ColumnsButton({ doc, forceTop, testId }: { doc: Y.Doc; forceTop?: boolean; testId?: string }) {
  const Components = useComponentsContext()!;
  const editor = useBlockNoteEditor<any, any, any>();
  const uiMode = useUIMode();
  const portalElement = usePortalElement();
  const blocks = useSelectedBlocks(editor);
  const [open, setOpen] = useState(false);
  const phone = useMediaQuery('(max-width: 48em)');
  const [, bump] = useState(0);
  const layouts = doc.getMap<string>('layouts');
  useEffect(() => {
    const on = () => bump((n) => n + 1);
    layouts.observe(on);
    return () => layouts.unobserve(on);
  }, [layouts]);
  const block = blocks[0];
  if (!block || !editor.isEditable) return null;
  const inRow = placedRows(doc).find((r) => r.members.includes(block.id));
  const above = editor.getPrevBlock(block);
  const below = editor.getNextBlock(block);
  const topLevel = editor.document.some((b: { id: string }) => b.id === block.id);
  const openUp = !!forceTop || uiMode === 'mobile';
  const act = (fn: () => void) => () => {
    editor.focus();
    fn();
    setOpen(false);
    editor.focus();
  };
  const item = (label: string, hint: string, onClick: () => void, disabled = false) => (
    <Button
      variant="subtle"
      color="gray"
      size="compact-sm"
      justify="flex-start"
      fullWidth
      disabled={disabled}
      onMouseDown={(e) => e.preventDefault()}
      onClick={act(onClick)}
      title={hint}
    >
      {label}
    </Button>
  );
  const buttonProps: Record<string, unknown> = testId ? { 'data-test': testId } : {};
  return (
    <Popover
      opened={open}
      onChange={setOpen}
      position={openUp ? 'top' : 'bottom'}
      shadow="md"
      withinPortal={!!portalElement}
      portalProps={portalElement ? { target: portalElement } : undefined}
      floatingStrategy="fixed"
      middlewares={{ flip: !openUp, shift: { padding: 8 }, inline: false }}
      trapFocus={false}
      closeOnClickOutside
    >
      <Popover.Target>
        <div
          onMouseDownCapture={(e) => {
            e.preventDefault();
            e.stopPropagation();
          }}
          onPointerDownCapture={(e) => {
            e.preventDefault();
          }}
        >
          <Components.FormattingToolbar.Button
            className="bn-button"
            label="Columns"
            mainTooltip="Columns: put blocks side by side (or drag a block to another block's edge)"
            icon={<IconLayoutColumns size={18} />}
            isSelected={open || !!inRow}
            onClick={() => {
              if (!editor.isFocused()) editor.focus();
              setOpen((o) => !o);
            }}
            {...buttonProps}
          />
        </div>
      </Popover.Target>
      <Popover.Dropdown w={260} onMouseDown={(e) => e.preventDefault()} onPointerDown={(e) => e.preventDefault()} style={phone ? { maxWidth: 'calc(100vw - 24px)' } : undefined}>
        <Stack gap={2}>
          <Text size="sm" fw={600} mb={2}>Layout</Text>
          {item('Move up', 'Move this block above the one before it', () => editor.moveBlocksUp())}
          {item('Move down', 'Move this block below the one after it', () => editor.moveBlocksDown())}
          {item('Beside the block above', 'Make a row of this block and the one above it', () => above && dropBeside(editor, doc, block.id, above.id, 'right'), !topLevel || !above || (!inRow?.members.includes(above.id) && (placedRows(doc).find((r) => r.members.includes(above.id))?.members.length ?? 1) >= MAX_COLUMNS))}
          {item('Beside the block below', 'Make a row of this block and the one below it', () => below && dropBeside(editor, doc, block.id, below.id, 'left'), !topLevel || !below)}
          {item('Equal widths', 'Share the row evenly', () => inRow && doc.transact(() => inRow.members.forEach((id) => layouts.set(id, JSON.stringify({ r: inRow.id })))), !inRow)}
          {item('Full width again', 'Take this block out of its row', () => leaveRow(doc, block.id), !inRow)}
          <Text size="xs" c="dimmed" mt={4}>
            {phone ? 'Columns sit side by side on wider screens; on a phone they stack, marked by a bar on the left.' : 'Tip: drag a block by its handle to the left or right edge of another block, and drag the gap between columns to resize.'}
          </Text>
        </Stack>
      </Popover.Dropdown>
    </Popover>
  );
}

function QuickHighlightButton() {
  const Components = useComponentsContext()!;
  const editor = useBlockNoteEditor<any, any, any>();
  const blocks = useSelectedBlocks(editor);
  if (!editor.isEditable || !blocks.some((b) => b.content !== undefined)) return null;
  const active = editor.getActiveStyles().backgroundColor === 'yellow';
  return (
    <Components.FormattingToolbar.Button
      className="bn-button"
      label="Highlight"
      mainTooltip="Toggle yellow highlight"
      isSelected={active}
      icon={<IconHighlight size={16} />}
      onClick={() => {
        editor.focus();
        if (active) editor.removeStyles({ backgroundColor: 'yellow' });
        else editor.addStyles({ backgroundColor: 'yellow' });
      }}
    />
  );
}

function InlineLatexButton() {
  const Components = useComponentsContext()!;
  const editor = useBlockNoteEditor<any, any, any>();
  const blocks = useSelectedBlocks(editor);
  if (!editor.isEditable || !blocks.some((b) => b.content !== undefined)) return null;
  return (
    <Components.FormattingToolbar.Button
      className="bn-button"
      label="Inline LaTeX"
      mainTooltip="Insert or convert selection to inline LaTeX"
      icon={<IconMathFunction size={16} />}
      onClick={() => {
        const selected = editor.getSelectedText().trim();
        editor.focus();
        editor.insertInlineContent([{ type: 'latex-inline', props: { source: selected } } as any]);
      }}
    />
  );
}

function ClearFormattingButton() {
  const Components = useComponentsContext()!;
  const editor = useBlockNoteEditor<any, any, any>();
  const blocks = useSelectedBlocks(editor);
  if (!editor.isEditable || !blocks.some((b) => b.content !== undefined)) return null;
  return (
    <Components.FormattingToolbar.Button
      className="bn-button"
      label="Clear formatting"
      mainTooltip="Clear inline styles"
      icon={<IconClearFormatting size={16} />}
      onClick={() => {
        editor.focus();
        editor.removeStyles({
          bold: true,
          italic: true,
          underline: true,
          strike: true,
          code: true,
          textColor: editor.getActiveStyles().textColor || 'default',
          backgroundColor: editor.getActiveStyles().backgroundColor || 'default',
        } as any);
      }}
    />
  );
}

function DuplicateBlockButton() {
  const Components = useComponentsContext()!;
  const editor = useBlockNoteEditor<any, any, any>();
  const blocks = useSelectedBlocks(editor);
  const block = blocks.length === 1 ? blocks[0] : undefined;
  if (!block || !editor.isEditable) return null;
  return (
    <Components.FormattingToolbar.Button
      className="bn-button"
      label="Duplicate block"
      mainTooltip="Duplicate block below"
      icon={<IconCopy size={16} />}
      onClick={() => {
        editor.focus();
        const copy = { type: block.type, props: { ...(block.props as Record<string, unknown>) }, ...(block.content !== undefined ? { content: block.content } : {}), ...(block.children?.length ? { children: block.children } : {}) };
        editor.insertBlocks([copy as any], block, 'after');
      }}
    />
  );
}

function SaveRemoteFileButton({ pageId, onError }: { pageId: string; onError: (m: string) => void }) {
  const Components = useComponentsContext()!;
  const editor = useBlockNoteEditor<any, any, any>();
  const blocks = useSelectedBlocks(editor);
  const [busy, setBusy] = useState(false);
  const block = blocks.length === 1 ? blocks[0] : undefined;
  if (!block || !editor.isEditable || !['image', 'video', 'audio', 'pdf', 'html', 'file'].includes(block.type)) return null;
  const props = block.props as { url?: string; name?: string };
  const url = String(props.url ?? '').trim();
  const isRemote = /^https?:\/\//i.test(url) && !url.startsWith(`${window.location.origin}/api/files/`);
  if (!isRemote) return null;
  return (
    <Components.FormattingToolbar.Button
      className="bn-button"
      label="Save to storage"
      mainTooltip="Download remote URL to workspace storage"
      icon={<IconCloudDownload size={16} />}
      onClick={async () => {
        if (busy) return;
        setBusy(true);
        try {
          const saved = await startBackgroundTask(
            'Saving remote file to storage',
            async ({ update }) => {
              update({ detail: url, progress: 35 });
              const f = await api.downloadRemoteFile(pageId, url, props.name || undefined);
              update({ detail: `Saved ${f.name}`, progress: 100 });
              return f;
            },
            { detail: url, progress: 15 }
          );
          editor.updateBlock(block, { props: { url: saved.url, name: saved.name } } as any);
        } catch (e) {
          onError(errorText(e));
        } finally {
          setBusy(false);
        }
      }}
    />
  );
}

function HideKeyboardButton() {
  const Components = useComponentsContext()!;
  const editor = useBlockNoteEditor<any, any, any>();
  return (
    <Components.FormattingToolbar.Button
      className="bn-button bn-mobile-kb-dismiss"
      label="Hide keyboard"
      mainTooltip="Hide keyboard"
      icon={<IconKeyboardHide size={17} />}
      onClick={() => {
        editor.blur();
        const active = document.activeElement;
        if (active instanceof HTMLElement) active.blur();
        document.querySelector<HTMLElement>('.page .bn-editor[contenteditable="true"]')?.blur();
      }}
    />
  );
}

function CommentButton({ onClick }: { onClick: () => void }) {
  const Components = useComponentsContext()!;
  const editor = useBlockNoteEditor<any, any, any>();
  const canCommentHere = useEditorState({
    editor,
    selector: ({ editor: ed }) => {
      if (ed.getSelectedText().trim().length > 0) return true;
      const selected = ed.getSelection()?.blocks ?? [ed.getTextCursorPosition().block];
      return selected.some((b) => b.type === 'image' && String((b.props as { url?: string }).url ?? '').trim().length > 0);
    },
  });
  if (!canCommentHere) return null;
  return (
    <Components.FormattingToolbar.Button
      className="bn-button"
      label="Comment"
      mainTooltip="Comment on the selection or image"
      icon={<IconMessagePlus size={18} />}
      onClick={onClick}
    />
  );
}

/** The page emoji, with a picker for editors. */
function IconPicker({ icon, editable, onPick }: { icon: string; editable: boolean; onPick: (icon: string) => void }) {
  const [open, setOpen] = useState(false);
  if (!editable) return icon ? <span className="page-icon">{icon}</span> : null;
  return (
    <Popover opened={open} onChange={setOpen} position="bottom-start" shadow="md" withinPortal>
      <Popover.Target>
        {icon ? (
          <UnstyledButton className="page-icon" onClick={() => setOpen((o) => !o)} aria-label="Change icon">
            {icon}
          </UnstyledButton>
        ) : (
          <Tooltip label="Add icon">
            <UnstyledButton className="add-icon add-icon-pill" onClick={() => setOpen((o) => !o)} aria-label="Add icon">
              <IconMoodSmile size={15} />
              <span>Add icon</span>
            </UnstyledButton>
          </Tooltip>
        )}
      </Popover.Target>
      <Popover.Dropdown p="xs">
        <EmojiGrid
          onSelect={(e) => (onPick(e), setOpen(false))}
          onRemove={icon ? () => (onPick(''), setOpen(false)) : undefined}
        />
      </Popover.Dropdown>
    </Popover>
  );
}

/** For read mode: a toolbar over selected text or clicked image for instant highlighting or commenting. */
function SelectionComment({ editor, onComment, pageId, onError }: {
  editor: Editor;
  onComment: (quote: string, anchor?: { page?: number; rects?: number[][]; pdfUrl?: string; start?: number; end?: number }, color?: string, shape?: string) => void;
  pageId: string;
  onError?: (message: string) => void;
}) {
  const [at, setAt] = useState<{ x: number; y: number; bottom: number; text: string; start: number; end: number; imageUrl?: string } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  // Keep the toolbar inside the window: shift it sideways at the edges, and put it under the text near the top.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !at) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const margin = 8;
    const left = Math.min(Math.max(at.x, w / 2 + margin), window.innerWidth - w / 2 - margin);
    el.style.left = `${left}px`;
    const above = at.y - h - margin >= margin;
    el.style.top = `${above ? at.y : at.bottom + h + 2 * margin}px`;
  }, [at]);
  const [shape, setShape] = useState<HighlightShape>('highlight');
  const [color, setColor] = useState<string>('yellow');
  useEffect(() => {
    const update = () => {
      const sel = window.getSelection();
      const text = sel?.toString().trim() ?? '';
      const node = sel?.anchorNode;
      const editorEl = node && (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('.bn-editor');
      // A PDF has its own toolbar (it also stores where on the page the selection is).
      const inPdf = node && (node instanceof Element ? node : node.parentElement)?.closest('.pdf-reader');
      if (!text || !editorEl || !sel?.rangeCount || inPdf) {
        setAt((cur) => (cur?.imageUrl ? cur : null));
        return;
      }
      const range = sel.getRangeAt(0);
      const offsets = getSelectionOffsets(editorEl, range);
      if (!offsets) return setAt(null);
      const r = range.getBoundingClientRect();
      setAt({ x: r.left + r.width / 2, y: r.top, bottom: r.bottom, text: offsets.text, start: offsets.start, end: offsets.end });
    };
    const onDocClick = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('.selection-comment')) return;
      if (target instanceof HTMLImageElement && target.closest('.page .bn-editor') && !target.closest('.pdf-reader')) {
        const imageUrl = target.getAttribute('src') || target.src;
        if (!imageUrl) return;
        const r = target.getBoundingClientRect();
        const blockEl = target.closest('.bn-block-content');
        const cap = blockEl?.querySelector('.bn-file-caption')?.textContent?.trim();
        const label = `Image: ${cap || target.alt || 'image'}`.slice(0, 2000);
        setShape('box');
        setAt({ x: r.left + r.width / 2, y: Math.max(64, r.top), bottom: r.bottom, text: label, start: 0, end: 0, imageUrl });
        return;
      }
      if (!window.getSelection()?.toString().trim()) setAt(null);
    };
    document.addEventListener('selectionchange', update);
    document.addEventListener('click', onDocClick);
    return () => {
      document.removeEventListener('selectionchange', update);
      document.removeEventListener('click', onDocClick);
    };
  }, []);
  if (!at) return null;
  return (
    <div ref={box} className="selection-comment selection-highlight-toolbar" style={{ left: at.x, top: at.y }}>
      <div className="selection-shape-buttons" role="toolbar" aria-label="Highlight shape">
        {HIGHLIGHT_SHAPES.map((s) => (
          <button
            key={s.value}
            type="button"
            className="selection-shape-btn"
            aria-label={s.label}
            title={s.label}
            aria-pressed={shape === s.value}
            style={{ '--highlight-color': COMMENT_COLORS.find((c) => c.value === color)?.color || '#facc15' } as React.CSSProperties}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => setShape(s.value)}
          >
            <span className={`shape-icon shape-${s.value}`}>Ab</span>
          </button>
        ))}
      </div>
      <span className="selection-sep" />
      <div className="selection-highlight-palette" role="toolbar" aria-label="Highlight color">
        {COMMENT_COLORS.map((item) => (
          <button
            key={item.value}
            type="button"
            className={color === item.value ? 'selection-color is-selected' : 'selection-color'}
            style={{ '--highlight-color': item.color } as React.CSSProperties}
            aria-label={`${item.label} highlight`}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              setColor(item.value);
              api.addComment(pageId, '', {
                quote: at.text.slice(0, 2000),
                quoteColor: item.value,
                quoteShape: shape,
                ...(at.imageUrl ? { quotePdfUrl: at.imageUrl } : { quoteStart: at.start, quoteEnd: at.end }),
              }).then(() => {
                window.dispatchEvent(new CustomEvent('cloud-doc-comments-changed'));
                window.getSelection()?.collapseToEnd(); // removeAllRanges() leaves ProseMirror swallowing the next mousedown, so nothing can be selected again
                setAt(null);
              }).catch((e) => {
                onError?.(errorText(e));
              });
            }}
          />
        ))}
      </div>
      <button
        type="button"
        className="selection-comment-action"
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          onComment(at.text.slice(0, 2000), at.imageUrl ? { pdfUrl: at.imageUrl } : { start: at.start, end: at.end }, color, shape);
          window.getSelection()?.collapseToEnd(); // removeAllRanges() leaves ProseMirror swallowing the next mousedown, so nothing can be selected again
          setAt(null);
        }}
      >
        Take note
      </button>
    </div>
  );
}
