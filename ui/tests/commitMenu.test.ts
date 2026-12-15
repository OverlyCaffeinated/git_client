import assert from 'node:assert/strict';

import {
  COMMIT_MENU_HEIGHT,
  COMMIT_MENU_WIDTH,
  clampCommitMenuPosition,
} from '../src/components/commitMenu.ts';

// GIT-74: the Timeline menu shares Sidebar's viewport-clamping policy.
assert.equal(COMMIT_MENU_WIDTH, 230);
assert.equal(COMMIT_MENU_HEIGHT, 360);

// Interior clicks keep the cursor position; edges clamp to the viewport.
assert.deepEqual(clampCommitMenuPosition(100, 120, 1280, 800), { left: 100, top: 120 });
assert.deepEqual(clampCommitMenuPosition(-20, -10, 1280, 800), { left: 0, top: 0 });
assert.deepEqual(clampCommitMenuPosition(1279, 799, 1280, 800), {
  left: 1280 - COMMIT_MENU_WIDTH,
  top: 800 - COMMIT_MENU_HEIGHT,
});

// A viewport smaller than the estimated menu still yields non-negative edges.
assert.deepEqual(clampCommitMenuPosition(400, 300, 200, 150), { left: 0, top: 0 });
