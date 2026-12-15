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
  'escape',
];

/**
 * Mod-based single-key chords reserved or intercepted by the VS Code workbench:
 *   O  open file / quick open    R  reload window
 *   T  new terminal tab          W  close editor/tab
 *   B  toggle primary side bar   H  find/replace
 *
 * The safe in-webview shortcuts (j/k, arrows, ?, Esc and Mod+Enter for the
 * composer) stay enabled in both hosts.
 */
const VSCODE_DISABLED: ReadonlySet<ShortcutId> = new Set<ShortcutId>([
  'open',
  'refresh',
  'newTab',
  'closeTab',
  'newBranch',
  'jumpHead',
]);

export function isShortcutEnabled(hostKind: ShortcutHostKind, id: ShortcutId): boolean {
  return hostKind !== 'vscode' || !VSCODE_DISABLED.has(id);
}
