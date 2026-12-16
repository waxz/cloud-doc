export interface MathTokensResult {
  text: string;
  blockMath: string[];
  inlineMath: string[];
}

const FENCE_RE = /^(\s*)(`{3,}|~{3,})/;

function isLikelyInlineLatex(expr: string): boolean {
  const s = expr.trim();
  if (!s) return false;
  // Skip plain money strings such as $10, $1,200.50
  if (/^\d+(?:,\d{3})*(?:\.\d+)?$/.test(s)) return false;
  return true;
}

/**
 * Extracts `\( ... \)` and `$ ... $` inline math from a single line outside inline code spans,
 * replacing matches with inert `CDMATHINL{i}TOKEN` placeholders (safe across CommonMark parsers).
 */
export function tokenizeInlineMathInLine(line: string, inlineMath: string[]): string {
  let out = '';
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    // Preserve inline code spans verbatim (`...` or ``...``)
    if (ch === '`') {
      let tickLen = 1;
      while (i + tickLen < line.length && line[i + tickLen] === '`') tickLen++;
      const fence = '`'.repeat(tickLen);
      const close = line.indexOf(fence, i + tickLen);
      if (close >= 0) {
        out += line.slice(i, close + tickLen);
        i = close + tickLen;
        continue;
      }
      out += fence;
      i += tickLen;
      continue;
    }

    // \( ... \) inline LaTeX (common in Google AI Mode / Gemini / MathJax)
    if (ch === '\\' && line[i + 1] === '(') {
      let end = i + 2;
      let found = -1;
      while (end < line.length) {
        if (line[end] === '\\' && line[end + 1] === ')' && (end === 0 || line[end - 1] !== '\\')) {
          found = end;
          break;
        }
        end++;
      }
      if (found >= 0) {
        const expr = line.slice(i + 2, found).trim();
        if (expr) {
          const id = inlineMath.length;
          inlineMath.push(expr);
          out += `CDMATHINL${id}TOKEN`;
          i = found + 2;
          continue;
        }
      }
    }

    // $ ... $ inline LaTeX (skipping escaped \$ and $$ display markers)
    if (ch === '$' && (i === 0 || line[i - 1] !== '\\') && line[i + 1] !== '$') {
      const next = line[i + 1];
      if (next && !/\s/.test(next)) {
        let j = i + 1;
        let found = -1;
        while (j < line.length) {
          if (line[j] === '\\') {
            j += 2;
            continue;
          }
          if (line[j] === '`') break;
          if (line[j] === '$') {
            const prev = line[j - 1]!;
            const after = line[j + 1];
            if (!/\s/.test(prev) && after !== '$' && (!after || !/\d/.test(after))) {
              found = j;
              break;
            }
          }
          j++;
        }
        if (found > i + 1) {
          const expr = line.slice(i + 1, found).trim();
          if (isLikelyInlineLatex(expr)) {
            const id = inlineMath.length;
            inlineMath.push(expr);
            out += `CDMATHINL${id}TOKEN`;
            i = found + 1;
            continue;
          }
        }
      }
    }

    out += ch;
    i++;
  }
  return out;
}

/**
 * Replaces display math (`$$...$$`, `\[...\]`) and inline math (`$...$`, `\(...\)`)
 * outside fenced/inline code with inert tokens before Markdown/HTML parsing.
 */
