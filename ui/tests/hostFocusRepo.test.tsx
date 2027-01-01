/**
 * GIT-107: startup race between `workspaceFolders` and `focusRepo`.
 *
 * When VS Code's sidebar clicks a non-first repository before the editor panel
 * has opened, both events arrive back-to-back on `ready`. The async
 * `workspaceFolders` loop must not snap the active tab back to the first repo.
 */
import assert from 'node:assert/strict';
import TestRenderer, { act } from 'react-test-renderer';

import { host } from '../src/host';
import { AppProvider, useApp } from '../src/store';
import type { HostEvent } from '../src/host';
import type { RepoSnapshot } from '../src/types';

const noop = (): void => {};
const listeners = new Map<string, Array<() => void>>();
const fakeDocument = {
  hidden: false,
  documentElement: {
    dataset: {} as Record<string, string>,
    style: { setProperty: noop, getPropertyValue: () => '' },
  },
  body: { classList: { add: noop, remove: noop } },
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

const originalInvoke = host.invoke;
const originalSubscribe = host.subscribeHostEvents;

function snapshot(path: string, name: string): RepoSnapshot {
  return {
    path,
    root: path,
    name,
    head: { branch: 'main', detached: false, commitHash: 'head', shortHash: 'head', unborn: false },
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

async function flush(): Promise<void> {
  for (let i = 0; i < 24; i += 1) await Promise.resolve();
}

async function main(): Promise<void> {
  const repoA = '/repos/alpha';
  const repoB = '/repos/beta';
  const pending: Array<{ path: string; resolve: (value: unknown) => void }> = [];

  host.invoke = ((method: string, args?: Record<string, unknown>) => {
    if (method === 'open_repository') {
      const path = String(args?.path ?? '');
      return new Promise((resolve) => pending.push({ path, resolve }));
    }
    return Promise.resolve(null);
  }) as typeof host.invoke;

  let emit!: (event: HostEvent) => void;
  host.subscribeHostEvents = (listener) => {
    emit = listener;
    return () => undefined;
  };

  let activePath: string | null = null;
  function Probe() {
    const { activeTab } = useApp();
    activePath = activeTab.repoPath;
    return null;
  }

  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(
      <AppProvider>
        <Probe />
      </AppProvider>,
    );
  });

  try {
    act(() => {
      emit({ type: 'workspaceFolders', folders: [repoA, repoB] });
      emit({ type: 'focusRepo', path: repoB });
    });
    assert.equal(pending.length, 2, 'workspaceFolders + focusRepo RPCs started');
    assert.equal(pending[0].path, repoA);
    assert.equal(pending[1].path, repoB);

    // Resolve the first folder, letting the workspaceFolders loop start its own
    // second RPC for repoB while focusRepo's openRepo RPC is still in flight.
    act(() => {
      pending.shift()?.resolve(snapshot(repoA, 'alpha'));
    });
    await flush();
    assert.equal(pending[0].path, repoB);

    // The workspaceFolders loop finishes (its second RPC resolves first).
    act(() => {
      pending.shift()?.resolve(snapshot(repoB, 'beta'));
    });
    await flush();
    assert.equal(activePath, repoB, 'focusRepo must win over first-folder default');

    // The focusRepo openRepo RPC settling later must keep the same selection.
    act(() => {
      pending.shift()?.resolve(snapshot(repoB, 'beta'));
    });
    await flush();
    assert.equal(activePath, repoB);
  } finally {
    act(() => renderer.unmount());
    host.invoke = originalInvoke;
    host.subscribeHostEvents = originalSubscribe;
  }

  console.log('host focusRepo startup race tests passed');
}

void main().catch((error) => {
  host.invoke = originalInvoke;
  host.subscribeHostEvents = originalSubscribe;
  console.error(error);
  process.exit(1);
});
