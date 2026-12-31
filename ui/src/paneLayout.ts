/**
 * Pure, DOM-free workspace layout helpers (GIT-81, GIT-102).
 *
 * The three-pane workspace used to keep its width maths, grid template and
 * host-storage parsing inside `App.tsx`, where they could only be exercised by
 * a running browser. Keeping them here lets plain Node tests cover every
 * visibility combination and the Full Diff sidebar fit without React, a DOM or
 * a host adapter.
 */

export const LEFT_WIDTH_KEY = 'git.panes.leftWidth';
export const RIGHT_WIDTH_KEY = 'git.panes.rightWidth';
export const LEFT_VISIBLE_KEY = 'git.panes.leftVisible';
export const RIGHT_VISIBLE_KEY = 'git.panes.rightVisible';

export const LEFT_MIN = 200;
export const LEFT_MAX = 420;
export const RIGHT_MIN = 300;
export const RIGHT_MAX = 700;
export const CENTER_MIN = 340;
export const HANDLE_WIDTH = 6;
/* .workspace has four 1px gaps between its five tracks when both panes show. */
export const GAP_TOTAL = 4;
/* Spare room for borders/rounding so the grid never overflows the viewport. */
export const LAYOUT_BUFFER = 24;
/* Both panes need 200 + 6 + 340 + 6 + 300 + 4 = 856px. */
export const LAYOUT_MIN = LEFT_MIN + RIGHT_MIN + CENTER_MIN + HANDLE_WIDTH * 2 + GAP_TOTAL;

/* GIT-102: Full Diff modal's changed-files sidebar and its resize handle. */
export const FULL_DIFF_SIDEBAR_WIDTH_KEY = 'git.fullDiff.sidebarWidth';
export const FULL_DIFF_SIDEBAR_DEFAULT = 300;
export const FULL_DIFF_SIDEBAR_MIN = 180;
export const FULL_DIFF_SIDEBAR_MAX = 600;
export const FULL_DIFF_MAIN_MIN = 360;

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export interface LayoutOverhead {
  /** Total width of the rendered resize handles. */
  handles: number;
  /** Total width of the 1px grid gaps (two per visible sidebar). */
  gaps: number;
  /** Combined minimum width of the visible sidebars. */
  minimumSides: number;
  /** Smallest window that can show the visible panes at their minimums. */
  layoutMin: number;
}

/**
 * A hidden sidebar contributes no handle and no gaps: CSS Grid ignores a
 * `display: none` item, leaving `2 * visibleSidebars` gaps between the tracks
 * that are actually rendered (4, 2 or 0).
 */
export function layoutOverhead(leftVisible: boolean, rightVisible: boolean): LayoutOverhead {
  const visibleCount = (leftVisible ? 1 : 0) + (rightVisible ? 1 : 0);
  const handles = visibleCount * HANDLE_WIDTH;
  const gaps = visibleCount * 2;
  const minimumSides = (leftVisible ? LEFT_MIN : 0) + (rightVisible ? RIGHT_MIN : 0);
  return {
    handles,
    gaps,
    minimumSides,
    layoutMin: CENTER_MIN + minimumSides + handles + gaps,
  };
}

/**
 * Keep the displayed pane widths inside the window. A hidden sidebar gets a
 * displayed width of zero but its persisted width is left untouched, so it is
 * restored unchanged when the user shows it again. Persisted widths stay
 * unchanged (they remain valid when the window widens); only the widths used
 * by the grid are temporarily reduced when necessary.
 */
