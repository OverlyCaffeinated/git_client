/** Pure-Node tests for the GIT-70 unified patch builder. */
import assert from 'node:assert/strict';

import {
  buildHunkPatch,
  buildLineSelectionPatch,
  patchRequest,
} from '../src/components/patchBuilder';
import type { DiffHunk, DiffLine, FileDiff, FileStatus, LineOrigin } from '../src/types';

function line(
  origin: LineOrigin,
  content: string,
  oldNumber: number | null = null,
  newNumber: number | null = null,
  noNewline = false,
): DiffLine {
  return { origin, content, oldNumber, newNumber, noNewline };
}

function hunk(header: string, lines: DiffLine[]): DiffHunk {
  const numbers = header.match(/^@@ -(\d+),?(\d*) \+(\d+),?(\d*) @@/);
  if (!numbers) throw new Error(`bad test header: ${header}`);
  return {
    header,
    oldStart: Number(numbers[1]),
    oldLines: numbers[2] ? Number(numbers[2]) : 1,
    newStart: Number(numbers[3]),
    newLines: numbers[4] ? Number(numbers[4]) : 1,
    lines,
  };
}

function file(path: string, status: FileStatus, hunks: DiffHunk[], oldPath: string | null = null): FileDiff {
  return {
    path,
    oldPath,
    status,
    isBinary: false,
    oldSize: null,
    newSize: null,
    hunks,
    truncated: false,
    totalLines: hunks.reduce((sum, item) => sum + item.lines.length, 0),
    notice: null,
  };
}

const patchText = (lines: string[]): string => `${lines.join('\n')}\n`;
const NO_NEWLINE = '\\ No newline at end of file';

// ---- Whole hunks -----------------------------------------------------------

{
  const f = file('a.txt', 'modified', [
    hunk('@@ -1,1 +1,3 @@', [
      line('context', 'one', 1, 1),
      line('addition', 'two', null, 2),
      line('addition', 'three', null, 3),
    ]),
  ]);
  assert.equal(
    buildHunkPatch(f, f.hunks[0]),
    patchText([
      'diff --git a/a.txt b/a.txt',
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1,1 +1,3 @@',
      ' one',
      '+two',
      '+three',
    ]),
  );
}

{
  const f = file('gone.txt', 'deleted', [
    hunk('@@ -1,2 +0,0 @@', [
      line('deletion', 'one', 1),
      line('deletion', 'two', 2),
    ]),
  ]);
  assert.equal(
    buildHunkPatch(f, f.hunks[0]),
    patchText([
      'diff --git a/gone.txt b/gone.txt',
      'deleted file mode 100644',
      '--- a/gone.txt',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      '-one',
      '-two',
    ]),
  );
}

{
  const f = file('new.txt', 'added', [
    hunk('@@ -0,0 +1,2 @@', [
      line('addition', 'hello', null, 1),
      line('addition', 'world', null, 2),
    ]),
  ]);
  assert.equal(
    buildHunkPatch(f, f.hunks[0]),
    patchText([
      'diff --git a/new.txt b/new.txt',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/new.txt',
      '@@ -0,0 +1,2 @@',
      '+hello',
      '+world',
    ]),
  );
}

// Paths with spaces stay unquoted and the hunk's section heading is preserved.
{
  const f = file('with space.txt', 'modified', [
    hunk('@@ -1,1 +1,2 @@ function greet()', [
      line('context', 'greet', 1, 1),
      line('addition', 'world', null, 2),
    ]),
  ]);
  assert.equal(
    buildHunkPatch(f, f.hunks[0]),
    patchText([
      'diff --git a/with space.txt b/with space.txt',
      '--- a/with space.txt',
      '+++ b/with space.txt',
      '@@ -1,1 +1,2 @@ function greet()',
      ' greet',
      '+world',
    ]),
  );
}

// ---- Partial selections ----------------------------------------------------

