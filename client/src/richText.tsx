import katex from 'katex';
import type { ReactNode } from 'react';
import type { RegisteredMember } from './api';
import { navigate } from './route';

export type TokenFilter = { kind: 'member'; value: string; email?: string } | { kind: 'tag'; value: string };

/** Unambiguous mention token inserted by pickers and menus. */
export const formatMention = (member: Pick<RegisteredMember, 'name' | 'email'>) => `@${member.name} (${member.email})`;

// ---------- editor blocks -> markdown text (what a comment stores) ----------

type Inline = {
  type?: string;
  text?: string;
  href?: string;
  content?: Inline[];
  styles?: Record<string, unknown>;
  props?: { source?: string; url?: string; name?: string; checked?: boolean };
};
type Block = { type: string; props?: Record<string, unknown>; content?: unknown; children?: Block[] };

const cellText = (cell: unknown): string => {
  const content = Array.isArray(cell) ? cell : (cell as { content?: unknown } | null)?.content;
  return inlineMarkdown(content).replace(/\|/g, '\\|').replace(/\n/g, ' ');
};

/** A table block as a markdown table (the first row is the header). */
function tableMarkdown(content: unknown): string[] {
  let rows = ((content as { rows?: { cells?: unknown[] }[] } | null)?.rows ?? []).map((row) => (row.cells ?? []).map(cellText));
  // A new table starts 3 columns wide: leave out empty columns and rows at the end.
  while (rows.length > 1 && rows[rows.length - 1]!.every((c) => !c.trim())) rows = rows.slice(0, -1);
  let width = Math.max(0, ...rows.map((r) => r.length));
  while (width > 1 && rows.every((r) => !(r[width - 1] ?? '').trim())) width--;
  if (!rows.length || !rows.some((r) => r.some((c) => c.trim()))) return [];
  const line = (r: string[]) => `| ${Array.from({ length: width }, (_, i) => r[i] ?? '').join(' | ')} |`;
  return [line(rows[0]!), `| ${Array.from({ length: width }, () => '---').join(' | ')} |`, ...rows.slice(1).map(line)];
}

function inlineMarkdown(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return (content as Inline[]).map((item) => {
    if (item.type === 'link') {
      // An automatic link swallows the punctuation that follows the address: keep it outside.
      const label = inlineMarkdown(item.content);
      const tail = /[.,;:!?]+$/.exec(label)?.[0] ?? '';
      const href = (item.href ?? '').replace(/[.,;:!?]+$/, tail && (item.href ?? '').endsWith(tail) ? '' : '$&');
      return `[${tail ? label.slice(0, -tail.length) : label}](${href})${tail}`;
    }
    if (item.type === 'latex-inline') return item.props?.source ? `$${item.props.source}$` : '';
    if (item.type === 'inline-image') return item.props?.url ? `![${(item.props.name || 'image').replace(/[\]\n]/g, ' ')}](${item.props.url})` : '';
    if (item.type === 'inline-checkbox') return item.props?.checked ? '[x]' : '[ ]';
    let text = item.text ?? '';
    if (!text.trim()) return text;
    const lead = /^\s*/.exec(text)![0];
    const trail = /\s*$/.exec(text)![0];
    let core = text.trim();
    const s = item.styles ?? {};
    if (s.code) core = `\`${core}\``;
    if (s.bold) core = `**${core}**`;
    if (s.italic) core = `*${core}*`;
    if (s.strike) core = `~~${core}~~`;
    return lead + core + trail;
  }).join('');
}

const blockQuoteMarkdown = (text: string): string =>
  text
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n');

const LIST_TYPES = new Set(['bulletListItem', 'toggleListItem', 'numberedListItem', 'checkListItem']);

