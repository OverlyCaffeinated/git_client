import assert from 'node:assert/strict';

import {
  COMMIT_MENU_HEIGHT,
  COMMIT_MENU_WIDTH,
  clampCommitMenuPosition,
  fixupActionState,
  squashActionState,
  squashRange,
} from '../src/components/commitMenu.ts';
import type { CommitSummary, WorkingTreeStatus } from '../src/types.ts';

// GIT-74: the Timeline menu shares Sidebar's viewport-clamping policy.
assert.equal(COMMIT_MENU_WIDTH, 230);
assert.equal(COMMIT_MENU_HEIGHT, 400);

// Interior clicks keep the cursor position; edges clamp to the viewport.
assert.deepEqual(clampCommitMenuPosition(100, 120, 1280, 800), { left: 100, top: 120 });
assert.deepEqual(clampCommitMenuPosition(-20, -10, 1280, 800), { left: 0, top: 0 });
assert.deepEqual(clampCommitMenuPosition(1279, 799, 1280, 800), {
  left: 1280 - COMMIT_MENU_WIDTH,
  top: 800 - COMMIT_MENU_HEIGHT,
});

// A viewport smaller than the estimated menu still yields non-negative edges.
assert.deepEqual(clampCommitMenuPosition(400, 300, 200, 150), { left: 0, top: 0 });

// ---- GIT-85: context-menu action availability ---------------------------

function commit(hash: string, parents: string[], subject: string): CommitSummary {
  return {
    hash,
    shortHash: hash.slice(0, 7),
    parents,
    authorName: 'Test',
    authorEmail: 'test@example.com',
    authorTime: 0,
    committerName: 'Test',
    committerEmail: 'test@example.com',
    committerTime: 0,
    subject,
    hasBody: false,
    body: null,
  };
}

const commits = [
  commit('c3', ['c2'], 'third'),
  commit('c2', ['c1'], 'second'),
  commit('c1', ['root'], 'first'),
  commit('root', [], 'root'),
];

// Squash is offered only for a strict ancestor on the loaded first-parent chain.
assert.deepEqual(
  squashRange(commits, 'c3', 'c1')?.map((c) => c.hash),
  ['c3', 'c2', 'c1'],
);
assert.equal(squashRange(commits, 'c3', 'c3'), null, 'HEAD cannot be a target');
assert.equal(squashRange(commits, 'c3', 'off-branch'), null, 'not on the chain');
assert.equal(squashRange(commits, null, 'c1'), null, 'unborn HEAD');

assert.deepEqual(squashActionState(commits, 'c3', 'c1'), {
  visible: true,
  disabled: false,
  reason: undefined,
});
assert.equal(squashActionState(commits, 'c3', 'c3').visible, false, 'HEAD is hidden');
assert.equal(squashActionState(commits, 'c3', 'off-branch').visible, false);

// A merge inside the range is visible but disabled with an actionable reason.
const withMerge = [
  commit('tip', ['merge'], 'tip'),
  commit('merge', ['c1', 'side'], 'merge side'),
  commit('c1', ['root'], 'first'),
];
const mergeState = squashActionState(withMerge, 'tip', 'c1');
assert.equal(mergeState.visible, true);
assert.equal(mergeState.disabled, true);
assert.match(String(mergeState.reason), /merge/i);

// The target itself is part of the range: a merge at the oldest position must
// be rejected too (the backend's `rev-list --merges` now covers it).
const mergeAsOldest = [
  commit('tip', ['merge'], 'tip'),
  commit('merge', ['c1', 'side'], 'merge side'),
];
const mergeOldestState = squashActionState(mergeAsOldest, 'tip', 'merge');
assert.equal(mergeOldestState.visible, true);
assert.equal(mergeOldestState.disabled, true);
assert.match(String(mergeOldestState.reason), /merge/i);

// A root commit has no parent to soft-reset onto, so disable it up front.
const rootState = squashActionState(commits, 'c3', 'root');
assert.equal(rootState.visible, true);
assert.equal(rootState.disabled, true);
assert.match(String(rootState.reason), /root/i);

// Fixup needs staged changes; otherwise the action is visible but disabled.
const noStaged = { staged: [], unstaged: [], untracked: [], hasConflicts: false } as WorkingTreeStatus;
assert.deepEqual(fixupActionState(noStaged), {
  visible: true,
  disabled: true,
  reason: 'Stage changes before creating a fixup commit.',
});
const withStaged = {
  staged: [{ path: 'a.txt', oldPath: null, status: 'modified' }],
  unstaged: [],
  untracked: [],
  hasConflicts: false,
} as unknown as WorkingTreeStatus;
assert.deepEqual(fixupActionState(withStaged), {
  visible: true,
  disabled: false,
  reason: undefined,
});
assert.equal(fixupActionState(null).disabled, true, 'status may not be loaded yet');
