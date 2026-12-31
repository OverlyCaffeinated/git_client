import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import * as api from './api';
import { host } from './host';
import { useApp, type RepoTab } from './store';
import { rootKey } from './path';
import type {
  ConflictResolution,
  CreateWorktreeOptions,
  DiscardOptions,
  FileDiff,
  FileDiffSummary,
  GitCommandLogEntry,
  GraphConnection,
  GraphLayout,
  GraphRow,
  OperationOutcome,
  PullStrategy,
  RemoteInfo,
  RepoCommitConfig,
  RepoSnapshot,
  ResetMode,
  SubmoduleInfo,
  ToastAction,
  WorkingTreeStatus,
} from './types';
import { redactCredentials } from './redact';
import { conflictCount, operationLabel } from './operation';
import {
  CENTER_MIN,
  clamp,
  fitWidths,
  layoutOverhead,
  LEFT_MAX,
  LEFT_MIN,
  LEFT_VISIBLE_KEY,
  LEFT_WIDTH_KEY,
  LAYOUT_BUFFER,
  RIGHT_MAX,
  RIGHT_MIN,
  RIGHT_VISIBLE_KEY,
  RIGHT_WIDTH_KEY,
  storedBoolean,
  workspaceGridColumns,
} from './paneLayout';

import { TopBar, type SyncOperation } from './components/TopBar';
import {
  DEFAULT_REMOTE,
  forcePushWarning,
  isNonFastForward,
  pushOptionsFor,
  remoteChoices,
} from './components/pushMenu';
import { Sidebar } from './components/Sidebar';
import { Timeline } from './components/Timeline';
import { Inspector } from './components/Inspector';
import { DiffView } from './components/DiffView';
import { apiDiffOptions, useDiffOptions } from './components/diffOptions';
import { StagingPanel } from './components/StagingPanel';
import { ConflictResolverModal } from './components/ConflictResolverModal';
import { BlameModal } from './components/BlameModal';
import { CommitComposer } from './components/CommitComposer';
import { EmptyState } from './components/EmptyState';
import { CloneRepoDialog } from './components/CloneRepoDialog';
import { InitRepoDialog } from './components/InitRepoDialog';
import { TabBar } from './components/TabBar';
import { ErrorToasts } from './components/ErrorToasts';
import { ShortcutsOverlay } from './components/ShortcutsOverlay';
import { BranchNameDialog } from './components/BranchNameDialog';
import { WorktreeCreateDialog } from './components/WorktreeCreateDialog';
import { StashDialog } from './components/StashDialog';
import { ConfirmDialog } from './components/ConfirmDialog';
import { TagDialog } from './components/TagDialog';
import { DeleteTagDialog, performTagDelete } from './components/tagDelete';
import { ResetDialog } from './components/ResetDialog';
import { SquashCommitsDialog } from './components/SquashCommitsDialog';
import { squashRange } from './components/commitMenu';
import { FullDiffModal, type FullDiffSource } from './components/FullDiffModal';
import { FileHistoryModal } from './components/FileHistoryModal';
import { ReflogModal } from './components/ReflogModal';
import { CommandPalette } from './components/CommandPalette';
import { CommandLogDrawer } from './components/CommandLogDrawer';
import { MAX_COMMAND_LOG_ENTRIES, performClearCommandLog } from './components/commandLog';
import { InteractiveRebaseModal } from './components/InteractiveRebaseModal';
import { RemoteManagerModal } from './components/RemoteManagerModal';
import { SetUpstreamDialog } from './components/SetUpstreamDialog';
import { buildCommands, type PaletteAction } from './components/paletteCore';
import { decreaseFontScale, increaseFontScale, resetFontScale } from './fontSize';
import { setThemePreference } from './theme';
import {
  checkForAppUpdate,
  dismissUpdateBanner,
  formatUpdateProgress,
  getUpdateState,
  installAvailableUpdate,
  isUpdateBannerVisible,
  relaunchAfterUpdate,
  subscribeUpdate,
} from './updater';
import { stashMessage } from './components/stashes';
import type { PatchRequest } from './components/patchBuilder';
import { useShortcuts } from './hooks/useShortcuts';
import { detectMacPlatform } from './hooks/shortcutPolicy';

interface ErrorLike {
  kind?: unknown;
  message?: unknown;
  hint?: unknown;
  details?: unknown;
  friendly?: unknown;
}

