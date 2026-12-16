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
import type { AddGitignoreResult, RepoSnapshot } from '../src/types';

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

function snapshot(untrackedPath: string): RepoSnapshot {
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
    status: {
      staged: [],
      unstaged: [],
      untracked: [{ path: untrackedPath, oldPath: null, status: 'untracked' }],
      hasConflicts: false,
    },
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
  let refreshes = 0;
  let nextResult: AddGitignoreResult = {
    added: true,
    alreadyPresent: false,
    pattern: '*.log',
  };

  host.invoke = (async (
    command: string,
    args?: Record<string, unknown>,
  ): Promise<unknown> => {
    invokeCalls.push({ command, args });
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
  };

  let renderer!: TestRenderer.ReactTestRenderer;
  try {
    act(() => {
      renderer = TestRenderer.create(<StagingPanel {...props} />);
    });

    // Opening the "..." menu on the untracked row exposes exactly three rules.
    const caret = renderer.root.find(
      (node) => node.props['aria-label'] === 'Ignore options for logs/debug.log',
    );
    assert.equal(caret.props['aria-expanded'], false);
    click(caret);
    const items = renderer.root.findAll((node) => node.props.role === 'menuitem');
    assert.deepEqual(items.map((item) => textOf(item.props.children).join('')), [
      'Ignore logs/debug.log',
      'Ignore all *.log files',
      'Ignore directory logs/',
    ]);

    // Clicking the extension rule invokes addToGitignore with flat camelCase
    // params, then refreshes and toasts the success message.
    await clickAndSettle(items[1]);
    assert.deepEqual(invokeCalls, [
      { command: 'add_to_gitignore', args: { path: '/repo', pattern: '*.log' } },
    ]);
    assert.deepEqual(notices, ['Added "*.log" to .gitignore']);
    assert.equal(refreshes, 1);
    assert.equal(
      renderer.root.findAll((node) => node.props.role === 'menuitem').length,
      0,
      'menu closes after an action',
    );

    // A rule that is already present reports a distinct, non-duplicating toast.
    nextResult = { added: false, alreadyPresent: true, pattern: 'logs/debug.log' };
    click(
      renderer.root.find(
        (node) => node.props['aria-label'] === 'Ignore options for logs/debug.log',
      ),
    );
    await clickAndSettle(renderer.root.findAll((node) => node.props.role === 'menuitem')[0]);
    assert.deepEqual(invokeCalls[1], {
      command: 'add_to_gitignore',
      args: { path: '/repo', pattern: 'logs/debug.log' },
    });
    assert.equal(notices[1], '"logs/debug.log" is already in .gitignore');
    assert.equal(refreshes, 2);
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
