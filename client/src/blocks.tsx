import { BlockNoteSchema, createCodeBlockSpec, defaultBlockSpecs, defaultInlineContentSpecs } from '@blocknote/core';
import { CODE_LANGUAGES, resolveCodeLanguage } from './codeHighlight';
import { createReactBlockSpec, createReactInlineContentSpec, ResizableFileBlockWrapper } from '@blocknote/react';
import { IconArrowAutofitHeight, IconArrowAutofitWidth, IconChevronDown, IconChevronUp, IconCloudDownload, IconDownload, IconExternalLink, IconFile, IconFileTypePdf, IconLink, IconPhoto, IconScissors, IconTrash, IconWorld, IconX, IconZoomIn, IconZoomOut } from '@tabler/icons-react';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, type Comment } from './api';
import { createBookmarkBlockSpec } from './bookmarkCard';
import { collectHtmlMediaUrls, fixHtmlBaseAndUrls, fixHtmlDocumentInPlace, rewriteHtmlResourceUrls } from './htmlMedia';
import { loadPdfjs, type PDFDocumentLoadingTask, type PDFDocumentProxy } from './pdf';
import { startBackgroundTask } from './tasks';

/**
 * A PDF shown inline, like BlockNote's image and video blocks: upload or
 * link one, resize it, add a caption. Dropped or pasted PDFs land here.
 */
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
        <PdfReader
          url={props.block.props.url}
          name={props.block.props.name}
          pageId={props.block.props.pageId}
          commentable={props.block.props.commentable}
        />
      </ResizableFileBlockWrapper>
    ),
  }
);

/**
 * Which page is open and whether the viewer may comment on it. A PDF block used to carry both in its own properties,
 * written when it was inserted, so one added any other way (the /pdf menu, a paste, a copy from another page) had
 * neither: no highlight toolbar, and the page's highlights were never loaded. The open page is the source of truth.
 */
export const PageContext = createContext<{ pageId: string; canComment: boolean; canEdit?: boolean }>({ pageId: '', canComment: false, canEdit: false });

interface PdfSelection {
  text: string;
  page: number;
  rects: number[][];
  x: number;
  y: number;
  bottom?: number;
  color: string;
  shape: string;
}

export const HIGHLIGHT_SHAPES = [
  { value: 'highlight', label: 'Highlight' },
  { value: 'underline', label: 'Underline' },
  { value: 'strike', label: 'Strikethrough' },
  { value: 'box', label: 'Box' },
] as const;

export type HighlightShape = typeof HIGHLIGHT_SHAPES[number]['value'];

export const COMMENT_COLORS = [
  { value: 'yellow', label: 'Yellow', color: '#facc15' },
  { value: 'orange', label: 'Orange', color: '#fb923c' },
  { value: 'red', label: 'Red', color: '#fb7185' },
  { value: 'pink', label: 'Pink', color: '#e879f9' },
  { value: 'purple', label: 'Purple', color: '#a78bfa' },
  { value: 'blue', label: 'Blue', color: '#60a5fa' },
  { value: 'green', label: 'Green', color: '#34d399' },
] as const;

/**
 * The rectangles of a text selection in a PDF, as fractions of the page, tidied into one box per line.
 * A range over PDF.js text reports boxes for the whole text layer and its pieces, overlapping ones and
 * ones taller than any line; drawn as they come they smear over several lines. Keep the line-sized boxes,
 * drop any that merely contain others, and join neighbours on the same line.
 */
export function cleanRects(rects: number[][]): number[][] {
  const boxes = rects.filter((r) => r.length === 4 && r[2]! > 0.002 && r[3]! > 0.002 && r[3]! < 0.35 && r[2]! < 0.98);
  const inside = (a: number[], b: number[]) => b[0]! >= a[0]! - 0.002 && b[1]! >= a[1]! - 0.002 && b[0]! + b[2]! <= a[0]! + a[2]! + 0.002 && b[1]! + b[3]! <= a[1]! + a[3]! + 0.002;
  const lines = boxes.filter((a, i) => !boxes.some((b, j) => i !== j && inside(a, b) && (b[2]! * b[3]!) < (a[2]! * a[3]!) * 0.7));
  lines.sort((a, b) => a[1]! - b[1]! || a[0]! - b[0]!);
  const out: number[][] = [];
  for (const r of lines) {
    const last = out[out.length - 1];
    const sameLine = last && Math.abs((last[1]! + last[3]! / 2) - (r[1]! + r[3]! / 2)) < Math.min(last[3]!, r[3]!) * 0.5;
    if (last && sameLine && r[0]! <= last[0]! + last[2]! + 0.012) {
      const left = Math.min(last[0]!, r[0]!);
      const right = Math.max(last[0]! + last[2]!, r[0]! + r[2]!);
      const top = Math.min(last[1]!, r[1]!);
      const bottom = Math.max(last[1]! + last[3]!, r[1]! + r[3]!);
      out[out.length - 1] = [left, top, right - left, bottom - top];
    } else out.push([...r]);
  }
  return out;
}

function cloudFileId(raw: string | null | undefined): string {
  const m = /\/api\/files\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/|$)/i.exec(raw ?? '');
  return m?.[1] ?? '';
}

async function computeSha256(data: BufferSource): Promise<string> {
  if (typeof crypto === 'undefined' || !crypto.subtle) return '';
  const digest = await crypto.subtle.digest('SHA-256', data);
  return 'sha256:' + [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export function isHtmlComment(c: Pick<Comment, 'quote_page' | 'quote_pdf_url' | 'quote_start' | 'quote_end'>): boolean {
  return Boolean(c.quote_pdf_url && !c.quote_page && c.quote_start !== null && c.quote_end !== null);
}

/** Synchronizes ProseMirror's cached selection state after an isolated viewer handles pointer/selection events. */
function syncOuterEditorSelection(container: HTMLElement | null) {
  if (!container) return;
  type PmView = { domSelectionRange?: () => unknown; domObserver?: { currentSelection?: { set?: (range: unknown) => void } } };
  const host = container.closest('.ProseMirror') as (HTMLElement & { editor?: { view?: PmView } }) | null;
  const view = host?.editor?.view;
  if (view?.domSelectionRange) view.domObserver?.currentSelection?.set?.(view.domSelectionRange());
}

/** Returns the outer viewport bounding box of an HTML highlight mark when visible inside its frame. */
export function getHtmlHighlightViewportRect(threadId: string): { top: number; bottom: number; left: number; right: number; width: number; height: number } | null {
  const selector = `mark.cloud-doc-html-mark[data-thread-id="${CSS.escape(threadId)}"]`;
  for (const iframe of document.querySelectorAll<HTMLIFrameElement>('.html-reader iframe.html-frame')) {
    const doc = iframe.contentDocument;
    if (!doc) continue;
    const mark = doc.querySelector<HTMLElement>(selector);
    if (!mark) continue;
    const iframeRect = iframe.getBoundingClientRect();
    const wrap = iframe.closest<HTMLElement>('.html-frame-wrap');
    const wrapRect = wrap?.getBoundingClientRect() ?? iframeRect;
    const scaleX = iframe.offsetWidth > 0 ? iframeRect.width / iframe.offsetWidth : 1;
    const scaleY = iframe.offsetHeight > 0 ? iframeRect.height / iframe.offsetHeight : 1;
    const mr = mark.getBoundingClientRect();
    const top = iframeRect.top + mr.top * scaleY;
    const bottom = iframeRect.top + mr.bottom * scaleY;
    const left = iframeRect.left + mr.left * scaleX;
    const right = iframeRect.left + mr.right * scaleX;
    const visTop = Math.max(wrapRect.top, iframeRect.top);
    const visBottom = Math.min(wrapRect.bottom, iframeRect.bottom);
    if (bottom < visTop || top > visBottom) return null;
    return { top, bottom, left, right, width: right - left, height: bottom - top };
  }
  return null;
}

function SelectionHighlightToolbar({
  x,
  y,
  bottom,
  shape,
  color,
  onShapeChange,
  onPickColor,
  onTakeNote,
}: {
  x: number;
  y: number;
  bottom?: number;
  shape: string;
  color: string;
  onShapeChange: (shape: string) => void;
  onPickColor: (color: string) => void;
  onTakeNote: () => void;
}) {
  const toolbarRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = toolbarRef.current;
    if (!el) return;
    const margin = 8;
    const vw = window.visualViewport?.width ?? window.innerWidth;
    const vh = window.visualViewport?.height ?? window.innerHeight;
    const w = Math.min(el.offsetWidth, vw - 2 * margin);
    const left = Math.min(Math.max(x, w / 2 + margin), vw - w / 2 - margin);
    el.style.left = `${left}px`;
    // Re-measure height after clamping left/width in case flex-wrap changed the toolbar height on narrow phones.
    const h = el.offsetHeight;
    const isCoarse = typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;
    const belowTop = (bottom ?? y) + h + 2 * margin;
    const aboveFits = y - h - margin >= margin;
    const belowFits = belowTop <= vh - margin;
    // On touch devices (especially iOS Safari), prefer placing below the selection to stay clear of the native Copy menu.
    const placeBelow = isCoarse ? (belowFits || !aboveFits) : !aboveFits;
    const rawTop = placeBelow ? belowTop : y;
    const clampedTop = Math.min(Math.max(rawTop, h + margin + 8), vh - margin);
    el.style.top = `${clampedTop}px`;
  }, [x, y, bottom]);

  const toolbar = (
    <div ref={toolbarRef} className="pdf-comment-button" style={{ left: x, top: y }}>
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
            onClick={() => onShapeChange(s.value)}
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
            onClick={() => onPickColor(item.value)}
          />
        ))}
      </div>
      <button
        type="button"
        className="selection-comment-action"
        onMouseDown={(event) => event.preventDefault()}
        onClick={onTakeNote}
      >
        Take note
      </button>
    </div>
  );
  // Render via portal so overflow: clip and scrolling transformed ancestors never clip or misplace the toolbar on iOS Safari.
  return typeof document !== 'undefined' ? createPortal(toolbar, document.body) : toolbar;
}

