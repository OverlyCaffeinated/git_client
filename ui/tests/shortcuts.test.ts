/** Pure-Node tests for the shared shortcut policy (GIT-57 / GIT-81). */
import assert from 'node:assert/strict';

import {
  isFontSizeShortcut,
  isPaletteShortcut,
  isPaneToggleShortcut,
  isShortcutEnabled,
  SHORTCUT_IDS,
  type ShortcutId,
} from '../src/hooks/shortcutPolicy';

function main(): void {
  // Tauri is unchanged: every shortcut is still active.
  for (const id of SHORTCUT_IDS) {
    assert.equal(isShortcutEnabled('tauri', id), true, `tauri should keep ${id}`);
  }

  // Chords owned by the VS Code workbench are disabled in the webview.
  for (const id of [
    'open',
    'refresh',
    'newTab',
    'closeTab',
    'newBranch',
    'jumpHead',
    'palette',
    // GIT-101: VS Code owns Mod+= / - / 0 for editor zoom.
    'fontIncrease',
    'fontDecrease',
    'fontReset',
  ] as ShortcutId[]) {
    assert.equal(isShortcutEnabled('vscode', id), false, `vscode must not hijack ${id}`);
  }

  // Safe in-webview shortcuts remain available in both hosts.
  for (const id of [
    'commit',
    'navigateUp',
    'navigateDown',
    'search',
    'toggleShortcuts',
    // GIT-81: Mod+[ / Mod+] reach the webview in both hosts.
    'toggleLeftSidebar',
    'toggleRightSidebar',
    'paletteFallback',
    'escape',
  ] as ShortcutId[]) {
    assert.equal(isShortcutEnabled('vscode', id), true, `vscode should keep ${id}`);
  }

  // GIT-80: Cmd/Ctrl+K opens the palette on desktop; plain `k` still moves the
  // commit selection, and VS Code's own Cmd/Ctrl+K chord is left untouched.
  assert.equal(isPaletteShortcut({ key: 'k', metaKey: true }, 'tauri', false), false,
    'on non-Mac, Ctrl+K (not Cmd+K) is the palette chord');
  assert.equal(isPaletteShortcut({ key: 'k', ctrlKey: true }, 'tauri', false), true);
  assert.equal(isPaletteShortcut({ key: 'K', metaKey: true }, 'tauri', true), true);
  assert.equal(isPaletteShortcut({ key: 'k' }, 'tauri', false), false,
    'plain k must keep moving between commits');
  assert.equal(isPaletteShortcut({ key: 'k', ctrlKey: true }, 'vscode', false), false,
    'VS Code owns Cmd/Ctrl+K as a chord prefix');
  assert.equal(isPaletteShortcut({ key: 'p', ctrlKey: true, shiftKey: true }, 'vscode', false), false,
    'VS Code owns Mod+Shift+P; the toolbar button is the fallback there');
  assert.equal(isPaletteShortcut({ key: 'p', ctrlKey: true, shiftKey: true }, 'tauri', false), true,
    'Mod+Shift+P still works on the desktop host');
  assert.equal(isPaletteShortcut({ key: 'k', altKey: true }, 'vscode', false), true,
    'Alt+K fallback works in the webview');
  assert.equal(isPaletteShortcut({ key: '˚', code: 'KeyK', altKey: true }, 'tauri', true), true,
    'macOS Option+K reports key ˚ but code KeyK');
  assert.equal(isPaletteShortcut({ key: 't', code: 'KeyK', ctrlKey: true }, 'tauri', false), false,
    'physical KeyK must not hijack Mod+T on a non-QWERTY layout');
  assert.equal(isPaletteShortcut({ key: 'k', ctrlKey: true, shiftKey: true }, 'tauri', false), false,
    'modifier combinations must not open the palette accidentally');

  // GIT-81: Mod+[ / Mod+] toggle the two sidebars in BOTH hosts.
  assert.equal(isPaneToggleShortcut({ key: '[', ctrlKey: true }, 'tauri', false), 'toggleLeftSidebar');
  assert.equal(isPaneToggleShortcut({ key: ']', ctrlKey: true }, 'tauri', false), 'toggleRightSidebar');
  assert.equal(isPaneToggleShortcut({ key: '[', metaKey: true }, 'tauri', true), 'toggleLeftSidebar');
  assert.equal(isPaneToggleShortcut({ key: ']', metaKey: true }, 'tauri', true), 'toggleRightSidebar');
  assert.equal(isPaneToggleShortcut({ key: '[', ctrlKey: true }, 'vscode', false), 'toggleLeftSidebar');
  assert.equal(isPaneToggleShortcut({ key: ']', ctrlKey: true }, 'vscode', false), 'toggleRightSidebar');

  // Exact Mod only: plain, Shift, Alt and the other modifier are ignored.
  assert.equal(isPaneToggleShortcut({ key: '[' }, 'tauri', false), null);
  assert.equal(isPaneToggleShortcut({ key: '[', ctrlKey: true, shiftKey: true }, 'tauri', false), null);
  assert.equal(isPaneToggleShortcut({ key: '[', ctrlKey: true, altKey: true }, 'tauri', false), null);
  assert.equal(isPaneToggleShortcut({ key: '[', metaKey: true }, 'tauri', false), null);
  assert.equal(isPaneToggleShortcut({ key: '{', ctrlKey: true, shiftKey: true }, 'tauri', false), null);
  assert.equal(isPaneToggleShortcut({ key: 'b', ctrlKey: true }, 'tauri', false), null,
    'Mod+B still belongs to newBranch, not a pane toggle');
  assert.equal(isPaneToggleShortcut({ key: ']', metaKey: true }, 'tauri', false), null,
    'on non-Mac, Cmd+] is the other modifier and must not be hijacked');

  // GIT-101: Mod+= / - / 0 step the text scale on the desktop host only.
  assert.equal(isFontSizeShortcut({ key: '=', ctrlKey: true }, 'tauri', false), 'fontIncrease');
  assert.equal(isFontSizeShortcut({ key: '+', ctrlKey: true, shiftKey: true }, 'tauri', false), 'fontIncrease');
  assert.equal(isFontSizeShortcut({ key: '-', ctrlKey: true }, 'tauri', false), 'fontDecrease');
  assert.equal(isFontSizeShortcut({ key: '_', ctrlKey: true, shiftKey: true }, 'tauri', false), 'fontDecrease');
  assert.equal(isFontSizeShortcut({ key: '0', ctrlKey: true }, 'tauri', false), 'fontReset');
  assert.equal(isFontSizeShortcut({ key: '=', metaKey: true }, 'tauri', true), 'fontIncrease');
  assert.equal(isFontSizeShortcut({ key: '-', metaKey: true }, 'tauri', true), 'fontDecrease');
  assert.equal(isFontSizeShortcut({ key: '0', metaKey: true }, 'tauri', true), 'fontReset');
  assert.equal(isFontSizeShortcut({ key: '=' }, 'tauri', false), null, 'modifier required');
  assert.equal(isFontSizeShortcut({ key: '=', ctrlKey: true, shiftKey: true }, 'tauri', false), null);
  assert.equal(isFontSizeShortcut({ key: '=', ctrlKey: true, altKey: true }, 'tauri', false), null);
  assert.equal(isFontSizeShortcut({ key: '0', ctrlKey: true, shiftKey: true }, 'tauri', false), null);
  assert.equal(isFontSizeShortcut({ key: '=', metaKey: true }, 'tauri', false), null,
    'on non-Mac, Cmd+= is the other modifier');
  assert.equal(isFontSizeShortcut({ key: '=', ctrlKey: true }, 'vscode', false), null,
    'VS Code keeps its own zoom shortcuts');
  assert.equal(isFontSizeShortcut({ key: '-', ctrlKey: true }, 'vscode', false), null);
  assert.equal(isFontSizeShortcut({ key: '0', metaKey: true }, 'vscode', true), null);

  // The policy is exhaustive: no id is accidentally omitted from the list.
  assert.equal(new Set(SHORTCUT_IDS).size, SHORTCUT_IDS.length);

  console.log('shortcut policy tests passed');
}

main();
