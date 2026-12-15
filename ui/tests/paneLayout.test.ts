/** Pure-Node tests for GIT-81 pane visibility, fitting and storage parsing. */
import assert from 'node:assert/strict';

import {
  CENTER_MIN,
  clamp,
  fitWidths,
  HANDLE_WIDTH,
  LAYOUT_MIN,
  LEFT_MAX,
  LEFT_MIN,
  layoutOverhead,
  parseStoredBoolean,
  RIGHT_MAX,
  RIGHT_MIN,
  storedBoolean,
  workspaceGridColumns,
} from '../src/paneLayout';

const WIDE = 1600;
const LEFT = 250;
const RIGHT = 400;

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function main(): void {
  /* ---------- Grid tracks: all four visibility combinations ---------- */
  assert.equal(
    workspaceGridColumns(LEFT, RIGHT, true, true),
    `${LEFT}px ${HANDLE_WIDTH}px minmax(${CENTER_MIN}px, 1fr) ${HANDLE_WIDTH}px ${RIGHT}px`,
  );
  assert.equal(
    workspaceGridColumns(LEFT, RIGHT, false, true),
    `minmax(${CENTER_MIN}px, 1fr) ${HANDLE_WIDTH}px ${RIGHT}px`,
  );
  assert.equal(
    workspaceGridColumns(LEFT, RIGHT, true, false),
    `${LEFT}px ${HANDLE_WIDTH}px minmax(${CENTER_MIN}px, 1fr)`,
  );
  assert.equal(
    workspaceGridColumns(LEFT, RIGHT, false, false),
    `minmax(${CENTER_MIN}px, 1fr)`,
  );

  // Hidden panes leave no separator track behind (and no stray 1px gap).
  const handle = `${HANDLE_WIDTH}px`;
  assert.equal(countOccurrences(workspaceGridColumns(LEFT, RIGHT, true, true), handle), 2);
  assert.equal(countOccurrences(workspaceGridColumns(LEFT, RIGHT, false, true), handle), 1);
  assert.equal(countOccurrences(workspaceGridColumns(LEFT, RIGHT, true, false), handle), 1);
  assert.equal(countOccurrences(workspaceGridColumns(LEFT, RIGHT, false, false), handle), 0);

  /* ---------- Overhead follows the number of visible sidebars ---------- */
  assert.deepEqual(layoutOverhead(true, true), {
    handles: HANDLE_WIDTH * 2,
    gaps: 4,
    minimumSides: LEFT_MIN + RIGHT_MIN,
    layoutMin: LAYOUT_MIN,
  });
  assert.deepEqual(layoutOverhead(false, true), {
    handles: HANDLE_WIDTH,
    gaps: 2,
    minimumSides: RIGHT_MIN,
    layoutMin: CENTER_MIN + RIGHT_MIN + HANDLE_WIDTH + 2,
  });
  assert.deepEqual(layoutOverhead(true, false), {
    handles: HANDLE_WIDTH,
    gaps: 2,
    minimumSides: LEFT_MIN,
    layoutMin: CENTER_MIN + LEFT_MIN + HANDLE_WIDTH + 2,
  });
  assert.deepEqual(layoutOverhead(false, false), {
    handles: 0,
    gaps: 0,
    minimumSides: 0,
    layoutMin: CENTER_MIN,
  });

  /* ---------- fitWidths: visibility gives the center the freed space ---------- */
  assert.deepEqual(fitWidths(LEFT, RIGHT, WIDE, true, true), [LEFT, RIGHT]);
  assert.deepEqual(fitWidths(LEFT, RIGHT, WIDE, false, true), [0, RIGHT]);
  assert.deepEqual(fitWidths(LEFT, RIGHT, WIDE, true, false), [LEFT, 0]);
  assert.deepEqual(fitWidths(LEFT, RIGHT, WIDE, false, false), [0, 0]);

  // A hidden pane never contributes width, even on a very narrow window.
  assert.deepEqual(fitWidths(LEFT, RIGHT, LAYOUT_MIN - 1, true, true), [LEFT_MIN, RIGHT_MIN]);
  assert.deepEqual(fitWidths(LEFT, RIGHT, 400, false, false), [0, 0]);
  assert.deepEqual(fitWidths(LEFT, RIGHT, 600, false, true), [0, RIGHT_MIN]);
  // One visible sidebar can grow into the space the hidden one freed.
  assert.deepEqual(fitWidths(LEFT_MAX, RIGHT_MAX, 600, true, false), [228, 0]);

  // Persisted widths are clamped but never destroyed; re-showing restores
  // exactly the same width that was in effect before hiding.
  assert.deepEqual(fitWidths(-100, 9999, WIDE, true, true), [LEFT_MIN, RIGHT_MAX]);
  const hidden = fitWidths(300, 500, WIDE, false, true);
  assert.equal(hidden[0], 0);
  assert.equal(hidden[1], 500);
  assert.deepEqual(fitWidths(300, 500, WIDE, true, true), [300, 500]);
  assert.equal(clamp(5, 1, 3), 3);
  assert.equal(clamp(-1, 1, 3), 1);

  /* ---------- Boolean storage parsing ---------- */
  assert.equal(parseStoredBoolean('true'), true);
  assert.equal(parseStoredBoolean('false'), false);
  assert.equal(parseStoredBoolean(null), true, 'a missing value defaults to visible');
  assert.equal(parseStoredBoolean(undefined, false), false);
  assert.equal(parseStoredBoolean('TRUE', false), false, 'only exact literals are accepted');
  assert.equal(parseStoredBoolean('yes', false), false);

  assert.equal(storedBoolean('git.panes.leftVisible', () => 'false'), false);
  assert.equal(storedBoolean('git.panes.rightVisible', () => 'true'), true);
  assert.equal(storedBoolean('git.panes.leftVisible', () => null), true);
  assert.equal(
    storedBoolean(
      'git.panes.leftVisible',
      () => {
        throw new Error('storage unavailable');
      },
      false,
    ),
    false,
    'a throwing host getter falls back instead of crashing the app',
  );

  console.log('pane layout tests passed');
}

main();
