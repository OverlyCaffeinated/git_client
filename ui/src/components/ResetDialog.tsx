import { useState, type MouseEvent as ReactMouseEvent } from 'react';
import type { ResetMode } from '../types';

export interface ResetDialogProps {
  open: boolean;
  hash: string;
  onConfirm(mode: ResetMode): void;
  onCancel(): void;
}

const MODES: { value: ResetMode; label: string; description: string }[] = [
  { value: 'soft', label: 'Soft', description: 'Move HEAD only — keep every change staged.' },
  {
    value: 'mixed',
    label: 'Mixed',
    description: 'Move HEAD and the index — keep changes unstaged (default).',
  },
  {
    value: 'hard',
    label: 'Hard',
    description: 'Discard all staged and unstaged tracked changes.',
  },
];

/** Confirmation for `git reset --soft|--mixed|--hard <commit>` (GIT-74). */
export function ResetDialog({ open, hash, onConfirm, onCancel }: ResetDialogProps) {
  const [mode, setMode] = useState<ResetMode>('mixed');

  if (!open) return null;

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
        aria-labelledby="reset-dialog-title"
      >
        <h2 id="reset-dialog-title" className="modal-title">Reset current branch here</h2>
        <div className="modal-message">
          <p>
            Move the current branch HEAD to <strong>{hash.slice(0, 8)}</strong>.
          </p>
          <div className="reset-modes" role="radiogroup" aria-label="Reset mode">
            {MODES.map((option) => (
              <label
                key={option.value}
                className={`reset-mode${mode === option.value ? ' reset-mode--active' : ''}`}
              >
                <input
                  type="radio"
                  name="reset-mode"
                  value={option.value}
                  checked={mode === option.value}
                  onChange={() => setMode(option.value)}
                />
                <span className="reset-mode-label">{option.label}</span>
                <span className="reset-mode-description">{option.description}</span>
              </label>
            ))}
          </div>
          {mode === 'hard' && (
            <p className="reset-warning">
              <strong>Danger:</strong> Hard reset permanently discards all staged and unstaged
              changes to tracked files. Untracked files are left alone. This cannot be undone.
            </p>
          )}
        </div>
        <div className="modal-actions">
          <button type="button" className="btn" autoFocus onClick={onCancel}>Cancel</button>
          <button
            type="button"
            className={`btn ${mode === 'hard' ? 'btn--danger' : 'btn--primary'}`}
            onClick={() => onConfirm(mode)}
          >
            Reset ({mode})
          </button>
        </div>
      </div>
    </div>
  );
}

export default ResetDialog;
