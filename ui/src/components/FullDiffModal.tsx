import * as React from 'react';
import { OpenFileButton } from '../OpenFileButton';
import type { FileDiff } from '../types';
import { countFileChanges, DiffView, statusBadge } from './DiffView';

export interface FullDiffModalProps {
  open: boolean;
  /** e.g. "65cb915 — Fix checkout race". */
  title: string;
  /** Optional secondary context line shown under the title. */
  subtitle?: string;
  files: FileDiff[];
  loading: boolean;
  /** Absolute repo root for the "Open file" action (VS Code host only). */
  repoPath?: string | null;
  /** File to focus when the modal opens (from the Inspector or Changes tab). */
  initialPath?: string | null;
  onClose(): void;
}

const BADGE_COLORS: Record<string, { background: string; text: string }> = {
  A: { background: 'rgba(46, 160, 67, 0.22)', text: '#7ee787' },
  M: { background: 'rgba(210, 153, 34, 0.22)', text: '#e3b341' },
  D: { background: 'rgba(248, 81, 73, 0.22)', text: '#ff7b72' },
  R: { background: 'rgba(88, 166, 255, 0.22)', text: '#79c0ff' },
  C: { background: 'rgba(88, 166, 255, 0.18)', text: '#a5d6ff' },
  U: { background: 'rgba(163, 113, 247, 0.22)', text: '#d2a8ff' },
  T: { background: 'rgba(210, 153, 34, 0.22)', text: '#e3b341' },
  X: { background: 'rgba(248, 81, 73, 0.3)', text: '#ffa198' },
};

const fileId = (index: number): string => `full-diff-file-${index}`;

/**
 * Spacious GitHub/GitLab-style changed-files view (GIT-47). Reuses DiffView
 * for the actual patches and keeps all selection state scoped to this modal.
 */
