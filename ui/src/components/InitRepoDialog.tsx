/**
 * Initialize Repository dialog (GIT-96).
 *
 * Lightweight counterpart to CloneRepoDialog: pick (or type) an existing
 * folder, optionally change the initial branch (default `main`), then open the
 * canonical path returned by the backend. The command seam is injectable.
 */
import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import * as api from '../api';
import { host } from '../host';
import { redactError } from '../redact';
import type { InitRepositoryFn, RepoPath } from '../types';

export interface InitRepoDialogProps {
  open: boolean;
  /** Pre-filled folder; usually an empty subdirectory of the open repository. */
  initialTargetDir?: string;
  /** Injectable command seam; defaults to `api.initRepository`. */
  init?: InitRepositoryFn;
  /** Mirrors the in-flight flag so App can suppress Escape while initializing. */
  onBusyChange?(busy: boolean): void;
  /** Called with the canonical path returned by the backend. */
  onDone(path: RepoPath): void;
  onCancel(): void;
}

export const DEFAULT_INIT_BRANCH = 'main';

export function InitRepoDialog({
  open,
  initialTargetDir = '',
  init = api.initRepository,
  onBusyChange,
  onDone,
  onCancel,
}: InitRepoDialogProps) {
  const [targetDir, setTargetDir] = useState(initialTargetDir);
  const [branch, setBranch] = useState(DEFAULT_INIT_BRANCH);
  const [browsing, setBrowsing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  // Keep the reset tied to `open` alone so changing the prefill while the
  // dialog is open cannot discard the user's edits.
  const initialTargetDirRef = useRef(initialTargetDir);
  initialTargetDirRef.current = initialTargetDir;
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;

  useEffect(() => {
    if (!open) return;
    setTargetDir(initialTargetDirRef.current);
    setBranch(DEFAULT_INIT_BRANCH);
    setBrowsing(false);
    setBusy(false);
    setError('');
    inputRef.current?.focus();
    return () => {
      // Closing/unmounting mid-init must clear App's busy flag.
      onBusyChangeRef.current?.(false);
    };
  }, [open]);

  if (!open) return null;

  const browse = async () => {
    setBrowsing(true);
    setError('');
    try {
      const picked = await host.pickRepoDirectory('Choose folder to initialize');
      if (picked && picked.trim()) setTargetDir(picked.trim());
    } catch (cause) {
      setError(redactError(cause, 'Could not open the folder picker.'));
    } finally {
      setBrowsing(false);
    }
  };

  const canSubmit = !!targetDir.trim() && !busy && !browsing;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    onBusyChange?.(true);
    setError('');
    try {
      const path = await init(targetDir.trim(), branch.trim() || null);
      onDone(path);
    } catch (cause) {
      setError(redactError(cause, 'Could not initialize the repository.'));
      setBusy(false);
    } finally {
      // Success unmounts the dialog (whose cleanup also clears this); clearing
      // here too keeps the flag correct after a failed init as well.
      onBusyChange?.(false);
    }
  };

  const handleBackdropClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget && !busy) onCancel();
  };

  return (
    <div className="modal-overlay" onClick={handleBackdropClick}>
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="init-repo-title"
      >
        <h2 id="init-repo-title" className="modal-title">Initialize repository</h2>
        <form onSubmit={(event) => void submit(event)}>
          <div className="modal-field">
            <label htmlFor="init-target">Folder</label>
            <div className="modal-inline">
              <input
                id="init-target"
                ref={inputRef}
                type="text"
                aria-label="Folder to initialize"
                value={targetDir}
                onChange={(event) => setTargetDir(event.target.value)}
                placeholder="/path/to/new-project"
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
              />
              <button
                className="btn"
                type="button"
                aria-label="Choose folder to initialize"
                disabled={busy || browsing}
                onClick={() => void browse()}
              >
                {browsing ? 'Browsing…' : 'Browse…'}
              </button>
            </div>
            <p className="modal-message">
              The folder must already exist and must not contain a repository.
            </p>
          </div>

          <div className="modal-field">
            <label htmlFor="init-branch">Initial branch (optional)</label>
            <input
              id="init-branch"
              type="text"
              aria-label="Initial branch"
              value={branch}
              onChange={(event) => setBranch(event.target.value)}
              placeholder={DEFAULT_INIT_BRANCH}
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
            />
          </div>

          {error && <p className="modal-error" role="alert">{error}</p>}
          <div className="modal-actions">
            <button type="button" className="btn" disabled={busy} onClick={onCancel}>
              Cancel
            </button>
            <button type="submit" className="btn btn--primary" disabled={!canSubmit}>
              {busy ? 'Initializing repository...' : 'Initialize Repository'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export default InitRepoDialog;