export function tokenizeMarkdownMath(raw: string): MathTokensResult {
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  const blockMath: string[] = [];
  const inlineMath: string[] = [];
  let fenceChar = '';
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (fenceChar) {
      out.push(line);
      const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }

    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      fenceChar = fenceMatch[2]![0]!;
      fenceLen = fenceMatch[2]!.length;
      out.push(line);
      continue;
    }

    // Standalone single-line display math: $$ ... $$ or \[ ... \]
    const singleDollar = /^\$\$(.+?)\$\$$/.exec(trimmed);
    if (singleDollar && singleDollar[1]!.trim()) {
      const id = blockMath.length;
      blockMath.push(singleDollar[1]!.trim());
      out.push('', `CDMATHBLK${id}TOKEN`, '');
      continue;
    }
    const singleBracket = /^\\\[(.+?)\\\]$/.exec(trimmed);
    if (singleBracket && singleBracket[1]!.trim()) {
      const id = blockMath.length;
      blockMath.push(singleBracket[1]!.trim());
      out.push('', `CDMATHBLK${id}TOKEN`, '');
      continue;
    }

    // Multi-line $$ ... $$ block
    if (/^\$\$/.test(trimmed)) {
      const firstRest = trimmed.slice(2);
      const buf: string[] = firstRest ? [firstRest] : [];
      let closed = false;
      let j = i + 1;
      for (; j < lines.length; j++) {
        const curTrim = lines[j]!.trim();
        if (curTrim.endsWith('$$')) {
          const before = curTrim.slice(0, -2).trim();
          if (before) buf.push(before);
          closed = true;
          break;
        }
        buf.push(lines[j]!);
      }
      if (closed) {
        const expr = buf.join('\n').trim();
        if (expr) {
          const id = blockMath.length;
          blockMath.push(expr);
          out.push('', `CDMATHBLK${id}TOKEN`, '');
          i = j;
          continue;
        }
      }
    }

    // Multi-line \[ ... \] block
    if (/^\\\[/.test(trimmed)) {
      const firstRest = trimmed.slice(2);
      const buf: string[] = firstRest ? [firstRest] : [];
      let closed = false;
      let j = i + 1;
      for (; j < lines.length; j++) {
        const curTrim = lines[j]!.trim();
        if (curTrim.endsWith('\\]')) {
          const before = curTrim.slice(0, -2).trim();
          if (before) buf.push(before);
          closed = true;
          break;
        }
        buf.push(lines[j]!);
      }
      if (closed) {
        const expr = buf.join('\n').trim();
        if (expr) {
          const id = blockMath.length;
          blockMath.push(expr);
          out.push('', `CDMATHBLK${id}TOKEN`, '');
          i = j;
          continue;
        }
      }
    }

    // Also allow mid-line display math $$...$$ or \[...\] cleanly
    let processed = line.replace(/\$\$([^$]+?)\$\$/g, (_full, inner: string) => {
      const id = inlineMath.length;
      inlineMath.push(inner.trim());
      return `CDMATHINL${id}TOKEN`;
    });
    processed = processed.replace(/\\\[([^\]]+?)\\\]/g, (_full, inner: string) => {
      const id = inlineMath.length;
      inlineMath.push(inner.trim());
      return `CDMATHINL${id}TOKEN`;
    });

    out.push(tokenizeInlineMathInLine(processed, inlineMath));
  }

  return { text: out.join('\n'), blockMath, inlineMath };
}

const INLINE_TOKEN_SPLIT_RE = /(CDMATH(?:BLK|INL)\d+TOKEN)/g;
const EXACT_BLOCK_TOKEN_RE = /^CDMATHBLK(\d+)TOKEN$/;
const EXACT_ANY_TOKEN_RE = /^CDMATH(BLK|INL)(\d+)TOKEN$/;

function inlineTextOnly(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((item: { type?: string; text?: string; content?: unknown }) => {
      if (item?.type === 'text') return item.text ?? '';
      if (item?.type === 'link') return inlineTextOnly(item.content);
      return '';
    })
    .join('');
}

function hydrateInlineContent(content: unknown, blockMath: string[], inlineMath: string[]): unknown {
  if (!Array.isArray(content)) return content;
  const out: unknown[] = [];
  for (const item of content as { type?: string; text?: string; styles?: Record<string, unknown>; content?: unknown; [k: string]: unknown }[]) {
    if (item?.type === 'link') {
      out.push({ ...item, content: hydrateInlineContent(item.content, blockMath, inlineMath) });
      continue;
    }
    if (item?.type !== 'text' || typeof item.text !== 'string' || !item.text.includes('CDMATH')) {
      out.push(item);
      continue;
    }
    const parts = item.text.split(INLINE_TOKEN_SPLIT_RE);
    for (const part of parts) {
      if (!part) continue;
      const m = EXACT_ANY_TOKEN_RE.exec(part);
      if (m) {
        const idx = Number(m[2]);
        const src = m[1] === 'BLK' ? blockMath[idx] : inlineMath[idx];
        if (src !== undefined) {
          out.push({ type: 'latex-inline', props: { source: src } });
          continue;
        }
      }
      out.push({ ...item, text: part });
    }
  }
  return out;
}

