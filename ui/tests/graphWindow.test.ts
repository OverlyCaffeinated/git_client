import assert from 'node:assert/strict';

import {
  collectParentHashes,
  computeWindowBounds,
  edgeTargetY,
  fitPillLabel,
  incomingStubHashes,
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

// Edges use the real parent row index, not "one row down".
const rows: GraphRow[] = [
  row('A', 0, [['B', 0]]),
  row('X', 1, [['Y', 1]]),
  row('B', 0, [['root', 0]]),
  row('Y', 1, [['root', 1]]),
  row('root', 0, []),
];
assert.equal(edgeTargetY(3, 0, 5, 28, 42), 3 * 28 + 14);
assert.equal(edgeTargetY(5, 0, 5, 28, 42), 5 * 28); // parent below window -> clipped
assert.equal(edgeTargetY(undefined, 0, 5, 28, 42), 42); // absent parent -> short stub

// Top stubs: tips get none; a commit with its child outside the window does.
const parentHashes = collectParentHashes(rows);
assert.deepEqual([...parentHashes].sort(), ['B', 'Y', 'root']);
assert.deepEqual([...incomingStubHashes(rows, 0, 5, parentHashes)], []);
assert.deepEqual([...incomingStubHashes(rows, 2, 5, parentHashes)].sort(), ['B', 'Y']);
assert.deepEqual([...incomingStubHashes(rows, 0, 2, parentHashes)], []);
assert.deepEqual([...incomingStubHashes(rows, 4, 5, parentHashes)], ['root']);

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
