/**
 * Lightweight, Safari-15-safe syntax highlighter and language registry for BlockNote code blocks.
 * Implements the dual-theme token interface expected by BlockNote's built-in SyntaxHighlightingExtension.
 */

export const CODE_LANGUAGES: Record<string, { name: string; aliases?: string[] }> = {
  text: { name: 'Plain Text', aliases: ['plain', 'txt', 'plaintext'] },
  typescript: { name: 'TypeScript', aliases: ['ts'] },
  javascript: { name: 'JavaScript', aliases: ['js', 'mjs', 'cjs'] },
  tsx: { name: 'TSX' },
  jsx: { name: 'JSX' },
  python: { name: 'Python', aliases: ['py'] },
  c: { name: 'C' },
  cpp: { name: 'C++', aliases: ['cxx', 'cc', 'hpp', 'hh'] },
  java: { name: 'Java' },
  go: { name: 'Go', aliases: ['golang'] },
  rust: { name: 'Rust', aliases: ['rs'] },
  bash: { name: 'Bash', aliases: ['sh', 'shell', 'zsh'] },
  json: { name: 'JSON', aliases: ['jsonc'] },
  yaml: { name: 'YAML', aliases: ['yml'] },
  xml: { name: 'XML', aliases: ['xhtml', 'plist', 'svg'] },
  html: { name: 'HTML', aliases: ['htm'] },
  css: { name: 'CSS', aliases: ['scss'] },
  sql: { name: 'SQL' },
  markdown: { name: 'Markdown', aliases: ['md'] },
};

/** Resolves aliases (e.g. "ts" -> "typescript") and safely falls back to "text" if empty. */
export function resolveCodeLanguage(raw?: string): string {
  const norm = (raw ?? '').trim().toLowerCase();
  if (!norm) return 'text';
  if (norm in CODE_LANGUAGES) return norm;
  for (const [id, info] of Object.entries(CODE_LANGUAGES)) {
    if (info.aliases?.some((a) => a.toLowerCase() === norm)) return id;
  }
  return norm;
}

type TokenKind = 'kw' | 'str' | 'num' | 'com' | 'fn' | 'type' | 'op' | 'plain';

const PALETTE: Record<TokenKind, { light: string; dark: string } | null> = {
  kw: { light: '#cf222e', dark: '#ff7b72' },
  str: { light: '#0a3069', dark: '#a5d6ff' },
  num: { light: '#0550ae', dark: '#79c0ff' },
  com: { light: '#6e7781', dark: '#8b949e' },
  fn: { light: '#8250df', dark: '#d2a8ff' },
  type: { light: '#953800', dark: '#ffa657' },
  op: { light: '#0550ae', dark: '#79c0ff' },
  plain: null,
};

