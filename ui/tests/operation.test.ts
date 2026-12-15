/** Pure-Node tests for the GIT-76 operation banner helpers. */
import assert from 'node:assert/strict';

import { conflictCount, operationLabel } from '../src/operation';
import type { WorkingTreeStatus } from '../src/types';

const status = (partial: Partial<WorkingTreeStatus>): WorkingTreeStatus => ({
  staged: [],
  unstaged: [],
  untracked: [],
  hasConflicts: false,
  ...partial,
});

assert.equal(operationLabel('merge'), 'Merge');
assert.equal(operationLabel('rebase'), 'Rebase');
assert.equal(operationLabel('cherryPick'), 'Cherry-pick');
assert.equal(operationLabel('revert'), 'Revert');

assert.equal(conflictCount(null), 0);
assert.equal(
  conflictCount(
    status({
      staged: [{ path: 'a', oldPath: null, status: 'conflict' }],
      unstaged: [{ path: 'b', oldPath: null, status: 'conflict' }],
      hasConflicts: true,
    }),
  ),
  2,
);
// The same unmerged path appears in both `staged` and `unstaged`; it is one
// conflicted file, not two (git porcelain reports UU on both sides).
assert.equal(
  conflictCount(
    status({
      staged: [{ path: 'dup', oldPath: null, status: 'conflict' }],
      unstaged: [{ path: 'dup', oldPath: null, status: 'conflict' }],
      hasConflicts: true,
    }),
  ),
  1,
);

// Non-conflict changes and the `hasConflicts` flag alone do not change the
// linked count; the count comes from actual unmerged paths.
assert.equal(
  conflictCount(
    status({
      staged: [{ path: 'c', oldPath: null, status: 'modified' }],
      hasConflicts: false,
    }),
  ),
  0,
);
