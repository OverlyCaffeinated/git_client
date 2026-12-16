/**
 * GIT-86 file-history viewer: pure helpers, accessible dialog shell and the
 * seams that load a page / a per-commit patch. There is no DOM runner here, so
 * the presentational list is server-rendered while loaders are asserted directly.
 */
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { getFileDiffAtCommit, getFileHistory } from '../src/api.ts';
import { host } from '../src/host.ts';
import {
  appendHistoryPage,
  fetchEntryDiff,
  fetchHistoryPage,
  FileHistoryList,
  FileHistoryModal,
  historyBadge,
  relativeTime,
  renameLabel,
  type FileHistoryLoader,
  type FileDiffAtCommitLoader,
} from '../src/components/FileHistoryModal.tsx';
import type { FileHistoryEntry, FileHistoryPage } from '../src/types.ts';

function entry(oid: string, summary: string, overrides: Partial<FileHistoryEntry> = {}): FileHistoryEntry {
  return {
    oid,
    shortOid: oid.slice(0, 7),
    summary,
    authorName: 'Test Author',
    authorEmail: 'author@example.com',
    timestamp: Date.UTC(2026, 0, 2),
    status: 'M',
    pathAtCommit: 'new.ts',
    previousPath: null,
    ...overrides,
  };
}

const rename = entry('bbbbbbb222', 'rename old.ts to new.ts', {
  status: 'R',
  previousPath: 'old.ts',
});
const oldCommit = entry('aaaaaaa111', 'modify old.ts', {
  pathAtCommit: 'old.ts',
});
const entries = [rename, oldCommit];

// Relative dates are stable and readable without an Intl locale dependency.
const now = Date.UTC(2026, 0, 2, 0, 5, 0);
assert.equal(relativeTime(Date.UTC(2026, 0, 2, 0, 4, 45), now), 'just now');
assert.equal(relativeTime(Date.UTC(2026, 0, 1, 23, 5, 0), now), '1h ago');
assert.equal(relativeTime(Date.UTC(2025, 11, 30), now), '3d ago');
assert.equal(relativeTime(0, now), '—');
assert.equal(historyBadge('R'), 'R');
assert.equal(renameLabel(rename), 'renamed from old.ts');
assert.equal(renameLabel(oldCommit), null);

// Presentational list: short SHA, summary, author, rename badge and Load more.
const listMarkup = renderToStaticMarkup(
  createElement(FileHistoryList, {
    entries,
    selectedOid: rename.oid,
    hasMore: true,
    onSelect: () => {},
    onLoadMore: () => {},
  }),
);
for (const expected of [
  'bbbbbbb',
  'rename old.ts to new.ts',
  'Test Author',
  'renamed from old.ts',
  'aaaaaaa',
  'modify old.ts',
  'Load More',
  'role="listbox"',
  'aria-selected="true"',
]) {
  assert.ok(listMarkup.includes(expected), `list markup must contain ${expected}`);
}

const emptyMarkup = renderToStaticMarkup(
  createElement(FileHistoryList, {
    entries: [],
    selectedOid: null,
    hasMore: false,
    onSelect: () => {},
    onLoadMore: () => {},
  }),
);
assert.match(emptyMarkup, /No commit history for this file yet/);
assert.doesNotMatch(emptyMarkup, /Load More/);

// Accessible dialog shell (effects don't run under server rendering).
const modalMarkup = renderToStaticMarkup(
  createElement(FileHistoryModal, {
    open: true,
    repoPath: '/repo',
    filePath: 'new.ts',
    onClose: () => {},
    onJumpToCommit: () => {},
  }),
);
for (const expected of [
  'role="dialog"',
  'aria-modal="true"',
  'File History',
  'new.ts',
  'Jump to Commit in Timeline',
  'No commit history for this file yet',
]) {
  assert.ok(modalMarkup.includes(expected), `modal markup must contain ${expected}`);
}
assert.equal(
  renderToStaticMarkup(
    createElement(FileHistoryModal, {
      open: false,
      repoPath: '/repo',
      filePath: 'new.ts',
      onClose: () => {},
      onJumpToCommit: () => {},
    }),
  ),
  '',
);

async function main(): Promise<void> {
  // Pagination uses explicit skip/count and appends without duplicating OIDs.
  const pageCalls: Array<[string, string, number, number]> = [];
  const loader: FileHistoryLoader = async (path, filePath, maxCount, skip) => {
    pageCalls.push([path, filePath, maxCount, skip]);
    return {
      entries: skip === 0 ? entries : [oldCommit, entry('ccccccc333', 'older')],
      hasMore: skip === 0,
    };
  };
  const first = await fetchHistoryPage(loader, '/repo', 'new.ts', 0, 2);
  assert.deepEqual(pageCalls, [['/repo', 'new.ts', 2, 0]]);
  assert.equal(first.entries.length, 2);
  assert.equal(first.hasMore, true);
  const next = await fetchHistoryPage(loader, '/repo', 'new.ts', 2, 2);
  assert.deepEqual(pageCalls[1], ['/repo', 'new.ts', 2, 2]);
  const combined = appendHistoryPage(first, next);
  assert.deepEqual(
    combined.entries.map((item) => item.oid),
    [rename.oid, oldCommit.oid, 'ccccccc333'],
    'an entry seen on page one must not be duplicated by Load More',
  );
  assert.equal(combined.hasMore, false);

  // Switching commits loads the patch for that commit's own path, not the
  // path the viewer was opened with (this is what follows renames backwards).
  const diffCalls: Array<[string, string, string]> = [];
  const diffLoader: FileDiffAtCommitLoader = async (path, oid, filePath) => {
    diffCalls.push([path, oid, filePath]);
    return {
      path: filePath,
      oldPath: null,
      status: 'modified',
      isBinary: false,
      oldSize: null,
      newSize: null,
      hunks: [],
      truncated: false,
      totalLines: 0,
      notice: null,
    };
  };
  await fetchEntryDiff(diffLoader, '/repo', rename);
  await fetchEntryDiff(diffLoader, '/repo', oldCommit);
  assert.deepEqual(diffCalls, [
    ['/repo', rename.oid, 'new.ts'],
    ['/repo', oldCommit.oid, 'old.ts'],
  ]);

  // Both commands travel as flat camelCase params on the shared host bridge.
  const invokeCalls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const originalInvoke = host.invoke;
  host.invoke = (async (
    command: string,
    args?: Record<string, unknown>,
  ): Promise<unknown> => {
    invokeCalls.push({ command, args });
    return command === 'get_file_history' ? { entries, hasMore: true } : { path: 'old.ts' };
  }) as typeof host.invoke;
  try {
    const stubPage: FileHistoryPage = await getFileHistory('/repo', 'new.ts', 30, 60);
    assert.equal(stubPage.hasMore, true);
    await getFileDiffAtCommit('/repo', oldCommit.oid, 'old.ts');
  } finally {
    host.invoke = originalInvoke;
  }
  assert.deepEqual(invokeCalls, [
    {
      command: 'get_file_history',
      args: { path: '/repo', filePath: 'new.ts', maxCount: 30, skip: 60 },
    },
    {
      command: 'get_file_diff_at_commit',
      args: { path: '/repo', oid: oldCommit.oid, filePath: 'old.ts' },
    },
  ]);
}

main().then(
  () => console.log('file history tests passed'),
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