/** The comment & page editor's content as Markdown, keeping headings, tables, dividers, code, lists, bookmarks and LaTeX. */
export function blocksToMarkdown(blocks: Block[]): string {
  const chunks: { text: string; isList: boolean }[] = [];
  const walk = (list: Block[], depth: number) => {
    let number = 0;
    for (const block of list) {
      if (block.type === 'columnList' || block.type === 'column') {
        if (block.children?.length) walk(block.children, depth);
        continue;
      }
      const pad = '  '.repeat(depth);
      const text = inlineMarkdown(block.content);
      number = block.type === 'numberedListItem' ? number + 1 : 0;
      if (block.type === 'heading') {
        chunks.push({ text: `${'#'.repeat(Math.min(6, Number(block.props?.level ?? 1)))} ${text}`, isList: false });
      } else if (block.type === 'bulletListItem' || block.type === 'toggleListItem') {
        chunks.push({ text: `${pad}- ${text}`, isList: true });
      } else if (block.type === 'numberedListItem') {
        chunks.push({ text: `${pad}${number}. ${text}`, isList: true });
      } else if (block.type === 'checkListItem') {
        chunks.push({ text: `${pad}- [${block.props?.checked ? 'x' : ' '}] ${text}`, isList: true });
      } else if (block.type === 'quote') {
        chunks.push({ text: blockQuoteMarkdown(text), isList: false });
      } else if (block.type === 'divider') {
        chunks.push({ text: '---', isList: false });
      } else if (block.type === 'codeBlock') {
        const lang = String(block.props?.language ?? '').replace(/[^\w+#-]/g, '');
        chunks.push({ text: [`\`\`\`${lang}`, text, '```'].join('\n'), isList: false });
      } else if (block.type === 'table') {
        const tableLines = tableMarkdown(block.content);
        if (tableLines.length) chunks.push({ text: tableLines.join('\n'), isList: false });
      } else if (block.type === 'image') {
        const url = String(block.props?.url ?? '');
        if (url) chunks.push({ text: `![${String(block.props?.caption || block.props?.name || '').replace(/[\]\n]/g, ' ')}](${url})`, isList: false });
      } else if (['video', 'audio', 'file', 'pdf', 'html'].includes(block.type)) {
        const url = String(block.props?.url ?? '');
        if (url) chunks.push({ text: `[${String(block.props?.name || block.props?.caption || url).replace(/[\]\n]/g, ' ')}](${url})`, isList: false });
      } else if (block.type === 'bookmark') {
        const url = String(block.props?.url ?? '').trim();
        const title = String(block.props?.title ?? url).replace(/[\]\n]/g, ' ').trim();
        const note = String(block.props?.note ?? '').trim();
        const kws = String(block.props?.keywords ?? '')
          .split(/[,\s]+/)
          .map((k) => k.replace(/^#+/, '').trim())
          .filter(Boolean)
          .map((k) => `#${k}`)
          .join(' ');
        const lines: string[] = [];
        if (url) lines.push(`> [${title || url}](${url})`);
        else if (title) lines.push(`> ${title}`);
        if (note) lines.push(blockQuoteMarkdown(note));
        if (kws) lines.push(`> ${kws}`);
        if (lines.length) chunks.push({ text: lines.join('\n'), isList: false });
      } else if (block.type === 'latex') {
        if (block.props?.source) chunks.push({ text: ['$$', String(block.props.source), '$$'].join('\n'), isList: false });
      } else if (text || block.children?.length) {
        if (text) chunks.push({ text, isList: false });
      }
      if (block.children?.length) walk(block.children, LIST_TYPES.has(block.type) ? depth + 1 : depth);
    }
  };
  walk(blocks, 0);
  if (!chunks.length) return '';
  let result = chunks[0]!.text;
  for (let idx = 1; idx < chunks.length; idx++) {
    const prev = chunks[idx - 1]!;
    const cur = chunks[idx]!;
    result += (prev.isList && cur.isList ? '\n' : '\n\n') + cur.text;
  }
  return result.replace(/\n{3,}/g, '\n\n').trim();
}

// ---------- markdown text -> React ----------

const escapeRe = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Resolves which member ids are @mentioned in text, matching @Name (email) or @email before plain @Name. */
export function findMentionedMemberIds(text: string, members: Pick<RegisteredMember, 'id' | 'name' | 'email'>[]): string[] {
  const ids = new Set<string>();
  let rest = text;
  for (const m of members) {
    if (!m.name || !m.email) continue;
    const exact = new RegExp(`@${escapeRe(m.name)}\\s+\\(${escapeRe(m.email)}\\)`, 'giu');
    const byEmail = new RegExp(`@${escapeRe(m.email)}(?![\\p{L}\\p{N}._-])`, 'giu');
    if (exact.test(rest) || byEmail.test(rest)) {
      ids.add(m.id);
      rest = rest.replace(exact, ' ').replace(byEmail, ' ');
    }
  }
  for (const m of members) {
    if (!m.name) continue;
    if (new RegExp(`@${escapeRe(m.name)}(?![\\p{L}\\p{N}_])`, 'iu').test(rest)) ids.add(m.id);
  }
  return [...ids];
}

/** Does the comment mention this member or use this #tag? */
export function matchesToken(comment: { body: string; author_name: string }, token: TokenFilter, members: RegisteredMember[] = []): boolean {
  const body = comment.body;
  if (token.kind === 'member') {
    if (token.email) {
      const target = members.find((m) => m.email.toLocaleLowerCase() === token.email!.toLocaleLowerCase());
      if (target) {
        return findMentionedMemberIds(body, members).includes(target.id)
          || (!members.some((m) => m.id !== target.id && m.name.toLocaleLowerCase() === target.name.toLocaleLowerCase())
            && comment.author_name.toLocaleLowerCase() === target.name.toLocaleLowerCase());
      }
      if (new RegExp(`@${escapeRe(token.value)}\\s+\\(${escapeRe(token.email)}\\)`, 'iu').test(body)) return true;
    }
    return new RegExp(`@${escapeRe(token.value)}(?![\\p{L}\\p{N}_])`, 'iu').test(body)
      || comment.author_name.toLocaleLowerCase() === token.value.toLocaleLowerCase();
  }
  return new RegExp(`#${escapeRe(token.value)}(?![\\p{L}\\p{N}_-])`, 'iu').test(body);
}

interface Ctx {
  /** Inside a link's text: no further links. */
  noLinks?: boolean;
  members: RegisteredMember[];
  onToken: (token: TokenFilter) => void;
  active: TokenFilter | null;
}

function math(source: string, display: boolean, key: number) {
  let html = '';
  try {
    html = katex.renderToString(source, { displayMode: display, throwOnError: false, maxExpand: 1000, maxSize: 500 });
  } catch {
    return <code key={key}>{source}</code>;
  }
  return display
    ? <div key={key} className="comment-math" dangerouslySetInnerHTML={{ __html: html }} />
    : <span key={key} dangerouslySetInnerHTML={{ __html: html }} />;
}

function Img({ alt, src }: { alt: string; src: string }) {
  let url: URL | null = null;
  try {
    url = new URL(src, window.location.origin);
  } catch {
    /* not a URL */
  }
  // https pictures or this site's own files only (no plain http, which browsers block on https pages).
  if (!url || !(url.protocol === 'https:' || url.origin === window.location.origin)) return <>{alt}</>;
  return <a href={url.href} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()}><img className="comment-img" src={url.href} alt={alt} loading="lazy" /></a>;
}

function Link({ href, children }: { href: string; children: ReactNode }) {
  let url: URL | null = null;
  try {
    url = new URL(href, window.location.origin);
  } catch {
    /* not a URL */
  }
  if (!url || !/^(https?:|mailto:)$/.test(url.protocol)) return <>{children}</>;
  const internal = url.origin === window.location.origin;
  return (
    <a
      className="comment-link"
      href={url.href}
      {...(internal ? {} : { target: '_blank', rel: 'noopener noreferrer nofollow' })}
      onClick={(e) => {
        e.stopPropagation();
        // A link to a page or comment of this app opens in place.
        if (internal && !e.ctrlKey && !e.metaKey && !e.shiftKey && e.button === 0) {
          e.preventDefault();
          const comment = url!.searchParams.get('comment');
          // A link to a comment on this very page: open it in place (navigating to the same address does nothing).
          if (comment && url!.pathname === window.location.pathname) window.dispatchEvent(new CustomEvent('cloud-doc-goto-comment', { detail: comment }));
          else navigate(url!.pathname + url!.search);
        }
      }}
    >{children}</a>
  );
}

function inline(text: string, ctx: Ctx, base = 0): ReactNode[] {
  const uniqueMembers = [...ctx.members].sort((a, b) => b.name.length - a.name.length || b.email.length - a.email.length);
  const memberPatterns: string[] = [];
  for (const m of uniqueMembers) {
    if (m.name && m.email) memberPatterns.push(`@${escapeRe(m.name)}\\s+\\(${escapeRe(m.email)}\\)`);
  }
  for (const m of uniqueMembers) {
    if (m.email) memberPatterns.push(`@${escapeRe(m.email)}(?![\\p{L}\\p{N}._-])`);
  }
  for (const m of uniqueMembers) {
    if (m.name) memberPatterns.push(`@${escapeRe(m.name)}(?![\\p{L}\\p{N}_])`);
  }
  const parts = [
    '`([^`\\n]+)`',                                   // 1 code
    '\\\\\\(([^\\n]*?\\S)\\s*\\\\\\)',                // 2 \( ... \) inline math
    '\\$(?!\\s)([^$\\n]*?[^\\s$])\\$(?!\\d)',          // 3 inline math
    // No lookbehind anywhere in this file: Safari only has it from iOS 16.4, and a regex it can't read stops the whole
    // page's code from loading. "Doesn't end in a space" is written into the pattern instead (`.*?\\S`), and the
    // "not right after a word character" check for italics is done in the loop below.
    '(?:\\*\\*(?!\\s)(.*?\\S)\\*\\*|__(?!\\s)(.*?\\S)__)', // 4 **bold** or 5 __bold__
    '~~(?!\\s)(.*?\\S)~~',                           // 6 strike
    '(?:\\*(?![\\s*])(.*?[^\\s*])\\*(?![\\w*])|_(?![\\s_])(.*?[^\\s_])_(?![\\w_]))', // 7 *italic* or 8 _italic_
    '\\[([^\\]\\n]+)\\]\\(([^)\\s]+)\\)',              // 9 text, 10 url
    '(https?:\\/\\/[^\\s<>]*[^\\s<>.,;:!?)\\]\'"])',   // 11 bare url
    memberPatterns.length ? `(${memberPatterns.join('|')})` : '((?!))', // 12 member
    '(#[\\p{L}\\p{N}_-]+)',                           // 13 tag
    '!\\[([^\\]\\n]*)\\]\\(([^)\\s]+)\\)',               // 14 alt, 15 url
  ];
  const re = new RegExp(parts.join('|'), 'giu');
  const out: ReactNode[] = [];
  let last = 0;
  let k = base;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    // Advance by a full code point if an empty match ever occurs so /u doesn't snap lastIndex back inside a surrogate pair.
    if (m[0] === '') {
      const cp = text.codePointAt(re.lastIndex);
      re.lastIndex += cp !== undefined && cp > 0xffff ? 2 : 1;
      continue;
    }
    // an italic * or _ right after a word character is treated as literal text
    if ((m[7] !== undefined || m[8] !== undefined) && m.index > 0 && /[\w*_]/.test(text[m.index - 1]!)) {
      re.lastIndex = m.index + 1;
      continue;
    }
    if (m.index! > last) out.push(text.slice(last, m.index));
    last = m.index! + m[0].length;
    const key = k++;
    if (m[1] !== undefined) out.push(<code key={key} className="comment-code">{m[1]}</code>);
    else if (m[2] !== undefined) out.push(math(m[2].trim(), false, key));
    else if (m[3] !== undefined) out.push(math(m[3], false, key));
    else if (m[14] !== undefined) out.push(<Img key={key} alt={m[14]} src={m[15]!} />);
    else if (m[4] !== undefined) out.push(<strong key={key}>{inline(m[4], ctx, key * 100)}</strong>);
    else if (m[5] !== undefined) out.push(<strong key={key}>{inline(m[5], ctx, key * 100)}</strong>);
    else if (m[6] !== undefined) out.push(<s key={key}>{inline(m[6], ctx, key * 100)}</s>);
    else if (m[7] !== undefined) out.push(<em key={key}>{inline(m[7], ctx, key * 100)}</em>);
    else if (m[8] !== undefined) out.push(<em key={key}>{inline(m[8], ctx, key * 100)}</em>);
    else if (m[9] !== undefined) out.push(<Link key={key} href={m[10]!}>{inline(m[9], { ...ctx, noLinks: true }, key * 100)}</Link>);
    else if (m[11] !== undefined) out.push(ctx.noLinks ? m[11] : <Link key={key} href={m[11]}>{m[11]}</Link>);
    else if (m[12]) {
      const ids = findMentionedMemberIds(m[12], ctx.members);
      const matched = ids.length === 1 ? ctx.members.find((x) => x.id === ids[0]) : undefined;
      const token: TokenFilter = matched
        ? { kind: 'member', value: matched.name, email: matched.email }
        : { kind: 'member', value: m[12].slice(1) };
      out.push(tokenButton(key, m[12], token, ctx));
    } else if (m[13]) out.push(tokenButton(key, m[13], { kind: 'tag', value: m[13].slice(1) }, ctx));
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function tokenButton(key: number, label: string, token: TokenFilter, ctx: Ctx) {
  const on = ctx.active?.kind === token.kind
    && ctx.active.value.toLocaleLowerCase() === token.value.toLocaleLowerCase()
    && (token.kind !== 'member' || (ctx.active as Extract<TokenFilter, { kind: 'member' }>).email?.toLocaleLowerCase() === token.email?.toLocaleLowerCase());
  return (
    <span
      key={key}
      role="button"
      tabIndex={0}
      className={`comment-token comment-token-${token.kind}${on ? ' is-on' : ''}`}
      title={token.kind === 'member' ? `Show comments with ${label}` : `Show comments tagged ${label}`}
      onClick={(e) => { e.stopPropagation(); ctx.onToken(token); }}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); ctx.onToken(token); } }}
    >{label}</span>
  );
}

