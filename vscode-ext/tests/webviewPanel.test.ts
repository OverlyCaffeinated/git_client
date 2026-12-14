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
import { Uri, window, workspace, type FakePanel, type FakeWebview } from './vscodeMock';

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

test('workspace folders are pushed only on the UI ready message', async () => {
  GitClientPanel.disposeCurrent();
  const view = show(makeExtension(true)).webview;

  assert.deepEqual(view.posted, [], 'no blind startup retry posts');

  view.fire({ type: 'ready' });
  await Promise.resolve();
  assert.deepEqual(view.posted, [
    { type: 'hostEvent', event: { type: 'workspaceFolders', folders: [] } },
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

test('manifest places the icon on the command and keeps the palette title short', () => {
  const manifest = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8'));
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
