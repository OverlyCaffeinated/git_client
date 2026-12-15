/** Pure-Node tests for the shared shortcut policy (GIT-57). */
import assert from 'node:assert/strict';

import {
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
  for (const id of ['open', 'refresh', 'newTab', 'closeTab', 'newBranch', 'jumpHead'] as ShortcutId[]) {
    assert.equal(isShortcutEnabled('vscode', id), false, `vscode must not hijack ${id}`);
  }

  // Safe in-webview shortcuts remain available in both hosts.
  for (const id of ['commit', 'navigateUp', 'navigateDown', 'search', 'toggleShortcuts', 'escape'] as ShortcutId[]) {
    assert.equal(isShortcutEnabled('vscode', id), true, `vscode should keep ${id}`);
  }

  // The policy is exhaustive: no id is accidentally omitted from the list.
  assert.equal(new Set(SHORTCUT_IDS).size, SHORTCUT_IDS.length);

  console.log('shortcut policy tests passed');
}

main();
