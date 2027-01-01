/** Unit tests for GitClientPanel's HTML, asset paths and singleton lifecycle. */
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { GitClientPanel } from '../src/webviewPanel';
import type { RpcClient } from '../src/rpcClient';
import {
  commands,
  Uri,
  window,
  workspace,
  type FakePanel,
  type FakeWebview,
} from './vscodeMock';

const tempRoots: string[] = [];

after(() => {
  GitClientPanel.disposeCurrent();
  for (const root of tempRoots) rmSync(root, { recursive: true, force: true });
});

/** Create a fake extension with a built bundle in `media/` or `media/assets/`. */
function makeExtension(nested: boolean): string {
  const root = mkdtempSync(join(tmpdir(), 'ocg-panel-'));
  tempRoots.push(root);
  const dir = nested ? join(root, 'media', 'assets') : join(root, 'media');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'app-abc123.js'), 'console.log(1);');
  writeFileSync(join(dir, 'style-abc123.css'), 'body{}');
  return root;
}

function rpc(): RpcClient {
  return { call: () => Promise.resolve(), dispose: () => undefined } as unknown as RpcClient;
}

/** Clear the fake VS Code call log before an openFile test. */
function resetCalls(): void {
  window.warnings.length = 0;
  window.editors.length = 0;
  workspace.opened.length = 0;
}

