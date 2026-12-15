/**
 * Pure, DOM-free unified-patch construction for hunk/line staging (GIT-70).
 *
 * The backend applies these patches with `git apply -`, so the text emitted
 * here must be a complete, valid patch: file headers with accurate prefixes,
 * a recalculated hunk header, correctly prefixed body lines, and the
 * `\ No newline at end of file` marker when the source line had none.
 *
 * Nothing in this module touches React, the host bridge, or Git itself; the
 * unit tests in `ui/tests/patchBuilder.test.ts` exercise it directly.
 */
import type { DiffHunk, DiffLine, FileDiff, PatchTarget } from '../types';

export type PatchAction = 'stage' | 'unstage' | 'discard';

/** What the UI hands to App: a ready-to-send patch plus its semantics. */
export interface PatchRequest {
  action: PatchAction;
  patch: string;
  target: PatchTarget;
  reverse: boolean;
  /** Human-readable label for toasts and the discard confirmation. */
  description: string;
}

type Kind = 'add' | 'del' | 'ctx';
type OutputKind = Kind | 'drop';

const NO_NEWLINE = '\\ No newline at end of file';

function kindOf(line: DiffLine): Kind {
  const origin = String(line.origin ?? '').toLowerCase();
  if (origin === '+' || origin.indexOf('add') !== -1) return 'add';
  if (origin === '-' || origin.indexOf('del') !== -1 || origin.indexOf('remov') !== -1) {
    return 'del';
  }
  return 'ctx';
}

function prefix(kind: Kind): string {
  return kind === 'add' ? '+' : kind === 'del' ? '-' : ' ';
}

function status(file: FileDiff): string {
  return String(file.status ?? '').toLowerCase();
}

/**
 * An added/untracked file. The status alone decides this: inferring it from a
 * `-0,0` hunk misclassifies a modified file that only gains lines at EOF.
 */
function isAdded(file: FileDiff): boolean {
  const value = status(file);
  return value === 'added' || value === 'a' || value === 'untracked' || value === 'u';
}

/** A deleted file. A tracked file emptied to zero bytes is *modified*, not deleted. */
function isDeleted(file: FileDiff): boolean {
  const value = status(file);
  return value === 'deleted' || value === 'd';
}

function oldPath(file: FileDiff): string {
  return file.oldPath || file.path;
}

