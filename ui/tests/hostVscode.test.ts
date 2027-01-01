import assert from 'node:assert/strict';

import {
  createVsCodeHost,
  type MessagePortLike,
  type VsCodeApi,
} from '../src/host-vscode.ts';
import type { GitError } from '../src/types.ts';

type MessageListener = (event: { data: unknown }) => void;

/** A tiny `window`-like message port: listeners are synchronous and manual. */
function fakePort() {
  const listeners = new Set<MessageListener>();
  return {
    addEventListener(_type: 'message', listener: MessageListener) {
      listeners.add(listener);
    },
    removeEventListener(_type: 'message', listener: MessageListener) {
      listeners.delete(listener);
    },
    emit(data: unknown) {
      for (const listener of listeners) listener({ data });
    },
    get listenerCount() {
      return listeners.size;
    },
  } satisfies MessagePortLike;
}

/** Counts acquisitions and records every message posted to the extension. */
function fakeApi(initialState: Record<string, unknown> = {}) {
  let state: Record<string, unknown> = { ...initialState };
  let acquisitions = 0;
  const posted: Record<string, unknown>[] = [];
  const api: VsCodeApi = {
    postMessage(message: unknown) {
      posted.push(message as Record<string, unknown>);
    },
    getState<T extends Record<string, unknown>>(): T | undefined {
      return state as T;
    },
    setState(next: Record<string, unknown>) {
      state = { ...next };
    },
  };
  return {
    acquire(): VsCodeApi {
      acquisitions += 1;
      return api;
    },
    posted,
    state: () => state,
    acquisitions: () => acquisitions,
  };
}

