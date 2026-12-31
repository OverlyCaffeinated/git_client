import { useEffect, useRef, useState } from 'react';
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent } from 'react';
import { getCommitDetail, setRepoIdentity } from '../api';
import type { CommitSummary, RepoCommitConfig } from '../types';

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
  /** GIT-98: effective identity / template / gpgsign for this repository. */
  commitConfig?: RepoCommitConfig | null;
  /** GIT-98: let App reload the config after a successful identity save. */
  onIdentitySaved?: () => void;
  /** Resolves true only when the commit (or amend) actually succeeded. */
  onCommit(summary: string, description: string, amend: boolean): Promise<boolean>;
}

const WARN_AT = 50;
const LIMIT = 72;
const PUSHED_WARNING =
  'The last commit has already been pushed to upstream. Amending will rewrite history and require a force push.';

interface GitErrorLike {
  friendly?: unknown;
  message?: unknown;
  hint?: unknown;
}

/**
 * Tauri rejects `invoke` with a plain serialized `GitError`, not an `Error`
 * instance — without this the backend's real message would be swallowed.
 */
function formatError(reason: unknown): string {
  const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;

  if (reason instanceof Error) return text(reason.message) ?? String(reason);
  if (typeof reason === 'string') return text(reason) ?? 'Could not save the local identity.';
  if (reason && typeof reason === 'object') {
    const err = reason as GitErrorLike;
    const friendly = text(err.friendly);
    if (friendly) return friendly;
    const message = text(err.message);
    const hint = text(err.hint);
    if (message && hint) return `${message} ${hint}`;
    return message ?? hint ?? 'Could not save the local identity.';
  }
  return 'Could not save the local identity.';
}

/** GIT-98: 50-char subject target, 72-char hard wrap for the body. */
export type CounterState = 'ok' | 'warn' | 'over';

export function subjectCounterState(length: number): CounterState {
  if (length > LIMIT) return 'over';
  if (length > WARN_AT) return 'warn';
  return 'ok';
}

/**
 * GIT-98: read a commit.template as plain text. Git strips `#` comment lines
 * itself when a template is used as a commit message file, but this composer
 * submits `-m` strings, so strip them here (otherwise they would be committed)
 * and split the first non-comment line into the subject.
 */
export function parseCommitTemplate(template: string): {
  summary: string;
  description: string;
} {
  const lines = template
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .filter((line) => !/^\s*#/.test(line));
  // Drop leading/trailing blank lines but keep interior blank paragraphs.
  let start = 0;
  let end = lines.length;
  while (start < end && !lines[start].trim()) start += 1;
  while (end > start && !lines[end - 1].trim()) end -= 1;
  const kept = lines.slice(start, end);
  const body = kept.slice(1);
  let bodyStart = 0;
  while (bodyStart < body.length && !body[bodyStart].trim()) bodyStart += 1;
  return {
    summary: kept[0]?.trim() ?? '',
    description: body.slice(bodyStart).join('\n'),
  };
}

/** GIT-98: short identity label shown in the composer footer. */
export function identityLabel(config: RepoCommitConfig | null | undefined): string {
  const name = config?.userName?.trim();
  const email = config?.userEmail?.trim();
  if (!name || !email) return 'Git identity not configured';
  return `Committing as ${name} <${email}>`;
}

export function SubjectCounter({ length }: { length: number }): React.ReactElement {
  const state = subjectCounterState(length);
  const color =
    state === 'over' ? '#dc2626' : state === 'warn' ? '#d97706' : 'var(--muted, #6b7280)';
  return (
    <span
      className="commit-subject-counter"
      data-counter-state={state}
      style={{ ...styles.counter, color }}
      aria-live="polite"
    >
      {length} / {WARN_AT}
      {state === 'over' ? ' — considered too long' : ''}
    </span>
  );
}

export function IdentityPill({
  config,
  onEdit,
}: {
  config: RepoCommitConfig | null | undefined;
  onEdit(): void;
}): React.ReactElement {
  const configured = Boolean(config?.userName?.trim() && config?.userEmail?.trim());
  return (
    <button
      type="button"
      className={`identity-pill${configured ? '' : ' identity-pill--missing'}`}
      onClick={onEdit}
      title="Edit the identity used for the next commit (repository-local config)"
      aria-label={identityLabel(config)}
    >
      <span aria-hidden="true" className="identity-pill-icon">✎</span>
      {identityLabel(config)}
      {config?.gpgSignEnabled && (
        <span className="identity-pill-key" aria-label="GPG signing enabled" title="Commits will be signed (commit.gpgsign=true)">
          🔑
        </span>
      )}
    </button>
  );
}

export interface EditIdentityPopoverProps {
  name: string;
  email: string;
  saving?: boolean;
  error?: string | null;
  onChangeName(name: string): void;
  onChangeEmail(email: string): void;
  onSave(): void;
  onCancel(): void;
}

export function EditIdentityPopover({
  name,
  email,
  saving = false,
  error = null,
  onChangeName,
  onChangeEmail,
  onSave,
  onCancel,
}: EditIdentityPopoverProps): React.ReactElement {
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      if (!saving) onCancel();
      return;
    }
    // This popover sits inside the composer's onKeyDown div. Keep Ctrl/Cmd+Enter
    // here instead of letting it bubble up and commit with the old identity.
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      event.stopPropagation();
    }
  };

  return (
    <div
      className="identity-popover"
      role="dialog"
      aria-label="Edit Local Identity"
      onKeyDown={handleKeyDown}
    >
      <div className="identity-popover-title">Edit Local Identity</div>
      <label className="identity-popover-label">
        Name
        <input
          aria-label="Local Git name"
          value={name}
          disabled={saving}
          onChange={(event) => onChangeName(event.target.value)}
        />
      </label>
      <label className="identity-popover-label">
        Email
        <input
          aria-label="Local Git email"
          value={email}
          disabled={saving}
          onChange={(event) => onChangeEmail(event.target.value)}
        />
      </label>
      {error && <div className="identity-popover-error" role="alert">{error}</div>}
      <div className="identity-popover-actions">
        <button type="button" disabled={saving} onClick={onCancel}>Cancel</button>
        <button
          type="button"
          className="identity-popover-save"
          disabled={saving || !name.trim() || !email.trim()}
          onClick={onSave}
        >
          {saving ? 'Saving…' : 'Save'}
        </button>
      </div>
    </div>
  );
}

