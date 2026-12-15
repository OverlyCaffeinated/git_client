/**
 * GIT-78 — tiny, dependency-free syntax tokenizer.
 *
 * One regex/character scan per line, with the same hard length cap as the
 * word-diff helper. No grammars, no WASM, no multi-MB language packs: the whole
 * module is a few kilobytes and colors only the common token classes exposed by
 * the `--syn-*` CSS variables in styles.css.
 */
import { MAX_LINE_LENGTH } from './diffLayout';

export type SyntaxKind = 'keyword' | 'string' | 'comment' | 'number' | 'type' | 'fn';

export interface SyntaxToken {
  text: string;
  kind: SyntaxKind;
  start: number;
  end: number;
}

export type SyntaxLanguage =
  | 'ts'
  | 'rust'
  | 'json'
  | 'css'
  | 'html'
  | 'markdown'
  | 'yaml'
  | 'toml'
  | 'shell'
  | 'python'
  | 'go'
  | 'sql';

interface LanguageConfig {
  keywords: Set<string>;
  types: Set<string>;
  comment: string[];
  blockComment?: [string, string];
  backticks?: boolean;
  capitalTypes?: boolean;
  keyBeforeSeparator?: boolean;
  variablePrefix?: string;
  /** SQL keywords are conventionally written uppercase. */
  caseInsensitiveKeywords?: boolean;
  /** `'` starts a char literal only when it actually closes as one (Rust). */
  charLiterals?: boolean;
}

const words = (source: string): Set<string> => new Set(source.trim().split(/\s+/));

const TS = words(`
  const let var function return if else for while do switch case break continue default
  new class extends implements interface type enum export import from default async await
  try catch finally throw typeof instanceof in of as keyof readonly public private protected
  static abstract declare namespace this super null undefined true false void never any unknown
  satisfies infer is asserts global module require delete yield get set
`);
const TS_TYPES = words(`
  string number boolean object symbol bigint unknown any never void Array Promise Record
  Partial Pick Omit Readonly Map Set Date RegExp Error
`);
const RUST = words(`
  fn let mut const static struct enum impl trait pub use mod crate super self Self where as
  match if else for while loop return break continue in move ref dyn type async await unsafe
  extern macro_rules true false
`);
const RUST_TYPES = words(`
  i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 usize isize f32 f64 bool str char String
  Option Result Vec Box Rc Arc HashMap HashSet
`);
const GO = words(`
  package import var const type func struct interface map chan go defer select case default
  if else for range switch break continue fallthrough return nil true false iota
`);
const GO_TYPES = words(`
  int int8 int16 int32 int64 uint uint8 uint16 uint32 uint64 uintptr byte rune
  float32 float64 complex64 complex128 string bool error any
`);
const PYTHON = words(`
  def class return if elif else for while in import from as with try except finally raise
  lambda pass break continue yield async await and or not is None True False global nonlocal
  del assert match case
`);
const PYTHON_TYPES = words(`
  int str float bool list dict set tuple bytes object self cls type
`);
const SHELL = words(`
  if then else elif fi for while until do done case esac function export local readonly
  return source alias unset set shift echo printf cd exit trap in
`);
const SQL = words(`
  select from where join left right inner outer full on group by order having limit offset
  insert into values update set delete create table drop alter add column primary key foreign
  references not null default distinct as and or union all case when then else end asc desc
  count sum avg min max between like is index view begin commit rollback
`);
const CONFIGS: Record<Exclude<SyntaxLanguage, 'css' | 'html' | 'markdown'>, LanguageConfig> = {
  ts: {
    keywords: TS,
    types: TS_TYPES,
    comment: ['//'],
    blockComment: ['/*', '*/'],
    backticks: true,
    capitalTypes: true,
  },
  rust: {
    keywords: RUST,
    types: RUST_TYPES,
    comment: ['//'],
    blockComment: ['/*', '*/'],
    capitalTypes: true,
    charLiterals: true,
  },
  json: {
    keywords: words('true false null'),
    types: new Set(),
    comment: [],
  },
  yaml: {
    keywords: words('true false null yes no on off'),
    types: new Set(),
    comment: ['#'],
    keyBeforeSeparator: true,
  },
  toml: {
    keywords: words('true false'),
    types: new Set(),
    comment: ['#'],
    keyBeforeSeparator: true,
  },
  shell: {
    keywords: SHELL,
    types: new Set(),
    comment: ['#'],
    variablePrefix: '$',
  },
  python: {
    keywords: PYTHON,
    types: PYTHON_TYPES,
    comment: ['#'],
  },
  go: {
    keywords: GO,
    types: GO_TYPES,
    comment: ['//'],
    capitalTypes: true,
  },
  sql: {
    keywords: SQL,
    types: new Set(),
    comment: ['--'],
    blockComment: ['/*', '*/'],
    caseInsensitiveKeywords: true,
  },
};

