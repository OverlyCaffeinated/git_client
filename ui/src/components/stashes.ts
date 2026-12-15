/** Pure helpers for the sidebar's Stashes section (GIT-72). */
import type { StashEntry } from '../types';

function includes(value: string | null | undefined, needle: string): boolean {
  return !!value && value.toLowerCase().includes(needle);
}

/** Match the selector, message, source branch and short hash, case-insensitively. */
export function filterStashes(stashes: StashEntry[], filter: string): StashEntry[] {
  const needle = filter.trim().toLowerCase();
  if (!needle) return stashes;
  return stashes.filter(
    (stash) =>
      includes(stash.reference, needle) ||
      includes(stash.message, needle) ||
      includes(stash.branch, needle) ||
      includes(stash.shortHash, needle),
  );
}

/** Auto-expand a useful, bounded list; collapse only very large ones.
 *  Zero stashes still expands: the next stash created appears immediately. */
export function defaultStashesExpanded(count: number, autoCollapseAbove: number): boolean {
  return count <= autoCollapseAbove;
}

/** Show the user's message, not Git's `On <branch>: ...` reflog wrapper. */
export function stashMessage(stash: StashEntry): string {
  const subject = stash.message.trim();
  const message = subject.replace(/^(?:WIP on|On|index on)\s+[^:]+:\s*/, '').trim();
  return message || subject || '(no message)';
}

/** Compact relative age for a row tooltip; `now` is injectable for tests. */
export function relativeTime(timestamp: number, now: number = Date.now()): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0 || !Number.isFinite(now)) return 'unknown time';
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} day${days === 1 ? '' : 's'} ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months} month${months === 1 ? '' : 's'} ago`;
  const years = Math.floor(days / 365);
  return `${years} year${years === 1 ? '' : 's'} ago`;
}

/** Full ref + message + source branch + age for the row tooltip. */
export function stashTooltip(stash: StashEntry, now: number = Date.now()): string {
  const parts = [stash.reference, stash.message.trim() || '(no message)'];
  if (stash.branch) parts.push(`on ${stash.branch}`);
  parts.push(relativeTime(stash.timestamp, now));
  return parts.join(' — ');
}
