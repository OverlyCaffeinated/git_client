/** Pure-Node tests for the GIT-75 compare direction / dot-mode helpers. */
import assert from 'node:assert/strict';

import { swapCompare, withThreeDot, type CompareRequest } from '../src/compare';

const request: CompareRequest = {
  base: 'base-oid',
  target: 'target-oid',
  baseLabel: 'main',
  targetLabel: 'feature',
  threeDot: true,
};

assert.deepEqual(withThreeDot(request, false), { ...request, threeDot: false });
assert.deepEqual(withThreeDot(request, true), request);
// The original request is never mutated.
assert.equal(request.threeDot, true);

const swapped = swapCompare(request);
assert.equal(swapped.base, 'target-oid');
assert.equal(swapped.target, 'base-oid');
assert.equal(swapped.baseLabel, 'feature');
assert.equal(swapped.targetLabel, 'main');
assert.equal(swapped.threeDot, true, 'swapping keeps the selected dot mode');
assert.equal(swapCompare(swapped).base, request.base, 'swapping twice is a no-op');
assert.deepEqual(swapCompare(swapCompare(request)), request);
