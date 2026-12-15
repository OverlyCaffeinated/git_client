/** Pure-Node tests for the GIT-68 worktree sidebar helpers. */
import assert from 'node:assert/strict';

import {
  defaultWorktreesExpanded,
  filterWorktrees,
  isWorktreeOpen,
  worktreeTooltip,
} from '../src/components/worktrees';
import type { WorktreeInfo } from '../src/types';

function worktree(name: string, overrides: Partial<WorktreeInfo> = {}): WorktreeInfo {
  return {
    path: `/repos/project/${name}`,
    name,
    branch: `feature/${name}`,
    headHash: 'abcdef1234567890abcdef1234567890abcdef12',
    isCurrent: false,
    isMain: false,
    isDetached: false,
    isBare: false,
    isLocked: false,
    isPrunable: false,
    ...overrides,
  };
}

const main = worktree('project', { branch: 'main', isMain: true, isCurrent: true });
const linked = worktree('auth worktree', { path: '/repos/project/auth worktree' });
const bare = worktree('bare.git', {
  branch: null,
  headHash: null,
  isBare: true,
  isDetached: false,
});

// The filter matches name, full path and branch, case-insensitively.
assert.deepEqual(filterWorktrees([main, linked, bare], ''), [main, linked, bare]);
assert.deepEqual(filterWorktrees([main, linked, bare], 'AUTH'), [linked]);
assert.deepEqual(filterWorktrees([main, linked], 'feature/auth'), [linked]);
assert.deepEqual(filterWorktrees([main, linked], '/repos/project/auth'), [linked]);
assert.deepEqual(filterWorktrees([main, linked], 'bare.git'), []);

// Linked worktrees are expanded by default; single and huge lists are not.
assert.equal(defaultWorktreesExpanded(0, 100), false);
assert.equal(defaultWorktreesExpanded(1, 100), false);
assert.equal(defaultWorktreesExpanded(2, 100), true);
assert.equal(defaultWorktreesExpanded(101, 100), false);

// An already-open tab is detected through trailing separators and exact paths.
assert.equal(isWorktreeOpen(linked, ['/repos/project/auth worktree/']), true);
assert.equal(isWorktreeOpen(linked, ['/repos/project/project']), false);
assert.equal(isWorktreeOpen(linked, []), false);

// Tooltips expose the full path and the branch/HEAD/state summary.
assert.equal(
  worktreeTooltip(main),
  '/repos/project/project — branch main — HEAD abcdef12',
);
const detached = worktree('detached', {
  branch: null,
  isDetached: true,
  isLocked: true,
  isPrunable: true,
});
assert.equal(
  worktreeTooltip(detached),
  '/repos/project/detached — detached HEAD — HEAD abcdef12 — locked — directory missing',
);
assert.match(worktreeTooltip(bare), /bare/);
