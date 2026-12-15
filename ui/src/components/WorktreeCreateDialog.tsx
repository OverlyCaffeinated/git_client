import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { host } from '../host';
import type { BranchInfo, CreateWorktreeOptions, WorktreeInfo } from '../types';

export interface WorktreeCreateDialogProps {
  open: boolean;
  branches: BranchInfo[];
  worktrees: WorktreeInfo[];
  onConfirm(opts: CreateWorktreeOptions, openInNewTab: boolean): void;
  onCancel(): void;
}

type Mode = 'new' | 'existing' | 'detached';

/** In-app dialog for `git worktree add` (GIT-77). */
export function WorktreeCreateDialog({
  open,
  branches,
  worktrees,
  onConfirm,
  onCancel,
}: WorktreeCreateDialogProps) {
  const [targetPath, setTargetPath] = useState('');
  const [mode, setMode] = useState<Mode>('new');
  const [branchName, setBranchName] = useState('');
  const [startPoint, setStartPoint] = useState('');
  const [existingBranch, setExistingBranch] = useState('');
  const [openInNewTab, setOpenInNewTab] = useState(true);
  const [browsing, setBrowsing] = useState(false);
  const [error, setError] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  // A branch already checked out in a worktree cannot be checked out again.
  const availableBranches = branches.filter(
    (branch) => !worktrees.some((worktree) => worktree.branch === branch.name),
  );

  useEffect(() => {
    if (!open) return;
    setTargetPath('');
    setMode('new');
    setBranchName('');
    setStartPoint('');
    setExistingBranch(availableBranches[0]?.name ?? '');
    setOpenInNewTab(true);
    setError('');
    inputRef.current?.focus();
    // Reset only when the dialog opens; the branch list can refresh behind it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  if (!open) return null;

  const browse = async () => {
    setBrowsing(true);
    setError('');
    try {
      const picked = await host.openDirectoryDialog('Choose worktree destination');
      if (picked && picked.trim()) setTargetPath(picked.trim());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not open the folder picker.');
    } finally {
      setBrowsing(false);
    }
  };

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const target = targetPath.trim();
    if (!target) return;
    const opts: CreateWorktreeOptions = {
      targetPath: target,
      startPoint:
        mode === 'existing' ? existingBranch : (startPoint.trim() || null),
      newBranch: mode === 'new' ? branchName.trim() : null,
      detach: mode === 'detached',
    };
    if (mode === 'new' && !opts.newBranch) return;
    if (mode === 'existing' && !opts.startPoint) return;
    onConfirm(opts, openInNewTab);
  };

  const handleBackdropClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) onCancel();
  };

  const canSubmit =
    !!targetPath.trim() &&
    !browsing &&
    (mode !== 'new' || !!branchName.trim()) &&
    (mode !== 'existing' || !!existingBranch);

  return (
    <div className="modal-overlay" onClick={handleBackdropClick}>
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-worktree-title"
      >
        <h2 id="new-worktree-title" className="modal-title">New worktree</h2>
        <form onSubmit={submit}>
          <div className="modal-field">
            <label htmlFor="worktree-target">Destination directory</label>
            <div className="modal-inline">
              <input
                id="worktree-target"
                ref={inputRef}
                type="text"
                value={targetPath}
                onChange={(event) => setTargetPath(event.target.value)}
                placeholder="/path/to/project-feature"
                autoComplete="off"
                spellCheck={false}
              />
              <button
                className="btn"
                type="button"
                disabled={browsing}
                onClick={() => void browse()}
              >
                {browsing ? 'Browsing…' : 'Browse…'}
              </button>
            </div>
          </div>

          <div className="modal-field">
            <span className="modal-label">Check out</span>
            <div className="modal-mode">
              <label>
                <input
                  type="radio"
                  name="worktree-mode"
                  checked={mode === 'new'}
                  onChange={() => setMode('new')}
                />
                New branch
              </label>
              <label>
                <input
                  type="radio"
                  name="worktree-mode"
                  checked={mode === 'existing'}
                  onChange={() => setMode('existing')}
                />
                Existing branch
              </label>
              <label>
                <input
                  type="radio"
                  name="worktree-mode"
                  checked={mode === 'detached'}
                  onChange={() => setMode('detached')}
                />
                Detached HEAD
              </label>
            </div>
          </div>

          {mode === 'new' && (
            <div className="modal-field">
              <label htmlFor="worktree-branch">New branch name</label>
              <input
                id="worktree-branch"
                type="text"
                value={branchName}
                onChange={(event) => setBranchName(event.target.value)}
                placeholder="feature/my-change"
                autoComplete="off"
                spellCheck={false}
              />
            </div>
          )}
          {mode === 'existing' && (
            <div className="modal-field">
              <label htmlFor="worktree-existing">Branch</label>
              <select
                id="worktree-existing"
                value={existingBranch}
                onChange={(event) => setExistingBranch(event.target.value)}
              >
                {availableBranches.length === 0 && <option value="">No available branches</option>}
                {availableBranches.map((branch) => (
                  <option key={branch.name} value={branch.name}>{branch.name}</option>
                ))}
              </select>
            </div>
          )}
          {mode !== 'existing' && (
            <div className="modal-field">
              <label htmlFor="worktree-start">
                {mode === 'new' ? 'Start point (optional)' : 'Commit or ref (optional)'}
              </label>
              <input
                id="worktree-start"
                type="text"
                value={startPoint}
                onChange={(event) => setStartPoint(event.target.value)}
                placeholder="HEAD"
                autoComplete="off"
                spellCheck={false}
              />
            </div>
          )}

          <label className="modal-checkbox">
            <input
              type="checkbox"
              checked={openInNewTab}
              onChange={(event) => setOpenInNewTab(event.target.checked)}
            />
            Open in new tab after creating
          </label>

          {error && <p className="modal-error">{error}</p>}
          <p className="modal-message">
            Browse selects a folder; append a name in the field to create a new
            subdirectory for the worktree.
          </p>
          <div className="modal-actions">
            <button type="button" className="btn" onClick={onCancel}>Cancel</button>
            <button type="submit" className="btn btn--primary" disabled={!canSubmit}>
              Create worktree
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export default WorktreeCreateDialog;
