import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import * as api from './api';
import {
  addRecentRepo as addRecentRepoEntry,
  parseRecentRepos,
  RECENT_REPOS_STORAGE_KEY,
  removeRecentRepo as removeRecentRepoEntry,
  serializeRecentRepos,
  type RecentRepo,
} from './components/recentRepos';
import { host } from './host';
import { rootKey } from './path';
import { isPullStrategy, parsePullStrategy } from './components/pullStrategy';
import type {
  Decoration,
  HistoryScope,
  PullStrategy,
  RepoSnapshot,
  Toast,
  ToastAction,
  WorkingTreeStatus,
} from './types';

export type { Toast, ToastAction } from './types';

export type DetailTab = 'inspector' | 'changes';

/** Page size for a freshly opened repository (the backend clamps to 5000). */
export const DEFAULT_HISTORY_LIMIT = 1000;
export const MAX_HISTORY_LIMIT = 5000;
export const MIN_HISTORY_LIMIT = 100;
/** Seconds between external-change polls; 0 disables auto-refresh (GIT-65). */
export const DEFAULT_POLL_INTERVAL_SECONDS = 5;
export const MAX_POLL_INTERVAL_SECONDS = 300;
export const SETTINGS_STORAGE_KEY = 'git.settings.config';
/** Last open Tauri tab paths + active index (GIT-79). */
export const SESSION_STORAGE_KEY = 'git.session.tabs';

/** User-facing preferences, shared by the VS Code settings and Tauri popover. */
export interface AppConfig {
  pageSize: number;
  pollIntervalSeconds: number;
  defaultScope: HistoryScope;
  /** GIT-91: strategy used by the TopBar's primary Pull button. */
  defaultPullStrategy: PullStrategy;
  autoRefresh: boolean;
  /** Tauri-only: restore the previous tab session on launch (default true). */
  restoreTabs: boolean;
}

export const DEFAULT_CONFIG: AppConfig = {
  pageSize: DEFAULT_HISTORY_LIMIT,
  pollIntervalSeconds: DEFAULT_POLL_INTERVAL_SECONDS,
  defaultScope: 'currentBranch',
  defaultPullStrategy: 'default',
  autoRefresh: true,
  restoreTabs: true,
};

/** VS Code exposes 'allBranches'; the wire/UI scope is 'allRefs'. */
function scopeFromHost(value: unknown): HistoryScope | null {
  if (value === 'allBranches' || value === 'allRefs') return 'allRefs';
  if (value === 'currentBranch') return 'currentBranch';
  return null;
}

function clampNumber(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.round(value)))
    : fallback;
}

/** Coerce a partial (host event or stored JSON) into a valid AppConfig. */
export function parseConfig(value: unknown, base: AppConfig = DEFAULT_CONFIG): AppConfig {
  if (!value || typeof value !== 'object') return base;
  const raw = value as Record<string, unknown>;
  const pageSize = clampNumber(
    raw.pageSize ?? raw.historyLimit,
    base.pageSize,
    MIN_HISTORY_LIMIT,
    MAX_HISTORY_LIMIT,
  );
  const pollIntervalSeconds = clampNumber(
    raw.pollIntervalSeconds ?? raw.interval,
    base.pollIntervalSeconds,
    0,
    MAX_POLL_INTERVAL_SECONDS,
  );
  const defaultScope =
    scopeFromHost(raw.defaultHistoryScope ?? raw.defaultScope) ?? base.defaultScope;
  // GIT-91: only the four documented values may become a pull strategy,
  // whether they came from localStorage or a host config event.
  const defaultPullStrategy = parsePullStrategy(
    raw.defaultPullStrategy,
    base.defaultPullStrategy,
  );
  const autoRefresh =
    typeof raw.autoRefresh === 'boolean' ? raw.autoRefresh : base.autoRefresh;
  const restoreTabs =
    typeof raw.restoreTabs === 'boolean' ? raw.restoreTabs : base.restoreTabs;
  return {
    pageSize,
    pollIntervalSeconds,
    defaultScope,
    defaultPullStrategy,
    autoRefresh,
    restoreTabs,
  };
}

function loadStoredConfig(): AppConfig {
  try {
    const raw = host.getStoredValue(SETTINGS_STORAGE_KEY);
    return raw ? parseConfig(JSON.parse(raw), DEFAULT_CONFIG) : { ...DEFAULT_CONFIG };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

interface SessionState {
  paths: string[];
  activeIndex: number;
}

/** Parse a saved session defensively; a bad value must never block startup. */
function parseSession(raw: string | null): SessionState | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as { paths?: unknown; activeIndex?: unknown };
    if (!value || !Array.isArray(value.paths)) return null;
    const paths = value.paths.filter(
      (path): path is string => typeof path === 'string' && !!path.trim(),
    );
    if (paths.length === 0) return null;
    return { paths, activeIndex: clampNumber(value.activeIndex, 0, 0, paths.length - 1) };
  } catch {
    return null;
  }
}
/** Per-tab commit search filters (GIT-73). Empty strings mean "no filter". */
export interface CommitSearchFilter {
  query: string;
  author: string;
  path: string;
}

export const EMPTY_SEARCH_FILTER: CommitSearchFilter = { query: '', author: '', path: '' };

/** All state that belongs to one open repository tab (GIT-45). */
export interface RepoTab {
  id: string;
  repoPath: string | null;
  snapshot: RepoSnapshot | null;
  selectedHash: string | null;
  loading: boolean;
  detailTab: DetailTab;
  /** Which refs the loaded history window was walked from (GIT-62). */
  historyScope: HistoryScope;
  /** Number of commits requested per page/refresh. */
  historyLimit: number;
  /** More commits exist beyond the loaded window. */
  hasMoreCommits: boolean;
  /** A "Load more" page is in flight for this tab. */
  loadingMore: boolean;
  /** Tip pinned when paging `currentBranch` so new commits cannot shift the window. */
  historyAnchor: string | null;
  /** Commit filters for this tab; switching tabs preserves them (GIT-73). */
  searchFilter: CommitSearchFilter;
}