export function fitWidths(
  left: number,
  right: number,
  windowWidth: number,
  leftVisible = true,
  rightVisible = true,
): [number, number] {
  const l = clamp(left, LEFT_MIN, LEFT_MAX);
  const r = clamp(right, RIGHT_MIN, RIGHT_MAX);
  const { handles, gaps, layoutMin } = layoutOverhead(leftVisible, rightVisible);

  if (windowWidth <= layoutMin) {
    return [leftVisible ? LEFT_MIN : 0, rightVisible ? RIGHT_MIN : 0];
  }

  const maxSides = windowWidth - CENTER_MIN - handles - gaps - LAYOUT_BUFFER;
  let overflow = (leftVisible ? l : 0) + (rightVisible ? r : 0) - maxSides;
  if (overflow <= 0) return [leftVisible ? l : 0, rightVisible ? r : 0];

  // Reduce the detail pane first, then the sidebar, never below their minimums.
  const rightShrink = rightVisible ? Math.min(r - RIGHT_MIN, overflow) : 0;
  const fittedRight = rightVisible ? r - rightShrink : 0;
  overflow -= rightShrink;
  const leftShrink = leftVisible ? Math.min(l - LEFT_MIN, overflow) : 0;
  return [leftVisible ? l - leftShrink : 0, fittedRight];
}

/**
 * Build the grid tracks from the visible panes only: a hidden pane leaves no
 * stray 1px border gap and no draggable separator track behind.
 */
export function workspaceGridColumns(
  left: number,
  right: number,
  leftVisible = true,
  rightVisible = true,
): string {
  const center = `minmax(${CENTER_MIN}px, 1fr)`;
  const handle = `${HANDLE_WIDTH}px`;
  if (leftVisible && rightVisible) {
    return `${left}px ${handle} ${center} ${handle} ${right}px`;
  }
  if (leftVisible) return `${left}px ${handle} ${center}`;
  if (rightVisible) return `${center} ${handle} ${right}px`;
  return center;
}

/** Storage seam so the parsing stays pure and Node-testable. */
export type StoredValueReader = (key: string) => string | null;

/** `getStoredValue` returns strings; anything other than the exact literals falls back. */
export function parseStoredBoolean(raw: string | null | undefined, fallback = true): boolean {
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  return fallback;
}

/** Read a persisted visibility flag, tolerating missing or unavailable storage. */
export function storedBoolean(
  key: string,
  read: StoredValueReader,
  fallback = true,
): boolean {
  try {
    return parseStoredBoolean(read(key), fallback);
  } catch {
    return fallback;
  }
}

/**
 * Clamp the *displayed* Full Diff sidebar width so the diff pane always keeps
 * `FULL_DIFF_MAIN_MIN`. The caller keeps the unclamped preference in state and
 * storage, so a temporarily narrow window never destroys the user's setting.
 */
export function fitFullDiffSidebarWidth(width: number, containerWidth: number): number {
  const sidebar = clamp(width, FULL_DIFF_SIDEBAR_MIN, FULL_DIFF_SIDEBAR_MAX);
  if (!Number.isFinite(containerWidth)) return sidebar;
  // If even the minimums cannot fit, keep the sidebar at its minimum rather
  // than collapsing it to zero or returning a negative track size.
  const available = containerWidth - FULL_DIFF_MAIN_MIN - HANDLE_WIDTH;
  if (available < FULL_DIFF_SIDEBAR_MIN) return FULL_DIFF_SIDEBAR_MIN;
  return Math.min(sidebar, available);
}

/** Grid tracks for the Full Diff body: sidebar, draggable handle, main pane. */
export function fullDiffGridColumns(sidebarWidth: number): string {
  return `${sidebarWidth}px ${HANDLE_WIDTH}px minmax(0, 1fr)`;
}

/** Read the persisted Full Diff sidebar width; missing/corrupt values fall back. */
export function storedFullDiffSidebarWidth(read: StoredValueReader): number {
  try {
    const raw = read(FULL_DIFF_SIDEBAR_WIDTH_KEY);
    if (raw === null || raw.trim() === '') return FULL_DIFF_SIDEBAR_DEFAULT;
    const value = Number(raw);
    return Number.isFinite(value)
      ? clamp(value, FULL_DIFF_SIDEBAR_MIN, FULL_DIFF_SIDEBAR_MAX)
      : FULL_DIFF_SIDEBAR_DEFAULT;
  } catch {
    return FULL_DIFF_SIDEBAR_DEFAULT;
  }
}