/** A comment's text as formatted content: markdown, links (also bare URLs), LaTeX, @members and #keywords. */
export function RichText({ text, members, onToken, active }: { text: string } & Ctx) {
  const ctx: Ctx = { members, onToken, active };
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const out: ReactNode[] = [];
  let i = 0;
  let key = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (/^```/.test(line)) {
      const code: string[] = [];
      for (i++; i < lines.length && !/^```/.test(lines[i]!); i++) code.push(lines[i]!);
      i++;
      out.push(<pre key={key++} className="comment-pre"><code>{code.join('\n')}</code></pre>);
    } else if (/^\$\$\s*$/.test(line) || /^\$\$[^$]+\$\$$/.test(line.trim())) {
      const single = /^\$\$([^$]+)\$\$$/.exec(line.trim());
      if (single) {
        i++;
        out.push(math(single[1]!.trim(), true, key++));
      } else {
        const src: string[] = [];
        for (i++; i < lines.length && !/^\$\$\s*$/.test(lines[i]!); i++) src.push(lines[i]!);
        i++;
        out.push(math(src.join('\n'), true, key++));
      }
    } else if (/^\\\[\s*$/.test(line.trim()) || /^\\\[.+\\\]$/.test(line.trim())) {
      const single = /^\\\[(.+)\\\]$/.exec(line.trim());
      if (single) {
        i++;
        out.push(math(single[1]!.trim(), true, key++));
      } else {
        const src: string[] = [];
        for (i++; i < lines.length && !/^\\\]\s*$/.test(lines[i]!.trim()); i++) src.push(lines[i]!);
        i++;
        out.push(math(src.join('\n'), true, key++));
      }
    } else if (line.includes('|') && i + 1 < lines.length && lines[i + 1]!.includes('|') && /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/.test(lines[i + 1]!)) {
      // cells are split at every | that has no backslash in front of it
      const split = (row: string) => {
        const body = row.trim().replace(/^\|/, '').replace(/\|$/, '');
        const cells: string[] = [];
        let from = 0;
        for (let at = 0; at < body.length; at++) {
          if (body[at] === '|' && body[at - 1] !== '\\') {
            cells.push(body.slice(from, at));
            from = at + 1;
          }
        }
        cells.push(body.slice(from));
        return cells.map((c) => c.trim().replace(/\\\|/g, '|'));
      };
      const head = split(line);
      const align = split(lines[i + 1]!).map((c) => (/^:-+:$/.test(c) ? 'center' : /-:$/.test(c) ? 'right' : 'left') as 'left' | 'center' | 'right');
      const rows: string[][] = [];
      for (i += 2; i < lines.length && lines[i]!.trim() !== '' && lines[i]!.includes('|'); i++) rows.push(split(lines[i]!));
      out.push(
        <div key={key++} className="comment-table-wrap">
          <table className="comment-table">
            <thead><tr>{head.map((c, n) => <th key={n} style={{ textAlign: align[n] }}>{inline(c, ctx, n * 1000)}</th>)}</tr></thead>
            <tbody>{rows.map((r, ri) => <tr key={ri}>{head.map((_, n) => <td key={n} style={{ textAlign: align[n] }}>{inline(r[n] ?? '', ctx, (ri * 50 + n) * 1000)}</td>)}</tr>)}</tbody>
          </table>
        </div>,
      );
    } else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push(<hr key={key++} className="comment-hr" />);
      i++;
    } else if (/^\s*([-*+]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const items: ReactNode[] = [];
      for (; i < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[i]!); i++) {
        const raw = lines[i]!;
        const depth = Math.floor(/^\s*/.exec(raw)![0].length / 2);
        const body = raw.replace(/^\s*([-*+]|\d+\.)\s+/, '');
        const task = /^\[([ xX])\]\s+(.*)$/.exec(body);
        items.push(
          <li key={items.length} style={depth ? { marginLeft: depth * 16 } : undefined} className={task ? 'comment-task' : undefined}>
            {task && <input type="checkbox" checked={task[1] !== ' '} readOnly tabIndex={-1} aria-label="task" />}
            {inline(task ? task[2]! : body, ctx, items.length * 1000)}
          </li>,
        );
      }
      out.push(ordered ? <ol key={key++} className="comment-list">{items}</ol> : <ul key={key++} className="comment-list">{items}</ul>);
    } else if (/^>\s?/.test(line)) {
      const quote: string[] = [];
      for (; i < lines.length && /^>\s?/.test(lines[i]!); i++) quote.push(lines[i]!.replace(/^>\s?/, ''));
      out.push(<blockquote key={key++} className="comment-quote">{inline(quote.join('\n'), ctx)}</blockquote>);
    } else if (/^#{1,6}\s+\S/.test(line)) {
      const hm = /^(#{1,6})\s+(.+)$/.exec(line)!;
      const lvl = hm[1]!.length;
      out.push(
        <div key={key++} className="comment-heading" style={lvl === 1 ? { fontSize: '1.25em' } : lvl === 2 ? { fontSize: '1.12em' } : lvl >= 4 ? { fontSize: '0.96em' } : undefined}>
          {inline(hm[2]!, ctx)}
        </div>
      );
      i++;
    } else if (!line.trim()) {
      i++;
    } else {
      out.push(<p key={key++} className="comment-p">{inline(line, ctx)}</p>);
      i++;
    }
  }
  return <div className="comment-rich">{out}</div>;
}
