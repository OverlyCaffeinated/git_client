import * as React from 'react';
import { OpenFileButton } from '../OpenFileButton';
import { patchRequest, type PatchRequest } from './patchBuilder';
import type { DiffLine, DiffHunk, FileDiff, LineOrigin } from '../types';

export interface DiffViewProps {
  files: FileDiff[];
  loading: boolean;
  /**
   * Absolute repo root used by the "Open file" action. Optional: when absent
   * (or when the host cannot open files) no button is rendered, so all existing
   * callers keep their current UI.
   */
  repoPath?: string | null;
  /** Stable DOM id per file section, used by the full-diff modal to scroll. */
  fileId?: (file: FileDiff, index: number) => string;
  /** Files whose patch body is collapsed (full-diff modal). */
  collapsedPaths?: ReadonlySet<string>;
  /** Shows a collapse toggle and sticky header when provided. */
  onToggleCollapse?: (path: string) => void;
  /**
   * Working-tree diffs alone offer hunk/line mutations (GIT-70). Callers that
   * show commit diffs simply omit `onApplyPatch` / leave `mode` at 'commit'.
   */
  mode?: 'working' | 'commit';
  /** True for the staged (HEAD→index) side of the working tree. */
  staged?: boolean;
  /** Receives a ready-to-send patch; App owns the RPC and confirmation. */
  onApplyPatch?: (request: PatchRequest) => void;
}

type ChangeKind = 'add' | 'del' | 'ctx';

const STATUS_BADGES: Record<string, string> = {
  added: 'A',
  a: 'A',
  modified: 'M',
  m: 'M',
  deleted: 'D',
  d: 'D',
  renamed: 'R',
  r: 'R',
  copied: 'C',
  c: 'C',
  untracked: 'U',
  u: 'U',
  typechanged: 'T',
  t: 'T',
  conflict: 'X',
  x: 'X',
};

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

/** Single-letter badge for a Rust FileStatus value (camelCase or already a letter). */
export const statusBadge = (status: unknown): string =>
  STATUS_BADGES[String(status ?? '').toLowerCase()] ?? '?';

function changeKind(origin: unknown): ChangeKind {
  const value = String(origin ?? '').toLowerCase();
  if (value === '+' || value.indexOf('add') !== -1) return 'add';
  if (value === '-' || value.indexOf('del') !== -1 || value.indexOf('remov') !== -1) return 'del';
  return 'ctx';
}

/** Addition/deletion counts derived from the hunks (no extra metadata needed). */
export const countFileChanges = (
  file: FileDiff,
): { additions: number; deletions: number } => {
  let additions = 0;
  let deletions = 0;
  for (const hunk of file?.hunks ?? []) {
    for (const line of hunk.lines ?? []) {
      const kind = changeKind(line.origin);
      if (kind === 'add') additions += 1;
      else if (kind === 'del') deletions += 1;
    }
  }
  return { additions, deletions };
};

const LINE_STYLES: Record<ChangeKind, { background: string; border: string; sign: string }> = {
  add: { background: 'rgba(46, 160, 67, 0.16)', border: '#2ea043', sign: '+' },
  del: { background: 'rgba(248, 81, 73, 0.16)', border: '#f85149', sign: '-' },
  ctx: { background: 'transparent', border: 'transparent', sign: ' ' },
};

const GUTTER_STYLE: React.CSSProperties = {
  flex: '0 0 52px',
  width: 52,
  padding: '0 8px',
  textAlign: 'right',
  color: 'var(--text-faint, #6e7681)',
  userSelect: 'none',
};

const SHIMMER_CSS = `
@keyframes git-diff-skeleton-pulse { 0%, 100% { opacity: 0.45; } 50% { opacity: 0.85; } }
.git-diff-skeleton-block { animation: git-diff-skeleton-pulse 1.4s ease-in-out infinite; }
`;

