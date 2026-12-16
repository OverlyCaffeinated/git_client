import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import type { CommitSummary } from '../types';

/** The API seam is injected so the confirmation flow can be tested headlessly. */
export type SquashFn = (
  path: string,
  oldestOid: string,
  message: string,
) => Promise<string>;

/** Prefill the message with each commit's subject, newest first (GIT-85). */
export function buildSquashMessage(commits: CommitSummary[]): string {
  return commits
    .map((commit) => commit.subject.trim())
    .filter((subject) => subject.length > 0)
    .join('\n');
}

/**
 * Run the squash through the injected API and report the outcome. Kept pure so
 * a test can observe that confirming the dialog really invokes `squashCommits`.
 */
export async function submitSquash(
  squash: SquashFn,
  path: string,
  oldestOid: string,
  message: string,
  onDone: (oid: string) => void,
  onError: (message: string, details?: string) => void,
): Promise<void> {
  const trimmed = message.trim();
  if (!trimmed) {
    onError('Enter a commit message before squashing.');
    return;
  }
  try {
    const oid = await squash(path, oldestOid, trimmed);
    onDone(oid);
  } catch (error) {
    const err = error as { message?: string; details?: string };
    onError(err.message ?? String(error), err.details);
  }
}

export interface SquashCommitsDialogProps {
  open: boolean;
  repoPath: string;
  /** Commits to combine, HEAD first and the squash target last. */
  commits: CommitSummary[];
  /** Full OID of the oldest commit (the `squashCommits` target). */
  oldestOid: string;
  /** True when some commits in the range may already be pushed upstream. */
  pushedWarning: boolean;
  /** Injected by App as `api.squashCommits`; a fake in the unit test. */
  squash: SquashFn;
  /** Optional so App can suppress Escape while the API call is in flight. */
  onBusyChange?(busy: boolean): void;
  onDone(oid: string): void;
  onError(message: string, details?: string): void;
  onCancel(): void;
}

/** Lightweight confirmation for a linear `git reset --soft` squash (GIT-85). */
export function SquashCommitsDialog({
  open,
  repoPath,
  commits,
  oldestOid,
  pushedWarning,
  squash,
  onBusyChange,
  onDone,
  onError,
  onCancel,
}: SquashCommitsDialogProps) {
  const [message, setMessage] = useState(() => buildSquashMessage(commits));
  const [busy, setBusy] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!open) return;
    textareaRef.current?.focus();
    textareaRef.current?.select();
  }, [open]);

  if (!open) return null;

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    onBusyChange?.(true);
    try {
      await submitSquash(squash, repoPath, oldestOid, message, onDone, onError);
    } finally {
      setBusy(false);
      onBusyChange?.(false);
    }
  };

  // Escape is handled globally (via useShortcuts -> App's onEscape), which App
  // guards using onBusyChange. Never let a backdrop click race that call.
  const handleBackdropClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (busy || event.target !== event.currentTarget) return;
    onCancel();
  };

  return (
    <div className="modal-overlay" onClick={handleBackdropClick}>
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="squash-commits-title"
      >
        <h2 id="squash-commits-title" className="modal-title">Squash commits</h2>
        <form onSubmit={handleSubmit}>
          <div className="modal-message">
            <p>
              Combine <strong>{commits.length}</strong> commit
              {commits.length === 1 ? '' : 's'} from HEAD down to{' '}
              <strong>{oldestOid.slice(0, 8)}</strong> into a single commit.
            </p>
            <ul>
              {commits.map((commit, index) => (
                <li key={commit.hash}>
                  {index === 0 ? 'HEAD · ' : ''}
                  {commit.shortHash} {commit.subject}
                </li>
              ))}
            </ul>
            {pushedWarning && (
              <p className="squash-warning" role="alert">
                <strong>Note:</strong> some of these commits may already be pushed to upstream.
                Squashing rewrites history — coordinate with anyone using the branch.
              </p>
            )}
          </div>
          <div className="modal-field">
            <label htmlFor="squash-message">Combined commit message</label>
            <textarea
              id="squash-message"
              ref={textareaRef}
              rows={5}
              value={message}
              onChange={(event) => setMessage(event.target.value)}
              spellCheck={false}
            />
          </div>
          <div className="modal-actions">
            <button type="button" className="btn" disabled={busy} onClick={onCancel}>
              Cancel
            </button>
            <button type="submit" className="btn btn--primary" disabled={busy || !message.trim()}>
              {busy ? 'Squashing…' : 'Squash commits'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export default SquashCommitsDialog;
