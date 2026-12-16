/**
 * Pure helpers for the "Copy branch name" value (GIT-100).
 *
 * The sidebar shows only the leaf segment of grouped branches, but copying
 * must always yield the complete ref name. Kept DOM-free so the full-name
 * semantics are directly unit testable.
 */
import type { BranchInfo, RemoteBranchInfo } from '../types';

/** Local branches copy the full slash-delimited name (never the folder leaf). */
export function localBranchCopyName(branch: BranchInfo): string {
  return branch.name;
}

/** Remote branches copy the full remote-tracking name (e.g. `origin/feature/foo`). */
export function remoteBranchCopyName(branch: RemoteBranchInfo): string {
  return branch.fullName;
}
