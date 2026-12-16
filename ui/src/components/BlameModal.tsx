/**
 * GIT-87 — read-only blame / annotate viewer.
 *
 * `BlameModal` fetches one file's blame and owns the search box; `BlameTable`
 * is the pure rendering layer exported for server-rendered tests (there is no
 * DOM test runner in this workspace).
 */
import * as React from 'react';
import { getFileBlame } from '../api';
import type { BlameResult } from '../types';
import { highlightSyntaxLine } from './syntaxHighlight';
import {
  blameEmptyReason,
  blameTooltip,
  filterBlameLines,
  formatFullTimestamp,
  groupBlameRows,
  isNavigableBlameOid,
  navigateToBlameCommit,
  shortOid,
  type BlameRow,
} from './blameView';

export interface BlameModalProps {
  open: boolean;
  /** Absolute repository root (or the user-supplied path). */
  repoPath: string;
  /** Repo-relative file path. */
  filePath: string;
  /** `null` blames HEAD; otherwise a commit hash/ref. */
  rev: string | null;
  onClose(): void;
  /** Select the full OID in the Timeline/Inspector (zero OIDs never reach here). */
  onCommit(oid: string): void;
}

interface GitErrorLike {
  message?: unknown;
  hint?: unknown;
  friendly?: unknown;
}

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
  return String(reason) || 'Unknown error';
}

/**
 * Syntax-highlighted code cell, reusing the diff viewer's tokenizer + CSS.
 *
 * The tokenizer returns SPARSE tokens: only the highlighted spans, not the
 * plain gaps between them. Emit `content.slice(start, end)` so the concatenated
 * text of this cell is byte-for-byte the source line, with the gaps (spaces,
 * identifiers, operators, punctuation) and the trailing slice restored.
 */
function HighlightedLine({ content, path }: { content: string; path: string }): React.ReactElement {
  const tokens = React.useMemo(() => highlightSyntaxLine(content, path), [content, path]);
  if (!tokens || tokens.length === 0) return <>{content}</>;
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  tokens.forEach((token, index) => {
    const start = Math.max(cursor, Math.min(token.start, content.length));
    const end = Math.max(start, Math.min(token.end, content.length));
    if (start > cursor) parts.push(content.slice(cursor, start));
    if (end > start) {
      const text = content.slice(start, end);
      parts.push(
        token.kind ? (
          <span key={`token-${index}`} className={`syn-${token.kind}`}>
            {text}
          </span>
        ) : (
          <React.Fragment key={`token-${index}`}>{text}</React.Fragment>
        ),
      );
    }
    cursor = end;
  });
  if (cursor < content.length) parts.push(content.slice(cursor));
  return <>{parts}</>;
}

/** One gutter + code row. Consecutive lines from one commit share a gutter. */
function BlameRowView({
  row,
  path,
  onCommit,
}: {
  row: BlameRow;
  path: string;
  onCommit?: (oid: string) => void;
}): React.ReactElement {
  const { line, meta, groupStart, shortOid: short, heat, relativeDate } = row;
  const summary = meta?.summary ?? 'Authorship information unavailable';
  const author = meta?.author ?? 'Unknown author';
  const email = meta?.authorEmail ?? '';
  const timestamp = formatFullTimestamp(meta?.authorTime ?? 0);
  const tooltip = blameTooltip(meta);
  const navigable = isNavigableBlameOid(line.oid);
  const handleClick = (): void => {
    if (navigable && onCommit) navigateToBlameCommit(line.oid, onCommit);
  };

  return (
    <div
      className={`blame-row${groupStart ? ' blame-row--group-start' : ' blame-row--continuation'}`}
      role="row"
    >
      <div className="blame-gutter" role="cell" title={tooltip}>
        <span className={`blame-heat blame-heat--${heat}`} aria-hidden="true" />
        {groupStart ? (
          <>
            <button
              type="button"
              className="blame-sha"
              data-oid={line.oid}
              aria-label={`Select commit ${line.oid}`}
              title={tooltip}
              disabled={!navigable}
              onClick={handleClick}
            >
              {short}
            </button>
            <span className="blame-author" title={author}>
              {author}
            </span>
            <span className="blame-date" title={timestamp}>
              {relativeDate}
            </span>
          </>
        ) : (
          <>
            <span className="blame-sha-spacer" aria-hidden="true" />
            <span className="blame-author-spacer" aria-hidden="true" />
            <span className="blame-date-spacer" aria-hidden="true" />
          </>
        )}
        <div className="blame-popover" role="tooltip">
          <div className="blame-popover-summary">{summary}</div>
          <div className="blame-popover-author">
            {author}
            {email ? ` <${email}>` : ''}
          </div>
          <div className="blame-popover-time">{timestamp}</div>
        </div>
      </div>
      <div className="blame-code" role="cell">
        <span className="blame-line-number">{line.lineNumber}</span>
        <code className="blame-line-content">
          <HighlightedLine content={line.content} path={path} />
        </code>
      </div>
    </div>
  );
}

