/** GIT-107: tests for the VS Code Activity Bar sidebar webview. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { execFileSync } from 'node:child_process';

import { activate, deactivate } from '../src/extension';
import type { RpcClient } from '../src/rpcClient';
import { buildSidebarHtml, GitClientSidebarView, SIDEBAR_VIEW_ID } from '../src/sidebarView';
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

function fakeRpc(results: Record<string, unknown>): RpcClient {
  return {
    call: (method: string) => Promise.resolve(results[method] ?? null),
    dispose: () => undefined,
  } as unknown as RpcClient;
}

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i += 1) await Promise.resolve();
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

test('sidebar HTML enforces a strict nonce CSP and escapes repository names', () => {
  const html = buildSidebarHtml(
    [
      {
        path: '/tmp/<repo>',
        name: '<script>alert(1)</script>',
        branch: 'main',
        detached: false,
        unborn: false,
        ahead: 2,
        behind: 1,
        staged: 3,
        unstaged: 4,
        untracked: 0,
        hasConflicts: true,
        operation: 'merge',
      },
    ],
    'abc123==',
  );
  assert.match(html, /default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-abc123==';/);
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /data-action="openFullView"/);
  assert.match(html, /data-action="openRepo"/);
  assert.match(html, /3 staged/);
  assert.match(html, /4 changes/);
  assert.match(html, /conflicts/);
  assert.match(html, /↑2/);
  assert.match(html, /↓1/);

  const empty = buildSidebarHtml([], 'nonce');
  assert.match(empty, /Open a Git repository in VS Code/);
});

test('activate registers the sidebar provider alongside the open command', () => {
  window.registeredViews.clear();
  activate({
    extensionUri: Uri.file('/extension'),
    extensionMode: 1,
    subscriptions: [],
  } as never);
  const registered = window.registeredViews.get(SIDEBAR_VIEW_ID);
  assert.ok(registered, 'sidebar provider must be registered on activation');
  const options = registered.options as { webviewOptions?: { retainContextWhenHidden?: boolean } };
  assert.equal(options.webviewOptions?.retainContextWhenHidden, true);
  deactivate();
});

test('resolveWebviewView lists valid workspace repos and refreshes on messages/events', async () => {
  const repo = makeGitRepo('demo');
  const plain = join(dirname(repo), 'plain');
  mkdirSync(plain, { recursive: true });
  workspace.workspaceFolders = [
    { uri: Uri.file(repo) },
    { uri: Uri.file(plain) },
  ];
  commands.executed.length = 0;

  const provider = new GitClientSidebarView(
    fakeRpc({
      open_repository: {
        snapshot: {
          path: repo,
          name: 'demo',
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
        },
      },
    }),
  );
  const view = new FakeWebviewView();
  provider.resolveWebviewView(view as never);
  await flush();

  assert.equal(view.webview.options.enableScripts, true);
  assert.match(view.webview.html, /demo/);
  assert.match(view.webview.html, /1 staged/);
  assert.match(view.webview.html, /1 changes/);
  assert.equal((view.webview.html.match(/class="repo"/g) ?? []).length, 1);

  view.webview.fire({ type: 'openFullView' });
  view.webview.fire({ type: 'openRepo', path: repo });
  await flush();
  assert.equal(commands.executed.length, 2);
  assert.ok(commands.executed.every((entry) => entry.command === 'overlyCaffeinatedGit.open'));

  view.webview.html = '';
  view.webview.fire({ type: 'refresh' });
  await flush();
  assert.match(view.webview.html, /demo/);

  view.webview.html = '';
  workspace.changeWorkspaceFolders();
  await flush();
  assert.match(view.webview.html, /demo/);

  view.setVisible(false);
  view.webview.html = '';
  view.setVisible(true);
  await flush();
  assert.match(view.webview.html, /demo/);

  view.dispose();
  workspace.workspaceFolders = undefined;
});