function LoadingSkeleton(): React.ReactElement {
  return (
    <div className="diff-view diff-view-loading" aria-busy="true" aria-label="Loading diff">
      <style>{SHIMMER_CSS}</style>
      {[0, 1, 2].map((index) => (
        <div key={index} style={{ padding: '12px 16px', borderBottom: '1px solid var(--border, #30363d)' }}>
          <div
            className="git-diff-skeleton-block"
            style={{ height: 14, width: `${40 - index * 7}%`, background: 'var(--skeleton, #30363d)', borderRadius: 4, marginBottom: 12 }}
          />
          <div
            className="git-diff-skeleton-block"
            style={{ height: 10, width: '82%', background: 'var(--skeleton, #21262d)', borderRadius: 4, marginBottom: 7 }}
          />
          <div
            className="git-diff-skeleton-block"
            style={{ height: 10, width: '64%', background: 'var(--skeleton, #21262d)', borderRadius: 4 }}
          />
        </div>
      ))}
    </div>
  );
}

function EmptyState(): React.ReactElement {
  return (
    <div
      className="diff-view diff-view-empty"
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        padding: '40px 16px',
        color: 'var(--text-muted, #8b949e)',
        fontSize: 13,
      }}
    >
      <span style={{ fontSize: 22, opacity: 0.6 }}>▤</span>
      <span>No file changes to display</span>
      <span style={{ fontSize: 11, opacity: 0.8 }}>
        Select a commit or stage changes to see a diff here.
      </span>
    </div>
  );
}

const isChangeLine = (origin: LineOrigin | unknown): boolean => changeKind(origin) !== 'ctx';

/** Only real, complete working-tree patches can be rebuilt and applied. */
export const canMutateFile = (file: FileDiff): boolean => {
  const status = String(file.status ?? '').toLowerCase();
  if (file.isBinary || file.truncated || file.path.endsWith('/')) return false;
  // Untracked previews are synthetic; renames/copies need extra mode headers.
  // Type changes need old/new mode lines and conflicts cannot be patched at all.
  if (
    ['untracked', 'u', 'renamed', 'r', 'copied', 'c', 'typechanged', 't', 'conflict', 'x'].includes(
      status,
    )
  ) {
    return false;
  }
  return (file.hunks ?? []).some((hunk) => (hunk.lines ?? []).length > 0);
};

const ACTION_STYLE: React.CSSProperties = {
  background: 'var(--surface-3, #21262d)',
  border: '1px solid var(--border, #30363d)',
  borderRadius: 4,
  color: 'var(--text, #c9d1d9)',
  cursor: 'pointer',
  fontFamily: 'inherit',
  fontSize: 11,
  padding: '2px 7px',
};
const DANGER_STYLE: React.CSSProperties = { ...ACTION_STYLE, color: '#ff7b72' };

interface HunkViewProps {
  hunk: DiffHunk;
  file?: FileDiff;
  canMutate?: boolean;
  staged?: boolean;
  selected?: ReadonlySet<number>;
  onApplyPatch?: (request: PatchRequest) => void;
  onToggleLine?: (index: number, shift: boolean) => void;
}

