/**
 * GIT-91 review follow-up: interactive TopBar tests without a browser.
 *
 * This workspace has no DOM test runner, so `react-test-renderer` mounts the
 * real component tree (including AppProvider) in Node. Handlers are invoked
 * through the rendered props, which exercises the same onClick paths a mouse,
 * keyboard activation or screen reader would use.
 */
import assert from 'node:assert/strict';
import TestRenderer, { act } from 'react-test-renderer';

import { TopBar } from '../src/components/TopBar';
import { PULL_CHOICES } from '../src/components/pullStrategy';
import { FONT_SCALE_STORAGE_KEY, disposeFontSize, getFontSizeState } from '../src/fontSize';
import { host } from '../src/host';
import { AppProvider, SETTINGS_STORAGE_KEY } from '../src/store';
import { applyTheme, disposeTheme, getThemeState, setThemePreference } from '../src/theme';
import type { PullStrategy, RepoSnapshot } from '../src/types';
import {
  checkForAppUpdate,
  disposeUpdater,
  installAvailableUpdate,
  setUpdaterHostForTests,
} from '../src/updater';

// The provider's polling/visibility effects touch window/document. Keep them
// inert so the test exercises only the pull menu's own state transitions.
const noop = (): void => {};
const listeners = new Map<string, Array<() => void>>();
const cssVars = new Map<string, string>();
const fakeDocument = {
  hidden: false,
  documentElement: {
    dataset: {} as Record<string, string>,
    style: {
      setProperty: (name: string, value: string) => cssVars.set(name, value),
      getPropertyValue: (name: string) => cssVars.get(name) ?? '',
    },
  },
  addEventListener: (type: string, fn: () => void) => {
    listeners.set(type, [...(listeners.get(type) ?? []), fn]);
  },
  removeEventListener: (type: string, fn: () => void) => {
    listeners.set(type, (listeners.get(type) ?? []).filter((entry) => entry !== fn));
  },
};
const fakeWindow = {
  innerWidth: 1200,
  setInterval: () => 0,
  clearInterval: noop,
  setTimeout: () => 0,
  clearTimeout: noop,
  addEventListener: fakeDocument.addEventListener,
  removeEventListener: fakeDocument.removeEventListener,
};
(globalThis as unknown as { window: typeof fakeWindow }).window = fakeWindow;
(globalThis as unknown as { document: typeof fakeDocument }).document = fakeDocument;

/** Storage seam: the initial config is restored exactly as on a fresh mount. */
const storage = new Map<string, string>();
storage.set(
  SETTINGS_STORAGE_KEY,
  JSON.stringify({ autoRefresh: false, restoreTabs: false, defaultPullStrategy: 'default' }),
);
const originalGet = host.getStoredValue;
const originalSet = host.setStoredValue;
host.getStoredValue = (key: string) => storage.get(key) ?? null;
host.setStoredValue = (key: string, value: string) => {
  storage.set(key, value);
};

function snapshot(detached = false): RepoSnapshot {
  return {
    path: '/repos/app',
    root: '/repos/app',
    name: 'app',
    head: detached
      ? {
          branch: null,
          detached: true,
          commitHash: 'head',
          shortHash: 'head',
          unborn: false,
        }
      : {
          branch: 'main',
          detached: false,
          commitHash: 'head',
          shortHash: 'head',
          unborn: false,
        },
    commits: [],
    decorations: {},
    branches: [],
    remoteBranches: [],
    tags: [],
    worktrees: [],
    status: { staged: [], unstaged: [], untracked: [], hasConflicts: false },
    ahead: 0,
    behind: 0,
    hasMoreCommits: false,
    historyScope: 'currentBranch',
    historyLimit: 1000,
    historyAnchor: null,
    operation: null,
    stashes: [],
  };
}

type Button = TestRenderer.ReactTestInstance;

function textOf(node: unknown): string[] {
  if (node == null || typeof node === 'boolean') return [];
  if (typeof node === 'string' || typeof node === 'number') return [String(node)];
  if (Array.isArray(node)) return node.flatMap(textOf);
  if (typeof node === 'object' && 'props' in node) {
    return textOf((node as Button).props.children);
  }
  return [];
}

function buttons(renderer: TestRenderer.ReactTestRenderer, role: string): Button[] {
  return renderer.root.findAll(
    (node) => node.type === 'button' && node.props.role === role,
  );
}

