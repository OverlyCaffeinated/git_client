"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// tests/diffLayout.test.ts
var import_strict = __toESM(require("node:assert/strict"), 1);

// src/components/diffLayout.ts
var MAX_LINE_LENGTH = 1e3;
var MAX_LCS_CELLS = 25e4;
var MIN_TOKEN_SIMILARITY = 0.5;
function lineKind(origin) {
  const value = String(origin ?? "").toLowerCase();
  if (value === "+" || value.indexOf("add") !== -1) return "add";
  if (value === "-" || value.indexOf("del") !== -1 || value.indexOf("remov") !== -1) return "del";
  return "ctx";
}
function pairSplitRows(lines) {
  const rows = [];
  let deletions = [];
  let additions = [];
  const flush = () => {
    const paired = Math.min(deletions.length, additions.length);
    for (let i = 0; i < paired; i += 1) {
      rows.push({ left: deletions[i], right: additions[i], kind: "modify" });
    }
    for (let i = paired; i < deletions.length; i += 1) {
      rows.push({ left: deletions[i], right: null, kind: "del" });
    }
    for (let i = paired; i < additions.length; i += 1) {
      rows.push({ left: null, right: additions[i], kind: "add" });
    }
    deletions = [];
    additions = [];
  };
  for (const line2 of lines ?? []) {
    const kind = lineKind(line2.origin);
    if (kind === "ctx") {
      flush();
      rows.push({ left: line2, right: line2, kind: "context" });
    } else if (kind === "del") {
      deletions.push(line2);
    } else {
      additions.push(line2);
    }
  }
  flush();
  return rows;
}
var TOKEN_RE = /[\p{L}\p{N}_$]+|\s+|[^\p{L}\p{N}\s]/gu;
function tokenizeLine(text) {
  const tokens = [];
  for (const match of text.matchAll(TOKEN_RE)) {
    const start = match.index ?? 0;
    tokens.push({ text: match[0], start, end: start + match[0].length });
  }
  return tokens;
}
function tokenSimilarity(a, b) {
  const counts = /* @__PURE__ */ new Map();
  for (const token of a) counts.set(token.text, (counts.get(token.text) ?? 0) + 1);
  let shared = 0;
  for (const token of b) {
    const remaining = counts.get(token.text) ?? 0;
    if (remaining > 0) {
      shared += 1;
      counts.set(token.text, remaining - 1);
    }
  }
  return 2 * shared / Math.max(1, a.length + b.length);
}
function unmatchedSpans(tokens, matched) {
  const spans = [];
  let start = -1;
  for (let i = 0; i < tokens.length; i += 1) {
    const changed = matched[i] === 0;
    if (changed && start < 0) start = tokens[i].start;
    if (!changed && start >= 0) {
      spans.push({ start, end: tokens[i - 1].end });
      start = -1;
    }
  }
  if (start >= 0) spans.push({ start, end: tokens[tokens.length - 1].end });
  return spans;
}
function diffWordSpans(oldText, newText) {
  const skipped = { left: [], right: [], applied: false };
  if (oldText === newText) return { left: [], right: [], applied: true };
  if (oldText.length > MAX_LINE_LENGTH || newText.length > MAX_LINE_LENGTH) return skipped;
  const a = tokenizeLine(oldText);
  const b = tokenizeLine(newText);
  if (a.length === 0 || b.length === 0) return skipped;
  if (a.length * b.length > MAX_LCS_CELLS) return skipped;
  if (tokenSimilarity(a, b) < MIN_TOKEN_SIMILARITY) return skipped;
  const n = a.length;
  const m = b.length;
  const width = m + 1;
  const dp = new Uint32Array((n + 1) * width);
  for (let i2 = n - 1; i2 >= 0; i2 -= 1) {
    for (let j2 = m - 1; j2 >= 0; j2 -= 1) {
      dp[i2 * width + j2] = a[i2].text === b[j2].text ? dp[(i2 + 1) * width + j2 + 1] + 1 : Math.max(dp[(i2 + 1) * width + j2], dp[i2 * width + j2 + 1]);
    }
  }
  const matchedA = new Uint8Array(n);
  const matchedB = new Uint8Array(m);
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i].text === b[j].text) {
      matchedA[i] = 1;
      matchedB[j] = 1;
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return {
    left: unmatchedSpans(a, matchedA),
    right: unmatchedSpans(b, matchedB),
    applied: true
  };
}

