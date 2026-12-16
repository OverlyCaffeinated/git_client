/**
 * Collapsible Git command log console (GIT-94). Closed by default; App owns
 * the open/refresh lifecycle so the drawer never intercepts repo actions.
 */
import { useEffect, useState, type ReactElement } from 'react';
import { copyTextToClipboard } from '../clipboard';
import { host } from '../host';
import type { GitCommandLogEntry } from '../types';
import {
  filterCommandLog,
  formatCommand,
  formatCommandDuration,
  formatCommandLogTime,
} from './commandLog';

export interface CommandLogDrawerProps {
  open: boolean;
  entries: readonly GitCommandLogEntry[];
  onClose(): void;
  onRefresh(): void;
  onClear(): void;
  /** Repository of the active tab, used by the "Current repo only" filter. */
  currentRepoPath?: string | null;
  /** Controlled filters; default to mutations only / current repo only. */
  mutationsOnly?: boolean;
  currentRepoOnly?: boolean;
  onMutationsOnlyChange?(value: boolean): void;
  onCurrentRepoOnlyChange?(value: boolean): void;
  /** Controlled expansion; useful for tests and for keeping rows open on refresh. */
  expandedIds?: ReadonlySet<number>;
  loading?: boolean;
}

export function CommandLogDrawer({
  open,
  entries,
  onClose,
  onRefresh,
  onClear,
  currentRepoPath = null,
  mutationsOnly: mutationsOnlyProp,
  currentRepoOnly: currentRepoOnlyProp,
  onMutationsOnlyChange,
  onCurrentRepoOnlyChange,
  expandedIds: expandedIdsProp,
  loading = false,
}: CommandLogDrawerProps): ReactElement | null {
  const [localMutationsOnly, setLocalMutationsOnly] = useState(true);
  const [localCurrentRepoOnly, setLocalCurrentRepoOnly] = useState(true);
  const [localExpanded, setLocalExpanded] = useState<ReadonlySet<number>>(() => new Set());
  const [copiedId, setCopiedId] = useState<number | null>(null);

  // "Copied!" is transient feedback, not a persistent state of a row.
  useEffect(() => {
    if (copiedId === null) return;
    const timer = setTimeout(() => setCopiedId(null), 2000);
    return () => clearTimeout(timer);
  }, [copiedId]);

  const mutationsOnly = mutationsOnlyProp ?? localMutationsOnly;
  const currentRepoOnly = currentRepoOnlyProp ?? localCurrentRepoOnly;
  const expandedIds = expandedIdsProp ?? localExpanded;

  const setMutationsOnly = (value: boolean) => {
    setLocalMutationsOnly(value);
    onMutationsOnlyChange?.(value);
  };
  const setCurrentRepoOnly = (value: boolean) => {
    setLocalCurrentRepoOnly(value);
    onCurrentRepoOnlyChange?.(value);
  };
  const toggleExpanded = (id: number) => {
    const next = new Set(expandedIds);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setLocalExpanded(next);
  };

  if (!open) return null;

  const visible = filterCommandLog(entries, {
    mutationsOnly,
    currentRepoOnly,
    currentRepoPath,
  });

  return (
    <section className="command-log-drawer" role="region" aria-label="Git command log">
      <header className="command-log-header">
        <h2 className="command-log-title">Git command log</h2>
        <span className="command-log-count" title="Shown / recorded commands">
          {visible.length} / {entries.length}
        </span>
        <div className="command-log-filters">
          <div className="scope-toggle" role="group" aria-label="Command type">
            <button
              type="button"
              aria-pressed={mutationsOnly}
              onClick={() => setMutationsOnly(true)}
              title="Show only commands that can change the repository"
            >
              Mutations only
            </button>
            <button
              type="button"
              aria-pressed={!mutationsOnly}
              onClick={() => setMutationsOnly(false)}
              title="Show read-only polls as well as mutations"
            >
              All commands
            </button>
          </div>
          <div className="scope-toggle" role="group" aria-label="Repository scope">
            <button
              type="button"
              aria-pressed={currentRepoOnly}
              onClick={() => setCurrentRepoOnly(true)}
              title="Show commands for the active tab only"
            >
              Current repo only
            </button>
            <button
              type="button"
              aria-pressed={!currentRepoOnly}
              onClick={() => setCurrentRepoOnly(false)}
              title="Show commands from every open tab"
            >
              All tabs
            </button>
          </div>
        </div>
        <div className="command-log-actions">
          <button
            type="button"
            className="btn btn--ghost btn--small"
            onClick={onRefresh}
            disabled={loading}
            aria-busy={loading}
            title="Reload the in-memory log"
          >
            <span aria-hidden="true">↻</span> Refresh
          </button>
          <button
            type="button"
            className="btn btn--ghost btn--small"
            onClick={onClear}
            aria-label="Clear git command log"
            title="Empty the in-memory log"
          >
            Clear
          </button>
          <button
            type="button"
            className="btn btn--icon btn--small"
            onClick={onClose}
            aria-label="Close git command log"
            title={`Close${host.kind === 'vscode' ? '' : ' (Ctrl/Cmd+Shift+L)'}`}
          >
            ×
          </button>
        </div>
      </header>

      <div className="command-log-list" role="list">
        {visible.length === 0 ? (
          <p className="command-log-empty">
            {loading ? 'Loading…' : 'No commands recorded yet. Repo actions appear here.'}
          </p>
        ) : (
          visible.map((entry) => (
            <CommandLogEntryRow
              key={entry.id}
              entry={entry}
              expanded={expandedIds.has(entry.id)}
              copied={copiedId === entry.id}
              onToggle={() => toggleExpanded(entry.id)}
              onCopy={() => {
                void copyTextToClipboard(formatCommand(entry)).then((ok) => {
                  if (ok) setCopiedId(entry.id);
                });
              }}
            />
          ))
        )}
      </div>
    </section>
  );
}

