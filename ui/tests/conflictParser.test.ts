/** Pure-Node tests for the GIT-83 conflict marker parser. */
import assert from 'node:assert/strict';

import {
  acceptAll,
  hunkContent,
  isFullyResolved,
  parseConflicts,
  renderResolved,
  UNRESOLVED_MARKER,
  type ResolutionChoice,
} from '../src/components/conflictParser';

const twoWay = [
  'header line',
  '<<<<<<< HEAD',
  'ours one',
  'ours two',
  '=======',
  'theirs one',
  '>>>>>>> incoming',
  'footer line',
  '',
].join('\n');

const diff3 = [
  'before',
  '<<<<<<< ours-label',
  'our value',
  '||||||| base-label',
  'common value',
  '=======',
  'their value',
  '>>>>>>> theirs-label',
  'after',
].join('\n');

const multi = [
  'start',
  '<<<<<<< HEAD',
  'A-ours',
  '=======',
  'A-theirs',
  '>>>>>>> feature',
  'middle',
  '<<<<<<< HEAD',
  'B-ours',
  '=======',
  'B-theirs',
  '>>>>>>> feature',
  'end',
  '',
].join('\n');

// --- parsing -------------------------------------------------------------

{
  const parsed = parseConflicts(twoWay);
  assert.equal(parsed.hunks.length, 1);
  assert.equal(parsed.hunks[0].oursLabel, 'HEAD');
  assert.equal(parsed.hunks[0].theirsLabel, 'incoming');
  assert.equal(parsed.hunks[0].base, null);
  assert.equal(parsed.hunks[0].ours, 'ours one\nours two\n');
  assert.equal(parsed.hunks[0].theirs, 'theirs one\n');
  assert.equal(parsed.pieces.length, 3);
  assert.deepEqual(parsed.pieces[0], { kind: 'text', text: 'header line\n' });
  assert.deepEqual(parsed.pieces[2], { kind: 'text', text: 'footer line\n' });
  // Offsets slice the exact original block.
  assert.equal(
    parsed.text.slice(parsed.hunks[0].start, parsed.hunks[0].end),
    [
      '<<<<<<< HEAD',
      'ours one',
      'ours two',
      '=======',
      'theirs one',
      '>>>>>>> incoming',
      '',
    ].join('\n'),
  );
}

{
  const parsed = parseConflicts(diff3);
  assert.equal(parsed.hunks.length, 1);
  assert.equal(parsed.hunks[0].oursLabel, 'ours-label');
  assert.equal(parsed.hunks[0].baseLabel, 'base-label');
  assert.equal(parsed.hunks[0].theirsLabel, 'theirs-label');
  assert.equal(parsed.hunks[0].base, 'common value\n');
  assert.equal(parsed.hunks[0].ours, 'our value\n');
  assert.equal(parsed.hunks[0].theirs, 'their value\n');
}

{
  const parsed = parseConflicts(multi);
  assert.equal(parsed.hunks.length, 2);
  assert.deepEqual(parsed.hunks.map((h) => h.ours), ['A-ours\n', 'B-ours\n']);
  assert.deepEqual(parsed.hunks.map((h) => h.theirs), ['A-theirs\n', 'B-theirs\n']);
  assert.deepEqual(parsed.pieces.map((p) => p.kind), ['text', 'hunk', 'text', 'hunk', 'text']);
}

// CRLF input keeps its terminators inside each side.
{
  const crlf = twoWay.replaceAll('\n', '\r\n');
  const parsed = parseConflicts(crlf);
  assert.equal(parsed.hunks.length, 1);
  assert.equal(parsed.hunks[0].ours, 'ours one\r\nours two\r\n');
  assert.equal(parsed.hunks[0].theirs, 'theirs one\r\n');
}

// No markers (or a truncated block) means no editable hunks; the text survives.
{
  assert.deepEqual(parseConflicts('clean\nfile\n').hunks, []);
  const truncated = '<<<<<<< HEAD\nours only\n=======\ntheirs only\n';
  const parsed = parseConflicts(truncated);
  assert.equal(parsed.hunks.length, 0);
  assert.equal(parsed.text, truncated);
}

// --- resolution -----------------------------------------------------------

