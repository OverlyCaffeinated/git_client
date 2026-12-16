/**
 * GIT-87 — pure blame-view helper tests. The workspace has no DOM runner, so
 * grouping, age heat, relative dates and navigation are asserted directly;
 * BlameModal's rendered gutter/tooltip is covered by blameModal.test.tsx.
 */
import assert from 'node:assert/strict';
import {
  blameEmptyReason,
  blameHeat,
  blameTooltip,
  filterBlameLines,
  formatFullTimestamp,
  formatRelativeTime,
  groupBlameRows,
  isNavigableBlameOid,
  navigateToBlameCommit,
  shortOid,
} from '../src/components/blameView';
import type { BlameResult } from '../src/types';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
const ZERO = '0'.repeat(40);
const NOW = Date.UTC(2026, 0, 1);

function result(): BlameResult {
  return {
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
}

// Grouping: consecutive same-OID lines collapse into one gutter label, while
// a repeated OID separated by another commit starts a NEW group.
{
  const rows = groupBlameRows(result(), '', NOW);
  assert.deepEqual(rows.map((row) => row.groupStart), [true, false, true, true]);
  assert.deepEqual(rows.map((row) => row.shortOid), ['aaaaaaa', 'aaaaaaa', 'bbbbbbb', 'aaaaaaa']);
  assert.equal(rows[0].meta?.author, 'Alice Example');
  assert.equal(rows[1].meta, rows[0].meta);
  assert.equal(rows[0].heat, 4); // two days old -> brightest
  assert.equal(rows[2].heat, 0); // 800 days old -> coolest
  assert.match(rows[0].relativeDate, /ago/);
}

// Search filters by literal case-insensitive content and regroups afterwards.
{
  const filtered = filterBlameLines(result().lines, 'PARSE');
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].lineNumber, 3);
  const rows = groupBlameRows(result(), 'const', NOW);
  assert.equal(rows.length, 3);
  // All three matches are the same OID, so they collapse into one group.
  assert.deepEqual(rows.map((row) => row.groupStart), [true, false, false]);
}

// The gutter tooltip carries summary, author, email and a full timestamp.
{
  const meta = result().commits[A];
  const tooltip = blameTooltip(meta);
  assert.match(tooltip, /add main module/);
  assert.match(tooltip, /Alice Example/);
  assert.match(tooltip, /<alice@example\.com>/);
  assert.match(tooltip, /\d{4}/);
  assert.match(formatFullTimestamp(meta.authorTime), /\d{4}/);
  assert.equal(blameTooltip(undefined), 'Authorship information unavailable');
}

// Age heat buckets, newest first.
{
  assert.equal(blameHeat(NOW - 1000, NOW), 4);
  assert.equal(blameHeat(NOW - 10 * 86_400_000, NOW), 3);
  assert.equal(blameHeat(NOW - 60 * 86_400_000, NOW), 2);
  assert.equal(blameHeat(NOW - 200 * 86_400_000, NOW), 1);
  assert.equal(blameHeat(NOW - 800 * 86_400_000, NOW), 0);
  assert.equal(formatRelativeTime(0, NOW), 'unknown');
  assert.equal(formatRelativeTime(NOW + 3 * 86_400_000, NOW).startsWith('in '), true);
}

// SHA navigation: valid full OIDs navigate; uncommitted zero OIDs do not.
{
  let selected: string | null = null;
  assert.equal(navigateToBlameCommit(B, (oid) => { selected = oid; }), true);
  assert.equal(selected, B);
  selected = null;
  assert.equal(navigateToBlameCommit(ZERO, (oid) => { selected = oid; }), false);
  assert.equal(selected, null);
  assert.equal(navigateToBlameCommit('short', () => { selected = 'bad'; }), false);
  assert.equal(isNavigableBlameOid(A), true);
  assert.equal(isNavigableBlameOid(ZERO), false);
  assert.equal(shortOid(A), 'aaaaaaa');
}

// Graceful states map to distinct reasons for the modal to explain.
{
  const blame = result();
  assert.equal(blameEmptyReason(blame), null);
  assert.equal(blameEmptyReason({ ...blame, isBinary: true }), 'binary');
  assert.equal(blameEmptyReason({ ...blame, truncated: true }), 'truncated');
  assert.equal(blameEmptyReason({ ...blame, lines: [] }), 'empty');
  assert.equal(blameEmptyReason(null), null);
}

console.log('blame view helper tests passed');
