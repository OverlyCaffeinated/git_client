import * as React from 'react';
import {
  getCommitDiff,
  getCommitFileDiff,
  getCompareDiff,
  getCompareFileDiff,
  getFileContentAtRev,
  getWorkingDiff,
  getWorkingFileDiff,
} from '../api';
import { OpenFileButton } from '../OpenFileButton';
import { swapCompare, withThreeDot, type CompareRequest } from '../compare';
import { host } from '../host';
import {
  clamp,
  fitFullDiffSidebarWidth,
  fullDiffGridColumns,
  FULL_DIFF_SIDEBAR_DEFAULT,
  FULL_DIFF_SIDEBAR_MAX,
  FULL_DIFF_SIDEBAR_MIN,
  FULL_DIFF_SIDEBAR_WIDTH_KEY,
  storedFullDiffSidebarWidth,
} from '../paneLayout';
import type { DiffOptions, FileBlobContent, FileDiff, FileDiffSummary } from '../types';
import {
  DiffView,
  DiffViewModeToggle,
  statusBadge,
  useDiffViewMode,
} from './DiffView';
import {
  apiDiffOptions,
  DiffOptionsToolbar,
  FullFileView,
  useDiffOptions,
} from './diffOptions';
import type { PatchRequest } from './patchBuilder';

/** Where lazily requested patches come from (GIT-64, compare in GIT-75). */
export type FullDiffSource =
  | { kind: 'commit'; repoPath: string; hash: string }
  | { kind: 'working'; repoPath: string; staged: boolean }
  | {
      kind: 'compare';
      repoPath: string;
      base: string;
      target: string;
      baseLabel: string;
      targetLabel: string;
      threeDot: boolean;
    };

export interface FullDiffModalProps {
  open: boolean;
  /** e.g. "65cb915 — Fix checkout race". */
  title: string;
  /** Optional secondary context line shown under the title. */
  subtitle?: string;
  /** Lightweight summaries; no patch bytes are needed to render the sidebar. */
  files: FileDiffSummary[];
  loading: boolean;
  /** Absolute repo root for the "Open file" action (VS Code host only). */
  repoPath?: string | null;
  /** File to focus when the modal opens (from the Inspector or Changes tab). */
  initialPath?: string | null;
  /** When set, sidebar clicks fetch only that file's patch from this source. */
  source?: FullDiffSource | null;
  /** Re-open a comparison after toggling three-dot mode or swapping sides. */
  onCompareChange?(
    base: string,
    target: string,
    baseLabel: string,
    targetLabel: string,
    threeDot: boolean,
  ): void;
  /** GIT-86: open the file-history viewer for the currently selected file. */
  onFileHistory?: (filePath: string) => void;
  /** GIT-70: working-tree patches are applied by App, which owns the RPC. */
  onApplyPatch?: (request: PatchRequest) => void;
  /** Bumped after a patch lands so cached patches are refetched. */
  reloadToken?: number;
  /** GIT-87: blame the selected file (at the commit when viewing one). */
  onBlame?: (filePath: string, rev: string | null) => void;
  onClose(): void;
}

/* Semantic tokens with the dark desktop palette as fallbacks (as in
   Inspector.tsx): var(--green)/var(--accent)/… follow the active theme, so
   these badges stay readable in the desktop light theme and VS Code Light+. */
const BADGE_COLORS: Record<string, { background: string; text: string }> = {
  A: { background: 'var(--green-soft, rgba(46, 160, 67, 0.22))', text: 'var(--green, #7ee787)' },
  M: { background: 'var(--amber-soft, rgba(210, 153, 34, 0.22))', text: 'var(--amber, #e3b341)' },
  D: { background: 'var(--red-soft, rgba(248, 81, 73, 0.22))', text: 'var(--red, #ff7b72)' },
  R: { background: 'var(--accent-soft, rgba(88, 166, 255, 0.22))', text: 'var(--accent, #79c0ff)' },
  C: { background: 'var(--accent-soft, rgba(88, 166, 255, 0.18))', text: 'var(--accent, #a5d6ff)' },
  U: { background: 'var(--purple-soft, rgba(163, 113, 247, 0.22))', text: 'var(--purple, #d2a8ff)' },
  T: { background: 'var(--amber-soft, rgba(210, 153, 34, 0.22))', text: 'var(--amber, #e3b341)' },
  X: { background: 'var(--red-soft, rgba(248, 81, 73, 0.3))', text: 'var(--red, #ffa198)' },
};

