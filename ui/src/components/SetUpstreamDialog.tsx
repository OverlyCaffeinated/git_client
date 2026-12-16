/**
 * Upstream picker for the Sidebar branch context menu (GIT-90).
 *
 * Presentational: App owns the `setBranchUpstream` call and the scoped refresh.
 * Candidates are the remote-tracking branches already present in the snapshot,
 * so there is no second network round trip just to fill the picker.
 */
import { useState, type FormEvent, type MouseEvent as ReactMouseEvent } from 'react';

export interface SetUpstreamDialogProps {
  branch: string;
  candidates: string[];
  onConfirm(upstream: string): void;
  onCancel(): void;
}

export function pickDefaultUpstream(branch: string, candidates: readonly string[]): string {
  return (
    candidates.find((candidate) => candidate === `origin/${branch}`) ??
    // Compare the branch after the FIRST '/', so a nested name such as
    // `origin/foo/main` is not mistaken for the default of branch `main`.
    candidates.find((candidate) => candidate.slice(candidate.indexOf('/') + 1) === branch) ??
    candidates[0] ??
    ''
  );
}

export function SetUpstreamDialog({
  branch,
  candidates,
  onConfirm,
  onCancel,
}: SetUpstreamDialogProps) {
  const [upstream, setUpstream] = useState(() => pickDefaultUpstream(branch, candidates));

  const handleBackdropClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) onCancel();
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const value = upstream.trim();
    if (value) onConfirm(value);
  };

  return (
    <div className="modal-overlay" onClick={handleBackdropClick}>
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="set-upstream-title"
      >
        <h2 id="set-upstream-title" className="modal-title">Set upstream for {branch}</h2>
        <form onSubmit={handleSubmit}>
          <div className="modal-field">
            <label htmlFor="upstream-picker">Remote branch</label>
            <select
              id="upstream-picker"
              value={upstream}
              onChange={(event) => setUpstream(event.target.value)}
            >
              {candidates.length === 0 && <option value="">No remote branches available</option>}
              {candidates.map((candidate) => (
                <option key={candidate} value={candidate}>{candidate}</option>
              ))}
            </select>
          </div>
          <div className="modal-actions">
            <button type="button" className="btn" onClick={onCancel}>Cancel</button>
            <button type="submit" className="btn btn--primary" disabled={!upstream}>
              Set Upstream
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export default SetUpstreamDialog;