{
  const parsed = parseConflicts(twoWay);
  const hunk = parsed.hunks[0];
  assert.equal(hunkContent(hunk, 'ours'), 'ours one\nours two\n');
  assert.equal(hunkContent(hunk, 'theirs'), 'theirs one\n');
  assert.equal(hunkContent(hunk, 'bothOursTheirs'), 'ours one\nours two\ntheirs one\n');
  assert.equal(hunkContent(hunk, 'bothTheirsOurs'), 'theirs one\nours one\nours two\n');
  assert.equal(hunkContent(hunk, 'manual', 'custom\n'), 'custom\n');

  const crlf = parseConflicts(twoWay.replaceAll('\n', '\r\n')).hunks[0];
  assert.equal(hunkContent(crlf, 'bothOursTheirs'), 'ours one\r\nours two\r\ntheirs one\r\n');
}

{
  const parsed = parseConflicts(multi);
  for (const choice of ['ours', 'theirs', 'bothOursTheirs', 'bothTheirsOurs'] as ResolutionChoice[]) {
    const contents = acceptAll(parsed, choice);
    const resolved = renderResolved(parsed, contents);
    assert.ok(!UNRESOLVED_MARKER.test(resolved), `${choice} left a marker`);
    assert.ok(resolved.startsWith('start\n'));
    assert.ok(resolved.endsWith('end\n'));
    assert.equal(isFullyResolved(resolved, contents), true);
  }
  assert.equal(
    renderResolved(parsed, acceptAll(parsed, 'theirs')),
    'start\nA-theirs\nmiddle\nB-theirs\nend\n',
  );
  assert.equal(
    renderResolved(parsed, acceptAll(parsed, 'bothTheirsOurs')),
    'start\nA-theirs\nA-ours\nmiddle\nB-theirs\nB-ours\nend\n',
  );
}

// An unresolved hunk keeps its markers in the rendered result, and manual
// edits that still contain markers are reported as unresolved.
{
  const parsed = parseConflicts(twoWay);
  const withOneResolved = [hunkContent(parsed.hunks[0], 'ours')];
  const resolved = renderResolved(parsed, withOneResolved);
  assert.ok(!UNRESOLVED_MARKER.test(resolved));
  assert.equal(isFullyResolved(resolved, withOneResolved), true);

  const unresolved = renderResolved(parsed, ['custom\n<<<<<<< HEAD\nagain\n=======\n']);
  assert.ok(UNRESOLVED_MARKER.test(unresolved));
  assert.equal(isFullyResolved(unresolved, ['custom\n<<<<<<< HEAD\nagain\n=======\n']), false);

  const missing = renderResolved(parsed, []);
  assert.ok(UNRESOLVED_MARKER.test(missing), 'unanswered hunk must retain its markers');
}

// An empty side is a valid resolution: clearing a hunk (or accepting a side
// with no lines) must not be reported as an unresolved conflict.
{
  const emptyOurs = [
    'before',
    '<<<<<<< HEAD',
    '=======',
    'theirs one',
    '>>>>>>> incoming',
    'after',
    '',
  ].join('\n');
  const parsed = parseConflicts(emptyOurs);
  assert.equal(parsed.hunks.length, 1);
  assert.equal(parsed.hunks[0].ours, '');
  assert.equal(parsed.hunks[0].theirs, 'theirs one\n');

  const ours = hunkContent(parsed.hunks[0], 'ours');
  assert.equal(ours, '');
  const resolved = renderResolved(parsed, [ours]);
  assert.equal(resolved, 'before\nafter\n');
  assert.ok(!UNRESOLVED_MARKER.test(resolved));
  assert.equal(isFullyResolved(resolved, [ours]), true);
  // Direct manual edits that clear a hunk are equally valid.
  assert.equal(isFullyResolved(resolved, ['']), true);
  // An unanswered slot is still unresolved, however.
  assert.equal(isFullyResolved(resolved, [undefined]), false);
}

// Text outside conflicts is byte-for-byte preserved.
{
  const prefix = 'unrelated ======= line\nnot a marker\n';
  const parsed = parseConflicts(prefix + twoWay);
  assert.equal(parsed.hunks.length, 1);
  const resolved = renderResolved(parsed, acceptAll(parsed, 'ours'));
  assert.ok(resolved.startsWith(prefix));
}
