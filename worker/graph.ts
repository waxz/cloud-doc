import * as Y from 'yjs';

export interface PageGraphData {
  /** Linked workspace page ids (`/w/<wid>/p/<pageId>`). */
  links: string[];
  /** Normalized Obsidian-style relative citations (`[./note.md]`, `[label](./note.md)`, `[[note]]`). */
  cites: string[];
  /** Lowercased `#keyword` tags. */
  tags: string[];
}

export const GRAPH_TEXT_LIMIT = 200_000;
const TAG_RE = /(?<![\p{L}\p{N}_:/&=#])#([\p{L}\p{N}_-]{1,48})(?![\p{L}\p{N}_-])/gu;
const HAS_LETTER_RE = /\p{L}/u;
const PAGE_URL_RE = /\/w\/[\w-]+\/p\/([\w-]+)/g;
const FILE_URL_RE = /\/api\/files\/([\w-]+)/g;
const MD_LINK_RE = /\[[^\]]*\]\(((?:\.\.?\/|\/)?[^)\s]+?\.md(?:#[^)\s]*)?)\)/gi;
const BRACKET_CITE_RE = /\[((?:\.\.?\/)[^\]\n]+?)\]/g;
const WIKI_CITE_RE = /\[\[([^\]|\n#]+?)(?:#[^\]|\n]*)?(?:\|[^\]|\n]*)?\]\]/g;

/** Normalizes a page title or `.md` citation target (`./folder/My Note.md#sec` -> `my note`). */
export function normalizeCitationTitle(raw: string): string {
  let clean = raw.trim().replace(/^<|>$/g, '');
  clean = clean.split('#')[0]!.split('?')[0]!.trim();
  if (/^(?:https?|mailto):/i.test(clean)) return '';
  try {
    clean = decodeURIComponent(clean);
  } catch {
    /* keep unescaped string */
  }
  const slash = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  if (slash >= 0) clean = clean.slice(slash + 1);
  clean = clean.replace(/^\.{1,2}/, '').replace(/\.md$/i, '').trim().toLocaleLowerCase();
  return clean;
}

/** Formats comma/whitespace-separated keyword metadata into `#keyword` tokens. */
export function formatHashtags(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  return raw
    .split(/[,\s]+/)
    .map((k) => k.replace(/^#+/, '').trim())
    .filter(Boolean)
    .map((k) => `#${k}`)
    .join(' ');
}

/** Extracts normalized `#keyword` tags from text while skipping URL fragments and pure numbers. */
export function extractTags(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const match of text.matchAll(TAG_RE)) {
    const raw = match[1]!;
    if (!HAS_LETTER_RE.test(raw)) continue;
    const tag = raw.toLocaleLowerCase();
    if (seen.has(tag)) continue;
    seen.add(tag);
    out.push(tag);
    if (out.length >= 200) break;
  }
  return out;
}

function collectUrlStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    if (value) out.push(value);
  } else if (value && typeof value === 'object') {
    for (const nested of Object.values(value as Record<string, unknown>)) {
      if (typeof nested === 'string' && nested) out.push(nested);
    }
  }
}

/** Extracts graph links/citations/tags from plain text and any collected link URLs. */
export function extractGraphFromText(text: string, urls: string[] = []): PageGraphData {
  const linkSet = new Set<string>();
  const citeSet = new Set<string>();

  const scanUrl = (raw: string) => {
    let matchedPage = false;
    for (const m of raw.matchAll(PAGE_URL_RE)) {
      matchedPage = true;
      linkSet.add(m[1]!);
    }
    if (!matchedPage && !/^(?:https?|mailto|\/api\/):/i.test(raw) && /^(?:\.\.?\/|[^/]+\.md(?:$|[?#]))/i.test(raw.trim())) {
      const normalized = normalizeCitationTitle(raw);
      if (normalized) citeSet.add(normalized);
    }
  };

  for (const url of urls) scanUrl(url);
  for (const m of text.matchAll(PAGE_URL_RE)) linkSet.add(m[1]!);
  for (const m of text.matchAll(MD_LINK_RE)) {
    const normalized = normalizeCitationTitle(m[1]!);
    if (normalized) citeSet.add(normalized);
  }
  for (const m of text.matchAll(BRACKET_CITE_RE)) {
    const normalized = normalizeCitationTitle(m[1]!);
    if (normalized) citeSet.add(normalized);
  }
  for (const m of text.matchAll(WIKI_CITE_RE)) {
    const normalized = normalizeCitationTitle(m[1]!);
    if (normalized) citeSet.add(normalized);
  }

  return {
    links: [...linkSet].slice(0, 200),
    cites: [...citeSet].slice(0, 200),
    tags: extractTags(text),
  };
}

/** Parses stored `pages.graph_json`, falling back to legacy plain-text extraction if empty/corrupt. */
export function parseStoredGraph(raw: string, fallbackBody = ''): PageGraphData {
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<PageGraphData>;
      if (Array.isArray(parsed.links) && Array.isArray(parsed.cites) && Array.isArray(parsed.tags)) {
        return {
          links: parsed.links.filter((x): x is string => typeof x === 'string'),
          cites: parsed.cites.filter((x): x is string => typeof x === 'string'),
          tags: parsed.tags.filter((x): x is string => typeof x === 'string'),
        };
      }
    } catch {
      /* fallback below */
    }
  }
  return extractGraphFromText(fallbackBody);
}

/**
 * Single pass over a Yjs document fragment: builds plain text (bounded), collects `/api/files/` ids,
 * and extracts link marks + citations + `#keywords` without serializing the entire XML fragment.
 */
export function extractDocumentData(fragment: Y.XmlFragment, ftsMax: number): {
  body: string;
  fileIds: string[];
  graph: PageGraphData;
} {
  const lines: string[] = [];
  const graphChunks: string[] = [];
  let graphLen = 0;
  const urls: string[] = [];
  const fileIds = new Set<string>();

  const scanFileIds = (text: string) => {
    for (const m of text.matchAll(FILE_URL_RE)) fileIds.add(m[1]!);
  };

  const walk = (node: Y.XmlFragment | Y.XmlElement | Y.XmlText): string => {
    if (node instanceof Y.XmlText) {
      let chunk = '';
      for (const op of node.toDelta() as { insert: unknown; attributes?: Record<string, unknown> }[]) {
        if (typeof op.insert === 'string') {
          chunk += op.insert;
          scanFileIds(op.insert);
        }
        if (op.attributes) {
          for (const v of Object.values(op.attributes)) {
            const found: string[] = [];
            collectUrlStrings(v, found);
            for (const s of found) {
              urls.push(s);
              scanFileIds(s);
            }
          }
        }
      }
      return chunk;
    }
    const parts: string[] = [];
    if (node instanceof Y.XmlElement) {
      const attrs = node.getAttributes();
      for (const v of Object.values(attrs)) {
        if (typeof v === 'string') {
          urls.push(v);
          scanFileIds(v);
        }
      }
      if (node.nodeName === 'html' || node.nodeName === 'pdf') {
        const metaParts: string[] = [];
        if (typeof attrs.name === 'string' && attrs.name) metaParts.push(attrs.name);
        if (typeof attrs.sourceUrl === 'string' && attrs.sourceUrl) metaParts.push(attrs.sourceUrl);
        if (typeof attrs.caption === 'string' && attrs.caption) metaParts.push(attrs.caption);
        const tags = formatHashtags(attrs.keywords);
        if (tags) metaParts.push(tags);
        if (metaParts.length) parts.push(metaParts.join(' '));
      } else if (node.nodeName === 'bookmark') {
        const metaParts: string[] = [];
        if (typeof attrs.title === 'string' && attrs.title) metaParts.push(attrs.title);
        if (typeof attrs.url === 'string' && attrs.url) metaParts.push(attrs.url);
        if (typeof attrs.host === 'string' && attrs.host) metaParts.push(attrs.host);
        if (typeof attrs.savedAt === 'string' && attrs.savedAt) metaParts.push(attrs.savedAt);
        const tags = formatHashtags(attrs.keywords);
        if (tags) metaParts.push(tags);
        if (typeof attrs.note === 'string' && attrs.note) metaParts.push(attrs.note);
        if (metaParts.length) parts.push(metaParts.join(' '));
      }
    }
    for (const child of node.toArray()) {
      if (child instanceof Y.XmlText || child instanceof Y.XmlElement) {
        const t = walk(child);
        if (t) parts.push(t);
      }
    }
    return parts.join('\n');
  };

  for (const child of fragment.toArray()) {
    if (child instanceof Y.XmlText || child instanceof Y.XmlElement) {
      const text = walk(child);
      if (text) {
        lines.push(text);
        if (graphLen < GRAPH_TEXT_LIMIT) {
          const take = text.slice(0, GRAPH_TEXT_LIMIT - graphLen);
          graphChunks.push(take);
          graphLen += take.length + 1;
        }
      }
    }
  }

  const fullText = lines.join('\n');
  const body = fullText.length > ftsMax ? fullText.slice(0, ftsMax) : fullText;
  const graph = extractGraphFromText(graphChunks.join('\n'), urls);
  return {
    body,
    fileIds: [...fileIds].sort(),
    graph,
  };
}
