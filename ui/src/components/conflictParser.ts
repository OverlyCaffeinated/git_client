/**
 * Pure, dependency-free parsing of Git conflict markers (GIT-83).
 *
 * The parser never mutates the source text: every hunk records exact character
 * offsets and verbatim side content (including the original line endings). The
 * modal uses those offsets to render untouched text around the hunks and to
 * rebuild a resolved file from the chosen sides.
 */

export type ResolutionChoice = 'ours' | 'theirs' | 'bothOursTheirs' | 'bothTheirsOurs' | 'manual';

export interface ConflictHunk {
  /** Index in `ParsedConflict.hunks`, used as the React key and resolution slot. */
  index: number;
  /** Character offset of the `<<<<<<<` line in the original text. */
  start: number;
  /** Character offset just after the `>>>>>>>` line. */
  end: number;
  /** Verbatim text between the start marker and the base/separator marker. */
  ours: string;
  /** Verbatim diff3 ancestor text, or null for a two-way conflict. */
  base: string | null;
  /** Verbatim text between the separator and the end marker. */
  theirs: string;
  oursLabel: string | null;
  baseLabel: string | null;
  theirsLabel: string | null;
}

export type ConflictPiece =
  | { kind: 'text'; text: string }
  | { kind: 'hunk'; index: number };

export interface ParsedConflict {
  text: string;
  hunks: ConflictHunk[];
  /** Alternating text and hunk pieces, ready to render in order. */
  pieces: ConflictPiece[];
}

interface Line {
  content: string;
  eol: string;
  start: number;
  end: number;
}

const START = /^<{7}(?:[ \t](.*))?$/;
const BASE = /^\|{7}(?:[ \t](.*))?$/;
const SEPARATOR = /^={7}[ \t]*$/;
const END = /^>{7}(?:[ \t](.*))?$/;

/** A leftover marker in edited text means the file is not resolved yet. */
export const UNRESOLVED_MARKER = /^(?:<{7}|={7}|>{7}|\|{7})(?:[ \t]|$)/m;

/** Split into lines while keeping each line's exact terminator. */
function splitLines(text: string): Line[] {
  const lines: Line[] = [];
  let position = 0;
  while (position < text.length) {
    let cursor = position;
    while (cursor < text.length && text[cursor] !== '\n' && text[cursor] !== '\r') cursor += 1;
    const contentEnd = cursor;
    let eol = '';
    let end = cursor;
    if (end < text.length) {
      if (text[end] === '\r' && text[end + 1] === '\n') {
        eol = '\r\n';
        end += 2;
      } else {
        eol = text[end];
        end += 1;
      }
    }
    lines.push({
      content: text.slice(position, contentEnd),
      eol,
      start: position,
      end,
    });
    position = end;
  }
  return lines;
}

function label(match: RegExpMatchArray | null): string | null {
  const value = match?.[1]?.trim();
  return value ? value : null;
}

/**
 * Parse all complete conflict blocks in `text`. A malformed/truncated block is
 * deliberately ignored and its markers remain in the surrounding text, so a
 * partially written file is never silently rewritten.
 */
