/**
 * GIT-89: force-with-lease push options, confirmation warnings and remote tag
 * API calls. This workspace has no DOM runner, so interactive state is checked
 * through pure helpers plus server-rendered markup (as in diffOptions.test.tsx)
 * and the API is driven through a temporary host.invoke stub.
 */
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';

import { deleteRemoteTag, pushRepo, pushRemote, pushTag } from '../src/api';
import { ConfirmDialog } from '../src/components/ConfirmDialog';
import {
  DEFAULT_REMOTE,
  forcePushWarning,
  isNonFastForward,
  pushOptionsFor,
  PushSplitButton,
  remoteChoices,
} from '../src/components/pushMenu';
import { host } from '../src/host';
import type { RepoSnapshot } from '../src/types';

// --- Pure helpers: force always means lease, never raw force ----------------

assert.deepEqual(pushOptionsFor('normal'), {});
assert.deepEqual(pushOptionsFor('force'), {
  forceWithLease: true,
  setUpstream: true,
  pushTags: false,
});
assert.deepEqual(pushOptionsFor('tags'), {
  forceWithLease: false,
  setUpstream: false,
  pushTags: true,
});
for (const mode of ['normal', 'force', 'tags'] as const) {
  assert.ok(!('force' in pushOptionsFor(mode)), `${mode} must not expose raw force`);
}

const warning = forcePushWarning('main', 'origin/main');
assert.match(warning.title, /force push/i);
assert.match(warning.message, /"main"/, 'warning must name the branch');
assert.match(warning.message, /origin\/main/, 'warning must name the upstream');
assert.match(warning.message, /--force-with-lease/, 'warning must explain the lease');
assert.match(warning.message, /unseen/i, 'warning must explain unseen remote commits');
assert.match(
  forcePushWarning('feature', null).message,
  /first push/,
  'a branch without upstream must be described as a first push',
);

assert.equal(isNonFastForward('[rejected] main -> main (non-fast-forward)'), true);
assert.equal(isNonFastForward('fatal: unable to access remote: authentication failed'), false);

// A real GitError is serialized with a friendly message that deliberately
// omits the git jargon (git-core/src/error.rs); only `details` retains it.
// handlePush therefore checks both fields — a recovery action keyed off the
// friendly message alone is unreachable in production.
const serializedPushError = {
  kind: 'network',
  message: 'failed to push some refs to /tmp/remote.git',
  hint: null,
  details: 'git push origin main\nerror: failed to push some refs\nerror: (non-fast-forward)',
  friendly:
    'The push was rejected because the remote branch has newer commits. ' +
    'Pull those changes first, then push again.',
};
const friendlyMessage = serializedPushError.friendly; // errorMessage() prefers `friendly`
const rawDetails = serializedPushError.details; // errorDetails() reads `details`
assert.equal(
  isNonFastForward(friendlyMessage),
  false,
  'the friendly message hides the non-fast-forward phrase',
);
assert.equal(isNonFastForward(rawDetails ?? ''), true, 'raw details still contain the phrase');
assert.equal(
  isNonFastForward(rawDetails ?? '') || isNonFastForward(friendlyMessage),
  true,
  'the force-with-lease recovery action is offered from details even when the message is friendly',
);
assert.equal(
  isNonFastForward('authentication failed') || isNonFastForward(''),
  false,
  'a non-rejection error must not offer the recovery action',
);

assert.equal(DEFAULT_REMOTE, 'origin');
assert.deepEqual(
  remoteChoices({
    remoteBranches: [
      { remote: 'upstream' },
      { remote: 'origin' },
      { remote: 'upstream' },
    ],
  } as unknown as RepoSnapshot),
  ['origin', 'upstream'],
);
assert.deepEqual(remoteChoices(null), ['origin']);
assert.deepEqual(
  remoteChoices({ remoteBranches: [{ remote: 'upstream' }] } as unknown as RepoSnapshot),
  ['upstream'],
  'a repo without origin must default to its sole remote',
);

