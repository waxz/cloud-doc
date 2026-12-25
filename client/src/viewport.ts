/**
 * Keeps CSS visual-viewport variables (`--bn-vv-*`), `html[data-keyboard-open]`,
 * and zero root window scroll synchronized on touch/mobile browsers (especially
 * iPhone Safari, where opening the virtual keyboard does not shrink `100dvh`
 * and instead pans `visualViewport`).
 */
export function syncVisualViewport(): () => void {
  if (typeof window === 'undefined') return () => {};
  const root = document.documentElement;
  let maxHeight = (window.visualViewport?.height ?? window.innerHeight) * (window.visualViewport?.scale ?? 1);
  let lastWidth = 0;

  const set = (name: string, value: string) => {
    if (root.style.getPropertyValue(name) !== value) root.style.setProperty(name, value);
  };
  const update = () => {
    const vv = window.visualViewport;
    const width = root.clientWidth;
    if (Math.abs(width - lastWidth) > lastWidth * 0.2) {
      lastWidth = width;
      maxHeight = 0;
    }
    const height = (vv?.height ?? window.innerHeight) * (vv?.scale ?? 1);
    maxHeight = Math.max(maxHeight, height);
    root.toggleAttribute('data-keyboard-open', maxHeight - height > 140);
    if (vv) {
      // only what changed: setting a variable on <html> makes the browser restyle the whole page
      set('--bn-vv-top', `${vv.offsetTop}px`);
      set('--bn-vv-left', `${vv.offsetLeft}px`);
      set('--bn-vv-width', `${vv.width}px`);
      set('--bn-vv-height', `${vv.height}px`);
      set('--bn-vv-scale', `${vv.scale}`);
    }
    if (window.matchMedia('(max-width: 48em)').matches && (window.scrollY !== 0 || window.scrollX !== 0)) {
      window.scrollTo(0, 0);
    }
  };

  // At the next frame, not now: reading the page's width while the app is still being put on screen makes the browser
  // lay the page out an extra time.
  const first = requestAnimationFrame(update);
  const vv = window.visualViewport;
  vv?.addEventListener('resize', update);
  vv?.addEventListener('scroll', update);
  window.addEventListener('resize', update);
  return () => {
    cancelAnimationFrame(first);
    vv?.removeEventListener('resize', update);
    vv?.removeEventListener('scroll', update);
    window.removeEventListener('resize', update);
  };
}

function isScrollableX(el: Element | null): boolean {
  let cur: Element | null = el;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    if (cur instanceof HTMLElement && cur.scrollWidth > cur.clientWidth + 6) {
      const ov = getComputedStyle(cur).overflowX;
      if (ov === 'auto' || ov === 'scroll') return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

/**
 * Installs horizontal swipe gestures on phone-sized viewports:
 * - Slide right opens the left navigation drawer (or closes the right drawer if open).
 * - Slide left opens the right panel drawer (or closes the left drawer if open).
 */
export function attachMobileSwipeNav({
  isLeftOpen,
  isRightOpen,
  onOpenLeft,
  onCloseLeft,
  onOpenRight,
  onCloseRight,
}: {
  isLeftOpen: () => boolean;
  isRightOpen: () => boolean;
  onOpenLeft: () => void;
  onCloseLeft: () => void;
  onOpenRight: () => void;
  onCloseRight: () => void;
}): () => void {
  if (typeof window === 'undefined') return () => {};
  const mq = window.matchMedia('(max-width: 48em)');
  let startX = 0;
  let startY = 0;
  let startAt = 0;
  let active = false;
  let isEdge = false;

  const onStart = (e: TouchEvent) => {
    active = false;
    if (!mq.matches || e.touches.length !== 1) return;
    // Ignore gestures while a modal dialog is open.
    if (document.querySelector('.mantine-Modal-content')) return;
    const t = e.touches[0]!;
    const vw = window.innerWidth;
    isEdge = t.clientX <= 36 || t.clientX >= vw - 36;
    const target = e.target as Element | null;
    if (!isEdge) {
      if (target?.closest('input, textarea, select, [role="slider"], .bn-formatting-toolbar, .bn-mobile-formatting-toolbar, .pdf-comment-button, .selection-highlight-toolbar, .bookmark-card.is-editing, .pdf-reader, .html-reader, .pdf-text-layer')) return;
      if (isScrollableX(target)) return;
      // Don't hijack drag/text selection inside an active contenteditable editor unless starting near the screen edge.
      if (target?.closest('.bn-editor[contenteditable="true"]')) return;
    }
    startX = t.clientX;
    startY = t.clientY;
    startAt = Date.now();
    active = true;
  };

  const onEnd = (e: TouchEvent) => {
    if (!active || !mq.matches || !e.changedTouches.length) return;
    active = false;
    const t = e.changedTouches[0]!;
    const dx = t.clientX - startX;
    const dy = t.clientY - startY;
    const dt = Date.now() - startAt;
    const threshold = isEdge ? 44 : 78;
    if (dt > 650 || Math.abs(dx) < threshold || Math.abs(dx) < Math.abs(dy) * 1.35) return;

    if (dx > 0) {
      // Slide right: close right panel first, otherwise open left panel.
      if (isRightOpen()) onCloseRight();
      else if (!isLeftOpen()) onOpenLeft();
    } else {
      // Slide left: close left panel first, otherwise open right panel.
      if (isLeftOpen()) onCloseLeft();
      else if (!isRightOpen()) onOpenRight();
    }
  };

  const onCancel = () => { active = false; };

  document.addEventListener('touchstart', onStart, { passive: true });
  document.addEventListener('touchend', onEnd, { passive: true });
  document.addEventListener('touchcancel', onCancel, { passive: true });
  return () => {
    document.removeEventListener('touchstart', onStart);
    document.removeEventListener('touchend', onEnd);
    document.removeEventListener('touchcancel', onCancel);
  };
}
