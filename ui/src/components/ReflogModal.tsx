import * as React from 'react';
import { getReflog } from '../api';
import { copyTextToClipboard } from '../clipboard';
import type { ReflogEntry } from '../types';

/** Default number of entries requested (the core clamps it to 1..=500). */
export const REFLOG_DEFAULT_LIMIT = 100;

/** Injectable read seam; production callers use the real `getReflog` API. */
export type ReflogLoader = (
  path: string,
  maxCount?: number | null,
) => Promise<ReflogEntry[]>;

/** Recovery callbacks App wires to the existing validated commands/dialogs. */
export interface ReflogRecoveryHandlers {
  /** Open the branch-name dialog with `oid` as the new branch's start point. */
  onCreateBranch(oid: string): void;
  /** Call the existing `cherryPick(path, oid)` command. */
  onCherryPick(oid: string): void;
  /** Open the existing reset dialog targeting `oid`. */
  onReset(oid: string): void;
}

export type ReflogRecoveryAction = 'createBranch' | 'cherryPick' | 'reset';

/** Route a row's recovery button to the matching App-owned handler. */
export function invokeRecovery(
  action: ReflogRecoveryAction,
  entry: ReflogEntry,
  handlers: ReflogRecoveryHandlers,
): void {
  switch (action) {
    case 'createBranch':
      handlers.onCreateBranch(entry.oid);
      break;
    case 'cherryPick':
      handlers.onCherryPick(entry.oid);
      break;
    case 'reset':
      handlers.onReset(entry.oid);
      break;
  }
}

export type ReflogActionKind = 'reset' | 'rebase' | 'commit' | 'checkout' | 'amend' | 'other';

/** Color/badge category for a reflog action. `commit (amend)` counts as amend. */
export function reflogActionKind(action: string): ReflogActionKind {
  const value = String(action ?? '').trim().toLowerCase();
  if (value.startsWith('reset')) return 'reset';
  if (value.startsWith('rebase')) return 'rebase';
  if (value.startsWith('checkout')) return 'checkout';
  if (value.includes('amend')) return 'amend';
  if (value.startsWith('commit')) return 'commit';
  return 'other';
}

/** Short badge label for an action (keeps the full action in the row title). */
export function reflogActionBadge(action: string): string {
  const kind = reflogActionKind(action);
  if (kind !== 'other') return kind;
  const first = String(action ?? '').split(':')[0].trim();
  return first || 'other';
}

