/** Pure helpers for the sidebar's Worktrees section (GIT-68). */
import { rootKey } from '../path';
import type { WorktreeInfo } from '../types';

/** Case-insensitive substring match, mirroring the sidebar's ref filter. */
function includes(value: string | null | undefined, needle: string): boolean {
  return !!value && value.toLowerCase().includes(needle);
}

/** The filter matches the directory name, full path and checked-out branch. */
export function filterWorktrees(
  worktrees: WorktreeInfo[],
  filter: string,
): WorktreeInfo[] {
  const needle = filter.trim().toLowerCase();
  if (!needle) return worktrees;
  return worktrees.filter((worktree) =>
    includes(worktree.name, needle) ||
    includes(worktree.path, needle) ||
    includes(worktree.branch, needle),
  );
}

/** Expand when linked worktrees are discoverable, collapse trivial/huge lists. */
export function defaultWorktreesExpanded(count: number, autoCollapseAbove: number): boolean {
  return count > 1 && count <= autoCollapseAbove;
}

/** True when another tab already has this worktree open. */
export function isWorktreeOpen(worktree: WorktreeInfo, openPaths: string[]): boolean {
  const key = rootKey(worktree.path);
  return !!key && openPaths.some((path) => rootKey(path) === key);
}

/** Full path plus branch / HEAD / state summary for the row tooltip. */
export function worktreeTooltip(worktree: WorktreeInfo): string {
  const parts = [worktree.path];
  if (worktree.branch) parts.push(`branch ${worktree.branch}`);
  else if (worktree.isDetached) parts.push('detached HEAD');
  else if (worktree.isBare) parts.push('bare');
  if (worktree.headHash) parts.push(`HEAD ${worktree.headHash.slice(0, 8)}`);
  if (worktree.isLocked) parts.push('locked');
  if (worktree.isPrunable) parts.push('directory missing');
  return parts.join(' — ');
}
