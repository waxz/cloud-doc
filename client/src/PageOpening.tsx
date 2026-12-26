import { useComputedColorScheme } from '@mantine/core';
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { editorShown, onPageReady } from './pageReady';
import type { ReaderProps } from './PageReader';
import { loadPreview } from './previewCode';
import { PageSkeleton } from './Skeleton';
import { replay, type Intent } from './readerIntent';
import { hasPendingFind, isNewPageForEdit } from './util';

// If the reader's own code can't be loaded, ask for the editor, whose loading reports its errors.
const PageReader = lazy(() =>
  loadPreview().then(
    (m) => ({ default: m.PageReader }),
    (): { default: typeof import('./PageReader').PageReader } => ({
      default: function NoReader({ onNeedEditor }: Parameters<typeof import('./PageReader').PageReader>[0]) {
        useEffect(() => onNeedEditor(), [onNeedEditor]);
        return <></>;
      },
    })
  )
);

/**
 * Until the editor has been loaded in this visit, a page opens in the light PageReader and `children` (the page screen
 * with the editor, a much bigger download) isn't rendered at all. It is when the reader can't show the page or the
 * person edits, comments or opens a panel; the reader then stays on top until the editor has the page on screen.
 * Once the editor's code is here, pages open straight in it.
 */
export function PageOpening({ className, direct, children, ...reader }: Omit<ReaderProps, 'dark'> & {
  className: string;
  /** Something only the editor can do is already waiting: a comment to show, files to add. */
  direct: boolean;
  children: ReactNode;
}) {
  const [start] = useState(() => {
    const skip = editorShown() || isNewPageForEdit(reader.pageId);
    return { covering: !skip, full: skip || direct || hasPendingFind(reader.pageId) };
  });
  const [full, setFull] = useState(start.full);
  const [covering, setCovering] = useState(start.covering);
  const dark = useComputedColorScheme('light') === 'dark';
  const intent = useRef<Intent | null>(null);
  const needEditor = useCallback((next?: Intent) => {
    intent.current = next ?? intent.current;
    setFull(true);
  }, []);
  useEffect(() => {
    if (direct) needEditor();
  }, [direct, needEditor]);

  // "Insert into page" and "find on page" are handled by the editor's screen.
  useEffect(() => {
    if (full) return;
    const forward = (event: Event) => needEditor({ type: 'event', event: new CustomEvent(event.type, { detail: (event as CustomEvent).detail }) });
    const events = ['cloud-doc-insert-file', 'cloud-doc-find'];
    events.forEach((name) => window.addEventListener(name, forward));
    return () => events.forEach((name) => window.removeEventListener(name, forward));
  }, [full, needEditor]);

  useEffect(() => {
    if (!full || !covering) return;
    const done = () => {
      setCovering(false);
      const next = intent.current;
      intent.current = null;
      if (next) window.setTimeout(() => replay(next), 100);
    };
    const off = onPageReady(done);
    const timer = setTimeout(done, 20_000); // never left covering a page
    return () => {
      off();
      clearTimeout(timer);
    };
  }, [full, covering]);

  return (
    <div className="page-opening">
      {full ? children : null}
      {covering && (
        <Suspense fallback={<div className={`page-reader page-layout ${className}`}><div className="page-main"><PageSkeleton /></div></div>}>
          <div className={`${full ? 'page-preview' : 'page-reader'} page-layout ${className}`} aria-hidden={full || undefined}>
            <PageReader {...reader} dark={dark} interactive={!full} onNeedEditor={needEditor} />
          </div>
        </Suspense>
      )}
    </div>
  );
}
