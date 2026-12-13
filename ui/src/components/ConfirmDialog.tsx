import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react';

export interface ConfirmDialogAction {
  label: string;
  onClick(): void;
}

export interface ConfirmDialogProps {
  open: boolean;
  title: string;
  children: ReactNode;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
  /** Optional third action (e.g. "Delete local only") shown before Confirm. */
  extraAction?: ConfirmDialogAction;
  onConfirm(): void;
  onCancel(): void;
}

/** In-app replacement for `window.confirm`. */
export function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  danger = false,
  extraAction,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  if (!open) return null;

  // Escape is handled globally (via useShortcuts -> App's onEscape) so it
  // works even when focus is on static text / document.body. A backdrop click
  // still means "no" — never a destructive action.
  const handleBackdropClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) onCancel();
  };

  return (
    <div className="modal-overlay" onClick={handleBackdropClick}>
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
      >
        <h2 id="confirm-dialog-title" className="modal-title">{title}</h2>
        <div className="modal-message">{children}</div>
        <div className="modal-actions">
          <button type="button" className="btn" onClick={onCancel} autoFocus>
            {cancelLabel}
          </button>
          {extraAction && (
            <button type="button" className="btn" onClick={extraAction.onClick}>
              {extraAction.label}
            </button>
          )}
          <button
            type="button"
            className={`btn ${danger ? 'btn--danger' : 'btn--primary'}`}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

export default ConfirmDialog;
