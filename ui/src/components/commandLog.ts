/**
 * Pure, host-agnostic helpers for the Git command log console (GIT-94).
 *
 * Keeping the filtering/formatting rules in a plain module lets both the drawer
 * and plain Node tests use them without a DOM, a host adapter or an event loop.
 */
import { rootKey } from '../path';
import type { GitCommandLogEntry } from '../types';

/** The backend cap; the UI never asks for more than this many entries. */
export const MAX_COMMAND_LOG_ENTRIES = 200;

export interface CommandLogFilters {
  /** Hide status/log/diff polls and show only commands that can mutate state. */
  mutationsOnly: boolean;
  /** Restrict the list to the repository in the active tab. */
  currentRepoOnly: boolean;
  currentRepoPath?: string | null;
}

export function filterCommandLog(
  entries: readonly GitCommandLogEntry[],
  filters: CommandLogFilters,
): GitCommandLogEntry[] {
  const repo = filters.currentRepoOnly ? rootKey(filters.currentRepoPath) : '';
  return entries.filter(
    (entry) =>
      (!filters.mutationsOnly || entry.isMutation) &&
      (!repo || rootKey(entry.repoPath) === repo),
  );
}

/**
 * Quote one argv token so "Copy Command" yields a command the user can paste
 * into a shell. Plain tokens (including URLs and `GIT-94`) stay untouched;
 * whitespace, quotes and shell metacharacters force single quotes, with any
 * embedded `'` written as the standard `'\\''` escape.
 */
function shellQuote(arg: string): string {
  if (arg && !/[\s"'\\$`&|;<>(){}*?!#~=\[\]]/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** Render the argv the way a user would type it: `git <args…>`. */
export function formatCommand(entry: GitCommandLogEntry): string {
  return ['git', ...entry.args.map(shellQuote)].join(' ');
}

/** UTC `HH:MM:SS.mmm`, so a timestamp reads the same in every host/timezone. */
export function formatCommandLogTime(timestampMs: number): string {
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return '';
  const two = (value: number) => String(value).padStart(2, '0');
  return `${two(date.getUTCHours())}:${two(date.getUTCMinutes())}:${two(
    date.getUTCSeconds(),
  )}.${String(date.getUTCMilliseconds()).padStart(3, '0')}`;
}

export function formatCommandDuration(durationMs: number): string {
  return `${durationMs} ms`;
}

/**
 * The only path from the drawer's Clear button to the host command. Keeping it
 * injectable lets tests assert that `clearCommandLog` is actually invoked.
 */
export function performClearCommandLog(clear: () => Promise<void>): Promise<void> {
  return clear();
}