const fileId = (index: number): string => `full-diff-file-${index}`;

/** Revision whose blob backs "View Full File" (null for working-tree diffs). */
export function fullFileRevision(source: FullDiffSource | null | undefined): string | null {
  if (!source) return null;
  if (source.kind === 'commit') return source.hash;
  if (source.kind === 'compare') return source.target;
  return null;
}

/** Full file is only meaningful for files that still exist and are text. */
export function canViewFullFile(summary: FileDiffSummary | null | undefined): boolean {
  return Boolean(summary && summary.status !== 'deleted' && !summary.isBinary);
}

interface ErrorLike {
  message?: unknown;
  hint?: unknown;
  friendly?: unknown;
}

function formatError(reason: unknown): string {
  const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;
  if (reason instanceof Error) return text(reason.message) ?? String(reason);
  if (typeof reason === 'string') return text(reason) ?? 'Unknown error';
  if (reason && typeof reason === 'object') {
    const err = reason as ErrorLike;
    return text(err.friendly) ?? text(err.message) ?? text(err.hint) ?? 'Unknown error';
  }
  return 'Unknown error';
}

/** A summary with no patch still deserves a visible header and status badge. */
function placeholderFile(summary: FileDiffSummary): FileDiff {
  return {
    path: summary.path,
    oldPath: summary.oldPath,
    status: summary.status,
    isBinary: summary.isBinary,
    oldSize: null,
    newSize: null,
    hunks: [],
    truncated: false,
    totalLines: 0,
    notice: summary.isBinary ? 'Binary file changed.' : null,
  };
}

/**
 * Spacious GitHub/GitLab-style changed-files view (GIT-47). The sidebar and
 * summary counts come from lightweight `FileDiffSummary`s; patch bodies are
 * fetched one file at a time (GIT-64) and cached for the life of the modal.
 * The explicit "All files" action still uses the capped full-diff endpoints.
 */
