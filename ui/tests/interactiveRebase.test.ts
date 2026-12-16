import assert from 'node:assert/strict';

import { host } from '../src/host.ts';
import { getRebaseTodo, runInteractiveRebase } from '../src/api.ts';
import {
  buildRebasePlan,
  reorderRows,
  rowsFromTodo,
  setRowAction,
  validateRebasePlan,
  type RebasePlanRow,
} from '../src/components/rebasePlan.ts';
import type { OperationOutcome, RebaseTodo, RebaseTodoItem } from '../src/types.ts';

function item(oid: string, summary: string): RebaseTodoItem {
  return {
    oid,
    shortOid: oid.slice(0, 7),
    summary,
    author: 'Test Author',
    date: '2026-01-01T00:00:00+00:00',
    action: 'pick',
  };
}

async function main(): Promise<void> {
  // The todo is chronological; rows keep that order until the user moves them.
  const rows = rowsFromTodo([item('aaaaaaa111', 'first'), item('bbbbbbb222', 'second')]);
  assert.deepEqual(
    rows.map((row) => row.item.summary),
    ['first', 'second'],
  );

  // Reordering swaps apply order without mutating the input.
  const moved = reorderRows(rows, 0, 1);
  assert.deepEqual(
    moved.map((row) => row.item.summary),
    ['second', 'first'],
  );
  assert.deepEqual(
    rows.map((row) => row.item.summary),
    ['first', 'second'],
  );
  assert.deepEqual(reorderRows(rows, -1, 1), rows, 'out-of-range move is a no-op');

  // First non-drop cannot be squash/fixup; a leading drop is fine.
  assert.match(validateRebasePlan(setRowAction(rows, 0, 'squash')) ?? '', /first commit/i);
  assert.match(validateRebasePlan(setRowAction(rows, 0, 'fixup')) ?? '', /first commit/i);
  const droppedFirst = setRowAction(rows, 0, 'drop');
  // A dropped row does not count as the commit a squash attaches to.
  assert.match(
    validateRebasePlan(setRowAction(droppedFirst, 1, 'squash')) ?? '',
    /first commit/i,
  );
  const withAnchor = [
    ...droppedFirst,
    { item: item('ccccccc333', 'third'), action: 'pick' as const, message: '' },
  ];
  assert.equal(validateRebasePlan(setRowAction(withAnchor, 2, 'squash')), null);
  assert.match(
    validateRebasePlan(setRowAction(setRowAction(withAnchor, 1, 'drop'), 2, 'drop')) ?? '',
    /at least one/i,
  );

  // Reword needs a message; buildRebasePlan keeps messages and sends explicit drops.
  const reword = setRowAction(rows, 0, 'reword');
  assert.match(validateRebasePlan(reword) ?? '', /new message/i);
  const withMessage: RebasePlanRow[] = reword.map((row, index) =>
    index === 0 ? { ...row, message: 'a better subject' } : row,
  );
  assert.equal(validateRebasePlan(withMessage), null);
  const plan = buildRebasePlan([
    ...withMessage,
    { item: item('ccccccc333', 'gone'), action: 'drop', message: '' },
  ]);
  assert.deepEqual(plan, [
    { action: 'reword', oid: 'aaaaaaa111', newMessage: 'a better subject' },
    { action: 'pick', oid: 'bbbbbbb222', newMessage: null },
    { action: 'drop', oid: 'ccccccc333', newMessage: null },
  ]);

  // The modal's two commands use the same camelCase params on this host too.
  const originalInvoke = host.invoke;
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const todo: RebaseTodo = { items: rows.map((row) => row.item), total: 2, truncated: false };
  const outcome: OperationOutcome = { type: 'completed', message: 'Interactive rebase completed.' };
  host.invoke = async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
    calls.push({ command, args });
    return (command === 'get_rebase_todo' ? todo : outcome) as T;
  };
  try {
    assert.deepEqual(await getRebaseTodo('/repo', 'aaaaaaa111'), todo);
    assert.deepEqual(await runInteractiveRebase('/repo', 'aaaaaaa111', plan), outcome);
  } finally {
    host.invoke = originalInvoke;
  }
  assert.deepEqual(calls, [
    { command: 'get_rebase_todo', args: { path: '/repo', ontoOid: 'aaaaaaa111' } },
    { command: 'run_interactive_rebase', args: { path: '/repo', ontoOid: 'aaaaaaa111', entries: plan } },
  ]);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