/** Walks parsed BlockNote blocks and replaces math tokens with `latex` blocks and `latex-inline` spans. */
export function hydrateBlocksWithMath(blocks: any[], blockMath: string[], inlineMath: string[]): any[] {
  if (!blockMath.length && !inlineMath.length) return blocks;
  const walk = (list: any[]): any[] =>
    list.map((block) => {
      const nextChildren = Array.isArray(block.children) && block.children.length ? walk(block.children) : block.children;
      if (block.type === 'codeBlock') return block;

      // Exact block math paragraph becomes a first-class display LaTeX block
      if (block.type === 'paragraph' && Array.isArray(block.content)) {
        const rawText = inlineTextOnly(block.content).trim();
        const bm = EXACT_BLOCK_TOKEN_RE.exec(rawText);
        if (bm && blockMath[Number(bm[1])] !== undefined) {
          return {
            type: 'latex',
            props: { source: blockMath[Number(bm[1])]! },
            ...(nextChildren?.length ? { children: nextChildren } : {}),
          };
        }
      }

      // Hydrate table cells cleanly
      if (block.type === 'table' && block.content?.rows) {
        const nextRows = block.content.rows.map((row: { cells?: unknown[] }) => ({
          ...row,
          cells: (row.cells ?? []).map((cell: any) =>
            Array.isArray(cell)
              ? hydrateInlineContent(cell, blockMath, inlineMath)
              : cell?.content
                ? { ...cell, content: hydrateInlineContent(cell.content, blockMath, inlineMath) }
                : cell
          ),
        }));
        return { ...block, content: { ...block.content, rows: nextRows }, children: nextChildren };
      }

      if (Array.isArray(block.content)) {
        return {
          ...block,
          content: hydrateInlineContent(block.content, blockMath, inlineMath),
          children: nextChildren,
        };
      }
      return nextChildren !== block.children ? { ...block, children: nextChildren } : block;
    });
  return walk(blocks);
}

/** Parses Markdown (including Google AI Mode / LaTeX `$$...$$`, `\[...\]`, `$...$`, `\(...\)`) into BlockNote blocks. */
export async function parseMarkdownWithLatex(
  editor: { tryParseMarkdownToBlocks(md: string): Promise<any[]> },
  markdown: string
): Promise<any[]> {
  const { text, blockMath, inlineMath } = tokenizeMarkdownMath(markdown);
  const parsed = await editor.tryParseMarkdownToBlocks(text);
  return hydrateBlocksWithMath(parsed, blockMath, inlineMath);
}