const EXTENSIONS: Record<string, SyntaxLanguage> = {
  ts: 'ts', tsx: 'ts', js: 'ts', jsx: 'ts', mjs: 'ts', cjs: 'ts', mts: 'ts', cts: 'ts',
  rs: 'rust',
  json: 'json', jsonc: 'json',
  css: 'css', scss: 'css', less: 'css',
  html: 'html', htm: 'html', svg: 'html', vue: 'html',
  md: 'markdown', markdown: 'markdown', mdx: 'markdown',
  yaml: 'yaml', yml: 'yaml',
  toml: 'toml',
  sh: 'shell', bash: 'shell', zsh: 'shell', ksh: 'shell',
  py: 'python', pyw: 'python',
  go: 'go',
  sql: 'sql',
};

/** Map a repo-relative path to a language id; null means plain text. */
export function syntaxLanguageForPath(path: string): SyntaxLanguage | null {
  const base = String(path ?? '').split(/[\\/]/).pop() ?? '';
  // Special whole filenames win over extension lookup: CMakeLists.txt contains
  // a dot, so `cmakelists.txt` would otherwise resolve to an unknown `.txt`.
  const name = base.toLowerCase();
  if (name === 'dockerfile' || name === 'makefile' || name === 'cmakelists.txt') return 'shell';
  const dot = base.lastIndexOf('.');
  if (dot > 0) {
    const ext = base.slice(dot + 1).toLowerCase();
    return EXTENSIONS[ext] ?? null;
  }
  return null;
}

const IDENT_RE = /^[A-Za-z_$][\p{L}\p{N}_$]*/u;
const NUMBER_RE = /^(?:0[xX][\da-fA-F]+|0[bB][01]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)[a-zA-Z%]*/;

function push(out: SyntaxToken[], text: string, kind: SyntaxKind, start: number): void {
  out.push({ text, kind, start, end: start + text.length });
}

function scanString(line: string, start: number, quote: string): number {
  let i = start + 1;
  while (i < line.length) {
    if (line[i] === '\\') {
      i += 2;
      continue;
    }
    if (line[i] === quote) return i + 1;
    i += 1;
  }
  return line.length;
}

