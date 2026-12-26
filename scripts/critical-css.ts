// The styles the first paint of a page's address needs, picked at build time from the app's stylesheets, so the Worker's
// page (worker/first-view.ts) can carry them inline and paint before the stylesheets have arrived.
//
// How: draw sample pages with the Worker's own code (worker/first-view-draw.ts), in every look boot.js can give them
// (light, dark and the other themes; wide, serif or sans text, the sidebar hidden; each workspace style), and keep each
// rule whose selector matches something in one of them, ignoring states such as :hover. Then keep only the custom
// properties, fonts and animations what is kept uses. The rules keep their order, so the cascade is the stylesheets':
// once these have arrived they are applied after this and nothing changes.
import { selectOne } from 'css-select';
import { parseDocument } from 'htmlparser2';
import type { Document, Element } from 'domhandler';
import postcss, { type AtRule, type ChildNode, type Container, type Declaration, type Root, type Rule } from 'postcss';
import * as Y from 'yjs';
import { drawForReader, markup } from '../worker/first-view-draw.js';

type Look = {
  scheme: 'light' | 'dark';
  theme?: 'paper' | 'newsletter' | 'hacker';
  style?: Record<string, string>;
  editor?: boolean;
  article?: boolean;
  /** what boot.js adds from this browser's settings */
  font?: 'serif' | 'sans';
  wide?: boolean;
  navHidden?: boolean;
  /** the app's page without a first view: its boot screen */
  shell?: boolean;
};

const LOOKS: Look[] = [
  { scheme: 'light', editor: true },
  { scheme: 'dark', editor: false, article: true, font: 'serif', wide: true, navHidden: true, style: { background: 'warm', margin: 'narrow', font: 'serif' } },
  { scheme: 'light', theme: 'paper', font: 'sans', style: { background: 'cool', margin: 'wide', font: 'mono' } },
  { scheme: 'light', theme: 'newsletter', editor: true, article: true, style: { background: 'paper', font: 'sans' } },
  { scheme: 'dark', theme: 'hacker', editor: true },
  { scheme: 'light', shell: true },
  { scheme: 'dark', shell: true },
];

/** A page with every kind of block the first view draws (one it can't draw would end it). */
function samplePage(article: boolean): Uint8Array {
  const doc = new Y.Doc();
  const meta = doc.getMap<string>('meta');
  meta.set('title', 'Sample page');
  meta.set('icon', '📄');
  if (article) meta.set('layout', 'article');
  const group = new Y.XmlElement('blockGroup');
  doc.getXmlFragment('document-store').push([group]);
  let n = 0;
  const words = 'Some words of a sentence long enough to count as a page that takes a minute or two to read through.';
  const text = (el: Y.XmlElement, s: string, marks?: Record<string, unknown>) => {
    const t = new Y.XmlText();
    el.push([t]);
    t.insert(0, s, marks);
  };
  const block = (into: Y.XmlElement, type: string, attrs: Record<string, unknown> = {}, fill?: (el: Y.XmlElement) => void, children?: (g: Y.XmlElement) => void) => {
    const container = new Y.XmlElement('blockContainer');
    into.push([container]);
    container.setAttribute('id', `b${++n}`);
    const content = new Y.XmlElement(type);
    container.push([content]);
    for (const [k, v] of Object.entries(attrs)) content.setAttribute(k, v as string);
    fill?.(content);
    if (children) {
      const g = new Y.XmlElement('blockGroup');
      container.push([g]);
      children(g);
    }
  };
  doc.transact(() => {
    for (const level of [1, 2, 3]) block(group, 'heading', { level }, (el) => text(el, `Heading ${level}`));
    block(group, 'paragraph', {}, (el) => {
      text(el, words);
      for (const mark of ['bold', 'italic', 'underline', 'strike', 'code']) text(el, ` ${mark}`, { [mark]: true });
      text(el, ' link', { link: { href: 'https://example.com' } });
      el.push([new Y.XmlElement('hardBreak')]);
      text(el, words);
    });
    block(group, 'paragraph', { textAlignment: 'center' }, (el) => text(el, 'Centred'));
    block(group, 'bulletListItem', {}, (el) => text(el, 'Bullet'), (g) => block(g, 'bulletListItem', {}, (el) => text(el, 'Nested bullet')));
    for (const i of [1, 2]) block(group, 'numberedListItem', {}, (el) => text(el, `Numbered ${i}`));
    block(group, 'checkListItem', { checked: true }, (el) => text(el, 'Done'));
    block(group, 'checkListItem', {}, (el) => text(el, 'To do'));
    block(group, 'quote', {}, (el) => text(el, 'Quoted'));
    block(group, 'divider');
    block(group, 'codeBlock', { language: 'typescript' }, (el) => text(el, 'const x = 1; // code\n'));
    block(group, 'codeBlock', { language: 'text' }, (el) => text(el, 'plain'));
    block(group, 'codeBlock', { language: 'not-a-language' }, (el) => text(el, 'unknown'));
    block(group, 'image', { url: '/sample.png', caption: 'Caption', previewWidth: 320 as unknown as string });
    block(group, 'image', { url: '/sample.png' });
    block(group, 'table', {}, (table) => {
      for (const [r, tag] of [[0, 'tableHeader'], [1, 'tableCell']] as const) {
        const row = new Y.XmlElement('tableRow');
        table.push([row]);
        for (const c of [0, 1]) {
          const cell = new Y.XmlElement(tag);
          row.push([cell]);
          if (c === 0) cell.setAttribute('colwidth', [200] as unknown as string);
          const para = new Y.XmlElement('tableParagraph');
          cell.push([para]);
          text(para, `Cell ${r}.${c}`);
        }
      }
    });
    block(group, 'paragraph', {}, (el) => text(el, words));
  });
  const update = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return update;
}

