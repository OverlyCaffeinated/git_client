/** Pure-Node tests for the shared shortcut policy and keyboard hook (GIT-57 / GIT-81 / GIT-101). */
import assert from 'node:assert/strict';
import * as React from 'react';
import TestRenderer, { act } from 'react-test-renderer';

import {
  isFontSizeShortcut,
  isPaletteShortcut,
  isPaneToggleShortcut,
  isShortcutEnabled,
  SHORTCUT_IDS,
  type ShortcutHostKind,
  type ShortcutId,
} from '../src/hooks/shortcutPolicy';
import { useShortcuts, type ShortcutHandlers } from '../src/hooks/useShortcuts';

const keyListeners = new Set<(event: KeyboardEvent) => void>();
const fakeWindow = {
  addEventListener(type: string, fn: (event: KeyboardEvent) => void) {
    if (type === 'keydown') keyListeners.add(fn);
  },
  removeEventListener(type: string, fn: (event: KeyboardEvent) => void) {
    if (type === 'keydown') keyListeners.delete(fn);
  },
};
(globalThis as unknown as { window: typeof fakeWindow }).window = fakeWindow;
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { platform: 'Linux', userAgent: '' },
});

class FakeHTMLElement {
  tagName: string;
  isContentEditable: boolean;
  constructor(tagName: string, isContentEditable = false) {
    this.tagName = tagName;
    this.isContentEditable = isContentEditable;
  }
  closest(selector: string): unknown {
    const editable =
      this.tagName === 'INPUT' ||
      this.tagName === 'TEXTAREA' ||
      this.tagName === 'SELECT' ||
      this.isContentEditable;
    return editable && /^(input|textarea|select|\[contenteditable)/.test(selector) ? this : null;
  }
}
(globalThis as unknown as { HTMLElement: typeof FakeHTMLElement }).HTMLElement = FakeHTMLElement;

interface KeyState {
  key: string;
  code?: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  target?: unknown;
}

function pressKey(state: KeyState): { prevented: boolean } {
  let prevented = false;
  const event = {
    ...state,
    preventDefault: () => {
      prevented = true;
    },
  } as unknown as KeyboardEvent;
  for (const listener of [...keyListeners]) listener(event);
  return { prevented };
}

function mountShortcuts(
  handlers: ShortcutHandlers,
  enabled = true,
  hostKind: ShortcutHostKind = 'tauri',
): () => void {
  const Harness = () => {
    useShortcuts(handlers, enabled, hostKind);
    return React.createElement('div');
  };
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(React.createElement(Harness));
  });
  return () => act(() => renderer.unmount());
}

