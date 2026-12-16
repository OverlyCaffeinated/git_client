/**
 * GIT-97: pure "Ignore…" rule choices plus the StagingPanel interaction. No
 * DOM runner here, so `react-test-renderer` mounts the real panel and handlers
 * are invoked through their rendered props (the same onClick path a click uses).
 */
import assert from 'node:assert/strict';
import TestRenderer, { act } from 'react-test-renderer';

import { StagingPanel } from '../src/components/StagingPanel';
import { gitignoreRuleChoices } from '../src/components/gitignorePatterns';
import { host } from '../src/host';
import type {
  AddGitignoreResult,
  RepoSnapshot,
  WorkingTreeStatus,
} from '../src/types';

/** Pure helper: exact path, `*.ext` and parent `dir/` are offered as applicable. */
const nested = gitignoreRuleChoices('src/logs/debug.log');
assert.deepEqual(nested, [
  { kind: 'exact', label: 'Ignore src/logs/debug.log', pattern: 'src/logs/debug.log' },
  { kind: 'extension', label: 'Ignore all *.log files', pattern: '*.log' },
  { kind: 'directory', label: 'Ignore directory src/logs/', pattern: 'src/logs/' },
]);

// A root file without an extension has only the exact-path rule.
assert.deepEqual(gitignoreRuleChoices('Makefile'), [
  { kind: 'exact', label: 'Ignore Makefile', pattern: 'Makefile' },
]);

// Dotfiles: `.env` has no extension (no leading-dot "ext"), while a nested
// `.env` still offers its parent directory.
assert.deepEqual(gitignoreRuleChoices('.env'), [
  { kind: 'exact', label: 'Ignore .env', pattern: '.env' },
]);
assert.deepEqual(gitignoreRuleChoices('config/.env'), [
  { kind: 'exact', label: 'Ignore config/.env', pattern: 'config/.env' },
  { kind: 'directory', label: 'Ignore directory config/', pattern: 'config/' },
]);
assert.deepEqual(gitignoreRuleChoices('.env.local').map((choice) => choice.pattern), [
  '.env.local',
  '*.local',
]);
// Backslashes from an odd path are normalised for the ignore syntax.
assert.deepEqual(gitignoreRuleChoices('src\\app.log').map((choice) => choice.pattern), [
  'src/app.log',
  '*.log',
  'src/',
]);

// Review follow-up: a trailing `/` is an untracked directory, not a file in a
// directory. It must not duplicate the exact rule, and a nested directory must
// offer its real parent rather than a second copy of itself.
assert.deepEqual(gitignoreRuleChoices('dist/'), [
  { kind: 'exact', label: 'Ignore dist/', pattern: 'dist/' },
]);
assert.deepEqual(gitignoreRuleChoices('packages/web/dist/'), [
  { kind: 'exact', label: 'Ignore packages/web/dist/', pattern: 'packages/web/dist/' },
  { kind: 'directory', label: 'Ignore directory packages/web/', pattern: 'packages/web/' },
]);
assert.deepEqual(
  gitignoreRuleChoices('packages\\web\\dist\\').map((choice) => choice.pattern),
  ['packages/web/dist/', 'packages/web/'],
);

// The menu listens on `document` while open; react-test-renderer has no DOM,
// so supply a minimal event target to exercise outside-click / Escape closing.
type Listener = (event: { key?: string; target?: unknown }) => void;
const listeners = new Map<string, Listener[]>();
const fakeDocument = {
  addEventListener: (type: string, listener: Listener) => {
    listeners.set(type, [...(listeners.get(type) ?? []), listener]);
  },
  removeEventListener: (type: string, listener: Listener) => {
    listeners.set(type, (listeners.get(type) ?? []).filter((entry) => entry !== listener));
  },
};
(globalThis as unknown as { document: typeof fakeDocument }).document = fakeDocument;

/** Dispatch to every listener of a type, tolerating cleanup during the call. */
function fireDocument(type: string, event: { key?: string; target?: unknown }): void {
  act(() => {
    for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
  });
}