/** The app's page (index.html) in one look, after boot.js has run on it. */
function sampleDocument(appHtml: string, look: Look): Document {
  let html = appHtml;
  if (!look.shell) {
    const page = drawForReader(samplePage(!!look.article));
    if (!page) throw new Error('critical CSS: the sample page drew nothing');
    html = html.replace('<div id="root">', `${markup(page, 'Workspace', Date.now(), JSON.stringify(look.style ?? {}), !!look.editor)}<div id="root">`);
  }
  const dom = parseDocument(html);
  const find = (selector: string) => selectOne(selector, dom) as Element | null;
  const addClass = (el: Element | null, name: string) => {
    if (el) el.attribs.class = `${el.attribs.class ?? ''} ${name}`.trim();
  };
  const root = find('html')!;
  root.attribs['data-mantine-color-scheme'] = look.scheme;
  if (look.theme) root.attribs['data-theme'] = look.theme;
  const editor = find('#first-view .bn-container');
  if (editor) {
    editor.attribs['data-color-scheme'] = look.scheme;
    editor.attribs['data-mantine-color-scheme'] = look.scheme;
  }
  if (look.font) addClass(find('#first-view .page'), `is-font-${look.font}`);
  if (look.wide) addClass(find('#first-view .page-reader'), 'is-wide');
  if (look.wide) addClass(find('#first-view .page-reader'), 'hide-annotations');
  if (look.navHidden && find('#first-view')) {
    addClass(find('#first-view'), 'is-nav-hidden');
    addClass(find('body'), 'nav-hidden');
  }
  return dom;
}

// States a page doesn't start in, and parts of elements: what is left of a selector without them says whether it can apply
const STATES = /::?(?:-webkit-|-moz-|-ms-)[\w-]+(?:\([^()]*\))?|::?(?:before|after|marker|placeholder|selection|backdrop|first-line|first-letter|file-selector-button|hover|focus|focus-visible|focus-within|active|visited|link|any-link|target|autofill|placeholder-shown|indeterminate|invalid|valid|user-invalid|open|popover-open|modal|fullscreen)(?![\w-])/g;

