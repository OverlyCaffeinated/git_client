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
  const toast = makeToast('error', friendly ?? text(err.message) ?? 'Something went wrong.');
  const hint = text(err.hint);
  const details = text(err.details);
  if (hint) toast.hint = hint;
  if (details) toast.details = details;
  if (friendly) toast.friendly = friendly;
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
      setLoading(true);
      try {
        const snap = await api.getSnapshot(path);
        setSnapshot(snap);
        setRepoPath(snap.path || path);
        setSelectedHash((prev) =>
          prev && snap.commits.some((commit) => commit.hash === prev)
            ? prev
            : snap.head?.commitHash ?? snap.commits[0]?.hash ?? null,
        );
      } catch (error) {
        reportError(error);
        setSnapshot(null);
      } finally {
        setLoading(false);
      }
    },
    [reportError],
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
      setLoading(true);
      try {
        const result = await api.openRepository(target);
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
        reportError(error);
      } finally {
        setLoading(false);
      }
    },
    [pushToast, reportError],
  );

  // Whenever the repository path is set, ensure a snapshot is loaded.
  useEffect(() => {
    if (!repoPath) return;
    if (snapshot && snapshot.path === repoPath) return;
    void load(repoPath);
  }, [repoPath, snapshot, load]);

  // Poll the Rust-side fingerprint watcher so commits/branch changes made by an
  // external `git` process appear automatically (GIT-9). Keep a ref to the
  // latest refresh so the interval isn't torn down on every refresh.
  const refreshRef = useRef(refresh);
  useEffect(() => {
    refreshRef.current = refresh;
  }, [refresh]);

  useEffect(() => {
    if (!repoPath) return;
    let cancelled = false;
    const poll = async () => {
      try {
        const changed = await api.checkExternalChanges(repoPath);
        if (changed && !cancelled) await refreshRef.current();
      } catch {
        // A transient watcher failure must never break the UI; manual refresh
        // and the next poll will recover.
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