const KEYWORDS: Record<string, Set<string>> = {
  js: new Set([
    'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete',
    'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function', 'if', 'implements',
    'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null', 'of', 'package', 'private', 'protected',
    'public', 'return', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'type', 'typeof', 'undefined',
    'var', 'void', 'while', 'with', 'yield', 'as', 'satisfies', 'readonly', 'keyof',
  ]),
  py: new Set([
    'and', 'as', 'assert', 'async', 'await', 'break', 'case', 'class', 'continue', 'def', 'del', 'elif', 'else',
    'except', 'False', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'match', 'None',
    'nonlocal', 'not', 'or', 'pass', 'raise', 'return', 'True', 'try', 'while', 'with', 'yield', 'self', 'cls',
    'print', 'len', 'range', 'enumerate', 'zip', 'dict', 'list', 'set', 'tuple', 'str', 'int', 'float', 'bool',
    'bytes', 'isinstance', 'Exception',
  ]),
  sh: new Set([
    'if', 'then', 'else', 'elif', 'fi', 'case', 'esac', 'for', 'select', 'while', 'until', 'do', 'done', 'in',
    'function', 'time', 'export', 'local', 'readonly', 'return', 'exit', 'echo', 'cd', 'sudo', 'true', 'false',
  ]),
  sql: new Set([
    'select', 'from', 'where', 'insert', 'into', 'values', 'update', 'set', 'delete', 'create', 'table', 'alter',
    'drop', 'join', 'left', 'right', 'inner', 'outer', 'on', 'group', 'by', 'order', 'limit', 'offset', 'having',
    'union', 'all', 'distinct', 'as', 'and', 'or', 'not', 'null', 'is', 'in', 'exists', 'returning', 'index',
  ]),
  go: new Set([
    'break', 'case', 'chan', 'const', 'continue', 'default', 'defer', 'else', 'fallthrough', 'for', 'func', 'go',
    'goto', 'if', 'import', 'interface', 'map', 'package', 'range', 'return', 'select', 'struct', 'switch', 'type',
    'var', 'true', 'false', 'nil',
  ]),
  rust: new Set([
    'as', 'async', 'await', 'break', 'const', 'continue', 'crate', 'dyn', 'else', 'enum', 'extern', 'false', 'fn',
    'for', 'if', 'impl', 'in', 'let', 'loop', 'match', 'mod', 'move', 'mut', 'pub', 'ref', 'return', 'self', 'Self',
    'static', 'struct', 'super', 'trait', 'true', 'type', 'unsafe', 'use', 'where', 'while',
  ]),
  c: new Set([
    'auto', 'break', 'case', 'char', 'const', 'constexpr', 'consteval', 'constinit', 'continue', 'decltype', 'default',
    'delete', 'do', 'double', 'else', 'enum', 'explicit', 'export', 'extern', 'final', 'float', 'for', 'friend', 'goto',
    'if', 'inline', 'int', 'long', 'mutable', 'namespace', 'new', 'noexcept', 'nullptr', 'NULL', 'operator', 'override',
    'private', 'protected', 'public', 'register', 'return', 'short', 'signed', 'sizeof', 'static', 'static_cast',
    'dynamic_cast', 'reinterpret_cast', 'const_cast', 'struct', 'switch', 'template', 'this', 'throw', 'true', 'false',
    'try', 'catch', 'finally', 'typedef', 'typeid', 'typename', 'union', 'unsigned', 'using', 'virtual', 'void',
    'volatile', 'while', 'bool', 'size_t', 'ssize_t', 'uint8_t', 'uint16_t', 'uint32_t', 'uint64_t',
    'int8_t', 'int16_t', 'int32_t', 'int64_t', 'std', 'string', 'vector', 'map', 'unordered_map', 'set',
    'unique_ptr', 'shared_ptr', 'optional', 'cout', 'cin', 'endl', 'printf', 'fprintf', 'malloc', 'free',
    'import', 'extends', 'implements', 'throws', 'super', 'boolean', 'class',
  ]),
  yaml: new Set(['true', 'false', 'yes', 'no', 'on', 'off', 'null', '~']),
};

function langFamily(lang: string): string {
  const l = lang.toLowerCase();
  if (['typescript', 'ts', 'javascript', 'js', 'mjs', 'cjs', 'tsx', 'jsx'].includes(l)) return 'js';
  if (['python', 'py'].includes(l)) return 'py';
  if (['bash', 'sh', 'shell', 'zsh'].includes(l)) return 'sh';
  if (l === 'sql') return 'sql';
  if (['go', 'golang'].includes(l)) return 'go';
  if (['rust', 'rs'].includes(l)) return 'rust';
  if (['c', 'cpp', 'cxx', 'cc', 'hpp', 'hh', 'java'].includes(l)) return 'c';
  if (['xml', 'xhtml', 'plist', 'svg', 'html', 'htm'].includes(l)) return 'html';
  if (['yaml', 'yml'].includes(l)) return 'yaml';
  return l;
}

export interface HighlightToken {
  content: string;
  htmlStyle?: Record<string, string>;
}

interface TokenState {
  inBlockComment: boolean;
  inTripleQuote: '"""' | "'''" | null;
  inTag: boolean;
}

function makeToken(content: string, kind: TokenKind): HighlightToken {
  const colors = PALETTE[kind];
  return colors ? { content, htmlStyle: { '--shiki-light': colors.light, '--shiki-dark': colors.dark } } : { content, htmlStyle: {} };
}

