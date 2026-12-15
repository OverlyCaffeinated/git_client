import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';

export interface TagDialogProps {
  open: boolean;
  /** Commit the tag will point at (display only; the name is validated on the host). */
  targetHash: string;
  onConfirm(name: string, message: string): void;
  onCancel(): void;
}

/** Lightweight/annotated tag form opened from a Timeline commit's menu (GIT-74). */
export function TagDialog({ open, targetHash, onConfirm, onCancel }: TagDialogProps) {
  const [name, setName] = useState('');
  const [message, setMessage] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [open]);

  if (!open) return null;

  const trimmedName = name.trim();

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!trimmedName) return;
    onConfirm(trimmedName, message);
  };

  // Escape is handled globally (via useShortcuts -> App's onEscape).
  const handleBackdropClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) onCancel();
  };

  return (
    <div className="modal-overlay" onClick={handleBackdropClick}>
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-tag-title"
      >
        <h2 id="new-tag-title" className="modal-title">Create tag</h2>
        <form onSubmit={handleSubmit}>
          <div className="modal-field">
            <label htmlFor="new-tag-name">Tag name</label>
            <input
              id="new-tag-name"
              ref={inputRef}
              type="text"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="v1.0.0"
              autoComplete="off"
              spellCheck={false}
            />
          </div>
          <div className="modal-field">
            <label htmlFor="new-tag-message">Annotation message (optional)</label>
            <input
              id="new-tag-message"
              type="text"
              value={message}
              onChange={(event) => setMessage(event.target.value)}
              placeholder="Leave blank for a lightweight tag"
              autoComplete="off"
            />
          </div>
          <p className="modal-message">
            Tags commit <strong>{targetHash.slice(0, 8)}</strong>. An annotation
            message creates an annotated tag instead of a lightweight one.
          </p>
          <div className="modal-actions">
            <button type="button" className="btn" onClick={onCancel}>Cancel</button>
            <button type="submit" className="btn btn--primary" disabled={!trimmedName}>
              Create tag
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export default TagDialog;
