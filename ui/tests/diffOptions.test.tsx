/**
 * GIT-88: diff option toolbar, API options and whole-file rendering.
 *
 * This workspace has no DOM test runner, so interactive state changes are
 * verified by server-rendering the disabled/enabled markup and by driving the
 * API functions through a temporary host.invoke stub.
 */
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';

import {
  getCommitDiff,
  getCommitFileDiff,
  getCompareDiff,
  getCompareFileDiff,
  getFileContentAtRev,
  getWorkingDiff,
  getWorkingFileDiff,
} from '../src/api';
import { DiffView } from '../src/components/DiffView';
import {
  apiDiffOptions,
  clampContextLines,
  contextLinesToApi,
  DiffOptionsToolbar,
  FullFileView,
  parseContextLines,
} from '../src/components/diffOptions';
import {
  canViewFullFile,
  fullFileRevision,
} from '../src/components/FullDiffModal';
import { host } from '../src/host';
import type { DiffOptions, FileBlobContent, FileDiff } from '../src/types';

// --- Helpers: wire options and clamping ------------------------------------

assert.equal(parseContextLines('full'), 'full');
assert.equal(parseContextLines('20'), 20);
assert.equal(parseContextLines(null), 3);
assert.equal(parseContextLines('bogus'), 3);
assert.equal(clampContextLines(50_000), 10_000);
assert.equal(clampContextLines(-4), 0);
assert.equal(contextLinesToApi('full'), 10_000);
assert.equal(contextLinesToApi(8), 8);

const prefs = { ignoreWhitespace: true, contextLines: 'full' as const };
const wire: DiffOptions = apiDiffOptions(prefs);
assert.deepEqual(wire, { ignoreWhitespace: true, contextLines: 10_000 });

// --- API: every diff command forwards the optional options -----------------

const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
const originalInvoke = host.invoke;
(host as unknown as {
  invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
}).invoke = async (command, args) => {
  calls.push({ command, args: args ?? {} });
  return [] as never;
};

async function checkApi(): Promise<void> {
  await getCommitDiff('/repo', 'abc', wire);
  await getCommitFileDiff('/repo', 'abc', 'a.txt', null, wire);
  await getCompareDiff('/repo', 'a', 'b', true, wire);
  await getCompareFileDiff('/repo', 'a', 'b', true, 'a.txt', null, wire);
  await getWorkingDiff('/repo', false, wire);
  await getWorkingFileDiff('/repo', false, 'a.txt', null, wire);

  for (const call of calls) assert.deepEqual(call.args.options, wire, call.command);
  assert.equal(calls[0].command, 'get_commit_diff');
  assert.equal(calls[1].command, 'get_commit_file_diff');
  assert.equal(calls[2].command, 'get_compare_diff');
  assert.equal(calls[3].command, 'get_compare_file_diff');
  assert.equal(calls[4].command, 'get_working_diff');
  assert.equal(calls[5].command, 'get_working_file_diff');

  calls.length = 0;
  const blob: FileBlobContent = {
    path: 'a.txt',
    rev: 'abc',
    content: 'const x = 1;\n',
    isBinary: false,
    truncated: false,
    sizeBytes: 13,
  };
  (host as unknown as {
    invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  }).invoke = async (command, args) => {
    calls.push({ command, args: args ?? {} });
    return blob as never;
  };
  assert.deepEqual(await getFileContentAtRev('/repo', 'abc', 'a.txt'), blob);
  assert.equal(calls[0].command, 'get_file_content_at_rev');
  assert.deepEqual(calls[0].args, { path: '/repo', rev: 'abc', filePath: 'a.txt' });
  host.invoke = originalInvoke;
}

// --- Full-file source selection --------------------------------------------

