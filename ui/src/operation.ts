/** Pure helpers for the GIT-76 in-progress operation banner. */

import type { RepoOperation, WorkingTreeStatus } from './types';

/** Human label for the in-progress banner. */
export function operationLabel(operation: RepoOperation): string {
  switch (operation) {
    case 'merge':
      return 'Merge';
    case 'rebase':
      return 'Rebase';
    case 'cherryPick':
      return 'Cherry-pick';
    case 'revert':
      return 'Revert';
  }
}

/** Unmerged paths in the displayed status; the banner links to Changes. */
export function conflictCount(status: WorkingTreeStatus | null): number {
  if (!status) return 0;
  return [...status.staged, ...status.unstaged, ...status.untracked].filter(
    (file) => file.status === 'conflict',
  ).length;
}