export function FullDiffModal(props: FullDiffModalProps): React.ReactElement | null {
  const {
    open,
    title,
    subtitle,
    files,
    loading,
    repoPath,
    initialPath,
    source,
    onCompareChange,
    onFileHistory,
    onApplyPatch,
    reloadToken,
    onBlame,
    onClose,
  } = props;
  const [filter, setFilter] = React.useState('');
  const [selectedPath, setSelectedPath] = React.useState<string | null>(null);
  const [collapsed, setCollapsed] = React.useState<ReadonlySet<string>>(new Set());
  const [patches, setPatches] = React.useState<Record<string, FileDiff>>({});
  const [loadingPaths, setLoadingPaths] = React.useState<ReadonlySet<string>>(new Set());
  const [errors, setErrors] = React.useState<Record<string, string>>({});
  const [allPatches, setAllPatches] = React.useState<FileDiff[] | null>(null);
  const [allLoading, setAllLoading] = React.useState(false);
  const [allError, setAllError] = React.useState<string | null>(null);
  // GIT-78: persisted through HostBridge, so a split preference survives
  // closing the modal and works identically in Tauri and VS Code webviews.
  const [viewMode, setViewMode] = useDiffViewMode();

  // GIT-88: diff options shape every fetched patch; full-file state is local
  // to the open modal and never persisted as a default.
  const [prefs, setPrefs] = useDiffOptions();
  const options: DiffOptions = React.useMemo(() => apiDiffOptions(prefs), [prefs]);
  const [viewFullFile, setViewFullFile] = React.useState(false);
  const [fullBlob, setFullBlob] = React.useState<FileBlobContent | null>(null);
  const [fullLoading, setFullLoading] = React.useState(false);
  const [fullError, setFullError] = React.useState<string | null>(null);
  const fullRequestRef = React.useRef(0);

  // GIT-102: the stored preference stays in [MIN, MAX]; only the rendered
  // width is fitted to the modal so a narrow window cannot crush the diff.
  const [sidebarWidth, setSidebarWidth] = React.useState(() =>
    storedFullDiffSidebarWidth((key) => host.getStoredValue(key)),
  );
  const [containerWidth, setContainerWidth] = React.useState(() =>
    typeof window !== 'undefined' && Number.isFinite(window.innerWidth)
      ? window.innerWidth
      : Number.POSITIVE_INFINITY,
  );
  const [dragging, setDragging] = React.useState(false);
  const fittedSidebarWidth = fitFullDiffSidebarWidth(sidebarWidth, containerWidth);
  const bodyColumns = fullDiffGridColumns(fittedSidebarWidth);

  const modalRef = React.useRef<HTMLDivElement | null>(null);
  const bodyRef = React.useRef<HTMLDivElement | null>(null);
  const dragCleanupRef = React.useRef<(() => void) | null>(null);
  const closeRef = React.useRef<HTMLButtonElement | null>(null);
  const previousFocus = React.useRef<HTMLElement | null>(null);
  const initialAppliedRef = React.useRef(false);
  // Per-path counters keep a slow File A from blocking File B (or cancelling
  // File B's result), while `allRequestRef` keeps "All files" independent of
  // single-file clicks (GIT-64 review).
  const pathRequestRef = React.useRef<Map<string, number>>(new Map());
  // Monotonic across the whole modal lifetime: `pathRequestRef.clear()` on a
  // swap/mode toggle must never reissue an id that an in-flight request holds.
  const nextPathRequestIdRef = React.useRef(0);
  const allRequestRef = React.useRef(0);
  const loadPatchRef = React.useRef<(summary: FileDiffSummary, force?: boolean) => Promise<void>>(
    async () => {},
  );

  const safeFiles = React.useMemo(() => (Array.isArray(files) ? files : []), [files]);

  React.useEffect(() => {
    if (!open) return;
    previousFocus.current = document.activeElement as HTMLElement | null;
    initialAppliedRef.current = false;
    pathRequestRef.current.clear();
    allRequestRef.current += 1;
    setFilter('');
    setCollapsed(new Set());
    setSelectedPath(null);
    setPatches({});
    setLoadingPaths(new Set());
    setErrors({});
    setAllPatches(null);
    setAllLoading(false);
    setAllError(null);
    setViewFullFile(false);
    setFullBlob(null);
    setFullError(null);
    setFullLoading(false);
    fullRequestRef.current += 1;
    closeRef.current?.focus();
    return () => {
      previousFocus.current?.focus?.();
    };
  }, [open]);

  // Latest values for the reload effect: that effect intentionally depends on
  // `reloadToken` alone, so selecting a different file cannot refetch patches.
  const latestRef = React.useRef({ open, source, selectedPath, initialPath, safeFiles, allPatches });
  latestRef.current = { open, source, selectedPath, initialPath, safeFiles, allPatches };
  const firstReloadRef = React.useRef(true);

  const loadPatch = React.useCallback(
    async (summary: FileDiffSummary, force = false): Promise<void> => {
      if (!source || (!force && (patches[summary.path] || loadingPaths.has(summary.path)))) return;
      const requestId = ++nextPathRequestIdRef.current;
      pathRequestRef.current.set(summary.path, requestId);
      setLoadingPaths((previous) => new Set(previous).add(summary.path));
      setErrors((previous) => ({ ...previous, [summary.path]: '' }));
      try {
        const patch =
          source.kind === 'commit'
            ? await getCommitFileDiff(
                source.repoPath,
                source.hash,
                summary.path,
                summary.oldPath,
                options,
              )
            : source.kind === 'compare'
              ? await getCompareFileDiff(
                  source.repoPath,
                  source.base,
                  source.target,
                  source.threeDot,
                  summary.path,
                  summary.oldPath,
                  options,
                )
              : await getWorkingFileDiff(
                  source.repoPath,
                  source.staged,
                  summary.path,
                  summary.oldPath,
                  options,
                );
        if (requestId !== pathRequestRef.current.get(summary.path)) return;
        setPatches((previous) => ({
          ...previous,
          [summary.path]: patch ?? placeholderFile(summary),
        }));
      } catch (reason) {
        if (requestId !== pathRequestRef.current.get(summary.path)) return;
        setErrors((previous) => ({ ...previous, [summary.path]: formatError(reason) }));
      } finally {
        // A newer request for a *different* path must not leave this path's
        // spinner active forever; only a newer request for this same path
        // (after a close/reopen) may skip the cleanup.
        if (requestId === pathRequestRef.current.get(summary.path)) {
          setLoadingPaths((previous) => {
            const next = new Set(previous);
            next.delete(summary.path);
            return next;
          });
        }
      }
    },
    [source, patches, loadingPaths, options],
  );
  loadPatchRef.current = loadPatch;

  // Apply the requested file once summaries are available. This also covers
  // working-tree diffs that finish loading after the modal opens.
  React.useEffect(() => {
    if (!open || initialAppliedRef.current || loading || safeFiles.length === 0) return;
    initialAppliedRef.current = true;
    // Without a requested path, focus the first file rather than opening on
    // the "nothing loaded yet" empty state.
    const initial = initialPath
      ? safeFiles.find((file) => file.path === initialPath)
      : safeFiles[0];
    setSelectedPath(initial?.path ?? null);
    if (initial) void loadPatchRef.current(initial);
  }, [open, loading, initialPath, safeFiles]);

  // A patch applied from inside the modal (or the Changes pane) invalidates
  // cached patches. Drop them and refetch the focused file with a fresh
  // request id so an older in-flight patch cannot land afterwards.
  React.useEffect(() => {
    if (firstReloadRef.current) {
      firstReloadRef.current = false;
      return;
    }
    const {
      open: isOpen,
      source: activeSource,
      selectedPath: selected,
      initialPath: initial,
      safeFiles: summaries,
      allPatches: hadAll,
    } = latestRef.current;
    if (!isOpen || !activeSource) return;
    pathRequestRef.current.clear();
    allRequestRef.current += 1;
    setPatches({});
    setErrors({});
    setAllPatches(null);
    // Clearing the request ids invalidates in-flight loads, whose `finally`
    // can no longer clear their own spinner. Reset both explicitly or the
    // affected rows stay stuck in the loading state forever.
    setLoadingPaths(new Set());
    setAllLoading(false);
    setCollapsed(new Set());
    if (selected === null && hadAll) {
      // The "All files" view was active: refetch the whole diff, otherwise
      // every file except the first would disappear from the sidebar.
      void loadAllRef.current(true);
      return;
    }
    const summary =
      summaries.find((candidate) => candidate.path === selected) ??
      summaries.find((candidate) => candidate.path === initial) ??
      summaries[0] ??
      null;
    setSelectedPath(summary?.path ?? null);
    if (summary) void loadPatchRef.current(summary, true);
  }, [reloadToken]);

  const loadAll = React.useCallback(async (force = false): Promise<void> => {
    if (!source || (!force && (allPatches || allLoading))) return;
    const requestId = ++allRequestRef.current;
    setAllLoading(true);
    setAllError(null);
    try {
      const all =
        source.kind === 'commit'
          ? await getCommitDiff(source.repoPath, source.hash, options)
          : source.kind === 'compare'
            ? await getCompareDiff(
                source.repoPath,
                source.base,
                source.target,
                source.threeDot,
                options,
              )
            : await getWorkingDiff(source.repoPath, source.staged, options);
      if (requestId === allRequestRef.current) setAllPatches(all ?? []);
    } catch (reason) {
      if (requestId === allRequestRef.current) setAllError(formatError(reason));
    } finally {
      if (requestId === allRequestRef.current) setAllLoading(false);
    }
  }, [source, allPatches, allLoading, options]);
  const loadAllRef = React.useRef<(force?: boolean) => Promise<void>>(loadAll);
  loadAllRef.current = loadAll;

  // GIT-88: changing whitespace/context options invalidates every cached
  // patch, since the same file can now produce a completely different hunk
  // set. The first render uses the persisted defaults and needs no refetch.
  const firstOptionsRef = React.useRef(true);
  React.useEffect(() => {
    if (firstOptionsRef.current) {
      firstOptionsRef.current = false;
      return;
    }
    // Read `open` from the latest ref: re-opening the modal must not run this
    // effect and clear the freshly computed initialPath selection.
    const {
      open: isOpen,
      selectedPath: selected,
      safeFiles: summaries,
      allPatches: hadAll,
    } = latestRef.current;
    if (!isOpen) return;
    pathRequestRef.current.clear();
    allRequestRef.current += 1;
    setPatches({});
    setErrors({});
    setLoadingPaths(new Set());
    setAllPatches(null);
    setAllLoading(false);
    setAllError(null);
    setCollapsed(new Set());
    if (selected === null && hadAll) {
      void loadAllRef.current(true);
      return;
    }
    const summary =
      summaries.find((candidate) => candidate.path === selected) ?? summaries[0] ?? null;
    setSelectedPath(summary?.path ?? null);
    if (summary) void loadPatchRef.current(summary, true);
  }, [options]);

  // Switching comparison direction or mode invalidates every cached patch:
  // the same path can have a completely different diff on the new side.
  const resetPatches = React.useCallback(() => {
    pathRequestRef.current.clear();
    allRequestRef.current += 1;
    initialAppliedRef.current = false;
    // A filter from the previous comparison must not hide the auto-selected
    // first file or produce "No patch is available for this file".
    setFilter('');
    setSelectedPath(null);
    setPatches({});
    setLoadingPaths(new Set());
    setErrors({});
    setAllPatches(null);
    setAllLoading(false);
    setAllError(null);
  }, []);

  const changeCompare = (next: CompareRequest): void => {
    if (!onCompareChange || !compare) return;
    // Clicking the already-active mode button is a no-op: do not drop caches
    // and refetch the same comparison for nothing.
    if (
      next.base === compare.base &&
      next.target === compare.target &&
      next.threeDot === compare.threeDot
    ) {
      return;
    }
    resetPatches();
    onCompareChange(next.base, next.target, next.baseLabel, next.targetLabel, next.threeDot);
  };

  const matchingFiles = React.useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!needle) return safeFiles;
    return safeFiles.filter(
      (file) =>
        file.path.toLowerCase().includes(needle) ||
        (file.oldPath ?? '').toLowerCase().includes(needle),
    );
  }, [safeFiles, filter]);

  const matchingPaths = React.useMemo(
    () => new Set(matchingFiles.map((file) => file.path)),
    [matchingFiles],
  );

  const visibleFiles = React.useMemo(() => {
    if (selectedPath) {
      if (!matchingPaths.has(selectedPath)) return [];
      // A lazily fetched single-file patch is authoritative: `allPatches`
      // may be a truncated stub from the capped full-diff endpoint.
      const patch = patches[selectedPath];
      if (patch) return [patch];
      const fromAll = allPatches?.find((file) => file.path === selectedPath);
      return fromAll ? [fromAll] : [];
    }
    const loaded = allPatches ?? Object.values(patches);
    return loaded.filter((file) => matchingPaths.has(file.path));
  }, [selectedPath, matchingPaths, allPatches, patches]);

  const stats = React.useMemo(
    () =>
      safeFiles.reduce(
        (total, file) => ({
          additions: total.additions + file.additions,
          deletions: total.deletions + file.deletions,
        }),
        { additions: 0, deletions: 0 },
      ),
    [safeFiles],
  );

  const mainLoading =
    loading ||
    (selectedPath !== null && loadingPaths.has(selectedPath)) ||
    (selectedPath === null && !allPatches && allLoading);
  const patchError = selectedPath ? errors[selectedPath] : null;
  const compare = source?.kind === 'compare' ? source : null;

  // GIT-88: full-file view is offered on commit/compare diffs for files that
  // still exist at the selected revision (deleted/binary files are disabled).
  const selectedSummary = safeFiles.find((file) => file.path === selectedPath) ?? null;
  const fullFileRev = fullFileRevision(source);
  const fullFileEnabled = Boolean(fullFileRev && canViewFullFile(selectedSummary));
  const showFullFile = viewFullFile && fullFileEnabled;

  React.useEffect(() => {
    if (!open || !showFullFile || !fullFileRev || !selectedPath || !repoPath) return;
    const requestId = ++fullRequestRef.current;
    setFullLoading(true);
    setFullError(null);
    setFullBlob(null);
    void getFileContentAtRev(repoPath, fullFileRev, selectedPath)
      .then((blob) => {
        if (requestId === fullRequestRef.current) setFullBlob(blob);
      })
      .catch((reason: unknown) => {
        if (requestId === fullRequestRef.current) setFullError(formatError(reason));
      })
      .finally(() => {
        if (requestId === fullRequestRef.current) setFullLoading(false);
      });
    // Invalidate an in-flight blob read when the selection/revision changes or
    // the modal closes, so a stale response cannot overwrite the new one.
    return () => {
      fullRequestRef.current += 1;
    };
  }, [open, showFullFile, fullFileRev, selectedPath, repoPath]);

  // Scroll the right pane to the file selected in the left pane.
  React.useEffect(() => {
    if (!open || !selectedPath) return;
    const index = visibleFiles.findIndex((file) => file.path === selectedPath);
    if (index < 0) return;
    const frame = window.requestAnimationFrame(() => {
      document.getElementById(fileId(index))?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    return () => window.cancelAnimationFrame(frame);
  }, [open, selectedPath, visibleFiles]);

  const trapFocus = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Tab' || !modalRef.current) return;
    const focusable = Array.from(
      modalRef.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((element) => element.offsetParent !== null);
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (
      event.shiftKey &&
      (active === first || active === modalRef.current || !modalRef.current.contains(active))
    ) {
      event.preventDefault();
      last.focus();
    } else if (
      !event.shiftKey &&
      (active === last || active === modalRef.current || !modalRef.current.contains(active))
    ) {
      event.preventDefault();
      first.focus();
    }
  };

  const toggleCollapse = React.useCallback((path: string) => {
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const selectFile = (file: FileDiffSummary): void => {
    setSelectedPath(file.path);
    void loadPatch(file);
  };

  const selectAll = (): void => {
    setSelectedPath(null);
    void loadAllRef.current();
  };

  // GIT-102: persist the configured width through HostBridge so both Tauri
  // desktop and the VS Code webview restore it on the next open/reload.
  React.useEffect(() => {
    try {
      host.setStoredValue(FULL_DIFF_SIDEBAR_WIDTH_KEY, String(sidebarWidth));
    } catch {
      // Storage may be unavailable; resizing still works for this session.
    }
  }, [sidebarWidth]);

  // Track the actual body width (94vw modal, borders, host chrome) instead of
  // assuming window.innerWidth. ResizeObserver handles viewport and host-panel
  // resizes; the window listener covers environments without ResizeObserver.
  React.useEffect(() => {
    if (!open) return;
    const body = bodyRef.current;
    const measure = (width: number) => {
      if (Number.isFinite(width) && width > 0) setContainerWidth(width);
    };
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined' && body) {
      observer = new ResizeObserver((entries) => {
        const entry = entries[0];
        if (entry) measure(entry.contentRect.width);
      });
      observer.observe(body);
    }
    const onResize = () => measure(body?.clientWidth ?? window.innerWidth);
    window.addEventListener('resize', onResize);
    onResize();
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', onResize);
    };
  }, [open]);

  const cleanupDrag = React.useCallback((notify = true) => {
    const cleanup = dragCleanupRef.current;
    dragCleanupRef.current = null;
    cleanup?.();
    if (notify) setDragging(false);
  }, []);

  // A drag interrupted by unmount must never leave global listeners or the
  // body-wide col-resize cursor behind.
  React.useEffect(() => () => cleanupDrag(false), [cleanupDrag]);
  // `!open` returns null without unmounting the component, so closing the modal
  // mid-drag (e.g. Escape) must release the listeners and body class itself.
  React.useEffect(() => {
    if (!open) cleanupDrag();
  }, [open, cleanupDrag]);

  const startResize = (
    event: React.PointerEvent<HTMLDivElement> | React.MouseEvent<HTMLDivElement>,
  ): void => {
    if (event.button !== 0) return;
    if (dragCleanupRef.current) return;
    event.preventDefault();
    const startX = event.clientX;
    // Start from the fitted width: a narrow viewport may have reduced the
    // rendered sidebar below the stored preference, and dragging from the
    // preference would create a dead zone before the handle appears to move.
    const startWidth = fittedSidebarWidth;
    const onMove = (move: PointerEvent | MouseEvent) => {
      const next = clamp(
        startWidth + (move.clientX - startX),
        FULL_DIFF_SIDEBAR_MIN,
        FULL_DIFF_SIDEBAR_MAX,
      );
      setSidebarWidth(next);
    };
    const onUp = () => cleanupDrag();
    const win = typeof window !== 'undefined' ? window : null;
    win?.addEventListener('pointermove', onMove as EventListener);
    win?.addEventListener('pointerup', onUp);
    win?.addEventListener('pointercancel', onUp);
    // Mouse listeners make drag work in hosts/callers that dispatch mouse
    // events rather than pointer events. Both compute from the same origin, so
    // duplicate pointer+mouse move events are idempotent.
    win?.addEventListener('mousemove', onMove as EventListener);
    win?.addEventListener('mouseup', onUp);
    document.body?.classList?.add?.('is-resizing');
    dragCleanupRef.current = () => {
      win?.removeEventListener('pointermove', onMove as EventListener);
      win?.removeEventListener('pointerup', onUp);
      win?.removeEventListener('pointercancel', onUp);
      win?.removeEventListener('mousemove', onMove as EventListener);
      win?.removeEventListener('mouseup', onUp);
      document.body?.classList?.remove?.('is-resizing');
    };
    setDragging(true);
  };

  const resetSidebarWidth = (): void => {
    cleanupDrag();
    setSidebarWidth(FULL_DIFF_SIDEBAR_DEFAULT);
  };

  const onResizeKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const step = event.shiftKey ? 48 : 16;
    let next: number;
    // Step from the rendered (fitted) width so ArrowLeft has an immediate
    // effect even when the stored preference exceeds the available viewport.
    if (event.key === 'ArrowLeft') next = fittedSidebarWidth - step;
    else if (event.key === 'ArrowRight') next = fittedSidebarWidth + step;
    else if (event.key === 'Home') next = FULL_DIFF_SIDEBAR_MIN;
    else if (event.key === 'End') next = FULL_DIFF_SIDEBAR_MAX;
    else return;
    event.preventDefault();
    event.stopPropagation();
    setSidebarWidth(clamp(next, FULL_DIFF_SIDEBAR_MIN, FULL_DIFF_SIDEBAR_MAX));
  };

  if (!open) return null;

  return (
    <div className="full-diff-overlay" onMouseDown={onClose}>
      <div
        ref={modalRef}
        className="full-diff-modal"
        role="dialog"
        aria-modal="true"
        tabIndex={-1}
        aria-label="Changed files full diff"
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={trapFocus}
      >
        <header className="full-diff-header">
          <div className="full-diff-heading">
            <div className="full-diff-title" title={title}>{title}</div>
            {subtitle && <div className="full-diff-subtitle">{subtitle}</div>}
          </div>
          {compare && (
            <div className="full-diff-compare-controls" role="group" aria-label="Comparison mode">
              <button
                type="button"
                className={`compare-mode${compare.threeDot ? ' is-active' : ''}`}
                aria-pressed={compare.threeDot}
                title="Diff against the merge base (PR-style, ...)"
                onClick={() => changeCompare(withThreeDot(compare, true))}
              >
                Branch changes (…)
              </button>
              <button
                type="button"
                className={`compare-mode${!compare.threeDot ? ' is-active' : ''}`}
                aria-pressed={!compare.threeDot}
                title="Direct tree diff (..)"
                onClick={() => changeCompare(withThreeDot(compare, false))}
              >
                Direct diff (..)
              </button>
              <button
                type="button"
                className="compare-swap"
                title="Swap comparison direction"
                aria-label="Swap comparison direction"
                onClick={() => changeCompare(swapCompare(compare))}
              >
                ⇄
              </button>
            </div>
          )}
          {onBlame && (
            <button
              type="button"
              className="full-diff-blame"
              disabled={!selectedPath}
              title={
                selectedPath
                  ? `Blame ${selectedPath} line by line`
                  : 'Select a changed file to blame it'
              }
              onClick={() => {
                if (selectedPath) {
                  // For a comparison, blame the target side so files unique to
                  // the compared branch are still available.
                  const rev =
                    source?.kind === 'commit'
                      ? source.hash
                      : source?.kind === 'compare'
                        ? source.target
                        : null;
                  onBlame(selectedPath, rev);
                }
              }}
            >
              Blame
            </button>
          )}
          {selectedPath && (
            <>
              <OpenFileButton repoPath={repoPath} relativePath={selectedPath} />
              {onFileHistory && (
                <button
                  type="button"
                  className="full-diff-file-history"
                  title="Show this file's commit history"
                  onClick={() => onFileHistory(selectedPath)}
                >
                  File History
                </button>
              )}
            </>
          )}
          <DiffOptionsToolbar
            ignoreWhitespace={prefs.ignoreWhitespace}
            contextLines={prefs.contextLines}
            onIgnoreWhitespaceChange={(ignoreWhitespace) => setPrefs({ ignoreWhitespace })}
            onContextLinesChange={(contextLines) => setPrefs({ contextLines })}
            showViewFullFile={Boolean(fullFileRev)}
            viewFullFile={viewFullFile}
            viewFullFileDisabled={!fullFileEnabled}
            onViewFullFileChange={setViewFullFile}
          />
          <DiffViewModeToggle mode={viewMode} onChange={setViewMode} />
          <div className="full-diff-stats" aria-label="Diff summary">
            <span title="Changed files">
              {safeFiles.length} {safeFiles.length === 1 ? 'file' : 'files'}
            </span>
            <span className="diff-additions">+{stats.additions}</span>
            <span className="diff-deletions">−{stats.deletions}</span>
          </div>
          <button ref={closeRef} type="button" className="full-diff-close" onClick={onClose}>
            ← Back to repository
          </button>
        </header>

        <div
          ref={bodyRef}
          className="full-diff-body"
          style={{ gridTemplateColumns: bodyColumns }}
        >
          <aside className="full-diff-sidebar" aria-label="Changed files">
            <input
              className="full-diff-filter"
              type="text"
              value={filter}
              placeholder="Filter changed files…"
              aria-label="Filter changed files"
              onChange={(event) => {
                setFilter(event.target.value);
                setSelectedPath(null);
              }}
            />
            <button
              type="button"
              className={`full-diff-file-row full-diff-all-row${selectedPath === null ? ' is-active' : ''}`}
              onClick={selectAll}
            >
              <span className="full-diff-badge full-diff-badge--all">Σ</span>
              <span className="full-diff-file-path">All files</span>
              <span className="full-diff-file-count">{matchingFiles.length}</span>
            </button>
            <div className="full-diff-file-list">
              {matchingFiles.map((file, index) => {
                const badge = statusBadge(file.status);
                const color = BADGE_COLORS[badge] ?? {
                  background: 'var(--bg-row, #30363d)',
                  text: 'var(--text, #c9d1d9)',
                };
                const pathLabel =
                  file.oldPath && file.oldPath !== file.path
                    ? `${file.oldPath} → ${file.path}`
                    : file.path;
                return (
                  <button
                    key={`${file.path}:${index}`}
                    type="button"
                    className={`full-diff-file-row${selectedPath === file.path ? ' is-active' : ''}`}
                    title={pathLabel}
                    onClick={() => selectFile(file)}
                  >
                    <span
                      className="full-diff-badge"
                      style={{ background: color.background, color: color.text }}
                    >
                      {badge}
                    </span>
                    <span className="full-diff-file-path">{pathLabel}</span>
                    <span
                      className="full-diff-file-count"
                      title={`+${file.additions} / -${file.deletions}`}
                    >
                      <span className="diff-additions">+{file.additions}</span>{' '}
                      <span className="diff-deletions">−{file.deletions}</span>
                    </span>
                  </button>
                );
              })}
              {!loading && matchingFiles.length === 0 && (
                <div className="full-diff-empty">No changed files to display.</div>
              )}
            </div>
          </aside>

          <div
            className={`pane-handle${dragging ? ' is-dragging' : ''}`}
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize changed files sidebar"
            aria-valuemin={FULL_DIFF_SIDEBAR_MIN}
            aria-valuemax={FULL_DIFF_SIDEBAR_MAX}
            aria-valuenow={fittedSidebarWidth}
            title="Drag to resize · Double-click to reset"
            tabIndex={0}
            onPointerDown={startResize}
            onMouseDown={startResize}
            onDoubleClick={resetSidebarWidth}
            onKeyDown={onResizeKeyDown}
          />

          <main className="full-diff-main">
            {patchError && (
              <div className="full-diff-empty" role="alert">
                Could not load this file: {patchError}
              </div>
            )}
            {allError && (
              <div className="full-diff-empty" role="alert">
                Could not load all files: {allError}
              </div>
            )}
            {!showFullFile && !mainLoading && !patchError && visibleFiles.length === 0 && (
              <div className="full-diff-empty">
                {selectedPath === null
                  ? 'Only files whose patch has been loaded are shown. Select a file (or “All files”) to load its diff.'
                  : 'No patch is available for this file.'}
              </div>
            )}
            {showFullFile ? (
              <FullFileView blob={fullBlob} loading={fullLoading} error={fullError} />
            ) : (
              (mainLoading || visibleFiles.length > 0) && (
              <DiffView
                files={visibleFiles}
                loading={mainLoading}
                repoPath={repoPath}
                fileId={(_file, index) => fileId(index)}
                collapsedPaths={collapsed}
                onToggleCollapse={toggleCollapse}
                viewMode={viewMode}
                mode={source?.kind === 'working' ? 'working' : 'commit'}
                staged={source?.kind === 'working' ? source.staged : false}
                onApplyPatch={source?.kind === 'working' ? onApplyPatch : undefined}
              />
              )
            )}
          </main>
        </div>
      </div>
    </div>
  );
}

export default FullDiffModal;