{
  // Single addition: the other addition is omitted; counts and start move.
  const f = file('a.txt', 'modified', [
    hunk('@@ -1,1 +1,3 @@', [
      line('context', 'one', 1, 1),
      line('addition', 'two', null, 2),
      line('addition', 'three', null, 3),
    ]),
  ]);
  assert.equal(
    buildLineSelectionPatch(f, f.hunks[0], new Set([1]), false),
    patchText([
      'diff --git a/a.txt b/a.txt',
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1,1 +1,2 @@',
      ' one',
      '+two',
    ]),
  );
  // Multi-line addition selection keeps both and recomputes the new count.
  assert.equal(
    buildLineSelectionPatch(f, f.hunks[0], new Set([1, 2]), false),
    buildHunkPatch(f, f.hunks[0]),
  );
}

{
  // Staging unselected deletions become context so they survive in the index.
  const f = file('mixed.txt', 'modified', [
    hunk('@@ -2,4 +2,4 @@', [
      line('context', 'ctx', 2, 2),
      line('deletion', 'oldA', 3),
      line('addition', 'newA', null, 3),
      line('deletion', 'oldB', 4),
      line('addition', 'newB', null, 4),
      line('context', 'tail', 5, 5),
    ]),
  ]);
  assert.equal(
    buildLineSelectionPatch(f, f.hunks[0], new Set([2]), false),
    patchText([
      'diff --git a/mixed.txt b/mixed.txt',
      '--- a/mixed.txt',
      '+++ b/mixed.txt',
      '@@ -2,4 +2,5 @@',
      ' ctx',
      ' oldA',
      '+newA',
      ' oldB',
      ' tail',
    ]),
  );
  // Reverse: unselected deletions are omitted, unselected additions stay as
  // context. The two sides still get accurate counts (5 old / 4 new here).
  assert.equal(
    buildLineSelectionPatch(f, f.hunks[0], new Set([1]), true),
    patchText([
      'diff --git a/mixed.txt b/mixed.txt',
      '--- a/mixed.txt',
      '+++ b/mixed.txt',
      '@@ -2,5 +2,4 @@',
      ' ctx',
      '-oldA',
      ' newA',
      ' newB',
      ' tail',
    ]),
  );
}

{
  // Single deletion selected from a pure-deletion hunk; the other deletion
  // becomes context for staging and is omitted for a discard.
  const f = file('del.txt', 'modified', [
    hunk('@@ -1,3 +1,1 @@', [
      line('context', 'ctx', 1, 1),
      line('deletion', 'one', 2),
      line('deletion', 'two', 3),
    ]),
  ]);
  assert.equal(
    buildLineSelectionPatch(f, f.hunks[0], new Set([2]), false),
    patchText([
      'diff --git a/del.txt b/del.txt',
      '--- a/del.txt',
      '+++ b/del.txt',
      '@@ -1,3 +1,2 @@',
      ' ctx',
      ' one',
      '-two',
    ]),
  );
  assert.equal(
    buildLineSelectionPatch(f, f.hunks[0], new Set([2]), true),
    patchText([
      'diff --git a/del.txt b/del.txt',
      '--- a/del.txt',
      '+++ b/del.txt',
      '@@ -1,2 +1,1 @@',
      ' ctx',
      '-two',
    ]),
  );
}

{
  // A single addition of a newly added file, and a single deletion of a
  // deleted file, both still produce valid file headers.
  const added = file('new.txt', 'added', [
    hunk('@@ -0,0 +1,2 @@', [
      line('addition', 'hello', null, 1),
      line('addition', 'world', null, 2),
    ]),
  ]);
  assert.equal(
    buildLineSelectionPatch(added, added.hunks[0], new Set([1]), false),
    patchText([
      'diff --git a/new.txt b/new.txt',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/new.txt',
      '@@ -0,0 +1,1 @@',
      '+world',
    ]),
  );

  const deleted = file('gone.txt', 'deleted', [
    hunk('@@ -1,2 +0,0 @@', [
      line('deletion', 'one', 1),
      line('deletion', 'two', 2),
    ]),
  ]);
  assert.equal(
    buildLineSelectionPatch(deleted, deleted.hunks[0], new Set([0]), true),
    patchText([
      'diff --git a/gone.txt b/gone.txt',
      'deleted file mode 100644',
      '--- a/gone.txt',
      '+++ /dev/null',
      '@@ -1,1 +0,0 @@',
      '-one',
    ]),
  );
}