function hookTests(): void {
  const editableInput = new FakeHTMLElement('INPUT');
  const editableDiv = new FakeHTMLElement('DIV', true);
  const plainDiv = new FakeHTMLElement('DIV');

  /* 1. Desktop zoom chords work while a modal owns the keyboard (GIT-101
        review fix), while other background shortcuts stay suppressed. */
  {
    let increase = 0;
    let decrease = 0;
    let reset = 0;
    let open = 0;
    let escape = 0;
    const unmount = mountShortcuts(
      {
        enabled: false,
        onFontIncrease: () => { increase += 1; },
        onFontDecrease: () => { decrease += 1; },
        onFontReset: () => { reset += 1; },
        onOpen: () => { open += 1; },
        onEscape: () => { escape += 1; },
      },
      false,
      'tauri',
    );
    try {
      assert.equal(pressKey({ key: '=', ctrlKey: true, target: plainDiv }).prevented, true);
      assert.equal(increase, 1, 'Ctrl+= zooms in through an open modal');
      assert.equal(pressKey({ key: '-', ctrlKey: true, target: plainDiv }).prevented, true);
      assert.equal(decrease, 1, 'Ctrl+- zooms out through an open modal');
      assert.equal(pressKey({ key: '0', ctrlKey: true, target: plainDiv }).prevented, true);
      assert.equal(reset, 1, 'Ctrl+0 resets zoom through an open modal');
      assert.equal(pressKey({ key: 'o', ctrlKey: true, target: plainDiv }).prevented, false);
      assert.equal(open, 0, 'modal still suppresses background shortcuts');
      pressKey({ key: 'Escape', target: plainDiv });
      assert.equal(escape, 1, 'Escape still dismisses the modal');
    } finally {
      unmount();
    }
  }

  /* 2. Zoom chords also work while focus is in an input or contenteditable
        element; typing keys and other Mod shortcuts still reach the field. */
  {
    let increase = 0;
    let decrease = 0;
    let reset = 0;
    let open = 0;
    let navigate = 0;
    const unmount = mountShortcuts({
      onFontIncrease: () => { increase += 1; },
      onFontDecrease: () => { decrease += 1; },
      onFontReset: () => { reset += 1; },
      onOpen: () => { open += 1; },
      onNavigate: () => { navigate += 1; },
    });
    try {
      for (const target of [editableInput, editableDiv]) {
        assert.equal(pressKey({ key: '=', ctrlKey: true, target }).prevented, true);
        assert.equal(pressKey({ key: '-', ctrlKey: true, target }).prevented, true);
        assert.equal(pressKey({ key: '0', ctrlKey: true, target }).prevented, true);
        assert.equal(pressKey({ key: 'o', ctrlKey: true, target }).prevented, false);
        assert.equal(pressKey({ key: 'j', target }).prevented, false);
      }
      assert.equal(increase, 2);
      assert.equal(decrease, 2);
      assert.equal(reset, 2);
      assert.equal(open, 0, 'other shortcuts still never hijack typing');
      assert.equal(navigate, 0, 'plain navigation keys still reach editable fields');
    } finally {
      unmount();
    }
  }

  /* 3. VS Code keeps its own zoom chords even when a modal is open or an
        editable field is focused (no handler, no preventDefault). */
  {
    let increase = 0;
    let decrease = 0;
    let reset = 0;
    const unmount = mountShortcuts(
      {
        enabled: false,
        onFontIncrease: () => { increase += 1; },
        onFontDecrease: () => { decrease += 1; },
        onFontReset: () => { reset += 1; },
      },
      false,
      'vscode',
    );
    try {
      for (const target of [plainDiv, editableInput]) {
        assert.equal(pressKey({ key: '=', ctrlKey: true, target }).prevented, false);
        assert.equal(pressKey({ key: '-', ctrlKey: true, target }).prevented, false);
        assert.equal(pressKey({ key: '0', ctrlKey: true, target }).prevented, false);
      }
      assert.equal(increase, 0);
      assert.equal(decrease, 0);
      assert.equal(reset, 0);
    } finally {
      unmount();
    }
  }

  /* 4. On macOS the same chords use Cmd and also work through modals/fields. */
  {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { platform: 'MacIntel', userAgent: 'Mac OS X' },
    });
    let increase = 0;
    let decrease = 0;
    let reset = 0;
    const unmount = mountShortcuts(
      {
        enabled: false,
        onFontIncrease: () => { increase += 1; },
        onFontDecrease: () => { decrease += 1; },
        onFontReset: () => { reset += 1; },
      },
      false,
      'tauri',
    );
    try {
      assert.equal(pressKey({ key: '=', metaKey: true, target: editableInput }).prevented, true);
      assert.equal(pressKey({ key: '-', metaKey: true, target: editableInput }).prevented, true);
      assert.equal(pressKey({ key: '0', metaKey: true, target: editableInput }).prevented, true);
      assert.equal(increase, 1);
      assert.equal(decrease, 1);
      assert.equal(reset, 1);
    } finally {
      unmount();
      Object.defineProperty(globalThis, 'navigator', {
        configurable: true,
        value: { platform: 'Linux', userAgent: '' },
      });
    }
  }
}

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

  hookTests();

  console.log('shortcut policy and hook tests passed');
}

main();
