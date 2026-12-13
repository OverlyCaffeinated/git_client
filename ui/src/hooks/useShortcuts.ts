import { useEffect, useRef } from 'react';

export interface ShortcutHandlers {
  onOpen?: () => void;
  onRefresh?: () => void;
  onNewBranch?: () => void;
  onCommit?: () => void;
  onJumpHead?: () => void;
  onNewTab?: () => void;
  onCloseTab?: () => void;
  onToggleShortcuts?: () => void;
  onEscape?: () => void;
  onNavigate?: (delta: number) => void;
  /**
   * Workspace shortcuts are suppressed while this is false (e.g. when a modal
   * owns the keyboard). Escape stays active so the modal can still be closed.
   * Defaults to true.
   */
  enabled?: boolean;
}

function detectMac(): boolean {
  if (typeof navigator === 'undefined') return false;
  const platform = navigator.platform ?? '';
  const userAgent = navigator.userAgent ?? '';
  return /mac|iphone|ipad|ipod/i.test(platform) || /macintosh|mac os x/i.test(userAgent);
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof HTMLElement === 'undefined' || !(target instanceof HTMLElement)) {
    return false;
  }
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.closest('input, textarea, select, [contenteditable], [contenteditable="true"]') !== null;
}

/**
 * Global keyboard shortcuts. Mod is Cmd on macOS and Ctrl elsewhere.
 *
 * Shortcuts never fire while the user is typing in an input, textarea, select,
 * or contenteditable element — with two intentional exceptions:
 *  - Esc always fires (so overlays can be closed and selections cleared),
 *    even when `enabled` is false.
 *  - Ctrl/Cmd+Enter inside the commit composer is handled by the composer
 *    itself, which stops propagation so this hook cannot double-submit.
 *
 * Mod shortcuts require the exact Mod (no Shift/Alt) combination, and plain
 * navigation keys require no modifier at all, so browser/OS chords such as
 * Cmd+Shift+R or Ctrl+J are never hijacked.
 *
 * When `enabled` is false (either via the second argument or `handlers.enabled`,
 * e.g. when a modal or shortcuts overlay is open) every shortcut except Esc is
 * suppressed so background actions cannot fire behind a dialog. Esc remains
 * active so the active dialog can still be dismissed.
 */
export function useShortcuts(handlers: ShortcutHandlers, enabled = true): void {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const isMac = useRef(detectMac()).current;

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const current = handlersRef.current;

      // Esc works everywhere, including inside fields and while shortcuts
      // are otherwise disabled, so a modal can always be dismissed.
      if (event.key === 'Escape') {
        current.onEscape?.();
        return;
      }

      // A modal (e.g. shortcuts cheat sheet or branch dialog) owns the keyboard while open.
      if (!enabled || current.enabled === false) return;

      // Never hijack typing. Navigation and '?' must reach the field normally.
      if (isEditableTarget(event.target)) return;

      const mod = isMac ? event.metaKey : event.ctrlKey;

      // Requiring !shiftKey keeps browser/OS chords (Cmd+Shift+R, Cmd+Shift+O,
      // ...) out of the single-key mod actions.
      if (mod && !event.shiftKey && !event.altKey && !(isMac ? event.ctrlKey : event.metaKey)) {
        switch (event.key.toLowerCase()) {
          case 'o':
            event.preventDefault();
            current.onOpen?.();
            return;
          case 'r':
            event.preventDefault();
            current.onRefresh?.();
            return;
          case 'b':
            event.preventDefault();
            current.onNewBranch?.();
            return;
          case 'enter':
            event.preventDefault();
            current.onCommit?.();
            return;
          case 'h':
            event.preventDefault();
            current.onJumpHead?.();
            return;
          case 't':
            event.preventDefault();
            current.onNewTab?.();
            return;
          case 'w':
            event.preventDefault();
            current.onCloseTab?.();
            return;
          default:
            break;
        }
      }

      if (!event.ctrlKey && !event.metaKey && !event.altKey && (event.key === '?' || (event.key === '/' && event.shiftKey))) {
        event.preventDefault();
        current.onToggleShortcuts?.();
        return;
      }

      // On macOS `mod` is Cmd only; check Ctrl explicitly as well so Ctrl+J /
      // Ctrl+K (browser downloads / search) never move the commit selection.
      if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
        if (event.key === 'ArrowDown' || event.key.toLowerCase() === 'j') {
          event.preventDefault();
          current.onNavigate?.(1);
          return;
        }
        if (event.key === 'ArrowUp' || event.key.toLowerCase() === 'k') {
          event.preventDefault();
          current.onNavigate?.(-1);
          return;
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isMac, enabled]);
}

export default useShortcuts;
