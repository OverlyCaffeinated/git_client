import * as React from 'react';
import { getCommitDetail, getCommitDiff } from '../api';
import type { CommitSummary, FileDiff, RepoSnapshot } from '../types';
import { countFileChanges, DiffView, statusBadge } from './DiffView';

export interface InspectorProps {
  snapshot: RepoSnapshot;
  hash: string | null;
  onSelect(hash: string): void;
  /** Opens the spacious full-diff modal for this commit (GIT-47). */
  onExpandDiff?: (hash: string, selectedPath: string | null, files: FileDiff[]) => void;
}

/* Semantic tokens with the dark desktop palette as fallbacks: in a VS Code
   webview `var(--green)`/`var(--red)`/… follow the active theme, so these
   small badges and counts stay readable in Light+ and High Contrast Light. */
const BADGE_COLORS: Record<string, { background: string; text: string }> = {
  A: { background: 'var(--green-soft, rgba(46, 160, 67, 0.22))', text: 'var(--green, #7ee787)' },
  M: { background: 'var(--amber-soft, rgba(210, 153, 34, 0.22))', text: 'var(--amber, #e3b341)' },
  D: { background: 'var(--red-soft, rgba(248, 81, 73, 0.22))', text: 'var(--red, #ff7b72)' },
  R: { background: 'var(--accent-soft, rgba(88, 166, 255, 0.22))', text: 'var(--accent, #79c0ff)' },
  C: { background: 'var(--accent-soft, rgba(88, 166, 255, 0.18))', text: 'var(--accent, #a5d6ff)' },
  U: { background: 'var(--purple-soft, rgba(163, 113, 247, 0.22))', text: 'var(--purple, #d2a8ff)' },
  T: { background: 'var(--amber-soft, rgba(210, 153, 34, 0.22))', text: 'var(--amber, #e3b341)' },
  X: { background: 'var(--red-soft, rgba(248, 81, 73, 0.3))', text: 'var(--red, #ffa198)' },
};

function formatTime(value: unknown): string {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return '—';
  const milliseconds = number < 1e12 ? number * 1000 : number;
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(
    new Date(milliseconds),
  );
}

interface GitErrorLike {
  message?: unknown;
  hint?: unknown;
  friendly?: unknown;
}

/** Tauri rejects with a plain serialized GitError, not an `Error` instance. */
function formatError(reason: unknown): string {
  const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;

  if (reason instanceof Error) return text(reason.message) ?? String(reason);
  if (typeof reason === 'string') return text(reason) ?? 'Unknown error';
  if (reason && typeof reason === 'object') {
    const err = reason as GitErrorLike;
    // `friendly` already combines message and hint in the Rust GitError.
    const friendly = text(err.friendly);
    if (friendly) return friendly;
    const message = text(err.message);
    const hint = text(err.hint);
    if (message && hint) return `${message} ${hint}`;
    return message ?? hint ?? 'Unknown error';
  }
  const fallback = String(reason);
  return fallback && fallback !== '[object Object]' ? fallback : 'Unknown error';
}

const SECTION_TITLE_STYLE: React.CSSProperties = {
  margin: '0 0 8px',
  fontSize: 11,
  letterSpacing: 0.6,
  textTransform: 'uppercase',
  color: 'var(--text-muted, #8b949e)',
};

/**
 * Full commit detail panel. Commit metadata comes from the snapshot's history
 * index, or from get_commit_detail when the selection is off-page (GIT-62);
 * the changed-file list and inline patch load on demand with getCommitDiff.
 */