function snapshotWith(status: WorkingTreeStatus): RepoSnapshot {
  return {
    path: '/repo',
    root: '/repo',
    name: 'repo',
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
    status,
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

function snapshot(untrackedPath: string): RepoSnapshot {
  return snapshotWith({
    staged: [],
    unstaged: [],
    untracked: [{ path: untrackedPath, oldPath: null, status: 'untracked' }],
    hasConflicts: false,
  });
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

function click(node: Button): void {
  act(() => {
    (node.props.onClick as () => void)();
  });
}

/** The Ignore menu items return the async handler's promise; await it outside
 * `act` so no async scheduler handle keeps Node's event loop alive. */
async function clickAndSettle(node: Button): Promise<void> {
  let pending: Promise<void> | undefined;
  act(() => {
    pending = (node.props.onClick as () => Promise<void>)();
  });
  await pending;
}

const noop = (): void => {};

const originalInvoke = host.invoke;

async function main(): Promise<void> {
  const invokeCalls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const notices: string[] = [];
  const ignoreErrors: Array<{ message: string; details?: string }> = [];
  let refreshes = 0;
  let nextResult: AddGitignoreResult = {
    added: true,
    alreadyPresent: false,
    pattern: '*.log',
  };
  let nextError: unknown = null;

  host.invoke = (async (
    command: string,
    args?: Record<string, unknown>,
  ): Promise<unknown> => {
    invokeCalls.push({ command, args });
    if (nextError !== null) throw nextError;
    return nextResult;
  }) as typeof host.invoke;

  const props = {
    snapshot: snapshot('logs/debug.log'),
    onStage: noop,
    onUnstage: noop,
    onDiscard: noop,
    onDiscardAll: noop,
    onStageAll: noop,
    onUnstageAll: noop,
    onStash: noop,
    onSelectFile: noop,
    onResolve: noop,
    onUseOurs: noop,
    onUseTheirs: noop,
    onRefresh: () => {
      refreshes += 1;
    },
    onNotice: (message: string) => notices.push(message),
    onIgnoreError: (message: string, details?: string) => {
      ignoreErrors.push({ message, details });
    },
  };

  const caretLabel = 'Ignore options for logs/debug.log';
  let renderer!: TestRenderer.ReactTestRenderer;
  try {
    act(() => {
      renderer = TestRenderer.create(<StagingPanel {...props} />);
    });

    // Opening the "..." menu on the untracked row exposes exactly three rules.
    const caret = renderer.root.find((node) => node.props['aria-label'] === caretLabel);
    assert.equal(caret.props['aria-expanded'], false);
    click(caret);
    const items = renderer.root.findAll((node) => node.props.role === 'menuitem');
    assert.deepEqual(items.map((item) => textOf(item.props.children).join('')), [
      'Ignore logs/debug.log',
      'Ignore all *.log files',
      'Ignore directory logs/',
    ]);

    // The menu is rendered fixed and clamped to the viewport: it cannot be
    // clipped by the section's overflow:hidden, even on the last row.
    const menu = renderer.root.find((node) => node.props.role === 'menu');
    assert.equal(menu.props.style.position, 'fixed');
    assert.equal(menu.props.style.left, 8);
    assert.equal(menu.props.style.top, 8);

    // Outside pointerdown and Escape both dismiss the open menu.
    fireDocument('pointerdown', { target: {} });
    assert.equal(renderer.root.findAll((node) => node.props.role === 'menuitem').length, 0);
    click(renderer.root.find((node) => node.props['aria-label'] === caretLabel));
    fireDocument('keydown', { key: 'Escape' });
    assert.equal(renderer.root.findAll((node) => node.props.role === 'menuitem').length, 0);

    // Right-clicking an already-open row repositions it instead of closing it,
    // clamping the menu's bottom edge to the viewport height.
    click(renderer.root.find((node) => node.props['aria-label'] === caretLabel));
    const row = renderer.root.find((node) => node.props.className === 'staging-row');
    act(() => {
      (row.props.onContextMenu as (event: unknown) => void)({
        preventDefault: noop,
        clientX: 900,
        clientY: 700,
      });
    });
    const reopened = renderer.root.find((node) => node.props.role === 'menu');
    assert.equal(reopened.props.style.left, 900);
    assert.equal(reopened.props.style.top, 692);

    // Clicking the extension rule invokes addToGitignore with flat camelCase
    // params, then refreshes and toasts the success message.
    const refreshBefore = refreshes;
    await clickAndSettle(
      renderer.root.findAll((node) => node.props.role === 'menuitem')[1],
    );
    assert.deepEqual(invokeCalls, [
      { command: 'add_to_gitignore', args: { path: '/repo', pattern: '*.log' } },
    ]);
    assert.deepEqual(notices, ['Added "*.log" to .gitignore']);
    assert.equal(refreshes, refreshBefore + 1);
    assert.equal(
      renderer.root.findAll((node) => node.props.role === 'menuitem').length,
      0,
      'menu closes after an action',
    );

    // A rule that is already present reports a distinct, non-duplicating toast.
    nextResult = { added: false, alreadyPresent: true, pattern: 'logs/debug.log' };
    click(renderer.root.find((node) => node.props['aria-label'] === caretLabel));
    await clickAndSettle(renderer.root.findAll((node) => node.props.role === 'menuitem')[0]);
    assert.deepEqual(invokeCalls[1], {
      command: 'add_to_gitignore',
      args: { path: '/repo', pattern: 'logs/debug.log' },
    });
    assert.equal(notices[1], '"logs/debug.log" is already in .gitignore');
    assert.equal(refreshes, refreshBefore + 2);

    // Review follow-up: a plain-string rejection keeps its message rather than
    // degrading to a generic toast.
    nextError = 'Rejected by the host';
    click(renderer.root.find((node) => node.props['aria-label'] === caretLabel));
    await clickAndSettle(renderer.root.findAll((node) => node.props.role === 'menuitem')[1]);
    assert.deepEqual(ignoreErrors, [{ message: 'Rejected by the host', details: undefined }]);

    // A structured rejection keeps both its message and its details.
    nextError = { message: 'Structured failure', details: 'line 7' };
    click(renderer.root.find((node) => node.props['aria-label'] === caretLabel));
    await clickAndSettle(renderer.root.findAll((node) => node.props.role === 'menuitem')[1]);
    assert.deepEqual(ignoreErrors[1], { message: 'Structured failure', details: 'line 7' });
    nextError = null;

    // Tracked/staged rows never render the Ignore action, and a right-click on
    // them cannot open the menu.
    const tracked = snapshotWith({
      staged: [{ path: 'a.txt', oldPath: null, status: 'added' }],
      unstaged: [{ path: 'b.txt', oldPath: null, status: 'modified' }],
      untracked: [],
      hasConflicts: false,
    });
    act(() => renderer.update(<StagingPanel {...props} snapshot={tracked} />));
    assert.equal(renderer.root.findAll((node) => node.props.className === 'ignore-action').length, 0);
    assert.equal(renderer.root.findAll((node) => node.props.role === 'menuitem').length, 0);
    for (const row of renderer.root.findAll((node) => node.props.className === 'staging-row')) {
      assert.equal(row.props.onContextMenu, undefined);
    }

    // Switching repository (snapshot.path) closes a menu opened for the old one.
    act(() => renderer.update(<StagingPanel {...props} snapshot={props.snapshot} />));
    click(renderer.root.find((node) => node.props['aria-label'] === caretLabel));
    assert.equal(renderer.root.findAll((node) => node.props.role === 'menuitem').length, 3);
    const other = { ...snapshot('logs/debug.log'), path: '/other-repo' };
    act(() => renderer.update(<StagingPanel {...props} snapshot={other} />));
    assert.equal(renderer.root.findAll((node) => node.props.role === 'menuitem').length, 0);
  } finally {
    act(() => renderer.unmount());
    host.invoke = originalInvoke;
  }

  console.log('GIT-97 gitignore tests passed');
}

main().catch((error) => {
  host.invoke = originalInvoke;
  console.error(error);
  process.exit(1);
});