/** Compact "3 hours ago" label for an ISO-8601 reflog timestamp. */
export function relativeTime(timestamp: string, now = Date.now()): string {
  const value = Date.parse(String(timestamp ?? ''));
  if (!Number.isFinite(value) || value <= 0) return '—';
  const seconds = Math.max(0, Math.floor((now - value) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo ago`;
  return `${Math.floor(months / 12)}y ago`;
}

/** Case-insensitive filter over selector, action and both SHA forms + subject. */
export function filterReflog(
  entries: readonly ReflogEntry[],
  query: string,
): ReflogEntry[] {
  const needle = String(query ?? '').trim().toLowerCase();
  if (!needle) return [...entries];
  return entries.filter((entry) =>
    [entry.selector, entry.action, entry.shortOid, entry.oid, entry.commitSubject].some((field) =>
      String(field ?? '').toLowerCase().includes(needle),
    ),
  );
}

/** Normalize an RPC response so a malformed payload cannot break rendering. */
export function safeReflog(value: ReflogEntry[] | null | undefined): ReflogEntry[] {
  return Array.isArray(value) ? value : [];
}

/** Fetch one reflog snapshot with an explicit, backend-clamped limit. */
export async function fetchReflog(
  loader: ReflogLoader,
  path: string,
  maxCount: number,
): Promise<ReflogEntry[]> {
  return safeReflog(await loader(path, maxCount));
}

interface ErrorLike {
  message?: unknown;
  hint?: unknown;
  friendly?: unknown;
}

/** Tauri/RPC reject with serialized GitError objects, not always Error instances. */
function formatError(reason: unknown): string {
  const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;
  if (reason instanceof Error) return text(reason.message) ?? String(reason);
  if (typeof reason === 'string') return text(reason) ?? 'Unknown error';
  if (reason && typeof reason === 'object') {
    const err = reason as ErrorLike;
    return text(err.friendly) ?? text(err.message) ?? text(err.hint) ?? 'Unknown error';
  }
  return 'Unknown error';
}

export interface ReflogListProps {
  entries: ReflogEntry[];
  recovery: ReflogRecoveryHandlers;
  onCopy(value: string): void;
  /** Hide the empty placeholder while the initial load/error banner is shown. */
  suppressEmpty?: boolean;
}

/** Presentational reflog rail, exported so it can be server-rendered in tests. */
export function ReflogList({
  entries,
  recovery,
  onCopy,
  suppressEmpty = false,
}: ReflogListProps): React.ReactElement {
  return (
    <div className="reflog-list" role="list" aria-label="Recent HEAD movements">
      {entries.map((entry) => {
        const kind = reflogActionKind(entry.action);
        return (
          <div
            className="reflog-row"
            role="listitem"
            key={`${entry.oid}:${entry.selector}`}
            title={`${entry.selector} — ${entry.action} — ${entry.commitSubject}`}
          >
            <span className="reflog-selector" title={entry.selector}>
              {entry.selector}
            </span>
            <button
              type="button"
              className="reflog-sha"
              aria-label={`Copy short SHA ${entry.shortOid}`}
              title={`Copy ${entry.shortOid}`}
              onClick={() => onCopy(entry.shortOid)}
            >
              <code>{entry.shortOid}</code>
            </button>
            <span
              className={`reflog-action reflog-action--${kind}`}
              aria-label={`Action ${reflogActionBadge(entry.action)}`}
            >
              {reflogActionBadge(entry.action)}
            </span>
            <span className="reflog-subject" title={entry.commitSubject}>
              {entry.commitSubject}
            </span>
            <span className="reflog-time" title={entry.timestamp}>
              {relativeTime(entry.timestamp)}
            </span>
            <span className="reflog-actions">
              <button
                type="button"
                className="btn btn--small"
                onClick={() => invokeRecovery('createBranch', entry, recovery)}
              >
                Create Branch Here
              </button>
              <button
                type="button"
                className="btn btn--small"
                onClick={() => invokeRecovery('cherryPick', entry, recovery)}
              >
                Cherry-Pick
              </button>
              <button
                type="button"
                className="btn btn--small"
                onClick={() => invokeRecovery('reset', entry, recovery)}
              >
                Reset Here…
              </button>
            </span>
          </div>
        );
      })}
      {entries.length === 0 && !suppressEmpty && (
        <div className="reflog-empty">No reflog entries match this filter</div>
      )}
    </div>
  );
}

export interface ReflogModalProps {
  open: boolean;
  repoPath: string;
  onClose(): void;
  recovery: ReflogRecoveryHandlers;
  /** Test seam; production callers leave this unset. */
  loadReflog?: ReflogLoader;
  /** Test seam for the copyable short SHA; defaults to the shared clipboard. */
  onCopy?: (value: string) => void;
  /** Number of entries to request; the core clamps it to 1..=500. */
  limit?: number;
}

/** Accessible reflog viewer & commit-recovery dialog (GIT-93). */
export function ReflogModal(props: ReflogModalProps): React.ReactElement | null {
  const {
    open,
    repoPath,
    onClose,
    recovery,
    loadReflog,
    onCopy,
    limit = REFLOG_DEFAULT_LIMIT,
  } = props;

  const [entries, setEntries] = React.useState<ReflogEntry[]>([]);
  const [query, setQuery] = React.useState('');
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const modalRef = React.useRef<HTMLDivElement | null>(null);
  const closeRef = React.useRef<HTMLButtonElement | null>(null);
  const previousFocus = React.useRef<HTMLElement | null>(null);
  const requestRef = React.useRef(0);
  // Seams are read from refs so injecting loaders in tests cannot retrigger the
  // load effect on every render.
  const loadReflogRef = React.useRef<ReflogLoader>(loadReflog ?? getReflog);
  const copyRef = React.useRef<(value: string) => void>(
    onCopy ?? ((value: string) => {
      void copyTextToClipboard(value);
    }),
  );
  loadReflogRef.current = loadReflog ?? getReflog;
  copyRef.current = onCopy ?? ((value: string) => {
    void copyTextToClipboard(value);
  });

  React.useEffect(() => {
    if (!open) return;
    previousFocus.current = document.activeElement as HTMLElement | null;
    setQuery('');
    closeRef.current?.focus();
    return () => {
      previousFocus.current?.focus?.();
    };
  }, [open, repoPath]);

  React.useEffect(() => {
    if (!open || !repoPath) {
      setEntries([]);
      setLoading(false);
      return;
    }
    const requestId = ++requestRef.current;
    setLoading(true);
    setError(null);
    void fetchReflog(loadReflogRef.current, repoPath, limit)
      .then((result) => {
        if (requestId !== requestRef.current) return;
        setEntries(result);
      })
      .catch((reason: unknown) => {
        if (requestId !== requestRef.current) return;
        setEntries([]);
        setError(formatError(reason));
      })
      .finally(() => {
        if (requestId === requestRef.current) setLoading(false);
      });
    return () => {
      requestRef.current += 1;
    };
  }, [open, repoPath, limit]);

  const visible = React.useMemo(() => filterReflog(entries, query), [entries, query]);

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  };

  if (!open) return null;

  return (
    <div className="reflog-overlay" onMouseDown={onClose}>
      <div
        ref={modalRef}
        className="reflog-modal"
        role="dialog"
        aria-modal="true"
        aria-label="Reflog — recover commits"
        tabIndex={-1}
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        <header className="reflog-header">
          <div className="reflog-heading">
            <div className="reflog-title">Reflog</div>
            <div className="reflog-subtitle">
              Browse recent HEAD movements and recover lost commits
            </div>
          </div>
          <button ref={closeRef} type="button" className="btn btn--small" onClick={onClose}>
            Close
          </button>
        </header>

        <div className="reflog-search-row">
          <input
            className="reflog-search"
            type="search"
            aria-label="Filter reflog by selector, action, short SHA or subject"
            placeholder="Filter by selector, action, short SHA or subject…"
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <span className="reflog-count" aria-live="polite">
            {visible.length} of {entries.length}
          </span>
        </div>

        {loading && <div className="reflog-loading">Loading reflog…</div>}
        {!loading && error && (
          <div className="reflog-error" role="alert">
            Could not load reflog: {error}
          </div>
        )}
        <div className="reflog-body">
          <ReflogList
            entries={visible}
            recovery={recovery}
            onCopy={(value) => copyRef.current(value)}
            suppressEmpty={loading || error !== null}
          />
        </div>

        <footer className="reflog-footer">
          Recovery uses the same validated commands as the rest of the app: creating a branch is
          safest; cherry-pick and reset also refresh the repository automatically.
        </footer>
      </div>
    </div>
  );
}

export default ReflogModal;
