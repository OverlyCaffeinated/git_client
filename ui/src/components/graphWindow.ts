import type { EdgeKind, GraphRow } from '../types';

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
  // Clamp the window to the layout: a stale scrollTop from a larger (pre-filter)
  // list must never push `start` past the end of the current rows. Timeline also
  // resets scrollTop in that case, but the bounds stay valid even if it has not
  // re-rendered yet.
  const start = Math.min(total, Math.max(0, Math.floor(scrollTop / rowHeight) - overscan));
  const end = Math.min(total, Math.ceil((scrollTop + viewportHeight) / rowHeight) + overscan);
  return { start, end: Math.max(start, end) };
}

/** Top edge (canvas Y) of a global row inside a virtualized window. */
export function windowRowTop(index: number, start: number, rowHeight: number): number {
  return (index - start) * rowHeight;
}

/** Centre of a global row inside a virtualized window. */
export function rowCenterY(index: number, start: number, rowHeight: number): number {
  return windowRowTop(index, start, rowHeight) + rowHeight / 2;
}

/**
 * Y coordinate (in canvas space) at which an edge ends.
 *
 * Commits are stored child-before-parent, so an edge normally ends at a row
 * *below* its source. A parent outside the window keeps its true position:
 * the rail extends past the SVG and is clipped there, so its curve does not
 * change shape as the user scrolls. Only a parent missing from the layout
 * falls back to the supplied short-stub position.
 */
export function edgeTargetY(
  targetIndex: number | undefined,
  start: number,
  rowHeight: number,
  missingParentY: number,
): number {
  if (targetIndex === undefined) return missingParentY;
  return rowCenterY(targetIndex, start, rowHeight);
}

/** Whether an edge's path touches the rendered window. */
export function edgeIntersectsWindow(
  sourceIndex: number,
  targetIndex: number | undefined,
  start: number,
  end: number,
): boolean {
  if (targetIndex === undefined) return sourceIndex >= start && sourceIndex < end;
  return sourceIndex < end && targetIndex >= start;
}

/** Global row index of every hash in the full layout. */
export function indexRowsByHash(allRows: readonly GraphRow[]): Map<string, number> {
  const index = new Map<string, number>();
  allRows.forEach((row, position) => index.set(row.hash, position));
  return index;
}

/** One connection from the full layout that touches the rendered window. */
export interface VisibleEdge {
  /** Global index of the child row the rail leaves. */
  sourceIndex: number;
  /** Connection position within the source row (a stable React key part). */
  edgeIndex: number;
  toHash: string;
  toLane: number;
  kind: EdgeKind;
  /** Global index of the parent, or undefined when its row is missing. */
  targetIndex: number | undefined;
}

/**
 * All edges of the full layout whose path intersects [start, end).
 *
 * This includes pass-through rails (both endpoints outside the window) and
 * rails entering from above the window. Rendering them with window-relative
 * endpoints is what keeps long-running branches continuous while scrolling.
 */
export function visibleEdges(
  allRows: readonly GraphRow[],
  start: number,
  end: number,
  rowIndexByHash: ReadonlyMap<string, number> = indexRowsByHash(allRows),
): VisibleEdge[] {
  const edges: VisibleEdge[] = [];
  for (let sourceIndex = 0; sourceIndex < allRows.length && sourceIndex < end; sourceIndex += 1) {
    const row = allRows[sourceIndex];
    if (!row) continue;
    (row.connections ?? []).forEach((connection, edgeIndex) => {
      const targetIndex = rowIndexByHash.get(connection.toHash);
      if (!edgeIntersectsWindow(sourceIndex, targetIndex, start, end)) return;
      edges.push({
        sourceIndex,
        edgeIndex,
        toHash: connection.toHash,
        toLane: connection.toLane,
        kind: connection.kind,
        targetIndex,
      });
    });
  }
  return edges;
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
