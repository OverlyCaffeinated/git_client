/**
 * GIT-83: accessible in-app three-way conflict resolver.
 *
 * The file rail, per-hunk actions and the editable result all operate on pure
 * parser output; the only host interaction is getConflictFile / resolveConflictFile.
 * After each resolution the caller refreshes once and the modal auto-advances.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react';

import * as api from '../api';
import type { ConflictFileContent, ConflictResolution } from '../types';
import {
  acceptAll,
  hunkContent,
  isFullyResolved,
  parseConflicts,
  renderResolved,
  UNRESOLVED_MARKER,
  type ConflictHunk,
  type ParsedConflict,
  type ResolutionChoice,
} from './conflictParser';

export interface ConflictResolverModalProps {
  repoPath: string;
  files: string[];
  initialPath: string | null;
  onClose(): void;
  /** Refresh the snapshot and remove this path from the rail. */
  onResolved(path: string): void;
  onError(message: string, details?: string): void;
}

const EMPTY_PARSED: ParsedConflict = { text: '', hunks: [], pieces: [] };

function messageOf(error: unknown): string {
  if (error && typeof error === 'object') {
    const e = error as { friendly?: unknown; message?: unknown };
    if (typeof e.friendly === 'string' && e.friendly.trim()) return e.friendly;
    if (typeof e.message === 'string' && e.message.trim()) return e.message;
  }
  return typeof error === 'string' && error.trim() ? error : 'Could not load this conflict.';
}

function detailOf(error: unknown): string | undefined {
  if (error && typeof error === 'object') {
    const details = (error as { details?: unknown }).details;
    if (typeof details === 'string' && details.trim()) return details;
  }
  return undefined;
}

const SIDE_ACTIONS: { choice: ResolutionChoice; label: string; title: string }[] = [
  { choice: 'ours', label: 'Accept Ours', title: 'Use the version from the current branch' },
  { choice: 'theirs', label: 'Accept Theirs', title: 'Use the incoming version' },
  { choice: 'bothOursTheirs', label: 'Accept Both (Ours then Theirs)', title: 'Keep both sides, ours first' },
  { choice: 'bothTheirsOurs', label: 'Accept Both (Theirs then Ours)', title: 'Keep both sides, theirs first' },
];

interface SidePreviewState {
  /** Whether this index stage exists at all (false = deleted on this side). */
  present: boolean;
  binary?: boolean;
  truncated?: boolean;
}

function sidePreview(
  label: string,
  value: string | null,
  state: SidePreviewState = { present: true },
): ReactNode {
  let body: ReactNode;
  if (value !== null) {
    body = <pre className="conflict-side-text">{value}</pre>;
  } else if (!state.present) {
    body = <span className="conflict-side-missing">deleted on this side</span>;
  } else if (state.binary) {
    body = <span className="conflict-side-missing">Binary file — preview unavailable</span>;
  } else if (state.truncated) {
    body = <span className="conflict-side-missing">File exceeds 2 MiB — preview unavailable</span>;
  } else {
    body = <span className="conflict-side-missing">preview unavailable</span>;
  }
  return (
    <div className="conflict-side">
      <span className="conflict-side-label">{label}</span>
      {body}
    </div>
  );
}