/** Generic identifier/string/number/comment scanner for most languages. */
function highlightGeneric(line: string, config: LanguageConfig): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  let i = 0;
  while (i < line.length) {
    let comment = false;
    for (const marker of config.comment) {
      if (line.startsWith(marker, i)) {
        push(out, line.slice(i), 'comment', i);
        comment = true;
        break;
      }
    }
    if (comment) break;

    if (config.blockComment && line.startsWith(config.blockComment[0], i)) {
      const endIndex = line.indexOf(config.blockComment[1], i + config.blockComment[0].length);
      const end = endIndex < 0 ? line.length : endIndex + config.blockComment[1].length;
      push(out, line.slice(i, end), 'comment', i);
      i = end;
      continue;
    }

    const ch = line[i];
    if (ch === "'" && config.charLiterals) {
      // Rust lifetimes ('a, 'static) have no closing quote: a plain scanString
      // would highlight the rest of the line as a string literal. Only treat a
      // quote as a char literal when a valid char literal actually closes here.
      const rest = line.slice(i);
      const literal = /^'(?:\\(?:x[\da-fA-F]{2}|u\{[\da-fA-F_]+\}|.)|[^'\\])'/u.exec(rest);
      if (literal) {
        push(out, literal[0], 'string', i);
        i += literal[0].length;
      } else {
        const lifetime = /^'[A-Za-z_][\w]*/.exec(rest);
        if (lifetime) {
          push(out, lifetime[0], 'type', i);
          i += lifetime[0].length;
        } else {
          i += 1;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'" || (config.backticks && ch === '`')) {
      const end = scanString(line, i, ch);
      push(out, line.slice(i, end), 'string', i);
      i = end;
      continue;
    }

    if (config.variablePrefix && ch === config.variablePrefix) {
      const rest = line.slice(i + 1);
      const variable = /^(?:[\p{L}_][\p{L}\p{N}_]*|\{[^}]*\})/u.exec(rest);
      if (variable) {
        push(out, line.slice(i, i + 1 + variable[0].length), 'type', i);
        i += 1 + variable[0].length;
        continue;
      }
    }

    const number = NUMBER_RE.exec(line.slice(i));
    if (number && number[0].length) {
      push(out, number[0], 'number', i);
      i += number[0].length;
      continue;
    }

    const ident = IDENT_RE.exec(line.slice(i));
    if (ident) {
      const text = ident[0];
      const after = line.slice(i + text.length);
      let kind: SyntaxKind | null = null;
      const keyword = config.caseInsensitiveKeywords ? text.toLowerCase() : text;
      if (config.keywords.has(keyword)) kind = 'keyword';
      else if (config.types.has(text)) kind = 'type';
      else if (/^\s*\(/.test(after)) kind = 'fn';
      else if (config.capitalTypes && /^[A-Z]/.test(text)) kind = 'type';
      else if (config.keyBeforeSeparator && /^\s*[=:]/.test(after)) kind = 'type';
      if (kind) push(out, text, kind, i);
      i += text.length;
      continue;
    }
    i += 1;
  }
  return out;
}

function highlightCss(line: string): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  let i = 0;
  while (i < line.length) {
    if (line.startsWith('/*', i)) {
      const endIndex = line.indexOf('*/', i + 2);
      const end = endIndex < 0 ? line.length : endIndex + 2;
      push(out, line.slice(i, end), 'comment', i);
      i = end;
      continue;
    }
    const ch = line[i];
    if (ch === '"' || ch === "'") {
      const end = scanString(line, i, ch);
      push(out, line.slice(i, end), 'string', i);
      i = end;
      continue;
    }
    if (ch === '#') {
      const hex = /^#[0-9a-fA-F]{3,8}\b/.exec(line.slice(i));
      if (hex) {
        push(out, hex[0], 'number', i);
        i += hex[0].length;
        continue;
      }
    }
    if (ch === '@') {
      const at = /^@[A-Za-z-]+/.exec(line.slice(i));
      if (at) {
        push(out, at[0], 'keyword', i);
        i += at[0].length;
        continue;
      }
    }
    const number = NUMBER_RE.exec(line.slice(i));
    if (number && number[0].length) {
      push(out, number[0], 'number', i);
      i += number[0].length;
      continue;
    }
    const ident = IDENT_RE.exec(line.slice(i));
    if (ident) {
      const before = i > 0 ? line[i - 1] : '';
      const after = line.slice(i + ident[0].length);
      if (before === '.' || before === '#' || /^\s*:/.test(after)) {
        push(out, ident[0], 'type', i);
      }
      i += ident[0].length;
      continue;
    }
    i += 1;
  }
  return out;
}

function highlightHtml(line: string): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  if (line.trimStart().startsWith('<!--')) {
    const at = line.indexOf('<!--');
    push(out, line.slice(at), 'comment', at);
    return out;
  }
  let i = 0;
  while (i < line.length) {
    const lt = line.indexOf('<', i);
    if (lt < 0) break;
    const gt = line.indexOf('>', lt + 1);
    const end = gt < 0 ? line.length : gt + 1;
    let j = lt + 1;
    if (line[j] === '/') j += 1;
    const tag = /^[A-Za-z][\w:-]*/.exec(line.slice(j));
    if (tag) {
      push(out, tag[0], 'type', j);
      j += tag[0].length;
    }
    while (j < end) {
      const quote = line[j];
      if (quote === '"' || quote === "'") {
        let k = j + 1;
        while (k < end && line[k] !== quote) k += 1;
        const stop = Math.min(k + 1, end);
        push(out, line.slice(j, stop), 'string', j);
        j = stop;
        continue;
      }
      const attr = /^[A-Za-z_:][\w:.-]*(?=\s*=)/.exec(line.slice(j));
      if (attr) {
        push(out, attr[0], 'keyword', j);
        j += attr[0].length;
        continue;
      }
      j += 1;
    }
    i = end;
  }
  return out;
}

function highlightMarkdown(line: string): SyntaxToken[] {
  const out: SyntaxToken[] = [];
  let i = 0;
  const heading = /^(\s{0,3})(#{1,6})(?=\s|$)/.exec(line);
  if (heading) {
    push(out, heading[2], 'keyword', heading[1].length);
    i = heading[1].length + heading[2].length;
  }
  while (i < line.length) {
    if (line[i] === '`') {
      const endIndex = line.indexOf('`', i + 1);
      const end = endIndex < 0 ? line.length : endIndex + 1;
      push(out, line.slice(i, end), 'string', i);
      i = end;
      continue;
    }
    if (line.startsWith('**', i) || line.startsWith('__', i)) {
      push(out, line.slice(i, i + 2), 'keyword', i);
      i += 2;
      continue;
    }
    if (line[i] === '(' && i > 0 && line[i - 1] === ']') {
      const endIndex = line.indexOf(')', i + 1);
      if (endIndex > i + 1) {
        push(out, line.slice(i + 1, endIndex), 'string', i + 1);
        i = endIndex + 1;
        continue;
      }
    }
    i += 1;
  }
  return out;
}

/**
 * Color a single line. Returns null (plain text) for unknown extensions, empty
 * lines, or lines over MAX_LINE_LENGTH; callers render a suppressed span list
 * directly in those cases.
 */
export function highlightSyntaxLine(line: string, path: string): SyntaxToken[] | null {
  if (!line || line.length > MAX_LINE_LENGTH) return null;
  const language = syntaxLanguageForPath(path);
  if (!language) return null;
  const tokens =
    language === 'css'
      ? highlightCss(line)
      : language === 'html'
        ? highlightHtml(line)
        : language === 'markdown'
          ? highlightMarkdown(line)
          : highlightGeneric(line, CONFIGS[language]);
  return tokens.length > 0 ? tokens : null;
}
