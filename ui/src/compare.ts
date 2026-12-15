/**
 * Pure helpers for the GIT-75 comparison controls inside `FullDiffModal`.
 *
 * Keeping direction/dot-mode changes in one small module makes them easy to
 * reason about (and test) independently of the modal's React state.
 */

import type { CompareRequest } from './types';

export type { CompareRequest } from './types';

/** Change between three-dot (merge-base) and two-dot (direct) comparison. */
export function withThreeDot(request: CompareRequest, threeDot: boolean): CompareRequest {
  return { ...request, threeDot };
}

/** Reverse the comparison direction, carrying labels along with the OIDs. */
export function swapCompare(request: CompareRequest): CompareRequest {
  return {
    ...request,
    base: request.target,
    target: request.base,
    baseLabel: request.targetLabel,
    targetLabel: request.baseLabel,
  };
}