const styles: Record<string, CSSProperties> = {
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: 10,
    padding: 14,
    borderTop: '1px solid var(--border, #e5e7eb)',
    color: 'var(--text, #1f2937)',
    fontSize: '1rem',
  },
  headingRow: {
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 8,
  },
  heading: {
    margin: 0,
    fontSize: '1.1538rem',
    fontWeight: 650,
  },
  hintText: {
    color: 'var(--muted, #6b7280)',
    fontSize: '0.8462rem',
  },
  label: {
    display: 'block',
    fontSize: '0.8462rem',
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
    fontSize: '0.8462rem',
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
    fontSize: '0.8846rem',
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
    fontSize: '0.9231rem',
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
    fontSize: '0.9231rem',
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
    fontSize: '1rem',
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
  commitConfig = null,
  onIdentitySaved,
  onCommit,
}: CommitComposerProps) {
  const [summary, setSummary] = useState('');
  const [description, setDescription] = useState('');
  const [amend, setAmend] = useState(false);
  // GIT-98: identity editor + one-time template prefill state.
  const [savedIdentity, setSavedIdentity] = useState<{ name: string; email: string } | null>(null);
  const [identityEditorOpen, setIdentityEditorOpen] = useState(false);
  const [editName, setEditName] = useState('');
  const [editEmail, setEditEmail] = useState('');
  const [identitySaving, setIdentitySaving] = useState(false);
  const [identityError, setIdentityError] = useState<string | null>(null);
  const appliedTemplateRef = useRef<string | null>(null);
  // Invalidates a pending identity save after a repo switch or unmount.
  const identityRequestRef = useRef(0);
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

  // GIT-98: a repo switch without a remount must cancel any in-flight identity
  // save and reset the editor, so another repo's result never surfaces here.
  useEffect(() => {
    identityRequestRef.current += 1;
    setIdentityEditorOpen(false);
    setIdentityError(null);
    setIdentitySaving(false);
  }, [repoPath]);

  // A pending save must not set state after this composer is gone.
  useEffect(
    () => () => {
      identityRequestRef.current += 1;
    },
    [],
  );

  // A saved identity is shown immediately; once App reloads the config the
  // prop becomes authoritative and the local override can be dropped.
  useEffect(() => {
    setSavedIdentity(null);
  }, [repoPath, commitConfig?.userName, commitConfig?.userEmail]);

  const template = commitConfig?.commitTemplate?.trim() ? commitConfig.commitTemplate : null;
  const templateKey = `${repoPath ?? ''}\u0000${template ?? ''}`;
  const parsedTemplate = template ? parseCommitTemplate(template) : null;
  // A template made only of `#` comments parses to an empty message: never
  // auto-prefill it or offer a Load Template button that would do nothing.
  const templateHasContent = Boolean(
    parsedTemplate && (parsedTemplate.summary.trim() || parsedTemplate.description.trim()),
  );
  // Auto-prefill only once per (repo, template), and only while the composer
  // is empty and not amending — never over text the user already typed.
  useEffect(() => {
    if (!template || !templateHasContent || amend || submitting) return;
    if (summary.trim() || description.trim()) return;
    if (appliedTemplateRef.current === templateKey) return;
    appliedTemplateRef.current = templateKey;
    const parsed = parseCommitTemplate(template);
    setSummary(parsed.summary);
    setDescription(parsed.description);
  }, [template, templateKey, templateHasContent, amend, submitting]);

  const loadTemplate = () => {
    if (!template || !templateHasContent || amend) return;
    appliedTemplateRef.current = templateKey;
    const parsed = parseCommitTemplate(template);
    setSummary(parsed.summary);
    setDescription(parsed.description);
  };

  const displayConfig: RepoCommitConfig | null = commitConfig
    ? {
        ...commitConfig,
        userName: savedIdentity?.name ?? commitConfig.userName,
        userEmail: savedIdentity?.email ?? commitConfig.userEmail,
      }
    : savedIdentity
      ? {
          userName: savedIdentity.name,
          userEmail: savedIdentity.email,
          isLocalIdentity: true,
          commitTemplate: null,
          gpgSignEnabled: false,
        }
      : null;

  const openIdentityEditor = () => {
    setEditName(displayConfig?.userName ?? '');
    setEditEmail(displayConfig?.userEmail ?? '');
    setIdentityError(null);
    setIdentityEditorOpen(true);
  };

  const saveIdentity = async () => {
    const name = editName.trim();
    const email = editEmail.trim();
    if (!name || !email) {
      setIdentityError('Enter both a name and an email.');
      return;
    }
    if (!repoPath) {
      setIdentityError('Open a repository before changing its identity.');
      return;
    }
    const request = ++identityRequestRef.current;
    setIdentitySaving(true);
    setIdentityError(null);
    try {
      await setRepoIdentity(repoPath, name, email);
      if (request !== identityRequestRef.current) return;
      setSavedIdentity({ name, email });
      setIdentityEditorOpen(false);
      onIdentitySaved?.();
    } catch (reason) {
      if (request !== identityRequestRef.current) return;
      setIdentityError(formatError(reason));
    } finally {
      if (request === identityRequestRef.current) setIdentitySaving(false);
    }
  };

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

      {/* GIT-98: a template is offered while the composer is empty; it is also
          auto-prefilled once when the config first arrives (see effect above). */}
      {!amend && templateHasContent && !summary && !description && (
        <button
          type="button"
          className="commit-load-template"
          onClick={loadTemplate}
          title="Pre-fill the message from this repository's commit.template (comment lines are stripped)"
        >
          Load Template
        </button>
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
          <SubjectCounter length={summary.length} />
          <span style={styles.hintText}>Subject ≤ {WARN_AT}; wrap the body at {LIMIT}</span>
        </div>
      </div>

      <div>
        <label style={styles.label} htmlFor="commit-description">
          Description <span style={{ fontWeight: 400 }}>(optional)</span>
        </label>
        {/* GIT-98: a subtle 72-column guide sits behind the monospace body. */}
        <div className="commit-body-guide">
          <textarea
            id="commit-description"
            style={{
              ...styles.textarea,
              fontFamily: 'var(--font-mono, ui-monospace, Menlo, monospace)',
              lineHeight: 1.5,
              whiteSpace: 'pre',
              overflowX: 'auto',
            }}
            value={description}
            placeholder="Add more detail about this change…"
            disabled={submitting}
            onChange={(event) => setDescription(event.target.value)}
          />
          <span className="commit-body-guide-line" aria-hidden="true" data-guide-column={LIMIT} />
        </div>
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

      {/* GIT-98: identity footer — clicking the pill edits only local config. */}
      <div className="commit-composer-footer">
        <IdentityPill config={displayConfig} onEdit={openIdentityEditor} />
        {identityEditorOpen && (
          <EditIdentityPopover
            name={editName}
            email={editEmail}
            saving={identitySaving}
            error={identityError}
            onChangeName={setEditName}
            onChangeEmail={setEditEmail}
            onSave={() => void saveIdentity()}
            onCancel={() => setIdentityEditorOpen(false)}
          />
        )}
      </div>
    </div>
  );
}

export default CommitComposer;