/** Concise palette/tab label: snapshot name, path basename or "New Tab". */
function tabLabel(tab: RepoTab): string {
  if (tab.snapshot?.name) return tab.snapshot.name;
  const path = tab.repoPath ?? tab.snapshot?.path;
  if (!path) return 'New Tab';
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

function errorText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function asError(error: unknown): ErrorLike {
  return error && typeof error === 'object' ? (error as ErrorLike) : {};
}

function errorMessage(error: unknown): string {
  const err = asError(error);
  const message =
    errorText(err.friendly) ??
    errorText(err.message) ??
    (typeof error === 'string' ? error : 'The operation could not be completed.');
  // GIT-90: never show credentials embedded in an authenticated remote URL.
  return redactCredentials(message);
}

function errorDetails(error: unknown): string | undefined {
  const details = errorText(asError(error).details);
  return details ? redactCredentials(details) : undefined;
}

/** A conflicting stash apply/pop still writes conflict markers and index entries. */
function isConflictError(error: unknown): boolean {
  const kind = asError(error).kind;
  return typeof kind === 'string' && kind.toLowerCase() === 'conflict';
}

/** GIT-91: a pull reports conflicts as a normal, tagged OperationOutcome. */
function asOperationOutcome(value: unknown): OperationOutcome | null {
  if (!value || typeof value !== 'object') return null;
  const outcome = value as Partial<OperationOutcome>;
  if (
    (outcome.type === 'completed' ||
      outcome.type === 'stoppedForEdit' ||
      outcome.type === 'conflicts') &&
    typeof outcome.message === 'string'
  ) {
    return outcome as OperationOutcome;
  }
  return null;
}

/** Staging commands return only WorkingTreeStatus (GIT-63). */
function isWorkingTreeStatus(value: unknown): value is WorkingTreeStatus {
  if (!value || typeof value !== 'object') return false;
  const status = value as Partial<WorkingTreeStatus>;
  return (
    Array.isArray(status.staged) &&
    Array.isArray(status.unstaged) &&
    Array.isArray(status.untracked)
  );
}

/** A command may return a bare RepoSnapshot or an OperationResult wrapper. */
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

/* ---------- Branch dialogs (GIT-37) ---------- */
type DeleteStep = 'confirm' | 'force' | 'remote';

interface DeleteDialogState {
  /** Always the local branch name, never a remote-qualified name. */
  target: string;
  unmerged: number;
  /** An unborn/orphan HEAD can be unmerged with zero commits to count. */
  isMerged: boolean;
  hasRemote: boolean;
  force: boolean;
  step: DeleteStep;
}

/* ---------- Resizable panes (GIT-28 / GIT-81) ---------- */
// Width fitting, grid tracks and visibility parsing live in the pure
// `paneLayout` module; only host storage stays here so those helpers remain
// testable in plain Node without a DOM or a host adapter.
function storedWidth(key: string, fallback: number, min: number, max: number): number {
  try {
    const raw = host.getStoredValue(key);
    if (!raw) return fallback;
    const value = Number(raw);
    return Number.isFinite(value) ? clamp(value, min, max) : fallback;
  } catch {
    return fallback;
  }
}

/**
 * Rust's `layout_graph` is a pure library function, not a Tauri command, so
 * reproduce its greedy lane assignment here. Commits arrive child-before-parent:
 * the first parent inherits the child's lane, extra parents take the lowest
 * lane not currently held by a not-yet-processed ref. HEAD gets lane 0.
 */
export function computeGraphLayout(snapshot: RepoSnapshot | null): GraphLayout {
  const commits = snapshot?.commits ?? [];
  if (commits.length === 0) return { rows: [], maxLane: 0 };

  const known = new Set(commits.map((commit) => commit.hash));
  const assigned = new Map<string, number>();
  const pending = new Set<string>();
  const processed = new Set<string>();

  let headHash = snapshot?.head?.commitHash ?? null;
  if (!headHash && snapshot) {
    for (const [hash, decorations] of Object.entries(snapshot.decorations ?? {})) {
      if ((decorations ?? []).some((decoration) => decoration.type === 'head')) {
        headHash = hash;
        break;
      }
    }
  }
  if (headHash && known.has(headHash)) {
    assigned.set(headHash, 0);
    pending.add(headHash);
  }

  const allocateLane = (avoid: number[] = []): number => {
    const used = new Set<number>();
    for (const hash of pending) {
      const lane = assigned.get(hash);
      if (lane !== undefined) used.add(lane);
    }
    avoid.forEach((lane) => used.add(lane));
    let lane = 0;
    while (used.has(lane)) lane += 1;
    return lane;
  };

  const rows: GraphRow[] = [];
  let maxLane = 0;

  for (const commit of commits) {
    let lane = assigned.get(commit.hash);
    if (lane === undefined) {
      lane = allocateLane();
      assigned.set(commit.hash, lane);
    }
    pending.delete(commit.hash);
    const currentLane: number = lane;

    const connections: GraphConnection[] = [];
    commit.parents.forEach((parentHash, index) => {
      let parentLane = assigned.get(parentHash);
      if (parentLane === undefined) {
        parentLane = index === 0 ? currentLane : allocateLane([currentLane]);
        assigned.set(parentHash, parentLane);
      }
      if (known.has(parentHash) && !processed.has(parentHash)) pending.add(parentHash);
      connections.push({
        toHash: parentHash,
        toLane: parentLane,
        kind: index === 0 ? 'direct' : 'merge',
      });
      maxLane = Math.max(maxLane, parentLane);
    });

    maxLane = Math.max(maxLane, currentLane);
    rows.push({
      hash: commit.hash,
      lane: currentLane,
      colorIndex: currentLane % 8,
      connections,
    });
    processed.add(commit.hash);
  }

  return { rows, maxLane: maxLane + 1 };
}

export default function App() {
  const {
    tabs,
    activeTabId,
    activeTab,
    loading,
    toasts,
    selectedHash,
    detailTab: rightTab,
    historyScope,
    historyLimit,
    hasMoreCommits,
    loadingMore,
    loadMore,
    config,
    searchFilter,
    setSearchFilter,
    clearSearchFilter,
    refresh,
    refreshTab,
    applyStatus,
    applySnapshot,
    ensureStatus,
    setHistoryScope,
    recentRepos,
    removeRecentRepo,
    clearRecentRepos,
    openRepo,
    openRepoInNewTab,
    newTab,
    closeTab,
    selectTab,
    setDetailTab: setRightTab,
    pushToast,
    dismissToast,
    selectCommit,
  } = useApp();

  // Everything the workspace renders belongs to the active tab. Per-tab UI
  // state that is not stored in the provider is reset when switching tabs.
  const snapshot = activeTab.snapshot;
  const repoPath = activeTab.repoPath;

  const [leftWidth, setLeftWidth] = useState(() =>
    storedWidth(LEFT_WIDTH_KEY, 246, LEFT_MIN, LEFT_MAX),
  );
  const [rightWidth, setRightWidth] = useState(() =>
    storedWidth(RIGHT_WIDTH_KEY, 380, RIGHT_MIN, RIGHT_MAX),
  );
  // GIT-81: visibility is app-level and persisted per host. The widths above
  // are never reset by a hide/show, so the last dragged size is restored.
  const [leftVisible, setLeftVisible] = useState(() =>
    storedBoolean(LEFT_VISIBLE_KEY, (key) => host.getStoredValue(key)),
  );
  const [rightVisible, setRightVisible] = useState(() =>
    storedBoolean(RIGHT_VISIBLE_KEY, (key) => host.getStoredValue(key)),
  );
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  // GIT-105: desktop auto-update state (inert on VS Code where supportsAutoUpdate is false).
  const [updateState, setUpdateState] = useState(getUpdateState);
  useEffect(() => subscribeUpdate(setUpdateState), []);
  useEffect(() => {
    if (!host.supportsAutoUpdate) return;
    const timer = window.setTimeout(() => {
      void checkForAppUpdate({ silent: true });
    }, 3000);
    return () => window.clearTimeout(timer);
  }, []);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  // GIT-96: clone/init dialogs create a repository not in any tab yet.
  const [cloneDialogOpen, setCloneDialogOpen] = useState(false);
  const [initDialogOpen, setInitDialogOpen] = useState(false);
  // Mirrors each dialog's in-flight flag so Escape cannot dismiss it mid-flight
  // (the same pattern used for the squash dialog below).
  const [cloneBusy, setCloneBusy] = useState(false);
  const [initBusy, setInitBusy] = useState(false);
  // GIT-94: the command log console is closed by default so it adds no visual
  // clutter. Filters and fetched entries survive opening/closing the drawer.
  // GIT-98: identity/template/gpgsign settings for the active repository.
  // Tagged with its path so switching repos synchronously yields `null` on the
  // first render instead of briefly handing the new repo the old repo's config.
  const [commitConfigState, setCommitConfigState] = useState<{
    path: string;
    config: RepoCommitConfig;
  } | null>(null);
  const commitConfig = commitConfigState?.path === repoPath ? commitConfigState.config : null;
  const [commandLogOpen, setCommandLogOpen] = useState(false);
  const [commandLogEntries, setCommandLogEntries] = useState<GitCommandLogEntry[]>([]);
  const [commandLogLoading, setCommandLogLoading] = useState(false);
  const [commandLogMutationsOnly, setCommandLogMutationsOnly] = useState(true);
  const [commandLogCurrentRepoOnly, setCommandLogCurrentRepoOnly] = useState(true);
  const commandLogOpenRef = useRef(false);
  commandLogOpenRef.current = commandLogOpen;
  /** Focus target for the commit-search shortcut (GIT-73). */
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const [focusCommitSummary, setFocusCommitSummary] = useState(false);
  const [branchDialogOpen, setBranchDialogOpen] = useState(false);
  const [branchStartPoint, setBranchStartPoint] = useState<string | null | undefined>(undefined);
  // GIT-72: create-stash dialog and the confirmed drop target are per-tab UI
  // state; switching repositories must never act on a stale stash selector.
  const [stashDialogOpen, setStashDialogOpen] = useState(false);
  const [stashDropReference, setStashDropReference] = useState<string | null>(null);
  // Serialize every stash mutation: apply/pop shift `stash@{N}` indices, so
  // concurrent requests could pop two different entries or hit index.lock.
  const [stashBusy, setStashBusy] = useState(false);
  const stashBusyRef = useRef(false);
  const [deleteDialog, setDeleteDialog] = useState<DeleteDialogState | null>(null);
  // GIT-89: every remote push that can rewrite history or affect tags is
  // confirmed here. The tag dialog carries a remote picker defaulting to
  // origin; only the tag name comes from the Sidebar action.
  const [forcePushOpen, setForcePushOpen] = useState(false);
  const [pushTagsOpen, setPushTagsOpen] = useState(false);
  const [tagRemoteDialog, setTagRemoteDialog] = useState<{
    tagName: string;
    action: 'push' | 'delete';
    remote: string;
  } | null>(null);
  // Worktree lifecycle dialogs (GIT-77). A removal is always confirmed and
  // records whether force is needed; locking takes an optional reason.
  const [worktreeDialogOpen, setWorktreeDialogOpen] = useState(false);
  const [lockDialog, setLockDialog] = useState<{ path: string; reason: string } | null>(null);
  const [removeDialog, setRemoveDialog] = useState<{
    path: string;
    dirty: boolean;
    locked: boolean;
  } | null>(null);
  // GIT-74: commit-menu dialogs carry only the target hash; mutations capture
  // the originating tab/path before the async call.
  const [tagDialogHash, setTagDialogHash] = useState<string | null>(null);
  // GIT-92: the tag inspected in the Inspector and the tag awaiting a delete
  // confirmation are separate: inspecting a tag never opens a dialog.
  const [selectedTagName, setSelectedTagName] = useState<string | null>(null);
  const [tagNavKey, setTagNavKey] = useState(0);
  const [tagDeleteName, setTagDeleteName] = useState<string | null>(null);
  const [checkoutCommitHash, setCheckoutCommitHash] = useState<string | null>(null);
  const [resetDialogHash, setResetDialogHash] = useState<string | null>(null);
  // GIT-84: capture both path and base so a tab switch cannot retarget the
  // rebase planner while its todo is loading.
  const [interactiveRebase, setInteractiveRebase] = useState<{
    path: string;
    ontoOid: string;
  } | null>(null);
  // GIT-85: quick-squash dialog state holds only the oldest target OID; the
  // range and upstream warning are derived from the active snapshot at render.
  const [squashOldestOid, setSquashOldestOid] = useState<string | null>(null);
  // Mirrors the dialog's in-flight flag so Escape cannot dismiss it mid-squash.
  const [squashBusy, setSquashBusy] = useState(false);
  // Destructive discards are always confirmed; the two buckets are derived
  // from the displayed status before the dialog opens (GIT-69).
  const [discardDialog, setDiscardDialog] = useState<DiscardOptions | null>(null);
  // GIT-76 branch-integration dialogs and the in-progress operation controls.
  const [mergeDialog, setMergeDialog] = useState<{
    name: string;
    noFastForward: boolean;
  } | null>(null);
  const [rebaseDialog, setRebaseDialog] = useState<string | null>(null);
  const [renameDialog, setRenameDialog] = useState<string | null>(null);
  const [abortDialog, setAbortDialog] = useState(false);
  const [operationBusy, setOperationBusy] = useState(false);
  const operationInFlight = useRef(false);
  // Tab switches invalidate in-flight operations so a slow Tab A continuation
  // cannot clear Tab B's busy state when it finally resolves (GIT-76).
  const operationRequestRef = useRef(0);
  // GIT-83: conflict resolver state is scoped to the tab/repo it was opened
  // from so a tab switch cannot resolve paths in a different repository.
  const [resolverPaths, setResolverPaths] = useState<string[] | null>(null);
  const [resolverInitial, setResolverInitial] = useState<string | null>(null);
  const resolverOriginRef = useRef<{ tabId: string; path: string } | null>(null);
  // GIT-70: hunk/line patches are confirmed (discard) and applied here so both
  // the Changes pane and the full-diff modal share one RPC + status merge path.
  const [patchDialog, setPatchDialog] = useState<PatchRequest | null>(null);
  const [patchRevision, setPatchRevision] = useState(0);
  const patchInFlightRef = useRef(false);
  const patchRequestRef = useRef(0);
  // `workingDiff` is only loaded for an explicit "All files"/"Full diff"
  // action; a StagingPanel click fetches that one file via getWorkingFileDiff.
  const [workingDiff, setWorkingDiff] = useState<FileDiff[]>([]);
  const [diffLoading, setDiffLoading] = useState(false);
  const [selectedPatch, setSelectedPatch] = useState<FileDiff | null>(null);
  const [selectedPatchLoading, setSelectedPatchLoading] = useState(false);
  const workingFileRequestRef = useRef(0);
  const [selectedWorkingFile, setSelectedWorkingFile] = useState<{
    path: string;
    staged: boolean;
    oldPath: string | null;
  } | null>(null);
  const [showAllWorkingFiles, setShowAllWorkingFiles] = useState(false);

  // GIT-88: shared persisted diff options. Changing them re-renders App and
  // the effects below refetch working-tree diffs with the new flags.
  const [diffPrefs] = useDiffOptions();
  const diffOptions = useMemo(() => apiDiffOptions(diffPrefs), [diffPrefs]);

  // Full-size changed-files diff modal (GIT-47), scoped to the active tab.
  // GIT-75 adds a comparison target that the modal can re-open with a different
  // direction / dot mode without losing its tab scope. The working variant
  // keeps the `staged` flag captured when the modal opened (GIT-70).
  type FullDiffTarget =
    | { kind: 'commit'; hash: string }
    | { kind: 'working'; staged: boolean }
    | {
        kind: 'compare';
        base: string;
        target: string;
        baseLabel: string;
        targetLabel: string;
        threeDot: boolean;
      };
  const [fullDiff, setFullDiff] = useState<FullDiffTarget | null>(null);
  // GIT-87: blame state captures path + file + rev so a tab switch cannot
  // retarget an in-flight blame request at a different repository.
  const [blame, setBlame] = useState<{
    path: string;
    filePath: string;
    rev: string | null;
  } | null>(null);
  const [fullDiffFiles, setFullDiffFiles] = useState<FileDiffSummary[]>([]);
  const [fullDiffLoading, setFullDiffLoading] = useState(false);
  const [fullDiffInitialPath, setFullDiffInitialPath] = useState<string | null>(null);
  const fullDiffRequestRef = useRef(0);
  // GIT-86: the file-history viewer is scoped to the tab/repo it was opened
  // from so a tab switch cannot show one repository's path in another's tree.
  const [fileHistory, setFileHistory] = useState<{ path: string; filePath: string } | null>(null);
  // GIT-93: like blame/file history, the reflog captures its repository path so
  // a tab switch can never run a recovery action against the wrong worktree.
  const [reflog, setReflog] = useState<{ path: string } | null>(null);
  // Commit progress and the synchronous double-submit guard are per tab so a
  // slow hook in one tab cannot be reset by switching to another tab.
  const [committingTabs, setCommittingTabs] = useState<Record<string, boolean>>({});
  const commitInFlight = useRef<Record<string, boolean>>({});
  const committing = !!committingTabs[activeTabId];

  // Remote sync state is per tab too: the active operation drives that tab's
  // busy label, while the ref blocks a second sync from the same tab. A slow
  // sync in one tab must neither be cleared by nor block another tab.
  const [syncingTabs, setSyncingTabs] = useState<Record<string, SyncOperation | null>>({});
  const syncInFlight = useRef<Record<string, boolean>>({});
  const syncing = syncingTabs[activeTabId] ?? null;
  // GIT-89: tag buttons are busy only for this tab's in-flight remote op, so a
  // slow push in another tab cannot lock them here.
  const tagBusy = syncing !== null;

  // GIT-90: the remote manager and upstream picker are scoped to the tab/repo
  // they were opened from, so a tab switch cannot retarget a remote mutation.
  const [remoteManager, setRemoteManager] = useState<{
    path: string;
    remotes: RemoteInfo[];
    loading: boolean;
  } | null>(null);
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [upstreamDialog, setUpstreamDialog] = useState<string | null>(null);

  /* GIT-95: submodules are fetched separately (like remotes), so a repository
   * without .gitmodules never pays for a listing on every snapshot. A request
   * id keeps a late reply from another tab/repo out of the current sidebar. */
  const [submodules, setSubmodules] = useState<SubmoduleInfo[]>([]);
  const [submoduleBusy, setSubmoduleBusy] = useState(false);
  const submoduleRequestRef = useRef(0);
  const submoduleBusyRef = useRef(false);

  // On-demand delete info must never land in a different tab/repo, and a
  // second click must not leave two confirmation steps stacked (GIT-62).
  const activeTabIdRef = useRef(activeTabId);
  activeTabIdRef.current = activeTabId;
  const repoPathRef = useRef(repoPath);
  repoPathRef.current = repoPath;
  // Removal closes tabs pointing at the deleted directory; read the freshest
  // list at completion instead of the render-captured `tabs` snapshot.
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const removeRequestRef = useRef(0);
  const deleteRequestRef = useRef(0);
  // GIT-90: invalidate in-flight remote listings on tab/repo switches or a
  // close/reopen, and serialize remote mutations against concurrent config writes.
  const remoteRequestRef = useRef(0);
  const remoteBusyRef = useRef(false);

  // Track the window so the panes can shrink (and later grow back) without
  // ever pushing the detail pane outside a narrow window.
  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const [visibleLeftWidth, visibleRightWidth] = useMemo(
    () => fitWidths(leftWidth, rightWidth, viewportWidth, leftVisible, rightVisible),
    [leftWidth, rightWidth, viewportWidth, leftVisible, rightVisible],
  );
  const workspaceColumns = useMemo(
    () =>
      workspaceGridColumns(visibleLeftWidth, visibleRightWidth, leftVisible, rightVisible),
    [visibleLeftWidth, visibleRightWidth, leftVisible, rightVisible],
  );

  const layout = useMemo(() => computeGraphLayout(snapshot), [snapshot]);
  const status = snapshot?.status ?? null;
  // Amend mode (GIT-71) needs HEAD's message and the active branch's tracking
  // state. HEAD can be outside the loaded history page, so the composer falls
  // back to getCommitDetail when headCommit is null.
  const headHash = snapshot?.head?.commitHash ?? null;
  const headCommit = snapshot?.commits.find((commit) => commit.hash === headHash) ?? null;
  const hasUpstream = !!snapshot?.branches.find((branch) => branch.isActive)?.upstream;
  const stagedCount = status?.staged.length ?? 0;
  const hasChanges =
    !!status && status.staged.length + status.unstaged.length + status.untracked.length > 0;
  const hasConflicts = status?.hasConflicts ?? false;
  const operationConflictCount = conflictCount(status);
  const statusLoading = !!snapshot && status === null;
  const stagedSignature =
    status?.staged.map((file) => `${file.path}:${file.status}`).join('\u0000') ?? '';

  const modLabel = useMemo(() => (detectMacPlatform() ? '⌘' : 'Ctrl'), []);
  // Pure builder: guards are attached as `disabled` flags so the modal can
  // filter them with the same rules used by the visible buttons.
  const paletteCommands = useMemo(
    () => {
      // A closed palette needs no commands: avoid rebuilding thousands of
      // objects on every poll/loading/sync state change.
      if (!paletteOpen) return [];
      return buildCommands({
        snapshot,
        tabs: tabs.map((tab) => ({
          id: tab.id,
          name: tabLabel(tab),
          path: tab.repoPath ?? tab.snapshot?.path ?? null,
        })),
        activeTabId,
        recentRepos: recentRepos.map((entry) => entry.path),
        hostKind: host.kind,
        mod: modLabel,
        state: {
          loading,
          syncing: !!syncing || submoduleBusy,
          hasChanges,
          unborn: !!snapshot?.head?.unborn,
          detached: !!snapshot?.head?.detached,
          operation: !!snapshot?.operation,
          leftVisible,
          rightVisible,
        },
        // GIT-95 / GIT-99 / GIT-105: host- and repo-scoped optional palette commands.
        optional: {
          submodules: submodules.length > 0,
          themeSwitcher: host.supportsThemeSwitcher,
          autoUpdate: host.supportsAutoUpdate,
        },
      });
    },
    [
      paletteOpen,
      snapshot,
      tabs,
      activeTabId,
      recentRepos,
      host.kind,
      host.supportsThemeSwitcher,
      host.supportsAutoUpdate,
      modLabel,
      loading,
      syncing,
      submoduleBusy,
      hasChanges,
      snapshot?.operation,
      leftVisible,
      rightVisible,
      submodules.length,
    ],
  );

  // A selection only makes sense while its file is still in the section it was
  // picked from. Deriving this instead of trusting the raw state keeps the diff
  // side and scope correct even on the render where a refresh moves the file
  // between the staged and unstaged sections.
  const effectiveSelection = useMemo(() => {
    if (!selectedWorkingFile || !status) return null;
    const section = selectedWorkingFile.staged
      ? status.staged
      : [...status.unstaged, ...status.untracked];
    return section.some((file) => file.path === selectedWorkingFile.path)
      ? selectedWorkingFile
      : null;
  }, [selectedWorkingFile, status]);

  const workingStaged = effectiveSelection?.staged ?? (status ? status.staged.length > 0 : true);
  const visibleWorkingDiff = useMemo(
    () =>
      showAllWorkingFiles
        ? workingDiff
        : selectedPatch
          ? [selectedPatch]
          : [],
    [workingDiff, showAllWorkingFiles, selectedPatch],
  );
  const changesLoading = showAllWorkingFiles ? diffLoading : selectedPatchLoading;

  // Persist sidebar widths across sessions through the host (localStorage in
  // Tauri, webview state in VS Code).
  useEffect(() => {
    try {
      host.setStoredValue(LEFT_WIDTH_KEY, String(leftWidth));
      host.setStoredValue(RIGHT_WIDTH_KEY, String(rightWidth));
    } catch {
      // Storage may be unavailable; resizing still works.
    }
  }, [leftWidth, rightWidth]);

  // Visibility survives reloads in localStorage (Tauri) and webview state
  // (VS Code). A failed write never blocks a toggle.
  useEffect(() => {
    try {
      host.setStoredValue(LEFT_VISIBLE_KEY, String(leftVisible));
      host.setStoredValue(RIGHT_VISIBLE_KEY, String(rightVisible));
    } catch {
      // Storage may be unavailable; toggling still works for this session.
    }
  }, [leftVisible, rightVisible]);

  const startResize = useCallback(
    (side: 'left' | 'right') => (event: ReactPointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      const handle = event.currentTarget;
      const startX = event.clientX;
      const startWidth = side === 'left' ? visibleLeftWidth : visibleRightWidth;
      const { handles, gaps } = layoutOverhead(leftVisible, rightVisible);
      handle.classList.add('resize-handle--active');
      document.body.classList.add('is-resizing');

      const onMove = (move: PointerEvent) => {
        const delta = move.clientX - startX;
        const available = viewportWidth - CENTER_MIN - handles - gaps - LAYOUT_BUFFER;
        if (side === 'left') {
          const max = Math.min(LEFT_MAX, available - visibleRightWidth);
          setLeftWidth(clamp(startWidth + delta, LEFT_MIN, Math.max(LEFT_MIN, max)));
        } else {
          const max = Math.min(RIGHT_MAX, available - visibleLeftWidth);
          setRightWidth(clamp(startWidth - delta, RIGHT_MIN, Math.max(RIGHT_MIN, max)));
        }
      };
      const onUp = () => {
        handle.classList.remove('resize-handle--active');
        document.body.classList.remove('is-resizing');
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
      };

      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    },
    [visibleLeftWidth, visibleRightWidth, viewportWidth, leftVisible, rightVisible],
  );

  // Sidebar toggles ignore shortcuts/palette actions without an open repo.
  // The TopBar buttons are disabled in that state, so they cannot call these.
  const toggleLeftSidebar = useCallback(() => {
    if (!snapshot) return;
    setLeftVisible((visible) => !visible);
  }, [snapshot]);
  const toggleRightSidebar = useCallback(() => {
    if (!snapshot) return;
    setRightVisible((visible) => !visible);
  }, [snapshot]);

  // A new repository or a file that moved out of its section invalidates the
  // file selection and its "show all files" scope.
  useEffect(() => {
    setSelectedWorkingFile(null);
    setShowAllWorkingFiles(false);
    setWorkingDiff([]);
    workingFileRequestRef.current += 1;
    setSelectedPatch(null);
    setSelectedPatchLoading(false);
    setBranchDialogOpen(false);
    setBranchStartPoint(undefined);
    setStashDialogOpen(false);
    setStashDropReference(null);
    setDeleteDialog(null);
    // GIT-89: force-push/tag confirmations are scoped to the tab/repo they
    // were opened from; a stale dialog must never mutate repository B.
    setForcePushOpen(false);
    setPushTagsOpen(false);
    setTagRemoteDialog(null);
    // Worktree dialogs belong to the tab they were opened from; never let a
    // confirmation for repository A pop over repository B after a tab switch.
    setWorktreeDialogOpen(false);
    setLockDialog(null);
    setRemoveDialog(null);
    removeRequestRef.current += 1;
    setTagDialogHash(null);
    setSelectedTagName(null);
    setTagDeleteName(null);
    setCheckoutCommitHash(null);
    setResetDialogHash(null);
    setSquashOldestOid(null);
    setSquashBusy(false);
    setDiscardDialog(null);
    setMergeDialog(null);
    setRebaseDialog(null);
    setRenameDialog(null);
    setAbortDialog(false);
    setResolverPaths(null);
    setResolverInitial(null);
    resolverOriginRef.current = null;
    setOperationBusy(false);
    operationInFlight.current = false;
    operationRequestRef.current += 1;
    setPatchDialog(null);
    patchInFlightRef.current = false;
    patchRequestRef.current += 1;
    setFocusCommitSummary(false);
    deleteRequestRef.current += 1;
    fullDiffRequestRef.current += 1;
    setFullDiff(null);
    setFullDiffFiles([]);
    setFullDiffLoading(false);
    setFullDiffInitialPath(null);
    // GIT-87: a blame modal is scoped to the tab/repo it was opened from.
    setBlame(null);
    setFileHistory(null);
    setReflog(null);
    // GIT-90: a remote manager / upstream picker belongs to the tab it was
    // opened from. Never let its confirmation mutate the newly active repo.
    setRemoteManager(null);
    setUpstreamDialog(null);
    remoteRequestRef.current += 1;
    remoteBusyRef.current = false;
    setRemoteBusy(false);
  }, [activeTabId, repoPath]);

  useEffect(() => {
    // A background refresh briefly has no status (it is fetched separately).
    // Keep the user's file selection until a real status is available to
    // validate it against; the repo/tab-switch effect above resets it when the
    // repository actually changes.
    if (selectedWorkingFile && status && !effectiveSelection) {
      workingFileRequestRef.current += 1;
      setSelectedWorkingFile(null);
      setShowAllWorkingFiles(false);
      setSelectedPatch(null);
    }
  }, [selectedWorkingFile, effectiveSelection, status]);

  // Full working-tree diff is loaded ONLY for the explicit "All files" view.
  // `snapshot` is replaced on every refresh, so a visible all-files view is
  // refreshed too; a single-file selection never triggers it (GIT-64).
  useEffect(() => {
    if (rightTab !== 'changes' || !repoPath || !showAllWorkingFiles) {
      setDiffLoading(false);
      // Never leave a stale "All files" diff behind for a selected-file view.
      setWorkingDiff([]);
      return;
    }
    let cancelled = false;
    setDiffLoading(true);
    api
      .getWorkingDiff(repoPath, workingStaged, diffOptions)
      .then((files) => {
        if (!cancelled) setWorkingDiff(files ?? []);
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setWorkingDiff([]);
          pushToast('error', errorMessage(error), errorDetails(error));
        }
      })
      .finally(() => {
        if (!cancelled) setDiffLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [
    repoPath,
    rightTab,
    showAllWorkingFiles,
    snapshot,
    workingStaged,
    stagedSignature,
    patchRevision,
    pushToast,
    diffOptions,
  ]);

  // The selected file's patch must follow status/snapshot refreshes, not just
  // the original click: a partially staged file can change while it stays in
  // the same bucket, and `snapshot` is replaced on every refresh (GIT-63).
  // `snapshot` replaces `status`, so `status` is listed for clarity only.
  useEffect(() => {
    const requestId = ++workingFileRequestRef.current;
    if (
      rightTab !== 'changes' ||
      !repoPath ||
      !status ||
      !effectiveSelection ||
      showAllWorkingFiles
    ) {
      setSelectedPatch(null);
      setSelectedPatchLoading(false);
      return;
    }
    const { path: filePath, staged, oldPath } = effectiveSelection;
    setSelectedPatch(null);
    setSelectedPatchLoading(true);
    api
      .getWorkingFileDiff(repoPath, staged, filePath, oldPath, diffOptions)
      .then((file) => {
        if (requestId === workingFileRequestRef.current) setSelectedPatch(file);
      })
      .catch((error: unknown) => {
        if (requestId !== workingFileRequestRef.current) return;
        setSelectedPatch(null);
        pushToast('error', errorMessage(error), errorDetails(error));
      })
      .finally(() => {
        if (requestId === workingFileRequestRef.current) setSelectedPatchLoading(false);
      });
  }, [
    rightTab,
    repoPath,
    effectiveSelection,
    showAllWorkingFiles,
    snapshot,
    status,
    patchRevision,
    pushToast,
    diffOptions,
  ]);

  /* ---------- Commit authoring config (GIT-98) ---------- */
  // The composer needs the effective identity, commit.template and gpgsign
  // flag. A request id prevents a slower repo's config from overwriting the
  // active tab's settings after a tab switch.
  const commitConfigRequestRef = useRef(0);
  const refreshCommitConfig = useCallback(async () => {
    // Invalidate any in-flight lookup first — even when there is no path — so
    // a stale repo's response can never land on the active tab.
    const request = ++commitConfigRequestRef.current;
    const path = repoPath;
    if (!path) {
      setCommitConfigState(null);
      return;
    }
    try {
      const config = await api.getRepoCommitConfig(path);
      if (request === commitConfigRequestRef.current) {
        setCommitConfigState({ path, config });
      }
    } catch {
      // Config is advisory: identity errors from commit() remain authoritative.
      if (request === commitConfigRequestRef.current) setCommitConfigState(null);
    }
  }, [repoPath]);

  useEffect(() => {
    void refreshCommitConfig();
  }, [refreshCommitConfig]);

  /* ---------- Git command log console (GIT-94) ---------- */
  // A sequence id keeps a slower, older fetch from overwriting the results of
  // a newer one (the log auto-refreshes after every repo action).
  const commandLogRequestRef = useRef(0);
  const refreshCommandLog = useCallback(async () => {
    const requestId = ++commandLogRequestRef.current;
    setCommandLogLoading(true);
    try {
      const entries = await api.getCommandLog(
        commandLogCurrentRepoOnly ? repoPath : null,
        MAX_COMMAND_LOG_ENTRIES,
      );
      if (requestId !== commandLogRequestRef.current) return;
      setCommandLogEntries(entries);
    } catch {
      // The console is diagnostic only: it must never break a repo action.
    } finally {
      if (requestId === commandLogRequestRef.current) setCommandLogLoading(false);
    }
  }, [repoPath, commandLogCurrentRepoOnly]);

  // Fetch on open and whenever the repo scope / active tab changes while open.
  useEffect(() => {
    if (commandLogOpen) void refreshCommandLog();
  }, [commandLogOpen, refreshCommandLog]);

  // A ref keeps the "refresh after repo action" callback stable: the drawer
  // can be toggled without re-creating every mutation handler in this file.
  const refreshCommandLogIfOpen = useCallback(() => {
    if (commandLogOpenRef.current) void refreshCommandLog();
  }, [refreshCommandLog]);

  const toggleCommandLog = useCallback(() => setCommandLogOpen((open) => !open), []);

  const clearCommandLog = useCallback(async () => {
    try {
      await performClearCommandLog(api.clearCommandLog);
      await refreshCommandLog();
    } catch (error) {
      pushToast('error', errorMessage(error), errorDetails(error));
    }
  }, [refreshCommandLog, pushToast]);

  const runMutation = useCallback(
    async (action: (path: string) => Promise<unknown>, success?: string): Promise<boolean> => {
      if (!repoPath) return false;
      // Capture where the mutation started: the user may switch tabs while a
      // commit hook or remote delete is still running.
      const originTabId = activeTabId;
      const originPath = repoPath;
      try {
        const result = await action(originPath);
        if (isWorkingTreeStatus(result)) {
          // Staging touched only the index: merge status, keep the snapshot.
          applyStatus(originTabId, result, originPath);
        } else {
          const snap = snapshotFrom(result);
          if (snap) {
            // One snapshot was computed by the backend — use it directly.
            applySnapshot(originTabId, snap, originPath);
          } else {
            // Void / OperationResult: exactly one scoped refresh, never two.
            await refreshTab(originTabId);
          }
        }
        if (success) pushToast('success', success);
        return true;
      } catch (error) {
        // A conflicted merge/rebase/continue/stash apply leaves operation state
        // and unmerged paths behind even though the command rejected. Refresh
        // the originating tab so the banner, conflicts and Changes pane appear
        // immediately.
        if (isConflictError(error)) await refreshTab(originTabId);
        pushToast('error', errorMessage(error), errorDetails(error));
        return false;
      } finally {
        // GIT-94: auto-refresh while open after every repo action, successful
        // or failed — a failed git command is exactly what the console is for.
        refreshCommandLogIfOpen();
      }
    },
    [repoPath, activeTabId, applyStatus, applySnapshot, refreshTab, pushToast, refreshCommandLogIfOpen],
  );

  /* GIT-95: list is read-only; a request id discards stale replies after a tab
     switch. HEAD changes refresh status too, so an advanced submodule commit
     is reflected without waiting for an explicit update action. */
  const loadSubmodules = useCallback(
    async (path: string): Promise<SubmoduleInfo[]> => {
      try {
        return await api.listSubmodules(path);
      } catch (error) {
        pushToast('error', errorMessage(error), errorDetails(error));
        return [];
      }
    },
    [pushToast],
  );

  useEffect(() => {
    // Invalidate any in-flight listing first — an empty tab must never be
    // populated by a reply started while another repo was active.
    const request = ++submoduleRequestRef.current;
    setSubmodules([]);
    if (!repoPath) return;
    void api.listSubmodules(repoPath).then(
      (list) => {
        if (request === submoduleRequestRef.current) setSubmodules(list);
      },
      () => {
        if (request === submoduleRequestRef.current) setSubmodules([]);
      },
    );
  }, [repoPath, snapshot?.head?.commitHash]);

  const handleUpdateSubmodules = useCallback(
    (submodulePath: string | null) => {
      if (!repoPath || submoduleBusyRef.current) return;
      const originPath = repoPath;
      const originTabId = activeTabId;
      submoduleBusyRef.current = true;
      setSubmoduleBusy(true);
      void (async () => {
        try {
          const ok = await runMutation(
            (path) => api.updateSubmodules(path, submodulePath, true, true),
            submodulePath
              ? `Updated submodule ${submodulePath}.`
              : 'Updated all submodules.',
          );
          if (ok) {
            const request = ++submoduleRequestRef.current;
            const list = await loadSubmodules(originPath);
            if (
              request === submoduleRequestRef.current &&
              activeTabIdRef.current === originTabId
            ) {
              setSubmodules(list);
            }
          }
        } finally {
          submoduleBusyRef.current = false;
          setSubmoduleBusy(false);
        }
      })();
    },
    [repoPath, activeTabId, runMutation, loadSubmodules],
  );

  const handleRefresh = useCallback(() => {
    // Fetch the log after the snapshot refresh settles, so entries produced by
    // that refresh are visible instead of being missed by a parallel fetch.
    void refresh().finally(refreshCommandLogIfOpen);
    if (repoPath) {
      const request = ++submoduleRequestRef.current;
      void loadSubmodules(repoPath).then((list) => {
        if (request === submoduleRequestRef.current) setSubmodules(list);
      });
    }
  }, [refresh, refreshCommandLogIfOpen, repoPath, loadSubmodules]);

  /** GIT-84: the Timeline menu passes an ancestor OID; the palette falls back
   *  to the currently selected commit or HEAD's first parent. */
  const openInteractiveRebase = useCallback(
    (ontoOid: string) => {
      if (!repoPath) return;
      setInteractiveRebase({ path: repoPath, ontoOid });
    },
    [repoPath],
  );

  const finishInteractiveRebase = useCallback(
    (outcome: OperationOutcome) => {
      const originTabId = activeTabId;
      setInteractiveRebase(null);
      void (async () => {
        // Conflicts and `edit` stops leave rebase state behind; refresh once so
        // the existing Continue/Abort banner and conflicts appear immediately.
        await refreshTab(originTabId);
        if (outcome.type === 'completed') pushToast('success', outcome.message);
        else pushToast('warning', outcome.message);
        // GIT-94: the rebase ran in the backend before this callback, so
        // refresh the open log once the scoped tab refresh has settled.
        refreshCommandLogIfOpen();
      })();
    },
    [activeTabId, refreshTab, pushToast, refreshCommandLogIfOpen],
  );

  const handleLoadMore = useCallback(() => {
    void loadMore(activeTabId);
  }, [loadMore, activeTabId]);

  const handleNewTab = useCallback(() => {
    newTab();
  }, [newTab]);

  const handleCloseActiveTab = useCallback(() => {
    closeTab(activeTabId);
  }, [closeTab, activeTabId]);

  const handleOpen = useCallback(async () => {
    try {
      const selection = await host.openDirectoryDialog('Open Git repository');
      // `null` means the user cancelled: leave everything untouched. The store
      // resets detailTab only after a successful open.
      if (typeof selection !== 'string' || !selection.trim()) return;
      await openRepo(selection.trim());
    } catch (error) {
      pushToast('error', errorMessage(error), errorDetails(error));
    }
  }, [openRepo, pushToast]);

  // A recent repo opens in this empty tab; `openRepo` already focuses an
  // existing tab instead of duplicating a repository that is still open.
  const handleOpenRecent = useCallback(
    (path: string) => {
      void openRepo(path);
    },
    [openRepo],
  );

  // GIT-96: a newly cloned/initialised repository opens in a new tab when a
  // repository is already open, otherwise it fills the current empty tab.
  const openCreatedRepo = useCallback(
    (path: string) => {
      if (repoPath) void openRepoInNewTab(path);
      else void openRepo(path);
    },
    [repoPath, openRepo, openRepoInNewTab],
  );

  const handleOpenClone = useCallback(() => setCloneDialogOpen(true), []);
  const handleOpenInit = useCallback(() => setInitDialogOpen(true), []);

  const handleCloneDone = useCallback(
    (path: string) => {
      setCloneDialogOpen(false);
      openCreatedRepo(path);
      pushToast('success', `Cloned repository into ${path}.`);
    },
    [openCreatedRepo, pushToast],
  );

  const handleInitDone = useCallback(
    (path: string) => {
      setInitDialogOpen(false);
      openCreatedRepo(path);
      pushToast('success', `Initialized repository at ${path}.`);
    },
    [openCreatedRepo, pushToast],
  );

  /** Sensible clone parent / init location derived from the open repository. */
  const repoParentDir = useMemo(() => {
    if (!repoPath) return '';
    // A Windows drive root (`C:\`) is already a usable parent directory;
    // stripping its separator would leave the drive-relative `C:`.
    if (/^[A-Za-z]:[\\/]$/.test(repoPath)) return repoPath;
    const stripped = repoPath.replace(/[\\/]+$/, '');
    const cut = Math.max(stripped.lastIndexOf('/'), stripped.lastIndexOf('\\'));
    return cut > 0 ? stripped.slice(0, cut) : '';
  }, [repoPath]);

  // Worktree rows need to know which linked directories already have a tab so
  // they can offer "Switch to tab" instead of duplicating it.
  const openWorktreePaths = useMemo(
    () =>
      tabs
        .filter((tab) => tab.id !== activeTabId)
        .map((tab) => tab.repoPath ?? tab.snapshot?.path ?? '')
        .filter(Boolean),
    [tabs, activeTabId],
  );

  const handleOpenWorktree = useCallback(
    (path: string) => {
      void openRepoInNewTab(path);
    },
    [openRepoInNewTab],
  );

  const handleNewWorktree = useCallback(() => {
    setWorktreeDialogOpen(true);
  }, []);

  const handleCreateWorktree = useCallback(
    (opts: CreateWorktreeOptions, openInNewTab: boolean) => {
      setWorktreeDialogOpen(false);
      if (!repoPath) return;
      const originTabId = activeTabId;
      const originPath = repoPath;
      void (async () => {
        try {
          // The backend returns the canonical path so the new tab resolves to
          // exactly the directory Git created (even via a symlinked TMPDIR).
          const created = await api.createWorktree(originPath, opts);
          await refreshTab(originTabId);
          if (openInNewTab && created) void openRepoInNewTab(created);
          pushToast('success', `Created worktree at ${created}.`);
        } catch (error) {
          pushToast('error', errorMessage(error), errorDetails(error));
        }
      })();
    },
    [repoPath, activeTabId, refreshTab, openRepoInNewTab, pushToast],
  );

  const handleLockWorktree = useCallback((path: string) => {
    setLockDialog({ path, reason: '' });
  }, []);

  const handleConfirmLock = useCallback(() => {
    const dialog = lockDialog;
    setLockDialog(null);
    if (!dialog) return;
    void runMutation(
      (path) => api.lockWorktree(path, dialog.path, dialog.reason.trim() || null),
      'Worktree locked.',
    );
  }, [lockDialog, runMutation]);

  const handleUnlockWorktree = useCallback(
    (path: string) => {
      void runMutation((repo) => api.unlockWorktree(repo, path), 'Worktree unlocked.');
    },
    [runMutation],
  );

  const handlePruneWorktrees = useCallback(() => {
    void runMutation((path) => api.pruneWorktrees(path), 'Pruned missing worktrees.');
  }, [runMutation]);

  const handleRemoveWorktree = useCallback(
    (path: string) => {
      if (!repoPath) return;
      const entry = snapshot?.worktrees?.find((wt) => rootKey(wt.path) === rootKey(path));
      const originTabId = activeTabId;
      const originPath = repoPath;
      const request = ++removeRequestRef.current;
      void (async () => {
        let dirty = false;
        try {
          const status = await api.getStatus(path);
          dirty =
            status.staged.length > 0 ||
            status.unstaged.length > 0 ||
            status.untracked.length > 0;
        } catch {
          // A missing directory (prunable) still lets the user confirm.
        }
        // A tab switch or a newer click supersedes this confirmation.
        if (
          request !== removeRequestRef.current ||
          activeTabIdRef.current !== originTabId ||
          repoPathRef.current !== originPath
        ) {
          return;
        }
        setRemoveDialog({ path, dirty, locked: !!entry?.isLocked });
      })();
    },
    [repoPath, snapshot?.worktrees, activeTabId],
  );

  const handleConfirmRemove = useCallback(
    (force: boolean) => {
      const dialog = removeDialog;
      setRemoveDialog(null);
      if (!dialog || !repoPath) return;
      const originTabId = activeTabId;
      const originPath = repoPath;
      void (async () => {
        let unlocked = false;
        try {
          // Git refuses to remove a locked worktree even with --force, so an
          // explicit force removal unlocks it first.
          if (force && dialog.locked) {
            await api.unlockWorktree(originPath, dialog.path);
            unlocked = true;
          }
          await api.removeWorktree(originPath, dialog.path, force);
          // Close any tabs that pointed at the removed directory. closeTab
          // safely replaces the last tab with a fresh one. Read tabsRef so tabs
          // opened while removal was in flight are not missed.
          const key = rootKey(dialog.path);
          for (const tab of tabsRef.current) {
            if (rootKey(tab.repoPath) === key || rootKey(tab.snapshot?.path) === key) {
              closeTab(tab.id);
            }
          }
          await refreshTab(originTabId);
          pushToast('success', 'Removed worktree.');
        } catch (error) {
          // A failed remove after a successful unlock has already changed the
          // worktree on disk: refresh so the locked badge does not go stale.
          if (unlocked) {
            try {
              await refreshTab(originTabId);
            } catch {
              // Keep the original error as the user-facing message.
            }
          }
          pushToast('error', errorMessage(error), errorDetails(error));
        }
      })();
    },
    [removeDialog, repoPath, activeTabId, closeTab, refreshTab, pushToast],
  );

  const handleSelect = useCallback(
    (hash: string) => {
      selectCommit(hash);
      setRightTab('inspector');
      // A plain commit selection must not keep a tag card from a previous
      // selection pinned in the Inspector (GIT-92 review).
      setSelectedTagName(null);
    },
    [selectCommit],
  );

  /** GIT-92: a Sidebar tag click jumps to its commit (Timeline scrolls to the
   * selection) and tells the Inspector which tag's details to expand. */
  const handleSelectTag = useCallback(
    (name: string, hash: string) => {
      selectCommit(hash);
      setRightTab('inspector');
      setSelectedTagName(name);
      setTagNavKey((key) => key + 1);
    },
    [selectCommit],
  );

  const openBlame = useCallback(
    (filePath: string, rev: string | null) => {
      if (repoPath) setBlame({ path: repoPath, filePath, rev });
    },
    [repoPath],
  );

  const closeBlame = useCallback(() => setBlame(null), []);

  const closeFullDiff = useCallback(() => {
    fullDiffRequestRef.current += 1;
    setFullDiff(null);
    setFullDiffFiles([]);
    setFullDiffLoading(false);
  }, []);

  /** Clicking a gutter SHA closes the overlays and selects its commit (GIT-87). */
  const blameCommit = useCallback(
    (oid: string) => {
      setBlame(null);
      // Blame can be opened from FullDiffModal (which sits below it); close it
      // too or it keeps covering the Timeline after the commit jump.
      closeFullDiff();
      handleSelect(oid);
    },
    [closeFullDiff, handleSelect],
  );

  const handleJumpHead = useCallback(() => {
    const hash = snapshot?.head?.commitHash;
    if (hash) handleSelect(hash);
  }, [snapshot?.head?.commitHash, handleSelect]);

  const handleStage = useCallback(
    (paths: string[]) => {
      void runMutation((path) => api.stageFiles(path, paths));
    },
    [runMutation],
  );

  const handleUnstage = useCallback(
    (paths: string[]) => {
      void runMutation((path) => api.unstageFiles(path, paths));
    },
    [runMutation],
  );

  const handleStageAll = useCallback(() => {
    void runMutation((path) => api.stageAll(path));
  }, [runMutation]);

  const handleUnstageAll = useCallback(() => {
    void runMutation((path) => api.unstageAll(path));
  }, [runMutation]);

  // Split the checked rows using the status the user actually saw. The backend
  // re-verifies every untracked path before deleting, so a raced refresh can
  // never turn this into removal of a tracked file.
  const handleDiscard = useCallback(
    (paths: string[]) => {
      const current = snapshot?.status;
      if (!current) return;
      const untracked = new Set(current.untracked.map((file) => file.path));
      const unstaged = new Set(current.unstaged.map((file) => file.path));
      const trackedPaths: string[] = [];
      const untrackedPaths: string[] = [];
      for (const path of paths) {
        if (untracked.has(path)) untrackedPaths.push(path);
        else if (unstaged.has(path)) trackedPaths.push(path);
      }
      if (trackedPaths.length + untrackedPaths.length === 0) return;
      setDiscardDialog({ trackedPaths, untrackedPaths });
    },
    [snapshot],
  );

  const handleDiscardAll = useCallback(() => {
    const current = snapshot?.status;
    if (!current) return;
    const trackedPaths = current.unstaged.map((file) => file.path);
    const untrackedPaths = current.untracked.map((file) => file.path);
    if (trackedPaths.length + untrackedPaths.length === 0) return;
    setDiscardDialog({ trackedPaths, untrackedPaths });
  }, [snapshot]);

  const handleDiscardConfirm = useCallback(() => {
    const dialog = discardDialog;
    if (!dialog) return;
    // Close first: a slow backend call must not leave a live dialog on screen.
    setDiscardDialog(null);
    const discarded = new Set([...dialog.trackedPaths, ...dialog.untrackedPaths]);
    const previewed = selectedWorkingFile?.path;
    // A partially staged (`MM`) file can be viewed from its staged side. The
    // discard only touches unstaged content, which leaves the HEAD -> index
    // preview intact, so keep it open rather than clearing the selection.
    if (previewed && discarded.has(previewed) && !selectedWorkingFile?.staged) {
      // Invalidate an in-flight patch fetch before clearing the preview so a
      // deleted path cannot resurrect a stale diff after the status merge.
      workingFileRequestRef.current += 1;
      setSelectedPatch(null);
      setSelectedPatchLoading(false);
      setSelectedWorkingFile(null);
      setShowAllWorkingFiles(false);
    }
    void runMutation((path) =>
      api.discardFiles(path, dialog.trackedPaths, dialog.untrackedPaths),
    );
  }, [discardDialog, selectedWorkingFile, runMutation]);

  // One patch path for both diff viewers. `runMutation` merges the returned
  // WorkingTreeStatus via applyStatus, which replaces `snapshot` and makes the
  // effects above refetch just the visible file's patch — no history walk.
  const applyPatch = useCallback(
    async (request: PatchRequest): Promise<void> => {
      if (!repoPath || patchInFlightRef.current) return;
      patchInFlightRef.current = true;
      const originTabId = activeTabId;
      const originPath = repoPath;
      // Capture a counter so a response landing after a tab/repo switch (or a
      // superseded patch) cannot bump the wrong view's revision or modal state.
      const requestId = ++patchRequestRef.current;
      const done =
        request.action === 'stage'
          ? 'Changes staged.'
          : request.action === 'unstage'
            ? 'Changes unstaged.'
            : 'Changes discarded.';
      try {
        const ok = await runMutation(
          (path) => api.applyWorkingPatch(path, request.patch, request.target, request.reverse),
          done,
        );
        if (
          ok &&
          requestId === patchRequestRef.current &&
          activeTabIdRef.current === originTabId &&
          repoPathRef.current === originPath
        ) {
          // Refreshes the Changes pane's selected patch and the open modal.
          setPatchRevision((value) => value + 1);
        }
      } finally {
        patchInFlightRef.current = false;
      }
    },
    [repoPath, activeTabId, runMutation],
  );

  const handleApplyPatch = useCallback(
    (request: PatchRequest): void => {
      if (patchDialog) return;
      if (request.action === 'discard') setPatchDialog(request);
      else void applyPatch(request);
    },
    [applyPatch, patchDialog],
  );

  const handlePatchDiscardConfirm = useCallback((): void => {
    const request = patchDialog;
    setPatchDialog(null);
    if (request) void applyPatch(request);
  }, [patchDialog, applyPatch]);

  const handleCommit = useCallback(
    async (summary: string, description: string, amend = false): Promise<boolean> => {
      // Block duplicate submissions, conflict resolution, and commits while
      // working-tree status is still loading. The composer keeps its inputs
      // enabled during that window, so this handler is the submission guard.
      // The composer disables its button for these cases too; this keeps the
      // invariant even if the handler is invoked another way.
      const tabId = activeTabId;
      if (commitInFlight.current[tabId] || !repoPath || hasConflicts || statusLoading) {
        return false;
      }
      commitInFlight.current[tabId] = true;
      setCommittingTabs((prev) => ({ ...prev, [tabId]: true }));
      try {
        return await runMutation(
          (path) => api.commitChanges(path, { summary, description, amend }),
          amend ? 'Commit amended.' : 'Commit created.',
        );
      } finally {
        commitInFlight.current[tabId] = false;
        setCommittingTabs((prev) => ({ ...prev, [tabId]: false }));
      }
    },
    [repoPath, activeTabId, hasConflicts, statusLoading, runMutation],
  );

  // GIT-72: each stash mutation goes through runMutation, so the watcher is
  // refreshed by the host and exactly one scoped snapshot reload follows it.
  // A single in-flight guard covers all four mutations: apply/pop shift indices
  // and every stash command takes the same .git/index.lock.
  const runStashMutation = useCallback(
    (action: (path: string) => Promise<unknown>, success: string): void => {
      if (stashBusyRef.current) return;
      stashBusyRef.current = true;
      setStashBusy(true);
      void runMutation(action, success).finally(() => {
        stashBusyRef.current = false;
        setStashBusy(false);
      });
    },
    [runMutation],
  );

  const handleOpenStash = useCallback(() => setStashDialogOpen(true), []);

  const handleStashConfirm = useCallback(
    (message: string | null, includeUntracked: boolean) => {
      setStashDialogOpen(false);
      runStashMutation(
        (path) => api.stashPush(path, message, includeUntracked),
        'Stash created.',
      );
    },
    [runStashMutation],
  );

  const handleStashApply = useCallback(
    (reference: string) => {
      runStashMutation((path) => api.stashApply(path, reference), 'Stash applied.');
    },
    [runStashMutation],
  );

  const handleStashPop = useCallback(
    (reference: string) => {
      runStashMutation((path) => api.stashPop(path, reference), 'Stash popped.');
    },
    [runStashMutation],
  );

  const handleStashDrop = useCallback((reference: string) => {
    setStashDropReference(reference);
  }, []);

  const handleStashDropConfirm = useCallback(() => {
    const reference = stashDropReference;
    setStashDropReference(null);
    if (!reference) return;
    runStashMutation((path) => api.stashDrop(path, reference), 'Stash dropped.');
  }, [stashDropReference, runStashMutation]);

  // Every remote sync captures its originating tab and path before the IPC
  // call, then refreshes that same tab after success. Switching tabs mid-flight
  // therefore cannot retarget a response to a different repository.
  const runSync = useCallback(
    async (
      operation: SyncOperation,
      call: (path: string) => Promise<unknown>,
      success: string,
      errorAction?: (message: string, details?: string) => ToastAction | undefined,
    ): Promise<void> => {
      const originTabId = activeTabId;
      const originPath = repoPath;
      if (!originPath || syncInFlight.current[originTabId]) return;
      syncInFlight.current[originTabId] = true;
      setSyncingTabs((prev) => ({ ...prev, [originTabId]: operation }));
      try {
        const result = await call(originPath);
        const outcome = asOperationOutcome(result);
        const snap = snapshotFrom(result);
        if (snap) applySnapshot(originTabId, snap, originPath);
        // GIT-91: a conflicted pull returns an OperationOutcome, so this one
        // scoped refresh also loads RepoSnapshot.operation and shows the
        // Continue/Abort banner with the conflicted files immediately.
        else await refreshTab(originTabId);
        if (outcome && outcome.type !== 'completed') {
          pushToast('warning', outcome.message);
        } else {
          // Completed pulls carry the strategy confirmation from the backend.
          pushToast('success', outcome?.message ?? success);
        }
      } catch (error) {
        // A host that still rejects with a conflict error must refresh too.
        if (isConflictError(error)) await refreshTab(originTabId);
        const message = errorMessage(error);
        const details = errorDetails(error);
        pushToast('error', message, details, errorAction?.(message, details));
      } finally {
        syncInFlight.current[originTabId] = false;
        setSyncingTabs((prev) => ({ ...prev, [originTabId]: null }));
      }
    },
    [activeTabId, repoPath, applySnapshot, refreshTab, pushToast],
  );

  const handleFetch = useCallback(() => {
    void runSync('fetch', api.fetchRepo, 'Fetched remote changes.');
  }, [runSync]);

  /** GIT-90: prune is opt-in; plain fetch deliberately leaves stale refs. */
  const handleFetchPrune = useCallback(() => {
    void runSync(
      'fetch',
      (path) => api.fetchRepo(path, true),
      'Fetched remote changes and pruned stale branches.',
    );
  }, [runSync]);

  /** The primary button and palette use the persisted default; menu items override. */
  const handlePull = useCallback(
    (strategy?: PullStrategy) => {
      void runSync(
        'pull',
        (path) => api.pullRemote(path, strategy ?? config.defaultPullStrategy),
        'Pulled latest changes.',
      );
    },
    [runSync, config.defaultPullStrategy],
  );

  const handlePush = useCallback(() => {
    // A rewritten remote branch is the one case where offering a safer retry
    // is helpful; the retry still has to pass the confirmation dialog. Git
    // translates the rejection into a friendly message that omits the
    // "non-fast-forward" phrase, so the raw details must be checked too.
    const originTabId = activeTabId;
    void runSync('push', api.pushRepo, 'Pushed changes to remote.', (message, details) =>
      isNonFastForward(details ?? '') || isNonFastForward(message)
        ? {
            label: 'Force Push (with lease)…',
            // A toast can outlive its tab: never open the confirmation against
            // a different repository after a tab switch.
            onClick: () => {
              if (activeTabIdRef.current !== originTabId) return;
              setForcePushOpen(true);
            },
          }
        : undefined,
    );
  }, [runSync, activeTabId]);

  const handleForcePush = useCallback(() => setForcePushOpen(true), []);

  const handleConfirmForcePush = useCallback(() => {
    setForcePushOpen(false); // close first: a slow call must not leave a dialog up
    void runSync(
      'push',
      (path) => api.pushRepo(path, pushOptionsFor('force')),
      'Force-pushed with lease.',
    );
  }, [runSync]);

  /* GIT-90: remote management. Listing is read-only; each mutation uses the
   * same runMutation path as every other ref change, then reloads the list so
   * the modal never shows a stale URL. A request id invalidates results from a
   * previous open after a rapid close/reopen or a tab switch. */
  const loadRemotes = useCallback(
    async (path: string): Promise<RemoteInfo[]> => {
      try {
        return await api.listRemotes(path);
      } catch (error) {
        pushToast('error', errorMessage(error), errorDetails(error));
        return [];
      }
    },
    [pushToast],
  );

  const openRemoteManager = useCallback(() => {
    if (!repoPath) return;
    const path = repoPath;
    const requestId = ++remoteRequestRef.current;
    setRemoteManager({ path, remotes: [], loading: true });
    void loadRemotes(path).then((remotes) => {
      if (requestId !== remoteRequestRef.current) return;
      setRemoteManager((current) =>
        current?.path === path ? { ...current, remotes, loading: false } : current,
      );
    });
  }, [repoPath, loadRemotes]);

  const runRemoteMutation = useCallback(
    async (action: (path: string) => Promise<unknown>, success: string): Promise<boolean> => {
      const originPath = remoteManager?.path;
      if (!originPath || remoteBusyRef.current) return false;
      remoteBusyRef.current = true;
      setRemoteBusy(true);
      try {
        const ok = await runMutation(action, success);
        if (ok) {
          const requestId = ++remoteRequestRef.current;
          const remotes = await loadRemotes(originPath);
          if (requestId === remoteRequestRef.current) {
            setRemoteManager((current) =>
              current?.path === originPath ? { ...current, remotes, loading: false } : current,
            );
          }
        }
        return ok;
      } finally {
        remoteBusyRef.current = false;
        setRemoteBusy(false);
      }
    },
    [remoteManager, runMutation, loadRemotes],
  );

  const handleAddRemote = useCallback(
    (name: string, url: string) =>
      runRemoteMutation((path) => api.addRemote(path, name, url), `Added remote ${name}.`),
    [runRemoteMutation],
  );

  const handleEditRemote = useCallback(
    (name: string, url: string, pushUrl: string | null) =>
      runRemoteMutation(
        (path) => api.setRemoteUrl(path, name, url, pushUrl),
        `Updated remote ${name}.`,
      ),
    [runRemoteMutation],
  );

  const handleRemoveRemote = useCallback(
    (name: string) =>
      runRemoteMutation((path) => api.removeRemote(path, name), `Removed remote ${name}.`),
    [runRemoteMutation],
  );

  const openSetUpstream = useCallback((branch: string) => {
    setUpstreamDialog(branch);
  }, []);

  const handleSetUpstream = useCallback(
    (branch: string, upstream: string) => {
      void runMutation(
        (path) => api.setBranchUpstream(path, branch, upstream),
        `${branch} now tracks ${upstream}.`,
      );
    },
    [runMutation],
  );

  const handleUnsetUpstream = useCallback(
    (branch: string) => {
      void runMutation(
        (path) => api.setBranchUpstream(path, branch, null),
        `${branch} no longer tracks an upstream.`,
      );
    },
    [runMutation],
  );

  const confirmSetUpstream = useCallback(
    (upstream: string) => {
      const branch = upstreamDialog;
      setUpstreamDialog(null);
      if (branch) handleSetUpstream(branch, upstream);
    },
    [upstreamDialog, handleSetUpstream],
  );

  const handlePushTags = useCallback(() => setPushTagsOpen(true), []);

  const handleConfirmPushTags = useCallback(() => {
    setPushTagsOpen(false);
    void runSync(
      'push',
      (path) => api.pushRepo(path, pushOptionsFor('tags')),
      'Pushed all tags.',
    );
  }, [runSync]);

  const openTagRemoteDialog = useCallback(
    (tagName: string, action: 'push' | 'delete') => {
      const defaultRemote = remoteChoices(snapshot)[0] ?? DEFAULT_REMOTE;
      setTagRemoteDialog({ tagName, action, remote: defaultRemote });
    },
    [snapshot],
  );

  const handlePushTag = useCallback(
    (tagName: string) => openTagRemoteDialog(tagName, 'push'),
    [openTagRemoteDialog],
  );

  const handleDeleteRemoteTag = useCallback(
    (tagName: string) => openTagRemoteDialog(tagName, 'delete'),
    [openTagRemoteDialog],
  );

  const runRemoteTagMutation = useCallback(
    (action: 'push' | 'delete', tagName: string, remote: string) => {
      const originTabId = activeTabId;
      const originPath = repoPath;
      if (!originPath || syncInFlight.current[originTabId]) return;
      syncInFlight.current[originTabId] = true;
      setSyncingTabs((prev) => ({ ...prev, [originTabId]: 'push' }));
      void (async () => {
        try {
          const output =
            action === 'push'
              ? await api.pushTag(originPath, remote, tagName)
              : await api.deleteRemoteTag(originPath, remote, tagName);
          await refreshTab(originTabId);
          pushToast(
            'success',
            action === 'push'
              ? `Pushed tag ${tagName} to ${remote}.${output ? ` ${output.trim()}` : ''}`
              : `Deleted tag ${tagName} from ${remote}.`,
          );
        } catch (error) {
          pushToast('error', errorMessage(error), errorDetails(error));
        } finally {
          syncInFlight.current[originTabId] = false;
          setSyncingTabs((prev) => ({ ...prev, [originTabId]: null }));
        }
      })();
    },
    [activeTabId, repoPath, refreshTab, pushToast],
  );

  const handleConfirmTagRemote = useCallback(() => {
    const target = tagRemoteDialog;
    setTagRemoteDialog(null);
    if (!target || !target.remote.trim()) return;
    const remote = target.remote.trim();
    if (remote.startsWith('-')) {
      pushToast('error', 'Remote names cannot start with "-".');
      return;
    }
    runRemoteTagMutation(target.action, target.tagName, remote);
  }, [tagRemoteDialog, pushToast, runRemoteTagMutation]);

  const handleCheckout = useCallback(
    (name: string) => {
      void runMutation((path) => api.checkoutBranch(path, name), `Switched to ${name}.`);
    },
    [runMutation],
  );

  const handleNewBranch = useCallback(
    (startPoint?: string | null) => {
      if (!repoPath) return;
      // Capture the ref supplied by a Sidebar row/menu action (or undefined for
      // Cmd/Ctrl+B) so the in-app name dialog can create from that start point.
      setBranchStartPoint(startPoint);
      setBranchDialogOpen(true);
    },
    [repoPath],
  );

  const handleCreateBranch = useCallback(
    (value: string) => {
      setBranchDialogOpen(false);
      if (!repoPath) return;
      const name = value.trim();
      if (!name) return;
      // Sidebar row/menu actions provide the clicked ref; Cmd/Ctrl+B calls
      // this with no arguments and falls back to the selected timeline commit.
      void runMutation(
        (path) =>
          api.createBranch(path, {
            name,
            startPoint: branchStartPoint ?? selectedHash ?? null,
            checkout: true,
          }),
        `Created branch ${name}.`,
      );
    },
    [repoPath, runMutation, selectedHash, branchStartPoint],
  );

  /* GIT-74: the Timeline menu only reports intent; App owns every mutation and
   * uses runMutation so each success triggers exactly one scoped refresh. */
  const handleCreateTag = useCallback(
    (name: string, message: string) => {
      const target = tagDialogHash;
      setTagDialogHash(null); // close first: a slow call must not leave a dialog up
      if (!target || !repoPath) return;
      const trimmed = name.trim();
      if (!trimmed) return;
      const annotation = message.trim() ? message : null;
      void runMutation(
        (path) => api.createTag(path, trimmed, target, annotation),
        `Created tag ${trimmed}.`,
      );
    },
    [tagDialogHash, repoPath, runMutation],
  );

  /** GIT-92: only a confirmed dialog reaches the local delete command. One
   * scoped refresh follows through runMutation; remotes are never touched. */
  const handleDeleteTagConfirm = useCallback(() => {
    const name = tagDeleteName;
    setTagDeleteName(null);
    if (!name || !repoPath) return;
    if (selectedTagName === name) {
      setSelectedTagName(null);
      setTagNavKey((key) => key + 1); // clear any open card for the deleted tag
    }
    void runMutation(
      (path) => performTagDelete(path, name, api.deleteTag),
      `Deleted tag ${name}.`,
    );
  }, [tagDeleteName, repoPath, selectedTagName, runMutation]);

  const handleCheckoutCommitConfirm = useCallback(() => {
    const hash = checkoutCommitHash;
    setCheckoutCommitHash(null);
    if (!hash || !repoPath) return;
    void runMutation(
      (path) => api.checkoutCommit(path, hash),
      `Checked out ${hash.slice(0, 7)} in detached HEAD.`,
    );
  }, [checkoutCommitHash, repoPath, runMutation]);

  const handleCherryPick = useCallback(
    (hash: string) => {
      void runMutation(
        (path) => api.cherryPick(path, hash),
        `Cherry-picked ${hash.slice(0, 7)}.`,
      );
    },
    [runMutation],
  );

  const handleRevertCommit = useCallback(
    (hash: string) => {
      void runMutation(
        (path) => api.revertCommit(path, hash),
        `Reverted ${hash.slice(0, 7)}.`,
      );
    },
    [runMutation],
  );

  const handleResetConfirm = useCallback(
    (mode: ResetMode) => {
      const hash = resetDialogHash;
      setResetDialogHash(null);
      if (!hash || !repoPath) return;
      void runMutation(
        (path) => api.resetBranch(path, hash, mode),
        `Reset current branch to ${hash.slice(0, 7)} (${mode}).`,
      );
    },
    [resetDialogHash, repoPath, runMutation],
  );

  /* GIT-85: the squash dialog owns the API call so a hook failure can be shown
   * inline; App still performs exactly one scoped refresh and one success toast. */
  const handleSquashDone = useCallback(
    (oid: string) => {
      setSquashOldestOid(null);
      void refreshTab(activeTabId);
      pushToast('success', `Squashed commits into ${oid.slice(0, 7)}.`);
    },
    [activeTabId, refreshTab, pushToast],
  );

  const handleSquashError = useCallback(
    (message: string, details?: string) => {
      pushToast('error', message, details);
    },
    [pushToast],
  );

  const handleCreateFixupCommit = useCallback(
    (hash: string) => {
      void runMutation(
        (path) => api.createFixupCommit(path, hash),
        `Created fixup commit for ${hash.slice(0, 7)}.`,
      );
    },
    [runMutation],
  );

  const handleDelete = useCallback(
    (name: string) => {
      if (!repoPath) return;
      const originTabId = activeTabId;
      const originPath = repoPath;
      const local = snapshot?.branches.find((branch) => branch.name === name);
      // The backend deletes refs/heads/<name>: a remote-qualified name such as
      // "origin/feature" would target a non-existent local branch.
      const target = local?.name ?? name;
      const requestId = deleteRequestRef.current + 1;
      deleteRequestRef.current = requestId;

      // Listings deliberately report zero unmerged commits (no N+1 scans), so
      // fetch the exact count and remote match only when a delete is requested.
      void (async () => {
        try {
          const info = await api.getBranchDeleteInfo(originPath, target);
          if (
            requestId !== deleteRequestRef.current ||
            activeTabIdRef.current !== originTabId ||
            repoPathRef.current !== originPath
          ) {
            return;
          }
          setDeleteDialog({
            target: info?.name || target,
            unmerged: info?.unmergedCount ?? 0,
            isMerged: info?.isMerged ?? true,
            hasRemote: !!info?.hasRemote,
            force: false,
            step: 'confirm',
          });
        } catch (error) {
          if (
            requestId !== deleteRequestRef.current ||
            activeTabIdRef.current !== originTabId ||
            repoPathRef.current !== originPath
          ) {
            return;
          }
          pushToast('error', errorMessage(error), errorDetails(error));
        }
      })();
    },
    [activeTabId, repoPath, snapshot, pushToast],
  );

  const finishDelete = useCallback(
    (force: boolean, deleteRemote: boolean) => {
      const dialog = deleteDialog;
      setDeleteDialog(null);
      if (!dialog || !repoPath) return;
      void runMutation(
        (path) => api.deleteBranch(path, dialog.target, force, deleteRemote),
        `Deleted ${dialog.target}.`,
      );
    },
    [deleteDialog, repoPath, runMutation],
  );

  const handleDeleteConfirm = useCallback(() => {
    const dialog = deleteDialog;
    if (!dialog) return;
    const force = dialog.force || dialog.step === 'force';

    // An unborn/orphan HEAD may report zero unmerged commits yet still be
    // unmerged — it must not bypass the force-delete confirmation.
    if (dialog.step === 'confirm' && (!dialog.isMerged || dialog.unmerged > 0)) {
      setDeleteDialog({ ...dialog, step: 'force' });
      return;
    }
    if (dialog.step !== 'remote' && dialog.hasRemote) {
      setDeleteDialog({ ...dialog, step: 'remote', force });
      return;
    }
    finishDelete(force, dialog.step === 'remote');
  }, [deleteDialog, finishDelete]);

  // Declining any step (including the force-delete prompt) aborts the whole
  // deletion: no remote prompt and no backend call is made.
  const handleDeleteCancel = useCallback(() => setDeleteDialog(null), []);

  // On the remote prompt, "Delete local only" is the explicit path to finish
  // the deletion without touching the remote. Plain Cancel still aborts all.
  const handleDeleteLocalOnly = useCallback(() => {
    const dialog = deleteDialog;
    if (!dialog) return;
    const force = dialog.force || dialog.step === 'force';
    finishDelete(force, false);
  }, [deleteDialog, finishDelete]);

  /* ---------- GIT-76: merge / rebase / rename / continue / abort ---------- */

  const handleMerge = useCallback((name: string) => {
    setMergeDialog({ name, noFastForward: false });
  }, []);

  const handleMergeConfirm = useCallback(() => {
    const dialog = mergeDialog;
    setMergeDialog(null);
    if (!dialog) return;
    void runMutation(
      (path) => api.mergeBranch(path, dialog.name, dialog.noFastForward),
      `Merged ${dialog.name}.`,
    );
  }, [mergeDialog, runMutation]);

  const handleRebase = useCallback((onto: string) => setRebaseDialog(onto), []);

  const handleRebaseConfirm = useCallback(() => {
    const onto = rebaseDialog;
    setRebaseDialog(null);
    if (!onto) return;
    void runMutation((path) => api.rebaseBranch(path, onto), `Rebased onto ${onto}.`);
  }, [rebaseDialog, runMutation]);

  const handleRename = useCallback((name: string) => setRenameDialog(name), []);

  const handleRenameConfirm = useCallback(
    (value: string) => {
      const oldName = renameDialog;
      setRenameDialog(null);
      const newName = value.trim();
      if (!oldName || !newName || newName === oldName) return;
      void runMutation(
        (path) => api.renameBranch(path, oldName, newName),
        `Renamed ${oldName} to ${newName}.`,
      );
    },
    [renameDialog, runMutation],
  );

  const runOperation = useCallback(
    async (action: (path: string) => Promise<void>, success: string): Promise<void> => {
      if (!repoPath || operationInFlight.current) return;
      const requestId = ++operationRequestRef.current;
      operationInFlight.current = true;
      setOperationBusy(true);
      try {
        await runMutation(action, success);
      } finally {
        // A tab switch bumps the generation; that older operation must not
        // clear the newer tab's busy flag when it eventually resolves.
        if (requestId === operationRequestRef.current) {
          operationInFlight.current = false;
          setOperationBusy(false);
        }
      }
    },
    [repoPath, runMutation],
  );

  const handleContinue = useCallback(() => {
    void runOperation(api.continueOperation, 'Operation continued.');
  }, [runOperation]);

  const handleAbortConfirm = useCallback(() => {
    setAbortDialog(false);
    void runOperation(api.abortOperation, 'Operation aborted.');
  }, [runOperation]);

  // GIT-83: unmerged paths appear in both status buckets; de-duplicate them so
  // the file rail never offers the same conflict twice.
  const conflictedPaths = useCallback((): string[] => {
    const seen = new Set<string>();
    for (const file of [...(status?.staged ?? []), ...(status?.unstaged ?? []), ...(status?.untracked ?? [])]) {
      if (file.status === 'conflict') seen.add(file.path);
    }
    return [...seen];
  }, [status]);

  const openResolver = useCallback((path?: string) => {
    if (!repoPath) return;
    const paths = conflictedPaths();
    if (paths.length === 0) return;
    ensureStatus();
    resolverOriginRef.current = { tabId: activeTabId, path: repoPath };
    setResolverPaths(paths);
    setResolverInitial(path && paths.includes(path) ? path : paths[0]);
  }, [repoPath, conflictedPaths, ensureStatus, activeTabId]);

  const resolveQuick = useCallback((path: string, resolution: ConflictResolution) => {
    void runMutation((originPath) => api.resolveConflictFile(originPath, path, resolution));
  }, [runMutation]);

  // The modal keeps the full rail (with resolved badges) and advances itself;
  // App only owns the single scoped snapshot refresh and the error toast.
  const handleResolverResolved = useCallback((_path: string) => {
    const origin = resolverOriginRef.current;
    if (origin) void refreshTab(origin.tabId);
    else void refresh();
  }, [refreshTab, refresh]);

  const resolverError = useCallback((message: string, details?: string) => {
    pushToast('error', message, details);
  }, [pushToast]);

  // A StagingPanel click selects only that file: the effect above fetches one
  // patch, never the whole working tree or a scan of all untracked files
  // (GIT-64).
  const handleSelectFile = useCallback((path: string, staged: boolean, oldPath: string | null) => {
    setSelectedWorkingFile({ path, staged, oldPath });
    setShowAllWorkingFiles(false);
  }, []);

  /* GIT-97: StagingPanel calls addToGitignore itself; App owns exactly one
   * scoped refresh plus the subtle success toast (and the error toast). */
  const handleIgnoreNotice = useCallback(
    (message: string) => pushToast('success', message),
    [pushToast],
  );
  const handleIgnoreRefresh = useCallback(() => {
    void refreshTab(activeTabId);
  }, [refreshTab, activeTabId]);
  const handleIgnoreError = useCallback(
    (message: string, details?: string) => pushToast('error', message, details),
    [pushToast],
  );

  // The Inspector already loaded this commit's summaries — reuse them so the
  // modal can open focused with no loading flash and fetch patches itself.
  const openCommitDiff = useCallback(
    (hash: string, selectedPath: string | null, files: FileDiffSummary[]) => {
      fullDiffRequestRef.current += 1;
      setFullDiff({ kind: 'commit', hash });
      setFullDiffFiles(files ?? []);
      setFullDiffInitialPath(selectedPath);
      setFullDiffLoading(false);
    },
    [],
  );

  // GIT-75: open (or re-open, after a swap / dot-mode toggle) a comparison.
  // The file list is fetched first; patches stay lazy inside the modal.
  // `fullDiffRequestRef` discards a stale list if the user toggles quickly.
  const openCompare = useCallback(
    (
      base: string,
      target: string,
      baseLabel: string,
      targetLabel: string,
      threeDot: boolean,
    ) => {
      if (!repoPath) return;
      const requestId = ++fullDiffRequestRef.current;
      setFullDiff({ kind: 'compare', base, target, baseLabel, targetLabel, threeDot });
      setFullDiffFiles([]);
      setFullDiffInitialPath(null);
      setFullDiffLoading(true);
      api.getCompareFiles(repoPath, base, target, threeDot)
        .then((files) => {
          if (requestId !== fullDiffRequestRef.current) return;
          setFullDiffFiles(files ?? []);
          setFullDiffLoading(false);
        })
        .catch((error: unknown) => {
          if (requestId !== fullDiffRequestRef.current) return;
          setFullDiffFiles([]);
          setFullDiffLoading(false);
          pushToast('error', errorMessage(error), errorDetails(error));
        });
    },
    [repoPath, pushToast],
  );

  // Sidebar branch menu: compare the clicked branch against the current HEAD.
  const compareWithCurrent = useCallback(
    (target: string, targetLabel: string) => {
      openCompare('HEAD', target, snapshot?.head.branch ?? 'HEAD', targetLabel, true);
    },
    [openCompare, snapshot?.head.branch],
  );

  // Timeline: two explicitly chosen commits use a direct (two-dot) diff; the
  // user can switch to three-dot inside the modal if they want branch style.
  const compareCommits = useCallback(
    (base: string, target: string, baseLabel: string, targetLabel: string) => {
      openCompare(base, target, baseLabel, targetLabel, false);
    },
    [openCompare],
  );

  const openWorkingDiff = useCallback(() => {
    if (!repoPath || !status) return;
    fullDiffRequestRef.current += 1;
    // Freeze the side the user opened. Staging the last hunk of an unstaged
    // file must not silently remount the modal into the staged view with a
    // stale file list; the modal stays on the side it was opened from.
    setFullDiff({ kind: 'working', staged: workingStaged });
    setFullDiffInitialPath(effectiveSelection?.path ?? null);
    setFullDiffLoading(false);
  }, [repoPath, workingStaged, effectiveSelection?.path]);

  // Derive the working-mode modal summaries synchronously from the live status
  // so FullDiffModal sees the refreshed file list on the *same* render that
  // bumps reloadToken after a patch lands. A parent effect would run after the
  // child's reload effect and leave the child refetching a file that just
  // vanished. Commit diffs reuse the summaries snapshotted when they opened.
  const modalFiles = useMemo(() => {
    if (fullDiff?.kind === 'working' && status) {
      const changes = fullDiff.staged ? status.staged : [...status.unstaged, ...status.untracked];
      return changes.map((file) => ({
        path: file.path,
        oldPath: file.oldPath,
        status: file.status,
        additions: 0,
        deletions: 0,
        isBinary: false,
      }));
    }
    return fullDiffFiles;
  }, [fullDiff, status, fullDiffFiles]);

  /** GIT-86: open the file-history viewer from any changed-file entry point. */
  const openFileHistory = useCallback(
    (filePath: string) => {
      if (!repoPath || !filePath) return;
      setFileHistory({ path: repoPath, filePath });
    },
    [repoPath],
  );

  const closeFileHistory = useCallback(() => setFileHistory(null), []);

  /** Selecting a historical commit closes the modal and reveals it in the Timeline. */
  const jumpToFileHistoryCommit = useCallback(
    (oid: string) => {
      // FileHistoryModal can be opened from FullDiffModal; close both so the
      // Timeline and Inspector are not left covered by the full-diff overlay.
      closeFullDiff();
      setFileHistory(null);
      handleSelect(oid);
    },
    [closeFullDiff, handleSelect],
  );

  /** GIT-93: open the reflog for the active tab/repo (palette + TopBar). */
  const openReflog = useCallback(() => {
    if (!repoPath) return;
    setReflog({ path: repoPath });
  }, [repoPath]);

  const closeReflog = useCallback(() => setReflog(null), []);

  /* GIT-93: recovery reuses the existing validated commands/dialogs so all
   * watcher refresh and confirmation guardrails apply. Each action closes the
   * modal first: a mutation changes the reflog and stale rows must not remain
   * actionable against a different HEAD. */
  const reflogRecovery = useMemo(
    () => ({
      onCreateBranch: (oid: string) => {
        closeReflog();
        handleNewBranch(oid);
      },
      onCherryPick: (oid: string) => {
        closeReflog();
        handleCherryPick(oid);
      },
      onReset: (oid: string) => {
        closeReflog();
        setResetDialogHash(oid);
      },
    }),
    [closeReflog, handleNewBranch, handleCherryPick],
  );
  const moveSelection = useCallback(
    (delta: number) => {
      const commits = snapshot?.commits ?? [];
      if (commits.length === 0) return;
      const index = commits.findIndex((commit) => commit.hash === selectedHash);
      const nextIndex = Math.min(commits.length - 1, Math.max(0, index + delta));
      const next = commits[nextIndex];
      if (next) handleSelect(next.hash);
    },
    [snapshot, selectedHash, handleSelect],
  );

  const closeShortcuts = useCallback(() => setShortcutsOpen(false), []);

  // Cmd/Ctrl+Enter from anywhere reveals the composer and puts the caret in the
  // summary field. The field only exists once the Changes tab is mounted, so
  // focus it in an effect after that render instead of querying too early.
  const handleCommitShortcut = useCallback(() => {
    // The composer lives in the right pane: reveal it before focusing so the
    // field exists on the render that the focus effect runs (GIT-81).
    setRightVisible(true);
    setRightTab('changes');
    setFocusCommitSummary(true);
    // Reveal status if it is still pending, without blocking the focus jump.
    ensureStatus();
  }, [ensureStatus]);

  useEffect(() => {
    if (!focusCommitSummary || rightTab !== 'changes') return;
    const summary = document.getElementById('commit-summary');
    if (summary instanceof HTMLInputElement) summary.focus();
    setFocusCommitSummary(false);
  }, [focusCommitSummary, rightTab]);

  const openPalette = useCallback(() => setPaletteOpen(true), []);
  const closePalette = useCallback(() => setPaletteOpen(false), []);

  const handleCheckForUpdates = useCallback(async () => {
    const result = await checkForAppUpdate({ silent: false });
    if (result.status === 'up-to-date') {
      pushToast('info', 'Git Client is up to date.');
    } else if (result.status === 'error') {
      pushToast('error', result.error ?? 'Unable to check for updates.');
    }
  }, [pushToast]);

  // Banner actions run their state-machine transitions and surface any failure
  // as a toast: an install error hides the banner, and a relaunch error keeps
  // it visible while `status === 'ready'`, so neither can fail silently.
  const handleInstallUpdate = useCallback(async () => {
    const result = await installAvailableUpdate();
    if (result.status === 'error' && result.error) {
      pushToast('error', result.error);
    }
  }, [pushToast]);

  const handleRelaunchAfterUpdate = useCallback(async () => {
    const result = await relaunchAfterUpdate();
    if (result.error) {
      pushToast('error', result.error);
    }
  }, [pushToast]);

  /**
   * Palette rows call the very same handlers as the buttons they mirror — no
   * duplicate store logic and no bypass of the sync/commit guards.
   */
  const executePaletteAction = useCallback(
    (action: PaletteAction) => {
      switch (action.type) {
        case 'refresh':
          handleRefresh();
          break;
        case 'fetch':
          handleFetch();
          break;
        case 'fetchPrune':
          handleFetchPrune();
          break;
        case 'manageRemotes':
          openRemoteManager();
          break;
        case 'pull':
          handlePull();
          break;
        case 'pullWithStrategy':
          handlePull(action.strategy);
          break;
        case 'push':
          handlePush();
          break;
        case 'newBranch':
          handleNewBranch();
          break;
        case 'setScope':
          void setHistoryScope(action.scope);
          break;
        case 'setTheme':
          setThemePreference(action.preference);
          break;
        case 'fontIncrease':
          increaseFontScale();
          break;
        case 'fontDecrease':
          decreaseFontScale();
          break;
        case 'fontReset':
          resetFontScale();
          break;
        case 'interactiveRebase': {
          // Prefer the selected ancestor; otherwise rebase the range starting
          // at HEAD's parent (HEAD itself would yield an empty plan).
          const selected =
            selectedHash && selectedHash !== headHash
              ? selectedHash
              : headCommit?.parents[0] ?? headHash;
          if (selected) openInteractiveRebase(selected);
          else pushToast('error', 'There are no commits to rebase yet.');
          break;
        }
        case 'showChanges':
          // Both commands explicitly target the right pane, so a hidden pane
          // must come back (unlike a passive commit-row click).
          setRightVisible(true);
          setRightTab('changes');
          ensureStatus();
          break;
        case 'showInspector':
          setRightVisible(true);
          setRightTab('inspector');
          break;
        case 'toggleLeftSidebar':
          toggleLeftSidebar();
          break;
        case 'toggleRightSidebar':
          toggleRightSidebar();
          break;
        case 'toggleCommandLog':
          toggleCommandLog();
          break;
        case 'updateSubmodules':
          handleUpdateSubmodules(null);
          break;
        case 'checkForUpdates':
          void handleCheckForUpdates();
          break;
        case 'openFullDiff':
          openWorkingDiff();
          break;
        case 'openReflog':
          openReflog();
          break;
        case 'openRepo':
          void handleOpen();
          break;
        case 'cloneRepo':
          handleOpenClone();
          break;
        case 'initRepo':
          handleOpenInit();
          break;
        case 'newTab':
          handleNewTab();
          break;
        case 'shortcuts':
          setShortcutsOpen(true);
          break;
        case 'checkout':
          handleCheckout(action.branch);
          break;
        case 'inspect':
          handleSelect(action.hash);
          break;
        case 'openWorktree':
          handleOpenWorktree(action.path);
          break;
        case 'switchTab':
          selectTab(action.id);
          break;
        case 'openRecent':
          // An empty tab would otherwise stay behind as a dangling tab; fill
          // it instead, matching EmptyState's recent-repository behaviour.
          if (repoPath) void openRepoInNewTab(action.path);
          else void openRepo(action.path);
          break;
        // No backend command exists for these optional capabilities in this
        // build; the builder never emits them unless a host opts in.
        case 'stash':
        case 'compare':
        case 'newWorktree':
          break;
      }
    },
    [
      handleRefresh,
      handleFetch,
      handleFetchPrune,
      openRemoteManager,
      handlePull,
      handlePush,
      handleNewBranch,
      setHistoryScope,
      selectedHash,
      headHash,
      headCommit,
      openInteractiveRebase,
      pushToast,
      setRightTab,
      ensureStatus,
      openWorkingDiff,
      openReflog,
      handleOpen,
      handleOpenClone,
      handleOpenInit,
      handleNewTab,
      handleCheckout,
      handleCheckForUpdates,
      handleSelect,
      handleOpenWorktree,
      selectTab,
      openRepoInNewTab,
      openRepo,
      repoPath,
      toggleLeftSidebar,
      toggleRightSidebar,
      toggleCommandLog,
      handleUpdateSubmodules,
    ],
  );

  // Escape is handled globally (not just on .modal-card) so it closes the
  // active dialog/overlay even when focus is on static text or document.body.
  const handleEscape = useCallback(() => {
    if (blame) {
      setBlame(null);
    } else if (reflog !== null) {
      closeReflog();
    } else if (fileHistory !== null) {
      closeFileHistory();
    } else if (resolverPaths !== null) {
      // The modal traps Escape itself (with unsaved-edit confirmation); this
      // branch is a fallback for focus outside the dialog.
      setResolverPaths(null);
    } else if (paletteOpen) {
      setPaletteOpen(false);
    } else if (cloneDialogOpen) {
      if (!cloneBusy) setCloneDialogOpen(false);
    } else if (initDialogOpen) {
      if (!initBusy) setInitDialogOpen(false);
    } else if (upstreamDialog) {
      setUpstreamDialog(null);
    } else if (remoteManager) {
      setRemoteManager(null);
    } else if (interactiveRebase) {
      setInteractiveRebase(null);
    } else if (patchDialog) {
      setPatchDialog(null);
    } else if (fullDiff) {
      closeFullDiff();
    } else if (resetDialogHash) {
      setResetDialogHash(null);
    } else if (squashOldestOid) {
      if (!squashBusy) setSquashOldestOid(null);
    } else if (tagDialogHash) {
      setTagDialogHash(null);
    } else if (checkoutCommitHash) {
      setCheckoutCommitHash(null);
    } else if (discardDialog) {
      setDiscardDialog(null);
    } else if (tagDeleteName) {
      setTagDeleteName(null);
    } else if (deleteDialog) {
      setDeleteDialog(null);
    } else if (forcePushOpen) {
      setForcePushOpen(false);
    } else if (pushTagsOpen) {
      setPushTagsOpen(false);
    } else if (tagRemoteDialog) {
      setTagRemoteDialog(null);
    } else if (worktreeDialogOpen) {
      setWorktreeDialogOpen(false);
    } else if (lockDialog) {
      setLockDialog(null);
    } else if (removeDialog) {
      setRemoveDialog(null);
    } else if (stashDropReference) {
      setStashDropReference(null);
    } else if (stashDialogOpen) {
      setStashDialogOpen(false);
    } else if (branchDialogOpen) {
      setBranchDialogOpen(false);
    } else if (renameDialog) {
      setRenameDialog(null);
    } else if (mergeDialog) {
      setMergeDialog(null);
    } else if (rebaseDialog) {
      setRebaseDialog(null);
    } else if (abortDialog) {
      setAbortDialog(false);
    } else if (shortcutsOpen) {
      // ShortcutsOverlay sits above the log drawer (z-index 2000 vs 900), so
      // its modal must be dismissed before the drawer behind it.
      setShortcutsOpen(false);
    } else if (commandLogOpen) {
      // The drawer is not a modal: Escape closes it without blocking shortcuts.
      setCommandLogOpen(false);
    }
  }, [
    blame,
    reflog,
    closeReflog,
    fileHistory,
    closeFileHistory,
    resolverPaths,
    paletteOpen,
    cloneDialogOpen,
    cloneBusy,
    initDialogOpen,
    initBusy,
    upstreamDialog,
    remoteManager,
    interactiveRebase,
    patchDialog,
    fullDiff,
    closeFullDiff,
    discardDialog,
    tagDeleteName,
    deleteDialog,
    forcePushOpen,
    pushTagsOpen,
    tagRemoteDialog,
    worktreeDialogOpen,
    lockDialog,
    removeDialog,
    branchDialogOpen,
    renameDialog,
    mergeDialog,
    rebaseDialog,
    abortDialog,
    resetDialogHash,
    squashOldestOid,
    squashBusy,
    tagDialogHash,
    checkoutCommitHash,
    stashDropReference,
    stashDialogOpen,
    commandLogOpen,
    shortcutsOpen,
  ]);

  // Background shortcuts must not fire behind an open modal or shortcuts overlay.
  // Esc stays active via handleEscape so the dialog can always be dismissed.
  const modalsOpen =
    blame !== null ||
    reflog !== null ||
    fileHistory !== null ||
    resolverPaths !== null ||
    paletteOpen ||
    cloneDialogOpen ||
    initDialogOpen ||
    remoteManager !== null ||
    upstreamDialog !== null ||
    !!interactiveRebase ||
    shortcutsOpen ||
    branchDialogOpen ||
    worktreeDialogOpen ||
    lockDialog !== null ||
    removeDialog !== null ||
    deleteDialog !== null ||
    forcePushOpen ||
    pushTagsOpen ||
    tagRemoteDialog !== null ||
    tagDeleteName !== null ||
    discardDialog !== null ||
    renameDialog !== null ||
    mergeDialog !== null ||
    rebaseDialog !== null ||
    abortDialog ||
    fullDiff !== null ||
    stashDropReference !== null ||
    stashDialogOpen ||
    patchDialog !== null ||
    tagDialogHash !== null ||
    checkoutCommitHash !== null ||
    resetDialogHash !== null ||
    squashOldestOid !== null;

  // GIT-89: the warning names the exact branch and upstream that will move.
  const forcePushInfo = forcePushWarning(
    snapshot?.head.branch ?? 'current branch',
    snapshot?.branches.find((branch) => branch.name === snapshot?.head.branch)?.upstream ?? null,
  );
  const tagRemoteOptions = remoteChoices(snapshot);

  const expandedStash =
    fullDiff?.kind === 'commit'
      ? (snapshot?.stashes ?? []).find((stash) => stash.hash === fullDiff.hash) ?? null
      : null;
  const fullDiffTitle =
    fullDiff?.kind === 'compare'
      ? `${fullDiff.baseLabel} → ${fullDiff.targetLabel}`
      : fullDiff?.kind === 'commit'
        ? expandedStash
          ? `${expandedStash.reference} — ${stashMessage(expandedStash)}`
          : (() => {
              const commit = snapshot?.commits.find((entry) => entry.hash === fullDiff.hash);
              return `${commit?.shortHash ?? fullDiff.hash.slice(0, 7)} — ${commit?.subject ?? 'Commit'}`;
            })()
        : 'Working tree changes';
  const fullDiffSubtitle =
    fullDiff?.kind === 'compare'
      ? `Compare · ${fullDiff.threeDot ? 'branch changes (…)' : 'direct diff (..)'}`
      : fullDiff?.kind === 'commit'
        ? expandedStash
          ? `Stash ${expandedStash.shortHash}`
          : `Commit ${fullDiff.hash}`
        : (repoPath ?? undefined);
  const fullDiffSource: FullDiffSource | null =
    fullDiff && repoPath
      ? fullDiff.kind === 'commit'
        ? { kind: 'commit', repoPath, hash: fullDiff.hash }
        : fullDiff.kind === 'compare'
          ? {
              kind: 'compare',
              repoPath,
              base: fullDiff.base,
              target: fullDiff.target,
              baseLabel: fullDiff.baseLabel,
              targetLabel: fullDiff.targetLabel,
              threeDot: fullDiff.threeDot,
            }
          : { kind: 'working', repoPath, staged: fullDiff.staged }
      : null;

  // GIT-85: derive the squash preview from the active snapshot when the dialog
  // opens, so a later refresh cannot silently change the range being confirmed.
  const squashCommits = squashOldestOid
    ? (squashRange(snapshot?.commits ?? [], snapshot?.head?.commitHash, squashOldestOid) ?? [])
    : [];
  const squashPushedWarning = hasUpstream && (snapshot?.ahead ?? 0) < squashCommits.length;

  const focusCommitSearch = useCallback(() => {
    const input = searchInputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, []);

  useShortcuts(
    {
      enabled: !modalsOpen,
      onSearch: focusCommitSearch,
      onOpen: handleOpen,
      onRefresh: handleRefresh,
      onNewBranch: handleNewBranch,
      onCommit: handleCommitShortcut,
      onJumpHead: handleJumpHead,
      onNewTab: handleNewTab,
      onCloseTab: handleCloseActiveTab,
      onPalette: openPalette,
      onToggleShortcuts: () => setShortcutsOpen((open) => !open),
      onToggleLeftSidebar: toggleLeftSidebar,
      onToggleRightSidebar: toggleRightSidebar,
      onToggleCommandLog: toggleCommandLog,
      onFontIncrease: increaseFontScale,
      onFontDecrease: decreaseFontScale,
      onFontReset: resetFontScale,
      onEscape: handleEscape,
      onNavigate: moveSelection,
    },
    !modalsOpen,
    host.kind,
  );

  const showUpdateBanner = host.supportsAutoUpdate && isUpdateBannerVisible(updateState);
  const operation = snapshot?.operation;
  const showBanners = showUpdateBanner || !!operation;

  return (
    <div className={`app-shell${showBanners ? ' app-shell--operation' : ''}`}>
      <TabBar
        tabs={tabs}
        activeTabId={activeTabId}
        onSelect={selectTab}
        onClose={closeTab}
        onNew={handleNewTab}
      />

      {loading && <div className="loading-bar" role="progressbar" aria-label="Loading" />}

      <TopBar
        snapshot={snapshot}
        onRefresh={handleRefresh}
        onOpen={handleOpen}
        onShortcuts={() => setShortcutsOpen(true)}
        onPalette={openPalette}
        onReflog={openReflog}
        onJumpHead={handleJumpHead}
        onFetch={handleFetch}
        onFetchPrune={handleFetchPrune}
        onManageRemotes={openRemoteManager}
        onPull={handlePull}
        onPush={handlePush}
        onForcePush={handleForcePush}
        onPushTags={handlePushTags}
        syncing={syncing}
        leftVisible={leftVisible}
        rightVisible={rightVisible}
        onToggleLeftSidebar={toggleLeftSidebar}
        onToggleRightSidebar={toggleRightSidebar}
        onToggleCommandLog={toggleCommandLog}
        commandLogOpen={commandLogOpen}
      />

      {showBanners && (
        <div className="app-banners">
          {showUpdateBanner && (
            <div className="operation-banner update-banner" role="status" aria-live="polite">
              <span className="operation-banner-icon" aria-hidden="true">
                ↑
              </span>
              <div className="operation-banner-text">
                {updateState.status === 'downloading' ? (
                  <>
                    <strong>Downloading update v{updateState.version}…</strong>
                    {formatUpdateProgress(updateState.downloadedBytes, updateState.totalBytes) && (
                      <span>
                        {formatUpdateProgress(updateState.downloadedBytes, updateState.totalBytes)}
                      </span>
                    )}
                  </>
                ) : updateState.status === 'installing' ? (
                  <strong>Installing update v{updateState.version}…</strong>
                ) : updateState.status === 'ready' ? (
                  <>
                    <strong>Update v{updateState.version} installed</strong>
                    <span> — restart Git Client to finish updating.</span>
                  </>
                ) : (
                  <>
                    <strong>Update available: v{updateState.version}</strong>
                    {updateState.currentVersion && (
                      <span> (current: v{updateState.currentVersion})</span>
                    )}
                  </>
                )}
              </div>
              <div className="operation-banner-actions">
                {updateState.status === 'available' && (
                  <>
                    <button
                      type="button"
                      className="btn btn--small btn--primary"
                      onClick={() => void handleInstallUpdate()}
                    >
                      Update &amp; Restart
                    </button>
                    <button
                      type="button"
                      className="btn btn--small btn--ghost"
                      onClick={dismissUpdateBanner}
                    >
                      Later
                    </button>
                  </>
                )}
                {updateState.status === 'ready' && (
                  <button
                    type="button"
                    className="btn btn--small btn--primary"
                    onClick={() => void handleRelaunchAfterUpdate()}
                  >
                    Restart Now
                  </button>
                )}
              </div>
            </div>
          )}

          {operation && (
            <div
              className={`operation-banner${hasConflicts ? ' operation-banner--conflict' : ''}`}
              role="status"
            >
              <span className="operation-banner-icon" aria-hidden="true">
                {hasConflicts ? '⚠' : '⏳'}
              </span>
              <div className="operation-banner-text">
                <strong>{operationLabel(operation)} in progress</strong>
                {hasConflicts ? (
                  <>
                    <span>
                      {' '}
                      — {operationConflictCount} conflicted file
                      {operationConflictCount === 1 ? '' : 's'}. Resolve them in Changes, then
                      continue.
                    </span>
                    <button
                      type="button"
                      className="operation-banner-link"
                      onClick={() => {
                        // Conflicts are resolved in the right pane: reveal it.
                        setRightVisible(true);
                        setRightTab('changes');
                        // Status may still be pending after a tab/repo switch: ask
                        // for it now so the conflicted files actually appear.
                        ensureStatus();
                        openResolver(conflictedPaths()[0]);
                      }}
                      title="Open the three-way resolver on the first conflicted file"
                    >
                      Resolve Conflicts →
                    </button>
                  </>
                ) : statusLoading ? (
                  <span> — checking working tree…</span>
                ) : (
                  <span> — working tree is clear. Continue to finish or Abort to undo.</span>
                )}
              </div>
              <div className="operation-banner-actions">
                <button
                  type="button"
                  className="btn btn--small btn--primary"
                  disabled={hasConflicts || statusLoading || operationBusy}
                  onClick={handleContinue}
                  title={
                    hasConflicts ? 'Resolve conflicts in Changes first' : 'Continue the operation'
                  }
                >
                  Continue
                </button>
                <button
                  type="button"
                  className="btn btn--small btn--danger"
                  disabled={operationBusy}
                  onClick={() => setAbortDialog(true)}
                  title="Abort the in-progress operation"
                >
                  Abort
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {snapshot ? (
        <div className="workspace" style={{ gridTemplateColumns: workspaceColumns }}>
          <aside
            className="pane sidebar-pane"
            // `display: none` keeps the pane mounted (filter text, expanded
            // folders and selection survive) while CSS Grid gives it no track.
            style={{ display: leftVisible ? undefined : 'none' }}
          >
            <Sidebar
              key={activeTabId}
              snapshot={snapshot}
              selectedHash={selectedHash}
              onSelect={handleSelect}
              onSelectTag={handleSelectTag}
              onDeleteTag={setTagDeleteName}
              onCheckout={handleCheckout}
              onNewBranch={handleNewBranch}
              onDelete={handleDelete}
              onMerge={handleMerge}
              onRebase={handleRebase}
              onRename={handleRename}
              onCompareWithCurrent={compareWithCurrent}
              openWorktreePaths={openWorktreePaths}
              onOpenWorktree={handleOpenWorktree}
              onNewWorktree={handleNewWorktree}
              onPruneWorktrees={handlePruneWorktrees}
              onLockWorktree={handleLockWorktree}
              onUnlockWorktree={handleUnlockWorktree}
              onRemoveWorktree={handleRemoveWorktree}
              submodules={submodules}
              onUpdateSubmodules={handleUpdateSubmodules}
              submoduleBusy={submoduleBusy}
              onManageRemotes={openRemoteManager}
              onSetUpstream={openSetUpstream}
              onUnsetUpstream={handleUnsetUpstream}
              onStashApply={handleStashApply}
              onStashPop={handleStashPop}
              onStashDrop={handleStashDrop}
              stashBusy={stashBusy}
              onToast={pushToast}
              onPushTag={handlePushTag}
              onDeleteRemoteTag={handleDeleteRemoteTag}
              tagBusy={tagBusy}
            />
          </aside>

          {leftVisible && (
            <div
              className="resize-handle"
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize branches sidebar"
              title="Drag to resize the branches sidebar"
              onPointerDown={startResize('left')}
            />
          )}

          {/* Timeline embeds GraphCanvas and owns its own scroll container. */}
          <main className="pane center-pane">
            <Timeline
              key={activeTabId}
              snapshot={snapshot}
              layout={layout}
              selectedHash={selectedHash}
              onSelect={handleSelect}
              historyScope={historyScope}
              historyLimit={historyLimit}
              hasMoreCommits={hasMoreCommits}
              loadingMore={loadingMore}
              onLoadMore={handleLoadMore}
              onCompareCommits={compareCommits}
              onNewBranch={handleNewBranch}
              onNewTag={setTagDialogHash}
              onCheckoutCommit={setCheckoutCommitHash}
              onCherryPick={handleCherryPick}
              onRevertCommit={handleRevertCommit}
              onReset={setResetDialogHash}
              onInteractiveRebase={openInteractiveRebase}
              onSquashCommits={setSquashOldestOid}
              onCreateFixupCommit={handleCreateFixupCommit}
              onToast={pushToast}
              searchFilter={searchFilter}
              onSearchFilterChange={setSearchFilter}
              onClearSearch={clearSearchFilter}
              searching={
                loading &&
                Boolean(
                  searchFilter.query.trim() ||
                    searchFilter.author.trim() ||
                    searchFilter.path.trim(),
                )
              }
              searchInputRef={searchInputRef}
            />
          </main>

          {rightVisible && (
            <div
              className="resize-handle"
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize detail sidebar"
              title="Drag to resize the detail panel"
              onPointerDown={startResize('right')}
            />
          )}

          <section
            className="pane detail-pane"
            // Same as the sidebar: hide, never unmount, so an in-progress
            // CommitComposer draft and StagingPanel selection are preserved.
            style={{ display: rightVisible ? undefined : 'none' }}
          >
            <div className="pane-tabs" role="tablist" aria-label="Detail views">
              <button
                type="button"
                role="tab"
                aria-selected={rightTab === 'inspector'}
                className={`pane-tab${rightTab === 'inspector' ? ' pane-tab--active' : ''}`}
                onClick={() => setRightTab('inspector')}
              >
                Inspector
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={rightTab === 'changes'}
                className={`pane-tab${rightTab === 'changes' ? ' pane-tab--active' : ''}`}
                onClick={() => setRightTab('changes')}
              >
                Changes
                {stagedCount > 0 && <span className="tab-count">{stagedCount}</span>}
              </button>
            </div>

            <div className="pane-body">
              {rightTab === 'inspector' ? (
                // Inspector already loads and renders the selected commit's diff.
                <Inspector
                  snapshot={snapshot}
                  hash={selectedHash}
                  onSelect={handleSelect}
                  selectedTagName={selectedTagName}
                  tagNavKey={tagNavKey}
                  onDeleteTag={setTagDeleteName}
                  onExpandDiff={openCommitDiff}
                  onFileHistory={openFileHistory}
                  onBlame={openBlame}
                />
              ) : (
                <div className="changes-stack">
                  <div className="changes-full-diff-bar">
                    <button
                      type="button"
                      className="btn btn--ghost btn--small"
                      disabled={!hasChanges}
                      onClick={openWorkingDiff}
                      title="Open working-tree diffs in the full-size viewer"
                    >
                      ⤢ Full diff
                    </button>
                  </div>
                  <StagingPanel
                    key={snapshot.path}
                    snapshot={snapshot}
                    onStage={handleStage}
                    onUnstage={handleUnstage}
                    onDiscard={handleDiscard}
                    onDiscardAll={handleDiscardAll}
                    onStageAll={handleStageAll}
                    onUnstageAll={handleUnstageAll}
                    onStash={handleOpenStash}
                    onSelectFile={handleSelectFile}
                    onResolve={openResolver}
                    onUseOurs={(path) => resolveQuick(path, { mode: 'ours' })}
                    onUseTheirs={(path) => resolveQuick(path, { mode: 'theirs' })}
                    onFileHistory={openFileHistory}
                    onBlame={(filePath) => openBlame(filePath, null)}
                    onRefresh={handleIgnoreRefresh}
                    onNotice={handleIgnoreNotice}
                    onIgnoreError={handleIgnoreError}
                  />
                  <CommitComposer
                    key={`${activeTabId}:${repoPath ?? ''}`}
                    stagedCount={stagedCount}
                    hasConflicts={hasConflicts}
                    statusLoading={statusLoading}
                    submitting={committing}
                    headUnborn={snapshot.head.unborn}
                    hasUpstream={hasUpstream}
                    ahead={snapshot.ahead}
                    repoPath={repoPath}
                    headHash={headHash}
                    headCommit={headCommit}
                    commitConfig={commitConfig}
                    onIdentitySaved={() => void refreshCommitConfig()}
                    onCommit={handleCommit}
                  />
                  {effectiveSelection && (
                    <div className="diff-scope-bar">
                      <span className="diff-scope-label" title={effectiveSelection.path}>
                        {effectiveSelection.path}
                      </span>
                      <button
                        type="button"
                        className="diff-scope-toggle"
                        aria-pressed={showAllWorkingFiles}
                        onClick={() => setShowAllWorkingFiles((value) => !value)}
                      >
                        {showAllWorkingFiles ? 'Selected file' : 'All files'}
                      </button>
                    </div>
                  )}
                  <DiffView
                    files={visibleWorkingDiff}
                    loading={changesLoading}
                    repoPath={repoPath}
                    viewMode="unified"
                    mode="working"
                    staged={workingStaged}
                    showOptionsToolbar
                    onApplyPatch={handleApplyPatch}
                  />
                </div>
              )}
            </div>
          </section>
        </div>
      ) : (
        <main className="empty-host">
          <EmptyState
            onOpen={handleOpen}
            onClone={handleOpenClone}
            onInit={handleOpenInit}
            recentRepos={recentRepos}
            onOpenRecent={handleOpenRecent}
            onRemoveRecent={removeRecentRepo}
            onClearRecents={clearRecentRepos}
          />
        </main>
      )}

      <ErrorToasts toasts={toasts} onDismiss={dismissToast} />
      <CommandLogDrawer
        open={commandLogOpen}
        entries={commandLogEntries}
        loading={commandLogLoading}
        currentRepoPath={repoPath}
        mutationsOnly={commandLogMutationsOnly}
        currentRepoOnly={commandLogCurrentRepoOnly}
        onMutationsOnlyChange={setCommandLogMutationsOnly}
        onCurrentRepoOnlyChange={setCommandLogCurrentRepoOnly}
        onRefresh={() => void refreshCommandLog()}
        onClear={() => void clearCommandLog()}
        onClose={() => setCommandLogOpen(false)}
      />
      <CommandPalette
        open={paletteOpen}
        onClose={closePalette}
        commands={paletteCommands}
        onExecute={executePaletteAction}
        hostKind={host.kind}
        mod={modLabel}
      />
      {interactiveRebase && (
        <InteractiveRebaseModal
          key={`${interactiveRebase.path}:${interactiveRebase.ontoOid}`}
          path={interactiveRebase.path}
          ontoOid={interactiveRebase.ontoOid}
          onClose={() => setInteractiveRebase(null)}
          onFinished={finishInteractiveRebase}
        />
      )}
      <ShortcutsOverlay open={shortcutsOpen} onClose={closeShortcuts} hostKind={host.kind} />
      {fullDiff && (
        <FullDiffModal
          // A comparison keeps one identity while the user toggles the dot
          // mode or swaps sides: the modal clears its own patch caches for
          // those changes instead of remounting on every click.
          key={
            fullDiff.kind === 'compare'
              ? `compare:${repoPath ?? ''}`
              : `${fullDiff.kind}:${fullDiff.kind === 'commit' ? fullDiff.hash : fullDiff.staged}`
          }
          open
          title={fullDiffTitle}
          subtitle={fullDiffSubtitle}
          files={modalFiles}
          loading={fullDiffLoading}
          repoPath={repoPath}
          initialPath={fullDiffInitialPath}
          source={fullDiffSource}
          onCompareChange={openCompare}
          onFileHistory={openFileHistory}
          onApplyPatch={handleApplyPatch}
          reloadToken={patchRevision}
          onBlame={openBlame}
          onClose={closeFullDiff}
        />
      )}

      {blame && (
        <BlameModal
          key={`${blame.path}:${blame.filePath}:${blame.rev ?? 'HEAD'}`}
          open
          repoPath={blame.path}
          filePath={blame.filePath}
          rev={blame.rev}
          onClose={closeBlame}
          onCommit={blameCommit}
        />
      )}

      {fileHistory && (
        <FileHistoryModal
          key={`${fileHistory.path}:${fileHistory.filePath}`}
          open
          repoPath={fileHistory.path}
          filePath={fileHistory.filePath}
          onClose={closeFileHistory}
          onJumpToCommit={jumpToFileHistoryCommit}
        />
      )}

      {reflog && (
        <ReflogModal
          key={reflog.path}
          open
          repoPath={reflog.path}
          onClose={closeReflog}
          recovery={reflogRecovery}
        />
      )}

      {branchDialogOpen && (
        <BranchNameDialog
          open
          onConfirm={handleCreateBranch}
          onCancel={() => setBranchDialogOpen(false)}
        />
      )}

      {worktreeDialogOpen && (
        <WorktreeCreateDialog
          open
          branches={snapshot?.branches ?? []}
          worktrees={snapshot?.worktrees ?? []}
          onConfirm={handleCreateWorktree}
          onCancel={() => setWorktreeDialogOpen(false)}
        />
      )}

      {lockDialog && (
        <ConfirmDialog
          open
          title="Lock worktree?"
          confirmLabel="Lock"
          onConfirm={handleConfirmLock}
          onCancel={() => setLockDialog(null)}
        >
          <p>
            Lock <strong>{lockDialog.path}</strong> so it cannot be moved or
            removed accidentally?
          </p>
          <div className="modal-field">
            <label htmlFor="worktree-lock-reason">Reason (optional)</label>
            <input
              id="worktree-lock-reason"
              type="text"
              value={lockDialog.reason}
              onChange={(event) =>
                setLockDialog({ ...lockDialog, reason: event.target.value })
              }
              placeholder="Keep for QA"
            />
          </div>
        </ConfirmDialog>
      )}

      {removeDialog && (
        <ConfirmDialog
          open
          danger
          key={removeDialog.path}
          title="Remove worktree?"
          confirmLabel="Remove worktree"
          extraAction={
            removeDialog.dirty || removeDialog.locked
              ? { label: 'Force remove', onClick: () => handleConfirmRemove(true) }
              : undefined
          }
          onConfirm={() => handleConfirmRemove(false)}
          onCancel={() => setRemoveDialog(null)}
        >
          <p>
            Remove the linked worktree at <strong>{removeDialog.path}</strong> and
            delete its working directory?
          </p>
          {removeDialog.locked && (
            <p>This worktree is locked. Force remove unlocks it first.</p>
          )}
          {removeDialog.dirty && (
            <p>
              It has uncommitted changes. Force remove discards them; otherwise
              Git will refuse to remove it.
            </p>
          )}
          <p>This cannot be undone.</p>
        </ConfirmDialog>
      )}
      {forcePushOpen && (
        <ConfirmDialog
          open
          danger
          title={forcePushInfo.title}
          confirmLabel="Force Push (with lease)"
          onConfirm={handleConfirmForcePush}
          onCancel={() => setForcePushOpen(false)}
        >
          <p>{forcePushInfo.message}</p>
          <p>This rewrites remote history. Continue only if you intend to replace it.</p>
        </ConfirmDialog>
      )}

      {pushTagsOpen && (
        <ConfirmDialog
          open
          title="Push all tags?"
          confirmLabel="Push All Tags"
          onConfirm={handleConfirmPushTags}
          onCancel={() => setPushTagsOpen(false)}
        >
          <p>
            Push all local tags to the current branch&apos;s remote without force:
            a remote tag that already points somewhere else is left untouched
            rather than overwritten. No tags are deleted by this action.
          </p>
        </ConfirmDialog>
      )}

      {tagRemoteDialog && (
        <ConfirmDialog
          open
          danger={tagRemoteDialog.action === 'delete'}
          title={
            tagRemoteDialog.action === 'push' ? 'Push tag to remote?' : 'Delete remote tag?'
          }
          confirmLabel={
            tagRemoteDialog.action === 'push' ? 'Push Tag' : 'Delete Remote Tag'
          }
          onConfirm={handleConfirmTagRemote}
          onCancel={() => setTagRemoteDialog(null)}
        >
          <p>
            {tagRemoteDialog.action === 'push'
              ? `Publish tag "${tagRemoteDialog.tagName}" to the selected remote.`
              : `Delete tag "${tagRemoteDialog.tagName}" from the selected remote. The local tag and local branches are untouched.`}
          </p>
          <div className="modal-field">
            <label htmlFor="tag-remote-picker">Remote</label>
            <select
              id="tag-remote-picker"
              value={tagRemoteDialog.remote}
              onChange={(event) =>
                setTagRemoteDialog({ ...tagRemoteDialog, remote: event.target.value })
              }
            >
              {tagRemoteOptions.map((remote) => (
                <option key={remote} value={remote}>
                  {remote}
                </option>
              ))}
              {!tagRemoteOptions.includes(tagRemoteDialog.remote) && (
                <option value={tagRemoteDialog.remote}>{tagRemoteDialog.remote}</option>
              )}
            </select>
          </div>
          {tagRemoteDialog.action === 'delete' && <p>This cannot be undone.</p>}
        </ConfirmDialog>
      )}

      {tagDialogHash && (
        <TagDialog
          key={tagDialogHash}
          open
          targetHash={tagDialogHash}
          onConfirm={handleCreateTag}
          onCancel={() => setTagDialogHash(null)}
        />
      )}

      {tagDeleteName && (
        <DeleteTagDialog
          open
          name={tagDeleteName}
          onConfirm={handleDeleteTagConfirm}
          onCancel={() => setTagDeleteName(null)}
        />
      )}

      {checkoutCommitHash && (
        <ConfirmDialog
          open
          danger
          title="Checkout detached commit?"
          confirmLabel="Checkout detached"
          onConfirm={handleCheckoutCommitConfirm}
          onCancel={() => setCheckoutCommitHash(null)}
        >
          <p>
            HEAD will move to{' '}
            <strong>{checkoutCommitHash.slice(0, 8)}</strong> with no branch attached. Commits
            made in this state are easy to lose unless you create a branch first.
          </p>
          <p>Uncommitted changes that conflict with this commit will block the checkout.</p>
        </ConfirmDialog>
      )}

      {cloneDialogOpen && (
        <CloneRepoDialog
          open
          initialParentDir={repoParentDir}
          onBusyChange={setCloneBusy}
          onDone={handleCloneDone}
          onCancel={() => setCloneDialogOpen(false)}
        />
      )}

      {initDialogOpen && (
        <InitRepoDialog
          open
          initialTargetDir={repoParentDir}
          onBusyChange={setInitBusy}
          onDone={handleInitDone}
          onCancel={() => setInitDialogOpen(false)}
        />
      )}

      {resetDialogHash && (
        <ResetDialog
          key={resetDialogHash}
          open
          hash={resetDialogHash}
          onConfirm={handleResetConfirm}
          onCancel={() => setResetDialogHash(null)}
        />
      )}

      {squashOldestOid && (
        <SquashCommitsDialog
          key={squashOldestOid}
          open
          repoPath={repoPath ?? ''}
          commits={squashCommits}
          oldestOid={squashOldestOid}
          pushedWarning={squashPushedWarning}
          squash={api.squashCommits}
          onBusyChange={setSquashBusy}
          onDone={handleSquashDone}
          onError={handleSquashError}
          onCancel={() => setSquashOldestOid(null)}
        />
      )}

      {stashDialogOpen && (
        <StashDialog
          open
          onConfirm={handleStashConfirm}
          onCancel={() => setStashDialogOpen(false)}
        />
      )}

      {stashDropReference && (
        <ConfirmDialog
          open
          danger
          title="Drop stash?"
          confirmLabel="Drop stash"
          onConfirm={handleStashDropConfirm}
          onCancel={() => setStashDropReference(null)}
        >
          <p>
            Permanently delete <strong>{stashDropReference}</strong>? This cannot be undone.
          </p>
        </ConfirmDialog>
      )}

      {deleteDialog && (
        <ConfirmDialog
          // Remount on every step so Cancel is refocused (autoFocus runs again);
          // the destructive button must never retain focus across steps.
          key={deleteDialog.step}
          open
          danger
          title={
            deleteDialog.step === 'force'
              ? 'Discard unmerged commits?'
              : deleteDialog.step === 'remote'
                ? 'Delete remote branch?'
                : 'Delete branch?'
          }
          confirmLabel={
            deleteDialog.step === 'force'
              ? 'Force delete'
              : deleteDialog.step === 'remote'
                ? 'Delete remote branch'
                : 'Delete'
          }
          onConfirm={handleDeleteConfirm}
          onCancel={handleDeleteCancel}
          extraAction={
            deleteDialog.step === 'remote'
              ? { label: 'Delete local only', onClick: handleDeleteLocalOnly }
              : undefined
          }
        >
          {deleteDialog.step === 'confirm' && (
            <>
              <p>Delete local branch <strong>{deleteDialog.target}</strong>?</p>
              {deleteDialog.unmerged > 0 && (
                <p>
                  This branch has {deleteDialog.unmerged} unmerged commit(s) that would be
                  discarded.
                </p>
              )}
              <p>This cannot be undone.</p>
            </>
          )}
          {deleteDialog.step === 'force' && (
            <>
              <p>Branch <strong>{deleteDialog.target}</strong> is not fully merged.</p>
              <p>Permanently discard its {deleteDialog.unmerged} unmerged commit(s)?</p>
            </>
          )}
          {deleteDialog.step === 'remote' && (
            <p>Also delete <strong>{deleteDialog.target}</strong> from the remote?</p>
          )}
        </ConfirmDialog>
      )}

      {discardDialog && (
        <ConfirmDialog
          open
          danger
          title="Discard unstaged changes?"
          confirmLabel="Discard changes"
          onConfirm={handleDiscardConfirm}
          onCancel={() => setDiscardDialog(null)}
        >
          {(() => {
            const names = [...discardDialog.trackedPaths, ...discardDialog.untrackedPaths];
            const shown = names.slice(0, 10);
            return (
              <>
                <p>
                  Permanently discard changes in <strong>{names.length}</strong>{' '}
                  file{names.length === 1 ? '' : 's'}?
                </p>
                <ul>
                  {shown.map((name, index) => (
                    <li key={`${name}:${index}`}>{name}</li>
                  ))}
                  {names.length > shown.length && (
                    <li>…and {names.length - shown.length} more</li>
                  )}
                </ul>
                <p>
                  <strong>This cannot be undone.</strong> Unstaged edits will be
                  reverted to the staged version, and untracked files or
                  directories will be deleted from disk permanently.
                </p>
              </>
            );
          })()}
        </ConfirmDialog>
      )}

      {mergeDialog && (
        <ConfirmDialog
          open
          title={`Merge ${mergeDialog.name}?`}
          confirmLabel="Merge"
          onConfirm={handleMergeConfirm}
          onCancel={() => setMergeDialog(null)}
        >
          <p>
            Merge <strong>{mergeDialog.name}</strong> into{' '}
            <strong>{snapshot?.head.branch ?? 'HEAD'}</strong>.
          </p>
          <label className="dialog-check">
            <input
              type="checkbox"
              checked={mergeDialog.noFastForward}
              onChange={(event) =>
                setMergeDialog({ ...mergeDialog, noFastForward: event.target.checked })
              }
            />
            Create merge commit (--no-ff)
          </label>
        </ConfirmDialog>
      )}

      {rebaseDialog && (
        <ConfirmDialog
          open
          title={`Rebase onto ${rebaseDialog}?`}
          confirmLabel="Rebase"
          onConfirm={handleRebaseConfirm}
          onCancel={() => setRebaseDialog(null)}
        >
          <p>
            Rebase <strong>{snapshot?.head.branch ?? 'HEAD'}</strong> onto{' '}
            <strong>{rebaseDialog}</strong>.
          </p>
          <p>Conflicts can be resolved from the Changes tab before continuing.</p>
        </ConfirmDialog>
      )}

      {renameDialog && (
        <BranchNameDialog
          open
          initialName={renameDialog}
          title="Rename branch"
          description={`Rename the local branch '${renameDialog}'. Its commits and upstream stay attached.`}
          confirmLabel="Rename"
          onConfirm={handleRenameConfirm}
          onCancel={() => setRenameDialog(null)}
        />
      )}

      {abortDialog && snapshot?.operation && (
        <ConfirmDialog
          open
          danger
          title={`Abort ${operationLabel(snapshot.operation)}?`}
          confirmLabel="Abort operation"
          onConfirm={handleAbortConfirm}
          onCancel={() => setAbortDialog(false)}
        >
          <p>
            Stop the in-progress {operationLabel(snapshot.operation).toLowerCase()} and restore the
            state before it started?
          </p>
          <p>
            <strong>Conflict resolutions made so far will be discarded.</strong>
          </p>
        </ConfirmDialog>
      )}

      {patchDialog && (
        <ConfirmDialog
          open
          danger
          title={patchDialog.description.startsWith('Discard') ? 'Discard changes?' : 'Apply patch?'}
          confirmLabel={patchDialog.description.startsWith('Discard') ? 'Discard' : 'Apply'}
          onConfirm={handlePatchDiscardConfirm}
          onCancel={() => setPatchDialog(null)}
        >
          <p>
            {patchDialog.description} from this working-tree diff?
          </p>
          <p><strong>This cannot be undone.</strong> The matching lines will be
            reverted to the staged version in the work tree.</p>
        </ConfirmDialog>
      )}

      {resolverPaths !== null && repoPath && (
        <ConflictResolverModal
          repoPath={resolverOriginRef.current?.path ?? repoPath}
          files={resolverPaths}
          initialPath={resolverInitial}
          onClose={() => {
            setResolverPaths(null);
            setResolverInitial(null);
            resolverOriginRef.current = null;
          }}
          onResolved={handleResolverResolved}
          onError={resolverError}
        />
      )}

      {remoteManager && (
        <RemoteManagerModal
          path={remoteManager.path}
          remotes={remoteManager.remotes}
          loading={remoteManager.loading}
          busy={remoteBusy || syncing !== null}
          onClose={() => setRemoteManager(null)}
          onAdd={handleAddRemote}
          onEdit={handleEditRemote}
          onFetchPrune={handleFetchPrune}
          onRemove={handleRemoveRemote}
        />
      )}

      {upstreamDialog && (
        <SetUpstreamDialog
          branch={upstreamDialog}
          candidates={(snapshot?.remoteBranches ?? []).map((branch) => branch.fullName)}
          onConfirm={confirmSetUpstream}
          onCancel={() => setUpstreamDialog(null)}
        />
      )}
    </div>
  );
}