export function parseConflicts(text: string): ParsedConflict {
  const lines = splitLines(text);
  const hunks: ConflictHunk[] = [];
  let state: 'text' | 'ours' | 'base' | 'theirs' = 'text';
  let start = 0;
  let ours = '';
  let base: string | null = null;
  let theirs = '';
  let oursLabel: string | null = null;
  let baseLabel: string | null = null;
  let theirsLabel: string | null = null;

  for (const line of lines) {
    if (state === 'text') {
      const opening = line.content.match(START);
      if (opening) {
        state = 'ours';
        start = line.start;
        oursLabel = label(opening);
        ours = '';
        base = null;
        theirs = '';
        baseLabel = null;
        theirsLabel = null;
      }
      continue;
    }

    if (state === 'ours') {
      const separator = line.content.match(SEPARATOR);
      if (separator) {
        state = 'theirs';
        continue;
      }
      const ancestor = line.content.match(BASE);
      if (ancestor) {
        state = 'base';
        baseLabel = label(ancestor);
        continue;
      }
      ours += line.content + line.eol;
      continue;
    }

    if (state === 'base') {
      const separator = line.content.match(SEPARATOR);
      if (separator) {
        state = 'theirs';
        continue;
      }
      base = (base ?? '') + line.content + line.eol;
      continue;
    }

    // state === 'theirs'
    const closing = line.content.match(END);
    if (closing) {
      theirsLabel = label(closing);
      hunks.push({
        index: hunks.length,
        start,
        end: line.end,
        ours,
        base,
        theirs,
        oursLabel,
        baseLabel,
        theirsLabel,
      });
      state = 'text';
      continue;
    }
    theirs += line.content + line.eol;
  }

  // An unfinished block is left exactly as it was found.
  if (state !== 'text') {
    return { text, hunks: [], pieces: [{ kind: 'text', text }] };
  }

  const pieces: ConflictPiece[] = [];
  let cursor = 0;
  for (const hunk of hunks) {
    if (hunk.start > cursor) {
      pieces.push({ kind: 'text', text: text.slice(cursor, hunk.start) });
    }
    pieces.push({ kind: 'hunk', index: hunk.index });
    cursor = hunk.end;
  }
  if (cursor < text.length) {
    pieces.push({ kind: 'text', text: text.slice(cursor) });
  }
  return { text, hunks, pieces };
}

/** Detect the terminator used by a hunk so joined sides stay on separate lines. */
export function hunkEol(hunk: ConflictHunk): string {
  const sample = hunk.ours || hunk.theirs || hunk.base || '';
  const match = sample.match(/\r\n|\n|\r/);
  return match ? match[0] : '\n';
}

function withTerminator(value: string, eol: string): string {
  if (!value) return '';
  return value.endsWith('\n') || value.endsWith('\r') ? value : value + eol;
}

/** Content produced by one hunk action, preserving original line endings. */
export function hunkContent(
  hunk: ConflictHunk,
  choice: ResolutionChoice,
  manualText = '',
): string {
  const eol = hunkEol(hunk);
  switch (choice) {
    case 'ours':
      return hunk.ours;
    case 'theirs':
      return hunk.theirs;
    case 'bothOursTheirs':
      return withTerminator(hunk.ours, eol) + withTerminator(hunk.theirs, eol);
    case 'bothTheirsOurs':
      return withTerminator(hunk.theirs, eol) + withTerminator(hunk.ours, eol);
    case 'manual':
      return manualText;
  }
}

/**
 * Rebuild the whole file from a resolved-content slot per hunk. A hunk with no
 * choice yet keeps its original marked-up text, so an explicit "stage anyway"
 * never silently drops a conflict.
 */
export function renderResolved(parsed: ParsedConflict, contents: (string | undefined)[]): string {
  let result = '';
  for (const piece of parsed.pieces) {
    if (piece.kind === 'text') {
      result += piece.text;
      continue;
    }
    const resolved = contents[piece.index];
    if (resolved === undefined) {
      const hunk = parsed.hunks[piece.index];
      result += parsed.text.slice(hunk.start, hunk.end);
    } else {
      result += resolved;
    }
  }
  return result;
}

/** Convenience: the same choice for every hunk. */
export function acceptAll(parsed: ParsedConflict, choice: ResolutionChoice): string[] {
  return parsed.hunks.map((hunk) => hunkContent(hunk, choice));
}

/**
 * A file is safe to stage once every hunk has a value and no marker remains.
 * An empty string is a legitimate resolution (a side with no lines) — only an
 * unanswered slot (`undefined`) still contains the original marked-up hunk.
 */
export function isFullyResolved(text: string, contents: (string | undefined)[]): boolean {
  return contents.every((value) => value !== undefined && !UNRESOLVED_MARKER.test(value))
    && !UNRESOLVED_MARKER.test(text);
}
