import * as React from 'react';
import { getFileDiffAtCommit, getFileHistory } from '../api';
import type { FileDiff, FileHistoryEntry, FileHistoryPage } from '../types';
import { DiffView } from './DiffView';

/** How many commits the modal asks for per page (one extra detects `hasMore`). */
export const FILE_HISTORY_PAGE_SIZE = 30;

/** Injectable RPC seams: the modal uses the real api functions by default. */
export type FileHistoryLoader = (
  path: string,
  filePath: string,
  maxCount: number,
  skip: number,
) => Promise<FileHistoryPage>;
export type FileDiffAtCommitLoader = (
  path: string,
  oid: string,
  filePath: string,
) => Promise<FileDiff>;

export interface FileHistoryModalProps {
  open: boolean;
  repoPath: string;
  /** Repo-relative path whose history is shown (renames are followed). */
  filePath: string;
  onClose(): void;
  /** Close the modal and select this commit in the Timeline. */
  onJumpToCommit(oid: string): void;
  /** Test seams; production callers leave these unset. */
  loadHistory?: FileHistoryLoader;
  loadDiff?: FileDiffAtCommitLoader;
  pageSize?: number;
}

function safePage(value: FileHistoryPage | null | undefined): FileHistoryPage {
  return {
    entries: Array.isArray(value?.entries) ? value.entries : [],
    hasMore: Boolean(value?.hasMore),
  };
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

/** Fetch one page with explicit skip/count; absent values become safe pages. */
export async function fetchHistoryPage(
  loader: FileHistoryLoader,
  path: string,
  filePath: string,
  skip: number,
  pageSize: number,
): Promise<FileHistoryPage> {
  return safePage(await loader(path, filePath, pageSize, skip));
}

/** Append a freshly loaded page without duplicating commits seen on earlier pages. */
export function appendHistoryPage(
  current: FileHistoryPage,
  next: FileHistoryPage,
): FileHistoryPage {
  const seen = new Set(current.entries.map((entry) => entry.oid));
  const added = next.entries.filter((entry) => !seen.has(entry.oid));
  return { entries: [...current.entries, ...added], hasMore: next.hasMore };
}

/**
 * The diff for a selected commit always uses that commit's own path: a file
 * renamed from `old.ts` to `new.ts` has `pathAtCommit === "old.ts"` for commits
 * before the rename, so those commits load the old file's patch.
 */
export async function fetchEntryDiff(
  loader: FileDiffAtCommitLoader,
  path: string,
  entry: FileHistoryEntry,
): Promise<FileDiff> {
  return loader(path, entry.oid, entry.pathAtCommit);
}

/** Compact "3 hours ago" style label for a git epoch/millisecond timestamp. */
export function relativeTime(timestamp: number, now = Date.now()): string {
  const value = Number(timestamp);
  if (!Number.isFinite(value) || value <= 0) return '—';
  const milliseconds = value < 1e12 ? value * 1000 : value;
  const seconds = Math.max(0, Math.floor((now - milliseconds) / 1000));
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

export function historyBadge(status: string): string {
  return String(status ?? '').trim().charAt(0).toUpperCase() || 'M';
}

/** Badge text for a rename/copy entry, or null for an ordinary change. */
export function renameLabel(entry: FileHistoryEntry): string | null {
  const code = historyBadge(entry.status);
  if ((code === 'R' || code === 'C') && entry.previousPath) {
    return `${code === 'R' ? 'renamed' : 'copied'} from ${entry.previousPath}`;
  }
  return null;
}

export interface FileHistoryListProps {
  entries: FileHistoryEntry[];
  selectedOid: string | null;
  hasMore: boolean;
  loadingMore?: boolean;
  /** Hide the empty placeholder while the initial load/error banner is shown. */
  suppressEmpty?: boolean;
  onSelect(entry: FileHistoryEntry): void;
  onLoadMore(): void;
}

/** Presentational commit rail, exported so it can be server-rendered in tests. */
export function FileHistoryList({
  entries,
  selectedOid,
  hasMore,
  loadingMore = false,
  suppressEmpty = false,
  onSelect,
  onLoadMore,
}: FileHistoryListProps): React.ReactElement {
  return (
    <div className="file-history-list" role="listbox" aria-label="File commit history">
      {entries.map((entry) => {
        const rename = renameLabel(entry);
        const active = entry.oid === selectedOid;
        return (
          <button
            key={`${entry.oid}:${entry.pathAtCommit}`}
            type="button"
            role="option"
            aria-selected={active}
            aria-current={active ? 'true' : undefined}
            className={`file-history-entry${active ? ' is-active' : ''}`}
            title={`${entry.oid} — ${entry.summary}`}
            onClick={() => onSelect(entry)}
          >
            <span className="file-history-line file-history-line--top">
              <span className="file-history-badge">{historyBadge(entry.status)}</span>
              <code className="file-history-oid">{entry.shortOid}</code>
              <span className="file-history-summary">{entry.summary}</span>
            </span>
            <span className="file-history-line file-history-line--meta">
              <span className="file-history-author">{entry.authorName || '—'}</span>
              <span className="file-history-date">{relativeTime(entry.timestamp)}</span>
            </span>
            {rename && <span className="file-history-rename">{rename}</span>}
          </button>
        );
      })}
      {entries.length === 0 && !loadingMore && !suppressEmpty && (
        <div className="file-history-empty">No commit history for this file yet</div>
      )}
      {hasMore && (
        <button
          type="button"
          className="file-history-load-more"
          aria-label="Load more file history"
          disabled={loadingMore}
          onClick={onLoadMore}
        >
          {loadingMore ? 'Loading…' : 'Load More'}
        </button>
      )}
    </div>
  );
}

/** Accessible two-pane file-history viewer (GIT-86). */
export function FileHistoryModal(props: FileHistoryModalProps): React.ReactElement | null {
  const {
    open,
    repoPath,
    filePath,
    onClose,
    onJumpToCommit,
    loadHistory,
    loadDiff,
    pageSize = FILE_HISTORY_PAGE_SIZE,
  } = props;

  const [page, setPage] = React.useState<FileHistoryPage>({ entries: [], hasMore: false });
  const [selectedIndex, setSelectedIndex] = React.useState(0);
  const [diff, setDiff] = React.useState<FileDiff | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [loadingMore, setLoadingMore] = React.useState(false);
  const [diffLoading, setDiffLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [diffError, setDiffError] = React.useState<string | null>(null);

  const modalRef = React.useRef<HTMLDivElement | null>(null);
  const closeRef = React.useRef<HTMLButtonElement | null>(null);
  const previousFocus = React.useRef<HTMLElement | null>(null);
  const historyRequestRef = React.useRef(0);
  const diffRequestRef = React.useRef(0);
  // Seams are read from refs so tests can inject loaders without retriggering
  // the load effect on every render.
  const loadHistoryRef = React.useRef<FileHistoryLoader>(loadHistory ?? getFileHistory);
  const loadDiffRef = React.useRef<FileDiffAtCommitLoader>(loadDiff ?? getFileDiffAtCommit);
  loadHistoryRef.current = loadHistory ?? getFileHistory;
  loadDiffRef.current = loadDiff ?? getFileDiffAtCommit;

  const reset = React.useCallback(() => {
    historyRequestRef.current += 1;
    diffRequestRef.current += 1;
    setPage({ entries: [], hasMore: false });
    setSelectedIndex(0);
    setDiff(null);
    setError(null);
    setDiffError(null);
    setLoading(false);
    setLoadingMore(false);
    setDiffLoading(false);
  }, []);

  React.useEffect(() => {
    if (!open) return;
    previousFocus.current = document.activeElement as HTMLElement | null;
    reset();
    closeRef.current?.focus();
    return () => {
      previousFocus.current?.focus?.();
    };
  }, [open, repoPath, filePath, reset]);

  React.useEffect(() => {
    if (!open || !repoPath || !filePath) return;
    const requestId = ++historyRequestRef.current;
    setLoading(true);
    setError(null);
    void fetchHistoryPage(loadHistoryRef.current, repoPath, filePath, 0, pageSize)
      .then((result) => {
        if (requestId !== historyRequestRef.current) return;
        setPage(result);
        setSelectedIndex(0);
      })
      .catch((reason: unknown) => {
        if (requestId !== historyRequestRef.current) return;
        setPage({ entries: [], hasMore: false });
        setError(formatError(reason));
      })
      .finally(() => {
        if (requestId === historyRequestRef.current) setLoading(false);
      });
    return () => {
      historyRequestRef.current += 1;
    };
  }, [open, repoPath, filePath, pageSize]);

  const entries = page.entries;
  const selected = entries[Math.min(selectedIndex, Math.max(0, entries.length - 1))] ?? null;

  React.useEffect(() => {
    const requestId = ++diffRequestRef.current;
    if (!open || !selected || !repoPath) {
      setDiff(null);
      setDiffLoading(false);
      return;
    }
    setDiff(null);
    setDiffError(null);
    setDiffLoading(true);
    void fetchEntryDiff(loadDiffRef.current, repoPath, selected)
      .then((result) => {
        if (requestId === diffRequestRef.current) setDiff(result);
      })
      .catch((reason: unknown) => {
        if (requestId !== diffRequestRef.current) return;
        setDiff(null);
        setDiffError(formatError(reason));
      })
      .finally(() => {
        if (requestId === diffRequestRef.current) setDiffLoading(false);
      });
    return () => {
      diffRequestRef.current += 1;
    };
  }, [open, repoPath, selected?.oid, selected?.pathAtCommit]);

  const loadMore = React.useCallback(() => {
    if (!repoPath || !filePath || loadingMore || !page.hasMore) return;
    const requestId = historyRequestRef.current;
    setLoadingMore(true);
    void fetchHistoryPage(loadHistoryRef.current, repoPath, filePath, entries.length, pageSize)
      .then((result) => {
        if (requestId !== historyRequestRef.current) return;
        setPage((current) => appendHistoryPage(current, result));
      })
      .catch((reason: unknown) => {
        if (requestId !== historyRequestRef.current) return;
        setError(formatError(reason));
      })
      .finally(() => {
        if (requestId === historyRequestRef.current) setLoadingMore(false);
      });
  }, [repoPath, filePath, entries.length, pageSize, loadingMore, page.hasMore]);

  const moveSelection = React.useCallback(
    (delta: number) => {
      if (entries.length === 0) return;
      setSelectedIndex((current) =>
        Math.min(entries.length - 1, Math.max(0, current + delta)),
      );
    },
    [entries.length],
  );

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      moveSelection(1);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      moveSelection(-1);
    }
  };

  if (!open) return null;

  return (
    <div className="file-history-overlay" onMouseDown={onClose}>
      <div
        ref={modalRef}
        className="file-history-modal"
        role="dialog"
        aria-modal="true"
        aria-label="File history"
        tabIndex={-1}
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={onKeyDown}
      >
        <header className="file-history-header">
          <div className="file-history-heading">
            <div className="file-history-title">File History</div>
            <div className="file-history-path" title={filePath}>
              {filePath}
            </div>
          </div>
          <button ref={closeRef} type="button" className="file-history-close" onClick={onClose}>
            Close
          </button>
        </header>

        <div className="file-history-body">
          <aside className="file-history-rail" aria-label="Commits touching this file">
            {loading && <div className="file-history-loading">Loading history…</div>}
            {!loading && error && (
              <div className="file-history-error" role="alert">
                Could not load history: {error}
              </div>
            )}
            <FileHistoryList
              entries={entries}
              selectedOid={selected?.oid ?? null}
              hasMore={page.hasMore}
              loadingMore={loadingMore}
              suppressEmpty={loading || error !== null}
              onSelect={(entry) => {
                const index = entries.findIndex((candidate) => candidate.oid === entry.oid);
                setSelectedIndex(index < 0 ? 0 : index);
              }}
              onLoadMore={loadMore}
            />
          </aside>

          <main className="file-history-detail">
            <div className="file-history-toolbar">
              <div className="file-history-selected">
                {selected ? (
                  <>
                    <code>{selected.shortOid}</code> — {selected.summary}
                    {renameLabel(selected) && (
                      <span className="file-history-rename">{renameLabel(selected)}</span>
                    )}
                  </>
                ) : (
                  <span>Select a commit to see its patch</span>
                )}
              </div>
              <button
                type="button"
                className="file-history-jump"
                disabled={!selected}
                title="Close this dialog and select the commit in the Timeline"
                onClick={() => {
                  if (selected) onJumpToCommit(selected.oid);
                }}
              >
                Jump to Commit in Timeline
              </button>
            </div>
            {diffError && (
              <div className="file-history-error" role="alert">
                Could not load this patch: {diffError}
              </div>
            )}
            <div className="file-history-diff">
              <DiffView files={diff ? [diff] : []} loading={diffLoading} repoPath={repoPath} />
            </div>
          </main>
        </div>
      </div>
    </div>
  );
}

export default FileHistoryModal;
