/**
 * Server-rendered tests for the GIT-87 blame table (there is no DOM runner in
 * this workspace). Grouping, the rich tooltip, syntax highlighting and the
 * clickable SHA wiring are all asserted from the rendered markup; the actual
 * navigation callback is unit-tested in blameView.test.ts.
 */
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';

import { BlameTable } from '../src/components/BlameModal';
import type { BlameResult } from '../src/types';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const NOW = Date.UTC(2026, 0, 1);

const result: BlameResult = {
  path: 'src/main.ts',
  rev: 'HEAD',
  isBinary: false,
  truncated: false,
  commits: {
    [A]: {
      author: 'Alice Example',
      authorEmail: 'alice@example.com',
      authorTime: NOW - 2 * 86_400_000,
      summary: 'add main module',
    },
    [B]: {
      author: 'Bob Builder',
      authorEmail: 'bob@example.com',
      authorTime: NOW - 800 * 86_400_000,
      summary: 'fix parser',
    },
  },
  lines: [
    { lineNumber: 1, oid: A, content: 'const x = 1;' },
    { lineNumber: 2, oid: A, content: 'const y = 2;' },
    { lineNumber: 3, oid: B, content: 'parse(x);' },
    { lineNumber: 4, oid: A, content: 'const z = 3;' },
  ],
};

/** Visible text of each code cell: strip tags, then decode the entities React emits. */
function renderedLineText(markup: string): string[] {
  const out: string[] = [];
  const cell = /<code class="blame-line-content">([\s\S]*?)<\/code>/g;
  let match: RegExpExecArray | null;
  while ((match = cell.exec(markup))) {
    out.push(
      match[1]
        .replace(/<[^>]*>/g, '')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&amp;/g, '&'),
    );
  }
  return out;
}

const html = renderToStaticMarkup(
  <BlameTable result={result} query="" now={NOW} onCommit={() => {}} />,
);

assert.match(html, /role="table"/);
assert.match(html, /aria-label="Blame for src\/main\.ts"/);

// Grouped gutter: three runs (A, B, A) render three SHAs; only the single
// continuation line gets a spacer instead of a repeated author/SHA.
assert.equal((html.match(/class="blame-sha"/g) ?? []).length, 3);
assert.equal((html.match(/blame-sha-spacer/g) ?? []).length, 1);
assert.equal((html.match(/blame-row--group-start/g) ?? []).length, 3);
assert.equal((html.match(/blame-row--continuation/g) ?? []).length, 1);
// Repeated author names are suppressed on continuation rows: 3 authors, not 4.
assert.equal((html.match(/class="blame-author"/g) ?? []).length, 3);

// SHA buttons carry the full OID for Timeline navigation and a descriptive
// accessible label; zero-OID lines never reach the modal as navigable SHAs.
assert.match(html, new RegExp(`data-oid="${A}"`));
assert.match(html, new RegExp(`data-oid="${B}"`));
assert.match(html, new RegExp(`aria-label="Select commit ${A}"`));

// Rich hover tooltip: every gutter cell includes summary, email and timestamp.
assert.match(html, /role="tooltip"/);
assert.match(html, /add main module/);
assert.match(html, /fix parser/);
assert.match(html, /&lt;alice@example\.com&gt;/);
assert.match(html, /blame-popover-time/);

// Age heat uses the theme-variable-backed classes for recent vs old commits.
assert.match(html, /blame-heat--4/);
assert.match(html, /blame-heat--0/);

// Code column reuses syntaxHighlight.ts (the `const` keyword is colored) and
// prints monospace line numbers.
assert.match(html, /class="syn-keyword"/);
assert.match(html, /class="blame-line-number"/);
assert.match(html, /blame-line-number">4<\/span>/);
assert.match(html, /syn-number">3<\/span>/);

// Text fidelity: the tokenizer returns sparse tokens, so the renderer must
// interleave the plain gaps (and any trailing slice) from the source line.
// Stripping the highlight tags must reproduce every line verbatim.
assert.deepEqual(renderedLineText(html), result.lines.map((line) => line.content));
assert.equal(renderedLineText(html)[0], 'const x = 1;');
assert.equal(renderedLineText(html)[2], 'parse(x);');

// Search filters the code column and regroups the remaining gutter entries.
const filtered = renderToStaticMarkup(
  <BlameTable result={result} query="parse" now={NOW} onCommit={() => {}} />,
);
assert.equal((filtered.match(/class="blame-sha"/g) ?? []).length, 1);
assert.match(filtered, /syn-fn">parse<\/span>/);
assert.doesNotMatch(filtered, /blame-line-number">1<\/span>/);
assert.match(filtered, new RegExp(`data-oid="${B}"`));

console.log('blame modal component tests passed');
