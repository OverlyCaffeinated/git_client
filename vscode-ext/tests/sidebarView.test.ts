/** GIT-107: tests for the VS Code Activity Bar sidebar webview. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { after, test } from 'node:test';

import { activate, deactivate } from '../src/extension';
import type { RpcClient } from '../src/rpcClient';
import { asSidebarRepo, buildSidebarHtml, GitClientSidebarView, SIDEBAR_VIEW_ID } from '../src/sidebarView';
import { commands, FakeWebviewView, Uri, window, workspace } from './vscodeMock';

const tempRoots: string[] = [];

after(() => {
  deactivate();
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

function makeGitRepo(name: string): string {
  const root = mkdtempSync(join(tmpdir(), 'ocg-sidebar-'));
  tempRoots.push(root);
  const repo = join(root, name);
  mkdirSync(repo);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  return repo;
}

function fakeRpc(handler: (method: string, params: Record<string, unknown>) => Promise<unknown>): RpcClient {
  return {
    call: (method: string, params: Record<string, unknown>) => handler(method, params),
    dispose: () => undefined,
  } as unknown as RpcClient;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 16; i += 1) await Promise.resolve();
}

function lastRepos(view: FakeWebviewView): Array<Record<string, unknown>> {
  const messages = view.webview.posted.filter((post) => post.type === 'repos');
  return (messages[messages.length - 1]?.repos ?? []) as Array<Record<string, unknown>>;
}

test('manifest contributes an Activity Bar container and sidebar webview', () => {
  const raw = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8'));
  const container = raw.contributes.viewsContainers.activitybar.find(
    (entry: { id: string }) => entry.id === 'overlyCaffeinatedGit',
  );
  assert.ok(container, 'Activity Bar container must be contributed');
  assert.equal(container.title, 'Overly Caffeinated Git');
  assert.ok(existsSync(join(__dirname, '..', container.icon)), 'Activity Bar icon must exist');

  const view = raw.contributes.views.overlyCaffeinatedGit.find(
    (entry: { id: string }) => entry.id === SIDEBAR_VIEW_ID,
  );
  assert.ok(view, 'sidebar webview must be contributed');
  assert.equal(view.type, 'webview');
  assert.ok(raw.activationEvents.includes(`onView:${SIDEBAR_VIEW_ID}`));
});

test('sidebar HTML enforces a strict nonce CSP with a loading shell and no inline dynamic values', () => {
  const html = buildSidebarHtml('abc123==');
  assert.match(html, /default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-abc123==';/);
  assert.match(html, /Loading repositories…/);
  assert.match(html, /data-action="openFullView"/);
  assert.match(html, /data-action="refresh"/);
  assert.doesNotMatch(html, /innerHTML/);
});

test('asSidebarRepo handles bare snapshots, operation labels and RPC errors', () => {
  const row = asSidebarRepo('/repos/demo', {
    path: '/repos/demo',
    name: 'demo',
    head: { branch: 'main', detached: false, unborn: false },
    ahead: 2,
    behind: 1,
    operation: 'cherryPick',
    status: {
      staged: [{ path: 'a.txt' }],
      unstaged: [],
      untracked: [{ path: 'b.txt' }],
      hasConflicts: true,
    },
  });
  assert.equal(row.name, 'demo');
  assert.equal(row.head, 'main');
  assert.equal(row.sync, '↑2↓1');
  assert.equal(row.staged, 1);
  assert.equal(row.untracked, 1);
  assert.equal(row.hasConflicts, true);
  assert.equal(row.operation, 'cherry-pick');
  assert.equal(row.error, undefined);

  const broken = asSidebarRepo('/repos/broken', null, 'unavailable');
  assert.equal(broken.name, 'broken');
  assert.equal(broken.head, '');
  assert.equal(broken.error, 'unavailable');
});

test('activate registers the sidebar provider and adds it to subscriptions', () => {
  window.registeredViews.clear();
  const subscriptions: Array<{ dispose(): void }> = [];
  activate({
    extensionUri: Uri.file('/extension'),
    extensionMode: 1,
    subscriptions,
  } as never);
  const registered = window.registeredViews.get(SIDEBAR_VIEW_ID);
  assert.ok(registered, 'sidebar provider must be registered on activation');
  const options = registered.options as { webviewOptions?: { retainContextWhenHidden?: boolean } };
  assert.equal(options.webviewOptions?.retainContextWhenHidden, true);
  assert.ok(subscriptions.some((entry) => entry === registered.provider));
  deactivate();
});

test('resolveWebviewView lists valid workspace repos and opens the clicked repo path', async () => {
  const repoA = makeGitRepo('alpha');
  const repoB = makeGitRepo('beta');
  const plain = join(dirname(repoA), 'plain');
  mkdirSync(plain, { recursive: true });
  workspace.workspaceFolders = [
    { uri: Uri.file(repoA) },
    { uri: Uri.file(plain) },
    { uri: Uri.file(repoB) },
  ];
  commands.executed.length = 0;

  const provider = new GitClientSidebarView(
    fakeRpc(async (_method, params) => ({
      path: params.path,
      name: basename(String(params.path)) === 'alpha' ? 'alpha' : 'beta',
      head: { branch: 'main', detached: false, unborn: false },
      ahead: 0,
      behind: 0,
      operation: null,
      status: {
        staged: [{ path: 'a.txt' }],
        unstaged: [],
        untracked: [{ path: 'b.txt' }],
        hasConflicts: false,
      },
    })),
  );
  const view = new FakeWebviewView();
  provider.resolveWebviewView(view as never);
  await flush();

  assert.equal(view.webview.options.enableScripts, true);
  const initialHtml = view.webview.html;
  assert.match(initialHtml, /Loading repositories…/);
  const rows = lastRepos(view);
  assert.equal(rows.length, 2, 'non-git workspace folders must be filtered out');
  assert.equal(rows[0].name, 'alpha');
  assert.equal(rows[0].staged, 1);
  assert.equal(rows[0].unstaged, 0);
  assert.equal(rows[0].untracked, 1);
  assert.equal(rows[1].name, 'beta');

  view.webview.fire({ type: 'openRepo', path: repoB });
  view.webview.fire({ type: 'openFullView' });
  await flush();
  assert.deepEqual(commands.executed, [
    { command: 'overlyCaffeinatedGit.open', args: [repoB] },
    { command: 'overlyCaffeinatedGit.open', args: [] },
  ]);

  // Refresh via message, workspace event and visibility must update via
  // postMessage only, leaving the DOM shell (and thus scroll/focus) intact.
  view.webview.posted.length = 0;
  view.webview.fire({ type: 'refresh' });
  await flush();
  workspace.changeWorkspaceFolders();
  await flush();
  view.setVisible(false);
  view.setVisible(true);
  await flush();
  assert.equal(view.webview.html, initialHtml, 'HTML must not be replaced on refresh');
  assert.ok(view.webview.posted.some((post) => post.type === 'repos'));

  view.dispose();
  workspace.workspaceFolders = undefined;
});

test('stale out-of-order and post-dispose RPC results are ignored', async () => {
  const repoA = makeGitRepo('slow');
  const repoB = makeGitRepo('fast');
  workspace.workspaceFolders = [{ uri: Uri.file(repoA) }, { uri: Uri.file(repoB) }];

  let resolveSlow!: (value: unknown) => void;
  let rpcCalls = 0;
  const provider = new GitClientSidebarView(
    fakeRpc((_method, params) => {
      rpcCalls += 1;
      const path = String(params.path);
      if (path === repoA) {
        return new Promise((resolve) => {
          resolveSlow = resolve;
        });
      }
      return Promise.resolve({ path, name: 'fast' });
    }),
  );

  const view1 = new FakeWebviewView();
  provider.resolveWebviewView(view1 as never);
  // Start a second refresh while the first is still in flight: only the newest
  // generation is allowed to post (interval events use workspaceFolders changes).
  const oldResolve = resolveSlow;
  workspace.changeWorkspaceFolders();
  await flush();
  // Start yet another refresh to make the pending `oldResolve` stale.
  const newestRefresh = provider.refresh();
  const resolveNewest = resolveSlow;
  await flush();
  view1.webview.posted.length = 0;
  oldResolve({ path: repoA, name: 'slow-stale' });
  await flush();
  assert.equal(
    lastRepos(view1).some((row) => row.name === 'slow-stale'),
    false,
    'stale refresh must not overwrite newer results',
  );

  // Disposing mid-flight must stop remaining RPCs and never post to the dead view.
  const pending = provider.refresh();
  const callsBeforeDispose = rpcCalls;
  view1.dispose();
  view1.webview.posted.length = 0;
  await flush();
  assert.equal(rpcCalls, callsBeforeDispose, 'disposed refresh must not issue new RPCs');
  resolveSlow({ path: repoA, name: 'after-dispose' });
  await pending;
  assert.deepEqual(view1.webview.posted, []);
  resolveNewest({ path: repoA, name: 'slow-newest' });
  await newestRefresh;
  workspace.workspaceFolders = undefined;
});

test('re-resolve disposes old listeners and only the current view reacts', async () => {
  const repo = makeGitRepo('resolve');
  workspace.workspaceFolders = [{ uri: Uri.file(repo) }];
  const provider = new GitClientSidebarView(
    fakeRpc(async (_method, params) => ({ path: params.path, name: 'resolve' })),
  );

  const first = new FakeWebviewView();
  provider.resolveWebviewView(first as never);
  await flush();
  const second = new FakeWebviewView();
  provider.resolveWebviewView(second as never);
  await flush();

  // Old view's late dispose must not tear down the new view's listeners.
  first.webview.posted.length = 0;
  second.webview.posted.length = 0;
  first.dispose();
  workspace.changeWorkspaceFolders();
  await flush();
  assert.deepEqual(first.webview.posted, []);
  assert.ok(second.webview.posted.some((post) => post.type === 'repos'));

  second.dispose();
  second.webview.posted.length = 0;
  workspace.changeWorkspaceFolders();
  await flush();
  assert.deepEqual(second.webview.posted, []);
  workspace.workspaceFolders = undefined;
});
