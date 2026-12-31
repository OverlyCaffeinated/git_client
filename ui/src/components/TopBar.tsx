import { useEffect, useRef, useState, type FormEvent } from 'react';
import { host } from '../host';
import { detectMacPlatform } from '../hooks/shortcutPolicy';
import {
  MAX_HISTORY_LIMIT,
  MIN_HISTORY_LIMIT,
  useApp,
} from '../store';
import { PULL_CHOICES, choiceFor, pullTooltip } from './pullStrategy';
import { PushSplitButton } from './pushMenu';
import {
  DEFAULT_FONT_SCALE_PERCENT,
  MAX_FONT_SCALE_PERCENT,
  MIN_FONT_SCALE_PERCENT,
  decreaseFontScale,
  fontScaleLabel,
  getFontSizeState,
  increaseFontScale,
  resetFontScale,
  subscribeFontSize,
} from '../fontSize';
import {
  THEME_LABELS,
  cycleThemePreference,
  getThemeState,
  nextThemePreference,
  subscribeTheme,
  type ThemePreference,
} from '../theme';
import {
  checkForAppUpdate,
  formatUpdateProgress,
  getUpdateState,
  installAvailableUpdate,
  relaunchAfterUpdate,
  subscribeUpdate,
} from '../updater';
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
  /** Opens the reflog viewer / commit-recovery dialog (GIT-93). */
  onReflog?: () => void;
  /** Optional shortcut to jump the selection to HEAD. */
  onJumpHead?: () => void;
  /** Optional remote sync handlers; rendered only while a repo is open. */
  onFetch?: () => void;
  /** GIT-90: fetch with `--prune` and the remote manager dropdown actions. */
  onFetchPrune?: () => void;
  onManageRemotes?: () => void;
  /** The primary button passes the persisted default; menu items pass theirs. */
  onPull?: (strategy?: PullStrategy) => void;
  onPush?: () => void;
  /** GIT-89: confirmed, lease-protected force push (opens a dialog in App). */
  onForcePush?: () => void;
  /** GIT-89: confirmed push of all local tags. */
  onPushTags?: () => void;
  /** Active sync operation for this tab, or null when idle. */
  syncing?: SyncOperation | null;
  /** Whether each workspace sidebar is currently visible (GIT-81). */
  leftVisible?: boolean;
  rightVisible?: boolean;
  onToggleLeftSidebar?: () => void;
  onToggleRightSidebar?: () => void;
  /** GIT-94: toggles the collapsible git command log console. */
  onToggleCommandLog?: () => void;
  /** Whether the command log drawer is currently visible. */
  commandLogOpen?: boolean;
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

/**
 * GIT-99: compact theme glyph. `currentColor` follows the button text so the
 * icon stays legible in both desktop palettes; the three shapes make the
 * current preference recognizable without relying on a font glyph.
 */
function ThemeIcon({ preference }: { preference: ThemePreference }) {
  return (
    <svg
      className="theme-switcher-icon"
      viewBox="0 0 16 16"
      width="16"
      height="16"
      aria-hidden="true"
      focusable="false"
    >
      {preference === 'system' ? (
        <>
          <rect x="2" y="2.5" width="12" height="9" rx="1.5" fill="none" stroke="currentColor" strokeWidth="1.25" />
          <path d="M5.5 13.5h5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
          <path d="M8 11.5v2" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
        </>
      ) : preference === 'light' ? (
        <>
          <circle cx="8" cy="8" r="3" fill="currentColor" />
          <path
            d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1"
            stroke="currentColor"
            strokeWidth="1.25"
            strokeLinecap="round"
          />
        </>
      ) : (
        <path
          d="M12.9 9.8A5.2 5.2 0 0 1 6.2 3.1a5.4 5.4 0 1 0 6.7 6.7Z"
          fill="currentColor"
        />
      )}
    </svg>
  );
}