// --- Split button: dropdown offers both confirmed alternatives ---------------

const split = renderToStaticMarkup(
  <PushSplitButton
    onPush={() => {}}
    onForcePush={() => {}}
    onPushTags={() => {}}
    ahead={2}
    defaultMenuOpen
  />,
);
assert.match(split, /role="menu"/);
assert.match(split, /aria-expanded="true"/);
assert.match(split, /Force Push \(with lease\)/);
assert.match(split, /Push All Tags/);
assert.match(split, /sync-badge--ahead/);

const collapsed = renderToStaticMarkup(
  <PushSplitButton onPush={() => {}} onForcePush={() => {}} onPushTags={() => {}} />,
);
assert.doesNotMatch(collapsed, /Force Push \(with lease\)/, 'default Push stays primary');
assert.match(collapsed, /aria-haspopup="menu"/);

// A detached/unborn HEAD disables the group: the menu must not render and the
// explanatory title replaces the normal action hints.
const blocked = renderToStaticMarkup(
  <PushSplitButton
    onPush={() => {}}
    onForcePush={() => {}}
    onPushTags={() => {}}
    disabled
    blockedTitle="Check out a branch to pull or push (HEAD is detached)."
    defaultMenuOpen
  />,
);
assert.doesNotMatch(blocked, /role="menu"/, 'a disabled group must not expose its dropdown');
assert.match(blocked, /aria-expanded="false"/);
assert.match(blocked, /Check out a branch to pull or push/);

// --- Confirmation: the warning is shown before any mutation ------------------

const confirmed = renderToStaticMarkup(
  <ConfirmDialog
    open
    danger
    title={warning.title}
    confirmLabel="Force Push (with lease)"
    onConfirm={() => {}}
    onCancel={() => {}}
  >
    <p>{warning.message}</p>
  </ConfirmDialog>,
);
assert.match(confirmed, /role="dialog"/);
assert.match(confirmed, /will be rewritten/);
assert.match(confirmed, /--force-with-lease/);
assert.match(confirmed, /Force Push \(with lease\)/);

// --- API: all three commands use the exact camelCase wire params -------------

const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
const originalInvoke = host.invoke;
(host as unknown as {
  invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
}).invoke = async (command, args) => {
  calls.push({ command, args: args ?? {} });
  return '' as never;
};

async function checkApi(): Promise<void> {
  // An ordinary push with no options remains backward compatible.
  await pushRemote('/repo');
  assert.deepEqual(calls[0], {
    command: 'push_remote',
    args: { path: '/repo', options: {} },
  });

  // Confirming the force dialog sends forceWithLease, never a raw force flag.
  await pushRepo('/repo', pushOptionsFor('force'));
  assert.equal(calls[1].command, 'push_remote');
  assert.deepEqual(calls[1].args.options, {
    forceWithLease: true,
    setUpstream: true,
    pushTags: false,
  });
  assert.ok(!('force' in (calls[1].args.options as object)));

  await pushRepo('/repo', pushOptionsFor('tags'));
  assert.equal(pushRemote, pushRepo, 'legacy alias must target the same command');
  assert.deepEqual((calls[2].args.options as { pushTags: boolean }).pushTags, true);

  // Tag push/delete are explicit refspecs on the wire (validated in core).
  await pushTag('/repo', 'origin', 'v1');
  assert.deepEqual(calls[3], {
    command: 'push_tag',
    args: { path: '/repo', remote: 'origin', tagName: 'v1' },
  });
  await deleteRemoteTag('/repo', 'origin', 'v1');
  assert.deepEqual(calls[4], {
    command: 'delete_remote_tag',
    args: { path: '/repo', remote: 'origin', tagName: 'v1' },
  });

  host.invoke = originalInvoke;
}

checkApi()
  .then(() => console.log('GIT-89 force push / remote tag UI tests passed'))
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
