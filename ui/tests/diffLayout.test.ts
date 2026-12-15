/** Pure-Node tests for the GIT-78 split-diff, word-diff and syntax helpers. */
import assert from 'node:assert/strict';

import {
  MAX_LINE_LENGTH,
  diffWordSpans,
  pairSplitRows,
  tokenizeLine,
  type SplitRow,
} from '../src/components/diffLayout';
import {
  highlightSyntaxLine,
  syntaxLanguageForPath,
  type SyntaxKind,
  type SyntaxToken,
} from '../src/components/syntaxHighlight';
import type { DiffLine, LineOrigin } from '../src/types';

function line(
  origin: LineOrigin,
  content: string,
  oldNumber: number | null = null,
  newNumber: number | null = null,
): DiffLine {
  return { origin, content, oldNumber, newNumber };
}

const del = (content: string, oldNumber = 1) => line('deletion', content, oldNumber, null);
const add = (content: string, newNumber = 1) => line('addition', content, null, newNumber);
const ctx = (content: string, number = 1) => line('context', content, number, number);

const kinds = (rows: SplitRow[]): string[] => rows.map((row) => row.kind);

// ---------------------------------------------------------------------------
// Split-row pairing
// ---------------------------------------------------------------------------

// Balanced deletion/addition runs pair into a single modified row.
{
  const old = del('const x = 1;', 10);
  const next = add('const x = 2;', 10);
  const rows = pairSplitRows([old, next]);
  assert.deepEqual(kinds(rows), ['modify']);
  assert.equal(rows[0].left, old);
  assert.equal(rows[0].right, next);
}

// More deletions than additions: surplus deletions get empty right cells.
{
  const a = del('a', 1);
  const b = del('b', 2);
  const c = add('c', 1);
  const rows = pairSplitRows([a, b, c]);
  assert.deepEqual(kinds(rows), ['modify', 'del']);
  assert.equal(rows[0].left, a);
  assert.equal(rows[0].right, c);
  assert.equal(rows[1].left, b);
  assert.equal(rows[1].right, null);
}

// More additions than deletions: surplus additions get empty left cells.
{
  const a = del('a', 1);
  const b = add('b', 1);
  const c = add('c', 2);
  const rows = pairSplitRows([a, b, c]);
  assert.deepEqual(kinds(rows), ['modify', 'add']);
  assert.equal(rows[0].left, a);
  assert.equal(rows[0].right, b);
  assert.equal(rows[1].left, null);
  assert.equal(rows[1].right, c);
}

// Pure delete / pure add runs produce unpaired rows only.
{
  assert.deepEqual(kinds(pairSplitRows([del('a', 1), del('b', 2)])), ['del', 'del']);
  assert.deepEqual(kinds(pairSplitRows([add('a', 1), add('b', 2)])), ['add', 'add']);
  for (const row of pairSplitRows([del('a', 1)])) assert.equal(row.right, null);
  for (const row of pairSplitRows([add('a', 1)])) assert.equal(row.left, null);
}

// Context lines appear identically in both columns and flush pending runs.
{
  const before = ctx('header', 5);
  const after = ctx('footer', 9);
  const rows = pairSplitRows([before, del('old', 6), add('new', 6), after]);
  assert.deepEqual(kinds(rows), ['context', 'modify', 'context']);
  assert.equal(rows[0].left, before);
  assert.equal(rows[0].right, before);
  assert.equal(rows[2].left, after);
  assert.equal(rows[2].right, after);
}

// Runs are paired per hunk: a second run after context is paired independently.
{
  const rows = pairSplitRows([
    del('one', 1), add('uno', 1),
    ctx('same', 2),
    del('two', 3), add('dos', 3),
  ]);
  assert.deepEqual(kinds(rows), ['modify', 'context', 'modify']);
  assert.equal(rows[0].right?.content, 'uno');
  assert.equal(rows[2].left?.content, 'two');
  assert.equal(rows[2].right?.content, 'dos');
}

// Empty hunks are harmless.
assert.deepEqual(pairSplitRows([]), []);

// ---------------------------------------------------------------------------
// Tokenization
// ---------------------------------------------------------------------------

{
  const tokens = tokenizeLine('const  x = 1;');
  assert.deepEqual(tokens.map((token) => token.text), ['const', '  ', 'x', ' ', '=', ' ', '1', ';']);
  assert.equal(tokens[1].start, 5);
  assert.equal(tokens[1].end, 7);
  assert.equal(tokens[7].end, 'const  x = 1;'.length);
  assert.deepEqual(tokenizeLine(''), []);
}

// ---------------------------------------------------------------------------
// Bounded intraline word diff
// ---------------------------------------------------------------------------

// A single identifier change yields one changed span on each side.
{
  const diff = diffWordSpans('const foo = 1;', 'const bar = 1;');
  assert.equal(diff.applied, true);
  assert.deepEqual(diff.left, [{ start: 6, end: 9 }]);
  assert.deepEqual(diff.right, [{ start: 6, end: 9 }]);
  assert.equal('const foo = 1;'.slice(6, 9), 'foo');
  assert.equal('const bar = 1;'.slice(6, 9), 'bar');
}

