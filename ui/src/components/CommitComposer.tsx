import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent } from 'react';
import { getCommitDetail } from '../api';
import type { CommitSummary } from '../types';

export interface CommitComposerProps {
  stagedCount: number;
  /**
   * The UI has no reliable Git identity signal (RepoSnapshot does not expose
   * one), so this defaults to true and the backend's missingIdentity error is
   * authoritative. Pass false only when a caller does have a negative signal.
   */
  identityOk?: boolean;
  /** Merge conflicts must be resolved before committing. */
  hasConflicts?: boolean;
  /**
   * Working-tree status is still loading: block submission and explain why,
   * but keep the text inputs editable so typing is never interrupted by a
   * background refresh.
   */
  statusLoading?: boolean;
  /**
   * In-flight commit state, owned by the parent so it stays accurate across
   * tab remounts. Single source of truth for the submitting UI.
   */
  submitting?: boolean;
  /** An unborn HEAD has no commit to amend (GIT-71). */
  headUnborn?: boolean;
  /** Whether the current branch tracks an upstream (GIT-71). */
  hasUpstream?: boolean;
  /** Commits ahead of upstream; 0 with an upstream means HEAD was pushed. */
  ahead?: number;
  /** Repo/HEAD identity for the on-demand commit-detail lookup (GIT-71). */
  repoPath?: string | null;
  headHash?: string | null;
  /** HEAD's message when the current history window already contains it. */
  headCommit?: CommitSummary | null;
  /** Resolves true only when the commit (or amend) actually succeeded. */
  onCommit(summary: string, description: string, amend: boolean): Promise<boolean>;
}

const WARN_AT = 50;
const LIMIT = 72;
const PUSHED_WARNING =
  'The last commit has already been pushed to upstream. Amending will rewrite history and require a force push.';

const styles: Record<string, CSSProperties> = {
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: 10,
    padding: 14,
    borderTop: '1px solid var(--border, #e5e7eb)',
    color: 'var(--text, #1f2937)',
    fontSize: 13,
  },
  headingRow: {
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 8,
  },
  heading: {
    margin: 0,
    fontSize: 15,
    fontWeight: 650,
  },
  hintText: {
    color: 'var(--muted, #6b7280)',
    fontSize: 11,
  },
  label: {
    display: 'block',
    fontSize: 11,
    fontWeight: 600,
    color: 'var(--muted, #6b7280)',
    marginBottom: 4,
  },
  input: {
    width: '100%',
    boxSizing: 'border-box',
    padding: '8px 10px',
    borderRadius: 7,
    border: '1px solid var(--border, #d1d5db)',
    background: 'var(--input-bg, transparent)',
    color: 'var(--text, #1f2937)',
    font: 'inherit',
    outline: 'none',
  },
  textarea: {
    width: '100%',
    boxSizing: 'border-box',
    minHeight: 66,
    resize: 'vertical',
    padding: '8px 10px',
    borderRadius: 7,
    border: '1px solid var(--border, #d1d5db)',
    background: 'var(--input-bg, transparent)',
    color: 'var(--text, #1f2937)',
    font: 'inherit',
    outline: 'none',
  },
  counterRow: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    minHeight: 14,
  },
  counter: {
    fontSize: 11,
    fontVariantNumeric: 'tabular-nums',
  },
  guidance: {
    display: 'flex',
    flexDirection: 'column',
    gap: 3,
    padding: '8px 10px',
    borderRadius: 7,
    background: 'rgba(217,119,6,0.10)',
    border: '1px solid rgba(217,119,6,0.35)',
    color: 'var(--warn-text, #b45309)',
    fontSize: 11.5,
    lineHeight: 1.45,
  },
  guidanceItem: {
    display: 'flex',
    gap: 6,
  },
  checkboxRow: {
    display: 'flex',
    alignItems: 'center',
    gap: 7,
    fontSize: 12,
    fontWeight: 600,
    cursor: 'pointer',
  },
  checkbox: {
    accentColor: 'var(--accent-strong, #2f7fd4)',
    margin: 0,
  },
  pushedWarning: {
    padding: '9px 11px',
    borderRadius: 7,
    background: 'rgba(217,119,6,0.14)',
    border: '1px solid rgba(217,119,6,0.55)',
    color: 'var(--warn-text, #b45309)',
    fontSize: 12,
    fontWeight: 600,
    lineHeight: 1.5,
  },
  button: {
    alignSelf: 'flex-end',
    padding: '8px 16px',
    borderRadius: 7,
    border: 0,
    background: 'var(--accent-strong, #2f7fd4)',
    color: '#fff',
    fontWeight: 650,
    fontSize: 13,
    cursor: 'pointer',
  },
  buttonDisabled: {
    background: 'var(--button-disabled, #334155)',
    /* Keep white label text readable; the global button:disabled opacity
       would otherwise push it below the WCAG contrast threshold. */
    opacity: 1,
    cursor: 'not-allowed',
  },
};

