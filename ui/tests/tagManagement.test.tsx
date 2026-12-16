/**
 * GIT-92 tag management tests. There is no DOM runner in this workspace, so
 * the confirmation dialog and the Inspector's annotated-tag card are asserted
 * from server-rendered markup, while the confirmed delete path is exercised
 * through the same injectable seam App uses (api.deleteTag → host.invoke).
 */
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';

import { deleteTag } from '../src/api';
import { host } from '../src/host';
import { TagDetailsCard } from '../src/components/TagDetailsCard';
import {
  DeleteTagDialog,
  performTagDelete,
  tagDeleteMessage,
} from '../src/components/tagDelete';
import type { TagDetails } from '../src/types';

void (async () => {
// ---- 1. Deleting a tag requires confirmation and calls deleteTag ----------

assert.equal(
  tagDeleteMessage('v1.0.0'),
  'Delete local tag v1.0.0? This does not delete the tag from remotes.',
);

const confirmed = renderToStaticMarkup(
  <DeleteTagDialog open name="v1.0.0" onConfirm={() => {}} onCancel={() => {}} />,
);
assert.match(confirmed, /role="dialog"/);
assert.match(confirmed, /aria-modal="true"/);
assert.match(confirmed, /Delete tag\?/);
assert.match(confirmed, /Delete local tag v1\.0\.0\?/);
assert.match(confirmed, /does not delete the tag from remotes/);
assert.match(confirmed, /btn--danger/, 'the confirm button is the destructive one');

// A closed dialog renders nothing: no hover click can delete without the
// explicit confirmation step owned by App.
assert.equal(
  renderToStaticMarkup(
    <DeleteTagDialog open={false} name="v1.0.0" onConfirm={() => {}} onCancel={() => {}} />,
  ),
  '',
);

// The confirmed action reaches the host with flat camelCase params — exactly
// the call App makes through runMutation after onConfirm fires.
const calls: { command: string; args: Record<string, unknown> }[] = [];
const originalInvoke = host.invoke;
host.invoke = (async (command: string, args?: Record<string, unknown>) => {
  calls.push({ command, args: args ?? {} });
  return undefined;
}) as typeof host.invoke;
try {
  await performTagDelete('/repo', 'v1.0.0', deleteTag);
} finally {
  host.invoke = originalInvoke;
}
assert.deepEqual(calls, [
  { command: 'delete_tag', args: { path: '/repo', name: 'v1.0.0' } },
]);

// ---- 2. The annotated tag card renders tagger, date and full message ------

const annotated: TagDetails = {
  name: 'v2.0.0',
  targetOid: 'a'.repeat(40),
  isAnnotated: true,
  taggerName: 'Release Bot',
  taggerEmail: 'bot@example.com',
  taggerDate: '2026-12-15T10:30:00+00:00',
  message: 'Release v2\n\nHighlights:\n- faster graph\n- tag details',
};

const card = renderToStaticMarkup(<TagDetailsCard details={annotated} />);
assert.match(card, /Annotated Tag Details/);
assert.match(card, /data-tag-name="v2\.0\.0"/);
assert.match(card, /class="tag-details-tagger"/);
assert.match(card, /Release Bot/);
assert.match(card, /bot@example\.com/);
assert.match(card, /class="tag-details-date"/);
assert.match(card, /2026-12-15T10:30:00\+00:00/);
assert.match(card, /class="tag-details-body"/);
assert.match(card, /Release v2/);
assert.match(card, /Highlights:/);
assert.match(card, /faster graph/);
assert.match(card, /tag details/);
// Newlines survive into the <pre>, so multiline bodies are not collapsed.
assert.ok(card.includes('Release v2\n\nHighlights:\n- faster graph'));

const withDelete = renderToStaticMarkup(
  <TagDetailsCard details={annotated} onDelete={() => {}} />,
);
assert.match(withDelete, /aria-label="Delete tag v2\.0\.0"/);
assert.match(withDelete, /class="btn btn--danger btn--small tag-details-delete"/);

// Lightweight tags render cleanly without a tagger or a message.
const lightweight: TagDetails = {
  name: 'v-light',
  targetOid: 'b'.repeat(40),
  isAnnotated: false,
  taggerName: null,
  taggerEmail: null,
  taggerDate: null,
  message: null,
};
const lightCard = renderToStaticMarkup(<TagDetailsCard details={lightweight} />);
assert.match(lightCard, /Lightweight Tag/);
assert.doesNotMatch(lightCard, /Annotated Tag Details/);
assert.doesNotMatch(lightCard, /class="tag-details-tagger"/);
assert.match(lightCard, /no tagger or message/);

console.log('GIT-92 tag management UI tests passed');
})();
