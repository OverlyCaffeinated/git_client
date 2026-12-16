/**
 * GIT-93 reflog viewer: pure filter/action helpers, accessible dialog shell and
 * the seams that load entries / trigger recovery. There is no DOM runner here,
 * so the presentational list is server-rendered while loaders and recovery
 * callbacks are asserted directly.
 */
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { getReflog } from '../src/api.ts';
import { host } from '../src/host.ts';
import { buildCommands } from '../src/components/paletteCore.ts';
import {
  fetchReflog,
  filterReflog,
  invokeRecovery,
  reflogActionBadge,
  reflogActionKind,
  ReflogList,
  ReflogModal,
  relativeTime,
  type ReflogLoader,
  type ReflogRecoveryAction,
  type ReflogRecoveryHandlers,
} from '../src/components/ReflogModal.tsx';
import type { ReflogEntry, RepoSnapshot } from '../src/types.ts';

function entry(
  oid: string,
  action: string,
  subject: string,
  overrides: Partial<ReflogEntry> = {},
): ReflogEntry {
  return {
    oid,
    shortOid: oid.slice(0, 7),
    selector: 'HEAD@{0}',
    action,
    timestamp: '2026-01-02T03:04:05Z',
    commitSubject: subject,
    ...overrides,
  };
}

const reset = entry('aaaaaaa1111111111111111111111111111111111', 'reset: moving to HEAD~1', 'lost work', {
  selector: 'HEAD@{1}',
});
const commit = entry('bbbbbbb2222222222222222222222222222222222', 'commit (amend): fix | pipe\ttext', 'fix | pipe\ttext');
const rebase = entry('ccccccc3333333333333333333333333333333333', 'rebase (finish): returning to refs/heads/main', 'rebase branch');
const checkout = entry('ddddddd4444444444444444444444444444444444', 'checkout: moving from main to feature', 'checkout main');
const entries = [reset, commit, rebase, checkout];

// Relative dates derive from the ISO-8601 wire string, not a numeric epoch.
const now = Date.parse('2026-01-02T03:05:00Z');
assert.equal(relativeTime('2026-01-02T03:04:45Z', now), 'just now');
assert.equal(relativeTime('2026-01-02T02:05:00Z', now), '1h ago');
assert.equal(relativeTime('2025-12-30T03:05:00Z', now), '3d ago');
assert.equal(relativeTime('', now), '—');

// Action badges are color-coded by the leading verb; `commit (amend)` is amend.
assert.equal(reflogActionKind(reset.action), 'reset');
assert.equal(reflogActionKind(rebase.action), 'rebase');
assert.equal(reflogActionKind(checkout.action), 'checkout');
assert.equal(reflogActionKind(commit.action), 'amend');
assert.equal(reflogActionKind('cherry-pick: abc'), 'other');
assert.equal(reflogActionBadge(reset.action), 'reset');
assert.equal(reflogActionBadge('branch: Created from HEAD'), 'branch');

// Search matches selector, action, short SHA, full OID and subject, ignoring case.
assert.deepEqual(filterReflog(entries, ''), entries);
assert.deepEqual(filterReflog(entries, 'HEAD@{1}').map((item) => item.oid), [reset.oid]);
assert.deepEqual(filterReflog(entries, 'RESET: moving').map((item) => item.oid), [reset.oid]);
assert.deepEqual(filterReflog(entries, 'bbbbbbb').map((item) => item.oid), [commit.oid]);
assert.deepEqual(filterReflog(entries, reset.oid.toLowerCase()).map((item) => item.oid), [reset.oid]);
assert.deepEqual(filterReflog(entries, 'LOST WORK').map((item) => item.oid), [reset.oid]);
assert.deepEqual(filterReflog(entries, 'no such entry'), []);