export interface AppState {
  tabs: RepoTab[];
  activeTabId: string;
  /** Convenience alias for the active tab — components can stay unchanged. */
  activeTab: RepoTab;
  repoPath: string | null;
  snapshot: RepoSnapshot | null;
  loading: boolean;
  toasts: Toast[];
  selectedHash: string | null;
  detailTab: DetailTab;
  historyScope: HistoryScope;
  historyLimit: number;
  hasMoreCommits: boolean;
  loadingMore: boolean;
  historyAnchor: string | null;
  /** Active tab's commit search filters (GIT-73). */
  searchFilter: CommitSearchFilter;
  /** Update one filter field; the reload is debounced inside the store. */
  setSearchFilter(patch: Partial<CommitSearchFilter>): void;
  /** Clear all filters and restore the plain history window immediately. */
  clearSearchFilter(): void;
  /** Preferences (page size, auto-refresh, interval, default scope). */
  config: AppConfig;
  /** Most-recently-opened repositories, persisted across hosts (GIT-79). */
  recentRepos: RecentRepo[];
  /** Forget one recent repository (matched by canonical root). */
  removeRecentRepo(path: string): void;
  /** Forget every recent repository. */
  clearRecentRepos(): void;
  /** Update preferences from the in-app settings popover (persists in-app). */
  setConfig(patch: Partial<AppConfig>): void;
  /** Open the host's own settings surface when available (VS Code only). */
  openHostSettings?: () => void;
  refresh(): Promise<void>;
  /** Refresh a specific tab — mutations must reload the tab they started in. */
  refreshTab(id: string): Promise<void>;
  /**
   * Merge a status-only result from a staging mutation (no history re-walk).
   * `originPath` is the repo the mutation started in: results from a tab that
   * has since been switched to another repo must be dropped.
   */
  applyStatus(id: string, status: WorkingTreeStatus, originPath: string): void;
  /** Apply the one snapshot a mutation / refresh returned, as-is. */
  applySnapshot(id: string, snapshot: RepoSnapshot, originPath: string): void;
  /** Load a tab's status on demand (opening Changes / Mod+Enter). */
  ensureStatus(id?: string): void;
  /** Switch history scope for the active tab and reload page 1. */
  setHistoryScope(scope: HistoryScope): Promise<void>;
  /** Append the next history page to a tab's loaded window. */
  loadMore(id: string): Promise<void>;
  /** `tabId` targets a specific tab (used by host-sent workspace folders). */
  openRepo(path: string, tabId?: string): Promise<void>;
  /**
   * Open a worktree in its own tab (GIT-68). Focus an existing tab for the same
   * normalized root first; otherwise create a tab and let `openRepo` handle
   * backend-canonicalized duplicate detection.
   */
  openRepoInNewTab(path: string): Promise<void>;
  newTab(): string;
  closeTab(id: string): void;
  selectTab(id: string): void;
  setDetailTab(tab: DetailTab): void;
  pushToast(kind: string, message: string, details?: string, action?: ToastAction): void;
  dismissToast(id: string): void;
  selectCommit(hash: string | null): void;
}

interface ErrorLike {
  message?: unknown;
  hint?: unknown;
  details?: unknown;
  friendly?: unknown;
}

let toastSequence = 0;
let tabSequence = 0;

function makeToast(
  kind: string,
  message: string,
  details?: string,
  action?: ToastAction,
): Toast {
  toastSequence += 1;
  return {
    id: `toast-${Date.now()}-${toastSequence}`,
    kind,
    message,
    details,
    action,
  };
}

function makeTab(config: AppConfig = DEFAULT_CONFIG): RepoTab {
  tabSequence += 1;
  return {
    id: `tab-${tabSequence}`,
    repoPath: null,
    snapshot: null,
    selectedHash: null,
    loading: false,
    detailTab: 'inspector',
    historyScope: config.defaultScope,
    historyLimit: config.pageSize,
    hasMoreCommits: false,
    loadingMore: false,
    historyAnchor: null,
    searchFilter: { ...EMPTY_SEARCH_FILTER },
  };
}

/**
 * The backend is the source of truth for the loaded window: every snapshot
 * carries the scope, limit, anchor and has-more flag used to build it.
 */
function paginationFromSnapshot(snapshot: RepoSnapshot) {
  return {
    historyScope: snapshot.historyScope ?? 'currentBranch',
    historyLimit: snapshot.historyLimit ?? DEFAULT_HISTORY_LIMIT,
    hasMoreCommits: snapshot.hasMoreCommits ?? false,
    historyAnchor: snapshot.historyAnchor ?? null,
  };
}

/** Stable identity for a decoration so appended pages never duplicate pills. */
function decorationKey(decoration: Decoration): string {
  switch (decoration.type) {
    case 'head':
      return 'head';
    case 'localBranch':
      return `local:${decoration.data.name}`;
    case 'remoteBranch':
      return `remote:${decoration.data.remote}/${decoration.data.name}`;
    case 'tag':
      return `tag:${decoration.data.name}`;
  }
}

/** Tauri rejects with the serialized GitError object when a command fails. */
function toastFromError(error: unknown): Toast {
  if (typeof error === 'string') return makeToast('error', error);
  const err = (error && typeof error === 'object' ? error : {}) as ErrorLike;
  const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() ? value : undefined;

  const friendly = text(err.friendly);
  const message = text(err.message);
  const hint = text(err.hint);
  const details = text(err.details);

  // Rust's `friendly` already is `message + hint`. Show it once as the toast
  // message, and only fall back to a separate hint when there was no friendly
  // text — otherwise ErrorToasts would render the same words two or three times.
  const toast = makeToast('error', friendly ?? message ?? hint ?? 'Something went wrong.');
  if (!friendly && hint && hint !== toast.message) toast.hint = hint;
  if (details) toast.details = details;
  return toast;
}

/**
 * Commands may return a bare RepoSnapshot or an OperationResult wrapper.
 */
function snapshotFrom(value: unknown): RepoSnapshot | null {
  if (!value || typeof value !== 'object') return null;
  const wrapper = value as { snapshot?: unknown };
  if (
    wrapper.snapshot &&
    typeof wrapper.snapshot === 'object' &&
    'commits' in wrapper.snapshot &&
    'head' in wrapper.snapshot
  ) {
    return wrapper.snapshot as RepoSnapshot;
  }
  if ('commits' in value && 'head' in value) return value as RepoSnapshot;
  return null;
}

function defaultHash(snapshot: RepoSnapshot | null, previous: string | null): string | null {
  if (!snapshot) return previous;
  // A selection may legitimately point past the loaded page (a sidebar ref or
  // parent link); the Inspector resolves those on demand. Only a *fresh* repo
  // opening (previous === null) falls back to HEAD.
  if (previous) return previous;
  return snapshot.head?.commitHash ?? snapshot.commits?.[0]?.hash ?? null;
}