async function main(): Promise<void> {
  /* 1. Out-of-order responses resolve the right caller. */
  {
    const port = fakePort();
    const api = fakeApi();
    const host = createVsCodeHost({
      getVsCodeApi: api.acquire,
      getMessagePort: () => port,
    });
    const first = host.invoke<{ value: string }>('get_snapshot', { path: '/repo-a' });
    const second = host.invoke<string>('head_label', { path: '/repo-b' });

    assert.equal(port.listenerCount, 1);
    assert.equal(api.posted.length, 3);
    assert.deepEqual(api.posted[0], { type: 'ready' });
    assert.deepEqual(api.posted[1], {
      type: 'rpc',
      id: 1,
      method: 'get_snapshot',
      params: { path: '/repo-a' },
    });
    assert.deepEqual(api.posted[2], {
      type: 'rpc',
      id: 2,
      method: 'head_label',
      params: { path: '/repo-b' },
    });

    // Reply to the second request first; correlation must use `id`.
    port.emit({ type: 'rpcResult', id: 2, ok: true, result: 'main' });
    port.emit({ type: 'rpcResult', id: 1, ok: true, result: { value: 'snapshot' } });
    assert.deepEqual(await first, { value: 'snapshot' });
    assert.equal(await second, 'main');
    assert.equal(api.acquisitions(), 1); // acquireVsCodeApi() called once

    // Stale/duplicate responses are ignored.
    port.emit({ type: 'rpcResult', id: 1, ok: true, result: 'stale' });
    assert.deepEqual(await first, { value: 'snapshot' });
  }

  /* 2. A failed RPC rejects with the exact serialized GitError. */
  {
    const port = fakePort();
    const api = fakeApi();
    const host = createVsCodeHost({
      getVsCodeApi: api.acquire,
      getMessagePort: () => port,
    });
    const gitError: GitError = {
      kind: 'notARepository',
      message: '/tmp is not a Git repository',
      hint: 'Choose a repository root.',
      details: 'fatal: not a git repository',
      friendly: '/tmp is not a Git repository. Choose a repository root.',
    };
    const request = host.invoke('open_repository', { path: '/tmp' });
    port.emit({ type: 'rpcResult', id: 1, ok: false, error: gitError });

    let rejected: unknown;
    try {
      await request;
      assert.fail('expected the invoke to reject');
    } catch (error) {
      rejected = error;
    }
    assert.deepEqual(rejected, gitError);
    assert.equal((rejected as GitError).kind, 'notARepository');
    assert.equal((rejected as GitError).friendly, gitError.friendly);
    assert.equal((rejected as GitError).hint, gitError.hint);
    assert.equal((rejected as GitError).details, gitError.details);
    assert.equal(rejected instanceof Error, false); // no wrapper/Lossy conversion
  }

  /* 3. Sidebar-style state persists in vscode.setState, preserving other keys. */
  {
    const port = fakePort();
    const api = fakeApi({ 'other.extension': 'keep-me' });
    const host = createVsCodeHost({
      getVsCodeApi: api.acquire,
      getMessagePort: () => port,
    });

    host.setStoredValue('git.panes.leftWidth', '246');
    host.setStoredValue('git.panes.rightWidth', '380');
    assert.deepEqual(api.state(), {
      'other.extension': 'keep-me',
      'git.panes.leftWidth': '246',
      'git.panes.rightWidth': '380',
    });
    assert.equal(host.getStoredValue('git.panes.leftWidth'), '246');
    assert.equal(host.getStoredValue('git.panes.rightWidth'), '380');
    assert.equal(host.getStoredValue('git.panes.missing'), null);
    assert.equal(api.acquisitions(), 1);
  }

  /* 4. Directory dialogs correlate by id and normalize cancellation. */
  {
    const port = fakePort();
    const api = fakeApi();
    const host = createVsCodeHost({
      getVsCodeApi: api.acquire,
      getMessagePort: () => port,
    });
    const first = host.openDirectoryDialog('Open Git repository');
    const second = host.openDirectoryDialog('Pick another');
    assert.deepEqual(api.posted[0], { type: 'ready' });
    assert.deepEqual(api.posted[1], {
      type: 'openDirectoryDialog',
      id: 1,
      title: 'Open Git repository',
    });
    assert.deepEqual(api.posted[2], {
      type: 'openDirectoryDialog',
      id: 2,
      title: 'Pick another',
    });
    port.emit({ type: 'openDirectoryDialogResult', id: 2, ok: true, path: '/second' });
    port.emit({ type: 'openDirectoryDialogResult', id: 1, ok: true, path: null });
    assert.equal(await second, '/second');
    assert.equal(await first, null);
  }

  /* 5. Host events (including ones sent before subscribe) reach listeners. */
  {
    const port = fakePort();
    const api = fakeApi();
    const host = createVsCodeHost({
      getVsCodeApi: api.acquire,
      getMessagePort: () => port,
    });
    port.emit({
      type: 'hostEvent',
      event: { type: 'workspaceFolders', folders: ['/one', ' /two ', ''] },
    });

    const seen: unknown[] = [];
    const unsubscribe = host.subscribeHostEvents((event) => seen.push(event));
    assert.deepEqual(seen, [{ type: 'workspaceFolders', folders: ['/one', '/two'] }]);
    port.emit({ type: 'workspaceFolders', folders: ['/three'] });
    assert.deepEqual(seen[1], { type: 'workspaceFolders', folders: ['/three'] });
    unsubscribe();
    port.emit({ type: 'workspaceFolders', folders: ['/four'] });
    assert.equal(seen.length, 2);
  }

  /* 6. Opening a file forwards the absolute/relative paths and line. */
  {
    const port = fakePort();
    const api = fakeApi();
    const host = createVsCodeHost({
      getVsCodeApi: api.acquire,
      getMessagePort: () => port,
    });
    await host.openFileInEditor?.('/repo', 'src/main.ts', 12);
    assert.deepEqual(api.posted[0], { type: 'ready' });
    assert.deepEqual(api.posted[1], {
      type: 'openFileInEditor',
      repoPath: '/repo',
      relativePath: 'src/main.ts',
      line: 12,
    });
  }

  /* 7. Readiness is announced once, as soon as the message listener attaches. */
  {
    const port = fakePort();
    const api = fakeApi();
    const host = createVsCodeHost({
      getVsCodeApi: api.acquire,
      getMessagePort: () => port,
    });

    // No method call needed: attaching the listener is enough to announce it.
    assert.equal(port.listenerCount, 1);
    assert.deepEqual(api.posted, [{ type: 'ready' }]);

    // Later subscriptions and RPCs never repeat the handshake.
    const unsubscribe = host.subscribeHostEvents(() => {});
    void host.invoke('head_label', { path: '/repo' });
    assert.deepEqual(
      api.posted.filter((message) => message.type === 'ready'),
      [{ type: 'ready' }],
    );

    // A folder pushed on the strength of that handshake is not lost.
    port.emit({ type: 'workspaceFolders', folders: ['/workspace'] });
    const seen: unknown[] = [];
    host.subscribeHostEvents((event) => seen.push(event));
    assert.deepEqual(seen, [{ type: 'workspaceFolders', folders: ['/workspace'] }]);
    unsubscribe();
  }

  /* 8. Config and visibility host events are parsed and replayed on subscribe. */
  {
    const port = fakePort();
    const api = fakeApi();
    const host = createVsCodeHost({
      getVsCodeApi: api.acquire,
      getMessagePort: () => port,
    });

    port.emit({
      type: 'hostEvent',
      event: {
        type: 'config',
        config: {
          pageSize: 250,
          pollIntervalSeconds: 0,
          defaultHistoryScope: 'allBranches',
        },
      },
    });
    port.emit({ type: 'hostEvent', event: { type: 'visibility', visible: false } });

    const seen: unknown[] = [];
    const unsubscribe = host.subscribeHostEvents((event) => seen.push(event));
    assert.deepEqual(seen, [
      {
        type: 'config',
        config: {
          pageSize: 250,
          pollIntervalSeconds: 0,
          defaultHistoryScope: 'allBranches',
        },
      },
      { type: 'visibility', visible: false },
    ]);

    // Later updates arrive live, including the bare (unwrapped) envelope.
    port.emit({ type: 'visibility', visible: true });
    port.emit({
      type: 'config',
      config: {
        pageSize: 5000,
        pollIntervalSeconds: 300,
        defaultHistoryScope: 'currentBranch',
      },
    });
    assert.deepEqual(seen[2], { type: 'visibility', visible: true });
    assert.deepEqual(seen[3], {
      type: 'config',
      config: {
        pageSize: 5000,
        pollIntervalSeconds: 300,
        defaultHistoryScope: 'currentBranch',
      },
    });

    // Malformed fields are ignored instead of crashing the bridge.
    port.emit({ type: 'config', config: { pageSize: 'big' } });
    port.emit({ type: 'visibility', visible: 'yes' });
    assert.equal(seen.length, 4);
    unsubscribe();
  }

  /* 8b. GIT-107: focusRepo events are replayed after workspaceFolders. */
  {
    const port = fakePort();
    const api = fakeApi();
    const host = createVsCodeHost({
      getVsCodeApi: api.acquire,
      getMessagePort: () => port,
    });
    port.emit({ type: 'hostEvent', event: { type: 'workspaceFolders', folders: ['/a', '/b'] } });
    port.emit({ type: 'hostEvent', event: { type: 'focusRepo', path: ' /b ' } });
    port.emit({ type: 'hostEvent', event: { type: 'focusRepo', path: '   ' } });
    const seen: unknown[] = [];
    host.subscribeHostEvents((event) => seen.push(event));
    assert.deepEqual(seen, [
      { type: 'workspaceFolders', folders: ['/a', '/b'] },
      { type: 'focusRepo', path: '/b' },
    ]);
  }

  /* 9. openSettings forwards a request to the extension. */
  {
    const port = fakePort();
    const api = fakeApi();
    const host = createVsCodeHost({
      getVsCodeApi: api.acquire,
      getMessagePort: () => port,
    });
    host.openSettings?.();
    assert.deepEqual(api.posted, [{ type: 'ready' }, { type: 'openSettings' }]);
  }

  /* 10. The editor theme owns the palette: no desktop theme switcher. */
  {
    const port = fakePort();
    const api = fakeApi();
    const host = createVsCodeHost({
      getVsCodeApi: api.acquire,
      getMessagePort: () => port,
    });
    assert.equal(host.kind, 'vscode');
    assert.equal(host.supportsThemeSwitcher, false);
  }

  console.log('host-vscode bridge tests passed');
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
