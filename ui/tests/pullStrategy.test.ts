/** GIT-91: pull dropdown forwarding, palette commands and persisted default. */
import assert from 'node:assert/strict';

import { pullRemote } from '../src/api.ts';
import {
  PULL_CHOICES,
  highlightStrategy,
  isPullStrategy,
  parsePullStrategy,
  pullTooltip,
} from '../src/components/pullStrategy.ts';
import {
  buildCommands,
  searchCommands,
  type PaletteCommand,
} from '../src/components/paletteCore.ts';
import { host } from '../src/host.ts';
import { parseConfig, SETTINGS_STORAGE_KEY } from '../src/store.tsx';
import type { OperationOutcome, PullStrategy, RepoSnapshot } from '../src/types.ts';

function snapshot(): RepoSnapshot {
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
    operation: null,
    stashes: [],
  };
}

async function main(): Promise<void> {
  /* 1. Only the four documented values are accepted (base for persistence). */
  for (const value of ['default', 'merge', 'rebase', 'ff-only']) {
    assert.equal(isPullStrategy(value), true, `accept ${value}`);
    assert.equal(parsePullStrategy(value), value);
  }
  for (const value of ['', 'ff', 'MERGE', '--rebase', 42, null, undefined, {}, []]) {
    assert.equal(isPullStrategy(value), false, `reject ${String(value)}`);
    assert.equal(parsePullStrategy(value), 'default', `fall back from ${String(value)}`);
  }
  assert.equal(parsePullStrategy('nonsense', 'rebase'), 'rebase');

  /* 2. Menu labels, flags and tooltip name the strategy the click will use. */
  assert.deepEqual(
    PULL_CHOICES.map((choice) => choice.strategy),
    ['merge', 'rebase', 'ff-only', 'default'],
  );
  assert.deepEqual(
    PULL_CHOICES.map((choice) => choice.label),
    [
      'Pull (Merge)',
      'Pull (Rebase)',
      'Pull (Fast-Forward Only)',
      'Pull (Git Config Default)',
    ],
  );
  assert.deepEqual(
    PULL_CHOICES.map((choice) => choice.flag),
    ['--no-rebase', '--rebase', '--ff-only', null],
  );
  assert.match(pullTooltip('rebase'), /^Pull \(Rebase\)/);
  assert.match(pullTooltip('default'), /Git Config Default/);

  /* 3. Dropdown forwarding: a clicked item forwards ITS strategy, while the
        "Set as Default" row targets the currently highlighted item. */
  assert.equal(highlightStrategy('merge', null), 'merge');
  assert.equal(highlightStrategy('merge', 'ff-only'), 'ff-only');

  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const conflict: OperationOutcome = {
    type: 'conflicts',
    message: 'The pull introduced merge conflicts.',
  };
  const originalInvoke = host.invoke;
  host.invoke = async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
    calls.push({ command, args });
    // A conflicted pull is a normal outcome; forwarding must not reject.
    return (args?.strategy === 'merge' ? conflict : {
      type: 'completed',
      message: 'Pulled using the Rebase strategy.',
    }) as T;
  };
  try {
    assert.deepEqual(await pullRemote('/repos/app', 'merge'), conflict);
    const completed = await pullRemote('/repos/app', 'rebase');
    assert.equal(completed.type, 'completed');
    // Primary button without an explicit strategy sends null (= git config).
    await pullRemote('/repos/app');
    await pullRemote('/repos/app', null);
  } finally {
    host.invoke = originalInvoke;
  }
  assert.deepEqual(calls, [
    { command: 'pull_remote', args: { path: '/repos/app', strategy: 'merge' } },
    { command: 'pull_remote', args: { path: '/repos/app', strategy: 'rebase' } },
    { command: 'pull_remote', args: { path: '/repos/app', strategy: null } },
    { command: 'pull_remote', args: { path: '/repos/app', strategy: null } },
  ]);

  /* 4. Command palette offers explicit-strategy pulls with tagged actions. */
  const commands: PaletteCommand[] = buildCommands({
    snapshot: snapshot(),
    tabs: [{ id: 'tab-1', name: 'app', path: '/repos/app' }],
    activeTabId: 'tab-1',
  });
  const strategies: PullStrategy[] = ['merge', 'rebase', 'ff-only'];
  for (const strategy of strategies) {
    const choice = PULL_CHOICES.find((entry) => entry.strategy === strategy)!;
    const command = commands.find((entry) => entry.id === `action:pull:${strategy}`);
    assert.ok(command, `palette command for ${strategy}`);
    assert.equal(command.label, choice.label);
    assert.deepEqual(command.action, { type: 'pullWithStrategy', strategy });
    assert.ok(
      searchCommands(commands, choice.label).some((entry) => entry.id === command.id),
      `${choice.label} is searchable`,
    );
  }
  assert.equal(commands.some((entry) => entry.id === 'action:pull:default'), false);

  /* 5. Persistence: parse → host storage → parse keeps a valid default and
        rejects an invalid value on every load, like a second render would. */
  const originalGet = host.getStoredValue;
  const originalSet = host.setStoredValue;
  const storage = new Map<string, string>();
  host.getStoredValue = (key: string) => storage.get(key) ?? null;
  host.setStoredValue = (key: string, value: string) => {
    storage.set(key, value);
  };
  try {
    assert.equal(parseConfig({ defaultPullStrategy: 'rebase' }).defaultPullStrategy, 'rebase');
    assert.equal(parseConfig({ defaultPullStrategy: 'ff-only' }).defaultPullStrategy, 'ff-only');
    assert.equal(parseConfig({ defaultPullStrategy: 'bogus' }).defaultPullStrategy, 'default');

    host.setStoredValue(
      SETTINGS_STORAGE_KEY,
      JSON.stringify(parseConfig({ defaultPullStrategy: 'merge' })),
    );
    // Simulate the next mount reading the persisted settings back.
    const raw = host.getStoredValue(SETTINGS_STORAGE_KEY);
    assert.ok(raw);
    assert.equal(parseConfig(JSON.parse(raw)).defaultPullStrategy, 'merge');
    assert.equal(parseConfig(JSON.parse(raw), parseConfig({})).defaultPullStrategy, 'merge');
  } finally {
    host.getStoredValue = originalGet;
    host.setStoredValue = originalSet;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