function matchesAny(selector: string, docs: Document[]): boolean {
  let s = selector.replace(STATES, '').replace(/:(?:is|where|not|has)\(\s*\)/g, '').trim();
  if (!s || /^[>+~]|[>+~]$/.test(s)) s = `${s.replace(/^[>+~]\s*|\s*[>+~]$/g, '')}` || '*';
  try {
    return docs.some((d) => selectOne(s, d) !== null);
  } catch {
    // a selector this can't read: kept, to be safe
    return true;
  }
}

const VAR = /var\(\s*(--[\w-]+)/g;

/** The rules of `css` that apply to the sample pages drawn from `appHtml`, with what they use. */
export function criticalCss(appHtml: string, css: string): string {
  const docs = LOOKS.map((look) => sampleDocument(appHtml, look));
  const root: Root = postcss.parse(css);
  const keep = (container: Container) => {
    for (const node of [...(container.nodes ?? [])] as ChildNode[]) {
      if (node.type === 'comment') node.remove();
      else if (node.type === 'rule') {
        const rule = node as Rule;
        const selectors = rule.selectors.filter((s) => matchesAny(s, docs));
        if (!selectors.length) rule.remove();
        else rule.selectors = selectors;
      } else if (node.type === 'atrule') {
        const at = node as AtRule;
        if (['media', 'supports', 'layer', 'container'].includes(at.name) && at.nodes) {
          keep(at);
          if (!at.nodes.length) at.remove();
        } else if (['page', 'counter-style'].includes(at.name)) at.remove();
      }
    }
  };
  keep(root);

  // custom properties: those what's kept uses (and the sample's inline styles), and those these use
  const definitions = new Map<string, string[]>();
  const used = new Set<string>();
  const uses = (value: string, into: string[] | Set<string>) => {
    for (const m of value.matchAll(VAR)) into instanceof Set ? into.add(m[1]!) : into.push(m[1]!);
  };
  const fonts = new Set<string>();
  const animations = new Set<string>();
  root.walkDecls((decl: Declaration) => {
    if (decl.parent?.type === 'atrule' && ['font-face', 'keyframes'].includes((decl.parent as AtRule).name)) return;
    if (decl.prop.startsWith('--')) {
      const list = definitions.get(decl.prop) ?? [];
      uses(decl.value, list);
      definitions.set(decl.prop, list);
    } else uses(decl.value, used);
    if (/^(font|font-family|--)/.test(decl.prop)) for (const f of decl.value.split(',')) fonts.add(f.trim().replace(/^["']|["']$/g, '').toLowerCase());
    if (/^animation(-name)?$/.test(decl.prop)) for (const w of decl.value.split(/[\s,]+/)) animations.add(w);
  });
  for (const d of docs) for (const el of (function* all(n: { children?: unknown[] }): Generator<Element> {
    for (const c of (n.children ?? []) as Element[]) {
      if (c.attribs) yield c;
      yield* all(c);
    }
  })(d)) if (el.attribs.style) uses(el.attribs.style, used);
  const queue = [...used];
  while (queue.length) for (const v of definitions.get(queue.pop()!) ?? []) if (!used.has(v)) (used.add(v), queue.push(v));
  root.walkDecls((decl) => {
    if (decl.prop.startsWith('--') && !used.has(decl.prop) && decl.parent?.type === 'rule') decl.remove();
  });
  root.walkAtRules((at) => {
    if (at.name === 'font-face') {
      let family = '';
      at.walkDecls('font-family', (d) => void (family = d.value.replace(/^["']|["']$/g, '').toLowerCase()));
      if (![...fonts].some((f) => f.includes(family))) at.remove();
    } else if (at.name === 'keyframes' && !animations.has(at.params)) at.remove();
  });
  // what removing left empty
  let emptied = true;
  while (emptied) {
    emptied = false;
    root.walk((node) => {
      if ((node.type === 'rule' || (node.type === 'atrule' && (node as AtRule).nodes)) && !(node as Container).nodes?.length) {
        node.remove();
        emptied = true;
      }
    });
  }
  return root.toString();
}