function tokenizeLine(line: string, lang: string, state: TokenState): HighlightToken[] {
  const out: HighlightToken[] = [];
  const fam = langFamily(lang);
  const kw = KEYWORDS[fam];
  let i = 0;

  while (i < line.length) {
    if (state.inBlockComment) {
      const end = line.indexOf('*/', i);
      if (end === -1) {
        out.push(makeToken(line.slice(i), 'com'));
        break;
      }
      out.push(makeToken(line.slice(i, end + 2), 'com'));
      i = end + 2;
      state.inBlockComment = false;
      continue;
    }

    if (state.inTripleQuote) {
      const end = line.indexOf(state.inTripleQuote, i);
      if (end === -1) {
        out.push(makeToken(line.slice(i), 'str'));
        break;
      }
      out.push(makeToken(line.slice(i, end + 3), 'str'));
      i = end + 3;
      state.inTripleQuote = null;
      continue;
    }

    const rest = line.slice(i);
    if ((fam === 'js' || fam === 'go' || fam === 'rust' || fam === 'c' || fam === 'css') && rest.startsWith('/*')) {
      const end = line.indexOf('*/', i + 2);
      if (end === -1) {
        out.push(makeToken(rest, 'com'));
        state.inBlockComment = true;
        break;
      }
      out.push(makeToken(line.slice(i, end + 2), 'com'));
      i = end + 2;
      continue;
    }

    if (fam === 'html' && rest.startsWith('<!--')) {
      const end = line.indexOf('-->', i + 4);
      const chunk = end === -1 ? rest : line.slice(i, end + 3);
      out.push(makeToken(chunk, 'com'));
      i += chunk.length;
      continue;
    }

    if ((fam === 'js' || fam === 'go' || fam === 'rust' || fam === 'c') && rest.startsWith('//')) {
      out.push(makeToken(rest, 'com'));
      break;
    }
    if ((fam === 'py' || fam === 'sh' || fam === 'yaml') && line[i] === '#') {
      out.push(makeToken(rest, 'com'));
      break;
    }
    if (fam === 'sql' && rest.startsWith('--')) {
      out.push(makeToken(rest, 'com'));
      break;
    }

    // C/C++ preprocessor directives (`#include <vector>`, `#define FOO 1`)
    if (fam === 'c' && line[i] === '#' && /^\s*$/.test(line.slice(0, i))) {
      const dir = /^#\s*[A-Za-z_]+/.exec(rest);
      if (dir) {
        out.push(makeToken(dir[0], 'kw'));
        i += dir[0].length;
        const afterDir = line.slice(i);
        const sysInc = /^(\s*)(<[^>]+>)/.exec(afterDir);
        if (dir[0].includes('include') && sysInc) {
          if (sysInc[1]) out.push(makeToken(sysInc[1], 'plain'));
          out.push(makeToken(sysInc[2]!, 'str'));
          i += sysInc[0].length;
        }
        continue;
      }
    }

    // Python triple-quoted strings (""" / ''') and prefixed strings (f"...", r"...", b"...", u"...")
    if (fam === 'py') {
      const triple = /^(?:[fFrRbBuU]{1,2})?("""|''')/.exec(rest);
      if (triple) {
        const delim = triple[1] as '"""' | "'''";
        const close = line.indexOf(delim, i + triple[0].length);
        if (close === -1) {
          out.push(makeToken(rest, 'str'));
          state.inTripleQuote = delim;
          break;
        }
        out.push(makeToken(line.slice(i, close + 3), 'str'));
        i = close + 3;
        continue;
      }
      const prefStr = /^[fFrRbBuU]{1,2}(?=["'])/.exec(rest);
      if (prefStr) {
        const q = line[i + prefStr[0].length]!;
        let j = i + prefStr[0].length + 1;
        while (j < line.length) {
          if (line[j] === '\\') j += 2;
          else if (line[j] === q) {
            j++;
            break;
          } else j++;
        }
        out.push(makeToken(line.slice(i, j), 'str'));
        i = j;
        continue;
      }
      if (line[i] === '@') {
        const dec = /^@[A-Za-z_][\w.]*/.exec(rest);
        if (dec) {
          out.push(makeToken(dec[0], 'fn'));
          i += dec[0].length;
          continue;
        }
      }
    }

    if (fam === 'markdown' && i === 0 && /^#{1,6}\s/.test(rest)) {
      out.push(makeToken(rest, 'kw'));
      break;
    }

    // Quoted strings (', ", `)
    const q = line[i];
    if (q === '"' || q === "'" || (q === '`' && (fam === 'js' || fam === 'go' || fam === 'markdown'))) {
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === '\\') j += 2;
        else if (line[j] === q) {
          j++;
          break;
        } else j++;
      }
      out.push(makeToken(line.slice(i, j), 'str'));
      i = j;
      continue;
    }

    // HTML / XML declarations, tags, closing `/>` / `>`, and attributes
    if (fam === 'html') {
      if (rest.startsWith('<![CDATA[')) {
        const end = line.indexOf(']]>', i + 9);
        const chunk = end === -1 ? rest : line.slice(i, end + 3);
        out.push(makeToken(chunk, 'str'));
        i += chunk.length;
        continue;
      }
      if (q === '<') {
        const decl = /^<\?[A-Za-z][\w:-]*|^<![A-Za-z-]+/.exec(rest);
        if (decl) {
          out.push(makeToken(decl[0], 'op'));
          i += decl[0].length;
          state.inTag = true;
          continue;
        }
        const tagMatch = /^<\/?[A-Za-z][\w:-]*/.exec(rest);
        if (tagMatch) {
          out.push(makeToken(tagMatch[0], 'kw'));
          i += tagMatch[0].length;
          state.inTag = !tagMatch[0].startsWith('</');
          continue;
        }
      }
      if (state.inTag) {
        const closeTag = /^(?:\?>|\/>|>)/.exec(rest);
        if (closeTag) {
          out.push(makeToken(closeTag[0], 'kw'));
          i += closeTag[0].length;
          state.inTag = false;
          continue;
        }
        const attr = /^[A-Za-z_:][\w:.-]*(?=\s*=)/.exec(rest);
        if (attr) {
          out.push(makeToken(attr[0], 'type'));
          i += attr[0].length;
          continue;
        }
      } else if (rest.startsWith('>') || rest.startsWith('/>')) {
        const closeChunk = rest.startsWith('/>') ? '/>' : '>';
        out.push(makeToken(closeChunk, 'kw'));
        i += closeChunk.length;
        continue;
      }
    }

    // YAML structure: `---`/`...`, list `- `, indented or top-level `key:`, `&anchor`/`*alias`
    if (fam === 'yaml') {
      if (i === 0 && /^(?:---|\.\.\.)(?:\s|$)/.test(rest)) {
        const sep = rest.slice(0, 3);
        out.push(makeToken(sep, 'op'));
        i += 3;
        continue;
      }
      if (/^\s*$/.test(line.slice(0, i)) && /^-\s/.test(rest)) {
        out.push(makeToken('-', 'op'));
        i += 1;
        continue;
      }
      if (/^[\s-]*$/.test(line.slice(0, i))) {
        const yamlKey = /^[A-Za-z0-9_.-]+(?=\s*:)/.exec(rest);
        if (yamlKey) {
          out.push(makeToken(yamlKey[0], 'type'));
          i += yamlKey[0].length;
          continue;
        }
      }
      const anchor = /^[&*][A-Za-z0-9_-]+/.exec(rest);
      if (anchor) {
        out.push(makeToken(anchor[0], 'fn'));
        i += anchor[0].length;
        continue;
      }
    }

    // Numbers
    const numMatch = /^(?:0x[0-9a-fA-F]+|\d+(?:\.\d+)?)/.exec(rest);
    if (numMatch && (i === 0 || !/[A-Za-z0-9_$]/.test(line[i - 1]!))) {
      out.push(makeToken(numMatch[0], 'num'));
      i += numMatch[0].length;
      continue;
    }

    // Identifiers / keywords / function calls / PascalCase types
    const idMatch = /^[A-Za-z_$][A-Za-z0-9_$-]*/.exec(rest);
    if (idMatch) {
      const word = idMatch[0];
      const after = line[i + word.length] ?? '';
      let kind: TokenKind = 'plain';
      if (fam === 'json' && (word === 'true' || word === 'false' || word === 'null')) kind = 'kw';
      else if ((fam === 'sql' || fam === 'yaml') && kw?.has(word.toLowerCase())) kind = 'kw';
      else if (kw?.has(word)) kind = 'kw';
      else if (fam === 'css' && after === ':') kind = 'type';
      else if (after === '(') kind = 'fn';
      else if (/^[A-Z][A-Za-z0-9]*$/.test(word)) kind = 'type';
      out.push(makeToken(word, kind));
      i += word.length;
      continue;
    }

    // Consume non-special punctuation / whitespace as a single plain token to keep decoration count small.
    const plainMatch = /^[^A-Za-z0-9_$"'`#/<>&*-]+|^[#/<>&*-]/.exec(rest);
    const chunk = plainMatch?.[0] ?? line[i]!;
    out.push(makeToken(chunk, 'plain'));
    i += chunk.length;
  }

  return out;
}

const ALL_LANG_IDS = Object.entries(CODE_LANGUAGES).flatMap(([k, v]) => [k, ...(v.aliases ?? [])]);

/** Languages BlockNote's highlighting leaves alone (its SyntaxHighlighting extension). */
const UNCOLOURED = ['text', 'none', 'plaintext', 'txt'];

/** How the editor shows a code block of this (stored) language: in colour, plain, or unknown here. */
export function codeColouring(lang: string | undefined): 'colour' | 'plain' | 'unknown' {
  if (!lang || UNCOLOURED.includes(lang)) return 'plain';
  return ALL_LANG_IDS.includes(lang) ? 'colour' : 'unknown';
}

/** A code block's text as coloured pieces, line by line: what the editor shows, and the reader and first view copy. */
export function highlightCode(code: string, lang: string): HighlightToken[][] {
  const state: TokenState = { inBlockComment: false, inTripleQuote: null, inTag: false };
  return code.split('\n').map((line) => tokenizeLine(line, lang || 'text', state));
}

/** Returns a Shiki-compatible highlighter instance consumed by BlockNote's SyntaxHighlightingExtension. */
export async function createCodeHighlighter(): Promise<any> {
  return {
    getLoadedThemes: () => ['github-light', 'github-dark'],
    getLoadedLanguages: () => ALL_LANG_IDS,
    loadLanguage: async () => undefined,
    codeToTokens: (code: string, opts: { lang: string }) => ({ tokens: highlightCode(code, opts.lang) }),
  };
}
