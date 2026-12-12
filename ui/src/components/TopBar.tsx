import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useApp } from '../store';
import type { RepoSnapshot } from '../types';

export interface TopBarProps {
  snapshot: RepoSnapshot | null;
  onRefresh: () => void;
  /** Opens the native OS directory picker (also bound to Cmd/Ctrl+O). */
  onOpen: () => void;
  onShortcuts: () => void;
  /** Optional shortcut to jump the selection to HEAD. */
  onJumpHead?: () => void;
}

export function TopBar({
  snapshot,
  onRefresh,
  onOpen,
  onShortcuts,
  onJumpHead,
}: TopBarProps) {
  const { repoPath, openRepo, loading } = useApp();
  const [pathInput, setPathInput] = useState(repoPath ?? snapshot?.path ?? '');
  const pathInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setPathInput(repoPath ?? snapshot?.path ?? '');
  }, [repoPath, snapshot?.path]);

  const head = snapshot?.head;
  const headText = !head || head.unborn
    ? 'no commits yet'
    : head.detached
      ? `detached @ ${head.shortHash ?? 'HEAD'}`
      : head.branch ?? 'HEAD';
  const headClass = !head || head.unborn
    ? 'head-pill head-pill--empty'
    : head.detached
      ? 'head-pill head-pill--detached'
      : 'head-pill';

  const repoName = snapshot?.name || 'No repository';

  // Manual entry remains as a fallback; the primary action uses the native dialog.
  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const target = pathInput.trim();
    if (!target) return;
    // Post-open focus reset: get out of the text field so the global shortcuts
    // work immediately. Focusing/selecting the path input belongs only to an
    // explicit "open" action, never to the completion of an open.
    void openRepo(target).finally(() => pathInputRef.current?.blur());
  };

  return (
    <header className="topbar">
      <div className="topbar-left">
        <span className="app-mark" aria-hidden="true">⑂</span>
        <span className="repo-name" title={snapshot?.path ?? repoPath ?? ''}>
          {repoName}
        </span>
        <span className={headClass} title="Current HEAD">
          {headText}
        </span>
        {snapshot && (snapshot.ahead > 0 || snapshot.behind > 0) && (
          <span className="head-sync" title="Ahead / behind upstream">
            {snapshot.ahead > 0 && <span className="ahead">↑{snapshot.ahead}</span>}
            {snapshot.behind > 0 && <span className="behind">↓{snapshot.behind}</span>}
          </span>
        )}
      </div>

      <div className="topbar-path">
        <button
          className="btn btn--primary"
          type="button"
          onClick={onOpen}
          disabled={loading}
          title="Choose a repository folder (Cmd/Ctrl+O)"
        >
          {loading ? 'Opening…' : 'Open repository…'}
        </button>
        <form className="topbar-path-form" onSubmit={handleSubmit}>
          <input
            ref={pathInputRef}
            className="path-input"
            value={pathInput}
            onChange={(event) => setPathInput(event.target.value)}
            placeholder="Or paste a repository path"
            spellCheck={false}
            aria-label="Repository path"
          />
          <button
            className="btn"
            type="submit"
            disabled={loading || !pathInput.trim()}
            title="Open the typed path"
          >
            Open path
          </button>
        </form>
      </div>

      <div className="topbar-actions">
        {onJumpHead && head?.commitHash && (
          <button
            className="btn btn--ghost"
            type="button"
            onClick={onJumpHead}
            title="Select the HEAD commit"
          >
            Jump to HEAD
          </button>
        )}
        <button
          className="btn btn--ghost"
          type="button"
          onClick={onRefresh}
          disabled={!snapshot || loading}
          title="Reload repository state"
        >
          <span aria-hidden="true">↻</span> Refresh
        </button>
        <button
          className="btn btn--icon"
          type="button"
          onClick={onShortcuts}
          title="Keyboard shortcuts"
          aria-label="Keyboard shortcuts"
        >
          ?
        </button>
      </div>
    </header>
  );
}

export default TopBar;
