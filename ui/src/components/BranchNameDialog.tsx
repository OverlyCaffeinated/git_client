import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';

export interface BranchNameDialogProps {
  open: boolean;
  onConfirm(name: string): void;
  onCancel(): void;
  /** Pre-fill the field (GIT-76 reuses this dialog to rename a branch). */
  initialName?: string;
  title?: string;
  description?: string;
  confirmLabel?: string;
}

/** Small in-app replacement for `window.prompt` for branch name entry. */
export function BranchNameDialog({
  open,
  onConfirm,
  onCancel,
  initialName = '',
  title = 'New branch',
  description = 'Creates the branch from the currently selected commit and checks it out.',
  confirmLabel = 'Create branch',
}: BranchNameDialogProps) {
  const [name, setName] = useState(initialName);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setName(initialName);
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [open, initialName]);

  if (!open) return null;

  const trimmed = name.trim();

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!trimmed) return;
    onConfirm(trimmed);
  };

  // Escape is handled globally (via useShortcuts -> App's onEscape) so it
  // works even when focus is on static text / document.body.
  const handleBackdropClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) onCancel();
  };

  return (
    <div className="modal-overlay" onClick={handleBackdropClick}>
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-branch-title"
      >
        <h2 id="new-branch-title" className="modal-title">{title}</h2>
        <form onSubmit={handleSubmit}>
          <div className="modal-field">
            <label htmlFor="new-branch-name">Branch name</label>
            <input
              id="new-branch-name"
              ref={inputRef}
              type="text"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="feature/my-change"
              autoComplete="off"
              spellCheck={false}
            />
          </div>
          <p className="modal-message">{description}</p>
          <div className="modal-actions">
            <button type="button" className="btn" onClick={onCancel}>Cancel</button>
            <button type="submit" className="btn btn--primary" disabled={!trimmed || trimmed === initialName}>
              {confirmLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export default BranchNameDialog;
