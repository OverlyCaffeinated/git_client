import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  SquashCommitsDialog,
  buildSquashMessage,
  submitSquash,
  type SquashFn,
} from '../src/components/SquashCommitsDialog.tsx';
import type { CommitSummary } from '../src/types.ts';

function commit(hash: string, subject: string): CommitSummary {
  return {
    hash,
    shortHash: hash.slice(0, 7),
    parents: [],
    authorName: 'Test',
    authorEmail: 'test@example.com',
    authorTime: 0,
    committerName: 'Test',
    committerEmail: 'test@example.com',
    committerTime: 0,
    subject,
    hasBody: false,
    body: null,
  };
}

const range = [
  commit('ccccccc', 'third change'),
  commit('bbbbbbb', 'second change'),
  commit('aaaaaaa', 'first change'),
];

// GIT-85: the textarea is prefilled with the combined commit subjects, newest
// first, and the dialog is editable (the value comes from component state).
assert.equal(buildSquashMessage(range), 'third change\nsecond change\nfirst change');
assert.equal(buildSquashMessage([commit('x', '  spaced  ')]), 'spaced');
assert.equal(buildSquashMessage([]), '');

const baseProps = {
  repoPath: '/repo',
  commits: range,
  oldestOid: 'aaaaaaa',
  squash: async () => 'new-oid',
  onDone: () => {},
  onError: () => {},
  onCancel: () => {},
};

const markup = renderToStaticMarkup(
  createElement(SquashCommitsDialog, { ...baseProps, open: true, pushedWarning: true }),
);
assert.match(markup, /third change\nsecond change\nfirst change/);
assert.match(markup, /Combine <strong>3<\/strong> commits/);
assert.match(markup, /already be pushed to upstream/);
assert.match(markup, /class="squash-warning" role="alert"/);

const safeMarkup = renderToStaticMarkup(
  createElement(SquashCommitsDialog, { ...baseProps, open: true, pushedWarning: false }),
);
assert.doesNotMatch(safeMarkup, /already be pushed to upstream/);
assert.equal(
  renderToStaticMarkup(
    createElement(SquashCommitsDialog, { ...baseProps, open: false, pushedWarning: false }),
  ),
  '',
);

// Confirming really invokes the injected `api.squashCommits` seam with the
// repository path, target OID and the (edited) message, then reports the OID.
async function main(): Promise<void> {
  const calls: Array<[string, string, string]> = [];
  const squash: SquashFn = async (path, oldestOid, message) => {
    calls.push([path, oldestOid, message]);
    return 'squashed-oid';
  };
  const done: string[] = [];
  await submitSquash(squash, '/repo', 'aaaaaaa', '  edited message  ', (oid) => done.push(oid), () => {});
  assert.deepEqual(calls, [['/repo', 'aaaaaaa', 'edited message']]);
  assert.deepEqual(done, ['squashed-oid']);

  // A blank message never reaches the API.
  const errors: string[] = [];
  await submitSquash(squash, '/repo', 'aaaaaaa', '   ', () => {}, (m) => errors.push(m));
  assert.equal(calls.length, 1);
  assert.match(errors[0], /Enter a commit message/);

  // Hook/refusal failures are surfaced, not silently swallowed.
  await submitSquash(
    async () => {
      throw new Error('hook refused');
    },
    '/repo',
    'aaaaaaa',
    'message',
    () => {},
    (m) => errors.push(m),
  );
  assert.match(errors[1], /hook refused/);
}

main()
  .then(() => console.log('squash dialog tests passed'))
  .catch((error) => {
    console.error(error);
    process.exit(1);
  });
