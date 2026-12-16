/**
 * Shared, host-agnostic clipboard helper (GIT-100).
 *
 * Kept free of React and host imports so both Tauri desktop and the VS Code
 * webview use the same implementation, and so the dual-path behaviour can be
 * unit tested in plain Node without a DOM.
 */

/**
 * Copy text through the async clipboard API, falling back to a temporary
 * textarea for hosts/webviews where that API is unavailable or blocked.
 * Resolves to whether a copy succeeded.
 */
export async function copyTextToClipboard(text: string): Promise<boolean> {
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
