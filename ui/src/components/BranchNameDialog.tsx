import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';

export interface BranchNameDialogProps {
  open: boolean;
  onConfirm(name: string): void;
  onCancel(): void;
}

/** Small in-app replacement for `window.prompt` when creating a branch. */
export function BranchNameDialog({ open, onConfirm, onCancel }: BranchNameDialogProps) {
  const [name, setName] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [open]);

  if (!open) return null;

  const trimmed = name.trim();

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!trimmed) return;
    onConfirm(trimmed);
  };

  // Keep Escape local to the dialog instead of letting global shortcuts run.
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      onCancel();
    }
  };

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
        onKeyDown={handleKeyDown}
      >
        <h2 id="new-branch-title" className="modal-title">New branch</h2>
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
          <p className="modal-message">
            Creates the branch from the currently selected commit and checks it out.
          </p>
          <div className="modal-actions">
            <button type="button" className="btn" onClick={onCancel}>Cancel</button>
            <button type="submit" className="btn btn--primary" disabled={!trimmed}>
              Create branch
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export default BranchNameDialog;
