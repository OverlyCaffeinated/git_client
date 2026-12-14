import { useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent } from 'react';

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
  /** Resolves true only when the commit actually succeeded. */
  onCommit(summary: string, description: string): Promise<boolean>;
}

const WARN_AT = 50;
const LIMIT = 72;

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
  onCommit,
}: CommitComposerProps) {
  const [summary, setSummary] = useState('');
  const [description, setDescription] = useState('');
  // Ref guards against two submissions in the same tick, before the parent's
  // submitting state has been rendered.
  const submittingRef = useRef(false);

  const trimmedSummary = summary.trim();
  const canCommit =
    trimmedSummary.length > 0 &&
    stagedCount > 0 &&
    identityOk &&
    !hasConflicts &&
    !statusLoading &&
    !submitting;

  const guidance: string[] = [];
  if (statusLoading) guidance.push('Loading working-tree status…');
  if (hasConflicts) guidance.push('Resolve all merge conflicts before committing.');
  if (submitting) guidance.push('A commit is already in progress. Please wait.');
  if (!identityOk) guidance.push('Configure git user.name and user.email to enable committing.');
  if (stagedCount === 0) guidance.push('Stage at least one file before committing.');
  if (trimmedSummary.length === 0) guidance.push('Enter a short commit summary.');

  const counterColor =
    summary.length > LIMIT ? '#dc2626' : summary.length > WARN_AT ? '#d97706' : 'var(--muted, #6b7280)';

  const submit = async () => {
    if (!canCommit || submittingRef.current) return;
    submittingRef.current = true;
    try {
      // Keep the typed message until the commit is confirmed; a failed commit
      // (hook, identity, conflict, ...) must not discard the user's work.
      const succeeded = await onCommit(trimmedSummary, description.trim());
      if (succeeded) {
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
        title={canCommit ? 'Create commit' : guidance.join(' ')}
        aria-busy={submitting}
      >
        {submitting ? 'Committing…' : `Commit (${stagedCount} staged)`}
      </button>
    </div>
  );
}

export default CommitComposer;