export interface CommandLogEntryRowProps {
  entry: GitCommandLogEntry;
  expanded?: boolean;
  copied?: boolean;
  onToggle?(): void;
  onCopy?(): void;
}

/** One command row with an expandable stdout/stderr preview (GIT-94). */
export function CommandLogEntryRow({
  entry,
  expanded = false,
  copied = false,
  onToggle,
  onCopy,
}: CommandLogEntryRowProps): ReactElement {
  const command = formatCommand(entry);
  const timestamp = new Date(entry.timestampMs);
  const iso = Number.isNaN(timestamp.getTime()) ? undefined : timestamp.toISOString();

  return (
    <div
      className={`command-log-entry${expanded ? ' command-log-entry--expanded' : ''}`}
      role="listitem"
      data-command-id={entry.id}
    >
      <div className="command-log-entry-main">
        <button
          type="button"
          className="command-log-toggle"
          onClick={onToggle}
          aria-expanded={expanded}
          aria-label={`${expanded ? 'Collapse' : 'Expand'} details for ${command}`}
          title={expanded ? 'Collapse output' : 'Show stdout / stderr'}
        >
          <span
            className={`command-log-dot ${
              entry.exitCode === 0 ? 'command-log-dot--ok' : 'command-log-dot--fail'
            }`}
            aria-hidden="true"
          />
        </button>
        <time
          className="command-log-time"
          dateTime={iso}
          title={iso ?? 'Unknown time'}
        >
          {formatCommandLogTime(entry.timestampMs)}
        </time>
        <code
          className="command-log-command"
          title={command}
          role="button"
          tabIndex={0}
          onClick={onToggle}
          onKeyDown={(event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              onToggle?.();
            }
          }}
        >
          {command}
        </code>
        {entry.isMutation && (
          <span className="command-log-mutation" title="Can change the repository">
            mutating
          </span>
        )}
        <span className="command-log-duration" title="Child process duration">
          {formatCommandDuration(entry.durationMs)}
        </span>
        <button
          type="button"
          className="btn btn--ghost btn--small"
          onClick={onCopy}
          aria-label={`Copy command: ${command}`}
          title="Copy command to the clipboard"
        >
          {copied ? 'Copied!' : 'Copy Command'}
        </button>
      </div>
      {expanded && (
        <div className="command-log-output">
          <div className="command-log-output-meta">
            <span>
              exit code <strong>{entry.exitCode}</strong>
            </span>
            <span title={entry.repoPath}>{entry.repoPath}</span>
            {entry.ioError && <span aria-label="io error">{entry.ioError}</span>}
          </div>
          <pre className="command-log-stdout" aria-label="stdout preview">
            {entry.stdoutPreview || '(no stdout)'}
          </pre>
          <pre className="command-log-stderr" aria-label="stderr preview">
            {entry.stderrPreview || '(no stderr)'}
          </pre>
        </div>
      )}
    </div>
  );
}

export default CommandLogDrawer;