export function CommitComposer({
  stagedCount,
  identityOk = true,
  hasConflicts = false,
  statusLoading = false,
  submitting = false,
  headUnborn = false,
  hasUpstream = false,
  ahead = 0,
  repoPath = null,
  headHash = null,
  headCommit = null,
  onCommit,
}: CommitComposerProps) {
  const [summary, setSummary] = useState('');
  const [description, setDescription] = useState('');
  const [amend, setAmend] = useState(false);
  // The draft typed before amend mode was enabled is restored when the user
  // toggles back off, so pre-filling HEAD's message never destroys their work.
  const draftBeforeAmend = useRef<{ summary: string; description: string } | null>(null);
  // Invalidates an off-page getCommitDetail response after a toggle/reset.
  const headRequestRef = useRef(0);
  // Ref guards against two submissions in the same tick, before the parent's
  // submitting state has been rendered.
  const submittingRef = useRef(false);

  // Amend mode belongs to one specific HEAD. A branch checkout, an external
  // commit/pull, or an unborn/born HEAD transition can change HEAD while this
  // component stays mounted on the same repo: leaving `amend` on would risk
  // overwriting the new HEAD with the previous commit's pre-filled message,
  // and on an unborn HEAD it would disable the checkbox and deadlock commits.
  useEffect(() => {
    headRequestRef.current += 1;
    if (amend) {
      const draft = draftBeforeAmend.current;
      setSummary(draft?.summary ?? '');
      setDescription(draft?.description ?? '');
    }
    setAmend(false);
    draftBeforeAmend.current = null;
  }, [repoPath, headHash, headUnborn]);

  const trimmedSummary = summary.trim();
  const canCommit =
    trimmedSummary.length > 0 &&
    (amend || stagedCount > 0) &&
    identityOk &&
    !hasConflicts &&
    !statusLoading &&
    !submitting &&
    !(amend && headUnborn);

  const guidance: string[] = [];
  if (statusLoading) guidance.push('Loading working-tree status…');
  if (hasConflicts) guidance.push('Resolve all merge conflicts before committing.');
  if (submitting) guidance.push('A commit is already in progress. Please wait.');
  if (!identityOk) guidance.push('Configure git user.name and user.email to enable committing.');
  if (!amend && stagedCount === 0) guidance.push('Stage at least one file before committing.');
  if (trimmedSummary.length === 0) guidance.push('Enter a short commit summary.');

  const counterColor =
    summary.length > LIMIT ? '#dc2626' : summary.length > WARN_AT ? '#d97706' : 'var(--muted, #6b7280)';

  /** Fill only the fields the user left blank with HEAD's subject and body. */
  const applyHeadMessage = (commit: CommitSummary | null) => {
    if (!commit) return;
    setSummary((current) => (current.trim().length > 0 ? current : commit.subject));
    setDescription((current) => (current.trim().length > 0 ? current : (commit.body ?? '')));
  };

  const toggleAmend = () => {
    if (headUnborn || submitting) return;
    headRequestRef.current += 1;
    if (amend) {
      setAmend(false);
      const draft = draftBeforeAmend.current;
      if (draft) {
        setSummary(draft.summary);
        setDescription(draft.description);
      }
      draftBeforeAmend.current = null;
      return;
    }

    draftBeforeAmend.current = { summary, description };
    setAmend(true);
    if (headCommit) {
      applyHeadMessage(headCommit);
    } else if (repoPath && headHash) {
      // HEAD may be outside the loaded page (or the snapshot may be stale):
      // ask the backend for the exact commit instead of guessing (GIT-71).
      const request = headRequestRef.current;
      void getCommitDetail(repoPath, headHash)
        .then((detail) => {
          if (headRequestRef.current === request) applyHeadMessage(detail);
        })
        .catch(() => {
          // Keep whatever the user typed; a failed lookup must not block them.
        });
    }
  };

  const submit = async () => {
    if (!canCommit || submittingRef.current) return;
    submittingRef.current = true;
    try {
      // Keep the typed message until the commit is confirmed; a failed commit
      // (hook, identity, conflict, ...) must not discard the user's work.
      const succeeded = await onCommit(trimmedSummary, description.trim(), amend);
      if (succeeded) {
        headRequestRef.current += 1;
        draftBeforeAmend.current = null;
        setAmend(false);
        setSummary('');
        setDescription('');
      }
    } catch {
      // onCommit reports errors through its own toast; preserve the message so
      // the user can retry.
    } finally {
      submittingRef.current = false;
    }
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    // Ctrl/Cmd+Enter submits while focus is anywhere inside the composer.
    // stopPropagation keeps the global shortcut from firing a second commit.
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      event.stopPropagation();
      submit();
    }
  };

  return (
    <div style={styles.root} onKeyDown={handleKeyDown}>
      <div style={styles.headingRow}>
        <h2 style={styles.heading}>Commit</h2>
        <span style={styles.hintText}>Ctrl/Cmd + Enter to commit</span>
      </div>

      <label style={styles.checkboxRow} title={headUnborn ? 'Cannot amend when there are no commits yet.' : 'Rewrite the last commit instead of creating a new one'}>
        <input
          type="checkbox"
          style={styles.checkbox}
          checked={amend}
          disabled={headUnborn || submitting}
          onChange={toggleAmend}
        />
        Amend last commit
      </label>

      {amend && hasUpstream && ahead === 0 && (
        <div style={styles.pushedWarning} role="alert">
          {PUSHED_WARNING}
        </div>
      )}

      <div>
        <label style={styles.label} htmlFor="commit-summary">
          Summary <span aria-hidden="true">*</span>
        </label>
        <input
          id="commit-summary"
          style={styles.input}
          type="text"
          value={summary}
          placeholder="Short description of the change"
          maxLength={200}
          disabled={submitting}
          onChange={(event) => setSummary(event.target.value)}
          aria-required="true"
        />
        <div style={styles.counterRow}>
          <span style={{ ...styles.counter, color: counterColor }} aria-live="polite">
            {summary.length}/{LIMIT}
            {summary.length > LIMIT ? ' — considered too long' : ''}
          </span>
          <span style={styles.hintText}>Keep it under {LIMIT} characters</span>
        </div>
      </div>

      <div>
        <label style={styles.label} htmlFor="commit-description">
          Description <span style={{ fontWeight: 400 }}>(optional)</span>
        </label>
        <textarea
          id="commit-description"
          style={styles.textarea}
          value={description}
          placeholder="Add more detail about this change…"
          disabled={submitting}
          onChange={(event) => setDescription(event.target.value)}
        />
      </div>

      {!canCommit && guidance.length > 0 && (
        <div style={styles.guidance} role="status">
          {guidance.map((item) => (
            <div key={item} style={styles.guidanceItem}>
              <span aria-hidden="true">•</span>
              <span>{item}</span>
            </div>
          ))}
        </div>
      )}

      <button
        type="button"
        style={{ ...styles.button, ...(canCommit ? {} : styles.buttonDisabled) }}
        disabled={!canCommit}
        onClick={submit}
        title={canCommit ? (amend ? 'Amend last commit' : 'Create commit') : guidance.join(' ')}
        aria-busy={submitting}
      >
        {submitting
          ? amend
            ? 'Amending…'
            : 'Committing…'
          : amend
            ? 'Amend commit'
            : `Commit (${stagedCount} staged)`}
      </button>
    </div>
  );
}

export default CommitComposer;
