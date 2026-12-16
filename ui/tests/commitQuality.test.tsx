/**
 * GIT-98: commit signature badges, repository identity editor, commit.template
 * and 50/72 character guides.
 *
 * This workspace has no DOM runner: presentational pieces are server-rendered
 * while interactive state is driven with react-test-renderer and host.invoke is
 * stubbed to assert the exact flat camelCase commands/params.
 */
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import TestRenderer, { act } from 'react-test-renderer';

import { getCommitSignature, getRepoCommitConfig, setRepoIdentity } from '../src/api';
import {
  CommitComposer,
  EditIdentityPopover,
  IdentityPill,
  SubjectCounter,
  identityLabel,
  parseCommitTemplate,
  subjectCounterState,
} from '../src/components/CommitComposer';
import { CommitAuthor, signatureBadge, signatureTooltip } from '../src/components/Inspector';
import { host } from '../src/host';
import type { CommitSignature, RepoCommitConfig } from '../src/types';

const config: RepoCommitConfig = {
  userName: 'Ada Lovelace',
  userEmail: 'ada@example.com',
  isLocalIdentity: true,
  commitTemplate: null,
  gpgSignEnabled: true,
};

function signature(status: CommitSignature['status']): CommitSignature {
  return { status, signer: 'Ada Lovelace', keyId: 'ABCDEF0123456789' };
}