export function FullDiffModal(props: FullDiffModalProps): React.ReactElement | null {
  const { open, title, subtitle, files, loading, repoPath, initialPath, onClose } = props;
  const [filter, setFilter] = React.useState('');
  const [selectedPath, setSelectedPath] = React.useState<string | null>(null);
  const [collapsed, setCollapsed] = React.useState<ReadonlySet<string>>(new Set());

  const modalRef = React.useRef<HTMLDivElement | null>(null);
  const closeRef = React.useRef<HTMLButtonElement | null>(null);
  const previousFocus = React.useRef<HTMLElement | null>(null);
  const initialAppliedRef = React.useRef(false);

  const safeFiles = React.useMemo(() => (Array.isArray(files) ? files : []), [files]);

  React.useEffect(() => {
    if (!open) return;
    previousFocus.current = document.activeElement as HTMLElement | null;
    initialAppliedRef.current = false;
    setFilter('');
    setCollapsed(new Set());
    closeRef.current?.focus();
    return () => {
      previousFocus.current?.focus?.();
    };
  }, [open]);

  // Apply the requested file once, when the diff is actually available. This
  // also covers working-tree diffs that finish loading after the modal opens.
  React.useEffect(() => {
    if (!open || initialAppliedRef.current || loading) return;
    initialAppliedRef.current = true;
    setSelectedPath(
      initialPath && safeFiles.some((file) => file.path === initialPath) ? initialPath : null,
    );
  }, [open, loading, initialPath, safeFiles]);

  const matchingFiles = React.useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!needle) return safeFiles;
    return safeFiles.filter(
      (file) =>
        file.path.toLowerCase().includes(needle) ||
        (file.oldPath ?? '').toLowerCase().includes(needle),
    );
  }, [safeFiles, filter]);

  const visibleFiles = React.useMemo(
    () => (selectedPath ? matchingFiles.filter((file) => file.path === selectedPath) : matchingFiles),
    [matchingFiles, selectedPath],
  );

  const stats = React.useMemo(
    () =>
      safeFiles.reduce(
        (total, file) => {
          const counts = countFileChanges(file);
          return {
            additions: total.additions + counts.additions,
            deletions: total.deletions + counts.deletions,
          };
        },
        { additions: 0, deletions: 0 },
      ),
    [safeFiles],
  );

  // Scroll the right pane to the file selected in the left pane.
  React.useEffect(() => {
    if (!open || !selectedPath) return;
    const index = visibleFiles.findIndex((file) => file.path === selectedPath);
    if (index < 0) return;
    const frame = window.requestAnimationFrame(() => {
      document.getElementById(fileId(index))?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, selectedPath, visibleFiles]);

  const trapFocus = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Tab' || !modalRef.current) return;
    const focusable = Array.from(
      modalRef.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((element) => element.offsetParent !== null);
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (
      event.shiftKey &&
      (active === first || active === modalRef.current || !modalRef.current.contains(active))
    ) {
      event.preventDefault();
      last.focus();
    } else if (
      !event.shiftKey &&
      (active === last || active === modalRef.current || !modalRef.current.contains(active))
    ) {
      event.preventDefault();
      first.focus();
    }
  };

  const toggleCollapse = React.useCallback((path: string) => {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  if (!open) return null;

  return (
    <div className="full-diff-overlay" onMouseDown={onClose}>
      <div
        ref={modalRef}
        className="full-diff-modal"
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
        aria-label="Changed files full diff"
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={trapFocus}
      >
        <header className="full-diff-header">
          <div className="full-diff-heading">
            <div className="full-diff-title" title={title}>{title}</div>
            {subtitle && <div className="full-diff-subtitle">{subtitle}</div>}
          </div>
          {selectedPath && (
            <OpenFileButton repoPath={repoPath} relativePath={selectedPath} />
          )}
          <div className="full-diff-stats" aria-label="Diff summary">
            <span title="Changed files">
              {safeFiles.length} {safeFiles.length === 1 ? 'file' : 'files'}
            </span>
            <span className="diff-additions">+{stats.additions}</span>
            <span className="diff-deletions">−{stats.deletions}</span>
          </div>
          <button ref={closeRef} type="button" className="full-diff-close" onClick={onClose}>
            ← Back to repository
          </button>
        </header>

        <div className="full-diff-body">
          <aside className="full-diff-sidebar" aria-label="Changed files">
            <input
              className="full-diff-filter"
              type="text"
              value={filter}
              placeholder="Filter changed files…"
              aria-label="Filter changed files"
              onChange={(event) => {
                setFilter(event.target.value);
                setSelectedPath(null);
              }}
            />
            <button
              type="button"
              className={`full-diff-file-row full-diff-all-row${selectedPath === null ? ' is-active' : ''}`}
              onClick={() => setSelectedPath(null)}
            >
              <span className="full-diff-badge full-diff-badge--all">Σ</span>
              <span className="full-diff-file-path">All files</span>
              <span className="full-diff-file-count">{matchingFiles.length}</span>
            </button>
            <div className="full-diff-file-list">
              {matchingFiles.map((file, index) => {
                const badge = statusBadge(file.status);
                const color = BADGE_COLORS[badge] ?? { background: '#30363d', text: '#c9d1d9' };
                const counts = countFileChanges(file);
                const pathLabel =
                  file.oldPath && file.oldPath !== file.path
                    ? `${file.oldPath} → ${file.path}`
                    : file.path;
                return (
                  <button
                    key={`${file.path}:${index}`}
                    type="button"
                    className={`full-diff-file-row${selectedPath === file.path ? ' is-active' : ''}`}
                    title={pathLabel}
                    onClick={() => setSelectedPath(file.path)}
                  >
                    <span
                      className="full-diff-badge"
                      style={{ background: color.background, color: color.text }}
                    >
                      {badge}
                    </span>
                    <span className="full-diff-file-path">{pathLabel}</span>
                    <span className="full-diff-file-count" title={`+${counts.additions} / -${counts.deletions}`}>
                      <span className="diff-additions">+{counts.additions}</span>{' '}
                      <span className="diff-deletions">−{counts.deletions}</span>
                    </span>
                  </button>
                );
              })}
              {!loading && matchingFiles.length === 0 && (
                <div className="full-diff-empty">No changed files to display.</div>
              )}
            </div>
          </aside>

          <main className="full-diff-main">
            <DiffView
              files={visibleFiles}
              loading={loading}
              repoPath={repoPath}
              fileId={(_file, index) => fileId(index)}
              collapsedPaths={collapsed}
              onToggleCollapse={toggleCollapse}
            />
          </main>
        </div>
      </div>
    </div>
  );
}

export default FullDiffModal;