// Missing trailing newline must be marked on both sides, including after a
// partial selection converted the counterpart into a context line.
{
  const f = file('tail.txt', 'modified', [
    hunk('@@ -1,1 +1,1 @@', [
      line('deletion', 'old', 1, null, true),
      line('addition', 'new', null, 1, true),
    ]),
  ]);
  assert.equal(
    buildHunkPatch(f, f.hunks[0]),
    patchText([
      'diff --git a/tail.txt b/tail.txt',
      '--- a/tail.txt',
      '+++ b/tail.txt',
      '@@ -1,1 +1,1 @@',
      '-old',
      NO_NEWLINE,
      '+new',
      NO_NEWLINE,
    ]),
  );
  assert.equal(
    buildLineSelectionPatch(f, f.hunks[0], new Set([0]), false),
    patchText([
      'diff --git a/tail.txt b/tail.txt',
      '--- a/tail.txt',
      '+++ b/tail.txt',
      '@@ -1,1 +0,0 @@',
      '-old',
      NO_NEWLINE,
    ]),
  );
}

// Regression: a tracked file emptied to zero bytes is modified, not deleted,
// so it must keep a regular header instead of deleting itself from the index.
{
  const f = file('emptied.txt', 'modified', [
    hunk('@@ -1,2 +0,0 @@', [
      line('deletion', 'one', 1),
      line('deletion', 'two', 2),
    ]),
  ]);
  assert.equal(
    buildHunkPatch(f, f.hunks[0]),
    patchText([
      'diff --git a/emptied.txt b/emptied.txt',
      '--- a/emptied.txt',
      '+++ b/emptied.txt',
      '@@ -1,2 +0,0 @@',
      '-one',
      '-two',
    ]),
  );
}

// Regression: partial unstage of an added file turns the remaining `+` lines
// into context, which requires a regular patch, not a new-file patch.
{
  const added = file('new.txt', 'added', [
    hunk('@@ -0,0 +1,2 @@', [
      line('addition', 'hello', null, 1),
      line('addition', 'world', null, 2),
    ]),
  ]);
  assert.equal(
    buildLineSelectionPatch(added, added.hunks[0], new Set([1]), true),
    patchText([
      'diff --git a/new.txt b/new.txt',
      '--- a/new.txt',
      '+++ b/new.txt',
      '@@ -1,1 +1,2 @@',
      ' hello',
      '+world',
    ]),
  );
}

// Regression: partial stage of a deleted file keeps the unselected deletions
// as context, so the rebuilt patch is a regular modification.
{
  const deleted = file('gone.txt', 'deleted', [
    hunk('@@ -1,2 +0,0 @@', [
      line('deletion', 'one', 1),
      line('deletion', 'two', 2),
    ]),
  ]);
  assert.equal(
    buildLineSelectionPatch(deleted, deleted.hunks[0], new Set([0]), false),
    patchText([
      'diff --git a/gone.txt b/gone.txt',
      '--- a/gone.txt',
      '+++ b/gone.txt',
      '@@ -1,2 +1,1 @@',
      '-one',
      ' two',
    ]),
  );
}

// Regression: dropping leading `+` lines must not shift newStart off 1.
{
  const f = file('a.txt', 'modified', [
    hunk('@@ -1,1 +1,3 @@', [
      line('addition', 'a', null, 1),
      line('addition', 'b', null, 2),
      line('context', 'tail', 1, 3),
    ]),
  ]);
  assert.equal(
    buildLineSelectionPatch(f, f.hunks[0], new Set([1]), false),
    patchText([
      'diff --git a/a.txt b/a.txt',
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1,1 +1,2 @@',
      '+b',
      ' tail',
    ]),
  );
}

// Regression: converting a no-newline deletion into context must not leave a
// `\ No newline...` marker in the middle of the rebuilt hunk.
{
  const f = file('tail.txt', 'modified', [
    hunk('@@ -1,1 +1,3 @@', [
      line('deletion', 'old', 1, null, true),
      line('addition', 'old2', null, 1),
      line('addition', 'new', null, 2),
    ]),
  ]);
  assert.equal(
    buildLineSelectionPatch(f, f.hunks[0], new Set([2]), false),
    patchText([
      'diff --git a/tail.txt b/tail.txt',
      '--- a/tail.txt',
      '+++ b/tail.txt',
      '@@ -1,1 +1,2 @@',
      ' old',
      '+new',
    ]),
  );
}