export function TopBar({
  snapshot,
  onRefresh,
  onOpen,
  onShortcuts,
  onPalette,
  onReflog,
  onJumpHead,
  onFetch,
  onFetchPrune,
  onManageRemotes,
  onPull,
  onPush,
  onForcePush,
  onPushTags,
  syncing = null,
  leftVisible = true,
  rightVisible = true,
  onToggleLeftSidebar,
  onToggleRightSidebar,
  onToggleCommandLog,
  commandLogOpen = false,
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
    pushToast,
  } = useApp();
  const [pathInput, setPathInput] = useState(repoPath ?? snapshot?.path ?? '');
  const [settingsOpen, setSettingsOpen] = useState(false);
  // GIT-90: the Fetch split-button's dropdown follows the same dismiss rules as
  // the settings popover (outside pointerdown or Escape).
  const [fetchMenuOpen, setFetchMenuOpen] = useState(false);
  const fetchMenuRef = useRef<HTMLDivElement | null>(null);
  // Keep the page size as a draft string while typing: clamping on every
  // keystroke would turn "2" into "100" before "250" can be entered.
  const [pageSizeDraft, setPageSizeDraft] = useState(String(config.pageSize));
  // GIT-91: the caret menu has one-click pull actions plus an explicit default
  // strategy radio group; no hover/focus highlight decides what a click saves.
  const [pullMenuOpen, setPullMenuOpen] = useState(false);
  const pathInputRef = useRef<HTMLInputElement | null>(null);
  const settingsRef = useRef<HTMLDivElement | null>(null);
  const pullMenuRef = useRef<HTMLDivElement | null>(null);
  // GIT-99: keep the icon/tooltip in sync with the module-level theme store.
  const [themeState, setThemeState] = useState(getThemeState);
  useEffect(() => subscribeTheme(setThemeState), []);
  // GIT-101: keep the font size readout in sync with shortcuts/palette too.
  const [fontScaleState, setFontScaleState] = useState(getFontSizeState);
  useEffect(() => subscribeFontSize(setFontScaleState), []);
  // GIT-105: keep the desktop updater status in sync with startup/palette checks.
  const [updateState, setUpdateState] = useState(getUpdateState);
  useEffect(() => subscribeUpdate(setUpdateState), []);

  // Surface install / relaunch failures from Settings as toasts too, not just
  // inside the popover (which may be closed before the async action settles).
  const handleInstallUpdate = async () => {
    const result = await installAvailableUpdate();
    if (result.status === 'error' && result.error) pushToast('error', result.error);
  };
  const handleRelaunchAfterUpdate = async () => {
    const result = await relaunchAfterUpdate();
    if (result.error) pushToast('error', result.error);
  };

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

  useEffect(() => {
    if (!fetchMenuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!fetchMenuRef.current?.contains(event.target as Node)) setFetchMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setFetchMenuOpen(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [fetchMenuOpen]);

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
  // VS Code reserves Ctrl/Cmd+Shift+L (select all occurrences), so do not
  // advertise a chord that is disabled there (GIT-94).
  const commandLogHint = host.kind === 'vscode' ? '' : ' (Ctrl/Cmd+Shift+L)';
  // GIT-101: font scale chords are desktop-only (VS Code owns Mod+=/-/0).
  const fontChord = (key: string) => (host.kind === 'tauri' ? ` (${chord(key)})` : '');
  // The desktop button cycles System -> Light -> Dark; VS Code never renders it.
  const nextTheme = nextThemePreference(themeState.preference);
  const themeButtonLabel = `Theme: ${THEME_LABELS[themeState.preference]} (switch to ${THEME_LABELS[nextTheme]})`;

  // Any in-flight sync (or a reload) for this tab disables the whole group;
  // the active operation alone decides which button shows its busy label.
  const syncBusy = !!syncing || loading;
  // A sync starting while the Fetch dropdown is open must dismiss it: its menu
  // items would otherwise stay clickable behind a busy toolbar.
  useEffect(() => {
    if (syncBusy) setFetchMenuOpen(false);
  }, [syncBusy]);
  // Fetch is safe on any HEAD; Pull and Push need a real branch to update.
  const branchBlocked = !head || head.detached || head.unborn;
  const branchBlockTitle = !head
    ? 'HEAD information is unavailable.'
    : head.unborn
      ? 'Cannot pull or push before the first commit (unborn HEAD).'
      : head.detached
        ? 'Check out a branch to pull or push (HEAD is detached).'
        : undefined;

  // A tab/repo switch or a sync started elsewhere (palette/shortcut) invalidates
  // the open menu: never leave stale actions exposed on a different repository
  // or while a remote operation is already in flight.
  useEffect(() => {
    setPullMenuOpen(false);
  }, [repoPath]);

  useEffect(() => {
    if (syncBusy) setPullMenuOpen(false);
  }, [syncBusy]);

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
          <div className="fetch-split" ref={fetchMenuRef}>
            <button
              className="btn btn--ghost fetch-split-main"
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
              className="btn btn--ghost fetch-split-caret"
              type="button"
              disabled={syncBusy}
              aria-label="Fetch options"
              aria-expanded={fetchMenuOpen}
              title="Fetch options: prune or manage remotes"
              onClick={() => setFetchMenuOpen((open) => !open)}
            >
              ▾
            </button>
            {fetchMenuOpen && (
              <div className="fetch-split-menu" role="menu" aria-label="Fetch options">
                <button
                  className="context-item"
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setFetchMenuOpen(false);
                    onFetch?.();
                  }}
                >
                  Fetch
                </button>
                <button
                  className="context-item"
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setFetchMenuOpen(false);
                    onFetchPrune?.();
                  }}
                >
                  Fetch &amp; Prune
                </button>
                <button
                  className="context-item"
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setFetchMenuOpen(false);
                    onManageRemotes?.();
                  }}
                >
                  Manage Remotes…
                </button>
              </div>
            )}
          </div>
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
              onClick={() => setPullMenuOpen((open) => !open)}
              disabled={syncBusy}
              aria-expanded={pullMenuOpen}
              aria-haspopup="menu"
              aria-label="Pull strategy options"
              title="Choose a pull strategy or set the default"
            >
              <span aria-hidden="true">▾</span>
            </button>
            {pullMenuOpen && (
              <div className="pull-menu" role="menu" aria-label="Pull strategy">
                <div className="settings-title">Pull</div>
                {PULL_CHOICES.map((choice) => (
                  <button
                    key={choice.strategy}
                    className="pull-menu__item"
                    type="button"
                    role="menuitem"
                    disabled={syncBusy || branchBlocked}
                    onClick={() => {
                      onPull?.(choice.strategy);
                      setPullMenuOpen(false);
                    }}
                    title={choice.detail}
                  >
                    <span>{choice.label}</span>
                  </button>
                ))}
                <div className="pull-menu__divider" />
                <div className="pull-menu__label">Default Strategy</div>
                {PULL_CHOICES.map((choice) => (
                  <button
                    key={`default-${choice.strategy}`}
                    className={`pull-menu__item pull-menu__item--choice${config.defaultPullStrategy === choice.strategy ? ' pull-menu__item--default' : ''}`}
                    type="button"
                    role="menuitemradio"
                    aria-checked={config.defaultPullStrategy === choice.strategy}
                    onClick={() => setConfig({ defaultPullStrategy: choice.strategy })}
                    title={`Make ${choice.name} the default pull strategy`}
                  >
                    <span className="pull-menu__check" aria-hidden="true">
                      {config.defaultPullStrategy === choice.strategy ? '✓' : ''}
                    </span>
                    <span>{choice.name}</span>
                  </button>
                ))}
                <div className="pull-menu__hint">
                  Current default: {choiceFor(config.defaultPullStrategy).name}
                </div>
              </div>
            )}
          </div>
          <PushSplitButton
            onPush={() => onPush?.()}
            onForcePush={() => onForcePush?.()}
            onPushTags={() => onPushTags?.()}
            disabled={syncBusy || branchBlocked}
            busy={syncing === 'push'}
            ahead={snapshot.ahead}
            blockedTitle={branchBlockTitle}
          />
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
        {onToggleCommandLog && (
          <button
            className={`btn btn--ghost btn--small git-log-toggle${
              commandLogOpen ? ' git-log-toggle--active' : ''
            }`}
            type="button"
            onClick={onToggleCommandLog}
            aria-pressed={commandLogOpen}
            title={`Toggle Git command log${commandLogHint}`}
          >
            Git Log
          </button>
        )}
        {host.supportsThemeSwitcher && (
          <button
            className="btn btn--icon theme-switcher"
            type="button"
            onClick={cycleThemePreference}
            aria-label={themeButtonLabel}
            title={themeButtonLabel}
          >
            <ThemeIcon preference={themeState.preference} />
          </button>
        )}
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
        {onReflog && (
          <button
            className="btn btn--ghost"
            type="button"
            onClick={onReflog}
            disabled={!snapshot}
            title="Browse recent HEAD movements and recover lost commits"
          >
            Reflog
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
              <div className="settings-row font-scale-row" role="group" aria-label="Font size">
                <span>Font size</span>
                <div className="font-scale-controls">
                  <button
                    className="btn btn--small font-scale-btn"
                    type="button"
                    onClick={decreaseFontScale}
                    disabled={fontScaleState.percent <= MIN_FONT_SCALE_PERCENT}
                    aria-label="Decrease font size"
                    title={`Decrease font size${fontChord('-')}`}
                  >
                    −
                  </button>
                  <span className="font-scale-value" aria-live="polite">
                    {fontScaleLabel(fontScaleState.percent)}
                  </span>
                  <button
                    className="btn btn--small font-scale-btn"
                    type="button"
                    onClick={increaseFontScale}
                    disabled={fontScaleState.percent >= MAX_FONT_SCALE_PERCENT}
                    aria-label="Increase font size"
                    title={`Increase font size${fontChord('=')}`}
                  >
                    +
                  </button>
                  <button
                    className="btn btn--small"
                    type="button"
                    onClick={resetFontScale}
                    disabled={fontScaleState.percent === DEFAULT_FONT_SCALE_PERCENT}
                    aria-label="Reset font size"
                    title={`Reset font size${fontChord('0')}`}
                  >
                    Reset
                  </button>
                </div>
              </div>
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
              {host.supportsAutoUpdate && (
                <div className="settings-update-group">
                  {updateState.status === 'available' && updateState.version ? (
                    <button
                      className="btn btn--primary btn--small"
                      type="button"
                      onClick={() => void handleInstallUpdate()}
                    >
                      Update to v{updateState.version}
                    </button>
                  ) : updateState.status === 'ready' ? (
                    <button
                      className="btn btn--primary btn--small"
                      type="button"
                      onClick={() => void handleRelaunchAfterUpdate()}
                    >
                      Restart to Finish Update
                    </button>
                  ) : (
                    <button
                      className="btn btn--ghost btn--small"
                      type="button"
                      disabled={
                        updateState.status === 'checking' ||
                        updateState.status === 'downloading' ||
                        updateState.status === 'installing'
                      }
                      onClick={() => void checkForAppUpdate({ silent: false })}
                    >
                      {updateState.status === 'checking'
                        ? 'Checking for Updates…'
                        : updateState.status === 'downloading'
                          ? `Downloading… ${formatUpdateProgress(updateState.downloadedBytes, updateState.totalBytes)}`.trim()
                          : updateState.status === 'installing'
                            ? 'Installing Update…'
                            : 'Check for Updates'}
                    </button>
                  )}
                  {updateState.status === 'up-to-date' && (
                    <div className="settings-update-note" role="status">
                      You&apos;re up to date.
                    </div>
                  )}
                  {updateState.error && (
                    <div className="settings-update-note settings-update-note--error" role="alert">
                      {updateState.error}
                    </div>
                  )}
                </div>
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
