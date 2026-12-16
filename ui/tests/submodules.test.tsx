/**
 * GIT-95: Submodule sidebar section, status badges/actions, flat IPC params
 * and the conditional Command Palette entry — all without a DOM runner.
 */
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import TestRenderer, { act } from 'react-test-renderer';

import { listSubmodules, updateSubmodules } from '../src/api';
import { host } from '../src/host';
import { Sidebar, type SidebarProps } from '../src/components/Sidebar';
import { buildCommands, searchCommands } from '../src/components/paletteCore';
import {
  canOpenSubmodule,
  filterSubmodules,
  submoduleLabel,
  submoduleStatusClass,
  submoduleStatusLabel,
  submoduleTooltip,
} from '../src/components/submodules';
import type { RepoSnapshot, SubmoduleInfo } from '../src/types';

const noop = (): void => {};

function snapshot(): RepoSnapshot {
  return {
    path: '/repos/app',
    root: '/repos/app',
    name: 'app',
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

function submodule(path: string, overrides: Partial<SubmoduleInfo> = {}): SubmoduleInfo {
  return {
    path,
    absPath: `/repos/app/${path}`,
    oid: 'abcdef1234567890abcdef1234567890abcdef12',
    shortOid: 'abcdef1',
    describe: null,
    status: 'clean',
    url: `https://example.com/${path}.git`,
    ...overrides,
  };
}

function props(overrides: Partial<SidebarProps> = {}): SidebarProps {
  return {
    snapshot: snapshot(),
    selectedHash: null,
    onSelect: noop,
    onSelectTag: noop,
    onDeleteTag: noop,
    onCheckout: noop,
    onNewBranch: noop,
    onDelete: noop,
    onMerge: noop,
    onRebase: noop,
    onRename: noop,
    onCompareWithCurrent: noop,
    openWorktreePaths: [],
    onOpenWorktree: noop,
    onNewWorktree: noop,
    onPruneWorktrees: noop,
    onLockWorktree: noop,
    onUnlockWorktree: noop,
    onRemoveWorktree: noop,
    submodules: [],
    onUpdateSubmodules: noop,
    submoduleBusy: false,
    onManageRemotes: noop,
    onSetUpstream: noop,
    onUnsetUpstream: noop,
    onStashApply: noop,
    onStashPop: noop,
    onStashDrop: noop,
    ...overrides,
  };
}

const submodules: SubmoduleInfo[] = [
  submodule('vendor/clean', { describe: 'v1.2.0' }),
  submodule('vendor/modified', { status: 'modified' }),
  submodule('vendor/missing', { status: 'uninitialized', url: null }),
  submodule('vendor/conflict', { status: 'conflicted' }),
];

// --- Pure helpers ------------------------------------------------------------

assert.equal(submoduleStatusLabel('clean'), 'Clean');
assert.equal(submoduleStatusLabel('modified'), 'Modified');
assert.equal(submoduleStatusLabel('uninitialized'), 'Uninitialized');
assert.equal(submoduleStatusLabel('conflicted'), 'Conflicted');
assert.equal(submoduleStatusClass('conflicted'), 'conflicted');
assert.equal(submoduleLabel(submodules[0]), 'v1.2.0', 'describe wins over short OID');
assert.equal(submoduleLabel(submodules[1]), 'abcdef1');
assert.equal(canOpenSubmodule(submodules[0]), true);
assert.equal(canOpenSubmodule(submodules[2]), false, 'uninitialized has no working tree');
assert.match(
  submoduleTooltip(submodules[0]),
  /vendor\/clean — abcdef1234567890abcdef1234567890abcdef12 — clean — v1\.2\.0/,
);
assert.deepEqual(filterSubmodules(submodules, 'MODIFIED'), [submodules[1]]);
assert.deepEqual(filterSubmodules(submodules, 'abcdef12'), submodules);
assert.equal(filterSubmodules(submodules, '').length, 4);

// --- Rendered sidebar --------------------------------------------------------

const emptyHtml = renderToStaticMarkup(<Sidebar {...props()} />);
assert.doesNotMatch(emptyHtml, /Submodules/, 'no section for a normal repository');
assert.doesNotMatch(emptyHtml, /Update All/);

const html = renderToStaticMarkup(<Sidebar {...props({ submodules })} />);
assert.match(html, />Submodules</);
assert.match(html, /aria-label="Update all submodules"/);
assert.match(html, />Update All</);
for (const entry of submodules) {
  assert.match(html, new RegExp(entry.path.replace(/\//g, '\\/')));
  assert.match(html, new RegExp(`aria-label="Update submodule ${entry.path.replace(/\//g, '\\/')}"`));
  assert.match(html, new RegExp(`aria-label="Open submodule ${entry.path.replace(/\//g, '\\/')} in new tab"`));
}
for (const badge of ['Clean', 'Modified', 'Uninitialized', 'Conflicted']) {
  assert.match(
    html,
    new RegExp(`submodule-status--${badge.toLowerCase()}"[^>]*>${badge}<`),
  );
}
assert.match(
  html,
  /aria-label="Open submodule vendor\/missing in new tab"[^>]*disabled/,
  'uninitialized submodule cannot be opened',
);

// Busy state exposes the spinner and disables the header action.
const busyHtml = renderToStaticMarkup(
  <Sidebar {...props({ submodules, submoduleBusy: true })} />,
);
assert.match(busyHtml, /class="submodule-spinner"/);
assert.match(busyHtml, /aria-busy="true"/);

// --- Interactive row/header actions -----------------------------------------

const updates: Array<string | null> = [];
const opened: string[] = [];
let renderer!: TestRenderer.ReactTestRenderer;
act(() => {
  renderer = TestRenderer.create(
    <Sidebar
      {...props({
        submodules,
        onUpdateSubmodules: (path) => updates.push(path),
        onOpenWorktree: (path) => opened.push(path),
      })}
    />,
  );
});
const byLabel = (label: string) =>
  renderer.root.findAll((node) => node.type === 'button' && node.props['aria-label'] === label);
const click = (label: string): void => {
  act(() => byLabel(label)[0].props.onClick({ stopPropagation: noop }));
};

click('Update all submodules');
click('Update submodule vendor/modified');
click('Open submodule vendor/clean in new tab');
assert.deepEqual(updates, [null, 'vendor/modified']);
assert.deepEqual(opened, ['/repos/app/vendor/clean'], 'Open uses absPath via openRepoInNewTab');
act(() => renderer.unmount());

// --- Flat camelCase IPC params -----------------------------------------------

const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
const originalInvoke = host.invoke;
host.invoke = ((method: string, params: Record<string, unknown>) => {
  calls.push({ method, params });
  return Promise.resolve(method === 'list_submodules' ? [] : 'updated');
}) as typeof host.invoke;
// api.ts calls host.invoke synchronously before returning its promise.
void listSubmodules('/repos/app');
void updateSubmodules('/repos/app', 'vendor/lib', true, true);
void updateSubmodules('/repos/app', null, true, true);
host.invoke = originalInvoke;
assert.deepEqual(calls, [
  { method: 'list_submodules', params: { path: '/repos/app' } },
  {
    method: 'update_submodules',
    params: { path: '/repos/app', submodulePath: 'vendor/lib', init: true, recursive: true },
  },
  {
    method: 'update_submodules',
    params: { path: '/repos/app', submodulePath: null, init: true, recursive: true },
  },
]);

// --- Command Palette ---------------------------------------------------------

const basePalette = {
  snapshot: snapshot(),
  tabs: [],
  activeTabId: 'tab',
};
const withSubs = buildCommands({ ...basePalette, optional: { submodules: true } });
const withoutSubs = buildCommands({ ...basePalette, optional: { submodules: false } });
assert.equal(withSubs.some((command) => command.label === 'Update Submodules (Init & Recursive)'), true);
assert.equal(withoutSubs.some((command) => command.label === 'Update Submodules (Init & Recursive)'), false);
assert.equal(
  searchCommands(withSubs, 'update submodules')[0]?.action.type,
  'updateSubmodules',
);