// Round 2: a converted context line that was the last line on its side keeps
// its end-of-file marker. Unstaging line 1 of an added file "hello\nworld"
// (no trailing newline) leaves " world" as a final context line.
{
  const added = file('new.txt', 'added', [
    hunk('@@ -0,0 +1,2 @@', [
      line('addition', 'hello', null, 1),
      line('addition', 'world', null, 2, true),
    ]),
  ]);
  assert.equal(
    buildLineSelectionPatch(added, added.hunks[0], new Set([0]), true),
    patchText([
      'diff --git a/new.txt b/new.txt',
      '--- a/new.txt',
      '+++ b/new.txt',
      '@@ -1,1 +1,2 @@',
      '+hello',
      ' world',
      NO_NEWLINE,
    ]),
  );
}

// Round 2: staging the first deletion of a modified file whose tail had no
// newline keeps the marker on the converted " line2" context line.
{
  const modified = file('m.txt', 'modified', [
    hunk('@@ -1,2 +1,2 @@', [
      line('deletion', 'line1', 1),
      line('deletion', 'line2', 2, null, true),
      line('addition', 'LINE1', null, 1),
      line('addition', 'LINE2', null, 2, true),
    ]),
  ]);
  assert.equal(
    buildLineSelectionPatch(modified, modified.hunks[0], new Set([0]), false),
    patchText([
      'diff --git a/m.txt b/m.txt',
      '--- a/m.txt',
      '+++ b/m.txt',
      '@@ -1,2 +1,1 @@',
      '-line1',
      ' line2',
      NO_NEWLINE,
    ]),
  );
}

// Round 2: staging the first deletion of a deleted file whose tail had no
// newline keeps the marker on the converted " two" context line.
{
  const deleted = file('gone.txt', 'deleted', [
    hunk('@@ -1,2 +0,0 @@', [
      line('deletion', 'one', 1),
      line('deletion', 'two', 2, null, true),
    ]),
  ]);
  assert.equal(
    buildLineSelectionPatch(deleted, deleted.hunks[0], new Set([0]), false),
    patchText([
      'diff --git a/gone.txt b/gone.txt',
      '--- a/gone.txt',
      '+++ b/gone.txt',
      '@@ -1,2 +1,1 @@',
      '-one',
      ' two',
      NO_NEWLINE,
    ]),
  );
}

// Regression: paths with characters that are ambiguous in a patch header are
// C-quoted on both the diff --git and ---/+++ lines.
{
  const f = file('quo"te.txt', 'modified', [
    hunk('@@ -1,1 +1,2 @@', [
      line('context', 'x', 1, 1),
      line('addition', 'y', null, 2),
    ]),
  ]);
  assert.equal(
    buildHunkPatch(f, f.hunks[0]),
    patchText([
      'diff --git "a/quo\\"te.txt" "b/quo\\"te.txt"',
      '--- "a/quo\\"te.txt"',
      '+++ "b/quo\\"te.txt"',
      '@@ -1,1 +1,2 @@',
      ' x',
      '+y',
    ]),
  );
}

// Convenience factory maps each UI action onto target/reverse.
{
  const f = file('a.txt', 'modified', [
    hunk('@@ -1,1 +1,2 @@', [
      line('context', 'one', 1, 1),
      line('addition', 'two', null, 2),
    ]),
  ]);
  const stage = patchRequest('stage', f, f.hunks[0], null, 'Stage hunk');
  assert.equal(stage.target, 'index');
  assert.equal(stage.reverse, false);
  assert.equal(stage.patch, buildHunkPatch(f, f.hunks[0]));

  const unstage = patchRequest('unstage', f, f.hunks[0], new Set([1]), 'Unstage 1 line');
  assert.equal(unstage.target, 'index');
  assert.equal(unstage.reverse, true);
  assert.equal(unstage.patch, buildLineSelectionPatch(f, f.hunks[0], new Set([1]), true));

  const discard = patchRequest('discard', f, f.hunks[0], null, 'Discard hunk');
  assert.equal(discard.target, 'worktree');
  assert.equal(discard.reverse, true);
}

console.log('patchBuilder tests passed');
