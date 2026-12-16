/**
 * GIT-90: Remote Manager modal, remote API params and command palette entries.
 *
 * There is no DOM runner here, so component views are server-rendered and the
 * interactive transitions are exercised through their pure reducer / validator
 * helpers. IPC params are checked through a temporary `host.invoke` stub.
 */
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  addRemote,
  fetchRepo,
  listRemotes,
  removeRemote,
  setBranchUpstream,
  setRemoteUrl,
} from '../src/api';
import { host } from '../src/host';
import { redactCredentials } from '../src/redact';
import { buildCommands, searchCommands } from '../src/components/paletteCore';
import {
  hasDistinctPushUrl,
  RemoteManagerModal,
  remoteManagerReducer,
  validateRemoteName,
  validateRemoteUrl,
} from '../src/components/RemoteManagerModal';
import { pickDefaultUpstream } from '../src/components/SetUpstreamDialog';
import type { RemoteInfo, RepoSnapshot } from '../src/types';

// --- Validation & pure state transitions ------------------------------------

assert.equal(validateRemoteName('origin'), null);
assert.match(validateRemoteName('-bad') ?? '', /dash/);
assert.match(validateRemoteName('a/b') ?? '', /slash/);
assert.match(validateRemoteName('') ?? '', /Enter/);
assert.match(validateRemoteName('has space') ?? '', /letters/);
assert.equal(validateRemoteUrl('https://github.com/o/r.git'), null);
assert.match(validateRemoteUrl('') ?? '', /Enter/);
assert.match(validateRemoteUrl('-danger') ?? '', /dash/);
assert.match(validateRemoteUrl('\ncontrol') ?? '', /control/);

const sample: RemoteInfo = { name: 'origin', fetchUrl: 'https://x/r.git', pushUrl: '' };
assert.equal(hasDistinctPushUrl(sample), false);
assert.equal(hasDistinctPushUrl({ ...sample, pushUrl: 'git@x:r.git' }), true);

let state = remoteManagerReducer({ editing: null, confirmName: null }, { type: 'removeRequest', name: 'origin' });
assert.equal(state.confirmName, 'origin', 'Remove opens the confirm step');
state = remoteManagerReducer(state, { type: 'cancelRemove' });
assert.equal(state.confirmName, null, 'Cancel never removes');
state = remoteManagerReducer(state, { type: 'removeRequest', name: 'origin' });
state = remoteManagerReducer(state, { type: 'removed' });
assert.equal(state.confirmName, null, 'Only the confirmed transition clears it');
state = remoteManagerReducer(state, { type: 'edit', name: 'fork' });
assert.equal(state.editing, 'fork');
state = remoteManagerReducer(state, { type: 'saved' });
assert.equal(state.editing, null);

assert.equal(redactCredentials('https://alice:secret@example.com/r'), 'https://***@example.com/r');
// An '@' inside the password must not leak the trailing part of it.
assert.equal(redactCredentials('https://alice:p@ss@example.com/r'), 'https://***@example.com/r');
assert.equal(redactCredentials('git@github.com:team/r.git'), 'git@github.com:team/r.git');
assert.equal(pickDefaultUpstream('main', ['upstream/main', 'origin/main']), 'origin/main');
assert.equal(pickDefaultUpstream('main', ['upstream/main', 'origin/dev']), 'upstream/main');
assert.equal(pickDefaultUpstream('topic', ['upstream/topic']), 'upstream/topic');

// --- Modal views -------------------------------------------------------------

const remotes: RemoteInfo[] = [
  { name: 'origin', fetchUrl: 'https://github.com/o/r.git', pushUrl: '' },
  { name: 'fork', fetchUrl: 'https://github.com/f/r.git', pushUrl: 'git@github.com:f/r.git' },
];
const noop = () => {};

const html = renderToStaticMarkup(
  <RemoteManagerModal
    path="/repo"
    remotes={remotes}
    onClose={noop}
    onAdd={noop}
    onEdit={noop}
    onFetchPrune={noop}
    onRemove={noop}
  />,
);
assert.match(html, /role="dialog"/);
assert.match(html, /Manage Remotes/);
assert.match(html, /data-remote="origin"/);
assert.match(html, /data-remote="fork"/);
assert.match(html, /https:\/\/github\.com\/o\/r\.git/);
assert.match(html, /https:\/\/github\.com\/f\/r\.git/);
assert.match(html, /<span class="remote-url-label">Push<\/span> git@github\.com:f\/r\.git/);
// Each row exposes Edit, Fetch & Prune and Remove, plus the inline Add form.
for (const name of ['origin', 'fork']) {
  assert.match(html, new RegExp(`aria-label="Edit ${name}"`));
  assert.match(html, new RegExp(`aria-label="Fetch and prune ${name}"`));
  assert.match(html, new RegExp(`aria-label="Remove ${name}"`));
}
assert.match(html, /aria-label="New remote name"/);
assert.match(html, /aria-label="New remote URL"/);
assert.match(html, /Add Remote/);

