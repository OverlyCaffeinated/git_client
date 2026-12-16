import { useEffect, useState, type MouseEvent as ReactMouseEvent } from 'react';
import { getRebaseTodo, runInteractiveRebase } from '../api';
import type { OperationOutcome, RebaseAction } from '../types';
import {
  REBASE_ACTIONS,
  buildRebasePlan,
  hasDrops,
  reorderRows,
  rowsFromTodo,
  setRowAction,
  setRowMessage,
  validateRebasePlan,
  type RebasePlanRow,
} from './rebasePlan';

export interface InteractiveRebaseModalProps {
  /** Repository path captured when the dialog was opened (tab-safe). */
  path: string;
  /** Full OID of the commit the rebase is based on (exclusive). */
  ontoOid: string;
  onClose(): void;
  /** Called after the command resolves; the host closes/refreshes/toasts. */
  onFinished(outcome: OperationOutcome): void;
}

const ACTION_HINTS: Record<RebaseAction, string> = {
  pick: 'Keep the commit as-is',
  reword: 'Change the commit message',
  edit: 'Pause for a manual amend',
  squash: 'Combine into the previous commit (keep its message by default)',
  fixup: 'Combine into the previous commit and discard this message',
  drop: 'Remove this commit entirely',
};

function errorText(error: unknown): string {
  const value = error as { friendly?: unknown; message?: unknown } | null;
  if (typeof value?.friendly === 'string' && value.friendly.trim()) return value.friendly;
  if (typeof value?.message === 'string' && value.message.trim()) return value.message;
  return 'The interactive rebase could not be started.';
}

/**
 * Visual `git rebase -i` planner (GIT-84). Rows are shown in apply order —
 * oldest at the top, newest at the bottom — matching git's todo file. Every
 * edit stays local until Start Rebase sends one flat plan to the backend.
 */
export function InteractiveRebaseModal({
  path,
  ontoOid,
  onClose,
  onFinished,
}: InteractiveRebaseModalProps) {
  const [rows, setRows] = useState<RebasePlanRow[]>([]);
  const [total, setTotal] = useState(0);
  const [truncated, setTruncated] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDrop, setConfirmDrop] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    getRebaseTodo(path, ontoOid)
      .then((todo) => {
        if (cancelled) return;
        setRows(rowsFromTodo(todo.items));
        setTotal(todo.total);
        setTruncated(todo.truncated);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setError(errorText(cause));
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [path, ontoOid]);

  // App's global Escape handler is on window; block it in the capture phase
  // while a rebase is running so the dialog cannot be dismissed mid-flight.
  useEffect(() => {
    if (!busy) return;
    const blockEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    };
    window.addEventListener('keydown', blockEscape, true);
    return () => window.removeEventListener('keydown', blockEscape, true);
  }, [busy]);

  const handleBackdrop = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget && !busy) onClose();
  };

  /** Every local edit clears stale validation/drop-confirmation banners. */
  const applyRowEdit = (next: RebasePlanRow[]) => {
    setRows(next);
    setError(null);
    setConfirmDrop(false);
  };

  const handleStart = () => {
    if (busy || loading || truncated) return;
    const validation = validateRebasePlan(rows);
    if (validation) {
      setConfirmDrop(false);
      setError(validation);
      return;
    }
    if (hasDrops(rows) && !confirmDrop) {
      setError(null);
      setConfirmDrop(true);
      return;
    }
    setConfirmDrop(false);
    setError(null);
    setBusy(true);
    void runInteractiveRebase(path, ontoOid, buildRebasePlan(rows))
      .then(onFinished)
      .catch((cause: unknown) => {
        setError(errorText(cause));
        setBusy(false);
      });
  };

  return (
    <div className="modal-overlay" onClick={handleBackdrop}>
      <div
        className="modal-card rebase-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="rebase-modal-title"
      >
        <h2 id="rebase-modal-title" className="modal-title">
          Interactive Rebase
        </h2>
        <p className="rebase-note">
          Apply order is oldest at the top, newest at the bottom. Reorder with the arrows,
          then choose what to do with each commit.
        </p>
        {truncated && (
          <p className="rebase-truncated" role="status">
            Showing the first {rows.length} of {total} commits. Starting a rebase is disabled
            until you choose a more recent base that includes the rest.
          </p>
        )}

        {loading ? (
          <p className="rebase-loading">Loading commits…</p>
        ) : rows.length === 0 ? (
          <p className="rebase-empty" role="status">
            There are no commits after this base to rebase. Choose an earlier commit.
          </p>
        ) : (
          <div className="rebase-list" role="list" aria-label="Rebase todo">
            {rows.map((row, index) => (
              <div className="rebase-row" role="listitem" key={row.item.oid}>
                <div className="rebase-row-moves">
                  <button
                    type="button"
                    className="btn btn--ghost btn--small"
                    aria-label={`Move ${row.item.shortOid} earlier`}
                    title="Move earlier (apply before the previous commit)"
                    disabled={index === 0 || busy}
                    onClick={() => applyRowEdit(reorderRows(rows, index, index - 1))}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="btn btn--ghost btn--small"
                    aria-label={`Move ${row.item.shortOid} later`}
                    title="Move later (apply after the next commit)"
                    disabled={index === rows.length - 1 || busy}
                    onClick={() => applyRowEdit(reorderRows(rows, index, index + 1))}
                  >
                    ↓
                  </button>
                </div>
                <div className="rebase-row-body">
                  <div className="rebase-row-heading">
                    <code className="rebase-sha">{row.item.shortOid}</code>
                    <span className="rebase-summary" title={row.item.summary}>
                      {row.item.summary}
                    </span>
                    <span className="rebase-author" title={row.item.author}>
                      {row.item.author}
                    </span>
                  </div>
                  <div className="rebase-row-edit">
                    <label className="rebase-action-label">
                      Action
                      <select
                        value={row.action}
                        title={ACTION_HINTS[row.action]}
                        disabled={busy}
                        onChange={(event) =>
                          applyRowEdit(setRowAction(rows, index, event.target.value as RebaseAction))
                        }
                      >
                        {REBASE_ACTIONS.map((action) => (
                          <option key={action} value={action}>
                            {action}
                          </option>
                        ))}
                      </select>
                    </label>
                    {(row.action === 'reword' || row.action === 'squash') && (
                      <label className="rebase-message-label">
                        {row.action === 'reword' ? 'New message' : 'Combined message (optional)'}
                        <textarea
                          rows={2}
                          value={row.message}
                          disabled={busy}
                          placeholder={
                            row.action === 'reword'
                              ? 'Enter the replacement commit message'
                              : 'Leave blank to keep git’s combined message'
                          }
                          onChange={(event) =>
                            applyRowEdit(setRowMessage(rows, index, event.target.value))
                          }
                        />
                      </label>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        {error && (
          <div className="rebase-banner rebase-banner--error" role="alert">
            {error}
          </div>
        )}
        {confirmDrop && (
          <div className="rebase-banner rebase-banner--confirm" role="alert">
            <span>Marked commits will be dropped from this branch permanently.</span>
            <button type="button" className="btn btn--small" onClick={() => setConfirmDrop(false)}>
              Go back
            </button>
            <button type="button" className="btn btn--danger btn--small" onClick={handleStart}>
              Drop and rebase
            </button>
          </div>
        )}

        <div className="modal-actions">
          <button type="button" className="btn" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn--primary"
            onClick={handleStart}
            disabled={loading || busy || truncated || rows.length === 0}
          >
            {busy ? 'Rebasing…' : 'Start Rebase'}
          </button>
        </div>
      </div>
    </div>
  );
}

export default InteractiveRebaseModal;