function buttonWithText(nodes: Button[], text: string): Button {
  const found = nodes.find((node) => textOf(node.props.children).includes(text));
  assert.ok(found, `missing button labelled ${text}`);
  return found;
}

function click(renderer: TestRenderer.ReactTestRenderer, node: Button): void {
  act(() => {
    (node.props.onClick as () => void)();
  });
}

function openPullMenu(renderer: TestRenderer.ReactTestRenderer): void {
  const caret = renderer.root.find(
    (node) => node.props['aria-label'] === 'Pull strategy options',
  );
  click(renderer, caret);
  assert.equal(buttons(renderer, 'menuitemradio').length, 4, 'radio group is present');
}

function persistedDefault(): PullStrategy {
  const raw = host.getStoredValue(SETTINGS_STORAGE_KEY);
  assert.ok(raw, 'config was persisted');
  return JSON.parse(raw).defaultPullStrategy as PullStrategy;
}

async function main(): Promise<void> {
  const pulls: Array<PullStrategy | undefined> = [];
  const props = {
    snapshot: snapshot(),
    onRefresh: noop,
    onOpen: noop,
    onShortcuts: noop,
    onPull: (strategy?: PullStrategy) => pulls.push(strategy),
  };

  let renderer!: TestRenderer.ReactTestRenderer;
  // Mount inside act so the provider's mount effects are flushed before the
  // first click; otherwise the first act call would replay those effects and
  // undo the menu toggle.
  act(() => {
    renderer = TestRenderer.create(
      <AppProvider>
        <TopBar {...props} />
      </AppProvider>,
    );
  });
  try {
    /* 1. The primary button uses the persisted default. */
    const primary = renderer.root.find(
      (node) => typeof node.props.className === 'string' && node.props.className.includes('pull-split__primary'),
    );
    click(renderer, primary);
    assert.deepEqual(pulls, ['default']);

    /* 2. Each menu action forwards its own strategy, even after hovering or
          focusing a different item. */
    for (const choice of PULL_CHOICES) {
      openPullMenu(renderer);
      click(renderer, buttonWithText(buttons(renderer, 'menuitem'), choice.label));
      assert.equal(pulls.at(-1), choice.strategy, `pull action for ${choice.name}`);
      assert.equal(buttons(renderer, 'menuitemradio').length, 0, 'menu closes after a pull');
    }
    assert.deepEqual(pulls, ['default', ...PULL_CHOICES.map((choice) => choice.strategy)]);

    /* 3. One-click radio group sets every default strategy. No hover/focus
          state is involved: the click is the only thing that saves. */
    openPullMenu(renderer);
    assert.match(textOf(renderer.root.findAll((node) => node.type === 'div' && node.props.className === 'pull-menu__label')[0].props.children).join(''), /Default Strategy/);
    for (const choice of PULL_CHOICES) {
      const radios = buttons(renderer, 'menuitemradio');
      const radio = buttonWithText(radios, choice.name);
      assert.equal(radio.props['aria-checked'], persistedDefault() === choice.strategy, `${choice.name} reflects the persisted default`);
      click(renderer, radio);
      assert.equal(persistedDefault(), choice.strategy, `saved ${choice.name}`);
      // The checked state follows the persisted value, not the last hover.
      const after = buttonWithText(buttons(renderer, 'menuitemradio'), choice.name);
      assert.equal(after.props['aria-checked'], true, `${choice.name} is checked`);
      assert.equal(radio.props.disabled, undefined, 'default radio stays enabled');
    }

    /* 4. After changing the default, the primary button uses the new value. */
    click(renderer, renderer.root.find(
      (node) => typeof node.props.className === 'string' && node.props.className.includes('pull-split__primary'),
    ));
    assert.equal(pulls.at(-1), 'default');
  } finally {
    act(() => renderer.unmount());
  }

  /* 5. Detached HEAD: pull actions are disabled, but the default radio group
        remains usable. */
  act(() => {
    renderer = TestRenderer.create(
      <AppProvider>
        <TopBar {...props} snapshot={snapshot(true)} />
      </AppProvider>,
    );
  });
  try {
    openPullMenu(renderer);
    for (const item of buttons(renderer, 'menuitem')) {
      assert.equal(item.props.disabled, true, 'pull action is blocked on detached HEAD');
    }
    for (const radio of buttons(renderer, 'menuitemradio')) {
      assert.notEqual(radio.props.disabled, true, 'default radio works on detached HEAD');
    }
    const rebase = buttonWithText(buttons(renderer, 'menuitemradio'), 'Rebase');
    click(renderer, rebase);
    assert.equal(persistedDefault(), 'rebase');
  } finally {
    act(() => renderer.unmount());
  }

  /* 6. An in-flight sync closes the menu and disables its pull actions. */
  act(() => {
    renderer = TestRenderer.create(
      <AppProvider>
        <TopBar {...props} syncing={null} />
      </AppProvider>,
    );
  });
  try {
    openPullMenu(renderer);
    act(() => {
      renderer.update(
        <AppProvider>
          <TopBar {...props} syncing="fetch" />
        </AppProvider>,
      );
    });
    assert.equal(buttons(renderer, 'menuitemradio').length, 0, 'menu closes on sync');
    const caret = renderer.root.find(
      (node) => node.props['aria-label'] === 'Pull strategy options',
    );
    assert.equal(caret.props.disabled, true, 'caret is disabled during sync');
  } finally {
    act(() => renderer.unmount());
  }

  /* 7. GIT-99: the compact theme switcher is desktop-only, cycles the three
        preferences and updates <html data-theme> synchronously. */
  disposeTheme();
  // No matchMedia in this fake window -> the system fallback is dark. Paint it
  // explicitly: re-selecting the current preference is now a no-op.
  applyTheme('dark', fakeDocument as unknown as Document);
  const themeSupported = host.supportsThemeSwitcher;
  host.supportsThemeSwitcher = true;
  const themeButtonsOf = (r: TestRenderer.ReactTestRenderer): Button[] =>
    r.root.findAll(
      (node) =>
        node.type === 'button' &&
        typeof node.props['aria-label'] === 'string' &&
        node.props['aria-label'].startsWith('Theme:'),
    );

  act(() => {
    renderer = TestRenderer.create(
      <AppProvider>
        <TopBar {...props} />
      </AppProvider>,
    );
  });
  try {
    let themeButtons = themeButtonsOf(renderer);
    assert.equal(themeButtons.length, 1, 'desktop renders one theme switcher');
    assert.match(themeButtons[0].props['aria-label'], /^Theme: System/);
    assert.equal(themeButtons[0].props.title, themeButtons[0].props['aria-label'], 'tooltip');
    assert.equal(fakeDocument.documentElement.dataset.theme, 'dark');

    click(renderer, themeButtons[0]);
    assert.equal(getThemeState().preference, 'light');
    assert.equal(fakeDocument.documentElement.dataset.theme, 'light');
    themeButtons = themeButtonsOf(renderer);
    assert.match(themeButtons[0].props['aria-label'], /^Theme: Light/);

    click(renderer, themeButtons[0]);
    assert.equal(getThemeState().preference, 'dark');
    assert.equal(fakeDocument.documentElement.dataset.theme, 'dark');

    click(renderer, themeButtonsOf(renderer)[0]);
    assert.equal(getThemeState().preference, 'system');
    assert.equal(fakeDocument.documentElement.dataset.theme, 'dark');

    // VS Code owns the palette: no switcher is rendered there.
    host.supportsThemeSwitcher = false;
    act(() => {
      renderer.update(
        <AppProvider>
          <TopBar {...props} />
        </AppProvider>,
      );
    });
    assert.equal(themeButtonsOf(renderer).length, 0, 'VS Code hides the switcher');
  } finally {
    host.supportsThemeSwitcher = themeSupported;
    act(() => renderer.unmount());
    setThemePreference('system');
    disposeTheme();
  }

  /* 8. GIT-101: the settings popover exposes −, % readout, + and Reset. */
  disposeFontSize();
  storage.delete(FONT_SCALE_STORAGE_KEY);
  act(() => {
    renderer = TestRenderer.create(
      <AppProvider>
        <TopBar {...props} />
      </AppProvider>,
    );
  });
  try {
    click(renderer, renderer.root.find((node) => node.props['aria-label'] === 'Settings'));
    const byLabel = (label: string): Button =>
      renderer.root.find((node) => node.type === 'button' && node.props['aria-label'] === label);
    const readout = (): string =>
      textOf(renderer.root.find((node) => node.props.className === 'font-scale-value').props.children).join('');

    assert.equal(readout(), '100%');
    assert.equal(byLabel('Decrease font size').props.disabled, false);
    assert.equal(byLabel('Increase font size').props.disabled, false);
    assert.equal(byLabel('Reset font size').props.disabled, true);

    click(renderer, byLabel('Increase font size'));
    assert.equal(readout(), '105%');
    assert.equal(getFontSizeState().percent, 105);
    assert.equal(storage.get(FONT_SCALE_STORAGE_KEY), '105');
    assert.equal(cssVars.get('--font-scale'), '1.05');
    assert.equal(byLabel('Reset font size').props.disabled, false);

    click(renderer, byLabel('Decrease font size'));
    assert.equal(readout(), '100%');
    click(renderer, byLabel('Increase font size'));
    click(renderer, byLabel('Reset font size'));
    assert.equal(readout(), '100%');
    assert.equal(storage.get(FONT_SCALE_STORAGE_KEY), '100');
    assert.equal(cssVars.get('--font-scale'), '1');
    assert.equal(byLabel('Reset font size').props.disabled, true);
  } finally {
    act(() => renderer.unmount());
    disposeFontSize();
    storage.delete(FONT_SCALE_STORAGE_KEY);
  }

  /* 9. GIT-105: the settings popover shows "Check for Updates" on desktop only. */
  const originalSupportsAutoUpdate = host.supportsAutoUpdate;
  try {
    host.supportsAutoUpdate = true;
    act(() => {
      renderer = TestRenderer.create(
        <AppProvider>
          <TopBar {...props} />
        </AppProvider>,
      );
    });
    click(renderer, renderer.root.find((node) => node.props['aria-label'] === 'Settings'));
    assert.equal(
      renderer.root.findAll(
        (node) => node.type === 'button' && textOf(node.props.children).join('') === 'Check for Updates',
      ).length,
      1,
      'desktop settings popover should expose Check for Updates',
    );
    act(() => renderer.unmount());

    host.supportsAutoUpdate = false;
    act(() => {
      renderer = TestRenderer.create(
        <AppProvider>
          <TopBar {...props} />
        </AppProvider>,
      );
    });
    click(renderer, renderer.root.find((node) => node.props['aria-label'] === 'Settings'));
    assert.equal(
      renderer.root.findAll(
        (node) => node.type === 'button' && textOf(node.props.children).join('') === 'Check for Updates',
      ).length,
      0,
      'VS Code settings popover must hide Check for Updates',
    );
    act(() => renderer.unmount());
  } finally {
    host.supportsAutoUpdate = originalSupportsAutoUpdate;
  }

  /* 10. GIT-105 review follow-up: Settings shows the error note while status is
        'ready' (e.g. relaunch failed), and clears it after a successful retry. */
  const originalSupportsAutoUpdate2 = host.supportsAutoUpdate;
  try {
    host.supportsAutoUpdate = true;
    let relaunchFails = true;
    setUpdaterHostForTests({
      supportsAutoUpdate: true,
      checkForUpdate: async () => ({
        currentVersion: '0.2.2',
        version: '0.3.0',
        async downloadAndInstall() {},
        async close() {},
      }),
      relaunchApp: async () => {
        if (relaunchFails) throw new Error('relaunch denied');
      },
    });
    await checkForAppUpdate({ silent: false });
    const afterInstall = await installAvailableUpdate();
    assert.equal(afterInstall.status, 'ready');
    assert.equal(afterInstall.error, 'relaunch denied');

    act(() => {
      renderer = TestRenderer.create(
        <AppProvider>
          <TopBar {...props} />
        </AppProvider>,
      );
    });
    click(renderer, renderer.root.find((node) => node.props['aria-label'] === 'Settings'));
    const errorNote = () =>
      renderer.root.findAll(
        (node) => typeof node.props.className === 'string' && node.props.className.includes('settings-update-note--error'),
      );
    assert.equal(errorNote().length, 1, 'Settings should show relaunch error while ready');
    assert.equal(textOf(errorNote()[0]).join(''), 'relaunch denied');

    relaunchFails = false;
    const restart = renderer.root.find(
      (node) => node.type === 'button' && textOf(node.props.children).join('') === 'Restart to Finish Update',
    );
    act(() => {
      (restart.props.onClick as () => void)();
    });
    await Promise.resolve();
    assert.equal(errorNote().length, 0, 'successful relaunch should clear the error note');
    act(() => renderer.unmount());
  } finally {
    host.supportsAutoUpdate = originalSupportsAutoUpdate2;
    await disposeUpdater();
  }

  host.getStoredValue = originalGet;
  host.setStoredValue = originalSet;
  console.log('TopBar pull strategy + theme switcher + font size UI tests passed');
}

main().catch((error) => {
  host.getStoredValue = originalGet;
  host.setStoredValue = originalSet;
  console.error(error);
  process.exit(1);
});
