/** Pure-Node tests for GIT-80 fuzzy search, ranking and command building. */
import assert from 'node:assert/strict';

import {
  buildCommands,
  fuzzyScore,
  MAX_RESULTS,
  searchCommands,
  type PaletteCommand,
} from '../src/components/paletteCore';
import type { BranchInfo, RepoSnapshot, WorktreeInfo } from '../src/types';

function branch(name: string, isActive = false): BranchInfo {
  return {
    name,
    isActive,
    tipHash: `hash-${name}`,
    upstream: null,
    ahead: 0,
    behind: 0,
    isMerged: false,
    unmergedCount: 0,
  };
}

function worktree(path: string, overrides: Partial<WorktreeInfo> = {}): WorktreeInfo {
  return {
    path,
    name: path.split('/').pop() ?? path,
    branch: null,
    headHash: `hash-${path}`,
    isCurrent: false,
    isMain: false,
    isDetached: false,
    isBare: false,
    isLocked: false,
    isPrunable: false,
    ...overrides,
  };
}

function snapshot(overrides: Partial<RepoSnapshot> = {}): RepoSnapshot {
  return {
    path: '/repos/app',
    root: '/repos/app',
    name: 'app',
    head: {
      branch: 'main',
      detached: false,
      commitHash: 'hash-main',
      shortHash: 'hash-main',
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
    ...overrides,
  };
}

function command(id: string, label: string, category: PaletteCommand['category']): PaletteCommand {
  return { id, label, category, action: { type: 'refresh' } };
}

function main(): void {
  /* ---------- Fuzzy scoring ---------- */
  assert.equal(fuzzyScore('Fetch', 'xyz'), null, 'unrelated text must not match');
  assert.ok(fuzzyScore('Fetch', 'FETCH') !== null, 'scoring is case-insensitive');
  assert.ok(fuzzyScore('Checkout feature/x', 'cf') !== null, 'subsequence matches');

  const prefix = fuzzyScore('Fetch', 'f')!;
  const boundary = fuzzyScore('Open Full Diff', 'f')!;
  const middle = fuzzyScore('Refresh', 'f')!;
  assert.ok(prefix > boundary, `prefix (${prefix}) must beat word boundary (${boundary})`);
  assert.ok(boundary > middle, `word boundary (${boundary}) must beat mid-word (${middle})`);

  const contiguous = fuzzyScore('Full Diff', 'full')!;
  const scattered = fuzzyScore('Fickle under loose loads', 'full')!;
  assert.ok(contiguous > scattered, `substring (${contiguous}) must beat scattered (${scattered})`);
  assert.ok(
    fuzzyScore('Fetch', 'fetch')! > fuzzyScore('Fetch remote changes', 'fetch')!,
    'shorter labels win otherwise equal matches',
  );
  assert.equal(fuzzyScore('Fetch', ''), 0, 'an empty query is a neutral match');

  /* ---------- Command builder contents ---------- */
  const built = buildCommands({
    snapshot: snapshot({
      branches: [branch('main', true), branch('feature/x')],
      remoteBranches: [{ remote: 'origin', name: 'main', fullName: 'origin/main', tipHash: 'h-remote' }],
      worktrees: [
        worktree('/repos/wt-a', { branch: 'wt-a' }),
        worktree('/repos/wt-open'),
        worktree('/repos/bare', { isBare: true }),
        worktree('/repos/gone', { isPrunable: true }),
      ],
    }),
    tabs: [
      { id: 'tab-1', name: 'app', path: '/repos/app' },
      { id: 'tab-2', name: 'other', path: '/repos/wt-open' },
      { id: 'tab-3', name: 'New Tab', path: null },
    ],
    activeTabId: 'tab-1',
    recentRepos: ['/repos/old-project', '/repos/app'],
    mod: '⌘',
  });
  const labels = built.map((item) => item.label);
  for (const expected of [
    'Refresh',
    'Fetch',
    'Pull',
    'Push',
    'New branch…',
    'Toggle history scope: Current branch',
    'Toggle history scope: All branches',
    'Open Changes tab',
    'Open Inspector tab',
    'Open Full Diff',
    'Open repository…',
    'New tab',
    'Keyboard shortcuts',
    'Inspect main',
    'Checkout feature/x',
    'Inspect origin/main',
    'Open worktree: wt-a',
    'Switch to worktree tab: wt-open',
    'Tab: other',
    'Recent repo: old-project',
  ]) {
    assert.ok(labels.includes(expected), `missing command: ${expected}`);
  }
  assert.ok(!labels.some((label) => label.includes('bare') || label.includes('gone')),
    'bare and prunable worktrees are excluded');
  assert.ok(!labels.some((label) => label.includes('Checkout main')), 'active branch is inspected, not checked out');
  assert.ok(!labels.some((label) => label.includes('app') && label.startsWith('Recent')),
    'a recent repo already open in a tab is not duplicated');
  assert.equal(built.find((item) => item.id === 'action:refresh')?.shortcut, '⌘ R');
  assert.equal(built.find((item) => item.id === 'action:newTab')?.shortcut, '⌘ T');
  assert.equal(built.find((item) => item.id === 'action:shortcuts')?.shortcut, '?');
  assert.deepEqual(built.find((item) => item.label === 'Checkout feature/x')?.action, {
    type: 'checkout',
    branch: 'feature/x',
  });
  assert.deepEqual(built.find((item) => item.label === 'Switch to worktree tab: wt-open')?.action, {
    type: 'switchTab',
    id: 'tab-2',
  });

  /* ---------- GIT-81: sidebar toggles ---------- */
  const leftToggle = built.find((item) => item.id === 'action:toggleLeftSidebar');
  const rightToggle = built.find((item) => item.id === 'action:toggleRightSidebar');
  assert.deepEqual(leftToggle?.action, { type: 'toggleLeftSidebar' });
  assert.deepEqual(rightToggle?.action, { type: 'toggleRightSidebar' });
  assert.equal(leftToggle?.label, 'Hide left sidebar');
  assert.equal(rightToggle?.label, 'Hide right sidebar');
  assert.equal(leftToggle?.shortcut, '⌘[');
  assert.equal(rightToggle?.shortcut, '⌘]');
  for (const keyword of ['panel', 'pane', 'sidebar', 'branches', 'inspector', 'changes', 'layout']) {
    assert.ok(leftToggle?.keywords?.includes(keyword), `left toggle keyword: ${keyword}`);
    assert.ok(rightToggle?.keywords?.includes(keyword), `right toggle keyword: ${keyword}`);
  }
  assert.ok(searchCommands(built, 'sidebar layout').some((item) => item.id === 'action:toggleLeftSidebar'));
  assert.ok(searchCommands(built, 'sidebar layout').some((item) => item.id === 'action:toggleRightSidebar'));

  // Labels and hints flip with the stored visibility / platform modifier.
  const hiddenPanes = buildCommands({
    snapshot: snapshot(),
    tabs: [],
    activeTabId: 'tab-1',
    mod: 'Ctrl',
    state: { leftVisible: false, rightVisible: false },
  });
  assert.equal(hiddenPanes.find((item) => item.id === 'action:toggleLeftSidebar')?.label,
    'Show left sidebar');
  assert.equal(hiddenPanes.find((item) => item.id === 'action:toggleRightSidebar')?.label,
    'Show right sidebar');
  assert.equal(hiddenPanes.find((item) => item.id === 'action:toggleLeftSidebar')?.shortcut, 'Ctrl[');
  assert.equal(hiddenPanes.find((item) => item.id === 'action:toggleRightSidebar')?.shortcut, 'Ctrl]');

  // Toggles are disabled without a repository, like the TopBar buttons.
  const noRepo = buildCommands({ snapshot: null, tabs: [], activeTabId: 'tab-1' });
  assert.equal(noRepo.find((item) => item.id === 'action:toggleLeftSidebar')?.disabled, true);
  assert.equal(noRepo.find((item) => item.id === 'action:toggleRightSidebar')?.disabled, true);
  assert.ok(!searchCommands(noRepo, '').some((item) => item.id === 'action:toggleLeftSidebar'));

  // VS Code hides chords the workbench intercepts; fallbacks are not labelled
  // as single-key actions on the rows themselves.
  const vscodeCommands = buildCommands({
    snapshot: snapshot(),
    tabs: [],
    activeTabId: 'tab-1',
    hostKind: 'vscode',
    mod: 'Ctrl',
  });
  assert.equal(vscodeCommands.find((item) => item.id === 'action:refresh')?.shortcut, undefined);
  assert.equal(vscodeCommands.find((item) => item.id === 'action:openRepo')?.shortcut, undefined);
  // GIT-81 brackets are safe in the VS Code webview too.
  assert.equal(vscodeCommands.find((item) => item.id === 'action:toggleLeftSidebar')?.shortcut, 'Ctrl[');
  assert.equal(vscodeCommands.find((item) => item.id === 'action:toggleRightSidebar')?.shortcut, 'Ctrl]');

  /* ---------- GIT-101: font size commands ---------- */
  for (const [id, label, shortcut] of [
    ['action:fontIncrease', 'Font Size: Increase', '⌘ ='],
    ['action:fontDecrease', 'Font Size: Decrease', '⌘ -'],
    ['action:fontReset', 'Font Size: Reset', '⌘ 0'],
  ] as const) {
    const command = built.find((item) => item.id === id);
    assert.equal(command?.label, label);
    assert.equal(command?.shortcut, shortcut);
    assert.equal(command?.disabled, undefined, 'text scaling works without a repository');
    assert.deepEqual(command?.action, { type: id.replace('action:', '') });
    assert.ok(searchCommands(built, label.toLowerCase()).some((item) => item.id === id));
  }
  assert.equal(vscodeCommands.find((item) => item.id === 'action:fontIncrease')?.shortcut, undefined,
    'VS Code owns Mod+= / - / 0');
  assert.equal(vscodeCommands.find((item) => item.id === 'action:fontDecrease')?.shortcut, undefined);
  assert.equal(vscodeCommands.find((item) => item.id === 'action:fontReset')?.shortcut, undefined);
  assert.ok(vscodeCommands.some((item) => item.id === 'action:fontIncrease'),
    'font commands still work from the VS Code palette');

  /* ---------- Ranking and deterministic tie-breaks ---------- */
  const ranked = searchCommands(built, 'fe');
  assert.equal(ranked[0]?.label, 'Fetch', 'exact prefix wins over branch names');
  assert.ok(
    ranked.findIndex((item) => item.label === 'Checkout feature/x') <
      ranked.findIndex((item) => item.label === 'Refresh'),
    'word-boundary branch match outranks a mid-word action match',
  );

  const tied = searchCommands(
    [
      command('branch-first', 'Fetch things', 'branch'),
      command('action-first', 'Fetch things', 'action'),
    ],
    'fetch',
  );
  assert.equal(tied[0]?.id, 'action-first', 'category priority breaks score ties');

  const alphabetical = searchCommands(
    [command('z', 'Zebra', 'action'), command('a', 'Alpha', 'action'), command('b', 'Beta', 'branch')],
    '',
  );
  assert.deepEqual(alphabetical.map((item) => item.id), ['a', 'z', 'b'],
    'label then category ordering is stable for equal scores');

  /* ---------- Bounded results ---------- */
  const huge = buildCommands({
    snapshot: snapshot({
      branches: Array.from({ length: 5000 }, (_, index) => branch(`feature/ticket-${index}`)),
    }),
    tabs: [],
    activeTabId: 'tab-1',
  });
  assert.ok(huge.length > 5000);
  assert.equal(searchCommands(huge, 'feature').length, MAX_RESULTS);
  assert.equal(searchCommands(huge, 'feature', 7).length, 7);
  assert.equal(searchCommands(huge, 'feature', 999).length, MAX_RESULTS,
    'the caller cannot raise the cap');
  assert.equal(searchCommands(huge, 'feature', 0).length, 0);

  /* ---------- Large-repo keystroke budget ---------- */
  // Deliberately generous: this catches a return to the hundreds-of-ms DP
  // path without turning CI timing into a flaky benchmark.
  const realistic = buildCommands({
    snapshot: snapshot({
      branches: Array.from({ length: 5000 }, (_, index) =>
        branch(`feature/ticket-${index}-some-realistic-slug`),
      ),
      remoteBranches: Array.from({ length: 100 }, (_, index) => ({
        remote: 'origin',
        name: `ticket-${index}`,
        fullName: `origin/feature/ticket-${index}-some-realistic-slug`,
        tipHash: `h-remote-${index}`,
      })),
    }),
    tabs: [],
    activeTabId: 'tab-1',
  });
  const queries = ['f', 'feature', 'ticket 4999', 'checkout feature ticket 4999'];
  const started = Date.now();
  for (const query of queries) {
    assert.ok(searchCommands(realistic, query).length > 0, `query "${query}" should match`);
  }
  const elapsed = Date.now() - started;
  assert.ok(
    elapsed < 2000,
    `${queries.length} queries over ${realistic.length} commands took ${elapsed}ms (budget 2000ms)`,
  );

  /* ---------- Disabled-action filtering ---------- */
  const blocked = buildCommands({
    snapshot: snapshot({
      branches: [branch('main', true)],
      head: { branch: 'main', detached: true, commitHash: 'h', shortHash: 'h', unborn: true },
    }),
    tabs: [],
    activeTabId: 'tab-1',
    state: { loading: true, syncing: true, hasChanges: false, unborn: true, detached: true },
  });
  for (const id of ['action:refresh', 'action:fetch', 'action:pull', 'action:push', 'action:openFullDiff']) {
    assert.equal(blocked.find((item) => item.id === id)?.disabled, true, `${id} must be disabled`);
  }
  const enabledLabels = searchCommands(blocked, '').map((item) => item.id);
  for (const id of ['action:refresh', 'action:fetch', 'action:pull', 'action:push', 'action:openFullDiff']) {
    assert.ok(!enabledLabels.includes(id), `${id} must not be searchable while disabled`);
  }
  assert.equal(
    searchCommands(blocked, 'pull').some((item) => item.id === 'action:pull'),
    false,
    'an exact query cannot execute a disabled action',
  );
  assert.ok(searchCommands(blocked, '').some((item) => item.id === 'action:newTab'),
    'unrelated actions stay available');

  /* ---------- Optional capabilities ---------- */
  const plain = searchCommands(built, '');
  assert.ok(!plain.some((item) => item.label.includes('Stash')),
    'stash is omitted when the host does not provide it');
  const withExtras = buildCommands({
    snapshot: snapshot(),
    tabs: [],
    activeTabId: 'tab-1',
    state: { hasChanges: true },
    optional: { stash: true, compare: true, newWorktree: true },
  });
  const extraLabels = searchCommands(withExtras, '').map((item) => item.label);
  assert.ok(extraLabels.includes('Stash changes…'));
  assert.ok(extraLabels.includes('Compare with branch…'));
  assert.ok(extraLabels.includes('New worktree…'));

  /* ---------- GIT-99: desktop-only theme commands ---------- */
  assert.ok(!plain.some((item) => item.label.startsWith('Theme:')),
    'theme commands are absent unless the host opts in');
  const withTheme = buildCommands({
    snapshot: snapshot(),
    tabs: [],
    activeTabId: 'tab-1',
    optional: { themeSwitcher: true },
  });
  for (const [label, preference] of [
    ['Theme: Light', 'light'],
    ['Theme: Dark', 'dark'],
    ['Theme: Follow System', 'system'],
  ] as const) {
    assert.deepEqual(withTheme.find((item) => item.label === label)?.action, {
      type: 'setTheme',
      preference,
    });
  }
  assert.ok(searchCommands(withTheme, 'theme').some((item) => item.id === 'action:theme:light'));

  console.log('command palette tests passed');
}

main();
