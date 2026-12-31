import * as React from 'react';
import {
  getCommitDetail,
  getCommitDiff,
  getCommitFileDiff,
  getCommitFiles,
  getCommitSignature,
  getTagDetails,
} from '../api';
import type {
  CommitSignature,
  CommitSignatureStatus,
  CommitSummary,
  FileDiff,
  FileDiffSummary,
  RepoSnapshot,
  TagDetails,
} from '../types';
import { DiffView, statusBadge } from './DiffView';
import { apiDiffOptions, useDiffOptions } from './diffOptions';
import { TagDetailsCard } from './TagDetailsCard';

export interface InspectorProps {
  snapshot: RepoSnapshot;
  hash: string | null;
  onSelect(hash: string): void;
  /** Opens the spacious full-diff modal for this commit (GIT-47). */
  onExpandDiff?: (
    hash: string,
    selectedPath: string | null,
    files: FileDiffSummary[],
  ) => void;
  /** GIT-86: open the file-history viewer for one changed-file row. */
  onFileHistory?: (filePath: string) => void;
  /** GIT-87: open blame for one changed file at this commit's OID. */
  onBlame?: (filePath: string, rev: string) => void;
  /** GIT-92: tag clicked in the Sidebar; auto-expands that tag's details. */
  selectedTagName?: string | null;
  /** Increments on every tag navigation so re-clicking the same tag re-expands it. */
  tagNavKey?: number;
  /** GIT-92: delete shortcut in the tag card (App still asks for confirmation). */
  onDeleteTag?: (name: string) => void;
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

/**
 * GIT-98: compact signature badge beside the commit author. Only `unsigned`
 * (and an unrecognised future code) renders nothing. `good` shows Verified,
 * `bad`/`revoked` show Bad signature, and every other `%G?` status — including
 * `unknown` — shows Unverified, with a tooltip naming the signer/key id.
 */
export function signatureBadge(status: CommitSignatureStatus): {
  label: string;
  className: string;
  glyph: string;
} | null {
  switch (status) {
    case 'good':
      return { label: 'Verified', className: 'signature-badge--good', glyph: '✓' };
    case 'bad':
    case 'revoked':
      return { label: 'Bad signature', className: 'signature-badge--bad', glyph: '✕' };
    case 'untrusted':
    case 'no_key':
    case 'expired_key':
    case 'expired_sig':
    case 'unknown':
      return { label: 'Unverified', className: 'signature-badge--unverified', glyph: '!' };
    default:
      return null; // unsigned commits get no badge at all
  }
}

export function signatureTooltip(signature: CommitSignature): string {
  const signer = signature.signer?.trim() || 'unknown signer';
  const key = signature.keyId?.trim() || 'unknown key';
  return `Signature ${signature.status}: signed by ${signer} (key ${key})`;
}

export function SignatureBadge({
  signature,
}: {
  signature: CommitSignature;
}): React.ReactElement | null {
  const badge = signatureBadge(signature.status);
  if (!badge) return null;
  return (
    <span
      className={`signature-badge ${badge.className}`}
      data-signature-status={signature.status}
      role="img"
      aria-label={`Signature: ${badge.label}`}
      title={signatureTooltip(signature)}
    >
      {badge.glyph} {badge.label}
    </span>
  );
}

/** The author line is exported so its badge states are unit-testable without a DOM. */
export function CommitAuthor({
  name,
  email,
  signature,
}: {
  name: string;
  email: string;
  signature: CommitSignature | null;
}): React.ReactElement {
  return (
    <span className="commit-author">
      {name || '—'}{' '}
      <span style={{ color: 'var(--text-faint, #6e7681)' }}>&lt;{email || '—'}&gt;</span>
      {signature && <SignatureBadge signature={signature} />}
    </span>
  );
}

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
  fontSize: '0.8462rem',
  letterSpacing: 0.6,
  textTransform: 'uppercase',
  color: 'var(--text-muted, #8b949e)',
};

