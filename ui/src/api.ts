/**
 * Thin async wrapper around the host's command transport.
 *
 * One export per command in `src-tauri/src/commands.rs` (also registered in
 * the VS Code `git-rpc` dispatcher). Argument objects use camelCase keys, as
 * required by both hosts' contracts. Transport details live in `host.ts`.
 */
import { host } from './host';
import type {
  BranchDeleteInfo,
  BranchOptions,
  CommitOptions,
  CommitSummary,
  FileDiff,
  FileDiffSummary,
  HistoryOptions,
  HistoryPage,
  RepoSnapshot,
  RepoValidation,
  SnapshotOptions,
  WorkingTreeStatus,
} from './types';

export const openRepository = (
  path: string,
  opts?: SnapshotOptions,
): Promise<RepoSnapshot> => host.invoke<RepoSnapshot>('open_repository', { path, opts });

export const validatePath = (path: string): Promise<RepoValidation> =>
  host.invoke<RepoValidation>('validate_path', { path });

export const getSnapshot = (
  path: string,
  opts?: SnapshotOptions,
): Promise<RepoSnapshot> => host.invoke<RepoSnapshot>('get_snapshot', { path, opts });

/** Working-tree status fetched after the snapshot paints (GIT-63). */
export const getStatus = (path: string): Promise<WorkingTreeStatus> =>
  host.invoke<WorkingTreeStatus>('get_status', { path });

export const checkExternalChanges = (path: string): Promise<boolean> =>
  host.invoke<boolean>('check_external_changes', { path });

export const getCommitDiff = (path: string, hash: string): Promise<FileDiff[]> =>
  host.invoke<FileDiff[]>('get_commit_diff', { path, hash });

/** GIT-64: changed-file list without hunks; load patches one file at a time. */
export const getCommitFiles = (path: string, hash: string): Promise<FileDiffSummary[]> =>
  host.invoke<FileDiffSummary[]>('get_commit_files', { path, hash });

export const getCommitFileDiff = (
  path: string,
  hash: string,
  filePath: string,
  oldPath: string | null,
): Promise<FileDiff | null> =>
  host.invoke<FileDiff | null>('get_commit_file_diff', { path, hash, filePath, oldPath });

export const getWorkingDiff = (path: string, staged: boolean): Promise<FileDiff[]> =>
  host.invoke<FileDiff[]>('get_working_diff', { path, staged });

/** GIT-64: one staged/unstaged/untracked file's patch, never the whole tree. */
export const getWorkingFileDiff = (
  path: string,
  staged: boolean,
  filePath: string,
  oldPath: string | null,
): Promise<FileDiff | null> =>
  host.invoke<FileDiff | null>('get_working_file_diff', { path, staged, filePath, oldPath });

/** A single page of history; never re-sends branches, tags or status. */
export const getHistoryPage = (path: string, opts: HistoryOptions): Promise<HistoryPage> =>
  host.invoke<HistoryPage>('get_history_page', { path, opts });

/** Metadata for a commit outside the loaded window, or null when missing. */
export const getCommitDetail = (
  path: string,
  hash: string,
): Promise<CommitSummary | null> => host.invoke<CommitSummary | null>('get_commit_detail', { path, hash });

/** Delete-dialog details for one local branch, computed on demand. */
export const getBranchDeleteInfo = (
  path: string,
  name: string,
): Promise<BranchDeleteInfo> => host.invoke<BranchDeleteInfo>('get_branch_delete_info', { path, name });

/* History/ref mutations perform no snapshot on the backend: the UI does one
 * scoped getSnapshot refresh after success (GIT-63). */
export const checkoutBranch = (path: string, name: string): Promise<void> =>
  host.invoke<void>('checkout_branch', { path, name });

export const createBranch = (path: string, opts: BranchOptions): Promise<void> =>
  host.invoke<void>('create_branch', { path, opts });

export const deleteBranch = (
  path: string,
  name: string,
  force: boolean,
  deleteRemote: boolean,
): Promise<void> =>
  host.invoke<void>('delete_branch', { path, name, force, deleteRemote });

/* GIT-76: branch integration and conflict recovery. Like the other ref
 * mutations these return void; the UI refreshes once after success and also
 * after a conflict error so the operation banner appears immediately. */
export const mergeBranch = (
  path: string,
  name: string,
  noFastForward: boolean,
): Promise<void> => host.invoke<void>('merge_branch', { path, name, noFastForward });

export const rebaseBranch = (path: string, onto: string): Promise<void> =>
  host.invoke<void>('rebase_branch', { path, onto });

export const renameBranch = (
  path: string,
  oldName: string,
  newName: string,
): Promise<void> => host.invoke<void>('rename_branch', { path, oldName, newName });

export const continueOperation = (path: string): Promise<void> =>
  host.invoke<void>('continue_operation', { path });

export const abortOperation = (path: string): Promise<void> =>
  host.invoke<void>('abort_operation', { path });

/** Remote sync (GIT-49/50/51): each command is followed by one scoped refresh. */
export const fetchRemote = (path: string): Promise<void> =>
  host.invoke<void>('fetch_remote', { path });

export const pullRemote = (path: string): Promise<void> =>
  host.invoke<void>('pull_remote', { path });

export const pushRemote = (path: string): Promise<void> =>
  host.invoke<void>('push_remote', { path });

/* Staging changes only the index: these return WorkingTreeStatus (GIT-63). */
export const stageFiles = (path: string, paths: string[]): Promise<WorkingTreeStatus> =>
  host.invoke<WorkingTreeStatus>('stage_files', { path, paths });

export const unstageFiles = (path: string, paths: string[]): Promise<WorkingTreeStatus> =>
  host.invoke<WorkingTreeStatus>('unstage_files', { path, paths });

/* GIT-69: tracked restores and untracked deletions are explicit, so a raced
 * status refresh can never turn a delete into removal of a tracked file. */
export const discardFiles = (
  path: string,
  trackedPaths: string[],
  untrackedPaths: string[],
): Promise<WorkingTreeStatus> =>
  host.invoke<WorkingTreeStatus>('discard_files', { path, trackedPaths, untrackedPaths });

export const stageAll = (path: string): Promise<WorkingTreeStatus> =>
  host.invoke<WorkingTreeStatus>('stage_all', { path });

export const unstageAll = (path: string): Promise<WorkingTreeStatus> =>
  host.invoke<WorkingTreeStatus>('unstage_all', { path });

/** The Rust command is called `commit`; the JS export avoids shadowing it. */
export const commitChanges = (path: string, opts: CommitOptions): Promise<void> =>
  host.invoke<void>('commit', { path, opts });

export const headLabel = (path: string): Promise<string> =>
  host.invoke<string>('head_label', { path });
