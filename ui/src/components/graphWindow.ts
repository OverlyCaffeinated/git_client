import type { GraphRow } from '../types';

/** Half-open range of global row indices rendered by a virtualized window. */
export interface WindowBounds {
  start: number;
  end: number;
}

/** Visible global row range (including overscan) for a virtualized list. */
export function computeWindowBounds(
  total: number,
  scrollTop: number,
  viewportHeight: number,
  overscan: number,
  rowHeight: number,
): WindowBounds {
  if (total <= 0 || rowHeight <= 0) return { start: 0, end: 0 };
  const start = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
  const end = Math.min(total, Math.ceil((scrollTop + viewportHeight) / rowHeight) + overscan);
  return { start, end: Math.max(start, end) };
}

/**
 * Y coordinate (in canvas space) at which an edge ends.
 *
 * Commits are stored child-before-parent, so an edge normally ends at a row
 * *below* its source. When the parent is outside the rendered window the rail
 * is clipped at the window edge; the neighbouring window continues it.
 */
export function edgeTargetY(
  targetIndex: number | undefined,
  start: number,
  end: number,
  rowHeight: number,
  missingParentY: number,
): number {
  if (targetIndex === undefined) return missingParentY;
  if (targetIndex >= start && targetIndex < end) {
    return (targetIndex - start) * rowHeight + rowHeight / 2;
  }
  return targetIndex >= end ? (end - start) * rowHeight : 0;
}

/** Every hash referenced as a parent by at least one row of the full layout. */
export function collectParentHashes(allRows: readonly GraphRow[]): Set<string> {
  const hashes = new Set<string>();
  for (const row of allRows) {
    for (const connection of row.connections ?? []) hashes.add(connection.toHash);
  }
  return hashes;
}

/**
 * Hashes whose incoming rail enters the rendered window from above.
 *
 * A top stub is needed only when a commit has a child in the graph (i.e. it is
 * referenced by an earlier row's connection) but that child is not one of the
 * earlier rows in this window, so no visible edge feeds the commit. Branch tips
 * have no children at all and correctly get no stub, while a root commit whose
 * child scrolled out of view keeps its rail continuous.
 */
export function incomingStubHashes(
  allRows: readonly GraphRow[],
  start: number,
  end: number,
  parentHashes: ReadonlySet<string> = collectParentHashes(allRows),
): Set<string> {
  const fedInWindow = new Set<string>();
  const stubs = new Set<string>();
  for (let index = start; index < end; index += 1) {
    const row = allRows[index];
    if (!row) continue;
    if (parentHashes.has(row.hash) && !fedInWindow.has(row.hash)) stubs.add(row.hash);
    for (const connection of row.connections ?? []) fedInWindow.add(connection.toHash);
  }
  return stubs;
}

export interface FittedPillLabel {
  label: string;
  width: number;
}

/**
 * Truncate a ref label with an ellipsis so it always fits its pill. The width
 * estimate is conservative; the SVG also clips the text for safety.
 */
export function fitPillLabel(
  label: string,
  maxWidth: number,
  charWidth = 5.6,
  padding = 12,
): FittedPillLabel {
  const capacity = Math.max(1, Math.floor((maxWidth - padding) / charWidth));
  const fitted =
    label.length <= capacity ? label : capacity > 1 ? `${label.slice(0, capacity - 1)}…` : '…';
  return {
    label: fitted,
    width: Math.max(34, Math.min(maxWidth, fitted.length * charWidth + padding)),
  };
}
