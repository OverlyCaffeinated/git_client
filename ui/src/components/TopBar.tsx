import { useEffect, useRef, useState, type FormEvent } from 'react';
import { host } from '../host';
import { detectMacPlatform } from '../hooks/shortcutPolicy';
import {
  MAX_HISTORY_LIMIT,
  MIN_HISTORY_LIMIT,
  useApp,
} from '../store';
import { PULL_CHOICES, choiceFor, highlightStrategy, pullTooltip } from './pullStrategy';
import type { PullStrategy, RepoSnapshot } from '../types';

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
  /** The primary button passes the persisted default; menu items pass theirs. */
  onPull?: (strategy?: PullStrategy) => void;
  onPush?: () => void;
  /** Active sync operation for this tab, or null when idle. */
  syncing?: SyncOperation | null;
  /** Whether each workspace sidebar is currently visible (GIT-81). */
  leftVisible?: boolean;
  rightVisible?: boolean;
  onToggleLeftSidebar?: () => void;
  onToggleRightSidebar?: () => void;
}

/**
 * Theme-aware pane glyph: `currentColor` follows the button's text colour, so
 * the enabled/hover/active states come from the same CSS variables as the app
 * marks and other icon buttons. No font-dependent Unicode glyph is involved.
 */
function SidebarIcon({ side, visible }: { side: 'left' | 'right'; visible: boolean }) {
  const divider = side === 'left' ? 6.5 : 9.5;
  const paneX = side === 'left' ? 2.5 : 10;
  return (
    <svg
      className="sidebar-toggle-icon"
      viewBox="0 0 16 16"
      width="16"
      height="16"
      aria-hidden="true"
      focusable="false"
    >
      <rect
        x="1.5"
        y="2.5"
        width="13"
        height="11"
        rx="2"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.25"
      />
      <rect
        x={paneX}
        y="3.25"
        width="3.5"
        height="9.5"
        rx="1"
        fill="currentColor"
        opacity={visible ? 0.85 : 0.25}
      />
      <line
        x1={divider}
        y1="2.5"
        x2={divider}
        y2="13.5"
        stroke="currentColor"
        strokeWidth="1.25"
      />
    </svg>
  );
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
  leftVisible = true,
  rightVisible = true,
  onToggleLeftSidebar,
  onToggleRightSidebar,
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
  // GIT-91: the caret menu highlights a strategy for "Set as Default" without
  // changing the persisted default until that item is actually clicked.
  const [pullMenuOpen, setPullMenuOpen] = useState(false);
  const [pullHighlighted, setPullHighlighted] = useState<PullStrategy | null>(null);
  const pathInputRef = useRef<HTMLInputElement | null>(null);
  const settingsRef = useRef<HTMLDivElement | null>(null);
  const pullMenuRef = useRef<HTMLDivElement | null>(null);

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

  // The pull menu shares the settings popover's dismiss behaviour: outside
  // click or Escape, with the listeners on `document` so focus on the caret
  // itself does not swallow the event.
  useEffect(() => {
    if (!pullMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!pullMenuRef.current?.contains(event.target as Node)) setPullMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPullMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [pullMenuOpen]);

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

  // Tooltips name the action that a click/shortcut will perform. Mod is Cmd on
  // macOS and Ctrl elsewhere, matching useShortcuts in both hosts (GIT-81).
  const mod = detectMacPlatform() ? '⌘' : 'Ctrl';
  const chord = (key: string) => (mod === '⌘' ? `${mod}${key}` : `${mod}+${key}`);
  const leftToggleTitle = `${leftVisible ? 'Hide' : 'Show'} left sidebar (${chord('[')})`;
  const rightToggleTitle = `${rightVisible ? 'Hide' : 'Show'} right sidebar (${chord(']')})`;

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
        <button
          className="btn btn--icon pane-toggle pane-toggle--left"
          type="button"
          onClick={onToggleLeftSidebar}
          disabled={!snapshot}
          aria-label="Toggle left sidebar"
          aria-pressed={leftVisible}
          title={leftToggleTitle}
        >
          <SidebarIcon side="left" visible={leftVisible} />
        </button>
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
          <div className="pull-split" ref={pullMenuRef} role="group" aria-label="Pull">
            <button
              className="btn btn--ghost pull-split__primary"
              type="button"
              onClick={() => onPull?.(config.defaultPullStrategy)}
              disabled={syncBusy || branchBlocked}
              aria-busy={syncing === 'pull'}
              title={branchBlockTitle ?? pullTooltip(config.defaultPullStrategy)}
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
              className="btn btn--ghost pull-split__caret"
              type="button"
              onClick={() => {
                setPullHighlighted(null);
                setPullMenuOpen((open) => !open);
              }}
              disabled={syncBusy}
              aria-expanded={pullMenuOpen}
              aria-haspopup="menu"
              aria-label="Pull strategy options"
              title="Choose a pull strategy"
            >
              <span aria-hidden="true">▾</span>
            </button>
            {pullMenuOpen && (
              <div className="pull-menu" role="menu" aria-label="Pull strategy">
                <div className="settings-title">Pull</div>
                {PULL_CHOICES.map((choice) => (
                  <button
                    key={choice.strategy}
                    className={`pull-menu__item${config.defaultPullStrategy === choice.strategy ? ' pull-menu__item--default' : ''}`}
                    type="button"
                    role="menuitem"
                    disabled={branchBlocked}
                    onMouseEnter={() => setPullHighlighted(choice.strategy)}
                    onFocus={() => setPullHighlighted(choice.strategy)}
                    onClick={() => {
                      onPull?.(choice.strategy);
                      setPullMenuOpen(false);
                    }}
                    title={choice.detail}
                  >
                    <span className="pull-menu__check" aria-hidden="true">
                      {config.defaultPullStrategy === choice.strategy ? '✓' : ''}
                    </span>
                    <span>{choice.label}</span>
                  </button>
                ))}
                <div className="pull-menu__divider" />
                <button
                  className="pull-menu__item pull-menu__item--set-default"
                  type="button"
                  role="menuitemradio"
                  aria-checked={config.defaultPullStrategy === highlightStrategy(config.defaultPullStrategy, pullHighlighted)}
                  onClick={() => {
                    setConfig({
                      defaultPullStrategy: highlightStrategy(
                        config.defaultPullStrategy,
                        pullHighlighted,
                      ),
                    });
                    setPullHighlighted(null);
                  }}
                  title={`Make ${choiceFor(highlightStrategy(config.defaultPullStrategy, pullHighlighted)).name} the default pull strategy`}
                >
                  <span className="pull-menu__check" aria-hidden="true">
                    {config.defaultPullStrategy ===
                    highlightStrategy(config.defaultPullStrategy, pullHighlighted)
                      ? '✓'
                      : ''}
                  </span>
                  <span>Set as Default Strategy</span>
                </button>
                <div className="pull-menu__hint">
                  Current default: {choiceFor(config.defaultPullStrategy).name}
                </div>
              </div>
            )}
          </div>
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
            title="Command palette (Cmd/Ctrl+K; in VS Code use Alt+K or this button)"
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
        <button
          className="btn btn--icon pane-toggle pane-toggle--right"
          type="button"
          onClick={onToggleRightSidebar}
          disabled={!snapshot}
          aria-label="Toggle right sidebar"
          aria-pressed={rightVisible}
          title={rightToggleTitle}
        >
          <SidebarIcon side="right" visible={rightVisible} />
        </button>
      </div>
    </header>
  );
}

export default TopBar;
