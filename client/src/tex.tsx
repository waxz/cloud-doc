import { useEffect, useState } from 'react';

// KaTeX is large and most pages have no maths, so it (and its stylesheet) is fetched the first time an equation is shown.
type Katex = typeof import('katex').default;

let katex: Katex | undefined;
let loading: Promise<Katex> | undefined;

function load(): Promise<Katex> {
  loading ??= import('./katexBundle').then(
    (m) => (katex = m.default),
    (e) => {
      loading = undefined; // try again for the next equation
      throw e;
    }
  );
  return loading;
}

/** A rendered equation; its source shows until KaTeX has arrived. */
export function Tex({ source, display = false, className }: { source: string; display?: boolean; className?: string }) {
  const [, setReady] = useState(!!katex);
  useEffect(() => {
    if (katex) return;
    let alive = true;
    load().then(() => alive && setReady(true), () => {});
    return () => {
      alive = false;
    };
  }, []);
  const Tag = display ? 'div' : 'span';
  let html = '';
  try {
    html = katex?.renderToString(source, { displayMode: display, throwOnError: false, maxExpand: 1000, maxSize: 500 }) ?? '';
  } catch {
    /* shown as source below */
  }
  return html ? <Tag className={className} dangerouslySetInnerHTML={{ __html: html }} /> : <Tag className={className}><code>{source}</code></Tag>;
}
