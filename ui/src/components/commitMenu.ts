/**
 * Helpers for the Timeline's commit context menu (GIT-74).
 *
 * Kept free of React imports so the viewport-clamping behaviour can be unit
 * tested without mounting the virtualized timeline.
 */

/** Rough footprint of the menu (title + eight actions); used to keep it on-screen. */
export const COMMIT_MENU_WIDTH = 230;
export const COMMIT_MENU_HEIGHT = 360;

/** Clamp a fixed-position menu to the viewport, mirroring `Sidebar.tsx`. */
export function clampCommitMenuPosition(
  x: number,
  y: number,
  viewportWidth: number,
  viewportHeight: number,
  width = COMMIT_MENU_WIDTH,
  height = COMMIT_MENU_HEIGHT,
): { left: number; top: number } {
  return {
    left: Math.max(0, Math.min(x, Math.max(0, viewportWidth - width))),
    top: Math.max(0, Math.min(y, Math.max(0, viewportHeight - height))),
  };
}

/**
 * Copy text through the async clipboard API, falling back to a temporary
 * textarea for hosts/webviews where that API is unavailable.
 */
export async function copyCommitText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Permission denied or API unavailable — try the legacy path below.
  }
  if (typeof document === 'undefined') return false;

  const textarea = document.createElement('textarea');
  const previousFocus = document.activeElement as HTMLElement | null;
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  // WebKit scrolls the page to a fixed textarea unless it is pinned at 0,0.
  textarea.style.top = '0';
  textarea.style.left = '0';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  let copied = false;
  try {
    copied = document.execCommand('copy');
  } catch {
    copied = false;
  }
  document.body.removeChild(textarea);
  // Keep keyboard navigation on the element the user was on before copying.
  previousFocus?.focus?.();
  return copied;
}