function PdfReader({ url, name, pageId: blockPageId, commentable: blockCommentable }: { url: string; name: string; pageId: string; commentable: boolean }) {
  const page = useContext(PageContext);
  const pageId = page.pageId || blockPageId;
  const commentable = page.canComment || blockCommentable;
  const root = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [comments, setComments] = useState<Comment[]>([]);
  const [selection, setSelection] = useState<PdfSelection | null>(null);
  const [scale, setScale] = useState(1);
  const latest = useRef<(Omit<PdfSelection, 'color' | 'shape'> & { bottom?: number }) | null>(null);
  // How big the pages are drawn: to the viewer's width, to the window's height, or a chosen scale (1 = 100%).
  const [zoom, setZoom] = useState<{ mode: 'width' | 'page' | 'custom'; scale: number }>({ mode: 'width', scale: 1 });
  const [shownScale, setShownScale] = useState(1); // the scale the first page ended up drawn at
  const [pageCount, setPageCount] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);

  const loadComments = () => {
    if (!pageId) return;
    api.comments(pageId).then(setComments, () => setComments([]));
  };

  useEffect(() => {
    loadComments();
    window.addEventListener('cloud-doc-comments-changed', loadComments);
    return () => window.removeEventListener('cloud-doc-comments-changed', loadComments);
  }, [pageId]);

  // The document is fetched once per file; the pages are drawn again whenever the viewer's width changes,
  // so they always fit it.
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null);
  const [pdfFingerprint, setPdfFingerprint] = useState('');
  const [width, setWidth] = useState(0);

  const commentMatchesPdf = (comment: Comment) => {
    if (!comment.quote_page || !comment.quote_rects) return false;
    if (comment.quote_pdf_url === url) return true;
    const targetId = cloudFileId(url);
    if (targetId && cloudFileId(comment.quote_pdf_url) === targetId) return true;
    if (pdfFingerprint && comment.quote_pdf_fingerprint === pdfFingerprint) return true;
    return false;
  };

  useEffect(() => {
    if (!url) return;
    let cancelled = false;
    let task: PDFDocumentLoadingTask | null = null;
    setLoading(true);
    setError('');
    setDoc(null);
    setPdfFingerprint('');
    (async () => {
      const pdfjsLib = await loadPdfjs();
      let response: Response | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        response = await fetch(url, { cache: 'force-cache' });
        if (response.ok) break;
        if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (!response?.ok) {
        throw new Error(response?.status
          ? `PDF server returned ${response.status}${response.status === 502 ? ' (file storage/service unavailable)' : ''}.`
          : 'Could not retrieve the PDF.');
      }
      const data = new Uint8Array(await response.arrayBuffer());
      let fp = await computeSha256(data);
      task = pdfjsLib.getDocument({ data, disableRange: true, disableStream: true });
      const pdf = await task.promise;
      if (!fp) {
        const pdfJsFp = (pdf as unknown as { fingerprints?: (string | null)[] }).fingerprints?.find((v) => typeof v === 'string' && v);
        if (pdfJsFp) fp = `pdfjs:${pdfJsFp}`;
      }
      if (!cancelled) {
        setPdfFingerprint(fp);
        setDoc(pdf);
      }
    })().catch((e: Error) => {
      if (!cancelled) {
        setLoading(false);
        setError(e?.message || 'Could not open this PDF.');
      }
    });
    return () => {
      cancelled = true;
      void task?.destroy();
    };
  }, [url]);

  useEffect(() => {
    if (!root.current) return;
    const element = root.current;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // (A scrollbar appearing or going changes the width by ~15px: not worth drawing every page again for.)
    const measure = () => setWidth((current) => {
      const next = Math.round(element.clientWidth);
      return (next > current ? next - current >= 24 : current - next >= 4) ? next : current;
    });
    measure();
    const observer = new ResizeObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(measure, 150);
    });
    observer.observe(element);
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, [url]);

  // Which page is in view (shown in the toolbar), and jumping to one.
  useEffect(() => {
    if (!pageCount) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const container = root.current;
      if (!container) return;
      const middle = window.innerHeight * 0.4;
      let best = 1;
      let bestDistance = Infinity;
      container.querySelectorAll<HTMLElement>('.pdf-page').forEach((el) => {
        const r = el.getBoundingClientRect();
        const distance = r.top <= middle && r.bottom >= middle ? 0 : Math.min(Math.abs(r.top - middle), Math.abs(r.bottom - middle));
        if (distance < bestDistance) {
          bestDistance = distance;
          best = Number(el.dataset.page);
        }
      });
      setCurrentPage(best);
    };
    const onScroll = () => { if (!frame) frame = requestAnimationFrame(update); };
    document.addEventListener('scroll', onScroll, true);
    update();
    return () => {
      document.removeEventListener('scroll', onScroll, true);
      cancelAnimationFrame(frame);
    };
  }, [pageCount, zoom, width]);
  const jumpTo = (n: number) => {
    const target = Math.min(pageCount, Math.max(1, Math.round(n) || 1));
    setCurrentPage(target);
    root.current?.querySelector<HTMLElement>(`.pdf-page[data-page="${target}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  };
  const zoomBy = (factor: number) => setZoom({ mode: 'custom', scale: Math.min(6, Math.max(0.2, shownScale * factor)) });

  // Tell the editor to treat this block as a black box: it must not read the browser's selection inside it (that is
  // what turned a click or a drag in the viewer into "the whole block is selected", and then wrote that selection back
  // over the text), nor react to changes in it. Done on every render, as the editor may rebuild its record of the block.
  useEffect(() => {
    const dom = root.current?.closest('.node-pdf') as (HTMLElement & { pmViewDesc?: { ignoreMutation?: unknown; stopEvent?: unknown; __pdfBlackBox?: boolean } }) | null | undefined;
    const desc = dom?.pmViewDesc;
    if (desc && !desc.__pdfBlackBox) {
      desc.ignoreMutation = () => true;
      desc.stopEvent = (event: Event) => !(event.type === 'drop' || event.type.startsWith('drag'));
      desc.__pdfBlackBox = true;
    }
  });

  // Selecting text in the PDF: the editor must not take the mouse (it would select the whole block instead), and
  // the text layer needs its "selecting" state while the button is down.
  useEffect(() => {
    const container = root.current;
    if (!container) return;
    const down = (event: MouseEvent) => {
      event.stopPropagation();
      setSelection(null);
      latest.current = null;
      // While the editor has the focus it keeps writing its own selection over the browser's (on every update, such as
      // the one its side menu makes as the mouse moves), so give the focus up once the click has been handled.
      setTimeout(() => {
        const active = document.activeElement;
        // (only while it is being edited: a read-only editor has no focus to give up)
        if (active instanceof HTMLElement && active.closest('.bn-editor[contenteditable="true"]')) active.blur();
      }, 0);
      const layer = (event.target as Element | null)?.closest?.('.pdf-text-layer');
      if (layer) layer.classList.add('selecting');
    };
    const up = () => {
      container.querySelectorAll('.pdf-text-layer.selecting').forEach((layer) => layer.classList.remove('selecting'));
      syncEditorSelection();
    };
    // The editor also watches the browser's selection, and a selection inside this block (an island it can't edit)
    // is turned into "the whole block is selected", undoing what the mouse just did. So while the selection is in
    // the PDF, its change notices stop before the editor's listener (the toolbar here reads it on mouse-up).
    // The editor also re-reads the browser's selection whenever anything in its DOM changes, and finding it in this
    // block turns it into "the block is selected". Telling it that the selection it last saw is the current one
    // makes it leave this one alone.
    const syncEditorSelection = () => syncOuterEditorSelection(container);
    const guard = (event: Event) => {
      const selection = window.getSelection();
      if (selection && ((selection.anchorNode && container.contains(selection.anchorNode)) || (selection.focusNode && container.contains(selection.focusNode)))) {
        window.dispatchEvent(new CustomEvent('cloud-doc-pdf-selection')); // (the stop below would hide it from later listeners)
        event.stopImmediatePropagation();
        syncEditorSelection();
      }
    };
    // The marks don't take the mouse (they'd stop text under a highlight being selected), so a plain click on one is
    // found by position.
    const click = (event: MouseEvent) => {
      if (window.getSelection()?.toString()) return;
      const hit = [...container.querySelectorAll<HTMLElement>('.pdf-highlight')].find((mark) => {
        const r = mark.getBoundingClientRect();
        return event.clientX >= r.left && event.clientX <= r.right && event.clientY >= r.top && event.clientY <= r.bottom;
      });
      if (!hit?.dataset.commentId) return;
      const r = hit.getBoundingClientRect();
      window.dispatchEvent(new CustomEvent('cloud-doc-peek-comment', { detail: { id: hit.dataset.commentId, left: event.clientX, top: r.top, right: r.right, bottom: r.bottom, below: true } }));
    };
    container.addEventListener('click', click);
    container.addEventListener('mousedown', down);
    document.addEventListener('mouseup', up);
    window.addEventListener('blur', up);
    // selectionchange fires on document (and does not bubble to window in Safari/WebKit).
    document.addEventListener('selectionchange', guard, true);
    return () => {
      container.removeEventListener('click', click);
      container.removeEventListener('mousedown', down);
      document.removeEventListener('mouseup', up);
      window.removeEventListener('blur', up);
      document.removeEventListener('selectionchange', guard, true);
    };
  }, [url]);

  useEffect(() => {
    if (!doc || !root.current || width < 80) return;
    let cancelled = false;
    const container = root.current;
    const isCoarse = typeof window !== 'undefined' && (window.matchMedia?.('(pointer: coarse)').matches || window.matchMedia?.('(max-width: 48em)').matches);
    // Cap backing-store DPR and pixels so iOS Safari does not hit its canvas memory limit and kill the tab.
    const baseDpr = Math.min(window.devicePixelRatio || 1, isCoarse ? 1.5 : 2);
    const maxCanvasPixels = isCoarse ? 4_000_000 : 16_000_000;
    const renderRecycleDistance = isCoarse ? 4 : 12;
    let observer: IntersectionObserver | null = null;
    // Drawing again starts with one page, which would shrink the document and make the browser pull the scroll position
    // back to the new end. So: hold the height while drawing, and afterwards put the same spot of the same page back under
    // the same line of the window.
    let scroller: HTMLElement | null = container.parentElement;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    const line = scroller ? scroller.getBoundingClientRect().top + scroller.clientHeight * 0.4 : 0;
    let anchor: { page: number; fraction: number } | null = null;
    container.querySelectorAll<HTMLElement>('.pdf-page').forEach((el) => {
      const r = el.getBoundingClientRect();
      if (!anchor && r.bottom >= line) anchor = { page: Number(el.dataset.page), fraction: Math.min(1, Math.max(0, (line - r.top) / r.height)) };
    });
    container.style.minHeight = `${container.offsetHeight}px`;
    const settle = () => {
      container.style.minHeight = '';
      const a = anchor as { page: number; fraction: number } | null;
      const el = a && container.querySelector<HTMLElement>(`.pdf-page[data-page="${a.page}"]`);
      if (a && el && scroller) {
        const r = el.getBoundingClientRect();
        scroller.scrollTop += r.top + a.fraction * r.height - line;
      }
    };
    const renderTasks = new Map<number, { cancel: () => void }>();
    const rendered = new Set<number>();
    const visiblePages = new Set<number>();

    const recycleDistantCanvases = () => {
      // Desktop too (with a longer reach): a page's canvas is many MB, and a long PDF holds them all otherwise.
      if (!visiblePages.size) return;
      const activeList = [...visiblePages];
      const minVis = Math.min(...activeList);
      const maxVis = Math.max(...activeList);
      for (const pageNum of [...rendered]) {
        if (pageNum < minVis - renderRecycleDistance || pageNum > maxVis + renderRecycleDistance) {
          const pageEl = container.querySelector<HTMLElement>(`.pdf-page[data-page="${pageNum}"]`);
          const canvas = pageEl?.querySelector('canvas');
          if (canvas) {
            canvas.width = 0;
            canvas.height = 0;
          }
          renderTasks.get(pageNum)?.cancel();
          renderTasks.delete(pageNum);
          rendered.delete(pageNum);
        }
      }
    };

    (async () => {
      const pdfjsLib = await loadPdfjs();
      if (cancelled) return;
      const fresh = document.createDocumentFragment();
      setPageCount(doc.numPages);
      const pageMeta: { number: number; el: HTMLElement; canvas: HTMLCanvasElement; text: HTMLElement; viewport: ReturnType<Awaited<ReturnType<PDFDocumentProxy['getPage']>>['getViewport']>; page: Awaited<ReturnType<PDFDocumentProxy['getPage']>> }[] = [];
      for (let number = 1; number <= doc.numPages; number++) {
        const page = await doc.getPage(number);
        if (cancelled) return;
        const base = page.getViewport({ scale: 1 });
        // the page fills the viewer's width (less a small margin), whatever the size of the PDF
        const fitWidth = (width - 16) / base.width;
        // "fit page" shows a whole page in the window under the page header and this viewer's bar
        const fitPage = Math.min(fitWidth, Math.max(120, window.innerHeight - 52 - 44 - 36) / base.height);
        const pageScale = zoom.mode === 'width' ? fitWidth : zoom.mode === 'page' ? fitPage : zoom.scale;
        const viewport = page.getViewport({ scale: Math.min(6, Math.max(0.2, pageScale)) });
        if (number === 1) setShownScale(viewport.scale);
        const pageEl = document.createElement('div');
        pageEl.className = 'pdf-page';
        pageEl.dataset.page = String(number);
        pageEl.style.width = `${viewport.width}px`;
        pageEl.style.height = `${viewport.height}px`;

        const canvas = document.createElement('canvas');
        canvas.style.width = `${viewport.width}px`;
        canvas.style.height = `${viewport.height}px`;
        pageEl.appendChild(canvas);

        const text = document.createElement('div');
        text.className = 'pdf-text-layer';
        text.style.width = `${viewport.width}px`;
        text.style.height = `${viewport.height}px`;
        // PDF.js sizes the text from these (its own stylesheet, which this viewer doesn't load, defines them)
        text.style.setProperty('--scale-factor', String(viewport.scale));
        text.style.setProperty('--total-scale-factor', String(viewport.scale));
        pageEl.appendChild(text);

        const highlights = document.createElement('div');
        highlights.className = 'pdf-annotation-layer';
        pageEl.appendChild(highlights);
        fresh.appendChild(pageEl);
        pageMeta.push({ number, el: pageEl, canvas, text, viewport, page });
      }
      if (cancelled) return;
      container.replaceChildren(fresh);
      setLoading(false);
      settle();

      const drawPage = async (meta: (typeof pageMeta)[number]) => {
        if (cancelled || rendered.has(meta.number) || renderTasks.has(meta.number)) return;
        const area = meta.viewport.width * meta.viewport.height;
        const safeDpr = area > 0 ? Math.min(baseDpr, Math.sqrt(maxCanvasPixels / area)) : 1;
        const cw = Math.max(1, Math.floor(meta.viewport.width * safeDpr));
        const ch = Math.max(1, Math.floor(meta.viewport.height * safeDpr));
        meta.canvas.width = cw;
        meta.canvas.height = ch;
        const context = meta.canvas.getContext('2d');
        if (!context) return;
        const task = meta.page.render({
          canvas: meta.canvas,
          canvasContext: context,
          viewport: meta.viewport,
          transform: safeDpr !== 1 ? [safeDpr, 0, 0, safeDpr, 0, 0] : undefined,
        });
        renderTasks.set(meta.number, task);
        try {
          await task.promise;
        } catch {
          renderTasks.delete(meta.number);
          return;
        }
        renderTasks.delete(meta.number);
        if (cancelled) return;
        if (!meta.text.dataset.ready) {
          const textLayer = new pdfjsLib.TextLayer({ textContentSource: await meta.page.getTextContent(), container: meta.text, viewport: meta.viewport });
          await textLayer.render();
          if (cancelled) return;
          const end = document.createElement('div');
          end.className = 'endOfContent';
          meta.text.appendChild(end);
          meta.text.dataset.ready = '1';
        }
        rendered.add(meta.number);
      };

      // Always render the first 2 pages eagerly for instant paint; lazy-render the rest near the viewport.
      for (const meta of pageMeta.slice(0, isCoarse ? 2 : 4)) {
        visiblePages.add(meta.number);
        await drawPage(meta);
      }
      if (!cancelled) setScale((value) => value + 1);

      if (typeof IntersectionObserver !== 'undefined') {
        observer = new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              const num = Number((entry.target as HTMLElement).dataset.page);
              const meta = pageMeta.find((m) => m.number === num);
              if (!meta) continue;
              if (entry.isIntersecting) {
                visiblePages.add(num);
                void drawPage(meta).then(() => {
                  if (!cancelled) setScale((value) => value + 1);
                });
              } else {
                visiblePages.delete(num);
              }
            }
            recycleDistantCanvases();
          },
          { root: scroller, rootMargin: isCoarse ? '700px 0px' : '1200px 0px' }
        );
        for (const meta of pageMeta) observer.observe(meta.el);
      } else {
        for (const meta of pageMeta.slice(isCoarse ? 2 : 4)) {
          await drawPage(meta);
        }
        if (!cancelled) setScale((value) => value + 1);
      }
    })().catch((e: Error) => {
      if (!cancelled) {
        setLoading(false);
        setError(e?.message || 'Could not open this PDF.');
      }
    });
    return () => {
      cancelled = true;
      observer?.disconnect();
      for (const task of renderTasks.values()) task.cancel();
      renderTasks.clear();
      container.querySelectorAll('canvas').forEach((canvas) => {
        canvas.width = 0;
        canvas.height = 0;
      });
      container.style.minHeight = '';
    };
  }, [doc, width, zoom]);

  useEffect(() => {
    if (!root.current) return;
    root.current.querySelectorAll('.pdf-annotation-layer').forEach((layer) => layer.replaceChildren());
    for (const comment of comments) {
      if (!comment.quote_page || !comment.quote_rects || !commentMatchesPdf(comment)) continue;
      let rects: number[][] = [];
      try { rects = cleanRects(JSON.parse(comment.quote_rects)); } catch { continue; }
      const pageEl = root.current.querySelector<HTMLElement>(`.pdf-page[data-page="${comment.quote_page}"]`);
      const layer = pageEl?.querySelector<HTMLElement>('.pdf-annotation-layer');
      if (!pageEl || !layer) continue;
      rects.forEach((rect) => {
        const [x, y, width, height] = rect;
        const mark = document.createElement('button');
        mark.type = 'button';
        const shape = comment.quote_shape || 'highlight';
        mark.className = `pdf-highlight shape-${shape}`;
        const highlightColor = comment.quote_color
          ? COMMENT_COLORS.find((item) => item.value === comment.quote_color)?.color
          : '#facc15';
        if (highlightColor) {
          mark.style.setProperty('--highlight-color', highlightColor);
          if (shape === 'highlight') mark.style.background = `${highlightColor}66`;
        }
        mark.dataset.threadId = comment.thread_id;
        mark.setAttribute('aria-label', `PDF comment: ${comment.quote ?? 'View comment'}`);
        mark.style.left = `${x * pageEl.clientWidth}px`;
        mark.style.top = `${y * pageEl.clientHeight}px`;
        mark.style.width = `${width * pageEl.clientWidth}px`;
        mark.style.height = `${height * pageEl.clientHeight}px`;
        mark.dataset.commentId = comment.id;
        mark.tabIndex = -1;
        layer.appendChild(mark);
      });
    }
    // (the page's margin cards and the Highlights panel's order depend on where the marks are)
    window.dispatchEvent(new CustomEvent('cloud-doc-marks-drawn'));
  }, [comments, url, pdfFingerprint, loading, scale]);

  useEffect(() => {
    const showAnnotation = (event: Event) => {
      const detail = (event as CustomEvent<{ id: string; page: number; pdfUrl: string; pdfFingerprint?: string; ack?: { ok: boolean } }>).detail;
      if (!detail || !root.current) return;
      const targetId = cloudFileId(url);
      const matchesUrl = detail.pdfUrl === url || (targetId && cloudFileId(detail.pdfUrl) === targetId);
      const matchesFp = !!(pdfFingerprint && detail.pdfFingerprint && detail.pdfFingerprint === pdfFingerprint);
      if (!matchesUrl && !matchesFp) return;
      const pageEl = root.current.querySelector<HTMLElement>(`.pdf-page[data-page="${detail.page}"]`);
      if (!pageEl) return;
      root.current.querySelectorAll('.pdf-highlight').forEach((mark) => mark.classList.remove('is-active'));
      pageEl.querySelectorAll<HTMLElement>('.pdf-highlight').forEach((mark) => {
        if (mark.dataset.threadId === detail.id) mark.classList.add('is-active');
      });
      pageEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
      if (detail.ack) detail.ack.ok = true;
    };
    window.addEventListener('cloud-doc-show-pdf-annotation', showAnnotation);
    return () => window.removeEventListener('cloud-doc-show-pdf-annotation', showAnnotation);
  }, [url]);

  useEffect(() => {
    if (!root.current) return;
    const readSelection = (): Omit<PdfSelection, 'color' | 'shape'> | null => {
      const selection = window.getSelection();
      const text = selection?.toString().trim() ?? '';
      if (!selection?.rangeCount || !text) return null;
      const node = selection.anchorNode;
      const element = node && (node instanceof Element ? node : node.parentElement);
      const pageEl = element?.closest<HTMLElement>('.pdf-page');
      if (!pageEl || !root.current?.contains(pageEl)) return null;
      const pageRect = pageEl.getBoundingClientRect();
      const rects: number[][] = [];
      const range = selection.getRangeAt(0);
      for (let i = 0; i < range.getClientRects().length; i++) {
        const rect = range.getClientRects()[i]!;
        if (!rect.width || !rect.height) continue;
        rects.push([
          (rect.left - pageRect.left) / pageRect.width,
          (rect.top - pageRect.top) / pageRect.height,
          rect.width / pageRect.width,
          rect.height / pageRect.height,
        ]);
      }
      const lines = cleanRects(rects);
      if (!lines.length) return null;
      let first = range.getBoundingClientRect();
      if (!first.width && !first.height) {
        const valid = [...range.getClientRects()].filter((r) => r.width > 0 || r.height > 0);
        if (!valid.length) return null;
        const left = Math.min(...valid.map((r) => r.left));
        const right = Math.max(...valid.map((r) => r.right));
        const top = Math.min(...valid.map((r) => r.top));
        const bottom = Math.max(...valid.map((r) => r.bottom));
        first = new DOMRect(left, top, right - left, bottom - top);
      }
      return {
        text: text.slice(0, 500),
        page: Number(pageEl.dataset.page),
        rects: lines.map((r) => r.map((n) => Math.round(n * 10000) / 10000)),
        x: first.left + first.width / 2,
        y: first.top,
        bottom: first.bottom,
      };
    };
    let selTimer: ReturnType<typeof setTimeout> | undefined;
    const commitSelection = (picked: (Omit<PdfSelection, 'color' | 'shape'> & { bottom?: number }) | null) => {
      setSelection((previous) => (picked ? { ...picked, color: previous?.color || 'yellow', shape: previous?.shape || 'highlight' } : null));
    };
    // The selection as it was while the mouse dragged or touch handles moved: what the editor does to the browser's
    // selection afterwards must not lose it.
    const watch = () => {
      if (!commentable) return;
      const selection = window.getSelection();
      if (selection && ((selection.anchorNode && root.current?.contains(selection.anchorNode)) || (selection.focusNode && root.current?.contains(selection.focusNode)))) {
        const picked = readSelection();
        latest.current = picked;
        clearTimeout(selTimer);
        // On iOS Safari, long-press text selection fires selectionchange rather than mouseup.
        selTimer = setTimeout(() => {
          const current = readSelection() ?? picked;
          if (current) commitSelection(current);
        }, 160);
      }
    };
    window.addEventListener('cloud-doc-pdf-selection', watch);
    document.addEventListener('selectionchange', watch);
    // Read the selection when the mouse or touch ends, and keep what was read.
    const onMouseUp = (event: MouseEvent) => {
      if ((event.target as Element | null)?.closest?.('.pdf-comment-button')) return;
      clearTimeout(selTimer);
      const picked = commentable ? (readSelection() ?? latest.current) : null;
      latest.current = null;
      commitSelection(picked);
    };
    const onTouchEnd = (event: TouchEvent) => {
      if ((event.target as Element | null)?.closest?.('.pdf-comment-button')) return;
      clearTimeout(selTimer);
      selTimer = setTimeout(() => {
        const picked = commentable ? (readSelection() ?? latest.current) : null;
        if (picked) commitSelection(picked);
      }, 120);
    };
    const onOutsideDown = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Element | null;
      if (!target?.closest?.('.pdf-comment-button') && !root.current?.contains(target)) {
        clearTimeout(selTimer);
        latest.current = null;
        setSelection(null);
      }
    };
    document.addEventListener('mouseup', onMouseUp);
    document.addEventListener('touchend', onTouchEnd, { passive: true });
    document.addEventListener('mousedown', onOutsideDown);
    document.addEventListener('touchstart', onOutsideDown, { passive: true });
    return () => {
      clearTimeout(selTimer);
      window.removeEventListener('cloud-doc-pdf-selection', watch);
      document.removeEventListener('selectionchange', watch);
      document.removeEventListener('mouseup', onMouseUp);
      document.removeEventListener('touchend', onTouchEnd);
      document.removeEventListener('mousedown', onOutsideDown);
      document.removeEventListener('touchstart', onOutsideDown);
    };
  }, [commentable]);

  // The pending selection, drawn on the page like a highlight until it is commented on or dismissed.
  useEffect(() => {
    const container = root.current;
    if (!container) return;
    container.querySelectorAll('.pdf-pending-layer').forEach((layer) => layer.remove());
    if (!selection) return;
    const pageEl = container.querySelector<HTMLElement>(`.pdf-page[data-page="${selection.page}"]`);
    if (!pageEl) return;
    const layer = document.createElement('div');
    layer.className = 'pdf-pending-layer';
    for (const [x, y, w, h] of selection.rects) {
      const box = document.createElement('div');
      box.style.cssText = `left:${x! * pageEl.clientWidth}px;top:${y! * pageEl.clientHeight}px;width:${w! * pageEl.clientWidth}px;height:${h! * pageEl.clientHeight}px`;
      layer.appendChild(box);
    }
    pageEl.appendChild(layer);
    return () => {
      layer.remove();
    };
  }, [selection]);

  return (
    <div className="pdf-reader">
      <div className="pdf-reader-bar">
        <div className="pdf-bar-head">
          <IconFileTypePdf size={18} className="pdf-icon" />
          <span className="pdf-name" title={name || 'PDF'}>{name || 'PDF'}</span>
          <a className="pdf-open-link" href={url} target="_blank" rel="noopener noreferrer">Open original</a>
        </div>
        {pageCount > 0 && (
          <div className="pdf-tools" role="toolbar" aria-label="PDF view">
            <button type="button" className="pdf-tool" aria-label="Zoom out" title="Zoom out" onClick={() => zoomBy(1 / 1.25)}><IconZoomOut size={16} /></button>
            <span className="pdf-zoom" title="Current zoom">{Math.round(shownScale * 100)}%</span>
            <button type="button" className="pdf-tool" aria-label="Zoom in" title="Zoom in" onClick={() => zoomBy(1.25)}><IconZoomIn size={16} /></button>
            <button type="button" className="pdf-tool" aria-label="Fit to width" title="Fit to width" aria-pressed={zoom.mode === 'width'} onClick={() => setZoom({ mode: 'width', scale: 1 })}><IconArrowAutofitWidth size={16} /></button>
            <button type="button" className="pdf-tool" aria-label="Fit page" title="Fit a whole page in the window" aria-pressed={zoom.mode === 'page'} onClick={() => setZoom({ mode: 'page', scale: 1 })}><IconArrowAutofitHeight size={16} /></button>
            <span className="pdf-sep" />
            <button type="button" className="pdf-tool" aria-label="Previous page" title="Previous page" disabled={currentPage <= 1} onClick={() => jumpTo(currentPage - 1)}><IconChevronUp size={16} /></button>
            <input
              key={currentPage}
              className="pdf-page-input"
              aria-label="Page number"
              defaultValue={currentPage}
              inputMode="numeric"
              onFocus={(e) => e.currentTarget.select()}
              onKeyDown={(e) => { if (e.key === 'Enter') { jumpTo(Number(e.currentTarget.value)); e.currentTarget.blur(); } }}
              onBlur={(e) => { if (Number(e.currentTarget.value) !== currentPage) jumpTo(Number(e.currentTarget.value)); }}
            />
            <span className="pdf-zoom">/ {pageCount}</span>
            <button type="button" className="pdf-tool" aria-label="Next page" title="Next page" disabled={currentPage >= pageCount} onClick={() => jumpTo(currentPage + 1)}><IconChevronDown size={16} /></button>
          </div>
        )}
      </div>
      {loading && <div className="pdf-reader-state">Loading PDF…</div>}
      {error && <div className="pdf-reader-state pdf-reader-error">{error}</div>}
      <div ref={root} className="pdf-pages" />
      {selection && (
        <SelectionHighlightToolbar
          x={selection.x}
          y={selection.y}
          bottom={selection.bottom}
          shape={selection.shape}
          color={selection.color}
          onShapeChange={(shape) => setSelection((current) => current ? { ...current, shape } : null)}
          onPickColor={(color) => {
            window.dispatchEvent(new CustomEvent('cloud-doc-pdf-comment', {
              detail: {
                text: selection.text,
                page: selection.page,
                rects: selection.rects,
                pdfUrl: url,
                pdfFingerprint,
                color,
                shape: selection.shape,
                instant: true,
              },
            }));
            window.getSelection()?.collapseToEnd(); // removeAllRanges() leaves ProseMirror swallowing the next mousedown, so nothing can be selected again
            setSelection(null);
          }}
          onTakeNote={() => {
            window.dispatchEvent(new CustomEvent('cloud-doc-pdf-comment', {
              detail: {
                text: selection.text,
                page: selection.page,
                rects: selection.rects,
                pdfUrl: url,
                pdfFingerprint,
                color: selection.color,
                shape: selection.shape,
                instant: false,
              },
            }));
            window.getSelection()?.collapseToEnd(); // removeAllRanges() leaves ProseMirror swallowing the next mousedown, so nothing can be selected again
            setSelection(null);
          }}
        />
      )}
    </div>
  );
}

interface HtmlSelection {
  text: string;
  start: number;
  end: number;
  x: number;
  y: number;
  bottom?: number;
  color: string;
  shape: string;
}

const HTML_MARK_STYLE = `
html, body {
  -webkit-user-select: text;
  user-select: text;
  -webkit-touch-callout: default;
}
mark.cloud-doc-html-mark {
  color: inherit;
  border-radius: 2px;
  cursor: pointer;
  padding: 0 1px;
  transition: box-shadow .12s ease, background-color .12s ease;
}
mark.cloud-doc-html-mark.shape-highlight {
  background: color-mix(in srgb, var(--highlight-color, #facc15) 42%, transparent);
}
mark.cloud-doc-html-mark.shape-highlight:hover {
  background: color-mix(in srgb, var(--highlight-color, #facc15) 58%, transparent);
}
mark.cloud-doc-html-mark.shape-underline {
  background: transparent;
  text-decoration: none;
  border-bottom: 2px solid var(--highlight-color, #facc15);
  border-radius: 0;
}
mark.cloud-doc-html-mark.shape-strike {
  background: transparent;
  text-decoration: line-through 2px var(--highlight-color, #facc15);
}
mark.cloud-doc-html-mark.shape-box {
  background: color-mix(in srgb, var(--highlight-color, #facc15) 12%, transparent);
  outline: 1.5px solid var(--highlight-color, #facc15);
}
mark.cloud-doc-html-mark.is-active {
  box-shadow: 0 0 0 2px var(--highlight-color, #facc15), 0 2px 8px rgba(0, 0, 0, 0.25);
}
`;

function walkHtmlTextNodes(body: HTMLElement): Text[] {
  const doc = body.ownerDocument;
  const out: Text[] = [];
  const walker = doc.createTreeWalker(body, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      const tag = parent.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE') {
        return NodeFilter.FILTER_REJECT;
      }
      return node.nodeValue ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP;
    },
  });
  let cur: Node | null;
  while ((cur = walker.nextNode())) out.push(cur as Text);
  return out;
}

function pointToHtmlOffset(body: HTMLElement, nodes: Text[], container: Node, offset: number): number {
  if (container.nodeType === Node.TEXT_NODE) {
    let pos = 0;
    for (const node of nodes) {
      if (node === container) return pos + Math.max(0, Math.min(node.nodeValue?.length ?? 0, offset));
      pos += node.nodeValue?.length ?? 0;
    }
    return pos;
  }
  const pt = body.ownerDocument.createRange();
  pt.setStart(container, offset);
  pt.collapse(true);
  let pos = 0;
  for (const node of nodes) {
    if (pt.comparePoint(node, 0) >= 0) return pos;
    pos += node.nodeValue?.length ?? 0;
  }
  return pos;
}

function rangeToHtmlOffsets(body: HTMLElement, range: Range): { start: number; end: number } | null {
  const nodes = walkHtmlTextNodes(body);
  if (!nodes.length) return null;
  const start = pointToHtmlOffset(body, nodes, range.startContainer, range.startOffset);
  const end = pointToHtmlOffset(body, nodes, range.endContainer, range.endOffset);
  return end > start ? { start, end } : null;
}

function clearHtmlMarks(body: HTMLElement) {
  for (const mark of [...body.querySelectorAll('mark.cloud-doc-html-mark')]) {
    const parent = mark.parentNode;
    if (!parent) continue;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    parent.removeChild(mark);
    parent.normalize();
  }
}

function applyHtmlMark(body: HTMLElement, start: number, end: number, comment: Comment) {
  const doc = body.ownerDocument;
  const nodes = walkHtmlTextNodes(body);
  const segments: { node: Text; from: number; to: number }[] = [];
  let pos = 0;
  for (const node of nodes) {
    const len = node.nodeValue?.length ?? 0;
    const segStart = Math.max(pos, start);
    const segEnd = Math.min(pos + len, end);
    if (segEnd > segStart) segments.push({ node, from: segStart - pos, to: segEnd - pos });
    pos += len;
  }
  if (!segments.length) return;
  const shape = comment.quote_shape || 'highlight';
  const color = COMMENT_COLORS.find((item) => item.value === comment.quote_color)?.color ?? '#facc15';
  for (const seg of segments) {
    let target = seg.node;
    if (seg.to < (target.nodeValue?.length ?? 0)) target.splitText(seg.to);
    if (seg.from > 0) target = target.splitText(seg.from);
    if (!target.nodeValue) continue;
    const mark = doc.createElement('mark');
    mark.className = `cloud-doc-html-mark shape-${shape}`;
    mark.style.setProperty('--highlight-color', color);
    if (shape === 'highlight') mark.style.background = `${color}66`;
    mark.dataset.threadId = comment.thread_id;
    mark.dataset.commentId = comment.id;
    target.parentNode?.insertBefore(mark, target);
    mark.appendChild(target);
  }
}

/** Strips active script vectors from HTML so it can be rendered safely inside a sandboxed iframe. */
function sanitizeHtmlForSandbox(rawHtml: string, sourceUrl?: string): string {
  if (typeof DOMParser === 'undefined') {
    return rawHtml.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
  }
  const parsed = new DOMParser().parseFromString(rawHtml, 'text/html');
  for (const el of parsed.querySelectorAll('script, iframe, frame, frameset, object, embed, applet, meta[http-equiv="refresh" i], meta[http-equiv="content-security-policy" i]')) {
    el.remove();
  }
  for (const el of parsed.querySelectorAll('*')) {
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      const val = attr.value.trim();
      if (name.startsWith('on') || name === 'srcdoc') {
        el.removeAttribute(attr.name);
      } else if ((name === 'href' || name === 'xlink:href' || name === 'src' || name === 'action' || name === 'formaction' || name === 'poster' || name === 'data') && /^(?:javascript|vbscript|data:\s*text\/html):/i.test(val)) {
        el.removeAttribute(attr.name);
      }
    }
  }
  const head = parsed.head || parsed.documentElement.insertBefore(parsed.createElement('head'), parsed.documentElement.firstChild);
  fixHtmlDocumentInPlace(parsed, sourceUrl, { fixLazy: true });
  const csp = parsed.createElement('meta');
  csp.setAttribute('http-equiv', 'Content-Security-Policy');
  csp.setAttribute('content', "script-src 'none'; object-src 'none'; frame-src 'none';");
  head.insertBefore(csp, head.firstChild);
  const referrer = parsed.createElement('meta');
  referrer.setAttribute('name', 'referrer');
  referrer.setAttribute('content', 'no-referrer');
  head.insertBefore(referrer, csp.nextSibling);
  const markStyle = parsed.createElement('style');
  markStyle.setAttribute('data-cloud-doc-marks', 'true');
  markStyle.textContent = HTML_MARK_STYLE;
  head.appendChild(markStyle);
  return `<!doctype html>\n${parsed.documentElement.outerHTML}`;
}

function serializeCleanedHtml(doc: Document): string {
  const clone = doc.documentElement.cloneNode(true) as HTMLElement;
  for (const mark of [...clone.querySelectorAll('mark.cloud-doc-html-mark')]) {
    const parent = mark.parentNode;
    if (!parent) continue;
    while (mark.firstChild) parent.insertBefore(mark.firstChild, mark);
    parent.removeChild(mark);
    parent.normalize();
  }
  for (const el of [...clone.querySelectorAll('meta[http-equiv="Content-Security-Policy"], meta[name="referrer"][content="no-referrer"], style[data-cloud-doc-marks="true"]')]) {
    el.remove();
  }
  return `<!doctype html>\n${clone.outerHTML}`;
}

function describeHtmlElement(el: Element): string {
  const tag = el.tagName.toLowerCase();
  const idPart = el.id ? `#${el.id}` : '';
  const clsList = typeof el.className === 'string'
    ? el.className.trim().split(/\s+/).filter((c) => c && !c.startsWith('cloud-doc-')).slice(0, 2)
    : [];
  const clsPart = clsList.length ? `.${clsList.join('.')}` : '';
  return `${tag}${idPart}${clsPart}`;
}

interface InspectOverlayBox {
  left: number;
  top: number;
  width: number;
  height: number;
  label: string;
}

function measureInspectBox(wrap: HTMLElement, iframe: HTMLIFrameElement, el: Element | null): InspectOverlayBox | null {
  if (!el || !el.isConnected) return null;
  const wrapRect = wrap.getBoundingClientRect();
  const iframeRect = iframe.getBoundingClientRect();
  const scaleX = iframe.offsetWidth > 0 ? iframeRect.width / iframe.offsetWidth : 1;
  const scaleY = iframe.offsetHeight > 0 ? iframeRect.height / iframe.offsetHeight : 1;
  const mr = el.getBoundingClientRect();
  if (!mr.width && !mr.height) return null;
  return {
    left: iframeRect.left - wrapRect.left + mr.left * scaleX,
    top: iframeRect.top - wrapRect.top + mr.top * scaleY,
    width: Math.max(4, mr.width * scaleX),
    height: Math.max(4, mr.height * scaleY),
    label: describeHtmlElement(el),
  };
}

function HtmlReader({ url, name, sourceUrl, keywords }: { url: string; name: string; sourceUrl: string; keywords: string }) {
  const page = useContext(PageContext);
  const pageId = page.pageId;
  const commentable = page.canComment;
  const canEditHtml = Boolean(page.canEdit && cloudFileId(url));
  const root = useRef<HTMLDivElement>(null);
  const frameWrapRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const rawHtmlRef = useRef('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [srcDoc, setSrcDoc] = useState('');
  const [htmlFingerprint, setHtmlFingerprint] = useState('');
  const [comments, setComments] = useState<Comment[]>([]);
  const [selection, setSelection] = useState<HtmlSelection | null>(null);
  const latest = useRef<Omit<HtmlSelection, 'color' | 'shape'> | null>(null);
  const [frameReady, setFrameReady] = useState(0);
  const [markSeq, setMarkSeq] = useState(0);
  const [reloadSeq, setReloadSeq] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [height, setHeight] = useState(680);
  const [inspecting, setInspecting] = useState(false);
  const [pickMode, setPickMode] = useState(true);
  const [savingHtml, setSavingHtml] = useState(false);
  const [assetStatus, setAssetStatus] = useState<{ text: string; isError?: boolean } | null>(null);
  const [inspectError, setInspectError] = useState('');
  const [inspectStatus, setInspectStatus] = useState('');
  const [undoCount, setUndoCount] = useState(0);
  const undoStackRef = useRef<string[]>([]);
  const selectedElRef = useRef<Element | null>(null);
  const ancestorRefs = useRef<Element[]>([]);
  const [selectedMeta, setSelectedMeta] = useState<{ label: string; preview: string; ancestors: string[] } | null>(null);
  const [hoverBox, setHoverBox] = useState<InspectOverlayBox | null>(null);
  const [selectedBox, setSelectedBox] = useState<InspectOverlayBox | null>(null);
  const keywordList = keywords
    ? keywords.split(/[,\s]+/).map((k) => k.replace(/^#+/, '').trim()).filter(Boolean)
    : [];

  const loadComments = () => {
    if (!pageId) return;
    api.comments(pageId).then(setComments, () => setComments([]));
  };

  useEffect(() => {
    loadComments();
    window.addEventListener('cloud-doc-comments-changed', loadComments);
    return () => window.removeEventListener('cloud-doc-comments-changed', loadComments);
  }, [pageId]);

  useEffect(() => {
    const onFilesChanged = () => setReloadSeq((n) => n + 1);
    window.addEventListener('cloud-doc-files-changed', onFilesChanged);
    return () => window.removeEventListener('cloud-doc-files-changed', onFilesChanged);
  }, []);

  useEffect(() => {
    if (!url) {
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError('');
    setSrcDoc('');
    setHtmlFingerprint('');
    undoStackRef.current = [];
    setUndoCount(0);
    selectedElRef.current = null;
    setSelectedMeta(null);
    setHoverBox(null);
    setSelectedBox(null);
    (async () => {
      let response: Response | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        response = await fetch(url, { cache: 'no-cache' });
        if (response.ok) break;
        if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (!response?.ok) {
        throw new Error(response?.status
          ? `HTML server returned ${response.status}${response.status === 502 ? ' (file storage/service unavailable)' : ''}.`
          : 'Could not retrieve the HTML page.');
      }
      const rawHtml = await response.text();
      rawHtmlRef.current = rawHtml;
      const fp = await computeSha256(new TextEncoder().encode(rawHtml));
      if (!cancelled) {
        setHtmlFingerprint(fp);
        setSrcDoc(sanitizeHtmlForSandbox(rawHtml, sourceUrl));
        setLoading(false);
      }
    })().catch((e: Error) => {
      if (!cancelled) {
        setLoading(false);
        setError(e?.message || 'Could not open this HTML file.');
      }
    });
    return () => {
      cancelled = true;
    };
  }, [url, sourceUrl, reloadSeq]);

  useEffect(() => {
    const dom = root.current?.closest('.node-html') as (HTMLElement & { pmViewDesc?: { ignoreMutation?: unknown; stopEvent?: unknown; __htmlBlackBox?: boolean } }) | null | undefined;
    const desc = dom?.pmViewDesc;
    if (desc && !desc.__htmlBlackBox) {
      desc.ignoreMutation = () => true;
      desc.stopEvent = (event: Event) => !(event.type === 'drop' || event.type.startsWith('drag'));
      desc.__htmlBlackBox = true;
    }
  });

  // Keep clicks and selections inside the HTML block from letting ProseMirror mark `.node-html` as a selected node.
  useEffect(() => {
    const container = root.current;
    if (!container) return;
    const down = (event: MouseEvent) => {
      event.stopPropagation();
      if ((event.target as Element | null)?.closest?.('.pdf-comment-button')) return;
      setSelection(null);
      latest.current = null;
      setTimeout(() => {
        const active = document.activeElement;
        if (active instanceof HTMLElement && active.closest('.bn-editor[contenteditable="true"]')) active.blur();
      }, 0);
    };
    const up = () => syncOuterEditorSelection(container);
    const guard = (event: Event) => {
      const sel = window.getSelection();
      if (sel && ((sel.anchorNode && container.contains(sel.anchorNode)) || (sel.focusNode && container.contains(sel.focusNode)))) {
        event.stopImmediatePropagation();
        syncOuterEditorSelection(container);
      }
    };
    const outerDown = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (!target?.closest?.('.pdf-comment-button') && !container.contains(target)) setSelection(null);
    };
    container.addEventListener('mousedown', down);
    document.addEventListener('mousedown', outerDown);
    document.addEventListener('mouseup', up);
    window.addEventListener('blur', up);
    // selectionchange fires on document (and does not bubble to window in Safari/WebKit).
    document.addEventListener('selectionchange', guard, true);
    return () => {
      container.removeEventListener('mousedown', down);
      document.removeEventListener('mousedown', outerDown);
      document.removeEventListener('mouseup', up);
      window.removeEventListener('blur', up);
      document.removeEventListener('selectionchange', guard, true);
    };
  }, [url]);

  // Draw persistent HTML highlight marks whenever comments or iframe contents load.
  useEffect(() => {
    const iframe = frameRef.current;
    const doc = iframe?.contentDocument;
    const body = doc?.body;
    if (!iframe || !doc || !body) return;
    clearHtmlMarks(body);
    const bodyText = walkHtmlTextNodes(body).map((n) => n.nodeValue ?? '').join('');
    const seen = new Set<string>();
    const targetId = cloudFileId(url);
    for (const comment of comments) {
      if (!isHtmlComment(comment) || comment.id !== comment.thread_id || seen.has(comment.thread_id)) continue;
      const matchesUrl = comment.quote_pdf_url === url || (targetId && cloudFileId(comment.quote_pdf_url) === targetId);
      const matchesFp = !!(htmlFingerprint && comment.quote_pdf_fingerprint === htmlFingerprint);
      if (!matchesUrl && !matchesFp) continue;
      seen.add(comment.thread_id);
      let start = comment.quote_start ?? 0;
      let end = comment.quote_end ?? 0;
      const needle = (comment.quote ?? '').trim();
      const slice = bodyText.slice(start, end);
      if (end <= start || start >= bodyText.length || (needle && slice.trim() !== needle && !slice.includes(needle.slice(0, 24)))) {
        const idx = needle ? bodyText.indexOf(needle) : -1;
        if (idx >= 0) {
          start = idx;
          end = idx + needle.length;
        }
      }
      if (end > start && start < bodyText.length) {
        applyHtmlMark(body, Math.max(0, start), Math.min(bodyText.length, end), comment);
      }
    }
    window.dispatchEvent(new CustomEvent('cloud-doc-marks-drawn'));
  }, [comments, url, htmlFingerprint, frameReady, markSeq]);

  const selectInspectElement = (el: Element | null) => {
    const doc = frameRef.current?.contentDocument;
    const body = doc?.body;
    const wrap = frameWrapRef.current;
    const iframe = frameRef.current;
    if (!doc || !body || !wrap || !iframe || !el || !body.contains(el) || el === body) {
      selectedElRef.current = null;
      ancestorRefs.current = [];
      setSelectedMeta(null);
      setSelectedBox(null);
      return;
    }
    selectedElRef.current = el;
    const chain: Element[] = [];
    let cur: Element | null = el;
    while (cur && cur !== body && body.contains(cur)) {
      chain.unshift(cur);
      cur = cur.parentElement;
    }
    ancestorRefs.current = chain;
    setSelectedMeta({
      label: describeHtmlElement(el),
      preview: (el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 90),
      ancestors: chain.map(describeHtmlElement),
    });
    setSelectedBox(measureInspectBox(wrap, iframe, el));
  };

  const removeSelectedInspectElement = () => {
    const doc = frameRef.current?.contentDocument;
    const body = doc?.body;
    const el = selectedElRef.current;
    if (!body || !el || el === body || !body.contains(el)) return;
    undoStackRef.current.push(body.innerHTML);
    setUndoCount(undoStackRef.current.length);
    const nextTarget = el.nextElementSibling || el.previousElementSibling || (el.parentElement !== body ? el.parentElement : null);
    el.remove();
    setHoverBox(null);
    selectInspectElement(nextTarget);
    setMarkSeq((n) => n + 1);
  };

  const keepOnlySelectedInspectElement = () => {
    const doc = frameRef.current?.contentDocument;
    const body = doc?.body;
    const el = selectedElRef.current;
    if (!body || !el || el === body || !body.contains(el)) return;
    undoStackRef.current.push(body.innerHTML);
    setUndoCount(undoStackRef.current.length);
    body.replaceChildren(el);
    setHoverBox(null);
    selectInspectElement(el);
    setMarkSeq((n) => n + 1);
  };

  const undoInspectChange = () => {
    const body = frameRef.current?.contentDocument?.body;
    const prev = undoStackRef.current.pop();
    if (!body || prev === undefined) return;
    body.innerHTML = prev;
    setUndoCount(undoStackRef.current.length);
    setHoverBox(null);
    selectInspectElement(null);
    setMarkSeq((n) => n + 1);
  };

  const resetInspectChanges = () => {
    if (!rawHtmlRef.current) return;
    undoStackRef.current = [];
    setUndoCount(0);
    setInspectError('');
    setInspectStatus('');
    setHoverBox(null);
    selectInspectElement(null);
    setSrcDoc(sanitizeHtmlForSandbox(rawHtmlRef.current, sourceUrl));
  };

  const saveInspectedHtml = async () => {
    const doc = frameRef.current?.contentDocument;
    const fid = cloudFileId(url);
    if (!doc || !fid || savingHtml) return;
    setSavingHtml(true);
    setInspectError('');
    setInspectStatus('');
    try {
      const cleanedHtml = serializeCleanedHtml(doc);
      await api.updateFileHtml(fid, cleanedHtml);
      rawHtmlRef.current = cleanedHtml;
      const fp = await computeSha256(new TextEncoder().encode(cleanedHtml));
      setHtmlFingerprint(fp);
      undoStackRef.current = [];
      setUndoCount(0);
      setHoverBox(null);
      selectInspectElement(null);
      setInspectStatus('Saved cleaned HTML');
      setSrcDoc(sanitizeHtmlForSandbox(cleanedHtml, sourceUrl));
      setInspecting(false);
    } catch (err) {
      setInspectError(err instanceof Error ? err.message : 'Failed to save HTML');
    } finally {
      setSavingHtml(false);
    }
  };

  const fixHtmlLinksAndSave = () => {
    const fid = cloudFileId(url);
    if (!fid || !rawHtmlRef.current) return;
    const snapshot = rawHtmlRef.current;
    void startBackgroundTask(
      `Fix links · ${name || 'HTML'}`,
      async (ctrl) => {
        ctrl.update({ detail: 'Resolving base & relative links…', progress: 30 });
        const { html: fixedHtml, fixedCount } = fixHtmlBaseAndUrls(snapshot, sourceUrl);
        ctrl.update({ detail: 'Saving updated HTML…', progress: 75 });
        await api.updateFileHtml(fid, fixedHtml);
        rawHtmlRef.current = fixedHtml;
        const fp = await computeSha256(new TextEncoder().encode(fixedHtml));
        setHtmlFingerprint(fp);
        undoStackRef.current = [];
        setUndoCount(0);
        setSrcDoc(sanitizeHtmlForSandbox(fixedHtml, sourceUrl));
        return fixedCount > 0 ? `Fixed ${fixedCount} link/base attribute(s) and saved HTML.` : 'Links resolved and <base> stripped.';
      },
      { detail: 'Resolving links…', progress: 10 }
    ).catch(() => undefined);
  };

  const downloadMediaAssetsAndSave = () => {
    const fid = cloudFileId(url);
    if (!fid || !pageId || !rawHtmlRef.current) return;
    const snapshot = rawHtmlRef.current;
    const urls = collectHtmlMediaUrls(snapshot, sourceUrl);
    if (!urls.length) {
      setAssetStatus({ text: 'No external image, audio, or video URLs found in this HTML.' });
      return;
    }
    void startBackgroundTask(
      `Save media · ${name || 'HTML'}`,
      async (ctrl) => {
        const urlMap = new Map<string, string>();
        let done = 0;
        let failed = 0;
        const queue = [...urls];
        const workerCount = Math.min(4, queue.length);
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (queue.length) {
              const nextUrl = queue.shift()!;
              try {
                const saved = await api.downloadRemoteFile(pageId, nextUrl, undefined, sourceUrl || undefined);
                if (saved?.url) urlMap.set(nextUrl, saved.url);
                else failed++;
              } catch {
                failed++;
              } finally {
                done++;
                ctrl.update({
                  detail: `Downloading media ${done}/${urls.length}…`,
                  progress: Math.round((done / urls.length) * 90),
                });
              }
            }
          })
        );
        if (!urlMap.size) {
          throw new Error(`Could not download ${failed} external media resource(s) (blocked or unavailable).`);
        }
        ctrl.update({ detail: 'Rewriting HTML links…', progress: 95 });
        const { html: nextHtml, replacedCount } = rewriteHtmlResourceUrls(snapshot, urlMap, sourceUrl);
        await api.updateFileHtml(fid, nextHtml);
        rawHtmlRef.current = nextHtml;
        const fp = await computeSha256(new TextEncoder().encode(nextHtml));
        setHtmlFingerprint(fp);
        undoStackRef.current = [];
        setUndoCount(0);
        setSrcDoc(sanitizeHtmlForSandbox(nextHtml, sourceUrl));
        return `Saved ${urlMap.size}/${urls.length} media resource(s) into Cloud Doc (${replacedCount} link(s) replaced)${failed ? `; ${failed} failed` : ''}.`;
      },
      { detail: `Downloading media 0/${urls.length}…`, progress: 0 }
    ).catch(() => undefined);
  };

  // Selection, highlight-click, inspector picker, and scroll tracking inside the sandboxed HTML iframe.
  useEffect(() => {
    const iframe = frameRef.current;
    const iframeDoc = iframe?.contentDocument;
    const iframeWin = iframe?.contentWindow;
    if (!iframe || !iframeDoc || !iframeWin) return;

    const readSelection = (): Omit<HtmlSelection, 'color' | 'shape'> | null => {
      if (inspecting) return null;
      const body = iframeDoc.body;
      const sel = iframeWin.getSelection();
      const text = sel?.toString().trim() ?? '';
      if (!sel?.rangeCount || !text || !body) return null;
      const range = sel.getRangeAt(0);
      if (!body.contains(range.startContainer) || !body.contains(range.endContainer)) return null;
      const offsets = rangeToHtmlOffsets(body, range);
      if (!offsets) return null;
      let mr = range.getBoundingClientRect();
      if (!mr.width && !mr.height) {
        const rects = [...range.getClientRects()].filter((r) => r.width > 0 || r.height > 0);
        if (!rects.length) return null;
        const left = Math.min(...rects.map((r) => r.left));
        const right = Math.max(...rects.map((r) => r.right));
        const top = Math.min(...rects.map((r) => r.top));
        const bottom = Math.max(...rects.map((r) => r.bottom));
        mr = new DOMRect(left, top, right - left, bottom - top);
      }
      const iframeRect = iframe.getBoundingClientRect();
      const scaleX = iframe.offsetWidth > 0 ? iframeRect.width / iframe.offsetWidth : 1;
      const scaleY = iframe.offsetHeight > 0 ? iframeRect.height / iframe.offsetHeight : 1;
      return {
        text: text.slice(0, 2000),
        start: offsets.start,
        end: offsets.end,
        x: iframeRect.left + (mr.left + mr.width / 2) * scaleX,
        y: iframeRect.top + mr.top * scaleY,
        bottom: iframeRect.top + mr.bottom * scaleY,
      };
    };

    let selTimer: ReturnType<typeof setTimeout> | undefined;
    const commitSelection = (picked: Omit<HtmlSelection, 'color' | 'shape'> | null) => {
      setSelection((previous) => (picked ? { ...picked, color: previous?.color || 'yellow', shape: previous?.shape || 'highlight' } : null));
    };

    const onDown = () => {
      clearTimeout(selTimer);
      syncOuterEditorSelection(root.current);
      setTimeout(() => {
        const active = document.activeElement;
        if (active instanceof HTMLElement && active.closest('.bn-editor[contenteditable="true"]')) active.blur();
      }, 0);
    };
    const onOutsideDown = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Element | null;
      if (target?.closest?.('.pdf-comment-button') || root.current?.contains(target)) return;
      clearTimeout(selTimer);
      latest.current = null;
      setSelection(null);
    };
    const onSelChange = () => {
      if (!commentable || inspecting) return;
      const picked = readSelection();
      latest.current = picked;
      clearTimeout(selTimer);
      // On iOS Safari, finishing a touch text selection fires selectionchange rather than mouseup.
      selTimer = setTimeout(() => {
        const current = readSelection() ?? (picked ? latest.current : null);
        if (current) commitSelection(current);
        else commitSelection(null);
      }, 160);
    };
    const onMouseUp = (event: MouseEvent) => {
      if (inspecting) return;
      if ((event.target as Element | null)?.closest?.('.pdf-comment-button')) return;
      clearTimeout(selTimer);
      const picked = commentable ? (readSelection() ?? latest.current) : null;
      latest.current = null;
      commitSelection(picked);
    };
    const onTouchEnd = () => {
      if (!commentable || inspecting) return;
      clearTimeout(selTimer);
      // Let iOS Safari finalize its selection range/handles right after touchend.
      selTimer = setTimeout(() => {
        const picked = readSelection() ?? latest.current;
        if (picked) commitSelection(picked);
      }, 120);
    };
    const onMove = (event: MouseEvent) => {
      if (!inspecting || !pickMode || !frameWrapRef.current) return;
      const raw = event.target as Element | null;
      const target = raw && raw.nodeType === Node.ELEMENT_NODE ? raw : null;
      const body = iframeDoc.body;
      if (!target || !body || target === body || !body.contains(target)) {
        setHoverBox(null);
        return;
      }
      setHoverBox(measureInspectBox(frameWrapRef.current, iframe, target));
    };
    const onLeave = () => {
      if (inspecting) setHoverBox(null);
    };
    const onClick = (event: MouseEvent) => {
      if (inspecting && pickMode) {
        const raw = event.target as Element | null;
        const target = raw && raw.nodeType === Node.ELEMENT_NODE ? raw : null;
        const body = iframeDoc.body;
        if (target && body && target !== body && body.contains(target)) {
          event.preventDefault();
          event.stopPropagation();
          selectInspectElement(target);
        }
        return;
      }
      if (iframeWin.getSelection()?.toString().trim()) return;
      const hit = (event.target as Element | null)?.closest?.('mark.cloud-doc-html-mark') as HTMLElement | null;
      if (!hit?.dataset.commentId) return;
      event.preventDefault();
      event.stopPropagation();
      const mr = hit.getBoundingClientRect();
      const iframeRect = iframe.getBoundingClientRect();
      const scaleX = iframe.offsetWidth > 0 ? iframeRect.width / iframe.offsetWidth : 1;
      const scaleY = iframe.offsetHeight > 0 ? iframeRect.height / iframe.offsetHeight : 1;
      window.dispatchEvent(new CustomEvent('cloud-doc-peek-comment', {
        detail: {
          id: hit.dataset.commentId,
          left: iframeRect.left + event.clientX * scaleX,
          top: iframeRect.top + mr.top * scaleY,
          right: iframeRect.left + mr.right * scaleX,
          bottom: iframeRect.top + mr.bottom * scaleY,
          below: true,
        },
      }));
    };
    let scrollFrame = 0;
    const onScroll = () => {
      if (scrollFrame) return;
      scrollFrame = requestAnimationFrame(() => {
        scrollFrame = 0;
        if (inspecting && frameWrapRef.current && selectedElRef.current) {
          setSelectedBox(measureInspectBox(frameWrapRef.current, iframe, selectedElRef.current));
        }
        window.dispatchEvent(new CustomEvent('cloud-doc-marks-drawn'));
      });
    };

    iframeDoc.addEventListener('mousedown', onDown);
    iframeDoc.addEventListener('touchend', onTouchEnd, { passive: true });
    document.addEventListener('mousedown', onOutsideDown);
    document.addEventListener('touchstart', onOutsideDown, { passive: true });
    iframeDoc.addEventListener('mousemove', onMove);
    iframeDoc.addEventListener('mouseleave', onLeave);
    iframeDoc.addEventListener('selectionchange', onSelChange);
    iframeDoc.addEventListener('mouseup', onMouseUp);
    document.addEventListener('mouseup', onMouseUp);
    iframeDoc.addEventListener('click', onClick, true);
    iframeDoc.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      clearTimeout(selTimer);
      cancelAnimationFrame(scrollFrame);
      iframeDoc.removeEventListener('mousedown', onDown);
      iframeDoc.removeEventListener('touchend', onTouchEnd);
      document.removeEventListener('mousedown', onOutsideDown);
      document.removeEventListener('touchstart', onOutsideDown);
      iframeDoc.removeEventListener('mousemove', onMove);
      iframeDoc.removeEventListener('mouseleave', onLeave);
      iframeDoc.removeEventListener('selectionchange', onSelChange);
      iframeDoc.removeEventListener('mouseup', onMouseUp);
      document.removeEventListener('mouseup', onMouseUp);
      iframeDoc.removeEventListener('click', onClick, true);
      iframeDoc.removeEventListener('scroll', onScroll);
    };
  }, [frameReady, commentable, url, zoom, inspecting, pickMode]);

  // Jump to and pulse an HTML annotation when requested from Highlights panel or margin cards.
  useEffect(() => {
    let activeTimer: ReturnType<typeof setTimeout> | undefined;
    const showAnnotation = (event: Event) => {
      const detail = (event as CustomEvent<{ id: string; pdfUrl?: string; pdfFingerprint?: string; ack?: { ok: boolean } }>).detail;
      if (!detail || !root.current) return;
      const targetId = cloudFileId(url);
      const matchesUrl = !detail.pdfUrl || detail.pdfUrl === url || (targetId && cloudFileId(detail.pdfUrl) === targetId);
      const matchesFp = !!(htmlFingerprint && detail.pdfFingerprint && detail.pdfFingerprint === htmlFingerprint);
      if (!matchesUrl && !matchesFp) return;
      const doc = frameRef.current?.contentDocument;
      if (!doc) return;
      doc.querySelectorAll('mark.cloud-doc-html-mark').forEach((m) => m.classList.remove('is-active'));
      const marks = [...doc.querySelectorAll<HTMLElement>(`mark.cloud-doc-html-mark[data-thread-id="${CSS.escape(detail.id)}"]`)];
      if (!marks.length) return;
      marks.forEach((m) => m.classList.add('is-active'));
      marks[0]!.scrollIntoView({ block: 'center', behavior: 'smooth' });
      root.current.scrollIntoView({ block: 'center', behavior: 'smooth' });
      window.dispatchEvent(new CustomEvent('cloud-doc-marks-drawn'));
      clearTimeout(activeTimer);
      activeTimer = setTimeout(() => marks.forEach((m) => m.classList.remove('is-active')), 2500);
      if (detail.ack) detail.ack.ok = true;
    };
    window.addEventListener('cloud-doc-show-html-annotation', showAnnotation);
    return () => {
      clearTimeout(activeTimer);
      window.removeEventListener('cloud-doc-show-html-annotation', showAnnotation);
    };
  }, [url, htmlFingerprint]);

  const openPreview = () => {
    if (!srcDoc) return;
    const blobUrl = URL.createObjectURL(new Blob([srcDoc], { type: 'text/html;charset=utf-8' }));
    window.open(blobUrl, '_blank', 'noopener,noreferrer');
    setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
  };

  return (
    <div ref={root} className="pdf-reader html-reader" contentEditable={false} data-file-url={url}>
      <div className="pdf-reader-bar">
        <div className="pdf-bar-head">
          <IconWorld size={18} className="pdf-icon" />
          <span className="pdf-name" title={name || 'HTML Page'}>{name || 'HTML Page'}</span>
          {sourceUrl && /^https?:\/\//i.test(sourceUrl) && (
            <a className="pdf-open-link" href={sourceUrl} target="_blank" rel="noopener noreferrer">
              Source ↗
            </a>
          )}
          {url && (
            <a className="pdf-open-link" href={downloadHrefFor(url)} download={name || 'page.html'}>
              Download
            </a>
          )}
        </div>
        {srcDoc && (
          <div className="pdf-tools" role="toolbar" aria-label="HTML view">
            <button type="button" className="pdf-tool" aria-label="Zoom out" title="Zoom out" onClick={() => setZoom((z) => Math.max(0.5, Math.round((z - 0.1) * 100) / 100))}><IconZoomOut size={16} /></button>
            <span className="pdf-zoom" title="Current zoom">{Math.round(zoom * 100)}%</span>
            <button type="button" className="pdf-tool" aria-label="Zoom in" title="Zoom in" onClick={() => setZoom((z) => Math.min(2, Math.round((z + 0.1) * 100) / 100))}><IconZoomIn size={16} /></button>
            <button type="button" className="pdf-tool" aria-label="Reset zoom" title="Reset zoom" aria-pressed={zoom === 1} onClick={() => setZoom(1)}><IconArrowAutofitWidth size={16} /></button>
            <span className="pdf-sep" />
            <button type="button" className="pdf-tool" aria-label="Shorter frame" title="Shorter viewer" disabled={height <= 360} onClick={() => setHeight((h) => Math.max(360, h - 180))}><IconChevronUp size={16} /></button>
            <button type="button" className="pdf-tool" aria-label="Taller frame" title="Taller viewer" disabled={height >= 1600} onClick={() => setHeight((h) => Math.min(1600, h + 180))}><IconChevronDown size={16} /></button>
            <button type="button" className="pdf-tool" aria-label="Open preview tab" title="Open preview in new tab" onClick={openPreview}><IconExternalLink size={16} /></button>
            {canEditHtml && (
              <>
                <span className="pdf-sep" />
                <button
                  type="button"
                  className="pdf-tool"
                  aria-label="Fix base & relative URLs"
                  title="Fix image/media URLs (resolve relative/lazy links & remove <base>)"
                  onClick={() => void fixHtmlLinksAndSave()}
                >
                  <IconLink size={16} />
                </button>
                {pageId && (
                  <button
                    type="button"
                    className="pdf-tool"
                    aria-label="Download media to Cloud Doc"
                    title="Download attached images, audio, and video into Cloud Doc & replace links"
                    onClick={() => void downloadMediaAssetsAndSave()}
                  >
                    <IconCloudDownload size={16} />
                  </button>
                )}
                <button
                  type="button"
                  className="pdf-tool"
                  aria-label="Inspect & clean HTML"
                  title="Inspect & remove unnecessary HTML elements"
                  aria-pressed={inspecting}
                  onClick={() => {
                    setInspecting((on) => {
                      const next = !on;
                      if (!next) {
                        setHoverBox(null);
                        selectInspectElement(null);
                      } else {
                        setPickMode(true);
                        setInspectStatus('');
                        setInspectError('');
                        setSelection(null);
                      }
                      return next;
                    });
                  }}
                >
                  <IconScissors size={16} />
                </button>
              </>
            )}
          </div>
        )}
      </div>
      {inspecting && canEditHtml && (
        <div className="html-inspector-bar" role="region" aria-label="HTML Element Inspector">
          <div className="html-inspector-row">
            <button
              type="button"
              className="html-inspect-btn"
              aria-pressed={pickMode}
              onClick={() => setPickMode((v) => !v)}
            >
              {pickMode ? 'Picking elements' : 'Pick element'}
            </button>
            {selectedMeta ? (
              <div className="html-inspector-sel" title={selectedMeta.preview}>
                <code className="html-inspect-tag">{selectedMeta.label}</code>
                {selectedMeta.preview && <span className="html-inspect-preview">{selectedMeta.preview}</span>}
              </div>
            ) : (
              <span className="html-inspect-hint">Hover &amp; click any element below to inspect or remove it.</span>
            )}
            <div className="html-inspector-actions">
              <button
                type="button"
                className="html-inspect-btn is-danger"
                disabled={!selectedMeta}
                onClick={removeSelectedInspectElement}
                title="Remove selected element"
              >
                <IconTrash size={14} /> Remove
              </button>
              <button
                type="button"
                className="html-inspect-btn"
                disabled={!selectedMeta}
                onClick={keepOnlySelectedInspectElement}
                title="Remove everything else and keep only this element"
              >
                Keep only
              </button>
              <button
                type="button"
                className="html-inspect-btn"
                disabled={undoCount === 0}
                onClick={undoInspectChange}
              >
                Undo{undoCount > 0 ? ` (${undoCount})` : ''}
              </button>
              <button
                type="button"
                className="html-inspect-btn"
                disabled={undoCount === 0}
                onClick={resetInspectChanges}
              >
                Reset
              </button>
              <button
                type="button"
                className="html-inspect-btn is-primary"
                disabled={undoCount === 0 || savingHtml}
                onClick={() => void saveInspectedHtml()}
              >
                {savingHtml ? 'Saving…' : 'Save HTML'}
              </button>
              <button
                type="button"
                className="html-inspect-btn"
                aria-label="Close inspector"
                onClick={() => { setInspecting(false); setHoverBox(null); selectInspectElement(null); }}
              >
                <IconX size={14} />
              </button>
            </div>
          </div>
          {selectedMeta && selectedMeta.ancestors.length > 1 && (
            <div className="html-inspector-breadcrumbs">
              {selectedMeta.ancestors.map((crumb, idx) => (
                <button
                  key={`${crumb}-${idx}`}
                  type="button"
                  className={`html-crumb-btn${idx === selectedMeta.ancestors.length - 1 ? ' is-current' : ''}`}
                  onClick={() => selectInspectElement(ancestorRefs.current[idx] ?? null)}
                >
                  {crumb}
                </button>
              ))}
            </div>
          )}
          {inspectError && <div className="html-inspect-msg is-error">{inspectError}</div>}
          {inspectStatus && <div className="html-inspect-msg">{inspectStatus}</div>}
        </div>
      )}
      {assetStatus && (
        <div className={`html-inspect-msg html-asset-banner${assetStatus.isError ? ' is-error' : ''}`}>
          <span>{assetStatus.text}</span>
          <button type="button" className="html-asset-dismiss" aria-label="Dismiss" onClick={() => setAssetStatus(null)}>
            <IconX size={13} />
          </button>
        </div>
      )}
      {keywordList.length > 0 && (
        <div className="html-keyword-bar">
          {keywordList.map((kw) => (
            <button
              key={kw}
              type="button"
              className="html-keyword-chip"
              title={`Filter by #${kw}`}
              onClick={() => window.dispatchEvent(new CustomEvent('cloud-doc-filter-keyword', { detail: { keyword: kw.toLocaleLowerCase() } }))}
            >
              #{kw}
            </button>
          ))}
        </div>
      )}
      {loading && <div className="pdf-reader-state">Loading HTML…</div>}
      {error && <div className="pdf-reader-state pdf-reader-error">{error}</div>}
      {!loading && !error && srcDoc && (
        <div ref={frameWrapRef} className="html-frame-wrap" style={{ height: `${height}px` }}>
          <iframe
            ref={frameRef}
            className="html-frame"
            title={name || 'Saved HTML page'}
            sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox"
            srcDoc={srcDoc}
            onLoad={() => setFrameReady((n) => n + 1)}
            style={zoom === 1 ? undefined : {
              width: `${100 / zoom}%`,
              height: `${100 / zoom}%`,
              transform: `scale(${zoom})`,
              transformOrigin: 'top left',
            }}
          />
          {inspecting && hoverBox && (
            <div
              className="html-inspect-box is-hover"
              style={{ left: hoverBox.left, top: hoverBox.top, width: hoverBox.width, height: hoverBox.height }}
            >
              <span className="html-inspect-badge">{hoverBox.label}</span>
            </div>
          )}
          {inspecting && selectedBox && (
            <div
              className="html-inspect-box is-selected"
              style={{ left: selectedBox.left, top: selectedBox.top, width: selectedBox.width, height: selectedBox.height }}
            >
              <span className="html-inspect-badge">{selectedBox.label}</span>
            </div>
          )}
        </div>
      )}
      {selection && (
        <SelectionHighlightToolbar
          x={selection.x}
          y={selection.y}
          bottom={selection.bottom}
          shape={selection.shape}
          color={selection.color}
          onShapeChange={(shape) => setSelection((current) => current ? { ...current, shape } : null)}
          onPickColor={(color) => {
            window.dispatchEvent(new CustomEvent('cloud-doc-html-comment', {
              detail: {
                text: selection.text,
                start: selection.start,
                end: selection.end,
                pdfUrl: url,
                pdfFingerprint: htmlFingerprint,
                color,
                shape: selection.shape,
                instant: true,
              },
            }));
            frameRef.current?.contentWindow?.getSelection()?.removeAllRanges();
            setSelection(null);
          }}
          onTakeNote={() => {
            window.dispatchEvent(new CustomEvent('cloud-doc-html-comment', {
              detail: {
                text: selection.text,
                start: selection.start,
                end: selection.end,
                pdfUrl: url,
                pdfFingerprint: htmlFingerprint,
                color: selection.color,
                shape: selection.shape,
                instant: false,
              },
            }));
            frameRef.current?.contentWindow?.getSelection()?.removeAllRanges();
            setSelection(null);
          }}
        />
      )}
    </div>
  );
}

/**
 * An HTML snapshot shown inline like a PDF block: fetches the stored `.html` file and renders it inside a sandboxed frame.
 */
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
        <HtmlReader
          url={props.block.props.url}
          name={props.block.props.name}
          sourceUrl={props.block.props.sourceUrl}
          keywords={props.block.props.keywords}
        />
      </ResizableFileBlockWrapper>
    ),
  }
);

export const latexBlock = createReactBlockSpec(
  {
    type: 'latex',
    propSchema: {
      source: { default: '' as const },
    },
    content: 'none',
  },
  {
    render: (props) => {
      const source = props.block.props.source;
      let html = '';
      try {
        html = katex.renderToString(source || '\\text{Enter LaTeX}', { displayMode: true, throwOnError: false, maxExpand: 1000, maxSize: 500 });
      } catch {
        html = `<code>${source.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char] ?? char))}</code>`;
      }
      return (
        <div className="latex-block">
          {props.editor.isEditable ? (
            <textarea
              aria-label="LaTeX source"
              value={source}
              placeholder="LaTeX equation"
              onChange={(event) => props.editor.updateBlock(props.block, { props: { source: event.currentTarget.value } })}
            />
          ) : null}
          <div className="latex-preview" dangerouslySetInnerHTML={{ __html: html }} />
        </div>
      );
    },
  }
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
      useEffect(() => {
        try {
          if (!source && editor.isEditable && editor.prosemirrorView?.hasFocus()) {
            inputRef.current?.focus();
          }
        } catch {
          /* editor view may not be mounted yet */
        }
      }, []);
      let html = '';
      try {
        html = katex.renderToString(source || '\\text{LaTeX}', { displayMode: false, throwOnError: false, maxExpand: 1000, maxSize: 500 });
      } catch {
        html = `<code>${source.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char] ?? char))}</code>`;
      }
      return (
        <span className="latex-inline">
          {editor.isEditable ? (
            <input
              ref={inputRef}
              aria-label="Inline LaTeX source"
              value={source}
              placeholder="LaTeX"
              onMouseDown={(event) => event.stopPropagation()}
              onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === 'Enter' || event.key === 'Escape') {
                  event.preventDefault();
                  editor.focus();
                }
              }}
              onChange={(event) => updateInlineContent({ type: 'latex-inline', props: { source: event.currentTarget.value } })}
            />
          ) : null}
          <span dangerouslySetInnerHTML={{ __html: html }} />
        </span>
      );
    },
  }
);