/** Normalizes KaTeX / MathJax / raw LaTeX delimiters inside HTML clipboard strings and parses into BlockNote blocks. */
export async function parseHtmlWithMath(
  editor: { tryParseHTMLToBlocks(html: string): Promise<any[]> },
  html: string
): Promise<any[]> {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const blockMath: string[] = [];
  const inlineMath: string[] = [];

  const extractTex = (el: Element): string => {
    const ann = el.querySelector('annotation[encoding="application/x-tex"], annotation[encoding*="tex" i]');
    if (ann?.textContent?.trim()) return ann.textContent.trim();
    const attrTex = el.getAttribute('data-math') || el.getAttribute('data-tex') || el.getAttribute('aria-label') || '';
    if (attrTex.trim()) return attrTex.trim();
    const script = el.querySelector('script[type*="math/tex" i]');
    if (script?.textContent?.trim()) return script.textContent.trim();
    return '';
  };

  // Replace display math elements before inline ones
  for (const el of [...doc.querySelectorAll('.katex-display, mjx-container[display="true"], math[display="block"], [data-math][data-display="true"]')]) {
    const tex = extractTex(el);
    if (!tex) continue;
    const id = blockMath.length;
    blockMath.push(tex);
    const p = doc.createElement('p');
    p.textContent = `CDMATHBLK${id}TOKEN`;
    el.replaceWith(p);
  }

  for (const el of [...doc.querySelectorAll('.katex, mjx-container, math, [data-math], [data-tex]')]) {
    if (!el.isConnected) continue;
    const tex = extractTex(el);
    if (!tex) continue;
    const isBlock = el.tagName === 'DIV' || el.parentElement?.childNodes.length === 1 && el.parentElement.tagName === 'P';
    if (isBlock) {
      const id = blockMath.length;
      blockMath.push(tex);
      el.replaceWith(doc.createTextNode(`CDMATHBLK${id}TOKEN`));
    } else {
      const id = inlineMath.length;
      inlineMath.push(tex);
      el.replaceWith(doc.createTextNode(`CDMATHINL${id}TOKEN`));
    }
  }

  // Also convert any literal $$...$$ / \[...\] / \(...\) / $...$ inside HTML text nodes (outside code/pre)
  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const textNodes: Text[] = [];
  let n: Node | null;
  while ((n = walker.nextNode())) {
    const parent = (n as Text).parentElement;
    if (!parent || parent.closest('code, pre, script, style')) continue;
    if (n.nodeValue && /(?:\$|\\\(|\\\[)/.test(n.nodeValue)) textNodes.push(n as Text);
  }
  for (const tn of textNodes) {
    const raw = tn.nodeValue ?? '';
    const { text, blockMath: bm, inlineMath: im } = tokenizeMarkdownMath(raw);
    if (bm.length || im.length) {
      let remapped = text.replace(/CDMATHBLK(\d+)TOKEN/g, (_w, idxStr: string) => {
        const nextId = blockMath.length;
        blockMath.push(bm[Number(idxStr)]!);
        return `CDMATHBLK${nextId}TOKEN`;
      });
      remapped = remapped.replace(/CDMATHINL(\d+)TOKEN/g, (_w, idxStr: string) => {
        const nextId = inlineMath.length;
        inlineMath.push(im[Number(idxStr)]!);
        return `CDMATHINL${nextId}TOKEN`;
      });
      tn.nodeValue = remapped.trim() ? remapped : raw;
    }
  }

  const parsed = await editor.tryParseHTMLToBlocks(doc.body.innerHTML);
  return hydrateBlocksWithMath(parsed, blockMath, inlineMath);
}

/** Detects if plain text looks like Markdown structure and/or LaTeX math (e.g. Google AI Mode copy). */
export function looksLikeMarkdownOrLatex(plain: string): boolean {
  const s = plain.trim();
  if (!s) return false;
  if (/^\s*```/m.test(s)) return true;
  if (/^\s*#{1,6}\s+\S/m.test(s)) return true;
  if (/^\s*>\s+\S/m.test(s)) return true;
  if (/[^\n]*\|[^\n]*\n\s*\|?\s*:?-{1,}:?\s*\|/m.test(s)) return true;
  if (/(?:\*\*[^*\n]+\*\*|\[[^\]\n]+\]\(https?:\/\/[^\s)]+\))/.test(s)) return true;
  if (/^\s*(?:[-*+]|\d+\.)\s+\S.*\n\s*(?:[-*+]|\d+\.)\s+\S/m.test(s)) return true;
  if (/\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)/.test(s)) return true;
  const check = tokenizeMarkdownMath(s);
  return check.blockMath.length > 0 || check.inlineMath.length > 0;
}

/** Returns true if HTML contains actual rich formatting beyond Chromium's trivial span/div clipboard wrapper. */
export function hasRichSemanticHtml(html: string): boolean {
  return /<(?:h[1-6]|strong|b|em|i|u|s|del|ul|ol|li|table|blockquote|pre|code|a|img|math|mjx-container|annotation)\b|class=["'][^"']*\bkatex\b/i.test(html);
}

/** Converts KaTeX/HTML clipboard content into clean Markdown + LaTeX for pasting into Markdown mode. */
export async function clipboardToMarkdownWithLatex(
  editor: {
    tryParseHTMLToBlocks(html: string): Promise<any[]>;
    blocksToMarkdownLossy?: (blocks: any[]) => Promise<string>;
  },
  html: string,
  plain: string,
  blocksToMarkdownFn: (blocks: any[]) => string
): Promise<string> {
  if (!html.trim()) return plain;
  const hasMathDom = /<annotation\b[^>]*encoding=["']application\/x-tex["']|class=["'][^"']*\bkatex\b|mjx-container|data-math=|data-tex=/i.test(html);
  if (!hasMathDom && !hasRichSemanticHtml(html)) return plain;
  if (!hasMathDom && looksLikeMarkdownOrLatex(plain)) return plain;
  try {
    const blocks = await parseHtmlWithMath(editor, html);
    const md = blocksToMarkdownFn(blocks);
    return md || plain;
  } catch {
    return plain;
  }
}
