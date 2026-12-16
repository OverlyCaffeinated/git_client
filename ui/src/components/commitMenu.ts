/**
 * Helpers for the Timeline's commit context menu (GIT-74, GIT-85).
 *
 * Kept free of React imports so the viewport-clamping and action-availability
 * behaviour can be unit tested without mounting the virtualized timeline.
 */
import type { CommitActionState, CommitSummary, WorkingTreeStatus } from '../types';

/** Rough footprint of the menu (title + eleven actions); used to keep it on-screen. */
export const COMMIT_MENU_WIDTH = 230;
export const COMMIT_MENU_HEIGHT = 400;

/** Clamp a fixed-position menu to the viewport, mirroring `Sidebar.tsx`. */
export function clampCommitMenuPosition(
  x: number,
  y: number,
  viewportWidth: number,
  viewportHeight: number,
  width = COMMIT_MENU_WIDTH,
  height = COMMIT_MENU_HEIGHT,
): { left: number; top: number } {
  return {
    left: Math.max(0, Math.min(x, Math.max(0, viewportWidth - width))),
    top: Math.max(0, Math.min(y, Math.max(0, viewportHeight - height))),
  };
}

/**
 * Copy text through the async clipboard API, falling back to a temporary
 * textarea for hosts/webviews where that API is unavailable.
 */
export async function copyCommitText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Permission denied or API unavailable — try the legacy path below.
  }
  if (typeof document === 'undefined') return false;

  const textarea = document.createElement('textarea');
  const previousFocus = document.activeElement as HTMLElement | null;
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  // WebKit scrolls the page to a fixed textarea unless it is pinned at 0,0.
  textarea.style.top = '0';
  textarea.style.left = '0';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  }
  document.body.removeChild(textarea);
  // Keep keyboard navigation on the element the user was on before copying.
  previousFocus?.focus?.();
  return copied;
}

/**
 * GIT-85: commits from HEAD down to and including `targetHash` (newest first),
 * walking the first-parent chain of the loaded history. Returns `null` when the
 * target is HEAD or is not on that chain, so the squash action is not offered.
 */
export function squashRange(
  commits: CommitSummary[],
  headHash: string | null | undefined,
  targetHash: string,
): CommitSummary[] | null {
  if (!headHash || !targetHash || headHash === targetHash) return null;
  const byHash = new Map(commits.map((commit) => [commit.hash, commit]));
  const range: CommitSummary[] = [];
  const seen = new Set<string>();
  let cursor: string = headHash;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const commit = byHash.get(cursor);
    if (!commit) return null; // chain not fully loaded; don't guess
    range.push(commit);
    if (cursor === targetHash) return range;
    cursor = commit.parents[0] ?? '';
  }
  return null;
}

/** "Squash into This Commit..." availability for one timeline row. */
export function squashActionState(
  commits: CommitSummary[],
  headHash: string | null | undefined,
  targetHash: string,
): CommitActionState {
  const range = squashRange(commits, headHash, targetHash);
  if (!range) return { visible: false, disabled: true };
  // The range is inclusive of the target: a merge there (or anywhere above it)
  // would be lost by a linear soft reset, so disable the action up front just
  // as the backend rejects it.
  const oldest = range[range.length - 1];
  const hasMerge = range.some((commit) => commit.parents.length > 1);
  const isRoot = oldest.parents.length === 0;
  const disabled = hasMerge || isRoot;
  return {
    visible: true,
    disabled,
    reason: hasMerge
      ? 'Cannot squash a range that contains merge commits.'
      : isRoot
        ? 'Cannot squash a root commit.'
        : undefined,
  };
}

/** "Create Fixup Commit for This" availability; needs a non-empty index. */
export function fixupActionState(status: WorkingTreeStatus | null | undefined): CommitActionState {
  const staged = status?.staged?.length ?? 0;
  return {
    visible: true,
    disabled: staged === 0,
    reason: staged === 0 ? 'Stage changes before creating a fixup commit.' : undefined,
  };
}