function InlineImageView({
  inlineContent,
  updateInlineContent,
  editor,
}: {
  inlineContent: { props: { url: string; name: string; width: number } };
  updateInlineContent: (update: { type: 'inline-image'; props: { url: string; name: string; width: number } }) => void;
  editor: { isEditable: boolean; focus: () => void };
}) {
  const { pageId } = useContext(PageContext);
  const { url, name, width } = inlineContent.props;
  const [urlDraft, setUrlDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);

  if (!url) {
    if (!editor.isEditable) return null;
    const applyUrl = () => {
      const clean = urlDraft.trim();
      if (!clean) return;
      const derived = clean.split('/').pop()?.split('?')[0] || 'image';
      updateInlineContent({ type: 'inline-image', props: { url: clean, name: name || derived, width: width || 180 } });
    };
    return (
      <span className="inline-image-picker" contentEditable={false} onMouseDown={(e) => e.stopPropagation()}>
        <input
          ref={fileRef}
          type="file"
          accept="image/*"
          style={{ display: 'none' }}
          onChange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (!file || !pageId) return;
            setBusy(true);
            setErr('');
            api.upload(pageId, file).then(
              (res) => updateInlineContent({ type: 'inline-image', props: { url: res.url, name: file.name, width: width || 180 } }),
              (e) => setErr(e instanceof Error ? e.message : 'Upload failed'),
            ).finally(() => setBusy(false));
          }}
        />
        <button type="button" className="inline-image-btn" disabled={busy} onClick={() => fileRef.current?.click()}>
          <IconPhoto size={13} /> {busy ? 'Uploading…' : 'Upload'}
        </button>
        <input
          type="url"
          className="inline-image-url"
          aria-label="Cell image URL"
          placeholder="Paste image URL"
          value={urlDraft}
          onChange={(e) => setUrlDraft(e.currentTarget.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === 'Enter') {
              e.preventDefault();
              applyUrl();
            }
          }}
        />
        <button type="button" className="inline-image-btn" disabled={!urlDraft.trim()} onClick={applyUrl}>Add</button>
        {err && <span className="inline-image-err">{err}</span>}
      </span>
    );
  }

  const isRemote = /^https?:\/\//i.test(url);
  return (
    <span className="inline-image-wrap" contentEditable={false} onMouseDown={(e) => e.stopPropagation()}>
      <img src={url} alt={name || 'image'} style={{ width: `${Math.max(48, Math.min(640, width || 180))}px` }} />
      {editor.isEditable && (
        <span className="inline-image-tools">
          <button
            type="button"
            title="Smaller"
            aria-label="Smaller cell image"
            onClick={() => updateInlineContent({ type: 'inline-image', props: { url, name, width: Math.max(60, (width || 180) - 40) } })}
          >−</button>
          <button
            type="button"
            title="Larger"
            aria-label="Larger cell image"
            onClick={() => updateInlineContent({ type: 'inline-image', props: { url, name, width: Math.min(560, (width || 180) + 40) } })}
          >+</button>
          {isRemote && pageId && (
            <button
              type="button"
              title="Save to storage"
              aria-label="Save cell image to storage"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                api.downloadRemoteFile(pageId, url, name).then(
                  (res) => updateInlineContent({ type: 'inline-image', props: { url: res.url, name: res.name || name, width } }),
                  () => undefined,
                ).finally(() => setBusy(false));
              }}
            ><IconCloudDownload size={12} /></button>
          )}
          <button
            type="button"
            title="Replace image"
            aria-label="Replace cell image"
            onClick={() => updateInlineContent({ type: 'inline-image', props: { url: '', name, width } })}
          ><IconX size={12} /></button>
        </span>
      )}
    </span>
  );
}