// Presentational list: selector, copyable short SHA, color badge, subject,
// relative time and the three recovery buttons.
const actions: ReflogRecoveryAction[] = [];
const handlers: ReflogRecoveryHandlers = {
  onCreateBranch: () => actions.push('createBranch'),
  onCherryPick: () => actions.push('cherryPick'),
  onReset: () => actions.push('reset'),
};
const listMarkup = renderToStaticMarkup(
  createElement(ReflogList, {
    entries,
    recovery: handlers,
    onCopy: () => {},
  }),
);
for (const expected of [
  'role="list"',
  'HEAD@{1}',
  'aaaaaaa',
  'aria-label="Copy short SHA aaaaaaa"',
  'reflog-action--reset',
  'reflog-action--amend',
  'lost work',
  'fix | pipe\ttext',
  'Create Branch Here',
  'Cherry-Pick',
  'Reset Here…',
]) {
  assert.ok(listMarkup.includes(expected), `list markup must contain ${expected}`);
}
assert.ok(
  !listMarkup.includes('reflog-time">—<') && /reflog-time[^>]*>[^<]*(ago|just now)/.test(listMarkup),
  'a relative time must render from the ISO timestamp',
);
const emptyMarkup = renderToStaticMarkup(
  createElement(ReflogList, { entries: [], recovery: handlers, onCopy: () => {} }),
);
assert.match(emptyMarkup, /No reflog entries match this filter/);

// Accessible dialog shell (effects don't run under server rendering).
const modalMarkup = renderToStaticMarkup(
  createElement(ReflogModal, {
    open: true,
    repoPath: '/repo',
    onClose: () => {},
    recovery: handlers,
  }),
);
for (const expected of [
  'role="dialog"',
  'aria-modal="true"',
  'Reflog',
  'Browse recent HEAD movements and recover lost commits',
  'Filter by selector, action, short SHA or subject',
]) {
  assert.ok(modalMarkup.includes(expected), `modal markup must contain ${expected}`);
}
assert.equal(
  renderToStaticMarkup(
    createElement(ReflogModal, {
      open: false,
      repoPath: '/repo',
      onClose: () => {},
      recovery: handlers,
    }),
  ),
  '',
);

async function main(): Promise<void> {
  // Recovery routes each row button to the matching App-owned handler and
  // always passes the full OID (never the abbreviated one).
  const recovered: Array<[ReflogRecoveryAction, string]> = [];
  const recorded: ReflogRecoveryHandlers = {
    onCreateBranch: (oid) => recovered.push(['createBranch', oid]),
    onCherryPick: (oid) => recovered.push(['cherryPick', oid]),
    onReset: (oid) => recovered.push(['reset', oid]),
  };
  invokeRecovery('createBranch', reset, recorded);
  invokeRecovery('cherryPick', reset, recorded);
  invokeRecovery('reset', commit, recorded);
  assert.deepEqual(recovered, [
    ['createBranch', reset.oid],
    ['cherryPick', reset.oid],
    ['reset', commit.oid],
  ]);
  assert.deepEqual(actions, [], 'server rendering must not fire click handlers');

  // Loading uses an explicit, backend-clamped limit and tolerates bad payloads.
  const calls: Array<[string, number | null | undefined]> = [];
  const loader: ReflogLoader = async (path, maxCount) => {
    calls.push([path, maxCount]);
    return entries;
  };
  assert.deepEqual(await fetchReflog(loader, '/repo', 250), entries);
  assert.deepEqual(calls, [['/repo', 250]]);
  const broken: ReflogLoader = async () => null as unknown as ReflogEntry[];
  assert.deepEqual(await fetchReflog(broken, '/repo', 100), []);

  // The command travels as flat camelCase params on the shared host bridge.
  const invokeCalls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const originalInvoke = host.invoke;
  host.invoke = (async (
    command: string,
    args?: Record<string, unknown>,
  ): Promise<unknown> => {
    invokeCalls.push({ command, args });
    return entries;
  }) as typeof host.invoke;
  try {
    assert.deepEqual(await getReflog('/repo', 25), entries);
    assert.deepEqual(await getReflog('/repo'), entries);
  } finally {
    host.invoke = originalInvoke;
  }
  assert.deepEqual(invokeCalls, [
    { command: 'get_reflog', args: { path: '/repo', maxCount: 25 } },
    { command: 'get_reflog', args: { path: '/repo', maxCount: undefined } },
  ]);

  // The command palette exposes the exact recovery entry point.
  const commands = buildCommands({
    snapshot: { path: '/repo' } as unknown as RepoSnapshot,
    tabs: [{ id: 'tab-1', name: 'repo', path: '/repo' }],
    activeTabId: 'tab-1',
  });
  const reflogCommand = commands.find((command) => command.id === 'action:openReflog');
  assert.ok(reflogCommand, 'the palette must include an openReflog command');
  assert.equal(reflogCommand?.label, 'Open Reflog (Recover Commits)');
  assert.deepEqual(reflogCommand?.action, { type: 'openReflog' });
  assert.equal(reflogCommand?.disabled, false);
}

main().then(
  () => console.log('reflog tests passed'),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
