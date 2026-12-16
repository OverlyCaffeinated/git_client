/**
 * GIT-87 — pure helpers behind the blame viewer.
 *
 * Keeping grouping, age heat and label formatting here makes them testable
 * without a DOM (the workspace has no React DOM test runner) and lets
 * `BlameModal` stay a thin data-fetching shell.
 */
import type { BlameCommitMeta, BlameLine, BlameResult } from '../types';

// Intl formatters are comparatively expensive to construct. Cache one of each
// at module scope: blame files can have thousands of lines and the search box
// re-renders the table on every keystroke.
const RELATIVE_FORMATTER = (() => {
  try {
    return new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'narrow' });
  } catch {
    return null; // Very old environments without RelativeTimeFormat.
  }
})();

const FULL_DATE_FORMATTER = (() => {
  try {
    return new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'medium' });
  } catch {
    return null;
  }
})();

/** One rendered blame row: a source line plus its (possibly suppressed) gutter. */
export interface BlameRow {
  line: BlameLine;
  meta: BlameCommitMeta | undefined;
  /** First line of a consecutive run of lines from the same commit. */
  groupStart: boolean;
  /** SHA shown in the gutter. Reused to key the commit-navigation button. */
  shortOid: string;
  /** 0 (oldest/coolest) .. 4 (newest/brightest). */
  heat: number;
  relativeDate: string;
}

/** Git's conventional short SHA length. */
export function shortOid(oid: string): string {
  return oid.slice(0, 7);
}

/** Age buckets, newest first: week / month / quarter / year / older. */
export function blameHeat(authorTime: number, now: number): number {
  const age = now - authorTime;
  if (!Number.isFinite(age) || age < 7 * 86_400_000) return 4;
  if (age < 30 * 86_400_000) return 3;
  if (age < 90 * 86_400_000) return 2;
  if (age < 365 * 86_400_000) return 1;
  return 0;
}

/** Compact relative date for the gutter; deterministic for a supplied `now`. */
export function formatRelativeTime(authorTime: number, now: number): string {
  if (!Number.isFinite(authorTime) || authorTime <= 0) return 'unknown';
  const seconds = Math.round((now - authorTime) / 1000);
  const future = seconds < 0;
  const abs = Math.abs(seconds);
  const units: Array<[Intl.RelativeTimeFormatUnit, number]> = [
    ['year', 31_536_000],
    ['month', 2_592_000],
    ['week', 604_800],
    ['day', 86_400],
    ['hour', 3600],
    ['minute', 60],
  ];
  for (const [unit, size] of units) {
    if (abs >= size) {
      const magnitude = abs / size;
      return relative(unit, future ? Math.ceil(magnitude) : -Math.floor(magnitude));
    }
  }
  return future ? 'in a moment' : 'just now';
}

function relative(unit: Intl.RelativeTimeFormatUnit, value: number): string {
  if (RELATIVE_FORMATTER) return RELATIVE_FORMATTER.format(value, unit);
  // Very old environments without RelativeTimeFormat: keep it readable.
  const abs = Math.abs(value);
  const suffix = `${unit}${abs === 1 ? '' : 's'}`;
  return value < 0 ? `${abs} ${suffix} ago` : `in ${abs} ${suffix}`;
}

/** Full timestamp used by the rich hover tooltip. */
export function formatFullTimestamp(authorTime: number): string {
  if (!Number.isFinite(authorTime) || authorTime <= 0) return 'Unknown date';
  const millis = authorTime < 1e12 ? authorTime * 1000 : authorTime;
  if (FULL_DATE_FORMATTER) return FULL_DATE_FORMATTER.format(new Date(millis));
  return new Date(millis).toISOString();
}

/** Single-line text for the tooltip / accessibility label of a gutter cell. */
export function blameTooltip(meta: BlameCommitMeta | undefined): string {
  if (!meta) return 'Authorship information unavailable';
  const parts = [meta.summary || '(no commit message)'];
  if (meta.author) parts.push(meta.author);
  if (meta.authorEmail) parts.push(`<${meta.authorEmail}>`);
  parts.push(formatFullTimestamp(meta.authorTime));
  return parts.join(' · ');
}

/**
 * Search-within-file: case-insensitive literal match on line content (the
 * code column is what the user is scanning). An empty query keeps every line.
 */
export function filterBlameLines(lines: BlameLine[], query: string): BlameLine[] {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return lines;
  return lines.filter((line) => line.content.toLocaleLowerCase().includes(needle));
}

/**
 * Build render rows from a blame result. Grouping is computed AFTER filtering
 * so adjacent matches from one commit still collapse into one gutter label.
 */
export function groupBlameRows(result: BlameResult, query: string, now: number): BlameRow[] {
  const lines = filterBlameLines(result.lines, query);
  let previousOid: string | null = null;
  return lines.map((line) => {
    const groupStart = line.oid !== previousOid;
    previousOid = line.oid;
    return {
      line,
      meta: result.commits[line.oid],
      groupStart,
      shortOid: shortOid(line.oid),
      heat: blameHeat(result.commits[line.oid]?.authorTime ?? 0, now),
      relativeDate: formatRelativeTime(result.commits[line.oid]?.authorTime ?? 0, now),
    };
  });
}

/** Zero-OID (uncommitted boundary) lines cannot be selected in the Timeline. */
export function isNavigableBlameOid(oid: string): boolean {
  return /^[0-9a-f]{40}$/.test(oid) && !/^0+$/.test(oid);
}

/** Navigate to a blamed commit; returns false for zero/unknown OIDs. */
export function navigateToBlameCommit(oid: string, onCommit: (oid: string) => void): boolean {
  if (!isNavigableBlameOid(oid)) return false;
  onCommit(oid);
  return true;
}

/** True when a blame result has no usable content to display. */
export function blameEmptyReason(result: BlameResult | null): 'binary' | 'truncated' | 'empty' | null {
  if (!result) return null;
  if (result.isBinary) return 'binary';
  if (result.truncated) return 'truncated';
  if (result.lines.length === 0) return 'empty';
  return null;
}