// Punctuation is its own token; only the changed character is tinted.
{
  const diff = diffWordSpans('a.b()', 'a.c()');
  assert.equal(diff.applied, true);
  assert.deepEqual(diff.left, [{ start: 2, end: 3 }]);
  assert.deepEqual(diff.right, [{ start: 2, end: 3 }]);
}

// Whitespace-only changes are detected on the side that grew.
{
  const oldText = 'let x=1';
  const newText = 'let x = 1';
  const diff = diffWordSpans(oldText, newText);
  assert.equal(diff.applied, true);
  assert.equal(diff.left.length, 0);
  assert.equal(
    diff.right.map((span) => newText.slice(span.start, span.end)).join(''),
    '  ',
  );
}

// Identical lines need no spans but are still "applied".
{
  const diff = diffWordSpans('same text', 'same text');
  assert.equal(diff.applied, true);
  assert.deepEqual(diff.left, []);
  assert.deepEqual(diff.right, []);
}

// Long-line guard: minified lines never enter the LCS.
{
  const long = 'x'.repeat(MAX_LINE_LENGTH + 1);
  const diff = diffWordSpans(long, `${long.slice(0, -1)}y`);
  assert.equal(diff.applied, false);
  assert.deepEqual(diff.left, []);
  assert.deepEqual(diff.right, []);
}

// A line at exactly the cap with many tokens is still diffable.
{
  const base = 'abcd '.repeat(200).slice(0, MAX_LINE_LENGTH);
  const edited = `${base.slice(0, -1)}c`;
  const diff = diffWordSpans(base, edited);
  assert.equal(diff.applied, true);
  assert.ok(diff.right.length > 0);
}

// Huge token products are skipped even when the lines are otherwise similar.
{
  const oldText = '.'.repeat(600);
  const newText = `${'.'.repeat(599)},`;
  const diff = diffWordSpans(oldText, newText);
  assert.equal(diff.applied, false);
}

// Lines sharing no tokens are skipped by the mismatch guard.
{
  const diff = diffWordSpans('alpha beta gamma delta', 'zzzz yyyy xxxx wwww');
  assert.equal(diff.applied, false);
  assert.deepEqual(diff.left, []);
  assert.deepEqual(diff.right, []);
}

// ---------------------------------------------------------------------------
// Lightweight syntax highlighting
// ---------------------------------------------------------------------------

assert.equal(syntaxLanguageForPath('src/App.tsx'), 'ts');
assert.equal(syntaxLanguageForPath('src/main.rs'), 'rust');
assert.equal(syntaxLanguageForPath('data/config.yml'), 'yaml');
assert.equal(syntaxLanguageForPath('notes'), null);
assert.equal(syntaxLanguageForPath('archive.bin'), null);
// A whole filename wins over its (unknown) extension.
assert.equal(syntaxLanguageForPath('CMakeLists.txt'), 'shell');

const kindsOf = (tokens: SyntaxToken[] | null): SyntaxKind[] => (tokens ?? []).map((token) => token.kind);
const textOf = (tokens: SyntaxToken[] | null, kind: SyntaxKind): string[] =>
  (tokens ?? []).filter((token) => token.kind === kind).map((token) => token.text);

{
  const tokens = highlightSyntaxLine('const x = 42;', 'src/main.ts');
  assert.ok(tokens);
  assert.deepEqual(textOf(tokens, 'keyword'), ['const']);
  assert.deepEqual(textOf(tokens, 'number'), ['42']);
}
{
  const tokens = highlightSyntaxLine('// a note', 'src/main.rs');
  assert.deepEqual(kindsOf(tokens), ['comment']);
  assert.equal(tokens?.[0].text, '// a note');
}
{
  const tokens = highlightSyntaxLine('let s = "hi";', 'src/index.ts');
  assert.deepEqual(textOf(tokens, 'string'), ['"hi"']);
}
{
  assert.equal(highlightSyntaxLine('anything', 'README'), null);
  assert.equal(highlightSyntaxLine('x'.repeat(MAX_LINE_LENGTH + 1), 'src/main.ts'), null);
}
{
  // Rust lifetimes are not unclosed character literals: they must not swallow
  // the rest of the line, while a real char literal still highlights as a string.
  const tokens = highlightSyntaxLine("fn foo<'a>(s: &'a str) -> &'static str { 'x' }", 'src/main.rs');
  assert.ok(tokens);
  assert.deepEqual(textOf(tokens, 'string'), ["'x'"]);
  assert.deepEqual(textOf(tokens, 'type').filter((text) => text.startsWith("'")), ["'a", "'a", "'static"]);
}
{
  // Non-BMP char literals are a single code point: the /u flag keeps the
  // surrogate pair together so the closing quote is recognized.
  const tokens = highlightSyntaxLine("let emoji = '😀';", 'src/main.rs');
  assert.ok(tokens);
  assert.deepEqual(textOf(tokens, 'string'), ["'😀'"]);
}
{
  // SQL keywords are conventionally uppercase.
  const tokens = highlightSyntaxLine('SELECT name FROM users WHERE id = 1', 'query.sql');
  assert.ok(tokens);
  assert.deepEqual(textOf(tokens, 'keyword'), ['SELECT', 'FROM', 'WHERE']);
}