const AppContext = createContext<AppState | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const [config, setConfigState] = useState<AppConfig>(() => loadStoredConfig());
  const [tabs, setTabs] = useState<RepoTab[]>(() => [makeTab(config)]);
  const [activeTabId, setActiveTabId] = useState(() => tabs[0].id);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [recentRepos, setRecentRepos] = useState<RecentRepo[]>(() => {
    try {
      return parseRecentRepos(host.getStoredValue(RECENT_REPOS_STORAGE_KEY));
    } catch {
      return [];
    }
  });
  // No session may be written until the saved one has been read. Otherwise the
  // initial empty tab would overwrite it before restore runs.
  const [sessionReady, setSessionReady] = useState(false);

  // Refs give callbacks the latest state without forcing effect teardown.
  // tabsRef is committed synchronously by updateTabs (the only writer to
  // `tabs`), so no render-time assignment may overwrite it with stale state.
  const tabsRef = useRef(tabs);
  const activeTabIdRef = useRef(activeTabId);
  activeTabIdRef.current = activeTabId;
  const configRef = useRef(config);
  configRef.current = config;
  const recentRef = useRef(recentRepos);
  // One shared promise across StrictMode's double effect invocation.
  const sessionRestoreRef = useRef<Promise<void> | null>(null);
  /** VS Code webview visibility; Tauri leaves it at true. */
  const webviewVisibleRef = useRef(true);

  const requestIdRef = useRef<Record<string, number>>({});
  const inFlightRef = useRef<Record<string, number>>({});
  const pollInFlightRef = useRef<Record<string, boolean>>({});
  const loadMoreRequestRef = useRef<Record<string, number>>({});
  // Commit search debounce timers and request generations, per tab (GIT-73).
  // A response from an older filter can never land on a newer one.
  const searchTimerRef = useRef<Record<string, number>>({});
  const searchRequestRef = useRef<Record<string, number>>({});
  // Working-tree status is fetched separately from the snapshot. Each tab keeps
  // its own request generation / in-flight marker so a slow status response
  // from a previous repository never lands on a newer snapshot.
  const statusRequestRef = useRef<Record<string, number>>({});
  const statusInFlightRef = useRef<Record<string, boolean>>({});

  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? tabs[0];

  /**
   * The single funnel for every tab transition. Deriving the next array from
   * the ref (instead of React's pending state) keeps same-tick callers from
   * clobbering each other, and updating the ref synchronously means an async
   * callback can never merge into a stale tab list before the next render.
   */
  const updateTabs = useCallback((update: (previous: RepoTab[]) => RepoTab[]) => {
    const next = update(tabsRef.current);
    tabsRef.current = next;
    setTabs(next);
  }, []);

  const updateTab = useCallback(
    (id: string, patch: Partial<RepoTab>) => {
      updateTabs((prev) => prev.map((tab) => (tab.id === id ? { ...tab, ...patch } : tab)));
    },
    [updateTabs],
  );

  /** MRU writes go through the same ref-backed funnel as tabs (GIT-79). */
  const updateRecents = useCallback((update: (previous: RecentRepo[]) => RecentRepo[]) => {
    const next = update(recentRef.current);
    recentRef.current = next;
    setRecentRepos(next);
    try {
      host.setStoredValue(RECENT_REPOS_STORAGE_KEY, serializeRecentRepos(next));
    } catch {
      // Storage may be unavailable; the in-memory list still applies.
    }
  }, []);

  const recordRecent = useCallback(
    (path: string, name: string) => {
      updateRecents((previous) => addRecentRepoEntry(previous, path, name));
    },
    [updateRecents],
  );

  const removeRecentRepo = useCallback(
    (path: string) => {
      updateRecents((previous) => removeRecentRepoEntry(previous, path));
    },
    [updateRecents],
  );

  const clearRecentRepos = useCallback(() => updateRecents(() => []), [updateRecents]);

  const beginRequest = useCallback((id: string) => {
    inFlightRef.current[id] = (inFlightRef.current[id] ?? 0) + 1;
    updateTab(id, { loading: true });
  }, [updateTab]);

  const endRequest = useCallback((id: string) => {
    inFlightRef.current[id] = Math.max(0, (inFlightRef.current[id] ?? 1) - 1);
    updateTab(id, { loading: (inFlightRef.current[id] ?? 0) > 0 });
  }, [updateTab]);

  const tabExists = useCallback((id: string) => tabsRef.current.some((tab) => tab.id === id), []);

  /**
   * Cancel a tab's pending debounced search and invalidate any callback already
   * in flight. A scope switch, refresh or repo reopen must never be reverted by
   * an older search timer that fires afterwards with no scope override.
   */
  const cancelPendingSearch = useCallback((tabId: string) => {
    if (searchTimerRef.current[tabId]) window.clearTimeout(searchTimerRef.current[tabId]);
    delete searchTimerRef.current[tabId];
    searchRequestRef.current[tabId] = (searchRequestRef.current[tabId] ?? 0) + 1;
  }, []);

  /**
   * A refresh/reopen replaces the window and cancels any page append. Release
   * its lock so "Load more" cannot stay disabled forever if the refresh fails.
   */
  const releaseLoadMore = useCallback(
    (id: string) => {
      if (!tabExists(id)) return;
      updateTabs((prev) =>
        prev.map((item) => (item.id === id ? { ...item, loadingMore: false } : item)),
      );
    },
    [tabExists, updateTabs],
  );

  /**
   * Merge preferences (from the popover or a host event). `persist` is false
   * for host-pushed VS Code settings, which stay authoritative in VS Code;
   * in-app changes are written through the HostBridge storage seam.
   */
  const applyConfig = useCallback(
    (incoming: Partial<AppConfig>, persist = true) => {
      const previous = configRef.current;
      const next = parseConfig({ ...previous, ...incoming }, previous);
      // Re-enabling auto-refresh from a zero interval would immediately turn
      // polling off again; restore the default so the checkbox actually works.
      if (!previous.autoRefresh && next.autoRefresh && next.pollIntervalSeconds <= 0) {
        next.pollIntervalSeconds = DEFAULT_POLL_INTERVAL_SECONDS;
      }
      configRef.current = next;
      setConfigState(next);
      if (persist) {
        try {
          host.setStoredValue(SETTINGS_STORAGE_KEY, JSON.stringify(next));
        } catch {
          // Storage may be unavailable; the in-memory config still applies.
        }
      }
      // Only tabs that have not loaded a repository take the new defaults.
      // Mutating a loaded tab's scope/limit without reloading it would leave
      // the TopBar toggle out of sync with the Timeline and mix page scopes
      // on "Load more". The setting applies to newly opened repositories.
      updateTabs((current) =>
        current.map((tab) => {
          if (tab.repoPath || tab.snapshot) return tab;
          const historyLimit =
            tab.historyLimit === previous.pageSize ? next.pageSize : tab.historyLimit;
          const historyScope =
            tab.historyScope === previous.defaultScope ? next.defaultScope : tab.historyScope;
          return historyLimit === tab.historyLimit && historyScope === tab.historyScope
            ? tab
            : { ...tab, historyLimit, historyScope };
        }),
      );
    },
    [updateTabs],
  );

  const hostOpenSettings = useCallback(() => {
    host.openSettings?.();
  }, []);
  // Only expose the action when the host actually provides it; otherwise the
  // settings popover would render a no-op "Open VS Code Settings" button in
  // the Tauri desktop app.
  const openHostSettings =
    typeof host.openSettings === 'function' ? hostOpenSettings : undefined;

  const pushToast = useCallback(
    (kind: string, message: string, details?: string, action?: ToastAction) => {
      setToasts((prev) => [...prev, makeToast(kind, message, details, action)].slice(-8));
    },
    [],
  );

  const reportError = useCallback((error: unknown) => {
    setToasts((prev) => [...prev, toastFromError(error)].slice(-8));
  }, []);

  /** Invalidate any status fetch still tied to the previous snapshot. */
  const invalidateStatus = useCallback((id: string) => {
    statusRequestRef.current[id] = (statusRequestRef.current[id] ?? 0) + 1;
    statusInFlightRef.current[id] = false;
  }, []);

  /** Fetch working-tree status off the paint path and merge into one tab. */
  const loadStatus = useCallback(
    async (id: string, path: string) => {
      if (statusInFlightRef.current[id]) return;
      const requestId = (statusRequestRef.current[id] ?? 0) + 1;
      statusRequestRef.current[id] = requestId;
      statusInFlightRef.current[id] = true;
      try {
        const status = await api.getStatus(path);
        if (requestId !== statusRequestRef.current[id] || !tabExists(id)) return;
        updateTabs((prev) =>
          prev.map((tab) =>
            tab.id === id && tab.snapshot
              ? { ...tab, snapshot: { ...tab.snapshot, status } }
              : tab,
          ),
        );
      } catch (error) {
        if (requestId !== statusRequestRef.current[id]) return;
        reportError(error);
      } finally {
        // A superseded request must not clear the in-flight flag of the newer
        // one that replaced it.
        if (requestId === statusRequestRef.current[id]) {
          if (tabExists(id)) statusInFlightRef.current[id] = false;
          else delete statusInFlightRef.current[id];
        }
      }
    },
    [reportError, tabExists, updateTabs],
  );

  /** Called when the Changes tab opens or Mod+Enter is pressed. */
  const ensureStatus = useCallback(
    (id?: string) => {
      const tabId = id ?? activeTabIdRef.current;
      const tab = tabsRef.current.find((item) => item.id === tabId);
      if (!tab?.repoPath || !tab.snapshot || tab.snapshot.status) return;
      void loadStatus(tabId, tab.repoPath);
    },
    [loadStatus],
  );

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((toast) => toast.id !== id));
  }, []);

  const selectCommit = useCallback(
    (hash: string | null) => updateTab(activeTabIdRef.current, { selectedHash: hash }),
    [updateTab],
  );

  const setDetailTab = useCallback(
    (tab: DetailTab) => {
      updateTab(activeTabIdRef.current, { detailTab: tab });
      // Opening Changes (or pressing Mod+Enter) asks for status if it is still
      // pending, without blocking the render of the tab itself.
      if (tab === 'changes') ensureStatus();
    },
    [ensureStatus, updateTab],
  );

  /** Refresh one tab by id. Used by the active tab and the background poll. */
  const load = useCallback(
    async (
      tabId: string,
      path: string,
      overrides?: {
        scope?: HistoryScope;
        limit?: number;
        anchorHash?: string | null;
        searchFilter?: CommitSearchFilter;
      },
    ) => {
      const requestId = (requestIdRef.current[tabId] ?? 0) + 1;
      requestIdRef.current[tabId] = requestId;
      // Every load (refresh, scope switch, mutation refresh, poll or the
      // debounced search itself) supersedes a pending search. Without this a
      // timer started just before a scope switch would reload the old scope.
      cancelPendingSearch(tabId);
      // A refresh/reopen replaces the window, so any page append or status
      // fetch already in flight must be discarded instead of landing later.
      loadMoreRequestRef.current[tabId] = (loadMoreRequestRef.current[tabId] ?? 0) + 1;
      invalidateStatus(tabId);
      const appendToken = loadMoreRequestRef.current[tabId];
      beginRequest(tabId);
      try {
        const tab = tabsRef.current.find((item) => item.id === tabId);
        const loadedCount = tab?.snapshot?.commits.length ?? 0;
        // The configured page size is a property of the tab, not of the
        // snapshot: a refresh may ask for a deeper window, but the next
        // "Load more" click must stay at this chunk size (GIT-62).
        const pageSize = tab?.historyLimit ?? DEFAULT_HISTORY_LIMIT;
        // Refresh keeps the depth the user paged to, capped at the backend's
        // maximum, and keeps the active scope. A refresh is a fresh read, so
        // it walks from HEAD rather than the old paging anchor.
        const limit =
          overrides?.limit ?? Math.min(MAX_HISTORY_LIMIT, Math.max(pageSize, loadedCount));
        // Search filters belong to the tab, so a refresh, scope switch or
        // debounced search all re-run the same query (GIT-73). An override lets
        // the clear action bypass a pending debounce with an empty filter.
        const filter = overrides?.searchFilter ?? tab?.searchFilter ?? EMPTY_SEARCH_FILTER;
        const snap = await api.getSnapshot(path, {
          scope: overrides?.scope ?? tab?.historyScope ?? 'currentBranch',
          limit,
          anchorHash: overrides?.anchorHash ?? null,
          query: filter.query || null,
          author: filter.author || null,
          pathFilter: filter.path || null,
          // The working-tree scan is moved off the snapshot's critical path.
          includeStatus: false,
        });
        if (requestId !== requestIdRef.current[tabId] || !tabExists(tabId)) return;
        const current = tabsRef.current.find((item) => item.id === tabId);
        if (!current) return;
        const nextPath = snap.path || path;
        // A refresh asks for `includeStatus: false`. Keep the status already
        // shown for THIS repo while the standalone fetch is in flight so the
        // staging selections and the commit composer do not flicker/reset.
        // A tab reopened on another repo must never inherit the old status.
        const sameRepo = current.repoPath === nextPath && current.snapshot?.path === snap.path;
        const carriedStatus = sameRepo ? current.snapshot?.status ?? null : null;
        updateTabs((prev) =>
          prev.map((item) =>
            item.id === tabId
              ? {
                  ...item,
                  snapshot: carriedStatus ? { ...snap, status: carriedStatus } : snap,
                  repoPath: nextPath,
                  selectedHash: defaultHash(snap, current.selectedHash),
                  ...paginationFromSnapshot(snap),
                  // The snapshot reports the expanded refresh depth; keep the
                  // tab's configured page size instead of inflating it.
                  historyLimit: pageSize,
                  loadingMore: false,
                }
              : item,
          ),
        );
        if (snap.status == null) void loadStatus(tabId, nextPath);
      } catch (error) {
        if (requestId !== requestIdRef.current[tabId]) return;
        reportError(error);
        // Keep the last good snapshot; clearing it while a path remains set
        // would flip the workspace to EmptyState and retrigger loading. This
        // refresh cancelled a page append, so its lock must be released even
        // though the refresh itself failed.
        if (loadMoreRequestRef.current[tabId] === appendToken) releaseLoadMore(tabId);
      } finally {
        if (tabExists(tabId)) endRequest(tabId);
      }
    },
    [
      beginRequest,
      cancelPendingSearch,
      endRequest,
      invalidateStatus,
      loadStatus,
      releaseLoadMore,
      reportError,
      tabExists,
      updateTabs,
    ],
  );

  /**
   * A single cheap external-change check for one tab: refresh only when the
   * backend reports a real change. Used by polling and by tab/visibility
   * returns in place of an unconditional full `load()` (GIT-65).
   */
  const checkTab = useCallback(
    async (id: string) => {
      const tab = tabsRef.current.find((item) => item.id === id);
      if (!tab?.repoPath || tab.loading || pollInFlightRef.current[id]) return;
      if ((inFlightRef.current[id] ?? 0) > 0) return;
      pollInFlightRef.current[id] = true;
      const requestIdAtStart = requestIdRef.current[id] ?? 0;
      const path = tab.repoPath;
      // A tab auto-opened from workspace folders never went through `load`, so
      // it has no snapshot or request id and must load unconditionally.
      const hasSnapshot = Boolean(tab.snapshot);
      try {
        const changed = hasSnapshot ? await api.checkExternalChanges(path) : true;
        if (
          changed &&
          tabExists(id) &&
          (inFlightRef.current[id] ?? 0) === 0 &&
          (requestIdRef.current[id] ?? 0) === requestIdAtStart
        ) {
          void load(id, path);
        }
      } catch {
        // A transient watcher error must never break polling or navigation.
      } finally {
        if (tabExists(id)) pollInFlightRef.current[id] = false;
        else delete pollInFlightRef.current[id];
      }
    },
    [load, tabExists],
  );

  const checkActiveTab = useCallback(() => checkTab(activeTabIdRef.current), [checkTab]);

  /** Switch the active tab between HEAD-only and all-refs history (GIT-62). */
  const setHistoryScope = useCallback(
    async (scope: HistoryScope) => {
      const tab = tabsRef.current.find((item) => item.id === activeTabIdRef.current);
      if (!tab?.repoPath || tab.historyScope === scope) return;
      // Do not mutate scope/hasMore up front: `load` applies the new scope only
      // once its snapshot succeeds, and reports the error itself. A failed
      // switch therefore leaves the old window, toggle and footer untouched.
      // Pass the configured page size (not the loaded depth) for page 1.
      await load(tab.id, tab.repoPath, {
        scope,
        limit: tab.historyLimit,
        anchorHash: null,
      });
    },
    [load],
  );

  /** Append one page of history to a tab, deduping by hash (GIT-62). */
  const loadMore = useCallback(
    async (tabId: string) => {
      const current = tabsRef.current;
      const tab = current.find((item) => item.id === tabId);
      if (!tab?.repoPath || !tab.snapshot || !tab.hasMoreCommits || tab.loadingMore) return;
      // Claim the page synchronously through the ref. React's state update is
      // asynchronous, so without this a second click in the same tick would
      // pass the guard and issue a duplicate request.
      updateTabs((prev) =>
        prev.map((item) => (item.id === tabId ? { ...item, loadingMore: true } : item)),
      );
      const requestId = (loadMoreRequestRef.current[tabId] ?? 0) + 1;
      loadMoreRequestRef.current[tabId] = requestId;
      try {
        const page = await api.getHistoryPage(tab.repoPath, {
          limit: tab.historyLimit,
          skip: tab.snapshot.commits.length,
          scope: tab.historyScope,
          anchorHash: tab.historyAnchor,
          query: tab.searchFilter.query || null,
          author: tab.searchFilter.author || null,
          pathFilter: tab.searchFilter.path || null,
        });
        if (requestId !== loadMoreRequestRef.current[tabId] || !tabExists(tabId)) return;
        // Build the next window from the committed ref, not from React's
        // pending state, so a concurrent tab transition is never overwritten.
        updateTabs((prev) =>
          prev.map((item) => {
            if (item.id !== tabId || !item.snapshot) return item;
            const seen = new Set(item.snapshot.commits.map((commit) => commit.hash));
            const fresh = (page.commits ?? []).filter((commit) => !seen.has(commit.hash));
            const decorations = { ...item.snapshot.decorations };
            for (const [hash, incoming] of Object.entries(page.decorations ?? {})) {
              const existing = decorations[hash] ?? [];
              const keys = new Set(existing.map(decorationKey));
              const additions = (incoming ?? []).filter(
                (decoration) => !keys.has(decorationKey(decoration)),
              );
              if (additions.length > 0) decorations[hash] = [...existing, ...additions];
            }
            return {
              ...item,
              snapshot: {
                ...item.snapshot,
                commits: [...item.snapshot.commits, ...fresh],
                decorations,
                hasMoreCommits: page.hasMore,
              },
              hasMoreCommits: page.hasMore,
              historyAnchor: page.anchor ?? item.historyAnchor,
              loadingMore: false,
            };
          }),
        );
      } catch (error) {
        if (requestId !== loadMoreRequestRef.current[tabId]) return;
        reportError(error);
        releaseLoadMore(tabId);
      }
    },
    [releaseLoadMore, reportError, tabExists, updateTabs],
  );

  // GIT-73: typing updates the tab's filter immediately (the input stays
  // responsive) but the history reload is debounced. Each keystroke bumps the
  // tab's request generation, so a timer or response from an older filter is
  // discarded instead of replacing a newer result.
  const setSearchFilter = useCallback(
    (patch: Partial<CommitSearchFilter>) => {
      const tabId = activeTabIdRef.current;
      const tab = tabsRef.current.find((item) => item.id === tabId);
      if (!tab) return;
      updateTabs((prev) =>
        prev.map((item) =>
          item.id === tabId
            ? { ...item, searchFilter: { ...item.searchFilter, ...patch } }
            : item,
        ),
      );
      searchRequestRef.current[tabId] = (searchRequestRef.current[tabId] ?? 0) + 1;
      const requestId = searchRequestRef.current[tabId];
      if (searchTimerRef.current[tabId]) window.clearTimeout(searchTimerRef.current[tabId]);
      // No repository open yet: keep the filter for when one is loaded, but do
      // not issue a request for a path we do not have.
      if (!tab.repoPath) return;
      searchTimerRef.current[tabId] = window.setTimeout(() => {
        if (requestId !== searchRequestRef.current[tabId]) return;
        delete searchTimerRef.current[tabId];
        const current = tabsRef.current.find((item) => item.id === tabId);
        if (!current?.repoPath) return;
        // A search is always page 1 at the configured size, never the deeper
        // depth the user may have paged to before typing.
        void load(tabId, current.repoPath, {
          limit: current.historyLimit,
          anchorHash: null,
        });
      }, 250);
    },
    [load, updateTabs],
  );

  const clearSearchFilter = useCallback(() => {
    const tabId = activeTabIdRef.current;
    const tab = tabsRef.current.find((item) => item.id === tabId);
    if (!tab) return;
    if (searchTimerRef.current[tabId]) window.clearTimeout(searchTimerRef.current[tabId]);
    delete searchTimerRef.current[tabId];
    searchRequestRef.current[tabId] = (searchRequestRef.current[tabId] ?? 0) + 1;
    updateTabs((prev) =>
      prev.map((item) =>
        item.id === tabId ? { ...item, searchFilter: { ...EMPTY_SEARCH_FILTER } } : item,
      ),
    );
    // Clearing restores the plain window immediately rather than after a debounce.
    if (tab.repoPath) {
      void load(tabId, tab.repoPath, {
        limit: tab.historyLimit,
        anchorHash: null,
        searchFilter: EMPTY_SEARCH_FILTER,
      });
    }
  }, [load, updateTabs]);

  const refresh = useCallback(async () => {
    const tab = tabsRef.current.find((item) => item.id === activeTabIdRef.current);
    if (tab?.repoPath) await load(tab.id, tab.repoPath);
  }, [load]);

  // A mutation must refresh the tab it started in, not whichever tab happens
  // to be active when the async git command finally resolves.
  const refreshTab = useCallback(
    async (id: string) => {
      const tab = tabsRef.current.find((item) => item.id === id);
      if (tab?.repoPath) await load(id, tab.repoPath);
    },
    [load],
  );

  /** Apply a mutation's single returned snapshot without a second refresh. */
  const applySnapshot = useCallback(
    (id: string, snapshot: RepoSnapshot, originPath: string) => {
      const current = tabsRef.current.find((item) => item.id === id);
      // The tab may have been switched to a different repo while the mutation
      // was in flight. Never land another repo's result on it, and do not
      // cancel the status fetch the new repo may already have started.
      if (!current || current.repoPath !== originPath) return;
      invalidateStatus(id);
      const nextPath = snapshot.path || current.repoPath;
      updateTabs((prev) =>
        prev.map((item) =>
          item.id === id
            ? {
                ...item,
                snapshot,
                repoPath: nextPath,
                selectedHash: defaultHash(snapshot, current.selectedHash),
                ...paginationFromSnapshot(snapshot),
                loadingMore: false,
              }
            : item,
        ),
      );
      if (snapshot.status == null) void loadStatus(id, nextPath || '');
    },
    [invalidateStatus, loadStatus, updateTabs],
  );

  /** Staging only changes the index: merge status, leave history/refs intact. */
  const applyStatus = useCallback(
    (id: string, status: WorkingTreeStatus, originPath: string) => {
      const current = tabsRef.current.find((item) => item.id === id);
      if (!current || current.repoPath !== originPath) return;
      // A getStatus started before this staging command may still be in flight;
      // supersede it so its older result cannot overwrite this fresh status.
      invalidateStatus(id);
      updateTabs((prev) =>
        prev.map((item) =>
          item.id === id && item.snapshot
            ? { ...item, snapshot: { ...item.snapshot, status } }
            : item,
        ),
      );
    },
    [invalidateStatus, updateTabs],
  );

  const selectTab = useCallback(
    (id: string) => {
      if (id === activeTabIdRef.current || !tabExists(id)) return;
      setActiveTabId(id);
      // Returning to a tab only refreshes if something actually changed.
      void checkTab(id);
    },
    [checkTab, tabExists],
  );

  const closeTab = useCallback(
    (id: string) => {
      const current = tabsRef.current;
      const index = current.findIndex((tab) => tab.id === id);
      if (index < 0) return;

      // Release per-tab bookkeeping even when the tab is being replaced.
      delete requestIdRef.current[id];
      delete inFlightRef.current[id];
      delete pollInFlightRef.current[id];
      delete loadMoreRequestRef.current[id];
      delete statusRequestRef.current[id];
      delete statusInFlightRef.current[id];
      if (searchTimerRef.current[id]) window.clearTimeout(searchTimerRef.current[id]);
      delete searchTimerRef.current[id];
      delete searchRequestRef.current[id];

      if (current.length === 1) {
        const fresh = makeTab(configRef.current);
        updateTabs(() => [fresh]);
        setActiveTabId(fresh.id);
        return;
      }
      const remaining = current.filter((tab) => tab.id !== id);
      updateTabs(() => remaining);
      if (activeTabIdRef.current === id) {
        const neighbour = remaining[Math.min(index, remaining.length - 1)];
        setActiveTabId(neighbour.id);
      }
    },
    [updateTabs],
  );

  const newTab = useCallback(() => {
    const tab = makeTab(configRef.current);
    // Update the ref now: callers that create several tabs in one turn (e.g.
    // workspace folder auto-open) must not race on React's async state update.
    updateTabs((prev) => [...prev, tab]);
    setActiveTabId(tab.id);
    return tab.id;
  }, [updateTabs]);

  const openRepo = useCallback(
    async (path: string, targetTabId?: string) => {
      const target = path.trim();
      if (!target) {
        pushToast('error', 'Enter a path to a Git repository.');
        return;
      }
      const tabId = targetTabId ?? activeTabIdRef.current;
      const currentTab = tabsRef.current.find((tab) => tab.id === tabId);
      const wasEmpty = !currentTab?.repoPath;
      const sameRepo = !!currentTab?.repoPath && rootKey(currentTab.repoPath) === rootKey(target);
      const requestId = (requestIdRef.current[tabId] ?? 0) + 1;
      requestIdRef.current[tabId] = requestId;
      // A pending debounce from the previous repo must not fire against the new
      // one after the reopen has replaced the window.
      cancelPendingSearch(tabId);
      loadMoreRequestRef.current[tabId] = (loadMoreRequestRef.current[tabId] ?? 0) + 1;
      invalidateStatus(tabId);
      const appendToken = loadMoreRequestRef.current[tabId];
      beginRequest(tabId);
      try {
        // A different repository must not inherit the old repo's search query,
        // author or path filter; those paths may not even exist in the new repo.
        const previousFilter = currentTab?.searchFilter ?? EMPTY_SEARCH_FILTER;
        const hasFilter = !!(previousFilter.query || previousFilter.author || previousFilter.path);
        const openingFilter = sameRepo && currentTab ? previousFilter : EMPTY_SEARCH_FILTER;
        if (!sameRepo && hasFilter) {
          updateTab(tabId, { searchFilter: { ...EMPTY_SEARCH_FILTER } });
        }
        const result = await api.openRepository(target, {
          limit: configRef.current.pageSize,
          scope: configRef.current.defaultScope,
          query: openingFilter.query || null,
          author: openingFilter.author || null,
          pathFilter: openingFilter.path || null,
          includeStatus: false,
        });
        if (requestId !== requestIdRef.current[tabId] || !tabExists(tabId)) return;
        const snap = snapshotFrom(result);
        // A successful open (including focusing a duplicate tab) refreshes the
        // MRU with the backend's canonical root and display name (GIT-79).
        if (snap?.path) recordRecent(snap.path, snap.name ?? '');
        // Compare only AFTER the backend resolves the canonical root: a
        // subdirectory, symlink or trailing slash must not create a duplicate
        // tab (two tabs would fight over the same Tauri watcher).
        const canonical = snap?.path || target;
        const root = rootKey(canonical);
        const duplicate = tabsRef.current.find(
          (tab) =>
            tab.id !== tabId &&
            (tab.repoPath === canonical ||
              tab.snapshot?.path === canonical ||
              (!!root &&
                (rootKey(tab.repoPath) === root || rootKey(tab.snapshot?.path) === root))),
        );
        if (duplicate) {
          // A freshly created "+" tab must not be left dangling behind.
          if (wasEmpty) closeTab(tabId);
          else if (loadMoreRequestRef.current[tabId] === appendToken) releaseLoadMore(tabId);
          selectTab(duplicate.id);
          return;
        }
        if (snap) {
          updateTabs((prev) =>
            prev.map((item) =>
              item.id === tabId
                ? {
                    ...item,
                    snapshot: snap,
                    repoPath: canonical,
                    selectedHash: defaultHash(snap, null),
                    detailTab: 'inspector' as DetailTab,
                    ...paginationFromSnapshot(snap),
                    loadingMore: false,
                  }
                : item,
            ),
          );
          if (snap.status == null) void loadStatus(tabId, canonical);
        } else {
          updateTab(tabId, { repoPath: target });
          void load(tabId, target);
        }
      } catch (error) {
        if (requestId !== requestIdRef.current[tabId]) return;
        reportError(error);
        // The reopen cancelled any page append; don't leave its lock held.
        if (loadMoreRequestRef.current[tabId] === appendToken) releaseLoadMore(tabId);
      } finally {
        if (tabExists(tabId)) endRequest(tabId);
      }
    },
    [
      beginRequest,
      cancelPendingSearch,
      closeTab,
      endRequest,
      invalidateStatus,
      load,
      loadStatus,
      pushToast,
      recordRecent,
      releaseLoadMore,
      reportError,
      selectTab,
      tabExists,
      updateTab,
      updateTabs,
    ],
  );

  const openRepoInNewTab = useCallback(
    async (path: string) => {
      const target = path.trim();
      if (!target) return;
      const key = rootKey(target);
      // The sidebar can show a worktree already open in another tab. Focus it
      // instead of spawning a duplicate; `openRepo` still covers roots whose
      // canonical spelling differs from the path shown in the worktree list.
      const existing = key
        ? tabsRef.current.find(
            (tab) => rootKey(tab.repoPath) === key || rootKey(tab.snapshot?.path) === key,
          )
        : undefined;
      if (existing) {
        // Focusing an existing tab is still an open of that repo: keep the MRU
        // fresh and deduped, matching openRepo's duplicate-tab path.
        const canonical = existing.repoPath || existing.snapshot?.path || target;
        if (canonical) recordRecent(canonical, existing.snapshot?.name ?? '');
        selectTab(existing.id);
        return;
      }
      const tabId = newTab();
      await openRepo(target, tabId);
    },
    [newTab, openRepo, recordRecent, selectTab],
  );

  // Poll ONLY the active tab, and only while both the window/document and (in
  // VS Code) the webview panel are visible. A zero interval or an auto-refresh
  // toggle disables polling entirely (GIT-65).
  useEffect(() => {
    const { autoRefresh, pollIntervalSeconds } = config;
    if (!autoRefresh || pollIntervalSeconds <= 0) return;
    const timer = window.setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      if (!webviewVisibleRef.current) return;
      void checkActiveTab();
    }, pollIntervalSeconds * 1000);
    return () => window.clearInterval(timer);
  }, [config.autoRefresh, config.pollIntervalSeconds, checkActiveTab]);

  // Returning to a visible window/document does one cheap check instead of a
  // blind full reload, matching the tab-switch and webview-return behaviour.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVisibility = () => {
      if (!document.hidden && webviewVisibleRef.current) void checkActiveTab();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [checkActiveTab]);

  // A compact signature of the persistable session. Tabs change on every
  // loading/status update, so writing on `tabs` itself would thrash storage.
  const sessionKey = useMemo(() => {
    const paths = tabs.map((tab) => tab.repoPath ?? tab.snapshot?.path ?? '');
    const savedPaths = paths.filter(Boolean);
    const activePath = paths[tabs.findIndex((tab) => tab.id === activeTabId)] ?? '';
    return JSON.stringify({
      paths: savedPaths,
      activeIndex: Math.max(0, savedPaths.indexOf(activePath)),
    });
  }, [tabs, activeTabId]);

  // GIT-79: restore the previous desktop tab session once on mount. Each saved
  // path is validated first, so deleted or non-Git directories are skipped
  // silently instead of leaving broken tabs or blocking startup with a toast.
  useEffect(() => {
    if (sessionRestoreRef.current) return;
    sessionRestoreRef.current = (async () => {
      try {
        if (host.kind !== 'tauri' || !configRef.current.restoreTabs) return;
        const saved = parseSession(host.getStoredValue(SESSION_STORAGE_KEY));
        if (!saved) return;

        const entries: Array<{ path: string; tab: RepoTab }> = [];
        const seen = new Set<string>();
        let restoredActive: number | null = null;
        for (let i = 0; i < saved.paths.length; i += 1) {
          const stored = saved.paths[i];
          try {
            const validation = await api.validatePath(stored);
            if (!validation?.valid) continue;
            const path = validation.root || validation.path || stored;
            // Two saved spellings of the same root (symlink / trailing slash)
            // must not create duplicate tabs competing over one watcher.
            const key = rootKey(path);
            if (key && seen.has(key)) continue;
            if (key) seen.add(key);
            // Track where the saved active repo lands after earlier entries
            // are dropped; only fall back to clamping if it was itself invalid.
            if (i === saved.activeIndex && restoredActive === null) {
              restoredActive = entries.length;
            }
            const tab = makeTab(configRef.current);
            entries.push({ path, tab: { ...tab, repoPath: path, loading: true } });
          } catch {
            // Missing / non-Git directories are dropped without a toast.
          }
        }
        if (entries.length === 0) return;
        // If the user opened a repo while validation was in flight, their
        // action wins: never replace live tabs with a stale session.
        const current = tabsRef.current;
        if (
          current.length !== 1 ||
          !!current[0].repoPath ||
          !!current[0].snapshot ||
          current[0].loading
        ) {
          return;
        }
        const active = restoredActive ?? Math.min(Math.max(0, saved.activeIndex), entries.length - 1);
        updateTabs(() => entries.map((entry) => entry.tab));
        setActiveTabId(entries[active].tab.id);
        for (const entry of entries) void load(entry.tab.id, entry.path);
      } finally {
        setSessionReady(true);
      }
    })();
  }, [load, updateTabs]);

  useEffect(() => {
    // With restoreTabs disabled we skip the restore effect but still flip
    // sessionReady; writing the empty live tab list here would erase the saved
    // session, so toggling the setting back on would lose the previous tabs.
    if (host.kind !== 'tauri' || !sessionReady || !config.restoreTabs) return;
    try {
      host.setStoredValue(SESSION_STORAGE_KEY, sessionKey);
    } catch {
      // Storage may be unavailable; tabs stay live in memory.
    }
  }, [sessionKey, sessionReady, config.restoreTabs]);

  // The VS Code host pushes its workspace folders on startup. Handle them one
  // at a time: validate first so a non-Git folder never creates a tab or an
  // error toast, deduplicate by the canonical root reported by the backend,
  // and leave the FIRST valid repository tab active. A ref keeps the set of
  // opened roots stable across StrictMode remounts and duplicate pushes.
  const openedRootsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!host.subscribeHostEvents) return;
    let disposed = false;
    // GIT-107: keep the root key of the most recent `focusRepo` request so an
    // in-flight `workspaceFolders` loop cannot snap selection back to the first
    // repository after the user clicked another one.
    let requestedFocusKey: string | null = null;

    const unsubscribe = host.subscribeHostEvents((event) => {
      if (disposed) return;

      if (event.type === 'config') {
        const incoming: Partial<AppConfig> = {};
        if (typeof event.config.pageSize === 'number') incoming.pageSize = event.config.pageSize;
        if (typeof event.config.pollIntervalSeconds === 'number') {
          incoming.pollIntervalSeconds = event.config.pollIntervalSeconds;
          // VS Code's interval is authoritative: a positive value enables
          // polling, zero disables it, regardless of the in-app checkbox.
          incoming.autoRefresh = event.config.pollIntervalSeconds > 0;
        }
        const scope = scopeFromHost(event.config.defaultHistoryScope);
        if (scope) incoming.defaultScope = scope;
        if (isPullStrategy(event.config.defaultPullStrategy)) {
          incoming.defaultPullStrategy = event.config.defaultPullStrategy;
        }
        // VS Code settings are authoritative; don't write them back to state.
        applyConfig(incoming, false);
        return;
      }

      if (event.type === 'visibility') {
        webviewVisibleRef.current = event.visible;
        if (event.visible) void checkActiveTab();
        return;
      }

      // GIT-107: VS Code's sidebar can request a specific repository. Focus an
      // existing tab by root key, or open it if it is not loaded yet.
      if (event.type === 'focusRepo') {
        const target = event.path.trim();
        if (!target) return;
        const key = rootKey(target);
        requestedFocusKey = key;
        const existing = key
          ? tabsRef.current.find(
              (tab) => rootKey(tab.repoPath) === key || rootKey(tab.snapshot?.path) === key,
            )
          : undefined;
        if (existing) setActiveTabId(existing.id);
        else void openRepo(target);
        return;
      }

      if (event.type !== 'workspaceFolders') return;

      void (async () => {
        let firstTabId: string | null = null;
        let focusedTabId: string | null = null;

        for (const folder of event.folders) {
          if (disposed) return;
          const path = folder.trim();
          if (!path) continue;

          // Validate BEFORE touching the tab strip. A folder that isn't a Git
          // repository is skipped silently — no toast, no dangling empty tab.
          let fetched: RepoSnapshot | null = null;
          try {
            fetched = snapshotFrom(
              await api.openRepository(path, {
                limit: configRef.current.pageSize,
                scope: configRef.current.defaultScope,
                includeStatus: false,
              }),
            );
          } catch {
            continue;
          }
          if (disposed || !fetched) continue;

          const snapshot = fetched;
          const canonical = snapshot.path || path;
          const key = rootKey(canonical);
          if (!key || openedRootsRef.current.has(key)) continue;

          // Workspace folders are opened directly through openRepository rather
          // than openRepo, so record the MRU here as well (deduped by rootKey)
          // or the recent-repositories list stays empty for VS Code users.
          recordRecent(canonical, snapshot.name ?? '');

          // An already-open tab for this root wins; don't duplicate it.
          const existing = tabsRef.current.find(
            (tab) =>
              rootKey(tab.repoPath) === key || rootKey(tab.snapshot?.path) === key,
          );
          if (existing) {
            openedRootsRef.current.add(key);
            if (!firstTabId) firstTabId = existing.id;
            if (requestedFocusKey && key === requestedFocusKey) focusedTabId = existing.id;
            continue;
          }

          // Reuse the initial empty tab for the first repository, then add
          // fresh ones. Commit state and ref together so the next iteration
          // cannot observe a stale tab list.
          let tabId: string;
          const empty = tabsRef.current.find(
            (tab) => !tab.repoPath && !tab.snapshot && !tab.loading,
          );
          if (empty) {
            tabId = empty.id;
          } else {
            const fresh = makeTab(configRef.current);
            updateTabs((prev) => [...prev, fresh]);
            tabId = fresh.id;
          }

          // The snapshot is already here — no second RPC, no request races.
          invalidateStatus(tabId);
          updateTabs((prev) =>
            prev.map((tab) =>
              tab.id === tabId
                ? {
                    ...tab,
                    snapshot,
                    repoPath: canonical,
                    selectedHash: defaultHash(snapshot, null),
                    detailTab: 'inspector' as DetailTab,
                    loading: false,
                    ...paginationFromSnapshot(snapshot),
                    loadingMore: false,
                  }
                : tab,
            ),
          );
          if (snapshot.status == null) void loadStatus(tabId, canonical);

          openedRootsRef.current.add(key);
          if (!firstTabId) firstTabId = tabId;
          if (requestedFocusKey && key === requestedFocusKey) focusedTabId = tabId;
        }

        // A sidebar focus request wins over the first-folder default, even
        // when its `openRepo` RPC is still in flight.
        if (!disposed) {
          if (requestedFocusKey) {
            if (focusedTabId) setActiveTabId(focusedTabId);
          } else if (firstTabId) {
            setActiveTabId(firstTabId);
          }
        }
      })();
    });

    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [applyConfig, checkActiveTab, invalidateStatus, loadStatus, openRepo, recordRecent, updateTabs]);

  const value = useMemo<AppState>(
    () => ({
      tabs,
      activeTabId,
      activeTab,
      repoPath: activeTab.repoPath,
      snapshot: activeTab.snapshot,
      loading: activeTab.loading,
      toasts,
      selectedHash: activeTab.selectedHash,
      detailTab: activeTab.detailTab,
      historyScope: activeTab.historyScope,
      historyLimit: activeTab.historyLimit,
      hasMoreCommits: activeTab.hasMoreCommits,
      loadingMore: activeTab.loadingMore,
      historyAnchor: activeTab.historyAnchor,
      searchFilter: activeTab.searchFilter,
      setSearchFilter,
      clearSearchFilter,
      config,
      setConfig: applyConfig,
      recentRepos,
      removeRecentRepo,
      clearRecentRepos,
      openHostSettings,
      refresh,
      refreshTab,
      applyStatus,
      applySnapshot,
      ensureStatus,
      setHistoryScope,
      loadMore,
      openRepo,
      openRepoInNewTab,
      newTab,
      closeTab,
      selectTab,
      setDetailTab,
      pushToast,
      dismissToast,
      selectCommit,
    }),
    [
      tabs,
      activeTabId,
      activeTab,
      toasts,
      config,
      applyConfig,
      recentRepos,
      removeRecentRepo,
      clearRecentRepos,
      openHostSettings,
      refresh,
      refreshTab,
      applyStatus,
      applySnapshot,
      ensureStatus,
      setHistoryScope,
      loadMore,
      setSearchFilter,
      clearSearchFilter,
      openRepo,
      openRepoInNewTab,
      newTab,
      closeTab,
      selectTab,
      setDetailTab,
      pushToast,
      dismissToast,
      selectCommit,
    ],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppState {
  const context = useContext(AppContext);
  if (!context) throw new Error('useApp must be used inside <AppProvider>.');
  return context;
}