/** Inline image rendered cleanly inside table cells or text paragraphs. */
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
  }
);

/** Clickable task checkbox usable inside table cells or inline lists. */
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
        <button
          type="button"
          role="checkbox"
          aria-checked={checked}
          aria-label="Task checkbox"
          className={`inline-checkbox${checked ? ' is-checked' : ''}`}
          contentEditable={false}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            if (editor.isEditable) updateInlineContent({ type: 'inline-checkbox', props: { checked: !checked } });
          }}
        >
          {checked ? '✓' : ''}
        </button>
      );
    },
  }
);

/**
 * Wraps BlockNote's code block spec so the language selector stays interactive across
 * async sync / Read->Edit toggles, doesn't crash on alias or unknown language names,
 * and shields clicks from ProseMirror's NodeView selection handling.
 */
function editableCodeBlockSpec() {
  const base = createCodeBlockSpec({ defaultLanguage: 'text', supportedLanguages: CODE_LANGUAGES });
  const baseRender = base.implementation.render!;
  return {
    ...base,
    implementation: {
      ...base.implementation,
      render(this: any, block: any, editor: any) {
        const currentLang = resolveCodeLanguage(block?.props?.language);
        const safeLang = currentLang in CODE_LANGUAGES ? currentLang : 'text';
        const rendered = baseRender.call(
          this,
          { ...block, props: { ...block?.props, language: safeLang } },
          editor
        ) as {
          dom: HTMLElement;
          contentDOM?: HTMLElement;
          destroy?: () => void;
          stopEvent?: (event: Event) => boolean;
          ignoreMutation?: (mutation: { target: Node }) => boolean;
          update?: (node: { type: { name: string }; attrs: Record<string, unknown> }) => boolean;
        };
        const oldSelect = rendered.dom.querySelector('select');
        oldSelect?.parentElement?.remove();

        const wrap = document.createElement('div');
        wrap.className = 'code-block-lang-wrap';
        wrap.contentEditable = 'false';

        const select = document.createElement('select');
        select.className = 'code-language-select';
        select.setAttribute('aria-label', 'Code language');
        for (const [id, info] of Object.entries(CODE_LANGUAGES)) {
          const opt = document.createElement('option');
          opt.value = id;
          opt.text = info.name;
          select.appendChild(opt);
        }
        const ensureOption = (lang: string) => {
          if (!(lang in CODE_LANGUAGES) && !Array.from(select.options).some((o) => o.value === lang)) {
            const opt = document.createElement('option');
            opt.value = lang;
            opt.text = lang;
            select.appendChild(opt);
          }
        };
        ensureOption(currentLang);
        select.value = currentLang;
        rendered.dom.setAttribute('data-language', currentLang);
        select.disabled = !editor?.isEditable;

        const copyBtn = document.createElement('button');
        copyBtn.type = 'button';
        copyBtn.className = 'code-copy-btn';
        copyBtn.setAttribute('aria-label', 'Copy code');
        copyBtn.textContent = 'Copy';
        let copyTimer: ReturnType<typeof setTimeout> | undefined;

        const onMouseDown = (event: Event) => event.stopPropagation();
        const onCopyClick = (event: Event) => {
          event.stopPropagation();
          const codeText = rendered.contentDOM?.textContent ?? rendered.dom.querySelector('pre code')?.textContent ?? '';
          const markCopied = () => {
            copyBtn.textContent = 'Copied';
            copyBtn.classList.add('is-copied');
            clearTimeout(copyTimer);
            copyTimer = setTimeout(() => {
              copyBtn.textContent = 'Copy';
              copyBtn.classList.remove('is-copied');
            }, 1500);
          };
          if (navigator.clipboard?.writeText) {
            navigator.clipboard.writeText(codeText).then(markCopied, () => markCopied());
          } else {
            markCopied();
          }
        };
        const onChange = () => {
          if (!editor?.isEditable) {
            select.value = resolveCodeLanguage(block?.props?.language);
            return;
          }
          const next = select.value;
          rendered.dom.setAttribute('data-language', next);
          editor.updateBlock(block.id, { props: { language: next } });
        };
        wrap.addEventListener('mousedown', onMouseDown);
        select.addEventListener('mousedown', onMouseDown);
        copyBtn.addEventListener('mousedown', onMouseDown);
        copyBtn.addEventListener('click', onCopyClick);
        select.addEventListener('change', onChange);

        let editableObserver: MutationObserver | undefined;
        let pmDom: HTMLElement | undefined;
        try {
          pmDom = editor?.prosemirrorView?.dom as HTMLElement | undefined;
        } catch {
          pmDom = undefined;
        }
        if (pmDom && typeof MutationObserver !== 'undefined') {
          editableObserver = new MutationObserver(() => {
            select.disabled = !editor.isEditable;
          });
          editableObserver.observe(pmDom, { attributes: true, attributeFilter: ['contenteditable'] });
        }

        wrap.appendChild(select);
        wrap.appendChild(copyBtn);
        const pre = rendered.dom.querySelector('pre');
        if (pre) rendered.dom.insertBefore(wrap, pre);
        else rendered.dom.insertBefore(wrap, rendered.dom.firstChild);

        const baseDestroy = rendered.destroy;
        return {
          ...rendered,
          stopEvent: (event: Event) => !!(event.target instanceof Node && wrap.contains(event.target)),
          ignoreMutation: (mutation: { target: Node }) => wrap.contains(mutation.target),
          update: (node: { type: { name: string }; attrs: Record<string, unknown> }) => {
            if (node.type.name !== 'codeBlock' || node.attrs.id !== block.id) return false;
            const nextLang = resolveCodeLanguage(String(node.attrs.language ?? 'text'));
            ensureOption(nextLang);
            select.value = nextLang;
            select.disabled = !editor?.isEditable;
            rendered.dom.setAttribute('data-language', nextLang);
            return true;
          },
          destroy: () => {
            clearTimeout(copyTimer);
            editableObserver?.disconnect();
            wrap.removeEventListener('mousedown', onMouseDown);
            select.removeEventListener('mousedown', onMouseDown);
            copyBtn.removeEventListener('mousedown', onMouseDown);
            copyBtn.removeEventListener('click', onCopyClick);
            select.removeEventListener('change', onChange);
            baseDestroy?.();
          },
        };
      },
    },
  } as typeof base;
}