assert.equal(fullFileRevision({ kind: 'commit', repoPath: '/repo', hash: 'old' }), 'old');
assert.equal(
  fullFileRevision({
    kind: 'compare', repoPath: '/repo', base: 'a', target: 'b',
    baseLabel: 'a', targetLabel: 'b', threeDot: false,
  }),
  'b',
);
assert.equal(fullFileRevision({ kind: 'working', repoPath: '/repo', staged: false }), null);
assert.equal(fullFileRevision(null), null);
const summary = (status: string, isBinary = false) => ({ status, isBinary }) as never;
assert.equal(canViewFullFile(summary('modified')), true);
assert.equal(canViewFullFile(summary('added')), true);
assert.equal(canViewFullFile(summary('deleted')), false);
assert.equal(canViewFullFile(summary('modified', true)), false);

// --- Toolbar: pill and context dropdown ------------------------------------

const toolbarHtml = renderToStaticMarkup(
  <DiffOptionsToolbar
    ignoreWhitespace
    contextLines="full"
    onIgnoreWhitespaceChange={() => {}}
    onContextLinesChange={() => {}}
    showViewFullFile
    viewFullFileDisabled={false}
    onViewFullFileChange={() => {}}
  />,
);
assert.match(toolbarHtml, /Ignore Whitespace/);
assert.match(toolbarHtml, /Full context/);
assert.match(toolbarHtml, /20 lines/);
assert.match(toolbarHtml, /View Full File/);
assert.match(toolbarHtml, /aria-pressed="true"/);

// --- DiffView: ignore whitespace disables hunk/line staging ----------------

const file: FileDiff = {
  path: 'a.txt',
  oldPath: null,
  status: 'modified',
  isBinary: false,
  oldSize: null,
  newSize: null,
  hunks: [{
    header: '@@ -1 +1 @@',
    oldStart: 1,
    oldLines: 1,
    newStart: 1,
    newLines: 1,
    lines: [
      { origin: 'deletion', content: 'old', oldNumber: 1, newNumber: null },
      { origin: 'addition', content: 'new', oldNumber: null, newNumber: 1 },
    ],
  }],
  truncated: false,
  totalLines: 2,
  notice: null,
};

const renderWorkingDiff = (ignoreWhitespace: boolean): string =>
  renderToStaticMarkup(
    <DiffView
      files={[file]}
      loading={false}
      mode="working"
      showOptionsToolbar
      prefs={{ ignoreWhitespace, contextLines: 3 }}
      onApplyPatch={() => {}}
    />,
  );

const withIgnore = renderWorkingDiff(true);
assert.match(withIgnore, /to stage individual hunks\/lines/);
const stageAt = withIgnore.indexOf('Stage hunk');
assert.ok(stageAt > 0, 'a disabled Stage hunk button is still rendered');
assert.match(withIgnore.slice(Math.max(0, stageAt - 400), stageAt), /disabled/);
assert.doesNotMatch(withIgnore, /role="button"/, 'line selection is disabled too');

const withoutIgnore = renderWorkingDiff(false);
const enabledAt = withoutIgnore.indexOf('Stage hunk');
assert.ok(enabledAt > 0);
assert.doesNotMatch(withoutIgnore.slice(Math.max(0, enabledAt - 400), enabledAt), /disabled/);

// --- FullFileView: syntax-highlighted content with line numbers -------------

const fullHtml = renderToStaticMarkup(
  <FullFileView
    blob={{
      path: 'src/main.ts',
      rev: 'abc',
      content: 'const x = 1;\n// a note\n',
      isBinary: false,
      truncated: false,
      sizeBytes: 24,
    }}
  />,
);
assert.match(fullHtml, /full-file-line-number/);
assert.match(fullHtml, /const/);
assert.match(fullHtml, /syn-keyword/);
assert.match(fullHtml, /syn-comment/);
assert.match(fullHtml, /src\/main\.ts/);

const binaryHtml = renderToStaticMarkup(
  <FullFileView
    blob={{ path: 'a.bin', rev: 'abc', content: null, isBinary: true, truncated: false, sizeBytes: 4 }}
  />,
);
assert.match(binaryHtml, /Binary file/);

checkApi()
  .then(() => console.log('diff options / full-file UI tests passed'))
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
