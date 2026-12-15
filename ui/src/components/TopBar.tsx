import { useEffect, useRef, useState, type FormEvent } from 'react';
import { host } from '../host';
import {
  MAX_HISTORY_LIMIT,
  MIN_HISTORY_LIMIT,
  useApp,
} from '../store';
import type { RepoSnapshot } from '../types';

/** The remote operation currently in flight for the active tab. */
export type SyncOperation = 'fetch' | 'pull' | 'push';

export interface TopBarProps {
  snapshot: RepoSnapshot | null;
  onRefresh: () => void;
  /** Opens the native OS directory picker (also bound to Cmd/Ctrl+O). */
  onOpen: () => void;
  onShortcuts: () => void;
  /** Opens the command palette (also bound to Cmd/Ctrl+K). */
  onPalette?: () => void;
  /** Optional shortcut to jump the selection to HEAD. */
  onJumpHead?: () => void;
  /** Optional remote sync handlers; rendered only while a repo is open. */
  onFetch?: () => void;
  onPull?: () => void;
  onPush?: () => void;
  /** Active sync operation for this tab, or null when idle. */
  syncing?: SyncOperation | null;
}

export function TopBar({
  snapshot,
  onRefresh,
  onOpen,
  onShortcuts,
  onPalette,
  onJumpHead,
  onFetch,
  onPull,
  onPush,
  syncing = null,
}: TopBarProps) {
  const {
    repoPath,
    openRepo,
    loading,
    historyScope,
    setHistoryScope,
    config,
    setConfig,
    openHostSettings,
  } = useApp();
  const [pathInput, setPathInput] = useState(repoPath ?? snapshot?.path ?? '');
  const [settingsOpen, setSettingsOpen] = useState(false);
  // Keep the page size as a draft string while typing: clamping on every
  // keystroke would turn "2" into "100" before "250" can be entered.
  const [pageSizeDraft, setPageSizeDraft] = useState(String(config.pageSize));
  const pathInputRef = useRef<HTMLInputElement | null>(null);
  const settingsRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setPathInput(repoPath ?? snapshot?.path ?? '');
  }, [repoPath, snapshot?.path]);

  useEffect(() => {
    setPageSizeDraft(String(config.pageSize));
  }, [config.pageSize]);

  /** Clamp and commit the draft on blur / Enter / Done, not on each keystroke. */
  const commitPageSize = () => {
    const parsed = Number(pageSizeDraft);
    const clamped = Number.isFinite(parsed)
      ? Math.min(MAX_HISTORY_LIMIT, Math.max(MIN_HISTORY_LIMIT, Math.round(parsed)))
      : config.pageSize;
    setPageSizeDraft(String(clamped));
    if (clamped !== config.pageSize) setConfig({ pageSize: clamped });
  };

  // Dismiss the settings popover when clicking outside it or pressing Escape.
  // The listener is on `document` because focus usually stays on the gear
  // button (a sibling of the popover), so a popover-local key handler misses it.
  useEffect(() => {
    if (!settingsOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!settingsRef.current?.contains(event.target as Node)) setSettingsOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSettingsOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [settingsOpen]);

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

  // Any in-flight sync (or a reload) for this tab disables the whole group;
  // the active operation alone decides which button shows its busy label.
  const syncBusy = !!syncing || loading;
  // Fetch is safe on any HEAD; Pull and Push need a real branch to update.
  const branchBlocked = !head || head.detached || head.unborn;
  const branchBlockTitle = !head
    ? 'HEAD information is unavailable.'
    : head.unborn
      ? 'Cannot pull or push before the first commit (unborn HEAD).'
      : head.detached
        ? 'Check out a branch to pull or push (HEAD is detached).'
        : undefined;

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

      {snapshot ? (
        <div className="topbar-git-actions">
          <div className="scope-toggle" role="group" aria-label="History scope">
            <button
              type="button"
              aria-pressed={historyScope === 'currentBranch'}
              disabled={syncBusy}
              title="Show commits reachable from the checked-out branch (HEAD)"
              onClick={() => void setHistoryScope('currentBranch')}
            >
              Current branch
            </button>
            <button
              type="button"
              aria-pressed={historyScope === 'allRefs'}
              disabled={syncBusy}
              title="Show commits reachable from any branch or tag"
              onClick={() => void setHistoryScope('allRefs')}
            >
              All branches
            </button>
          </div>
          <button
            className="btn btn--ghost"
            type="button"
            onClick={onFetch}
            disabled={syncBusy}
            aria-busy={syncing === 'fetch'}
            title="Fetch from remote"
          >
            <span aria-hidden="true">↓</span>{' '}
            {syncing === 'fetch' ? 'Fetching…' : 'Fetch'}
          </button>
          <button
            className="btn btn--ghost"
            type="button"
            onClick={onPull}
            disabled={syncBusy || branchBlocked}
            aria-busy={syncing === 'pull'}
            title={branchBlockTitle ?? 'Pull latest changes from remote'}
          >
            <span aria-hidden="true">↓</span>{' '}
            {syncing === 'pull' ? 'Pulling…' : 'Pull'}
            {snapshot.behind > 0 && (
              <span
                className="sync-badge sync-badge--behind"
                title={`${snapshot.behind} commit(s) behind upstream`}
              >
                {snapshot.behind}
              </span>
            )}
          </button>
          <button
            className="btn btn--ghost"
            type="button"
            onClick={onPush}
            disabled={syncBusy || branchBlocked}
            aria-busy={syncing === 'push'}
            title={branchBlockTitle ?? 'Push local changes to remote'}
          >
            <span aria-hidden="true">↑</span>{' '}
            {syncing === 'push' ? 'Pushing…' : 'Push'}
            {snapshot.ahead > 0 && (
              <span
                className="sync-badge sync-badge--ahead"
                title={`${snapshot.ahead} commit(s) ahead of upstream`}
              >
                {snapshot.ahead}
              </span>
            )}
          </button>
        </div>
      ) : (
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
      )}

      <div className="topbar-actions">
        {onPalette && (
          <button
            className="btn btn--icon palette-trigger"
            type="button"
            onClick={onPalette}
            aria-label="Command palette"
            title="Command palette (Cmd/Ctrl+K, or Cmd/Ctrl+Shift+P / Alt+K in VS Code)"
          >
            ⌕
          </button>
        )}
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
        <div className="settings-wrap" ref={settingsRef}>
          <button
            className="btn btn--icon"
            type="button"
            onClick={() => setSettingsOpen((open) => !open)}
            aria-expanded={settingsOpen}
            aria-label="Settings"
            title="Settings: auto-refresh, interval, page size and default scope"
          >
            ⚙
          </button>
          {settingsOpen && (
            <div className="settings-popover" role="dialog" aria-label="Settings">
              <div className="settings-title">Settings</div>
              <label className="settings-row">
                <span>Auto-refresh</span>
                <input
                  type="checkbox"
                  checked={config.autoRefresh}
                  onChange={(event) => setConfig({ autoRefresh: event.target.checked })}
                />
              </label>
              <label className="settings-row">
                <span>Interval (seconds)</span>
                <input
                  type="number"
                  min={0}
                  max={300}
                  step={1}
                  value={config.pollIntervalSeconds}
                  onChange={(event) =>
                    setConfig({ pollIntervalSeconds: Number(event.target.value) })
                  }
                />
              </label>
              <label className="settings-row">
                <span>Page size</span>
                <input
                  type="number"
                  min={MIN_HISTORY_LIMIT}
                  max={MAX_HISTORY_LIMIT}
                  step={100}
                  value={pageSizeDraft}
                  onChange={(event) => setPageSizeDraft(event.target.value)}
                  onBlur={commitPageSize}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') commitPageSize();
                  }}
                />
              </label>
              <label className="settings-row">
                <span>Default scope</span>
                <select
                  value={config.defaultScope === 'allRefs' ? 'allBranches' : 'currentBranch'}
                  onChange={(event) =>
                    setConfig({
                      defaultScope:
                        event.target.value === 'allBranches' ? 'allRefs' : 'currentBranch',
                    })
                  }
                >
                  <option value="currentBranch">Current branch</option>
                  <option value="allBranches">All branches</option>
                </select>
              </label>
              {host.kind === 'tauri' && (
                <label className="settings-row">
                  <span>Restore open tabs on launch</span>
                  <input
                    type="checkbox"
                    checked={config.restoreTabs}
                    onChange={(event) => setConfig({ restoreTabs: event.target.checked })}
                  />
                </label>
              )}
              {openHostSettings && (
                <button
                  className="btn btn--ghost btn--small"
                  type="button"
                  onClick={openHostSettings}
                >
                  Open VS Code Settings
                </button>
              )}
              <button
                className="btn btn--small"
                type="button"
                onClick={() => {
                  commitPageSize();
                  setSettingsOpen(false);
                }}
              >
                Done
              </button>
            </div>
          )}
        </div>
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