function HunkView({
  hunk,
  file,
  canMutate = false,
  staged = false,
  selected,
  onApplyPatch,
  onToggleLine,
}: HunkViewProps): React.ReactElement {
  const header =
    hunk.header ||
    `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`;
  const count = selected?.size ?? 0;
  const apply = (action: 'stage' | 'unstage' | 'discard', partial: boolean): void => {
    if (!file || !onApplyPatch) return;
    const label = partial ? `selected lines (${count})` : 'hunk';
    onApplyPatch(
      patchRequest(
        action,
        file,
        hunk,
        partial ? (selected ?? new Set<number>()) : null,
        `${action === 'stage' ? 'Stage' : action === 'unstage' ? 'Unstage' : 'Discard'} ${label}`,
      ),
    );
  };

  return (
    <div className="diff-hunk" style={{ margin: '8px 0', border: '1px solid var(--border, #30363d)', borderRadius: 6, overflow: 'hidden' }}>
      <div
        className="diff-hunk-header"
        style={{
          fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
          fontSize: 11,
          color: 'var(--text-muted, #8b949e)',
          background: 'var(--surface-2, #161b22)',
          padding: '4px 10px',
          borderBottom: '1px solid var(--border, #30363d)',
          whiteSpace: 'pre',
          overflowX: 'auto',
        }}
      >
        <span>{header}</span>
        {canMutate && onApplyPatch && (
          <div
            className="diff-hunk-actions"
            style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', marginTop: 6, whiteSpace: 'normal' }}
          >
            {staged ? (
              <>
                <button type="button" className="diff-hunk-action" style={ACTION_STYLE} onClick={() => apply('unstage', false)}>
                  Unstage hunk
                </button>
                {count > 0 && (
                  <button type="button" className="diff-hunk-action" style={ACTION_STYLE} onClick={() => apply('unstage', true)}>
                    Unstage selected lines ({count})
                  </button>
                )}
              </>
            ) : (
              <>
                <button type="button" className="diff-hunk-action" style={ACTION_STYLE} onClick={() => apply('stage', false)}>
                  Stage hunk
                </button>
                <button type="button" className="diff-hunk-action diff-hunk-action--danger" style={DANGER_STYLE} onClick={() => apply('discard', false)}>
                  Discard hunk
                </button>
                {count > 0 && (
                  <>
                    <button type="button" className="diff-hunk-action" style={ACTION_STYLE} onClick={() => apply('stage', true)}>
                      Stage selected lines ({count})
                    </button>
                    <button type="button" className="diff-hunk-action diff-hunk-action--danger" style={DANGER_STYLE} onClick={() => apply('discard', true)}>
                      Discard selected lines ({count})
                    </button>
                  </>
                )}
              </>
            )}
            <span style={{ color: 'var(--text-faint, #6e7681)', fontSize: 10 }}>
              Click +/− lines to select; Shift-click selects a range.
            </span>
          </div>
        )}
      </div>
      <div style={{ overflowX: 'auto' }}>
        {(hunk.lines ?? []).map((line: DiffLine, lineIndex: number) => {
          const kind = changeKind(line.origin);
          const style = LINE_STYLES[kind];
          const selectable = canMutate && isChangeLine(line.origin);
          const isSelected = selectable && selected?.has(lineIndex) === true;
          return (
            <div
              key={lineIndex}
              className={`diff-line diff-line-${kind}${isSelected ? ' diff-line-selected' : ''}`}
              role={selectable ? 'button' : undefined}
              tabIndex={selectable ? 0 : undefined}
              aria-pressed={selectable ? isSelected : undefined}
              title={selectable ? 'Select this line (Shift-click for a range)' : undefined}
              onClick={selectable ? (event) => onToggleLine?.(lineIndex, event.shiftKey) : undefined}
              onKeyDown={
                selectable
                  ? (event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        onToggleLine?.(lineIndex, event.shiftKey);
                      }
                    }
                  : undefined
              }
              style={{
                display: 'flex',
                width: 'max-content',
                minWidth: '100%',
                background: isSelected ? 'rgba(88, 166, 255, 0.18)' : style.background,
                borderLeft: `2px solid ${isSelected ? '#58a6ff' : style.border}`,
                cursor: selectable ? 'pointer' : undefined,
                fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
                fontSize: 12,
                lineHeight: '18px',
              }}
            >
              <span className="diff-gutter diff-gutter-old" style={GUTTER_STYLE}>
                {line.oldNumber ?? ''}
              </span>
              <span className="diff-gutter diff-gutter-new" style={GUTTER_STYLE}>
                {line.newNumber ?? ''}
              </span>
              <span
                className="diff-prefix"
                style={{
                  flex: '0 0 16px',
                  width: 16,
                  textAlign: 'center',
                  color: kind === 'add' ? '#7ee787' : kind === 'del' ? '#ff7b72' : 'var(--text-faint, #6e7681)',
                  userSelect: 'none',
                }}
              >
                {style.sign}
              </span>
              <code
                className="diff-content"
                style={{ whiteSpace: 'pre', paddingRight: 16, flex: '1 0 auto', color: 'var(--text, #c9d1d9)' }}
              >
                {line.content}
              </code>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/**
 * Reusable unified diff viewer. Renders file headers with status badges and
 * +/- counts, notices, and color-tinted hunks with dual line-number gutters.
 *
 * Truncation happens in git-core (MAX_DIFF_LINES): the omitted lines are never
 * generated, so there is nothing for a "Load full diff" button to fetch. A real
 * untruncated view would require threading a new option through git-core,
 * commands.rs and api.ts while dropping the memory guard the cap provides.
 * We show an honest notice pointing users to `git diff` instead.
 */
export const DiffView = (props: DiffViewProps): React.ReactElement => {
  const {
    files,
    loading,
    repoPath,
    fileId,
    collapsedPaths,
    onToggleCollapse,
    mode = 'commit',
    staged = false,
    onApplyPatch,
  } = props;

  // Hooks must run on every render, including the loading/empty states.
  const [selectedLines, setSelectedLines] = React.useState<Record<string, ReadonlySet<number>>>({});
  const lastClickRef = React.useRef<{ key: string; index: number } | null>(null);

  // Line indices belong to the exact diff they were picked from. Clear them
  // when the files, the staged/unstaged side, or the repository changes so a
  // refresh or a branch switch cannot carry stale indices onto a different
  // hunk (including an equal-length edit).
  const filesSignature = (files ?? [])
    .map((file) =>
      [
        file.path,
        file.status,
        (file.hunks ?? [])
          .map((hunk) => `${hunk.header}:${hunk.lines?.length ?? 0}`)
          .join('|'),
      ].join(':'),
    )
    .join('\u0000');
  React.useEffect(() => {
    setSelectedLines({});
    lastClickRef.current = null;
  }, [filesSignature, staged, repoPath]);

  const toggleLine = React.useCallback(
    (key: string, index: number, shift: boolean, hunk: DiffHunk): void => {
      if (!isChangeLine(hunk.lines?.[index]?.origin)) return;
      // Capture the anchor before mutating it: state updaters run later, and
      // reading the ref inside the updater would see this click's index.
      const anchor = lastClickRef.current;
      setSelectedLines((previous) => {
        const next = new Set(previous[key] ?? []);
        if (shift && anchor?.key === key) {
          const from = Math.min(anchor.index, index);
          const to = Math.max(anchor.index, index);
          for (let i = from; i <= to; i += 1) {
            if (isChangeLine(hunk.lines?.[i]?.origin)) next.add(i);
          }
        } else if (next.has(index)) {
          next.delete(index);
        } else {
          next.add(index);
        }
        return { ...previous, [key]: next };
      });
      lastClickRef.current = { key, index };
    },
    [],
  );

  const handleApply = React.useCallback(
    (request: PatchRequest): void => {
      // A discard opens a confirmation dialog that may be cancelled, so keep
      // the selection until the refresh proves the patch was applied. Applied
      // patches immediately change the diff and invalidate their hunk indices.
      if (request.action !== 'discard') {
        setSelectedLines({});
        lastClickRef.current = null;
      }
      onApplyPatch?.(request);
    },
    [onApplyPatch],
  );

  if (loading) return <LoadingSkeleton />;

  const safeFiles: FileDiff[] = Array.isArray(files) ? files : [];
  if (safeFiles.length === 0) return <EmptyState />;

  return (
    <div className="diff-view" style={{ overflow: 'auto', height: '100%' }}>
      {safeFiles.map((file, fileIndex) => {
        const key = `${file.path}:${fileIndex}`;
        const badge = statusBadge(file.status);
        const badgeColor = BADGE_COLORS[badge] ?? { background: '#30363d', text: '#c9d1d9' };
        const { additions, deletions } = countFileChanges(file);
        const isRename = Boolean(file.oldPath) && file.oldPath !== file.path;
        const pathLabel = isRename ? `${file.oldPath} → ${file.path}` : file.path;
        // Reveal the first hunk when possible; the host treats missing/invalid
        // lines as "open at the top of the file".
        const firstLine = file.hunks?.[0]?.newStart;
        const notices: string[] = [];
        if (file.isBinary) {
          const oldSize = file.oldSize == null ? '?' : String(file.oldSize);
          const newSize = file.newSize == null ? '?' : String(file.newSize);
          notices.push(`Binary file changed (${oldSize} → ${newSize} bytes)`);
        }
        if (file.notice) notices.push(file.notice);
        if (file.truncated) {
          const shown = (file.hunks ?? []).reduce(
            (count, hunk) => count + (hunk.lines?.length ?? 0),
            0,
          );
          notices.push(
            `Diff truncated — showing the first ${shown} of ${file.totalLines} lines. ` +
              'The backend did not generate the remaining lines; use git diff in the repository for the complete patch.',
          );
        }

        return (
          <section
            key={key}
            id={fileId?.(file, fileIndex)}
            className="diff-file"
            style={{ borderBottom: '1px solid var(--border, #30363d)', padding: '10px 12px' }}
          >
            <header
              className={onToggleCollapse ? 'diff-file-header--sticky' : undefined}
              style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}
            >
              <span
                className="diff-status-badge"
                title={String(file.status ?? '')}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  width: 20,
                  height: 20,
                  borderRadius: 4,
                  background: badgeColor.background,
                  color: badgeColor.text,
                  fontFamily: 'var(--font-mono, monospace)',
                  fontWeight: 700,
                  fontSize: 12,
                }}
              >
                {badge}
              </span>
              <span
                className="diff-file-path"
                title={pathLabel}
                style={{ fontFamily: 'var(--font-mono, monospace)', fontSize: 12, color: 'var(--text, #c9d1d9)', overflow: 'hidden', textOverflow: 'ellipsis' }}
              >
                {pathLabel}
              </span>
              <span className="diff-counts" style={{ marginLeft: 'auto', fontFamily: 'var(--font-mono, monospace)', fontSize: 11, whiteSpace: 'nowrap' }}>
                <span style={{ color: '#7ee787' }}>+{additions}</span>
                <span style={{ color: 'var(--text-faint, #6e7681)' }}> </span>
                <span style={{ color: '#ff7b72' }}>−{deletions}</span>
              </span>
              {/* A collapsed untracked directory (`dir/`) has no file to open. */}
              {!file.path.endsWith('/') && (
                <OpenFileButton
                  repoPath={repoPath}
                  relativePath={file.path}
                  line={firstLine && firstLine > 0 ? firstLine : undefined}
                />
              )}
              {onToggleCollapse && (
                <button
                  type="button"
                  className="diff-collapse-toggle"
                  title={collapsedPaths?.has(file.path) ? 'Expand file' : 'Collapse file'}
                  onClick={() => onToggleCollapse(file.path)}
                >
                  {collapsedPaths?.has(file.path) ? '▸' : '▾'}
                </button>
              )}
            </header>

            {notices.length > 0 && (
              <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 4 }}>
                {notices.map((notice, noticeIndex) => (
                  <div
                    key={noticeIndex}
                    className="diff-notice"
                    style={{
                      fontSize: 11,
                      color: 'var(--text-muted, #8b949e)',
                      background: 'var(--notice-bg, rgba(88, 166, 255, 0.08))',
                      border: '1px solid var(--border, #30363d)',
                      borderRadius: 4,
                      padding: '4px 8px',
                    }}
                  >
                    {notice}
                  </div>
                ))}
              </div>
            )}

            {!collapsedPaths?.has(file.path) &&
              (file.hunks ?? []).map((hunk, hunkIndex) => {
                const canMutate = mode === 'working' && Boolean(onApplyPatch) && canMutateFile(file);
                // Include the side and repo so stale indices from the staged
                // view or a previous repository can never match this hunk.
                const key = `${repoPath ?? ''}:${String(staged)}:${file.path}:${fileIndex}:${hunkIndex}:${hunk.header}:${hunk.lines?.length ?? 0}`;
                return (
                  <HunkView
                    key={hunkIndex}
                    hunk={hunk}
                    file={canMutate ? file : undefined}
                    canMutate={canMutate}
                    staged={staged}
                    selected={selectedLines[key]}
                    onApplyPatch={canMutate ? handleApply : undefined}
                    onToggleLine={canMutate ? (index, shift) => toggleLine(key, index, shift, hunk) : undefined}
                  />
                );
              })}
          </section>
        );
      })}
    </div>
  );
};
