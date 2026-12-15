/**
 * GIT-78 — pure diff layout primitives.
 *
 * This module deliberately has no React / host imports so it can be exercised
 * by the plain-Node unit tests (and reused by both the Tauri and VS Code
 * webviews). It provides two independent helpers:
 *
 *   1. `pairSplitRows` — turns the lines of one hunk into aligned left/right
 *      rows for a side-by-side view, keeping context lines on both sides and
 *      filling unbalanced deletion/addition runs with empty cells.
 *   2. `diffWordSpans` — a bounded intraline (word-level) diff for a paired
 *      deletion/addition, returning character spans that should be tinted.
 *
 * All work is bounded: intraline diffing is skipped above MAX_LINE_LENGTH
 * characters, above MAX_LCS_CELLS token pairs, or when the two lines share too
 * few tokens. Minified / generated lines therefore never stall the UI.
 */
import type { DiffLine } from '../types';

/** Lines longer than this are rendered without intraline analysis. */
export const MAX_LINE_LENGTH = 1000;
/** Upper bound on the LCS table size (tokens of a × tokens of b). */
export const MAX_LCS_CELLS = 250_000;
/** Lines with less shared content than this are not worth word-diffing. */
export const MIN_TOKEN_SIMILARITY = 0.5;

// ---------------------------------------------------------------------------
// Split-row pairing
// ---------------------------------------------------------------------------

export type SplitRowKind = 'context' | 'modify' | 'add' | 'del';

/** One visual row in a side-by-side diff. A null cell renders as an empty filler. */
export interface SplitRow {
  left: DiffLine | null;
  right: DiffLine | null;
  kind: SplitRowKind;
}

function lineKind(origin: unknown): 'add' | 'del' | 'ctx' {
  const value = String(origin ?? '').toLowerCase();
  if (value === '+' || value.indexOf('add') !== -1) return 'add';
  if (value === '-' || value.indexOf('del') !== -1 || value.indexOf('remov') !== -1) return 'del';
  return 'ctx';
}

/**
 * Pair the lines of a single hunk into aligned rows. Consecutive deletions and
 * additions are buffered; when a context line (or the end of the hunk) is
 * reached the buffers are flushed:
 *
 *   - min(dels, adds) rows pair a deletion with an addition (`modify`),
 *   - surplus deletions keep their left cell and get a null right filler,
 *   - surplus additions keep their right cell and get a null left filler,
 *   - context lines appear identically in both columns.
 */
export function pairSplitRows(lines: readonly DiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let deletions: DiffLine[] = [];
  let additions: DiffLine[] = [];

  const flush = (): void => {
    const paired = Math.min(deletions.length, additions.length);
    for (let i = 0; i < paired; i += 1) {
      rows.push({ left: deletions[i], right: additions[i], kind: 'modify' });
    }
    for (let i = paired; i < deletions.length; i += 1) {
      rows.push({ left: deletions[i], right: null, kind: 'del' });
    }
    for (let i = paired; i < additions.length; i += 1) {
      rows.push({ left: null, right: additions[i], kind: 'add' });
    }
    deletions = [];
    additions = [];
  };

  for (const line of lines ?? []) {
    const kind = lineKind(line.origin);
    if (kind === 'ctx') {
      flush();
      rows.push({ left: line, right: line, kind: 'context' });
    } else if (kind === 'del') {
      deletions.push(line);
    } else {
      additions.push(line);
    }
  }
  flush();
  return rows;
}

// ---------------------------------------------------------------------------
// Bounded intraline word diff
// ---------------------------------------------------------------------------

/** A contiguous character range within a single line (end is exclusive). */
export interface TokenSpan {
  start: number;
  end: number;
}

/** Result of diffing a paired deletion/addition. */
export interface IntralineWordDiff {
  /** Changed ranges in the old (deletion) line. */
  left: TokenSpan[];
  /** Changed ranges in the new (addition) line. */
  right: TokenSpan[];
  /** False when the diff was skipped by one of the safety guards. */
  applied: boolean;
}

export interface LineToken {
  text: string;
  start: number;
  end: number;
}

// Unicode letters/numbers (plus `_` and `$`) form "words"; whitespace runs and
// individual punctuation characters are separate tokens. The `u` flag is
// required for the `\p{...}` property escapes.
const TOKEN_RE = /[\p{L}\p{N}_$]+|\s+|[^\p{L}\p{N}\s]/gu;

/** Tokenize one line into contiguous word / whitespace / punctuation tokens. */
export function tokenizeLine(text: string): LineToken[] {
  const tokens: LineToken[] = [];
  for (const match of text.matchAll(TOKEN_RE)) {
    const start = match.index ?? 0;
    tokens.push({ text: match[0], start, end: start + match[0].length });
  }
  return tokens;
}

/** Cheap multiset overlap used as the "too different" guard. */
function tokenSimilarity(a: readonly LineToken[], b: readonly LineToken[]): number {
  const counts = new Map<string, number>();
  for (const token of a) counts.set(token.text, (counts.get(token.text) ?? 0) + 1);
  let shared = 0;
  for (const token of b) {
    const remaining = counts.get(token.text) ?? 0;
    if (remaining > 0) {
      shared += 1;
      counts.set(token.text, remaining - 1);
    }
  }
  return (2 * shared) / Math.max(1, a.length + b.length);
}

/** Merge consecutive unmatched tokens into contiguous spans. */
function unmatchedSpans(tokens: readonly LineToken[], matched: Uint8Array): TokenSpan[] {
  const spans: TokenSpan[] = [];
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

/**
 * Compute minimal changed spans for a paired `(-old, +new)` line using an LCS
 * over word/whitespace/punctuation tokens. Returns empty spans with
 * `applied: false` for long lines, huge token products, or lines sharing less
 * than MIN_TOKEN_SIMILARITY of their tokens.
 */
export function diffWordSpans(oldText: string, newText: string): IntralineWordDiff {
  const skipped: IntralineWordDiff = { left: [], right: [], applied: false };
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
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i * width + j] =
        a[i].text === b[j].text
          ? dp[(i + 1) * width + j + 1] + 1
          : Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1]);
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
    applied: true,
  };
}