export function ConflictResolverModal({
  repoPath,
  files,
  initialPath,
  onClose,
  onResolved,
  onError,
}: ConflictResolverModalProps) {
  const [activePath, setActivePath] = useState(initialPath ?? files[0] ?? '');
  const [content, setContent] = useState<ConflictFileContent | null>(null);
  const [parsed, setParsed] = useState<ParsedConflict>(EMPTY_PARSED);
  const [choices, setChoices] = useState<(ResolutionChoice | null)[]>([]);
  const [contents, setContents] = useState<(string | null)[]>([]);
  const [summaryChoice, setSummaryChoice] = useState<'ours' | 'theirs' | 'delete' | null>(null);
  const [finalOverride, setFinalOverride] = useState<string | null>(null);
  const [resolvedFiles, setResolvedFiles] = useState<Set<string>>(() => new Set());
  const [loading, setLoading] = useState(true);
  const [resolving, setResolving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [confirmUnresolved, setConfirmUnresolved] = useState(false);

  const requestClose = useCallback(() => {
    if (dirty && !confirmClose) setConfirmClose(true);
    else onClose();
  }, [dirty, confirmClose, onClose]);

  // Escape must reach the dialog before the app-wide shortcut handler. The
  // capture-phase listener and stopImmediatePropagation guarantee that.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (confirmUnresolved) setConfirmUnresolved(false);
      else if (confirmClose) setConfirmClose(false);
      else requestClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [confirmClose, confirmUnresolved, requestClose]);

  useEffect(() => {
    if (!activePath) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setContent(null);
    setParsed(EMPTY_PARSED);
    setChoices([]);
    setContents([]);
    setSummaryChoice(null);
    setFinalOverride(null);
    setDirty(false);
    api
      .getConflictFile(repoPath, activePath)
      .then((file) => {
        if (cancelled) return;
        setContent(file);
        const next = file.workingTree ? parseConflicts(file.workingTree) : EMPTY_PARSED;
        setParsed(next);
        setChoices(next.hunks.map(() => null));
        setContents(next.hunks.map(() => null));
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(messageOf(err));
        onError(messageOf(err), detailOf(err));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [repoPath, activePath, onError]);

  // Modify/delete (and delete/modify), binary and oversized files always use
  // the side-by-side summary: a side is absent, so hunk editing is misleading.
  const isSummary = !!content && (
    content.isBinary ||
    content.truncated ||
    !content.workingTree ||
    parsed.hunks.length === 0 ||
    content.conflictKind === 'modify_delete' ||
    content.conflictKind === 'delete_modify'
  );
  const total = isSummary ? (content ? 1 : 0) : parsed.hunks.length;
  const resolvedCount = isSummary
    ? (summaryChoice ? 1 : 0)
    // An empty hunk side (e.g. ours deleted the lines) is still resolved.
    : contents.filter((value) => value !== null).length;
  const rendered = useMemo(
    () => finalOverride ?? renderResolved(parsed, contents.map((value) => value ?? undefined)),
    [finalOverride, parsed, contents],
  );
  const allDone = files.length > 0 && files.every((path) => resolvedFiles.has(path));

  const setHunk = (index: number, choice: ResolutionChoice, manual?: string) => {
    const hunk: ConflictHunk | undefined = parsed.hunks[index];
    if (!hunk) return;
    const value = hunkContent(hunk, choice, manual ?? contents[index] ?? '');
    setChoices((previous) => {
      const next = [...previous];
      next[index] = choice;
      return next;
    });
    setContents((previous) => {
      const next = [...previous];
      next[index] = value;
      return next;
    });
    setFinalOverride(null);
    setDirty(true);
  };

  const submit = useCallback(async (force = false) => {
    if (!content || resolving || !activePath) return;
    let resolution: ConflictResolution;
    if (isSummary) {
      if (!summaryChoice) {
        setError('Choose Keep Ours, Keep Theirs or Delete File first.');
        return;
      }
      resolution = summaryChoice === 'delete' ? { mode: 'delete' } : { mode: summaryChoice };
    } else {
      const finalText = finalOverride ?? rendered;
      // A direct edit of the result replaces the per-hunk slots entirely:
      // judge the exact text the user typed, not the untouched hunk array.
      const unresolved = finalOverride !== null
        ? UNRESOLVED_MARKER.test(finalOverride)
        : !isFullyResolved(finalText, contents.map((value) => value ?? undefined));
      if (!force && unresolved) {
        setConfirmUnresolved(true);
        return;
      }
      resolution = { mode: 'content', content: finalText };
    }
    setResolving(true);
    setError(null);
    try {
      await api.resolveConflictFile(repoPath, activePath, resolution);
      const nextResolved = new Set(resolvedFiles).add(activePath);
      setResolvedFiles(nextResolved);
      onResolved(activePath);
      setConfirmUnresolved(false);
      // The just-resolved file has no pending edits; closing the "all done"
      // screen must not ask to discard this file's already-staged choices.
      setDirty(false);
      const next = files.find((path) => path !== activePath && !nextResolved.has(path));
      if (next) setActivePath(next);
      else setActivePath(''); // reveal the "all resolved" continuation hint
    } catch (err: unknown) {
      const message = messageOf(err);
      setError(message);
      onError(message, detailOf(err));
    } finally {
      setResolving(false);
    }
  }, [
    content,
    resolving,
    activePath,
    isSummary,
    summaryChoice,
    finalOverride,
    rendered,
    contents,
    repoPath,
    resolvedFiles,
    onResolved,
    onError,
    files,
  ]);

  const switchFile = (path: string) => {
    if (path === activePath) return;
    if (dirty) {
      // A pending edit would be lost; ask before switching the file rail.
      if (!window.confirm('Discard unsaved conflict edits and switch files?')) return;
      setDirty(false);
    }
    setActivePath(path);
  };

  const onBackdrop = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) requestClose();
  };

  return (
    <div className="modal-overlay" onMouseDown={onBackdrop}>
      <div
        className="conflict-resolver"
        role="dialog"
        aria-modal="true"
        aria-labelledby="conflict-resolver-title"
      >
        <div className="conflict-resolver-header">
          <div>
            <h2 id="conflict-resolver-title" className="modal-title">Resolve conflicts</h2>
            <span className="conflict-counter">
              {resolvedCount} of {total} resolved
              {files.length > 1 ? ` · ${files.length - resolvedFiles.size} file(s) left` : ''}
            </span>
          </div>
          {!isSummary && !allDone && (
            <div className="conflict-resolver-bulk">
              <button
                type="button"
                className="btn btn--small"
                disabled={!content || resolving}
                onClick={() => {
                  const values = acceptAll(parsed, 'ours');
                  setChoices(parsed.hunks.map(() => 'ours'));
                  setContents(values);
                  setFinalOverride(null);
                  setDirty(true);
                }}
              >
                Accept All Ours
              </button>
              <button
                type="button"
                className="btn btn--small"
                disabled={!content || resolving}
                onClick={() => {
                  const values = acceptAll(parsed, 'theirs');
                  setChoices(parsed.hunks.map(() => 'theirs'));
                  setContents(values);
                  setFinalOverride(null);
                  setDirty(true);
                }}
              >
                Accept All Theirs
              </button>
            </div>
          )}
          <button type="button" className="btn btn--ghost btn--small" onClick={requestClose}>
            Close
          </button>
        </div>

        {error && <p className="modal-error" role="alert">{error}</p>}

        <div className="conflict-resolver-body">
          <nav className="conflict-file-rail" aria-label="Conflicted files">
            {files.length === 0 && <span className="conflict-empty">No conflicted files.</span>}
            {files.map((path) => (
              <button
                type="button"
                key={path}
                className={`conflict-file-item${path === activePath ? ' is-active' : ''}${resolvedFiles.has(path) ? ' is-resolved' : ''}`}
                aria-current={path === activePath ? 'true' : undefined}
                disabled={resolvedFiles.has(path)}
                title={resolvedFiles.has(path) ? 'Resolved and staged' : path}
                onClick={() => switchFile(path)}
              >
                <span
                  className={`conflict-file-badge ${resolvedFiles.has(path) ? 'is-resolved' : 'is-unresolved'}`}
                  aria-label={resolvedFiles.has(path) ? 'Resolved' : 'Unresolved'}
                >
                  {resolvedFiles.has(path) ? '✓' : '!'}
                </span>
                <span className="conflict-file-name" title={path}>{path}</span>
              </button>
            ))}
          </nav>

          <div className="conflict-main">
            {allDone ? (
              <div className="conflict-done" role="status">
                <h3>All conflicts resolved</h3>
                <p>
                  The conflicted files are staged. Click <strong>Continue</strong> on the operation
                  banner to finish the merge, rebase, cherry-pick or stash operation.
                </p>
                <button type="button" className="btn btn--primary" onClick={onClose}>Done</button>
              </div>
            ) : !activePath ? (
              <div className="conflict-empty">Select a conflicted file to begin.</div>
            ) : loading ? (
              <div className="conflict-empty" role="status" aria-live="polite">Loading conflict…</div>
            ) : !content ? (
              <div className="conflict-empty">This file could not be loaded.</div>
            ) : isSummary ? (
              <div className="conflict-summary">
                <h3>
                  {content.conflictKind === 'binary'
                    ? 'Binary file conflict'
                    : content.conflictKind === 'add_add'
                      ? 'Both sides added this file'
                      : 'File modified on one side, deleted on the other'}
                </h3>
                {content.truncated && (
                  <p className="conflict-notice">
                    This file is larger than 2 MiB, so inline text editing is disabled.
                  </p>
                )}
                <div className="conflict-sides">
                  {sidePreview(content.oursLabel + ' (ours)', content.ours, {
                    present: content.hasOurs, binary: content.isBinary, truncated: content.truncated,
                  })}
                  {sidePreview('base', content.base, {
                    present: content.hasBase, binary: content.isBinary, truncated: content.truncated,
                  })}
                  {sidePreview(content.theirsLabel + ' (theirs)', content.theirs, {
                    present: content.hasTheirs, binary: content.isBinary, truncated: content.truncated,
                  })}
                </div>
                <div className="conflict-summary-actions">
                  <button
                    type="button"
                    className={`btn ${summaryChoice === 'ours' ? 'btn--primary' : ''}`}
                    disabled={!content.hasOurs || resolving}
                    aria-pressed={summaryChoice === 'ours'}
                    onClick={() => { setSummaryChoice('ours'); setDirty(true); }}
                  >
                    Keep Ours
                  </button>
                  <button
                    type="button"
                    className={`btn ${summaryChoice === 'theirs' ? 'btn--primary' : ''}`}
                    disabled={!content.hasTheirs || resolving}
                    aria-pressed={summaryChoice === 'theirs'}
                    onClick={() => { setSummaryChoice('theirs'); setDirty(true); }}
                  >
                    Keep Theirs
                  </button>
                  <button
                    type="button"
                    className={`btn btn--danger ${summaryChoice === 'delete' ? 'is-selected' : ''}`}
                    aria-pressed={summaryChoice === 'delete'}
                    disabled={resolving}
                    onClick={() => { setSummaryChoice('delete'); setDirty(true); }}
                  >
                    Delete File
                  </button>
                </div>
              </div>
            ) : (
              <>
                <div className="conflict-hunks">
                  {parsed.hunks.map((hunk) => (
                    <section className="conflict-hunk" key={hunk.index} aria-label={`Conflict ${hunk.index + 1}`}>
                      <div className="conflict-hunk-head">
                        <strong>Conflict {hunk.index + 1} of {parsed.hunks.length}</strong>
                        {contents[hunk.index] !== null && (
                          <span className="conflict-hunk-state">resolved</span>
                        )}
                      </div>
                      <div className="conflict-sides">
                        {sidePreview(hunk.oursLabel ?? content.oursLabel, hunk.ours)}
                        {hunk.base !== null && sidePreview(hunk.baseLabel ?? 'base', hunk.base)}
                        {sidePreview(hunk.theirsLabel ?? content.theirsLabel, hunk.theirs)}
                      </div>
                      <div className="conflict-hunk-actions">
                        {SIDE_ACTIONS.map((action) => (
                          <button
                            type="button"
                            key={action.choice}
                            className={`btn btn--small${choices[hunk.index] === action.choice ? ' btn--primary' : ''}`}
                            title={action.title}
                            aria-pressed={choices[hunk.index] === action.choice}
                            onClick={() => setHunk(hunk.index, action.choice)}
                          >
                            {action.label}
                          </button>
                        ))}
                        <button
                          type="button"
                          className="btn btn--small btn--ghost"
                          aria-pressed={choices[hunk.index] === 'manual'}
                          onClick={() => setHunk(hunk.index, 'manual', contents[hunk.index] ?? hunk.ours)}
                        >
                          Edit Manually
                        </button>
                      </div>
                      {choices[hunk.index] === 'manual' && (
                        <label className="conflict-manual">
                          <span>Manual resolution for conflict {hunk.index + 1}</span>
                          <textarea
                            value={contents[hunk.index] ?? ''}
                            spellCheck={false}
                            onChange={(event) => setHunk(hunk.index, 'manual', event.target.value)}
                          />
                        </label>
                      )}
                    </section>
                  ))}
                </div>
                <label className="conflict-result">
                  <span>Resolved result (editable)</span>
                  <textarea
                    value={rendered}
                    spellCheck={false}
                    onChange={(event) => {
                      setFinalOverride(event.target.value);
                      setDirty(true);
                    }}
                  />
                </label>
              </>
            )}
          </div>
        </div>

        <div className="conflict-resolver-footer">
          <span className="conflict-file-path" title={activePath}>{activePath}</span>
          <button type="button" className="btn" onClick={requestClose} disabled={resolving}>
            Cancel
          </button>
          <button
            type="button"
            className="btn btn--primary"
            onClick={() => void submit()}
            disabled={!content || resolving || allDone || !activePath}
          >
            {resolving ? 'Staging…' : 'Mark Resolved & Stage'}
          </button>
        </div>
      </div>

      {confirmClose && (
        <div className="modal-overlay" style={{ zIndex: 2100 }} onMouseDown={(event) => {
          if (event.target === event.currentTarget) setConfirmClose(false);
        }}>
          <div className="modal-card" role="alertdialog" aria-modal="true" aria-labelledby="conflict-close-title">
            <h2 id="conflict-close-title" className="modal-title">Discard unsaved edits?</h2>
            <p className="modal-message">
              This file has conflict choices or text edits that have not been staged.
            </p>
            <div className="modal-actions">
              <button type="button" className="btn" autoFocus onClick={() => setConfirmClose(false)}>
                Keep editing
              </button>
              <button type="button" className="btn btn--danger" onClick={onClose}>
                Discard & close
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmUnresolved && (
        <div className="modal-overlay" style={{ zIndex: 2100 }} onMouseDown={(event) => {
          if (event.target === event.currentTarget) setConfirmUnresolved(false);
        }}>
          <div className="modal-card" role="alertdialog" aria-modal="true" aria-labelledby="conflict-unresolved-title">
            <h2 id="conflict-unresolved-title" className="modal-title">Conflicts remain unresolved</h2>
            <p className="modal-message">
              Conflict markers are still present in the result. Staging now will keep them in the
              file. Resolve every hunk first unless this is intentional.
            </p>
            <div className="modal-actions">
              <button type="button" className="btn" autoFocus onClick={() => setConfirmUnresolved(false)}>
                Keep editing
              </button>
              <button
                type="button"
                className="btn btn--danger"
                onClick={() => {
                  setConfirmUnresolved(false);
                  // Explicit confirmation: bypass the unresolved guard once.
                  void submit(true);
                }}
              >
                Stage anyway
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

export default ConflictResolverModal;