async function main(): Promise<void> {
  // ---- 1. Wire models: commands and flat camelCase params ------------------

  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const originalInvoke = host.invoke;
  host.invoke = (async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
    calls.push({ command, args });
    if (command === 'get_repo_commit_config') return config;
    if (command === 'get_commit_signature') return signature('good');
    return undefined;
  }) as typeof host.invoke;
  try {
    assert.deepEqual(await getRepoCommitConfig('/repo'), config);
    await setRepoIdentity('/repo', 'Ada Lovelace', 'ada@example.com');
    assert.deepEqual(await getCommitSignature('/repo', 'abc123'), signature('good'));
  } finally {
    host.invoke = originalInvoke;
  }
  assert.deepEqual(calls, [
    { command: 'get_repo_commit_config', args: { path: '/repo' } },
    {
      command: 'set_repo_identity',
      args: { path: '/repo', name: 'Ada Lovelace', email: 'ada@example.com' },
    },
    { command: 'get_commit_signature', args: { path: '/repo', oid: 'abc123' } },
  ]);

  // ---- 2. Signature badge mapping -----------------------------------------

  assert.equal(signatureBadge('good')?.label, 'Verified');
  for (const status of ['bad', 'revoked'] as const) {
    assert.equal(signatureBadge(status)?.label, 'Bad signature');
  }
  for (const status of ['untrusted', 'no_key', 'expired_key', 'expired_sig'] as const) {
    assert.equal(signatureBadge(status)?.label, 'Unverified');
  }
  assert.equal(signatureBadge('unsigned'), null);
  assert.match(signatureTooltip(signature('good')), /Ada Lovelace/);
  assert.match(signatureTooltip(signature('good')), /ABCDEF0123456789/);

  const good = renderToStaticMarkup(<CommitAuthor name="Ada" email="ada@example.com" signature={signature('good')} />);
  assert.match(good, /signature-badge--good/);
  assert.match(good, /Verified/);
  assert.match(good, /data-signature-status="good"/);
  const bad = renderToStaticMarkup(<CommitAuthor name="Ada" email="ada@example.com" signature={signature('bad')} />);
  assert.match(bad, /signature-badge--bad/);
  assert.match(bad, /Bad signature/);
  const unverified = renderToStaticMarkup(
    <CommitAuthor name="Ada" email="ada@example.com" signature={signature('untrusted')} />,
  );
  assert.match(unverified, /signature-badge--unverified/);
  assert.match(unverified, /Unverified/);
  const unsigned = renderToStaticMarkup(
    <CommitAuthor name="Ada" email="ada@example.com" signature={signature('unsigned')} />,
  );
  assert.doesNotMatch(unsigned, /signature-badge/);
  assert.match(unsigned, /Ada/);

  // ---- 3. 50/72 counter states and mono guide ------------------------------

  assert.equal(subjectCounterState(42), 'ok');
  assert.equal(subjectCounterState(50), 'ok');
  assert.equal(subjectCounterState(51), 'warn');
  assert.equal(subjectCounterState(72), 'warn');
  assert.equal(subjectCounterState(73), 'over');
  const counter42 = renderToStaticMarkup(<SubjectCounter length={42} />);
  assert.match(counter42, /42 \/ 50/);
  assert.match(counter42, /data-counter-state="ok"/);
  const counter55 = renderToStaticMarkup(<SubjectCounter length={55} />);
  assert.match(counter55, /55 \/ 50/);
  assert.match(counter55, /data-counter-state="warn"/);
  assert.match(counter55, /#d97706/);
  const counter80 = renderToStaticMarkup(<SubjectCounter length={80} />);
  assert.match(counter80, /data-counter-state="over"/);
  assert.match(counter80, /#dc2626/);
  assert.match(counter80, /considered too long/);

  // commit.template: strip Git's `#` instructions and split subject/body.
  assert.deepEqual(
    parseCommitTemplate('# comment\n\nFix the parser  \n# more notes\n\nFirst paragraph\nSecond paragraph\n\n'),
    { summary: 'Fix the parser', description: 'First paragraph\nSecond paragraph' },
  );
  assert.deepEqual(parseCommitTemplate(''), { summary: '', description: '' });

  // ---- 4. Identity pill and popover ----------------------------------------

  assert.equal(identityLabel(config), 'Committing as Ada Lovelace <ada@example.com>');
  assert.equal(identityLabel(null), 'Git identity not configured');
  const pill = renderToStaticMarkup(<IdentityPill config={config} onEdit={() => {}} />);
  assert.match(pill, /Committing as Ada Lovelace &lt;ada@example\.com&gt;/);
  assert.match(pill, /aria-label="GPG signing enabled"/);
  const pillPlain = renderToStaticMarkup(
    <IdentityPill config={{ ...config, gpgSignEnabled: false }} onEdit={() => {}} />,
  );
  assert.doesNotMatch(pillPlain, /GPG signing enabled/);

  const popover = renderToStaticMarkup(
    <EditIdentityPopover
      name="Ada Lovelace"
      email="ada@example.com"
      onChangeName={() => {}}
      onChangeEmail={() => {}}
      onSave={() => {}}
      onCancel={() => {}}
    />,
  );
  assert.match(popover, /aria-label="Edit Local Identity"/);
  assert.match(popover, /aria-label="Local Git name"/);
  assert.match(popover, /aria-label="Local Git email"/);
  assert.match(popover, /identity-popover-save/);
  assert.match(popover, /Save/);

  // ---- 5. Composer interaction: template, counter and identity save --------

  const templateConfig: RepoCommitConfig = {
    ...config,
    commitTemplate: '# Please describe the change\nAdd the widget\n\n# Body notes\nLonger explanation\n',
  };
  const invoked: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const interactiveInvoke = host.invoke;
  host.invoke = (async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
    invoked.push({ command, args });
    return undefined;
  }) as typeof host.invoke;

  let renderer!: TestRenderer.ReactTestRenderer;
  const renderComposer = (props: { commitConfig?: RepoCommitConfig | null } = {}) => (
    <CommitComposer
      stagedCount={1}
      repoPath="/repo"
      commitConfig={'commitConfig' in props ? props.commitConfig : templateConfig}
      onCommit={async () => true}
    />
  );
  try {
    act(() => {
      renderer = TestRenderer.create(renderComposer());
    });

    // The template auto-prefills an empty composer once, with `#` lines gone.
    const summaryInput = (): TestRenderer.ReactTestInstance =>
      renderer.root.find((node) => node.props.id === 'commit-summary' && node.type === 'input');
    const bodyInput = (): TestRenderer.ReactTestInstance =>
      renderer.root.find((node) => node.props.id === 'commit-description' && node.type === 'textarea');
    assert.equal(summaryInput().props.value, 'Add the widget');
    assert.equal(bodyInput().props.value, 'Longer explanation');

    // Clearing both fields brings back the explicit Load Template button.
    act(() => {
      summaryInput().props.onChange({ target: { value: '' } });
      bodyInput().props.onChange({ target: { value: '' } });
    });
    const loadButton = renderer.root.find(
      (node) => node.type === 'button' && node.props.className === 'commit-load-template',
    );
    assert.ok(loadButton, 'Load Template button appears for an empty composer');
    act(() => {
      (loadButton.props.onClick as () => void)();
    });
    assert.equal(summaryInput().props.value, 'Add the widget');
    assert.equal(bodyInput().props.value, 'Longer explanation');

    // Live counter: amber above 50, red above 72.
    act(() => {
      summaryInput().props.onChange({ target: { value: 'x'.repeat(55) } });
    });
    assert.equal(
      renderer.root.find((node) => node.props.className === 'commit-subject-counter').props[
        'data-counter-state'
      ],
      'warn',
    );
    act(() => {
      summaryInput().props.onChange({ target: { value: 'x'.repeat(80) } });
    });
    assert.equal(
      renderer.root.find((node) => node.props.className === 'commit-subject-counter').props[
        'data-counter-state'
      ],
      'over',
    );
    // The 72-column guide is rendered beside the monospace body textarea.
    assert.ok(renderer.root.findAll((node) => node.props.className === 'commit-body-guide-line').length > 0);

    // Identity pill -> popover -> Save writes the local identity only.
    const pillButton = renderer.root.find(
      (node) => node.type === 'button' && node.props.className === 'identity-pill',
    );
    act(() => {
      (pillButton.props.onClick as () => void)();
    });
    const nameInput = (): TestRenderer.ReactTestInstance =>
      renderer.root.find((node) => node.props['aria-label'] === 'Local Git name');
    const emailInput = (): TestRenderer.ReactTestInstance =>
      renderer.root.find((node) => node.props['aria-label'] === 'Local Git email');
    assert.equal(nameInput().props.value, 'Ada Lovelace');
    act(() => {
      nameInput().props.onChange({ target: { value: 'Grace Hopper' } });
      emailInput().props.onChange({ target: { value: 'grace@example.com' } });
    });
    const saveButton = renderer.root.find(
      (node) => node.type === 'button' && node.props.className === 'identity-popover-save',
    );
    act(() => {
      (saveButton.props.onClick as () => void)();
    });
    await Promise.resolve();
    assert.deepEqual(invoked, [
      {
        command: 'set_repo_identity',
        args: { path: '/repo', name: 'Grace Hopper', email: 'grace@example.com' },
      },
    ]);
    const updatedPill = renderer.root.find(
      (node) => node.type === 'button' && node.props.className === 'identity-pill',
    );
    assert.equal(updatedPill.props['aria-label'], 'Committing as Grace Hopper <grace@example.com>');
    assert.equal(
      renderer.root.findAll((node) => node.props.className === 'identity-popover').length,
      0,
      'the popover closes after a successful save',
    );
  } finally {
    act(() => renderer.unmount());
    host.invoke = interactiveInvoke;
  }

  console.log('GIT-98 commit quality UI tests passed');
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
