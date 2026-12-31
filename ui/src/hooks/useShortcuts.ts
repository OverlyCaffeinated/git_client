import { useEffect, useRef } from 'react';
import {
  detectMacPlatform,
  isCommandLogShortcut,
  isFontSizeShortcut,
  isPaletteShortcut,
  isPaneToggleShortcut,
  isShortcutEnabled,
  type ShortcutHostKind,
} from './shortcutPolicy';

export interface ShortcutHandlers {
  onOpen?: () => void;
  onRefresh?: () => void;
  onNewBranch?: () => void;
  onCommit?: () => void;
  onJumpHead?: () => void;
  onNewTab?: () => void;
  onCloseTab?: () => void;
  /** Cmd/Ctrl+K (or the VS Code fallbacks) opens the command palette. */
  onPalette?: () => void;
  onToggleShortcuts?: () => void;
  /** Mod+[ / Mod+] show or hide the workspace sidebars (GIT-81). */
  onToggleLeftSidebar?: () => void;
  onToggleRightSidebar?: () => void;
  /** Ctrl/Cmd+Shift+L toggles the Git command log drawer (GIT-94). */
  onToggleCommandLog?: () => void;
  /** GIT-101: Cmd/Ctrl+= / - / 0 step the UI text scale (Tauri only). */
  onFontIncrease?: () => void;
  onFontDecrease?: () => void;
  onFontReset?: () => void;
  /** Focus the commit search field (Mod+F or `/`, GIT-73). */
  onSearch?: () => void;
  onEscape?: () => void;
  onNavigate?: (delta: number) => void;
  /**
   * Workspace shortcuts are suppressed while this is false (e.g. when a modal
   * owns the keyboard). Escape stays active so the modal can still be closed.
   * Defaults to true.
   */
  enabled?: boolean;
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
 * or contenteditable element — with three intentional exceptions:
 *  - Esc always fires (so overlays can be closed and selections cleared),
 *    even when `enabled` is false.
 *  - Ctrl/Cmd+= / - / 0 adjust the UI text scale on the desktop host even
 *    while a modal is open or a field is focused (GIT-101); VS Code's own
 *    zoom chords remain disabled in the webview by the shortcut policy.
 *  - Ctrl/Cmd+Enter inside the commit composer is handled by the composer
 *    itself, which stops propagation so this hook cannot double-submit.
 *
 * Mod shortcuts require the exact Mod (no Shift/Alt) combination, and plain
 * navigation keys require no modifier at all, so browser/OS chords such as
 * Cmd+Shift+R or Ctrl+J are never hijacked. The palette is the intentional
 * exception: Mod+K, Mod+Shift+P and Alt+K are matched by an explicit policy
 * helper before the single-key switch.
 *
 * When `enabled` is false (either via the second argument or `handlers.enabled`,
 * e.g. when a modal or shortcuts overlay is open) every shortcut except Esc and
 * the desktop font-scale chords is suppressed so background actions cannot fire
 * behind a dialog. Esc remains active so the active dialog can still be dismissed.
 *
 * `hostKind` selects the shortcut policy. In a VS Code webview, Mod-based
 * single-key chords owned by the workbench are ignored entirely (no
 * `preventDefault`, so VS Code still handles them), while the safe navigation,
 * '?', Esc and Mod+Enter shortcuts keep working. Tauri defaults to the original,
 * unrestricted behavior.
 */
export function useShortcuts(
  handlers: ShortcutHandlers,
  enabled = true,
  hostKind: ShortcutHostKind = 'tauri',
): void {
  const handlersRef = useRef(handlers);
  handlersRef.current = handlers;
  const hostKindRef = useRef(hostKind);
  hostKindRef.current = hostKind;
  const isMac = useRef(detectMacPlatform()).current;

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const current = handlersRef.current;
      const host = hostKindRef.current;

      // Esc works everywhere, including inside fields and while shortcuts
      // are otherwise disabled, so a modal can always be dismissed.
      if (event.key === 'Escape') {
        if (isShortcutEnabled(host, 'escape')) {
          current.onEscape?.();
          return;
        }
      }

      // GIT-101: font-scale chords stay available while a modal is open or a
      // field is focused. The policy helper already limits them to the desktop
      // host (VS Code owns Mod+= / - / 0 for its own zoom), and they do not
      // conflict with text entry.
      const fontShortcut = isFontSizeShortcut(event, host, isMac);
      if (fontShortcut) {
        event.preventDefault();
        if (fontShortcut === 'fontIncrease') current.onFontIncrease?.();
        else if (fontShortcut === 'fontDecrease') current.onFontDecrease?.();
        else current.onFontReset?.();
        return;
      }

      // A modal (e.g. shortcuts cheat sheet or branch dialog) owns the keyboard while open.
      if (!enabled || current.enabled === false) return;

      // Never hijack typing. Navigation and '?' must reach the field normally.
      if (isEditableTarget(event.target)) return;

      const mod = isMac ? event.metaKey : event.ctrlKey;

      // Command palette. Checked before the single-key chords so Cmd+K cannot
      // be mistaken for anything else, and behind the policy so VS Code's own
      // Cmd+K chord is never swallowed. The fallbacks work in both hosts.
      if (isPaletteShortcut(event, host, isMac)) {
        event.preventDefault();
        current.onPalette?.();
        return;
      }

      // Sidebar toggles are checked before the single-key switch (brackets are
      // not letters, but this keeps their exact-modifier policy in one place).
      const paneToggle = isPaneToggleShortcut(event, host, isMac);
      if (paneToggle) {
        event.preventDefault();
        if (paneToggle === 'toggleLeftSidebar') current.onToggleLeftSidebar?.();
        else current.onToggleRightSidebar?.();
        return;
      }

      // Ctrl/Cmd+Shift+L toggles the activity console (GIT-94). Checked before
      // the single-key switch because it deliberately carries Shift.
      if (isCommandLogShortcut(event, host, isMac)) {
        event.preventDefault();
        current.onToggleCommandLog?.();
        return;
      }

      // Requiring !shiftKey keeps browser/OS chords (Cmd+Shift+R, Cmd+Shift+O,
      // ...) out of the single-key mod actions.
      if (mod && !event.shiftKey && !event.altKey && !(isMac ? event.ctrlKey : event.metaKey)) {
        switch (event.key.toLowerCase()) {
          case 'o':
            if (!isShortcutEnabled(host, 'open')) break;
            event.preventDefault();
            current.onOpen?.();
            return;
          case 'r':
            if (!isShortcutEnabled(host, 'refresh')) break;
            event.preventDefault();
            current.onRefresh?.();
            return;
          case 'b':
            if (!isShortcutEnabled(host, 'newBranch')) break;
            event.preventDefault();
            current.onNewBranch?.();
            return;
          case 'enter':
            if (!isShortcutEnabled(host, 'commit')) break;
            event.preventDefault();
            current.onCommit?.();
            return;
          case 'h':
            if (!isShortcutEnabled(host, 'jumpHead')) break;
            event.preventDefault();
            current.onJumpHead?.();
            return;
          case 'f':
            if (!isShortcutEnabled(host, 'search')) break;
            event.preventDefault();
            current.onSearch?.();
            return;
          case 't':
            if (!isShortcutEnabled(host, 'newTab')) break;
            event.preventDefault();
            current.onNewTab?.();
            return;
          case 'w':
            if (!isShortcutEnabled(host, 'closeTab')) break;
            event.preventDefault();
            current.onCloseTab?.();
            return;
          default:
            break;
        }
      }

      if (!event.ctrlKey && !event.metaKey && !event.altKey && (event.key === '?' || (event.key === '/' && event.shiftKey))) {
        if (isShortcutEnabled(host, 'toggleShortcuts')) {
          event.preventDefault();
          current.onToggleShortcuts?.();
          return;
        }
      }

      // Plain '/' is the modifier-free alias for focusing commit search.
      if (
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey &&
        event.key === '/' &&
        isShortcutEnabled(host, 'search')
      ) {
        event.preventDefault();
        current.onSearch?.();
        return;
      }

      // On macOS `mod` is Cmd only; check Ctrl explicitly as well so Ctrl+J /
      // Ctrl+K (browser downloads / search) never move the commit selection.
      if (!event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
        if (event.key === 'ArrowDown' || event.key.toLowerCase() === 'j') {
          if (isShortcutEnabled(host, 'navigateDown')) {
            event.preventDefault();
            current.onNavigate?.(1);
            return;
          }
        }
        if (event.key === 'ArrowUp' || event.key.toLowerCase() === 'k') {
          if (isShortcutEnabled(host, 'navigateUp')) {
            event.preventDefault();
            current.onNavigate?.(-1);
            return;
          }
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isMac, enabled]);
}

export default useShortcuts;
