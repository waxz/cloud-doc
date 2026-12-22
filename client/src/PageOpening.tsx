import { useComputedColorScheme } from '@mantine/core';
import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { editorShown, onPageReady } from './pageReady';
import { loadPreview } from './previewCode';
import { isNewPageForEdit } from './util';

const PagePreview = lazy(() => loadPreview().then((m) => ({ default: m.PagePreview })));

/**
 * The first page opened in a visit: its text is shown over the page screen until the editor, whose code takes much
 * longer to arrive, has it on screen. Later pages have the code already and open directly.
 */
export function PageOpening({ pageId, updatedAt, className, children }: { pageId: string; updatedAt?: number; className: string; children: ReactNode }) {
  const [covering, setCovering] = useState(() => !editorShown() && !isNewPageForEdit(pageId)); // nothing to preview on a new page
  const dark = useComputedColorScheme('light') === 'dark';
  useEffect(() => {
    if (!covering) return;
    const off = onPageReady(() => setCovering(false));
    const timer = setTimeout(() => setCovering(false), 20_000); // never left covering a page
    return () => {
      off();
      clearTimeout(timer);
    };
  }, [covering]);
  return (
    <div className="page-opening">
      {children}
      {covering && (
        <Suspense fallback={null}>
          <div className={`page-preview page-layout ${className}`} aria-hidden="true">
            <div className="page-main">
              <div className="page-preview-head" />
              <PagePreview pageId={pageId} updatedAt={updatedAt} dark={dark} />
            </div>
            <div className="right-col" />
          </div>
        </Suspense>
      )}
    </div>
  );
}
