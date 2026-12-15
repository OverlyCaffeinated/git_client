import assert from 'node:assert/strict';

import {
  computeWindowBounds,
  edgeIntersectsWindow,
  edgeTargetY,
  fitPillLabel,
  indexRowsByHash,
  rowCenterY,
  visibleEdges,
  windowRowTop,
} from '../src/components/graphWindow.ts';
import type { GraphRow } from '../src/types.ts';

function row(hash: string, lane: number, parents: Array<[string, number]>): GraphRow {
  return {
    hash,
    lane,
    colorIndex: lane,
    connections: parents.map(([toHash, toLane], index) => ({
      toHash,
      toLane,
      kind: index === 0 ? 'direct' : 'merge',
    })),
  };
}

// Virtualization window: overscan is applied on both ends and clamped.
assert.deepEqual(computeWindowBounds(100, 28 * 10, 56, 2, 28), { start: 8, end: 14 });
assert.deepEqual(computeWindowBounds(3, 0, 1000, 8, 28), { start: 0, end: 3 });
assert.deepEqual(computeWindowBounds(0, 0, 600, 8, 28), { start: 0, end: 0 });
// A scrollTop left over from a larger (pre-filter) list is clamped to the
// current layout so the window never starts past the last row.
assert.deepEqual(computeWindowBounds(3, 14_000, 600, 8, 28), { start: 3, end: 3 });

// Row geometry is window-relative but never clamped: rows outside the window
// get positions above 0 or past its height so rails can be drawn through it.
assert.equal(windowRowTop(0, 0, 28), 0);
assert.equal(windowRowTop(5, 3, 28), 2 * 28);
assert.equal(rowCenterY(5, 3, 28), 2 * 28 + 14);
assert.equal(rowCenterY(1, 3, 28), -2 * 28 + 14);
assert.equal(rowCenterY(0, 0, 28), 14);

// Edges use the real parent row index, not "one row down", and keep that
// position even when the parent is outside the window (no slope distortion).
assert.equal(edgeTargetY(3, 0, 28, 42), 3 * 28 + 14);
assert.equal(edgeTargetY(6, 2, 28, 42), 4 * 28 + 14); // below window: real y, not window bottom
assert.equal(edgeTargetY(0, 2, 28, 42), -2 * 28 + 14); // above window: real y, not 0
assert.equal(edgeTargetY(undefined, 0, 28, 42), 42); // absent parent -> short stub

// Only edges whose path touches the window are drawn. Missing parents have no
// real target and are drawn solely for sources inside the window.
assert.equal(edgeIntersectsWindow(1, 9, 4, 7), true); // pass-through from above
assert.equal(edgeIntersectsWindow(1, 5, 4, 7), true); // incoming from above
assert.equal(edgeIntersectsWindow(5, 6, 4, 7), true); // both ends inside
assert.equal(edgeIntersectsWindow(1, 2, 4, 7), false); // entirely above
assert.equal(edgeIntersectsWindow(8, 9, 4, 7), false); // entirely below
assert.equal(edgeIntersectsWindow(5, undefined, 4, 7), true);
assert.equal(edgeIntersectsWindow(1, undefined, 4, 7), false);
assert.equal(edgeIntersectsWindow(8, undefined, 4, 7), false);

const rows: GraphRow[] = [
  row('c0', 0, [['c3', 0]]), // pass-through into the window
  row('c1', 1, [['c4', 1]]), // rail entering from above
  row('c2', 0, [['c3', 0]]), // in-window edge
  row('c3', 0, [['c7', 0]]), // pass-through below the window
  row('c4', 1, [['c6', 2], ['missing', 2]]), // cross-lane + missing parent
  row('c5', 2, [['c9', 2]]),
  row('c6', 2, []),
  row('c7', 0, []),
  row('c8', 0, [['c9', 0]]), // entirely below the window
  row('c9', 0, []),
];
const index = indexRowsByHash(rows);
assert.equal(index.get('c3'), 3);
assert.equal(index.has('missing'), false);

const visible = visibleEdges(rows, 2, 6, index);
assert.deepEqual(
  visible.map((edge) => [edge.sourceIndex, edge.targetIndex]),
  [
    [0, 3], // pass-through
    [1, 4], // incoming rail from above (not a 14px stub)
    [2, 3], // in-window
    [3, 7], // pass-through below
    [4, 6], // in-window cross-lane
    [4, undefined], // missing parent inside the window
    [5, 9], // target below the window
  ],
);
const incoming = visible[1];
assert.equal(incoming.toHash, 'c4');
assert.equal(incoming.toLane, 1);
assert.equal(incoming.kind, 'direct');
const missingParent = visible[5];
assert.equal(missingParent.toHash, 'missing');
assert.equal(missingParent.kind, 'merge'); // merge dash styling is preserved
assert.equal(missingParent.toLane, 2);
assert.equal(
  rowCenterY(incoming.sourceIndex, 2, 28),
  -28 + 14, // incoming rail starts above the window at its source row
);
assert.equal(
  rowCenterY(visible[0].sourceIndex, 2, 28),
  -2 * 28 + 14, // pass-through rail starts two rows above the window
);
assert.equal(
  edgeTargetY(visible[3].targetIndex, 2, 28, 0),
  5 * 28 + 14, // pass-through target below the window is not clamped
);
assert.equal(visibleEdges(rows, 0, rows.length, index).length, 8);
assert.deepEqual(visibleEdges([], 0, 0), []);

// Long ref labels are ellipsized and bounded; short labels are untouched.
const longLabel = 'feature/a-really-long-branch-name';
const fitted = fitPillLabel(longLabel, 150);
assert.ok(fitted.label.endsWith('…'));
assert.ok(fitted.label.length < longLabel.length);
assert.ok(fitted.width <= 150);
const short = fitPillLabel('main', 150);
assert.equal(short.label, 'main');
assert.ok(short.width <= 150);

console.log('graphWindow logic tests passed');
