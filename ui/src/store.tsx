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
import type { RepoSnapshot, Toast } from './types';

export type { Toast } from './types';

/** Exact AppState from the UI contract. */
export interface AppState {
  repoPath: string | null;
  snapshot: RepoSnapshot | null;
  loading: boolean;
  toasts: Toast[];
  selectedHash: string | null;
  refresh(): Promise<void>;
  openRepo(path: string): Promise<void>;
  pushToast(kind: string, message: string, details?: string): void;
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

function makeToast(kind: string, message: string, details?: string): Toast {
  toastSequence += 1;
  return {
    id: `toast-${Date.now()}-${toastSequence}`,
    kind,
    message,
    details,
  };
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
 * Commands may return an `OperationResult` with an embedded fresh snapshot, a
 * bare `RepoSnapshot`, or nothing at all depending on the Rust signature.
 * Accept all three so the store never breaks when the backend evolves.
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

const AppContext = createContext<AppState | null>(null);

export function AppProvider({ children }: { children: ReactNode }) {
  const [repoPath, setRepoPath] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<RepoSnapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [selectedHash, setSelectedHash] = useState<string | null>(null);

  // Only the newest load/openRepo request may commit its result: a slow request
  // for an older repository must not overwrite a newer one.
  const requestIdRef = useRef(0);
  // Track concurrent requests so finishing one does not clear `loading` while
  // another is still in flight.
  const inFlightRef = useRef(0);
  // The auto-load effect reads the latest snapshot from a ref, so it can depend
  // on `[repoPath, load]` only. A failed load then cannot retrigger itself by
  // clearing `snapshot` while `repoPath` stays set.
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;

  const beginRequest = useCallback(() => {
    inFlightRef.current += 1;
    setLoading(true);
  }, []);

  const endRequest = useCallback(() => {
    inFlightRef.current = Math.max(0, inFlightRef.current - 1);
    setLoading(inFlightRef.current > 0);
  }, []);

  const pushToast = useCallback((kind: string, message: string, details?: string) => {
    setToasts((prev) => [...prev, makeToast(kind, message, details)].slice(-8));
  }, []);

  const reportError = useCallback((error: unknown) => {
    setToasts((prev) => [...prev, toastFromError(error)].slice(-8));
  }, []);

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((toast) => toast.id !== id));
  }, []);

  const selectCommit = useCallback((hash: string | null) => {
    setSelectedHash(hash);
  }, []);

  const load = useCallback(
    async (path: string) => {
      const requestId = ++requestIdRef.current;
      beginRequest();
      try {
        const snap = await api.getSnapshot(path);
        if (requestId !== requestIdRef.current) return;
        setSnapshot(snap);
        setRepoPath(snap.path || path);
        setSelectedHash((prev) =>
          prev && snap.commits.some((commit) => commit.hash === prev)
            ? prev
            : snap.head?.commitHash ?? snap.commits[0]?.hash ?? null,
        );
      } catch (error) {
        if (requestId !== requestIdRef.current) return;
        reportError(error);
        // Keep the last good snapshot. Clearing it while `repoPath` remains set
        // flips the workspace to EmptyState and makes auto-load fail in a loop.
      } finally {
        endRequest();
      }
    },
    [beginRequest, endRequest, reportError],
  );

  const refresh = useCallback(async () => {
    if (!repoPath) return;
    await load(repoPath);
  }, [repoPath, load]);

  const openRepo = useCallback(
    async (path: string) => {
      const target = path.trim();
      if (!target) {
        pushToast('error', 'Enter a path to a Git repository.');
        return;
      }
      const requestId = ++requestIdRef.current;
      beginRequest();
      try {
        const result = await api.openRepository(target);
        if (requestId !== requestIdRef.current) return;
        const snap = snapshotFrom(result);
        if (snap) {
          setRepoPath(snap.path || target);
          setSnapshot(snap);
          setSelectedHash(snap.head?.commitHash ?? snap.commits[0]?.hash ?? null);
        } else {
          // The command succeeded but returned no snapshot; the effect loads it.
          setRepoPath(target);
        }
      } catch (error) {
        if (requestId !== requestIdRef.current) return;
        reportError(error);
      } finally {
        endRequest();
      }
    },
    [beginRequest, endRequest, pushToast, reportError],
  );

  // Whenever the repository path changes, ensure a snapshot is loaded. The
  // snapshot is read from a ref so a failed load does not re-run this effect.
  useEffect(() => {
    if (!repoPath) return;
    const current = snapshotRef.current;
    if (current && current.path === repoPath) return;
    void load(repoPath);
  }, [repoPath, load]);

  // Poll the Rust-side fingerprint watcher so commits/branch changes made by an
  // external `git` process appear automatically (GIT-9). Keep a ref to the
  // latest refresh so the interval isn't torn down on every refresh.
  const refreshRef = useRef(refresh);
  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);

  // A slow poll must not overlap with the next 2.5s tick or with a load.
  const pollInFlightRef = useRef(false);
  useEffect(() => {
    if (!repoPath) return;
    let cancelled = false;
    const poll = async () => {
      if (pollInFlightRef.current || inFlightRef.current > 0) return;
      pollInFlightRef.current = true;
      const requestIdAtStart = requestIdRef.current;
      try {
        const changed = await api.checkExternalChanges(repoPath);
        if (
          changed &&
          !cancelled &&
          inFlightRef.current === 0 &&
          requestIdRef.current === requestIdAtStart
        )
          await refreshRef.current();
      } catch {
        // A transient watcher failure must never break the UI; manual refresh
        // and the next poll will recover.
      } finally {
        pollInFlightRef.current = false;
      }
    };
    const timer = window.setInterval(() => void poll(), 2500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [repoPath]);

  const value = useMemo<AppState>(
    () => ({
      repoPath,
      snapshot,
      loading,
      toasts,
      selectedHash,
      refresh,
      openRepo,
      pushToast,
      dismissToast,
      selectCommit,
    }),
    [
      repoPath,
      snapshot,
      loading,
      toasts,
      selectedHash,
      refresh,
      openRepo,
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