/** Deliver an openFileInEditor message and let the async handler settle. */
async function openFile(view: FakeWebview, message: Record<string, unknown>): Promise<void> {
  view.fire({ type: 'openFileInEditor', ...message });
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

/** Show the panel and return the underlying fake webview panel. */
function show(extensionPath: string): FakePanel {
  GitClientPanel.show(Uri.file(extensionPath), rpc());
  return window.panels[window.panels.length - 1];
}

test('CSP directives use single quotes and keep the HTML attribute intact', () => {
  GitClientPanel.disposeCurrent();
  const html = show(makeExtension(true)).webview.html;

  assert.match(html, /default-src 'none';/);
  assert.match(html, /style-src vscode-webview:\/\/root 'unsafe-inline';/);
  assert.match(html, /script-src 'nonce-[A-Za-z0-9+/=]+';/);
  assert.doesNotMatch(html, /"(?:none|unsafe-inline|nonce-)/);

  // With double-quoted directives this capture stops at `content="default-src "`.
  const policy = html.match(/content="([^"]*)"/)?.[1] ?? '';
  assert.ok(policy.includes("default-src 'none';"));
  assert.ok(policy.includes("style-src vscode-webview://root 'unsafe-inline';"));
  assert.ok(policy.includes("script-src 'nonce-"));
  GitClientPanel.disposeCurrent();
});

test('asset URIs use the directory findAssets actually discovered', () => {
  GitClientPanel.disposeCurrent();

  const nested = show(makeExtension(true)).webview.html;
  assert.match(nested, /\/media\/assets\/app-abc123\.js/);
  assert.match(nested, /\/media\/assets\/style-abc123\.css/);
  GitClientPanel.disposeCurrent();

  const flat = show(makeExtension(false)).webview.html;
  assert.match(flat, /\/media\/app-abc123\.js/);
  assert.doesNotMatch(flat, /\/media\/assets\//);
  GitClientPanel.disposeCurrent();
});

test('ready pushes config and visibility before workspace folders (no startup retries)', async () => {
  GitClientPanel.disposeCurrent();
  const view = show(makeExtension(true)).webview;

  assert.deepEqual(view.posted, [], 'no blind startup retry posts');

  view.fire({ type: 'ready' });
  await Promise.resolve();
  assert.deepEqual(view.posted, [
    {
      type: 'hostEvent',
      event: {
        type: 'config',
        config: {
          pageSize: 1000,
          pollIntervalSeconds: 5,
          defaultHistoryScope: 'currentBranch',
          defaultPullStrategy: 'default',
        },
      },
    },
    { type: 'hostEvent', event: { type: 'visibility', visible: true } },
    { type: 'hostEvent', event: { type: 'workspaceFolders', folders: [] } },
  ]);
  GitClientPanel.disposeCurrent();
});

test('setting and view-state changes are pushed live to the webview', async () => {
  GitClientPanel.disposeCurrent();
  workspace.configuration = {};
  const panel = show(makeExtension(true));
  const view = panel.webview;
  view.fire({ type: 'ready' });
  await Promise.resolve();
  view.posted.length = 0;

  // getConfiguration('overlyCaffeinatedGit').get(key) uses unprefixed keys.
  workspace.configuration['pageSize'] = 250;
  workspace.configuration['pollIntervalSeconds'] = 0;
  workspace.configuration['defaultHistoryScope'] = 'allBranches';
  workspace.configuration['defaultPullStrategy'] = 'rebase';
  workspace.changeConfiguration('gitClient');
  await Promise.resolve();
  assert.deepEqual(view.posted, [
    {
      type: 'hostEvent',
      event: {
        type: 'config',
        config: {
          pageSize: 250,
          pollIntervalSeconds: 0,
          defaultHistoryScope: 'allBranches',
          defaultPullStrategy: 'rebase',
        },
      },
    },
  ]);

  // An unknown strategy must never reach the webview as an actionable value.
  view.posted.length = 0;
  workspace.configuration['defaultPullStrategy'] = 'bogus';
  workspace.changeConfiguration('gitClient');
  await Promise.resolve();
  assert.deepEqual(view.posted[0], {
    type: 'hostEvent',
    event: {
      type: 'config',
      config: {
        pageSize: 250,
        pollIntervalSeconds: 0,
        defaultHistoryScope: 'allBranches',
        defaultPullStrategy: 'default',
      },
    },
  });

  // An unrelated settings change must not spam the webview.
  view.posted.length = 0;
  workspace.changeConfiguration('some.other.extension');
  await Promise.resolve();
  assert.deepEqual(view.posted, []);

  // Hidden panels pause polling; returning to the foreground resumes it.
  panel.setVisible(false);
  panel.setVisible(true);
  assert.deepEqual(view.posted, [
    { type: 'hostEvent', event: { type: 'visibility', visible: false } },
    { type: 'hostEvent', event: { type: 'visibility', visible: true } },
  ]);

  workspace.configuration = {};
  GitClientPanel.disposeCurrent();
});

test('openSettings asks VS Code to reveal the extension settings', async () => {
  GitClientPanel.disposeCurrent();
  commands.executed.length = 0;
  const view = show(makeExtension(true)).webview;
  view.fire({ type: 'openSettings' });
  for (let i = 0; i < 5; i++) await Promise.resolve();
  assert.deepEqual(commands.executed, [
    { command: 'workbench.action.openSettings', args: ['overlyCaffeinatedGit'] },
  ]);
  GitClientPanel.disposeCurrent();
});

test('dispose clears the singleton so show() creates a fresh panel', () => {
  GitClientPanel.disposeCurrent();
  const root = makeExtension(true);

  const first = show(root);
  GitClientPanel.disposeCurrent();
  assert.equal(first.disposed, true);

  // A stale singleton would call reveal() on a disposed panel here.
  const second = show(root);
  assert.notEqual(second, first);
  assert.deepEqual(second.revealed, []);

  const again = show(root);
  assert.equal(again, second);
  assert.deepEqual(second.revealed, [1]);
  GitClientPanel.disposeCurrent();
});

test('webviewPanel relies on the ready handshake, not retry timers', () => {
  const source = readFileSync(join(__dirname, '..', 'src', 'webviewPanel.ts'), 'utf8');
  assert.doesNotMatch(source, /setTimeout/);
  assert.doesNotMatch(source, /\[\s*150\s*,\s*600\s*,\s*1500\s*\]/);
  assert.match(source, /case 'ready':/);
});

test('focusRepo targets a specific repo before ready and on an already-open panel', async () => {
  GitClientPanel.disposeCurrent();
  const root = makeExtension(true);
  const first = GitClientPanel.show(Uri.file(root), rpc(), '/repos/B');
  const panel = window.panels[window.panels.length - 1];
  const view = panel.webview;
  assert.deepEqual(view.posted, [], 'focusRepo must wait for the ready handshake');

  view.fire({ type: 'ready' });
  await Promise.resolve();
  const configEvent = view.posted[0];
  const visibilityEvent = view.posted[1];
  const foldersEvent = view.posted[2];
  const focusEvent = view.posted[3];
  assert.equal(configEvent.type, 'hostEvent');
  assert.equal(visibilityEvent.type, 'hostEvent');
  assert.equal(foldersEvent.type, 'hostEvent');
  assert.deepEqual(focusEvent, {
    type: 'hostEvent',
    event: { type: 'focusRepo', path: '/repos/B' },
  });

  // Clicking another repo while the panel is already open sends a new focus event.
  view.posted.length = 0;
  const same = GitClientPanel.show(Uri.file(root), rpc(), '/repos/C');
  assert.equal(same, first);
  assert.deepEqual(panel.revealed, [1]);
  assert.deepEqual(view.posted, [
    { type: 'hostEvent', event: { type: 'focusRepo', path: '/repos/C' } },
  ]);
  GitClientPanel.disposeCurrent();
});

test('manifest places the icon on the command and keeps the palette title short', () => {
  const manifest = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8'));
  // GIT-109: the extension is a normal (non-preview) Marketplace release.
  assert.equal(manifest.preview, undefined);
  const command = manifest.contributes.commands.find(
    (entry: { command: string }) => entry.command === 'overlyCaffeinatedGit.open',
  );
  assert.ok(command);
  assert.equal(command.title, 'Open');
  assert.equal(command.category, 'Overly Caffeinated Git');
  assert.equal(command.icon, '$(git-branch)');

  for (const entries of Object.values(manifest.contributes.menus) as Record<string, unknown>[][]) {
    for (const entry of entries) assert.equal('icon' in entry, false);
  }

  const configuration = manifest.contributes.configuration;
  assert.equal(configuration.title, 'Overly Caffeinated Git');
  const props = configuration.properties;
  assert.equal(props['overlyCaffeinatedGit.pageSize'].type, 'number');
  assert.equal(props['overlyCaffeinatedGit.pageSize'].default, 1000);
  assert.equal(props['overlyCaffeinatedGit.pageSize'].minimum, 100);
  assert.equal(props['overlyCaffeinatedGit.pageSize'].maximum, 5000);
  assert.equal(props['overlyCaffeinatedGit.pollIntervalSeconds'].default, 5);
  assert.equal(props['overlyCaffeinatedGit.pollIntervalSeconds'].minimum, 0);
  assert.equal(props['overlyCaffeinatedGit.pollIntervalSeconds'].maximum, 300);
  assert.deepEqual(props['overlyCaffeinatedGit.defaultHistoryScope'].enum, [
    'currentBranch',
    'allBranches',
  ]);
  assert.equal(props['overlyCaffeinatedGit.defaultHistoryScope'].default, 'currentBranch');
  // GIT-91: the default pull strategy is a contributed, validated setting.
  assert.deepEqual(props['gitClient.defaultPullStrategy'].enum, [
    'default',
    'merge',
    'rebase',
    'ff-only',
  ]);
  assert.equal(props['gitClient.defaultPullStrategy'].default, 'default');
});

test('openFile rejects a symlink inside the repo that points outside it', async () => {
  GitClientPanel.disposeCurrent();
  resetCalls();
  const root = mkdtempSync(join(tmpdir(), 'ocg-open-'));
  tempRoots.push(root);
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const outside = join(root, 'secret.txt');
  writeFileSync(outside, 'secret');
  symlinkSync(outside, join(repo, 'link.txt'));

  const view = show(makeExtension(true)).webview;
  await openFile(view, { repoPath: repo, relativePath: 'link.txt', line: 1 });

  assert.ok(window.warnings.some((warning) => warning.includes('refused to open')));
  assert.deepEqual(workspace.opened, [], 'the escaping symlink must never be opened');
  assert.deepEqual(window.editors, []);
  GitClientPanel.disposeCurrent();
});

test('openFile opens a real repo file and only uses finite, 1-based lines', async () => {
  GitClientPanel.disposeCurrent();
  resetCalls();
  const root = mkdtempSync(join(tmpdir(), 'ocg-open-'));
  tempRoots.push(root);
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const file = join(repo, 'main.ts');
  writeFileSync(file, 'const a = 1;\n');

  const view = show(makeExtension(true)).webview;
  await openFile(view, { repoPath: repo, relativePath: 'main.ts', line: 2.9 });

  assert.deepEqual(window.warnings, []);
  assert.deepEqual(workspace.opened, [realpathSync(file)]);
  const editor = window.editors[window.editors.length - 1];
  assert.ok(editor);
  const selection = editor.selection as { active: { line: number } } | undefined;
  assert.equal(selection?.active.line, 1, 'Math.floor(2.9) - 1');

  // Fractional, NaN, Infinity and non-number lines are ignored instead of
  // throwing inside `new vscode.Position(...)`.
  for (const line of [0, 0.5, -1, NaN, Infinity, '2']) {
    await openFile(view, { repoPath: repo, relativePath: 'main.ts', line });
  }
  assert.ok(!window.warnings.some((warning) => warning.includes('could not open file')));
  assert.equal(window.editors[window.editors.length - 1].selection, undefined);
  GitClientPanel.disposeCurrent();
});