// Displayed URLs (text and title) are redacted, including '@' in a password.
const credentialHtml = renderToStaticMarkup(
  <RemoteManagerModal
    path="/repo"
    remotes={[
      {
        name: 'origin',
        fetchUrl: 'https://alice:p@ss@example.com/r.git',
        pushUrl: 'https://alice:p@ss@push.example.com/r.git',
      },
    ]}
    onClose={noop}
    onAdd={noop}
    onEdit={noop}
    onFetchPrune={noop}
    onRemove={noop}
  />,
);
assert.doesNotMatch(credentialHtml, /p@ss/);
assert.match(credentialHtml, /title="https:\/\/\*\*\*@example\.com\/r\.git"/);
assert.match(credentialHtml, /<span class="remote-url-label">Fetch<\/span> https:\/\/\*\*\*@example\.com\/r\.git/);
assert.match(credentialHtml, /<span class="remote-url-label">Push<\/span> https:\/\/\*\*\*@push\.example\.com\/r\.git/);

const editHtml = renderToStaticMarkup(
  <RemoteManagerModal
    path="/repo"
    remotes={remotes}
    initialEditName="origin"
    onClose={noop}
    onAdd={noop}
    onEdit={noop}
    onFetchPrune={noop}
    onRemove={noop}
  />,
);
assert.match(editHtml, /aria-label="Fetch URL for origin"/);
assert.match(editHtml, /aria-label="Push URL for origin"/);
assert.match(editHtml, /Save/);

const confirmHtml = renderToStaticMarkup(
  <RemoteManagerModal
    path="/repo"
    remotes={remotes}
    initialConfirmName="origin"
    onClose={noop}
    onAdd={noop}
    onEdit={noop}
    onFetchPrune={noop}
    onRemove={noop}
  />,
);
assert.match(confirmHtml, /Remove remote\?/);
assert.match(confirmHtml, /Remove<\/button>/);
assert.match(confirmHtml, /remote-tracking branches and configuration will be removed/);
assert.doesNotMatch(confirmHtml, /branches will remain/);

// --- Command palette ---------------------------------------------------------

const snapshot = { path: '/repo', head: {}, branches: [], remoteBranches: [] } as unknown as RepoSnapshot;
const commands = buildCommands({
  snapshot,
  tabs: [],
  activeTabId: 'tab',
});
for (const label of ['Fetch & Prune', 'Manage Remotes…']) {
  assert.ok(commands.some((command) => command.label === label), `palette has ${label}`);
}
assert.ok(searchCommands(commands, 'prune').some((command) => command.id === 'action:fetchPrune'));

// --- API params --------------------------------------------------------------

const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
const originalInvoke = host.invoke;
(host as unknown as {
  invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
}).invoke = async (command, args) => {
  calls.push({ command, args: args ?? {} });
  return undefined;
};

async function checkApi(): Promise<void> {
  await fetchRepo('/repo', true);
  assert.equal(calls[0].command, 'fetch_repo');
  assert.deepEqual(calls[0].args, { path: '/repo', prune: true }, 'Fetch & Prune sends prune: true');

  calls.length = 0;
  await fetchRepo('/repo');
  assert.deepEqual(calls[0].args, { path: '/repo', prune: false }, 'plain fetch does not prune');

  calls.length = 0;
  await listRemotes('/repo');
  assert.deepEqual(calls[0], { command: 'list_remotes', args: { path: '/repo' } });

  calls.length = 0;
  await addRemote('/repo', 'upstream', 'https://x/r.git');
  assert.deepEqual(calls[0].args, { path: '/repo', name: 'upstream', url: 'https://x/r.git' });

  calls.length = 0;
  await setRemoteUrl('/repo', 'upstream', 'https://y/r.git', 'git@x:r.git');
  assert.deepEqual(calls[0].args, {
    path: '/repo',
    name: 'upstream',
    url: 'https://y/r.git',
    pushUrl: 'git@x:r.git',
  });

  calls.length = 0;
  await removeRemote('/repo', 'upstream');
  assert.deepEqual(calls[0].args, { path: '/repo', name: 'upstream' });

  calls.length = 0;
  await setBranchUpstream('/repo', 'main', 'origin/main');
  assert.deepEqual(calls[0].args, { path: '/repo', branch: 'main', upstream: 'origin/main' });
  calls.length = 0;
  await setBranchUpstream('/repo', 'main', null);
  assert.deepEqual(calls[0].args, { path: '/repo', branch: 'main', upstream: null });
  host.invoke = originalInvoke;
}

checkApi().then(
  () => console.log('remote manager UI tests passed'),
  (error: unknown) => {
    console.error(error);
    process.exit(1);
  },
);
