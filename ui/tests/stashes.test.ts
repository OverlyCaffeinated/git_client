/** Pure-Node tests for the GIT-72 stash sidebar helpers. */
import assert from 'node:assert/strict';

import {
  defaultStashesExpanded,
  filterStashes,
  relativeTime,
  stashMessage,
  stashTooltip,
} from '../src/components/stashes';
import type { StashEntry } from '../src/types';

function stash(index: number, overrides: Partial<StashEntry> = {}): StashEntry {
  return {
    index,
    reference: `stash@{${index}}`,
    hash: '3774aca92ef3d14648e3f7fbd256a1c8cc307dbe',
    shortHash: '3774aca',
    message: `On main: named stash ${index}`,
    branch: 'main',
    timestamp: 1_700_000_000_000,
    ...overrides,
  };
}

const newest = stash(0, { message: 'WIP on feature/auth: abc1234 work in progress', branch: 'feature/auth' });
const older = stash(1);
const unnamed = stash(2, { message: '', branch: null });

// Filter matches the selector, message, branch and short hash, case-insensitively.
assert.deepEqual(filterStashes([newest, older, unnamed], ''), [newest, older, unnamed]);
assert.deepEqual(filterStashes([newest, older], 'STASH@{1}'), [older]);
assert.deepEqual(filterStashes([newest, older], 'WORK IN'), [newest]);
assert.deepEqual(filterStashes([newest, older], 'FEATURE/AUTH'), [newest]);
assert.deepEqual(filterStashes([newest, older], '3774ACA'), [newest, older]);
assert.deepEqual(filterStashes([newest, older], 'nothing matches'), []);

// A useful list is open on arrival; empty and huge lists stay collapsed.
// An empty section still expands so the first created stash is visible.
assert.equal(defaultStashesExpanded(0, 100), true);
assert.equal(defaultStashesExpanded(1, 100), true);
assert.equal(defaultStashesExpanded(100, 100), true);
assert.equal(defaultStashesExpanded(101, 100), false);

// Rows show the user's message rather than Git's reflog wrapper.
assert.equal(stashMessage(older), 'named stash 1');
assert.equal(stashMessage(newest), 'abc1234 work in progress');
assert.equal(stashMessage(unnamed), '(no message)');

// Tooltips keep the full message and a relative age.
const now = 1_700_000_120_000;
assert.equal(relativeTime(now - 30_000, now), 'just now');
assert.equal(relativeTime(now - 120_000, now), '2 minutes ago');
assert.equal(relativeTime(now - 3_600_000, now), '1 hour ago');
assert.equal(relativeTime(now - 172_800_000, now), '2 days ago');
assert.equal(relativeTime(0, now), 'unknown time');
assert.equal(
  stashTooltip(newest, now),
  'stash@{0} — WIP on feature/auth: abc1234 work in progress — on feature/auth — 2 minutes ago',
);
