import * as React from 'react';
import type { DiffLine, DiffHunk, FileDiff } from '../types';

export interface DiffViewProps {
  files: FileDiff[];
  loading: boolean;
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

function HunkView({ hunk }: { hunk: DiffHunk }): React.ReactElement {
  const header =
    hunk.header ||
    `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`;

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
        {header}
      </div>
      <div style={{ overflowX: 'auto' }}>
        {(hunk.lines ?? []).map((line: DiffLine, lineIndex: number) => {
          const kind = changeKind(line.origin);
          const style = LINE_STYLES[kind];
          return (
            <div
              key={lineIndex}
              className={`diff-line diff-line-${kind}`}
              style={{
                display: 'flex',
                width: 'max-content',
                minWidth: '100%',
                background: style.background,
                borderLeft: `2px solid ${style.border}`,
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
 */
export const DiffView = (props: DiffViewProps): React.ReactElement => {
  const { files, loading } = props;
  const [expandedNotices, setExpandedNotices] = React.useState<Record<string, boolean>>({});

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
        const notices: string[] = [];
        if (file.isBinary) {
          const oldSize = file.oldSize == null ? '?' : String(file.oldSize);
          const newSize = file.newSize == null ? '?' : String(file.newSize);
          notices.push(`Binary file changed (${oldSize} → ${newSize} bytes)`);
        }
        if (file.notice) notices.push(file.notice);
        if (file.truncated) {
          const totalLines = (file as { totalLines?: number }).totalLines;
          notices.push(`Diff truncated by the backend — showing ${file.hunks?.length ?? 0} hunks of ${totalLines ?? '?'} lines.`);
        }

        return (
          <section
            key={key}
            className="diff-file"
            style={{ borderBottom: '1px solid var(--border, #30363d)', padding: '10px 12px' }}
          >
            <header style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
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

            {(file.hunks ?? []).map((hunk, hunkIndex) => (
              <HunkView key={hunkIndex} hunk={hunk} />
            ))}

            {file.truncated && (
              <div style={{ marginTop: 8 }}>
                <button
                  type="button"
                  className="diff-load-full"
                  onClick={() =>
                    setExpandedNotices((previous) => ({ ...previous, [key]: !previous[key] }))
                  }
                  style={{
                    background: 'var(--button-bg, #21262d)',
                    color: 'var(--text, #c9d1d9)',
                    border: '1px solid var(--border, #30363d)',
                    borderRadius: 5,
                    padding: '4px 10px',
                    fontSize: 11,
                    cursor: 'pointer',
                  }}
                >
                  {expandedNotices[key] ? 'Hide notice' : 'Load full diff'}
                </button>
                {expandedNotices[key] && (
                  <p style={{ fontSize: 11, color: 'var(--text-muted, #8b949e)', margin: '6px 0 0' }}>
                    The patch was already shortened in the Git core, so no additional lines are
                    available locally. Reopen this diff from the Changes pane to request it again.
                  </p>
                )}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
};
