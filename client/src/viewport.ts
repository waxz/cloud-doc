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
  let lastWidth = root.clientWidth;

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
      root.style.setProperty('--bn-vv-top', `${vv.offsetTop}px`);
      root.style.setProperty('--bn-vv-left', `${vv.offsetLeft}px`);
      root.style.setProperty('--bn-vv-width', `${vv.width}px`);
      root.style.setProperty('--bn-vv-height', `${vv.height}px`);
      root.style.setProperty('--bn-vv-scale', `${vv.scale}`);
    }
    if (window.matchMedia('(max-width: 48em)').matches && (window.scrollY !== 0 || window.scrollX !== 0)) {
      window.scrollTo(0, 0);
    }
  };

  update();
  const vv = window.visualViewport;
  vv?.addEventListener('resize', update);
  vv?.addEventListener('scroll', update);
  window.addEventListener('resize', update);
  return () => {
    vv?.removeEventListener('resize', update);
    vv?.removeEventListener('scroll', update);
    window.removeEventListener('resize', update);
  };
}