/** Pure table for a loaded blame result. Exported for SSR-based tests. */
export function BlameTable({
  result,
  query = '',
  now = Date.now(),
  onCommit,
}: {
  result: BlameResult;
  query?: string;
  now?: number;
  onCommit?: (oid: string) => void;
}): React.ReactElement {
  const rows = React.useMemo(
    () => groupBlameRows(result, query, now),
    [result, query, now],
  );
  return (
    <div className="blame-table" role="table" aria-label={`Blame for ${result.path}`}>
      {rows.map((row) => (
        <BlameRowView
          key={`${row.line.lineNumber}:${row.line.oid}`}
          row={row}
          path={result.path}
          onCommit={onCommit}
        />
      ))}
    </div>
  );
}

/** Modal shell: fetches one blame result, filters it, and offers navigation. */
export const BlameModal = (props: BlameModalProps): React.ReactElement | null => {
  const { open, repoPath, filePath, rev, onClose, onCommit } = props;
  const [result, setResult] = React.useState<BlameResult | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [query, setQuery] = React.useState('');
  const requestRef = React.useRef(0);
  const searchRef = React.useRef<HTMLInputElement | null>(null);

  React.useEffect(() => {
    if (!open) return;
    const id = ++requestRef.current;
    setResult(null);
    setError(null);
    setQuery('');
    setLoading(true);
    void getFileBlame(repoPath, filePath, rev)
      .then((value) => {
        if (id === requestRef.current) setResult(value);
      })
      .catch((reason: unknown) => {
        if (id === requestRef.current) setError(formatError(reason));
      })
      .finally(() => {
        if (id === requestRef.current) setLoading(false);
      });
    // Increment on cleanup so a stale response from a previous file/rev
    // cannot paint into a newly opened modal.
    return () => {
      requestRef.current += 1;
    };
  }, [open, repoPath, filePath, rev]);

  React.useEffect(() => {
    if (open) searchRef.current?.focus();
  }, [open]);

  // Pin the reference time to the loaded result so re-renders from keystrokes
  // in the search box don't recompute every row's relative date/age heat.
  const now = React.useMemo(() => Date.now(), [result]);

  if (!open) return null;

  const badge = rev ? shortOid(rev) : 'HEAD';
  const reason = blameEmptyReason(result);
  const noMatches = !!result && !reason && filterBlameLines(result.lines, query).length === 0;

  return (
    <div className="blame-overlay" onMouseDown={onClose}>
      <div
        className="blame-modal"
        role="dialog"
        aria-modal="true"
        aria-label={`Blame ${filePath}`}
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => {
          if (event.key === 'Escape') {
            event.stopPropagation();
            onClose();
          }
        }}
      >
        <header className="blame-header">
          <div className="blame-heading">
            <span className="blame-title" title={filePath}>
              {filePath}
            </span>
            <span className="blame-rev-badge" title={rev ?? 'HEAD'}>
              {badge}
            </span>
          </div>
          <input
            ref={searchRef}
            className="blame-search"
            type="text"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Filter lines…"
            aria-label="Filter blame lines"
          />
          <button type="button" className="blame-close" onClick={onClose} aria-label="Close blame">
            ×
          </button>
        </header>

        <div className="blame-body">
          {loading && (
            <div className="blame-state" role="status">
              Loading blame…
            </div>
          )}
          {!loading && error && (
            <div className="blame-state blame-state--error" role="alert">
              Could not load blame: {error}
            </div>
          )}
          {!loading && !error && reason === 'binary' && (
            <div className="blame-state" role="status">
              This is a binary file — line-by-line blame is not available.
            </div>
          )}
          {!loading && !error && reason === 'truncated' && (
            <div className="blame-state" role="status">
              This file is larger than 1 MiB, so blame was skipped to keep the app responsive.
            </div>
          )}
          {!loading && !error && reason === 'empty' && (
            <div className="blame-state" role="status">
              This file has no lines to blame at this revision.
            </div>
          )}
          {!loading && !error && !reason && result && noMatches && (
            <div className="blame-state" role="status">
              No lines matching “{query.trim()}”.
            </div>
          )}
          {!loading && !error && !reason && result && !noMatches && (
            <BlameTable result={result} query={query} now={now} onCommit={onCommit} />
          )}
        </div>

        <footer className="blame-footer">
          Click a short SHA to jump to that commit in the Timeline.
        </footer>
      </div>
    </div>
  );
};