/** A summary without a patch still gets a header and a status badge. */
function placeholderFile(summary: FileDiffSummary): FileDiff {
  return {
    path: summary.path,
    oldPath: summary.oldPath,
    status: summary.status,
    isBinary: summary.isBinary,
    oldSize: null,
    newSize: null,
    hunks: [],
    truncated: false,
    totalLines: 0,
    notice: summary.isBinary ? 'Binary file changed.' : null,
  };
}

/**
 * Full commit detail panel. Commit metadata comes from the snapshot's history
 * index, or from get_commit_detail when the selection is off-page (GIT-62).
 * The changed-file list is loaded first as lightweight summaries (GIT-64);
 * only the selected file's patch is fetched, and cached by `${hash}:${path}`.
 */
export const Inspector = (props: InspectorProps): React.ReactElement => {
  const {
    snapshot,
    hash,
    onSelect,
    onExpandDiff,
    onFileHistory,
    onBlame,
    selectedTagName,
    tagNavKey = 0,
    onDeleteTag,
  } = props;

  const commit = React.useMemo(
    () => (hash ? (snapshot?.commits ?? []).find((entry) => entry.hash === hash) ?? null : null),
    [hash, snapshot],
  );

  // A commit's tags come from the snapshot index (lightweight and annotated
  // alike), so the pills need no extra IPC round trip.
  const tagsForCommit = React.useMemo(
    () => (snapshot?.tags ?? []).filter((tag) => tag.targetHash === hash),
    [snapshot?.tags, hash],
  );

  // A sidebar ref or parent link can point outside the loaded page. Those
  // commits are fetched on demand instead of showing a dead-end message.
  const [detail, setDetail] = React.useState<CommitSummary | null>(null);
  const [detailLoading, setDetailLoading] = React.useState(false);
  const [detailError, setDetailError] = React.useState<string | null>(null);

  // GIT-98: signature verification is an on-demand read. A stale reply from a
  // previous selection is dropped, and a failed lookup simply hides the badge
  // (verification is informational, never a blocker for inspecting a commit).
  const [signature, setSignature] = React.useState<CommitSignature | null>(null);
  const signatureRequestRef = React.useRef(0);
  React.useEffect(() => {
    const request = ++signatureRequestRef.current;
    setSignature(null);
    const path = snapshot?.path;
    if (!hash || !path) return;
    getCommitSignature(path, hash)
      .then((result) => {
        if (request === signatureRequestRef.current) setSignature(result);
      })
      .catch(() => {
        // A missing GPG agent or a rewritten commit must not break the panel.
      });
    return () => {
      signatureRequestRef.current += 1;
    };
  }, [hash, snapshot?.path]);

  const [summaries, setSummaries] = React.useState<FileDiffSummary[]>([]);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [selectedFile, setSelectedFile] = React.useState<string | null>(null);
  const [patch, setPatch] = React.useState<FileDiff | null>(null);
  const [patchLoading, setPatchLoading] = React.useState(false);
  const [patchError, setPatchError] = React.useState<string | null>(null);
  const [allFiles, setAllFiles] = React.useState<FileDiff[] | null>(null);
  const [allLoading, setAllLoading] = React.useState(false);
  const [allError, setAllError] = React.useState<string | null>(null);
  const [copied, setCopied] = React.useState(false);

  // GIT-92: tag details are loaded on demand. A tag pill click or a Sidebar
  // tag navigation expands the annotated-tag card for the selected commit.
  const [activeTagName, setActiveTagName] = React.useState<string | null>(null);
  const [tagDetails, setTagDetails] = React.useState<TagDetails | null>(null);
  const [tagDetailsLoading, setTagDetailsLoading] = React.useState(false);
  const [tagDetailsError, setTagDetailsError] = React.useState<string | null>(null);
  const tagRequestRef = React.useRef(0);

  // Patches survive hash switches within this mount: `${hash}:${path}` is the
  // cache key, so returning to a previously viewed file needs no IPC call.
  const patchCache = React.useRef<Map<string, FileDiff>>(new Map());
  const summaryRequestRef = React.useRef(0);
  const patchRequestRef = React.useRef(0);
  const allRequestRef = React.useRef(0);
  // GIT-88: an options-only refetch must not jump the user back to the first
  // file (or out of the "All files" view). Remember which scope was fetched
  // and the selection at the time of the refetch.
  const fetchScopeRef = React.useRef<string | null>(null);
  const selectedFileRef = React.useRef<string | null>(null);
  selectedFileRef.current = selectedFile;
  const inIndex = commit !== null;

  // GIT-88: commit patches follow the shared diff options; cached patches are
  // dropped whenever whitespace/context preferences change.
  const [diffPrefs] = useDiffOptions();
  const options = React.useMemo(() => apiDiffOptions(diffPrefs), [diffPrefs]);

  React.useEffect(() => {
    patchCache.current.clear();
  }, [options]);

  React.useEffect(() => {
    setSelectedFile(null);
    setCopied(false);
  }, [hash]);

  React.useEffect(() => {
    // Navigating from a Sidebar tag carries the tag name; a plain commit click
    // clears any card that belonged to the previous selection.
    setActiveTagName(selectedTagName ?? null);
  }, [hash, selectedTagName, tagNavKey]);

  // A tag deleted from the Sidebar, the card itself or another client can
  // disappear from the snapshot while its card is still expanded. Close the
  // stale card instead of leaving a dead "Delete tag" action mounted.
  React.useEffect(() => {
    if (activeTagName && !(snapshot?.tags ?? []).some((tag) => tag.name === activeTagName)) {
      setActiveTagName(null);
    }
  }, [activeTagName, snapshot?.tags]);

  // GIT-92: load full details for the active tag. Stale replies from a
  // different tag/repository are dropped by the request id.
  React.useEffect(() => {
    const requestId = ++tagRequestRef.current;
    const invalidate = () => {
      tagRequestRef.current += 1;
    };
    const path = snapshot?.path;
    setTagDetails(null);
    setTagDetailsError(null);
    if (!activeTagName || !path) {
      setTagDetailsLoading(false);
      return invalidate;
    }
    setTagDetailsLoading(true);
    getTagDetails(path, activeTagName)
      .then((result) => {
        if (requestId !== tagRequestRef.current) return;
        setTagDetails(result);
        setTagDetailsLoading(false);
      })
      .catch((reason: unknown) => {
        if (requestId !== tagRequestRef.current) return;
        setTagDetails(null);
        setTagDetailsError(formatError(reason));
        setTagDetailsLoading(false);
      });
    return invalidate;
  }, [activeTagName, snapshot?.path]);

  // A different repository can reuse commit hashes; its patches must not be
  // served from the previous repository's cache.
  React.useEffect(() => {
    patchCache.current.clear();
  }, [snapshot?.path]);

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

  const loadPatch = React.useCallback(
    async (commitHash: string, repoPath: string, summary: FileDiffSummary): Promise<void> => {
      const key = `${commitHash}:${summary.path}`;
      const cached = patchCache.current.get(key);
      if (cached) {
        // Invalidate any older request and clear its spinner: this click wins,
        // even if a slower uncached file was requested just before it.
        patchRequestRef.current += 1;
        setPatch(cached);
        setPatchLoading(false);
        setPatchError(null);
        return;
      }
      const requestId = ++patchRequestRef.current;
      setPatch(null);
      setPatchLoading(true);
      setPatchError(null);
      try {
        const file = await getCommitFileDiff(
          repoPath,
          commitHash,
          summary.path,
          summary.oldPath,
          options,
        );
        if (requestId !== patchRequestRef.current) return;
        const resolved = file ?? placeholderFile(summary);
        patchCache.current.set(key, resolved);
        setPatch(resolved);
      } catch (reason) {
        if (requestId !== patchRequestRef.current) return;
        setPatch(null);
        setPatchError(formatError(reason));
      } finally {
        if (requestId === patchRequestRef.current) setPatchLoading(false);
      }
    },
    [options],
  );
  const loadPatchRef = React.useRef(loadPatch);
  loadPatchRef.current = loadPatch;

  // Summaries first: no patch for any file is requested until this lightweight
  // list has arrived. The first file is auto-selected and its patch loaded.
  React.useEffect(() => {
    const scope = `${hash ?? ''}\u0000${snapshot?.path ?? ''}`;
    const optionsOnly = fetchScopeRef.current === scope;
    fetchScopeRef.current = scope;
    const requestId = ++summaryRequestRef.current;
    patchRequestRef.current += 1;
    allRequestRef.current += 1;
    if (!optionsOnly) setSelectedFile(null);
    setPatch(null);
    setPatchError(null);
    // Switching to a commit whose first file is cached must not keep the
    // spinner from the previous commit alive.
    setPatchLoading(false);
    setAllFiles(null);
    setAllError(null);
    setAllLoading(false);

    // Every exit path (hash/path switch, repository switch, unmount)
    // invalidates in-flight summary, patch and all-files requests.
    const invalidate = () => {
      summaryRequestRef.current += 1;
      patchRequestRef.current += 1;
      allRequestRef.current += 1;
    };

    const path = snapshot?.path;
    if (!hash || !path) {
      setSummaries([]);
      setLoading(false);
      setError(null);
      return invalidate;
    }
    setLoading(true);
    setError(null);
    getCommitFiles(path, hash)
      .then((result) => {
        if (requestId !== summaryRequestRef.current) return;
        const list = Array.isArray(result) ? result : [];
        setSummaries(list);
        setLoading(false);
        if (list.length > 0) {
          const previous = optionsOnly ? selectedFileRef.current : null;
          if (optionsOnly && previous === null) {
            // "All files" was active: keep that selection and refetch the
            // whole diff with the new options instead of jumping to file 1.
            const allId = ++allRequestRef.current;
            setAllLoading(true);
            setAllError(null);
            getCommitDiff(path, hash, options)
              .then((result) => {
                if (allId !== allRequestRef.current) return;
                setAllFiles(Array.isArray(result) ? result : []);
              })
              .catch((reason: unknown) => {
                if (allId !== allRequestRef.current) return;
                setAllError(formatError(reason));
              })
              .finally(() => {
                if (allId === allRequestRef.current) setAllLoading(false);
              });
            return;
          }
          const summary = list.find((file) => file.path === previous) ?? list[0];
          setSelectedFile(summary.path);
          void loadPatchRef.current(hash, path, summary);
        }
      })
      .catch((reason: unknown) => {
        if (requestId !== summaryRequestRef.current) return;
        setSummaries([]);
        setLoading(false);
        setError(formatError(reason));
      });
    return invalidate;
  }, [hash, snapshot?.path, options]);

  const handleFileClick = (summary: FileDiffSummary): void => {
    setSelectedFile(summary.path);
    if (hash && snapshot?.path) void loadPatch(hash, snapshot.path, summary);
  };

  // Explicit "load all" path: full endpoints stay available and are capped by
  // the backend, but nothing calls them on initial open or on a file click.
  const handleShowAll = (): void => {
    setSelectedFile(null);
    if (allFiles || allLoading) return;
    if (!hash || !snapshot?.path) return;
    const requestId = ++allRequestRef.current;
    setAllLoading(true);
    setAllError(null);
    getCommitDiff(snapshot.path, hash, options)
      .then((result) => {
        if (requestId !== allRequestRef.current) return;
        setAllFiles(Array.isArray(result) ? result : []);
      })
      .catch((reason: unknown) => {
        if (requestId !== allRequestRef.current) return;
        setAllError(formatError(reason));
      })
      .finally(() => {
        if (requestId === allRequestRef.current) setAllLoading(false);
      });
  };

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
        style={{ padding: 24, color: 'var(--text-muted, #8b949e)', fontSize: '1rem' }}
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

  const visibleFiles = selectedFile === null ? (allFiles ?? []) : patch ? [patch] : [];
  const diffLoading =
    loading || (selectedFile !== null && patchLoading) || (selectedFile === null && allLoading);

  return (
    <div className="inspector" style={{ overflowY: 'auto', height: '100%', padding: '14px 16px' }}>
      {!displayCommit && (
        <div style={{ marginBottom: 16 }}>
          <h3 style={SECTION_TITLE_STYLE}>Commit</h3>
          <p style={{ color: 'var(--text-muted, #8b949e)', fontSize: '0.9231rem', margin: 0 }}>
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
              fontSize: '0.9231rem',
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
              fontSize: '0.8462rem',
              cursor: 'pointer',
            }}
          >
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      </section>

      {/* GIT-92: a tag clicked in the Sidebar (or a pill below) expands its
          full details right at the top of the Inspector. */}
      {activeTagName && (
        <section style={{ marginBottom: 8 }} aria-label="Tag details">
          {tagDetails && tagDetails.name === activeTagName ? (
            <TagDetailsCard details={tagDetails} onDelete={onDeleteTag} />
          ) : tagDetailsError ? (
            <div
              role="alert"
              style={{ fontSize: '0.9231rem', color: 'var(--red, #ff7b72)', marginBottom: 18 }}
            >
              Could not load tag details: {tagDetailsError}
            </div>
          ) : (
            <div style={{ fontSize: '0.9231rem', color: 'var(--text-muted, #8b949e)', marginBottom: 18 }}>
              {tagDetailsLoading ? 'Loading tag details…' : 'Tag details are unavailable.'}
            </div>
          )}
        </section>
      )}

      {tagsForCommit.length > 0 && (
        <section style={{ marginBottom: 18 }} aria-label="Tags on this commit">
          <h3 style={SECTION_TITLE_STYLE}>Tags</h3>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {tagsForCommit.map((tag) => (
              <button
                key={tag.name}
                type="button"
                className={`tag-pill${activeTagName === tag.name ? ' tag-pill--active' : ''}`}
                title={
                  tag.annotated
                    ? `Annotated tag ${tag.name} — click to inspect its details`
                    : `Lightweight tag ${tag.name} — click to inspect`
                }
                onClick={() => setActiveTagName((prev) => (prev === tag.name ? null : tag.name))}
                style={{
                  background:
                    activeTagName === tag.name
                      ? 'var(--accent-soft, rgba(88, 166, 255, 0.22))'
                      : 'var(--button-bg, #21262d)',
                  color: 'var(--accent, #79c0ff)',
                  border: '1px solid var(--border, #30363d)',
                  borderRadius: 12,
                  padding: '3px 10px',
                  fontSize: '0.8462rem',
                  cursor: 'pointer',
                }}
              >
                ◆ {tag.name}
                {tag.annotated && <span className="tag-pill-annotated"> (annotated)</span>}
              </button>
            ))}
          </div>
        </section>
      )}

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
                fontSize: '1rem',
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
                fontSize: '0.9231rem',
              }}
            >
              <dt style={{ color: 'var(--text-muted, #8b949e)' }}>Author</dt>
              <dd style={{ margin: 0, color: 'var(--text, #c9d1d9)' }}>
                <CommitAuthor
                  name={displayCommit.authorName}
                  email={displayCommit.authorEmail}
                  signature={signature}
                />
                <div style={{ color: 'var(--text-faint, #6e7681)', fontSize: '0.8462rem' }}>
                  {formatTime(displayCommit.authorTime)}
                </div>
              </dd>

              <dt style={{ color: 'var(--text-muted, #8b949e)' }}>Committer</dt>
              <dd style={{ margin: 0, color: 'var(--text, #c9d1d9)' }}>
                {displayCommit.committerName || '—'} <span style={{ color: 'var(--text-faint, #6e7681)' }}>&lt;{displayCommit.committerEmail || '—'}&gt;</span>
                <div style={{ color: 'var(--text-faint, #6e7681)', fontSize: '0.8462rem' }}>
                  {formatTime(displayCommit.committerTime)}
                </div>
              </dd>
            </dl>
          </section>

          <section style={{ marginBottom: 18 }}>
            <h3 style={SECTION_TITLE_STYLE}>Parents</h3>
            {displayCommit.parents.length === 0 ? (
              <div style={{ fontSize: '0.9231rem', color: 'var(--text-muted, #8b949e)' }}>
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
                      fontSize: '0.8462rem',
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
            Changed files {summaries.length > 0 && `(${summaries.length})`}
          </h3>
          <button
            type="button"
            onClick={handleShowAll}
            disabled={summaries.length === 0}
            title="Fetch the full diff for every changed file"
            style={{
              background: selectedFile === null ? 'var(--button-active-bg, #1f6feb)' : 'var(--button-bg, #21262d)',
              color: selectedFile === null ? '#ffffff' : 'var(--text, #c9d1d9)',
              border: '1px solid var(--border, #30363d)',
              borderRadius: 5,
              padding: '2px 8px',
              fontSize: '0.8462rem',
              cursor: summaries.length === 0 ? 'not-allowed' : 'pointer',
              opacity: summaries.length === 0 ? 0.45 : 1,
              whiteSpace: 'nowrap',
            }}
          >
            All files
          </button>
          {onExpandDiff && (
            <button
              type="button"
              disabled={summaries.length === 0}
              onClick={() => onExpandDiff(hash, selectedFile, summaries)}
              title="Open the full-size changed files diff view"
              style={{
                background: 'var(--button-bg, #21262d)',
                color: 'var(--text, #c9d1d9)',
                border: '1px solid var(--border-strong, #324054)',
                borderRadius: 5,
                padding: '2px 8px',
                fontSize: '0.8462rem',
                cursor: summaries.length === 0 ? 'not-allowed' : 'pointer',
                opacity: summaries.length === 0 ? 0.45 : 1,
                whiteSpace: 'nowrap',
              }}
            >
              ⤢ Full diff
            </button>
          )}
        </div>

        {loading && (
          <div style={{ fontSize: '0.9231rem', color: 'var(--text-muted, #8b949e)' }}>
            Loading changed files…
          </div>
        )}

        {!loading && error && (
          <div
            role="alert"
            style={{
              fontSize: '0.9231rem',
              color: 'var(--red, #ff7b72)',
              background: 'rgba(248, 81, 73, 0.1)',
              border: '1px solid rgba(248, 81, 73, 0.3)',
              borderRadius: 5,
              padding: '6px 8px',
            }}
          >
            Could not load the changed files: {error}
          </div>
        )}

        {!loading && !error && summaries.length === 0 && (
          <div style={{ fontSize: '0.9231rem', color: 'var(--text-muted, #8b949e)' }}>
            No changed files were reported for this commit.
          </div>
        )}

        {!loading && summaries.length > 0 && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, marginBottom: 10 }}>
            {summaries.map((file, index) => {
              const badge = statusBadge(file.status);
              const color = BADGE_COLORS[badge] ?? {
                background: 'var(--bg-row, #30363d)',
                text: 'var(--text, #c9d1d9)',
              };
              const pathLabel =
                file.oldPath && file.oldPath !== file.path
                  ? `${file.oldPath} → ${file.path}`
                  : file.path;
              const active = selectedFile === file.path;
              return (
                <div
                  key={`${file.path}:${index}`}
                  className="inspector-file-row"
                  style={{ display: 'flex', alignItems: 'center', gap: 4 }}
                >
                  <button
                    type="button"
                    onClick={() => handleFileClick(file)}
                    title={pathLabel}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 8,
                      flex: '1 1 auto',
                      minWidth: 0,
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
                        width: '1.3846rem',
                        height: '1.3846rem',
                        display: 'inline-flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        borderRadius: 4,
                        background: color.background,
                        color: color.text,
                        fontFamily: 'var(--font-mono, monospace)',
                        fontWeight: 700,
                        fontSize: '0.8462rem',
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
                        fontSize: '0.8462rem',
                      }}
                    >
                      {pathLabel}
                    </span>
                    <span style={{ fontFamily: 'var(--font-mono, monospace)', fontSize: '0.8462rem', whiteSpace: 'nowrap' }}>
                      <span style={{ color: 'var(--green, #7ee787)' }}>+{file.additions}</span>{' '}
                      <span style={{ color: 'var(--red, #ff7b72)' }}>−{file.deletions}</span>
                    </span>
                  </button>
                  {onFileHistory && (
                    <button
                      type="button"
                      className="inspector-file-history"
                      aria-label={`File history for ${file.path}`}
                      title="Show this file's commit history"
                      onClick={(event) => {
                        event.stopPropagation();
                        onFileHistory(file.path);
                      }}
                      style={{
                        flex: '0 0 auto',
                        background: 'var(--button-bg, #21262d)',
                        color: 'var(--text, #c9d1d9)',
                        border: '1px solid var(--border, #30363d)',
                        borderRadius: 4,
                        padding: '2px 6px',
                        fontSize: '0.7692rem',
                        cursor: 'pointer',
                      }}
                    >
                      History
                    </button>
                  )}
                  {onBlame && hash && (
                    <button
                      type="button"
                      className="inspector-blame-button"
                      disabled={file.isBinary}
                      title={
                        file.isBinary
                          ? 'Blame is not available for binary files'
                          : `Blame ${pathLabel} at this commit`
                      }
                      onClick={(event) => {
                        event.stopPropagation();
                        onBlame(file.path, hash);
                      }}
                      style={{
                        flex: '0 0 auto',
                        background: 'var(--button-bg, #21262d)',
                        color: 'var(--text, #c9d1d9)',
                        border: '1px solid var(--border-strong, #324054)',
                        borderRadius: 4,
                        padding: '2px 7px',
                        fontSize: '0.8462rem',
                        cursor: file.isBinary ? 'not-allowed' : 'pointer',
                        opacity: file.isBinary ? 0.45 : 1,
                        whiteSpace: 'nowrap',
                      }}
                    >
                      Blame
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {patchError && (
          <div role="alert" style={{ fontSize: '0.9231rem', color: 'var(--red, #ff7b72)', marginBottom: 8 }}>
            Could not load this file's patch: {patchError}
          </div>
        )}
        {allError && (
          <div role="alert" style={{ fontSize: '0.9231rem', color: 'var(--red, #ff7b72)', marginBottom: 8 }}>
            Could not load all files: {allError}
          </div>
        )}
        {!diffLoading && selectedFile !== null && !patch && !patchError && (
          <div style={{ fontSize: '0.9231rem', color: 'var(--text-muted, #8b949e)', marginBottom: 8 }}>
            No patch is available for this file.
          </div>
        )}

        {(summaries.length > 0 || loading) && (
          <div style={{ maxHeight: 360, overflow: 'auto', border: '1px solid var(--border, #30363d)', borderRadius: 6 }}>
            <DiffView
              files={visibleFiles}
              loading={diffLoading}
              repoPath={snapshot.path}
              viewMode="unified"
              showOptionsToolbar
            />
          </div>
        )}
      </section>
    </div>
  );
};
