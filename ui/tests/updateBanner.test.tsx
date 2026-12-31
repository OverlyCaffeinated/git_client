/**
 * GIT-105 review follow-up: desktop update banner layout and error surfacing.
 *
 * Uses `react-test-renderer` in plain Node (no DOM test runner) to assert the
 * `.app-shell` grid children and the toast paths for failed install/relaunch.
 */
import assert from 'node:assert/strict';
import TestRenderer, { act } from 'react-test-renderer';

import App from '../src/App';
import { host } from '../src/host';
import { AppProvider, SESSION_STORAGE_KEY, SETTINGS_STORAGE_KEY } from '../src/store';
import type { RepoSnapshot } from '../src/types';
import {
  checkForAppUpdate,
  disposeUpdater,
  installAvailableUpdate,
  setUpdaterHostForTests,
  type UpdateState,
} from '../src/updater';

const noop = (): void => {};
const listeners = new Map<string, Array<() => void>>();
const fakeDocument = {
  hidden: false,
  documentElement: {
    dataset: {} as Record<string, string>,
    style: { setProperty: noop, getPropertyValue: () => '' },
  },
  body: { classList: { add: noop, remove: noop } },
  getElementById: () => null,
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

const storage = new Map<string, string>();
const originalGet = host.getStoredValue;
const originalSet = host.setStoredValue;
const originalInvoke = host.invoke;
host.getStoredValue = (key: string) => storage.get(key) ?? null;
host.setStoredValue = (key: string, value: string) => {
  storage.set(key, value);
};

function makeSnapshot(operation: RepoSnapshot['operation'] = null): RepoSnapshot {
  return {
    path: '/repos/app',
    root: '/repos/app',
    name: 'app',
    head: {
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
    operation,
    stashes: [],
  };
}

type Node = TestRenderer.ReactTestInstance;

function classNameOf(node: Node): string {
  return typeof node.props.className === 'string' ? node.props.className : '';
}

function textOf(node: unknown): string[] {
  if (node == null || typeof node === 'boolean') return [];
  if (typeof node === 'string' || typeof node === 'number') return [String(node)];
  if (Array.isArray(node)) return node.flatMap(textOf);
  if (typeof node === 'object' && 'props' in node) {
    return textOf((node as Node).props.children);
  }
  return [];
}

function byText(root: Node, text: string): Node {
  const found = root.findAll(
    (node) => node.type === 'button' && textOf(node.props.children).join('').includes(text),
  );
  assert.ok(found.length > 0, `missing button containing ${text}`);
  return found[0];
}

function shellChildren(root: Node): Node[] {
  const shell = root.find((node) => classNameOf(node).split(' ').includes('app-shell'));
  return shell.children.filter((child): child is Node => typeof child !== 'string');
}

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

async function main(): Promise<void> {
  storage.set(
    SETTINGS_STORAGE_KEY,
    JSON.stringify({ autoRefresh: false, restoreTabs: true, defaultPullStrategy: 'default' }),
  );
  storage.set(SESSION_STORAGE_KEY, JSON.stringify({ paths: ['/repos/app'], activeIndex: 0 }));
  host.invoke = async <T,>(command: string): Promise<T> => {
    if (command === 'validate_path') {
      return { valid: true, path: '/repos/app', root: '/repos/app', reason: null, isEmpty: false } as T;
    }
    if (command === 'open_repository' || command === 'get_snapshot') {
      return makeSnapshot('rebase') as T;
    }
    return makeSnapshot() as T;
  };

  let failInstall = true;
  let failRelaunch = true;
  setUpdaterHostForTests({
    supportsAutoUpdate: true,
    checkForUpdate: async () => ({
      currentVersion: '0.2.2',
      version: '0.3.0',
      async downloadAndInstall() {
        if (failInstall) throw new Error('Invalid encoding in minisign data');
      },
      async close() {},
    }),
    relaunchApp: async () => {
      if (failRelaunch) throw new Error('relaunch denied');
    },
  });

  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(
      <AppProvider>
        <App />
      </AppProvider>,
    );
  });

  try {
    // Wait for the session's validate_path + open_repository requests to land
    // so `operation` is set before asserting the banner layout.
    await flush();
    const initial = checkForAppUpdate({ silent: false });
    const available: UpdateState = await initial;
    assert.equal(available.status, 'available');

    // 1. Update banner only: both banners live in `.app-banners`, and the
    // workspace remains a direct child of `.app-shell` (grid row 3 when no
    // banners, row 4 when any banner is visible).
    let children = shellChildren(renderer.root);
    let bannerWrapper = children.find((child) => classNameOf(child) === 'app-banners');
    assert.ok(bannerWrapper, 'expected .app-banners wrapper');
    assert.equal(
      bannerWrapper.findAll((node) => classNameOf(node).split(' ').includes('update-banner')).length,
      1,
    );
    assert.ok(
      children.some((child) => classNameOf(child).split(' ').includes('workspace')),
      '.workspace must be a direct child of .app-shell',
    );
    assert.ok(
      classNameOf(
        renderer.root.find((node) => classNameOf(node).split(' ').includes('app-shell')),
      ).includes('app-shell--operation'),
      '4-row modifier must be active whenever any banner is visible',
    );

    // 2. Clicking "Update & Restart" on a failed install pushes a toast, so
    // the disappearing banner never swallows the error.
    act(() => {
      (byText(renderer.root, 'Update & Restart').props.onClick as () => void)();
    });
    await flush();
    const installAlert = renderer.root.findAll(
      (node) =>
        node.props.role === 'alert' &&
        textOf(node.props.children).join('').includes('Auto-updates are not configured'),
    );
    assert.ok(installAlert.length > 0, 'install failure should surface an error toast');

    // 3. Both update and operation banners share the single auto-height row.
    // Restore the `available` state (checkForAppUpdate clears the previous error).
    await checkForAppUpdate({ silent: false });
    await flush();
    children = shellChildren(renderer.root);

    bannerWrapper = children.find((child) => classNameOf(child) === 'app-banners');
    assert.ok(bannerWrapper, 'expected .app-banners wrapper');
    assert.equal(
      bannerWrapper.findAll(
        (node) =>
          classNameOf(node).split(' ').includes('operation-banner') &&
          !classNameOf(node).includes('update-banner'),
      ).length,
      1,
      'operation banner should be inside the same wrapper',
    );
    assert.equal(
      bannerWrapper.findAll((node) => classNameOf(node).split(' ').includes('update-banner')).length,
      1,
      'update banner should be inside the same wrapper',
    );
    assert.ok(
      children.some((child) => classNameOf(child).split(' ').includes('workspace')),
      '.workspace must stay a direct child of .app-shell with two banners',
    );

    // 4. Install succeeds, relaunch fails: "Restart Now" surfaces a toast.
    failInstall = false;
    await checkForAppUpdate({ silent: false });
    await flush();
    const ready = await installAvailableUpdate();
    assert.equal(ready.status, 'ready');
    assert.equal(ready.error, 'relaunch denied');
    act(() => {
      (byText(renderer.root, 'Restart Now').props.onClick as () => void)();
    });
    await flush();
    const relaunchAlert = renderer.root.findAll(
      (node) =>
        node.props.role === 'alert' && textOf(node.props.children).join('').includes('relaunch denied'),
    );
    assert.ok(relaunchAlert.length > 0, 'relaunch failure should surface an error toast');
  } finally {
    act(() => renderer.unmount());
    await disposeUpdater();
    host.getStoredValue = originalGet;
    host.setStoredValue = originalSet;
    host.invoke = originalInvoke;
  }

  console.log('update banner layout + error surfacing tests passed');
}

void main().catch((error) => {
  host.getStoredValue = originalGet;
  host.setStoredValue = originalSet;
  host.invoke = originalInvoke;
  console.error(error);
  process.exit(1);
});
