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
  bash: { name: 'Bash', aliases: ['sh', 'shell', 'zsh'] },
  json: { name: 'JSON', aliases: ['jsonc'] },
  html: { name: 'HTML', aliases: ['xml', 'svg'] },
  css: { name: 'CSS', aliases: ['scss'] },
  sql: { name: 'SQL' },
  go: { name: 'Go', aliases: ['golang'] },
  rust: { name: 'Rust', aliases: ['rs'] },
  yaml: { name: 'YAML', aliases: ['yml'] },
  markdown: { name: 'Markdown', aliases: ['md'] },
  c: { name: 'C' },
  cpp: { name: 'C++', aliases: ['cxx', 'cc'] },
  java: { name: 'Java' },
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
    'and', 'as', 'assert', 'async', 'await', 'break', 'class', 'continue', 'def', 'del', 'elif', 'else', 'except',
    'False', 'finally', 'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'None', 'nonlocal', 'not',
    'or', 'pass', 'raise', 'return', 'True', 'try', 'while', 'with', 'yield', 'self',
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
    'auto', 'break', 'case', 'char', 'const', 'continue', 'default', 'do', 'double', 'else', 'enum', 'extern',
    'float', 'for', 'goto', 'if', 'inline', 'int', 'long', 'register', 'return', 'short', 'signed', 'sizeof',
    'static', 'struct', 'switch', 'typedef', 'union', 'unsigned', 'void', 'volatile', 'while', 'class', 'namespace',
    'template', 'typename', 'public', 'private', 'protected', 'virtual', 'override', 'final', 'true', 'false', 'nullptr',
    'import', 'extends', 'implements', 'throws', 'try', 'catch', 'finally', 'new', 'this', 'super', 'boolean',
  ]),
};

function langFamily(lang: string): string {
  const l = lang.toLowerCase();
  if (['typescript', 'ts', 'javascript', 'js', 'mjs', 'cjs', 'tsx', 'jsx'].includes(l)) return 'js';
  if (['python', 'py'].includes(l)) return 'py';
  if (['bash', 'sh', 'shell', 'zsh'].includes(l)) return 'sh';
  if (l === 'sql') return 'sql';
  if (['go', 'golang'].includes(l)) return 'go';
  if (['rust', 'rs'].includes(l)) return 'rust';
  if (['c', 'cpp', 'cxx', 'cc', 'java'].includes(l)) return 'c';
  return l;
}

interface HighlightToken {
  content: string;
  htmlStyle?: Record<string, string>;
}

function makeToken(content: string, kind: TokenKind): HighlightToken {
  const colors = PALETTE[kind];
  return colors ? { content, htmlStyle: { '--shiki-light': colors.light, '--shiki-dark': colors.dark } } : { content, htmlStyle: {} };
}

function tokenizeLine(line: string, lang: string, state: { inBlockComment: boolean }): HighlightToken[] {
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

    // HTML / XML tags
    if (fam === 'html' && q === '<') {
      const tagMatch = /^<\/?[A-Za-z][\w:-]*/.exec(rest);
      if (tagMatch) {
        out.push(makeToken(tagMatch[0], 'kw'));
        i += tagMatch[0].length;
        continue;
      }
    }

    // YAML keys (`key:`) or JSON keys (`"key":` handled above; fallback property)
    if (fam === 'yaml' && i === 0) {
      const yamlKey = /^[A-Za-z0-9_.-]+(?=\s*:)/.exec(rest);
      if (yamlKey) {
        out.push(makeToken(yamlKey[0], 'type'));
        i += yamlKey[0].length;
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
      else if (fam === 'sql' && kw?.has(word.toLowerCase())) kind = 'kw';
      else if (kw?.has(word)) kind = 'kw';
      else if (fam === 'css' && after === ':') kind = 'type';
      else if (after === '(') kind = 'fn';
      else if (/^[A-Z][A-Za-z0-9]*$/.test(word)) kind = 'type';
      out.push(makeToken(word, kind));
      i += word.length;
      continue;
    }

    // Consume non-special punctuation / whitespace as a single plain token to keep decoration count small.
    const plainMatch = /^[^A-Za-z0-9_$"'`#/<>-]+|^[#/<>-]/.exec(rest);
    const chunk = plainMatch?.[0] ?? line[i]!;
    out.push(makeToken(chunk, 'plain'));
    i += chunk.length;
  }

  return out;
}

const ALL_LANG_IDS = Object.entries(CODE_LANGUAGES).flatMap(([k, v]) => [k, ...(v.aliases ?? [])]);

/** Returns a Shiki-compatible highlighter instance consumed by BlockNote's SyntaxHighlightingExtension. */
export async function createCodeHighlighter(): Promise<any> {
  return {
    getLoadedThemes: () => ['github-light', 'github-dark'],
    getLoadedLanguages: () => ALL_LANG_IDS,
    loadLanguage: async () => undefined,
    codeToTokens: (code: string, opts: { lang: string }) => {
      const state = { inBlockComment: false };
      const tokens = code.split('\n').map((line) => tokenizeLine(line, opts.lang || 'text', state));
      return { tokens };
    },
  };
}
