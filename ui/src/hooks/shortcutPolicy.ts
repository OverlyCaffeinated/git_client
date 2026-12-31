/**
 * Single source of truth for which keyboard shortcuts are active in a host.
 *
 * The VS Code workbench receives several chords before the webview does (and
 * uses others for its own commands), so the shared UI must neither intercept
 * them nor advertise them in the shortcuts cheat sheet. Tauri keeps every
 * shortcut exactly as before.
 *
 * Kept intentionally free of React/host imports so both the keyboard hook, the
 * overlay and plain Node tests can use it without pulling in host adapters.
 */

export type ShortcutHostKind = 'tauri' | 'vscode';

export type ShortcutId =
  | 'open'
  | 'refresh'
  | 'newTab'
  | 'closeTab'
  | 'newBranch'
  | 'jumpHead'
  | 'commit'
  | 'navigateUp'
  | 'navigateDown'
  | 'search'
  | 'toggleShortcuts'
  | 'toggleLeftSidebar'
  | 'toggleRightSidebar'
  | 'toggleCommandLog'
  | 'palette'
  | 'paletteFallback'
  | 'fontIncrease'
  | 'fontDecrease'
  | 'fontReset'
  | 'escape';

/** Every id, handy for exhaustive tests and overlays. */
export const SHORTCUT_IDS: readonly ShortcutId[] = [
  'open',
  'refresh',
  'newTab',
  'closeTab',
  'newBranch',
  'jumpHead',
  'commit',
  'navigateUp',
  'navigateDown',
  'search',
  'toggleShortcuts',
  'toggleLeftSidebar',
  'toggleRightSidebar',
  'toggleCommandLog',
  'palette',
  'paletteFallback',
  'fontIncrease',
  'fontDecrease',
  'fontReset',
  'escape',
];

/**
 * Mod-based single-key chords reserved or intercepted by the VS Code workbench:
 *   O  open file / quick open    R  reload window
 *   T  new terminal tab          W  close editor/tab
 *   B  toggle primary side bar   H  find/replace
 *   K  chord prefix (Cmd/Ctrl+K opens the VS Code command palette in two steps)
 *
 * The safe in-webview shortcuts (j/k, arrows, ?, Esc, Mod+Enter and the
 * palette fallbacks) stay enabled in both hosts.
 */
const VSCODE_DISABLED: ReadonlySet<ShortcutId> = new Set<ShortcutId>([
  'open',
  'refresh',
  'newTab',
  'closeTab',
  'newBranch',
  'jumpHead',
  // Ctrl/Cmd+Shift+L is "select all occurrences" in the VS Code workbench.
  'toggleCommandLog',
  'palette',
  // VS Code owns Ctrl/Cmd+= / - / 0 for editor/workbench zoom.
  'fontIncrease',
  'fontDecrease',
  'fontReset',
]);

export function isShortcutEnabled(hostKind: ShortcutHostKind, id: ShortcutId): boolean {
  return hostKind !== 'vscode' || !VSCODE_DISABLED.has(id);
}

/** Cmd on macOS / Ctrl elsewhere, with a DOM-free fallback for Node tests. */
export function detectMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  const platform = navigator.platform ?? '';
  const userAgent = navigator.userAgent ?? '';
  return /mac|iphone|ipad|ipod/i.test(platform) || /macintosh|mac os x/i.test(userAgent);
}

/** Small structural view of a keyboard event; plain objects work in tests. */
export interface KeyState {
  key: string;
  /** Physical key code; macOS Option+K emits `˚` rather than `k` as `key`. */
  code?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
}

/**
 * True for the command-palette chords the webview may claim:
 *  - Mod+K (primary; suppressed in VS Code so its chord still works)
 *  - Alt+K (working fallback in both hosts)
 *  - Mod+Shift+P (Tauri only; VS Code's workbench claims it globally, so the
 *    palette toolbar button is the fallback there)
 *
 * Plain `k` is intentionally NOT a palette chord — it already moves the
 * commit selection, and requiring a modifier keeps that navigation intact.
 */