/** Git C-quotes a path only when it contains characters that would be ambiguous. */
function quotePath(path: string): string {
  if (!/["\\\t\n\r]/.test(path) && !path.startsWith(' ') && !path.endsWith(' ')) {
    return path;
  }
  return `"${path
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\t/g, '\\t')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')}"`;
}

function headerPath(prefixValue: string, path: string): string {
  return quotePath(`${prefixValue}${path}`);
}

interface Emitted {
  text: string;
  oldNumber: number | null;
  newNumber: number | null;
  noNewline: boolean;
}

/**
 * Walk the hunk once, converting the original lines to the lines the patch
 * should contain. Line numbers are tracked per side so a partial selection
 * can still emit an accurate `@@ -start,count +start,count @@` header even
 * when leading lines were dropped or a deletion became a context line.
 */
function emitLines(
  hunk: DiffHunk,
  selected: ReadonlySet<number>,
  reverse: boolean,
  wholeHunk: boolean,
): Emitted[] {
  const out: Emitted[] = [];
  // A side that starts at 0 (an added or deleted file) has no original lines;
  // if a conversion introduces lines on it they must be numbered from 1.
  let oldCursor = hunk.oldStart || 1;
  let newCursor = hunk.newStart || 1;

  hunk.lines.forEach((line, index) => {
    const kind = kindOf(line);
    const isChange = kind !== 'ctx';
    const picked = wholeHunk || (isChange && selected.has(index));

    let output: OutputKind = kind;
    if (!wholeHunk && isChange && !picked) {
      // Staging keeps unselected deletions as context and drops additions;
      // reverse (unstage/discard) does the mirror image.
      output = reverse && kind === 'add' ? 'ctx' : !reverse && kind === 'del' ? 'ctx' : 'drop';
    }
    if (output === 'drop') {
      // The line is absent from both sides of the rebuilt patch. Advancing a
      // cursor here would shift the start of any later first-surviving line,
      // so leave the counters untouched: subsequent lines are renumbered as
      // though the dropped line never existed.
      return;
    }

    const oldNumber = kind === 'add' ? (output === 'ctx' ? oldCursor : null) : oldCursor;
    const newNumber = kind === 'del' ? (output === 'ctx' ? newCursor : null) : newCursor;
    out.push({
      text: `${prefix(output)}${line.content}`,
      oldNumber,
      newNumber,
      // Preserve the marker even when a change was converted to context: the
      // original final line still lacked a newline, and `assemble` decides
      // whether it lands at the end of a side (and may emit the marker there).
      noNewline: Boolean(line.noNewline),
    });

    if (kind === 'ctx') {
      oldCursor += 1;
      newCursor += 1;
    } else if (kind === 'del') {
      oldCursor += 1;
      if (output === 'ctx') newCursor += 1;
    } else {
      newCursor += 1;
      if (output === 'ctx') oldCursor += 1;
    }
  });

  return out;
}

function assemble(file: FileDiff, hunk: DiffHunk, lines: Emitted[]): string {
  let oldCount = 0;
  let newCount = 0;
  let oldStart = hunk.oldStart;
  let newStart = hunk.newStart;
  let foundOld = false;
  let foundNew = false;
  for (const line of lines) {
    const marker = line.text.charAt(0);
    if (marker === '-' || marker === ' ') oldCount += 1;
    if (marker === '+' || marker === ' ') newCount += 1;
    if (!foundOld && line.oldNumber !== null) {
      oldStart = line.oldNumber;
      foundOld = true;
    }
    if (!foundNew && line.newNumber !== null) {
      newStart = line.newNumber;
      foundNew = true;
    }
  }
  // A side that ends up empty must point at the line *before* the old range —
  // e.g. dropping the `+` of a one-line replacement yields `+0,0`, not `+1,0`.
  // Hunks that were already empty (`-0,0` / `+0,0`) keep their original start.
  if (!foundOld && oldCount === 0 && hunk.oldLines > 0) {
    oldStart = Math.max(0, hunk.oldStart - 1);
  }
  if (!foundNew && newCount === 0 && hunk.newLines > 0) {
    newStart = Math.max(0, hunk.newStart - 1);
  }

  // Keep any section heading Git appended to the original hunk header.
  const marker = hunk.header?.lastIndexOf('@@') ?? -1;
  const section = marker >= 0 && hunk.header ? hunk.header.slice(marker + 2) : '';

  // `/dev/null` and a `new`/`deleted file mode` line are only correct when the
  // *rebuilt* side is completely empty and the source file is genuinely added
  // or deleted. A partial selection on an added/deleted file produces an
  // ordinary modification patch instead.
  const newFile = isAdded(file) && oldCount === 0;
  const deletedFile = isDeleted(file) && newCount === 0;

  const from = oldPath(file) || file.path || '';
  const to = file.path || from;
  const header = [
    `diff --git ${headerPath('a/', from)} ${headerPath('b/', to)}`,
    ...(newFile ? ['new file mode 100644'] : []),
    ...(deletedFile ? ['deleted file mode 100644'] : []),
    `--- ${newFile ? '/dev/null' : headerPath('a/', from)}`,
    `+++ ${deletedFile ? '/dev/null' : headerPath('b/', to)}`,
    `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@${section}`,
  ];

  // `\ No newline at end of file` is only valid on the final line of a side.
  let lastOld = -1;
  let lastNew = -1;
  lines.forEach((line, index) => {
    const marker = line.text.charAt(0);
    if (marker === '-' || marker === ' ') lastOld = index;
    if (marker === '+' || marker === ' ') lastNew = index;
  });
  const body: string[] = [];
  lines.forEach((line, index) => {
    body.push(line.text);
    const marker = line.text.charAt(0);
    const atSideEnd =
      marker === ' '
        ? index === lastOld && index === lastNew
        : marker === '-'
          ? index === lastOld
          : index === lastNew;
    if (line.noNewline && atSideEnd) body.push(NO_NEWLINE);
  });
  return [...header, ...body].join('\n') + '\n';
}

/** Rebuild a complete patch for one hunk exactly as it was displayed. */
export function buildHunkPatch(file: FileDiff, hunk: DiffHunk): string {
  return assemble(file, hunk, emitLines(hunk, new Set<number>(), false, true));
}

/**
 * Rebuild a patch for a partial hunk selection. `selectedLineIndices` are
 * indices into `hunk.lines`; only `+`/`-` lines can be selected.
 *
 * - staging (`reverse = false`): unselected `+` lines are omitted and
 *   unselected `-` lines become context lines;
 * - unstaging/discarding (`reverse = true`): unselected `-` lines are omitted
 *   and unselected `+` lines become context lines.
 */
export function buildLineSelectionPatch(
  file: FileDiff,
  hunk: DiffHunk,
  selectedLineIndices: ReadonlySet<number>,
  reverse: boolean,
): string {
  return assemble(file, hunk, emitLines(hunk, selectedLineIndices, reverse, false));
}

/** Convenience factory used by the diff viewers. */
export function patchRequest(
  action: PatchAction,
  file: FileDiff,
  hunk: DiffHunk,
  selectedLineIndices: ReadonlySet<number> | null,
  description: string,
): PatchRequest {
  const reverse = action !== 'stage';
  const patch = selectedLineIndices
    ? buildLineSelectionPatch(file, hunk, selectedLineIndices, reverse)
    : buildHunkPatch(file, hunk);
  return {
    action,
    patch,
    target: action === 'discard' ? 'worktree' : 'index',
    reverse,
    description,
  };
}