export const Inspector = (props: InspectorProps): React.ReactElement => {
  const { snapshot, hash, onSelect, onExpandDiff } = props;

  const commit = React.useMemo(
    () => (hash ? (snapshot?.commits ?? []).find((entry) => entry.hash === hash) ?? null : null),
    [hash, snapshot],
  );

  // A sidebar ref or parent link can point outside the loaded page. Those
  // commits are fetched on demand instead of showing a dead-end message.
  const [detail, setDetail] = React.useState<CommitSummary | null>(null);
  const [detailLoading, setDetailLoading] = React.useState(false);
  const [detailError, setDetailError] = React.useState<string | null>(null);
  const [files, setFiles] = React.useState<FileDiff[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [selectedFile, setSelectedFile] = React.useState<string | null>(null);
  const [copied, setCopied] = React.useState(false);
  const inIndex = commit !== null;

  React.useEffect(() => {
    setSelectedFile(null);
    setCopied(false);
  }, [hash]);

  React.useEffect(() => {
    let cancelled = false;
    const path = snapshot?.path;
    if (!hash || !path || inIndex) {
      setDetail(null);
      setDetailLoading(false);
      setDetailError(null);
      return;
    }
    // Switching between two off-page commits must not render the old hash's
    // message/author/parents beside the new hash while the fetch is in flight.
    setDetail(null);
    setDetailLoading(true);
    setDetailError(null);
    getCommitDetail(path, hash)
      .then((result) => {
        if (cancelled) return;
        setDetail(result);
        setDetailLoading(false);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setDetail(null);
        setDetailLoading(false);
        setDetailError(formatError(reason));
      });
    return () => {
      cancelled = true;
    };
  }, [hash, snapshot?.path, inIndex]);

  React.useEffect(() => {
    let cancelled = false;
    // Only the path matters here: unrelated snapshot refreshes must not
    // refetch an immutable commit diff.
    const path = snapshot?.path;
    if (!hash || !path) {
      setFiles([]);
      setLoading(false);
      setError(null);
      return;
    }
    setLoading(true);
    setError(null);
    getCommitDiff(path, hash)
      .then((result) => {
        if (cancelled) return;
        setFiles(Array.isArray(result) ? result : []);
        setLoading(false);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setFiles([]);
        setLoading(false);
        setError(formatError(reason));
      });
    return () => {
      cancelled = true;
    };
  }, [hash, snapshot?.path]);

  const copyHash = async (): Promise<void> => {
    if (!hash) return;
    try {
      await navigator.clipboard.writeText(hash);
      setCopied(true);
    } catch {
      // Clipboard access can be denied in embedded webviews; leave the hash visible.
    }
  };

  if (!hash) {
    return (
      <div
        className="inspector inspector-empty"
        style={{ padding: 24, color: 'var(--text-muted, #8b949e)', fontSize: 13 }}
      >
        Select a commit in the timeline to inspect its details, parents and patch.
      </div>
    );
  }

  // Prefer the in-page commit (always freshest); fall back to the on-demand
  // detail for hashes outside the loaded window.
  const displayCommit = commit ?? (detail?.hash === hash ? detail : null);
  const message = displayCommit
    ? (() => {
        const body = (displayCommit.body ?? '').trim();
        if (!body) return displayCommit.subject;
        if (body.startsWith(displayCommit.subject)) return body;
        return `${displayCommit.subject}\n\n${body}`;
      })()
    : '';

  const visibleFiles =
    selectedFile === null ? files : files.filter((file) => file.path === selectedFile);

  return (
    <div className="inspector" style={{ overflowY: 'auto', height: '100%', padding: '14px 16px' }}>
      {!displayCommit && (
        <div style={{ marginBottom: 16 }}>
          <h3 style={SECTION_TITLE_STYLE}>Commit</h3>
          <p style={{ color: 'var(--text-muted, #8b949e)', fontSize: 12, margin: 0 }}>
            {detailLoading
              ? 'Loading commit details…'
              : detailError
                ? `Could not load commit details: ${detailError}`
                : 'Commit details are unavailable in this repository.'}
          </p>
        </div>
      )}

      <section style={{ marginBottom: 18 }}>
        <h3 style={SECTION_TITLE_STYLE}>Commit</h3>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <code
            title={hash}
            style={{
              fontFamily: 'var(--font-mono, ui-monospace, Menlo, monospace)',
              fontSize: 12,
              color: 'var(--text, #c9d1d9)',
              wordBreak: 'break-all',
            }}
          >
            {hash}
          </code>
          <button
            type="button"
            onClick={() => void copyHash()}
            title="Copy full commit hash"
            style={{
              background: 'var(--button-bg, #21262d)',
              color: 'var(--text, #c9d1d9)',
              border: '1px solid var(--border, #30363d)',
              borderRadius: 5,
              padding: '2px 8px',
              fontSize: 11,
              cursor: 'pointer',
            }}
          >
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      </section>

      {displayCommit && (
        <>
          <section style={{ marginBottom: 18 }}>
            <h3 style={SECTION_TITLE_STYLE}>Message</h3>
            <pre
              className="inspector-message"
              style={{
                margin: 0,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-word',
                fontFamily: 'var(--font-ui, system-ui, sans-serif)',
                fontSize: 13,
                lineHeight: 1.5,
                color: 'var(--text, #c9d1d9)',
              }}
            >
              {message}
            </pre>
          </section>

          <section style={{ marginBottom: 18 }}>
            <h3 style={SECTION_TITLE_STYLE}>Metadata</h3>
            <dl
              style={{
                display: 'grid',
                gridTemplateColumns: 'max-content 1fr',
                gap: '6px 14px',
                margin: 0,
                fontSize: 12,
              }}
            >
              <dt style={{ color: 'var(--text-muted, #8b949e)' }}>Author</dt>
              <dd style={{ margin: 0, color: 'var(--text, #c9d1d9)' }}>
                {displayCommit.authorName || '—'} <span style={{ color: 'var(--text-faint, #6e7681)' }}>&lt;{displayCommit.authorEmail || '—'}&gt;</span>
                <div style={{ color: 'var(--text-faint, #6e7681)', fontSize: 11 }}>
                  {formatTime(displayCommit.authorTime)}
                </div>
              </dd>

              <dt style={{ color: 'var(--text-muted, #8b949e)' }}>Committer</dt>
              <dd style={{ margin: 0, color: 'var(--text, #c9d1d9)' }}>
                {displayCommit.committerName || '—'} <span style={{ color: 'var(--text-faint, #6e7681)' }}>&lt;{displayCommit.committerEmail || '—'}&gt;</span>
                <div style={{ color: 'var(--text-faint, #6e7681)', fontSize: 11 }}>
                  {formatTime(displayCommit.committerTime)}
                </div>
              </dd>
            </dl>
          </section>

          <section style={{ marginBottom: 18 }}>
            <h3 style={SECTION_TITLE_STYLE}>Parents</h3>
            {displayCommit.parents.length === 0 ? (
              <div style={{ fontSize: 12, color: 'var(--text-muted, #8b949e)' }}>
                Root commit — no parents.
              </div>
            ) : (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {displayCommit.parents.map((parent, index) => (
                  <button
                    key={parent}
                    type="button"
                    onClick={() => onSelect(parent)}
                    title={parent}
                    style={{
                      background: 'var(--button-bg, #21262d)',
                      color: 'var(--accent, #58a6ff)',
                      border: '1px solid var(--border, #30363d)',
                      borderRadius: 5,
                      padding: '3px 8px',
                      fontFamily: 'var(--font-mono, ui-monospace, Menlo, monospace)',
                      fontSize: 11,
                      cursor: 'pointer',
                    }}
                  >
                    {index === 0 ? 'parent' : `parent ${index + 1}`}: {parent.slice(0, 10)}
                  </button>
                ))}
              </div>
            )}
          </section>
        </>
      )}

      <section style={{ marginBottom: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
          <h3 style={{ ...SECTION_TITLE_STYLE, margin: 0, flex: '1 1 auto' }}>
            Changed files {files.length > 0 && `(${files.length})`}
          </h3>
          <button
            type="button"
            onClick={() => setSelectedFile(null)}
            style={{
              background: selectedFile === null ? 'var(--button-active-bg, #1f6feb)' : 'var(--button-bg, #21262d)',
              color: selectedFile === null ? '#ffffff' : 'var(--text, #c9d1d9)',
              border: '1px solid var(--border, #30363d)',
              borderRadius: 5,
              padding: '2px 8px',
              fontSize: 11,
              cursor: 'pointer',
            }}
          >
            All files
          </button>
          {onExpandDiff && (
            <button
              type="button"
              disabled={files.length === 0}
              onClick={() => onExpandDiff(hash, selectedFile, files)}
              title="Open the full-size changed files diff view"
              style={{
                background: 'var(--button-bg, #21262d)',
                color: 'var(--text, #c9d1d9)',
                border: '1px solid var(--border-strong, #324054)',
                borderRadius: 5,
                padding: '2px 8px',
                fontSize: 11,
                cursor: files.length === 0 ? 'not-allowed' : 'pointer',
                opacity: files.length === 0 ? 0.45 : 1,
                whiteSpace: 'nowrap',
              }}
            >
              ⤢ Full diff
            </button>
          )}
        </div>

        {loading && (
          <div style={{ fontSize: 12, color: 'var(--text-muted, #8b949e)' }}>
            Loading changed files…
          </div>
        )}

        {!loading && error && (
          <div
            role="alert"
            style={{
              fontSize: 12,
              color: 'var(--red, #ff7b72)',
              background: 'rgba(248, 81, 73, 0.1)',
              border: '1px solid rgba(248, 81, 73, 0.3)',
              borderRadius: 5,
              padding: '6px 8px',
            }}
          >
            Could not load the diff: {error}
          </div>
        )}

        {!loading && !error && files.length === 0 && (
          <div style={{ fontSize: 12, color: 'var(--text-muted, #8b949e)' }}>
            No changed files were reported for this commit.
          </div>
        )}

        {!loading && files.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginBottom: 10 }}>
            {files.map((file, index) => {
              const badge = statusBadge(file.status);
              const color = BADGE_COLORS[badge] ?? {
                background: 'var(--bg-row, #30363d)',
                text: 'var(--text, #c9d1d9)',
              };
              const { additions, deletions } = countFileChanges(file);
              const pathLabel =
                file.oldPath && file.oldPath !== file.path
                  ? `${file.oldPath} → ${file.path}`
                  : file.path;
              const active = selectedFile === file.path;
              return (
                <button
                  key={`${file.path}:${index}`}
                  type="button"
                  onClick={() => setSelectedFile(active ? null : file.path)}
                  title={pathLabel}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    width: '100%',
                    textAlign: 'left',
                    background: active ? 'var(--row-selected-bg, rgba(88, 166, 255, 0.12))' : 'transparent',
                    color: 'var(--text, #c9d1d9)',
                    border: '1px solid transparent',
                    borderRadius: 4,
                    padding: '4px 6px',
                    cursor: 'pointer',
                  }}
                >
                  <span
                    style={{
                      flex: '0 0 18px',
                      width: 18,
                      height: 18,
                      display: 'inline-flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      borderRadius: 4,
                      background: color.background,
                      color: color.text,
                      fontFamily: 'var(--font-mono, monospace)',
                      fontWeight: 700,
                      fontSize: 11,
                    }}
                  >
                    {badge}
                  </span>
                  <span
                    style={{
                      flex: '1 1 auto',
                      minWidth: 0,
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                      fontFamily: 'var(--font-mono, monospace)',
                      fontSize: 11,
                    }}
                  >
                    {pathLabel}
                  </span>
                  <span style={{ fontFamily: 'var(--font-mono, monospace)', fontSize: 11, whiteSpace: 'nowrap' }}>
                    <span style={{ color: 'var(--green, #7ee787)' }}>+{additions}</span>{' '}
                    <span style={{ color: 'var(--red, #ff7b72)' }}>−{deletions}</span>
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {(files.length > 0 || loading) && (
          <div style={{ maxHeight: 360, overflow: 'auto', border: '1px solid var(--border, #30363d)', borderRadius: 6 }}>
            <DiffView files={visibleFiles} loading={loading} repoPath={snapshot.path} />
          </div>
        )}
      </section>
    </div>
  );
};