// src/components/syntaxHighlight.ts
var words = (source) => new Set(source.trim().split(/\s+/));
var TS = words(`
  const let var function return if else for while do switch case break continue default
  new class extends implements interface type enum export import from default async await
  try catch finally throw typeof instanceof in of as keyof readonly public private protected
  static abstract declare namespace this super null undefined true false void never any unknown
  satisfies infer is asserts global module require delete yield get set
`);
var TS_TYPES = words(`
  string number boolean object symbol bigint unknown any never void Array Promise Record
  Partial Pick Omit Readonly Map Set Date RegExp Error
`);
var RUST = words(`
  fn let mut const static struct enum impl trait pub use mod crate super self Self where as
  match if else for while loop return break continue in move ref dyn type async await unsafe
  extern macro_rules true false
`);
var RUST_TYPES = words(`
  i8 i16 i32 i64 i128 u8 u16 u32 u64 u128 usize isize f32 f64 bool str char String
  Option Result Vec Box Rc Arc HashMap HashSet
`);
var GO = words(`
  package import var const type func struct interface map chan go defer select case default
  if else for range switch break continue fallthrough return nil true false iota
`);
var GO_TYPES = words(`
  int int8 int16 int32 int64 uint uint8 uint16 uint32 uint64 uintptr byte rune
  float32 float64 complex64 complex128 string bool error any
`);
var PYTHON = words(`
  def class return if elif else for while in import from as with try except finally raise
  lambda pass break continue yield async await and or not is None True False global nonlocal
  del assert match case
`);
var PYTHON_TYPES = words(`
  int str float bool list dict set tuple bytes object self cls type
`);
var SHELL = words(`
  if then else elif fi for while until do done case esac function export local readonly
  return source alias unset set shift echo printf cd exit trap in
`);
var SQL = words(`
  select from where join left right inner outer full on group by order having limit offset
  insert into values update set delete create table drop alter add column primary key foreign
  references not null default distinct as and or union all case when then else end asc desc
  count sum avg min max between like is index view begin commit rollback
`);
var CONFIGS = {
  ts: {
    keywords: TS,
    types: TS_TYPES,
    comment: ["//"],
    blockComment: ["/*", "*/"],
    backticks: true,
    capitalTypes: true
  },
  rust: {
    keywords: RUST,
    types: RUST_TYPES,
    comment: ["//"],
    blockComment: ["/*", "*/"],
    capitalTypes: true,
    charLiterals: true
  },
  json: {
    keywords: words("true false null"),
    types: /* @__PURE__ */ new Set(),
    comment: []
  },
  yaml: {
    keywords: words("true false null yes no on off"),
    types: /* @__PURE__ */ new Set(),
    comment: ["#"],
    keyBeforeSeparator: true
  },
  toml: {
    keywords: words("true false"),
    types: /* @__PURE__ */ new Set(),
    comment: ["#"],
    keyBeforeSeparator: true
  },
  shell: {
    keywords: SHELL,
    types: /* @__PURE__ */ new Set(),
    comment: ["#"],
    variablePrefix: "$"
  },
  python: {
    keywords: PYTHON,
    types: PYTHON_TYPES,
    comment: ["#"]
  },
  go: {
    keywords: GO,
    types: GO_TYPES,
    comment: ["//"],
    capitalTypes: true
  },
  sql: {
    keywords: SQL,
    types: /* @__PURE__ */ new Set(),
    comment: ["--"],
    blockComment: ["/*", "*/"],
    caseInsensitiveKeywords: true
  }
};
var EXTENSIONS = {
  ts: "ts",
  tsx: "ts",
  js: "ts",
  jsx: "ts",
  mjs: "ts",
  cjs: "ts",
  mts: "ts",
  cts: "ts",
  rs: "rust",
  json: "json",
  jsonc: "json",
  css: "css",
  scss: "css",
  less: "css",
  html: "html",
  htm: "html",
  svg: "html",
  vue: "html",
  md: "markdown",
  markdown: "markdown",
  mdx: "markdown",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  sh: "shell",
  bash: "shell",
  zsh: "shell",
  ksh: "shell",
  py: "python",
  pyw: "python",
  go: "go",
  sql: "sql"
};
function syntaxLanguageForPath(path) {
  const base = String(path ?? "").split(/[\\/]/).pop() ?? "";
  const name = base.toLowerCase();
  if (name === "dockerfile" || name === "makefile" || name === "cmakelists.txt") return "shell";
  const dot = base.lastIndexOf(".");
  if (dot > 0) {
    const ext = base.slice(dot + 1).toLowerCase();
    return EXTENSIONS[ext] ?? null;
  }
  return null;
}
var IDENT_RE = /^[A-Za-z_$][\p{L}\p{N}_$]*/u;
var NUMBER_RE = /^(?:0[xX][\da-fA-F]+|0[bB][01]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)[a-zA-Z%]*/;
function push(out, text, kind, start) {
  out.push({ text, kind, start, end: start + text.length });
}
function scanString(line2, start, quote) {
  let i = start + 1;
  while (i < line2.length) {
    if (line2[i] === "\\") {
      i += 2;
      continue;
    }
    if (line2[i] === quote) return i + 1;
    i += 1;
  }
  return line2.length;
}
function highlightGeneric(line2, config) {
  const out = [];
  let i = 0;
  while (i < line2.length) {
    let comment = false;
    for (const marker of config.comment) {
      if (line2.startsWith(marker, i)) {
        push(out, line2.slice(i), "comment", i);
        comment = true;
        break;
      }
    }
    if (comment) break;
    if (config.blockComment && line2.startsWith(config.blockComment[0], i)) {
      const endIndex = line2.indexOf(config.blockComment[1], i + config.blockComment[0].length);
      const end = endIndex < 0 ? line2.length : endIndex + config.blockComment[1].length;
      push(out, line2.slice(i, end), "comment", i);
      i = end;
      continue;
    }
    const ch = line2[i];
    if (ch === "'" && config.charLiterals) {
      const rest = line2.slice(i);
      const literal = /^'(?:\\(?:x[\da-fA-F]{2}|u\{[\da-fA-F_]+\}|.)|[^'\\])'/.exec(rest);
      if (literal) {
        push(out, literal[0], "string", i);
        i += literal[0].length;
      } else {
        const lifetime = /^'[A-Za-z_][\w]*/.exec(rest);
        if (lifetime) {
          push(out, lifetime[0], "type", i);
          i += lifetime[0].length;
        } else {
          i += 1;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'" || config.backticks && ch === "`") {
      const end = scanString(line2, i, ch);
      push(out, line2.slice(i, end), "string", i);
      i = end;
      continue;
    }
    if (config.variablePrefix && ch === config.variablePrefix) {
      const rest = line2.slice(i + 1);
      const variable = /^(?:[\p{L}_][\p{L}\p{N}_]*|\{[^}]*\})/u.exec(rest);
      if (variable) {
        push(out, line2.slice(i, i + 1 + variable[0].length), "type", i);
        i += 1 + variable[0].length;
        continue;
      }
    }
    const number = NUMBER_RE.exec(line2.slice(i));
    if (number && number[0].length) {
      push(out, number[0], "number", i);
      i += number[0].length;
      continue;
    }
    const ident = IDENT_RE.exec(line2.slice(i));
    if (ident) {
      const text = ident[0];
      const after = line2.slice(i + text.length);
      let kind = null;
      const keyword = config.caseInsensitiveKeywords ? text.toLowerCase() : text;
      if (config.keywords.has(keyword)) kind = "keyword";
      else if (config.types.has(text)) kind = "type";
      else if (/^\s*\(/.test(after)) kind = "fn";
      else if (config.capitalTypes && /^[A-Z]/.test(text)) kind = "type";
      else if (config.keyBeforeSeparator && /^\s*[=:]/.test(after)) kind = "type";
      if (kind) push(out, text, kind, i);
      i += text.length;
      continue;
    }
    i += 1;
  }
  return out;
}
function highlightCss(line2) {
  const out = [];
  let i = 0;
  while (i < line2.length) {
    if (line2.startsWith("/*", i)) {
      const endIndex = line2.indexOf("*/", i + 2);
      const end = endIndex < 0 ? line2.length : endIndex + 2;
      push(out, line2.slice(i, end), "comment", i);
      i = end;
      continue;
    }
    const ch = line2[i];
    if (ch === '"' || ch === "'") {
      const end = scanString(line2, i, ch);
      push(out, line2.slice(i, end), "string", i);
      i = end;
      continue;
    }
    if (ch === "#") {
      const hex = /^#[0-9a-fA-F]{3,8}\b/.exec(line2.slice(i));
      if (hex) {
        push(out, hex[0], "number", i);
        i += hex[0].length;
        continue;
      }
    }
    if (ch === "@") {
      const at = /^@[A-Za-z-]+/.exec(line2.slice(i));
      if (at) {
        push(out, at[0], "keyword", i);
        i += at[0].length;
        continue;
      }
    }
    const number = NUMBER_RE.exec(line2.slice(i));
    if (number && number[0].length) {
      push(out, number[0], "number", i);
      i += number[0].length;
      continue;
    }
    const ident = IDENT_RE.exec(line2.slice(i));
    if (ident) {
      const before = i > 0 ? line2[i - 1] : "";
      const after = line2.slice(i + ident[0].length);
      if (before === "." || before === "#" || /^\s*:/.test(after)) {
        push(out, ident[0], "type", i);
      }
      i += ident[0].length;
      continue;
    }
    i += 1;
  }
  return out;
}
function highlightHtml(line2) {
  const out = [];
  if (line2.trimStart().startsWith("<!--")) {
    const at = line2.indexOf("<!--");
    push(out, line2.slice(at), "comment", at);
    return out;
  }
  let i = 0;
  while (i < line2.length) {
    const lt = line2.indexOf("<", i);
    if (lt < 0) break;
    const gt = line2.indexOf(">", lt + 1);
    const end = gt < 0 ? line2.length : gt + 1;
    let j = lt + 1;
    if (line2[j] === "/") j += 1;
    const tag = /^[A-Za-z][\w:-]*/.exec(line2.slice(j));
    if (tag) {
      push(out, tag[0], "type", j);
      j += tag[0].length;
    }
    while (j < end) {
      const quote = line2[j];
      if (quote === '"' || quote === "'") {
        let k = j + 1;
        while (k < end && line2[k] !== quote) k += 1;
        const stop = Math.min(k + 1, end);
        push(out, line2.slice(j, stop), "string", j);
        j = stop;
        continue;
      }
      const attr = /^[A-Za-z_:][\w:.-]*(?=\s*=)/.exec(line2.slice(j));
      if (attr) {
        push(out, attr[0], "keyword", j);
        j += attr[0].length;
        continue;
      }
      j += 1;
    }
    i = end;
  }
  return out;
}
function highlightMarkdown(line2) {
  const out = [];
  let i = 0;
  const heading = /^(\s{0,3})(#{1,6})(?=\s|$)/.exec(line2);
  if (heading) {
    push(out, heading[2], "keyword", heading[1].length);
    i = heading[1].length + heading[2].length;
  }
  while (i < line2.length) {
    if (line2[i] === "`") {
      const endIndex = line2.indexOf("`", i + 1);
      const end = endIndex < 0 ? line2.length : endIndex + 1;
      push(out, line2.slice(i, end), "string", i);
      i = end;
      continue;
    }
    if (line2.startsWith("**", i) || line2.startsWith("__", i)) {
      push(out, line2.slice(i, i + 2), "keyword", i);
      i += 2;
      continue;
    }
    if (line2[i] === "(" && i > 0 && line2[i - 1] === "]") {
      const endIndex = line2.indexOf(")", i + 1);
      if (endIndex > i + 1) {
        push(out, line2.slice(i + 1, endIndex), "string", i + 1);
        i = endIndex + 1;
        continue;
      }
    }
    i += 1;
  }
  return out;
}
function highlightSyntaxLine(line2, path) {
  if (!line2 || line2.length > MAX_LINE_LENGTH) return null;
  const language = syntaxLanguageForPath(path);
  if (!language) return null;
  const tokens = language === "css" ? highlightCss(line2) : language === "html" ? highlightHtml(line2) : language === "markdown" ? highlightMarkdown(line2) : highlightGeneric(line2, CONFIGS[language]);
  return tokens.length > 0 ? tokens : null;
}

// tests/diffLayout.test.ts
function line(origin, content, oldNumber = null, newNumber = null) {
  return { origin, content, oldNumber, newNumber };
}
var del = (content, oldNumber = 1) => line("deletion", content, oldNumber, null);
var add = (content, newNumber = 1) => line("addition", content, null, newNumber);
var ctx = (content, number = 1) => line("context", content, number, number);
var kinds = (rows) => rows.map((row) => row.kind);
{
  const old = del("const x = 1;", 10);
  const next = add("const x = 2;", 10);
  const rows = pairSplitRows([old, next]);
  import_strict.default.deepEqual(kinds(rows), ["modify"]);
  import_strict.default.equal(rows[0].left, old);
  import_strict.default.equal(rows[0].right, next);
}
{
  const a = del("a", 1);
  const b = del("b", 2);
  const c = add("c", 1);
  const rows = pairSplitRows([a, b, c]);
  import_strict.default.deepEqual(kinds(rows), ["modify", "del"]);
  import_strict.default.equal(rows[0].left, a);
  import_strict.default.equal(rows[0].right, c);
  import_strict.default.equal(rows[1].left, b);
  import_strict.default.equal(rows[1].right, null);
}
{
  const a = del("a", 1);
  const b = add("b", 1);
  const c = add("c", 2);
  const rows = pairSplitRows([a, b, c]);
  import_strict.default.deepEqual(kinds(rows), ["modify", "add"]);
  import_strict.default.equal(rows[0].left, a);
  import_strict.default.equal(rows[0].right, b);
  import_strict.default.equal(rows[1].left, null);
  import_strict.default.equal(rows[1].right, c);
}
{
  import_strict.default.deepEqual(kinds(pairSplitRows([del("a", 1), del("b", 2)])), ["del", "del"]);
  import_strict.default.deepEqual(kinds(pairSplitRows([add("a", 1), add("b", 2)])), ["add", "add"]);
  for (const row of pairSplitRows([del("a", 1)])) import_strict.default.equal(row.right, null);
  for (const row of pairSplitRows([add("a", 1)])) import_strict.default.equal(row.left, null);
}
{
  const before = ctx("header", 5);
  const after = ctx("footer", 9);
  const rows = pairSplitRows([before, del("old", 6), add("new", 6), after]);
  import_strict.default.deepEqual(kinds(rows), ["context", "modify", "context"]);
  import_strict.default.equal(rows[0].left, before);
  import_strict.default.equal(rows[0].right, before);
  import_strict.default.equal(rows[2].left, after);
  import_strict.default.equal(rows[2].right, after);
}
{
  const rows = pairSplitRows([
    del("one", 1),
    add("uno", 1),
    ctx("same", 2),
    del("two", 3),
    add("dos", 3)
  ]);
  import_strict.default.deepEqual(kinds(rows), ["modify", "context", "modify"]);
  import_strict.default.equal(rows[0].right?.content, "uno");
  import_strict.default.equal(rows[2].left?.content, "two");
  import_strict.default.equal(rows[2].right?.content, "dos");
}
import_strict.default.deepEqual(pairSplitRows([]), []);
{
  const tokens = tokenizeLine("const  x = 1;");
  import_strict.default.deepEqual(tokens.map((token) => token.text), ["const", "  ", "x", " ", "=", " ", "1", ";"]);
  import_strict.default.equal(tokens[1].start, 5);
  import_strict.default.equal(tokens[1].end, 7);
  import_strict.default.equal(tokens[7].end, "const  x = 1;".length);
  import_strict.default.deepEqual(tokenizeLine(""), []);
}
{
  const diff = diffWordSpans("const foo = 1;", "const bar = 1;");
  import_strict.default.equal(diff.applied, true);
  import_strict.default.deepEqual(diff.left, [{ start: 6, end: 9 }]);
  import_strict.default.deepEqual(diff.right, [{ start: 6, end: 9 }]);
  import_strict.default.equal("const foo = 1;".slice(6, 9), "foo");
  import_strict.default.equal("const bar = 1;".slice(6, 9), "bar");
}
{
  const diff = diffWordSpans("a.b()", "a.c()");
  import_strict.default.equal(diff.applied, true);
  import_strict.default.deepEqual(diff.left, [{ start: 2, end: 3 }]);
  import_strict.default.deepEqual(diff.right, [{ start: 2, end: 3 }]);
}
{
  const oldText = "let x=1";
  const newText = "let x = 1";
  const diff = diffWordSpans(oldText, newText);
  import_strict.default.equal(diff.applied, true);
  import_strict.default.equal(diff.left.length, 0);
  import_strict.default.equal(
    diff.right.map((span) => newText.slice(span.start, span.end)).join(""),
    "  "
  );
}
{
  const diff = diffWordSpans("same text", "same text");
  import_strict.default.equal(diff.applied, true);
  import_strict.default.deepEqual(diff.left, []);
  import_strict.default.deepEqual(diff.right, []);
}
{
  const long = "x".repeat(MAX_LINE_LENGTH + 1);
  const diff = diffWordSpans(long, `${long.slice(0, -1)}y`);
  import_strict.default.equal(diff.applied, false);
  import_strict.default.deepEqual(diff.left, []);
  import_strict.default.deepEqual(diff.right, []);
}
{
  const base = "abcd ".repeat(200).slice(0, MAX_LINE_LENGTH);
  const edited = `${base.slice(0, -1)}c`;
  const diff = diffWordSpans(base, edited);
  import_strict.default.equal(diff.applied, true);
  import_strict.default.ok(diff.right.length > 0);
}
{
  const oldText = ".".repeat(600);
  const newText = `${".".repeat(599)},`;
  const diff = diffWordSpans(oldText, newText);
  import_strict.default.equal(diff.applied, false);
}
{
  const diff = diffWordSpans("alpha beta gamma delta", "zzzz yyyy xxxx wwww");
  import_strict.default.equal(diff.applied, false);
  import_strict.default.deepEqual(diff.left, []);
  import_strict.default.deepEqual(diff.right, []);
}
import_strict.default.equal(syntaxLanguageForPath("src/App.tsx"), "ts");
import_strict.default.equal(syntaxLanguageForPath("src/main.rs"), "rust");
import_strict.default.equal(syntaxLanguageForPath("data/config.yml"), "yaml");
import_strict.default.equal(syntaxLanguageForPath("notes"), null);
import_strict.default.equal(syntaxLanguageForPath("archive.bin"), null);
import_strict.default.equal(syntaxLanguageForPath("CMakeLists.txt"), "shell");
var kindsOf = (tokens) => (tokens ?? []).map((token) => token.kind);
var textOf = (tokens, kind) => (tokens ?? []).filter((token) => token.kind === kind).map((token) => token.text);
{
  const tokens = highlightSyntaxLine("const x = 42;", "src/main.ts");
  import_strict.default.ok(tokens);
  import_strict.default.deepEqual(textOf(tokens, "keyword"), ["const"]);
  import_strict.default.deepEqual(textOf(tokens, "number"), ["42"]);
}
{
  const tokens = highlightSyntaxLine("// a note", "src/main.rs");
  import_strict.default.deepEqual(kindsOf(tokens), ["comment"]);
  import_strict.default.equal(tokens?.[0].text, "// a note");
}
{
  const tokens = highlightSyntaxLine('let s = "hi";', "src/index.ts");
  import_strict.default.deepEqual(textOf(tokens, "string"), ['"hi"']);
}
{
  import_strict.default.equal(highlightSyntaxLine("anything", "README"), null);
  import_strict.default.equal(highlightSyntaxLine("x".repeat(MAX_LINE_LENGTH + 1), "src/main.ts"), null);
}
{
  const tokens = highlightSyntaxLine("fn foo<'a>(s: &'a str) -> &'static str { 'x' }", "src/main.rs");
  import_strict.default.ok(tokens);
  import_strict.default.deepEqual(textOf(tokens, "string"), ["'x'"]);
  import_strict.default.deepEqual(textOf(tokens, "type").filter((text) => text.startsWith("'")), ["'a", "'a", "'static"]);
}
{
  const tokens = highlightSyntaxLine("SELECT name FROM users WHERE id = 1", "query.sql");
  import_strict.default.ok(tokens);
  import_strict.default.deepEqual(textOf(tokens, "keyword"), ["SELECT", "FROM", "WHERE"]);
}