/** Appends `?download=1` on internal `/api/files/` URLs so browsers download attachments cleanly instead of previewing inline. */
export function downloadHrefFor(url: string): string {
  if (!url || !url.startsWith('/api/files/')) return url;
  return url.includes('?') ? (url.includes('download=1') ? url : `${url}&download=1`) : `${url}?download=1`;
}

/**
 * Attached non-image, non-PDF files render as a clean downloadable attachment link card in both edit and read modes.
 */
export const downloadFileBlock = createReactBlockSpec(
  {
    type: 'file',
    propSchema: {
      name: { default: '' as const },
      url: { default: '' as const },
      caption: { default: '' as const },
    },
    content: 'none',
    meta: { isFileBlock: true },
  },
  {
    render: ({ block }) => {
      const url = block.props.url?.trim();
      const label = block.props.name?.trim() || url?.split('/').pop() || 'Attached file';
      if (!url) {
        return (
          <div className="file-download-card is-empty">
            <span className="file-download-icon"><IconFile size={18} stroke={1.7} /></span>
            <span className="file-download-meta">
              <span className="file-download-name">No file attached</span>
            </span>
          </div>
        );
      }
      return (
        <a
          className="file-download-card"
          href={downloadHrefFor(url)}
          download={block.props.name || true}
          onClick={(e) => e.stopPropagation()}
        >
          <span className="file-download-icon"><IconFile size={18} stroke={1.7} /></span>
          <span className="file-download-meta">
            <span className="file-download-name">{label}</span>
            <span className="file-download-hint">Attached file</span>
          </span>
          <span className="file-download-cta">
            <IconDownload size={14} stroke={1.9} /> Download
          </span>
        </a>
      );
    },
  }
);

export const bookmarkBlock = createBookmarkBlockSpec();

export const schema = BlockNoteSchema.create({
  blockSpecs: {
    ...defaultBlockSpecs,
    file: downloadFileBlock(),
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

export type Schema = typeof schema;

export { blockTypeFor } from './util';