export function isPaletteShortcut(
  event: KeyState,
  hostKind: ShortcutHostKind,
  isMac = detectMacPlatform(),
): boolean {
  const mod = isMac ? !!event.metaKey : !!event.ctrlKey;
  const otherMod = isMac ? !!event.ctrlKey : !!event.metaKey;
  const key = event.key.toLowerCase();
  const keyK = key === 'k';
  // Option+K on macOS reports key `˚` (U+02DA), so only the Alt branch uses
  // the layout-independent `code`. Mod+K keeps following the active layout.
  const altKeyK = keyK || event.code === 'KeyK';

  if (mod && !otherMod && !event.shiftKey && !event.altKey && keyK) {
    return isShortcutEnabled(hostKind, 'palette');
  }
  if (mod && !otherMod && !!event.shiftKey && !event.altKey && key === 'p') {
    // The VS Code workbench intercepts Mod+Shift+P before the webview sees it;
    // the toolbar button and Alt+K are the working fallbacks there.
    return hostKind !== 'vscode' && isShortcutEnabled(hostKind, 'paletteFallback');
  }
  return !mod && !otherMod && !event.shiftKey && !!event.altKey && altKeyK
    ? isShortcutEnabled(hostKind, 'paletteFallback')
    : false;
}

/**
 * Mod+[ / Mod+] toggle the sidebars (GIT-81). Unlike Mod+B (already bound to
 * newBranch in Tauri and owned by the workbench in VS Code), these brackets
 * reach the webview in both hosts, so both shortcuts stay enabled everywhere.
 * The exact `event.key` is required: Shift/Alt alter the produced character on
 * many layouts and must never trigger a layout toggle.
 */
export function isPaneToggleShortcut(
  event: KeyState,
  hostKind: ShortcutHostKind,
  isMac = detectMacPlatform(),
): 'toggleLeftSidebar' | 'toggleRightSidebar' | null {
  const mod = isMac ? !!event.metaKey : !!event.ctrlKey;
  const otherMod = isMac ? !!event.ctrlKey : !!event.metaKey;
  if (!mod || otherMod || event.shiftKey || event.altKey) return null;
  if (event.key === '[' && isShortcutEnabled(hostKind, 'toggleLeftSidebar')) {
    return 'toggleLeftSidebar';
  }
  if (event.key === ']' && isShortcutEnabled(hostKind, 'toggleRightSidebar')) {
    return 'toggleRightSidebar';
  }
  return null;
}

/**
 * Ctrl/Cmd+Shift+L toggles the Git command log drawer (GIT-94). It is a
 * distinct chord (not a single-key mod action) so it can be checked before the
 * `!shiftKey` guard in the keyboard hook. VS Code owns Ctrl+Shift+L for
 * "select all occurrences", so policy disables the chord in that host and the
 * command palette / toolbar button become the way in.
 */
export function isCommandLogShortcut(
  event: KeyState,
  hostKind: ShortcutHostKind,
  isMac = detectMacPlatform(),
): boolean {
  if (!isShortcutEnabled(hostKind, 'toggleCommandLog')) return false;
  const mod = isMac ? !!event.metaKey : !!event.ctrlKey;
  const otherMod = isMac ? !!event.ctrlKey : !!event.metaKey;
  if (!mod || otherMod || !event.shiftKey || event.altKey) return false;
  return event.key.toLowerCase() === 'l' || event.code === 'KeyL';
}

/**
 * GIT-101: Cmd/Ctrl+= / - / 0 step the UI text scale on the Tauri desktop.
 * Exact Mod only (Shift is tolerated for the `+` / `_` shifted key symbols on
 * US layouts). VS Code reserves these chords for its own zoom, so policy
 * disables all three in the webview and never calls preventDefault there.
 */
export function isFontSizeShortcut(
  event: KeyState,
  hostKind: ShortcutHostKind,
  isMac = detectMacPlatform(),
): 'fontIncrease' | 'fontDecrease' | 'fontReset' | null {
  const mod = isMac ? !!event.metaKey : !!event.ctrlKey;
  const otherMod = isMac ? !!event.ctrlKey : !!event.metaKey;
  if (!mod || otherMod || event.altKey) return null;
  const key = event.key;
  const code = event.code;

  let id: 'fontIncrease' | 'fontDecrease' | 'fontReset' | null = null;
  if (key === '=' || key === '+' || code === 'Equal') {
    if (!event.shiftKey || key === '+') id = 'fontIncrease';
  } else if (key === '-' || key === '_' || code === 'Minus') {
    if (!event.shiftKey || key === '_') id = 'fontDecrease';
  } else if (key === '0' || code === 'Digit0' || code === 'Numpad0') {
    if (!event.shiftKey) id = 'fontReset';
  }
  return id && isShortcutEnabled(hostKind, id) ? id : null;
}
