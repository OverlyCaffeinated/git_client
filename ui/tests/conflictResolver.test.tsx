/**
 * Server-rendered smoke test for the GIT-83 resolver dialog (GIT-83).
 *
 * There is no DOM test runner in this workspace, so this asserts the accessible
 * dialog shell and the controls that are present before loading completes.
 * Hunk-resolution logic itself is covered exhaustively by conflictParser.test.ts.
 */
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';

import { ConflictResolverModal } from '../src/components/ConflictResolverModal';

const html = renderToStaticMarkup(
  <ConflictResolverModal
    repoPath="/repo"
    files={['conflict.txt', 'nested/other.txt']}
    initialPath="conflict.txt"
    onClose={() => {}}
    onResolved={() => {}}
    onError={() => {}}
  />,
);

assert.match(html, /role="dialog"/);
assert.match(html, /aria-modal="true"/);
assert.match(html, /Resolve conflicts/);
assert.match(html, /conflict\.txt/);
assert.match(html, /nested\/other\.txt/);
assert.match(html, /Mark Resolved &amp; Stage/);
assert.match(html, /Accept All Ours/);
assert.match(html, /Accept All Theirs/);
assert.match(html, /Loading conflict/);
console.log('conflict resolver component smoke test passed');
