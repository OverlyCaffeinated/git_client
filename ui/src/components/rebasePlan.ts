/**
 * Pure helpers behind the interactive rebase planner (GIT-84).
 *
 * No React or host imports: the modal only edits `RebasePlanRow[]` through
 * these functions, so ordering, action changes, validation and wire-plan
 * construction can be exercised in Node without mounting a browser.
 */
import type { RebaseAction, RebasePlanEntry, RebaseTodoItem } from '../types';

/** Every action the row dropdown offers, in git todo order. */
export const REBASE_ACTIONS: readonly RebaseAction[] = [
  'pick',
  'reword',
  'edit',
  'squash',
  'fixup',
  'drop',
];

/** One locally editable row. `message` is only used by reword/squash. */
export interface RebasePlanRow {
  item: RebaseTodoItem;
  action: RebaseAction;
  message: string;
}

/** Initial rows: the todo is already in chronological (oldest-first) order. */
export function rowsFromTodo(items: readonly RebaseTodoItem[]): RebasePlanRow[] {
  return items.map((item) => ({ item, action: item.action, message: '' }));
}

/** Change one row's action without disturbing the others or their order. */
export function setRowAction(
  rows: readonly RebasePlanRow[],
  index: number,
  action: RebaseAction,
): RebasePlanRow[] {
  return rows.map((row, position) => (position === index ? { ...row, action } : row));
}

/** Change the inline message of one row. */
export function setRowMessage(
  rows: readonly RebasePlanRow[],
  index: number,
  message: string,
): RebasePlanRow[] {
  return rows.map((row, position) => (position === index ? { ...row, message } : row));
}

/** Move a row up/down. Out-of-range moves are no-ops that still copy the list. */
export function reorderRows<T>(rows: readonly T[], from: number, to: number): T[] {
  const copy = [...rows];
  if (from === to || from < 0 || to < 0 || from >= copy.length || to >= copy.length) {
    return copy;
  }
  const [moved] = copy.splice(from, 1);
  copy.splice(to, 0, moved);
  return copy;
}

export function hasDrops(rows: readonly RebasePlanRow[]): boolean {
  return rows.some((row) => row.action === 'drop');
}

/**
 * Reject plans git would refuse before any ref is touched. The first surviving
 * (non-drop) row needs a real commit to squash/fixup into, and reword always
 * needs a message. Returns a user-facing reason, or `null` when valid.
 */
export function validateRebasePlan(rows: readonly RebasePlanRow[]): string | null {
  let first: RebaseAction | null = null;
  for (const row of rows) {
    if (row.action === 'drop') continue;
    if (first === null) first = row.action;
    if (row.action === 'reword' && !row.message.trim()) {
      return `Enter a new message for ${row.item.shortOid} or change its action.`;
    }
  }
  if (first === null) return 'Keep at least one commit in the rebase plan.';
  if (first === 'squash' || first === 'fixup') {
    return 'The first commit cannot be squash or fixup: there is nothing to combine it into.';
  }
  return null;
}

/**
 * Translate edited rows into the backend's flat, camelCase plan entries.
 * Dropped rows are sent as explicit `drop` entries (not omitted) so git's
 * `rebase.missingCommitsCheck = error` cannot reject the generated todo.
 */
export function buildRebasePlan(rows: readonly RebasePlanRow[]): RebasePlanEntry[] {
  return rows.map((row) => ({
    action: row.action,
    oid: row.item.oid,
    // Squash with no message keeps git's composed template; reword is
    // guaranteed non-empty by validateRebasePlan before this is called.
    newMessage: row.message.trim() ? row.message : null,
  }));
}
