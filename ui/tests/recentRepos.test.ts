/** Pure-Node tests for the GIT-79 recent repositories MRU helpers. */
import assert from 'node:assert/strict';

import {
  addRecentRepo,
  MAX_RECENT_REPOS,
  parseRecentRepos,
  removeRecentRepo,
  serializeRecentRepos,
  type RecentRepo,
} from '../src/components/recentRepos';

function repo(path: string, name: string, lastOpenedAt: number): RecentRepo {
  return { path, name, lastOpenedAt };
}

/* Most-recently opened goes to the top; reopening moves an entry back up. */
let list = addRecentRepo([], '/repos/alpha', 'alpha', 100);
list = addRecentRepo(list, '/repos/beta', 'beta', 200);
list = addRecentRepo(list, '/repos/gamma', 'gamma', 300);
assert.deepEqual(
  list.map((item) => item.name),
  ['gamma', 'beta', 'alpha'],
);
list = addRecentRepo(list, '/repos/alpha', 'alpha renamed', 400);
assert.deepEqual(
  list.map((item) => item.name),
  ['alpha renamed', 'gamma', 'beta'],
);
assert.equal(list[0].lastOpenedAt, 400);
assert.equal(list.length, 3);

/* rootKey dedupes trailing separators and Windows drive-letter casing. */
let deduped = addRecentRepo([repo('/repos/beta/', 'beta', 200)], '/repos/beta', 'Beta', 300);
assert.equal(deduped.length, 1);
assert.equal(deduped[0].name, 'Beta');
assert.equal(deduped[0].lastOpenedAt, 300);
deduped = addRecentRepo(
  [repo('C:\\Repos\\App', 'app', 200)],
  'c:\\repos\\app\\',
  'App',
  300,
);
assert.equal(deduped.length, 1);
assert.equal(deduped[0].path, 'c:\\repos\\app\\');

/* The list is capped at 12, evicting the least recently opened entry. */
let capped: RecentRepo[] = [];
for (let index = 0; index < MAX_RECENT_REPOS + 4; index += 1) {
  capped = addRecentRepo(capped, `/repos/repo-${index}`, `repo-${index}`, index);
}
assert.equal(capped.length, MAX_RECENT_REPOS);
assert.equal(capped[0].name, `repo-${MAX_RECENT_REPOS + 3}`);
assert.equal(capped[capped.length - 1].name, 'repo-4');
assert.equal(capped.some((item) => item.name === 'repo-3'), false);

/* Removal is by root key, not exact string, and leaves the rest in order. */
const remaining = removeRecentRepo(list, '/repos/beta/');
assert.deepEqual(
  remaining.map((item) => item.name),
  ['alpha renamed', 'gamma'],
);
assert.deepEqual(removeRecentRepo(list, '/repos/not-open'), list);
assert.deepEqual(removeRecentRepo(list, ''), list);

/* Valid JSON round-trips through storage. */
const serialized = serializeRecentRepos(list);
assert.deepEqual(parseRecentRepos(serialized), list);

/* Corrupt / legacy / unexpected JSON never throws and never yields junk. */
assert.deepEqual(parseRecentRepos(null), []);
assert.deepEqual(parseRecentRepos(''), []);
assert.deepEqual(parseRecentRepos('{not json'), []);
assert.deepEqual(parseRecentRepos('null'), []);
assert.deepEqual(parseRecentRepos('{}'), []);
assert.deepEqual(parseRecentRepos('"a string"'), []);
assert.deepEqual(parseRecentRepos('[1, null, {}, {"path": ""}]'), []);
assert.deepEqual(parseRecentRepos(JSON.stringify(['/repos/legacy/', 42, null])), [
  repo('/repos/legacy/', 'legacy', 0),
]);
assert.deepEqual(parseRecentRepos(JSON.stringify([{ path: '/repos/old', name: 'Old' }])), [
  repo('/repos/old', 'Old', 0),
]);
// Duplicate entries in hand-edited storage collapse by root key.
assert.deepEqual(
  parseRecentRepos(
    JSON.stringify([
      repo('/repos/a/', 'a', 20),
      repo('/repos/a', 'a again', 10),
      repo('/repos/b', 'b', 5),
    ]),
  ),
  [repo('/repos/a/', 'a', 20), repo('/repos/b', 'b', 5)],
);

console.log('recentRepos: ok');
