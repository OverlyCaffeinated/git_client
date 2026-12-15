import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';

export interface StashDialogProps {
  open: boolean;
  onConfirm(message: string | null, includeUntracked: boolean): void;
  onCancel(): void;
}

/** Small in-app dialog for creating a named stash from the Changes panel. */
export function StashDialog({ open, onConfirm, onCancel }: StashDialogProps) {
  const [message, setMessage] = useState('');
  const [includeUntracked, setIncludeUntracked] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
  }, [open]);

  if (!open) return null;

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const trimmed = message.trim();
    onConfirm(trimmed || null, includeUntracked);
  };

  // Escape is handled globally (via useShortcuts -> App's onEscape) so it
  // works even when focus is on static text / document.body. A backdrop click
  // still means "cancel".
  const handleBackdropClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) onCancel();
  };

  return (
    <div className="modal-overlay" onClick={handleBackdropClick}>
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="stash-dialog-title"
      >
        <h2 id="stash-dialog-title" className="modal-title">Stash changes</h2>
        <form onSubmit={handleSubmit}>
          <div className="modal-field">
            <label htmlFor="stash-message">Message (optional)</label>
            <input
              id="stash-message"
              ref={inputRef}
              type="text"
              value={message}
              onChange={(event) => setMessage(event.target.value)}
              placeholder="Work in progress"
              autoComplete="off"
            />
          </div>
          <label className="modal-check">
            <input
              type="checkbox"
              checked={includeUntracked}
              onChange={(event) => setIncludeUntracked(event.target.checked)}
            />
            Include untracked files
          </label>
          <div className="modal-actions">
            <button type="button" className="btn" onClick={onCancel}>Cancel</button>
            <button type="submit" className="btn btn--primary">Create stash</button>
          </div>
        </form>
      </div>
    </div>
  );
}

export default StashDialog;
