/**
 * Thin async wrapper around the host's command transport.
 *
 * One export per command in `src-tauri/src/commands.rs` (also registered in
 * the VS Code `git-rpc` dispatcher). Argument objects use camelCase keys, as
 * required by both hosts' contracts. Transport details live in `host.ts`.
 */
import { host } from './host';
import type {
  AddGitignoreResult,
  BlameResult,
  BranchDeleteInfo,
  BranchOptions,
  CommitOptions,
  CommitSignature,
  CommitSummary,
  ConflictFileContent,
  ConflictResolution,
  CreateWorktreeOptions,
  DiffOptions,
  FileBlobContent,
  FileDiff,
  FileDiffSummary,
  FileHistoryPage,
  GitCommandLogEntry,
  HistoryOptions,
  HistoryPage,
  OperationOutcome,
  PatchTarget,
  PullStrategy,
  RepoPath,
  PushOptions,
  RebasePlanEntry,
  RebaseTodo,
  ReflogEntry,
  RemoteInfo,
  RepoCommitConfig,
  RepoSnapshot,
  RepoValidation,
  ResetMode,
  SnapshotOptions,
  SubmoduleInfo,
  TagDetails,
  WorkingTreeStatus,
} from './types';

export const openRepository = (
  path: string,
  opts?: SnapshotOptions,
): Promise<RepoSnapshot> => host.invoke<RepoSnapshot>('open_repository', { path, opts });

export const validatePath = (path: string): Promise<RepoValidation> =>
  host.invoke<RepoValidation>('validate_path', { path });

/** GIT-96: clone/init return the canonical path of the repository they create. */
export const cloneRepository = (
  url: string,
  parentDir: string,
  folderName?: string | null,
): Promise<RepoPath> =>
  host.invoke<RepoPath>('clone_repository', { url, parentDir, folderName });

export const initRepository = (
  targetDir: string,
  defaultBranch?: string | null,
): Promise<RepoPath> =>
  host.invoke<RepoPath>('init_repository', { targetDir, defaultBranch });

export const getSnapshot = (
  path: string,
  opts?: SnapshotOptions,
): Promise<RepoSnapshot> => host.invoke<RepoSnapshot>('get_snapshot', { path, opts });

/** Working-tree status fetched after the snapshot paints (GIT-63). */
export const getStatus = (path: string): Promise<WorkingTreeStatus> =>
  host.invoke<WorkingTreeStatus>('get_status', { path });

export const checkExternalChanges = (path: string): Promise<boolean> =>
  host.invoke<boolean>('check_external_changes', { path });

export const getCommitDiff = (
  path: string,
  hash: string,
  options?: DiffOptions,
): Promise<FileDiff[]> => host.invoke<FileDiff[]>('get_commit_diff', { path, hash, options });

/** GIT-88: whole file text at a revision for the "View Full File" toggle. */
export const getFileContentAtRev = (
  path: string,
  rev: string,
  filePath: string,
): Promise<FileBlobContent> =>
  host.invoke<FileBlobContent>('get_file_content_at_rev', { path, rev, filePath });

/** GIT-64: changed-file list without hunks; load patches one file at a time. */
export const getCommitFiles = (path: string, hash: string): Promise<FileDiffSummary[]> =>
  host.invoke<FileDiffSummary[]>('get_commit_files', { path, hash });

export const getCommitFileDiff = (
  path: string,
  hash: string,
  filePath: string,
  oldPath: string | null,
  options?: DiffOptions,
): Promise<FileDiff | null> =>
  host.invoke<FileDiff | null>('get_commit_file_diff', { path, hash, filePath, oldPath, options });

/** GIT-86: one page of `git log --follow` for a single tracked file. */
export const getFileHistory = (
  path: string,
  filePath: string,
  maxCount?: number | null,
  skip?: number | null,
): Promise<FileHistoryPage> =>
  host.invoke<FileHistoryPage>('get_file_history', { path, filePath, maxCount, skip });

/** GIT-86: the patch of one file at a historical commit (path from that commit). */
export const getFileDiffAtCommit = (
  path: string,
  oid: string,
  filePath: string,
): Promise<FileDiff> =>
  host.invoke<FileDiff>('get_file_diff_at_commit', { path, oid, filePath });

/** GIT-87: read-only blame at HEAD (`rev: null`) or at a commit/ref. */
export const getFileBlame = (
  path: string,
  filePath: string,
  rev: string | null,
): Promise<BlameResult> => host.invoke<BlameResult>('get_file_blame', { path, filePath, rev });

/** GIT-75: lazy comparison endpoints (same pattern as GIT-64 commit diffs). */
export const getCompareFiles = (
  path: string,
  base: string,
  target: string,
  threeDot: boolean,
): Promise<FileDiffSummary[]> =>
  host.invoke<FileDiffSummary[]>('get_compare_files', { path, base, target, threeDot });

export const getCompareFileDiff = (
  path: string,
  base: string,
  target: string,
  threeDot: boolean,
  filePath: string,
  oldPath: string | null,
  options?: DiffOptions,
): Promise<FileDiff | null> =>
  host.invoke<FileDiff | null>('get_compare_file_diff', {
    path,
    base,
    target,
    threeDot,
    filePath,
    oldPath,
    options,
  });

export const getCompareDiff = (
  path: string,
  base: string,
  target: string,
  threeDot: boolean,
  options?: DiffOptions,
): Promise<FileDiff[]> =>
  host.invoke<FileDiff[]>('get_compare_diff', { path, base, target, threeDot, options });

export const getWorkingDiff = (
  path: string,
  staged: boolean,
  options?: DiffOptions,
): Promise<FileDiff[]> => host.invoke<FileDiff[]>('get_working_diff', { path, staged, options });

/** GIT-64: one staged/unstaged/untracked file's patch, never the whole tree. */
export const getWorkingFileDiff = (
  path: string,
  staged: boolean,
  filePath: string,
  oldPath: string | null,
  options?: DiffOptions,
): Promise<FileDiff | null> =>
  host.invoke<FileDiff | null>('get_working_file_diff', {
    path,
    staged,
    filePath,
    oldPath,
    options,
  });

/** A single page of history; never re-sends branches, tags or status. */
export const getHistoryPage = (path: string, opts: HistoryOptions): Promise<HistoryPage> =>
  host.invoke<HistoryPage>('get_history_page', { path, opts });

/** Metadata for a commit outside the loaded window, or null when missing. */
export const getCommitDetail = (
  path: string,
  hash: string,
): Promise<CommitSummary | null> => host.invoke<CommitSummary | null>('get_commit_detail', { path, hash });

/** GIT-93: recent HEAD reflog entries for commit recovery (read-only).
  * `maxCount` is optional; the backend defaults to 100 and clamps to 1..=500. */
export const getReflog = (
  path: string,
  maxCount?: number | null,
): Promise<ReflogEntry[]> => host.invoke<ReflogEntry[]>('get_reflog', { path, maxCount });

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

/* GIT-74: commit-level actions all return void; the UI performs one scoped
 * snapshot refresh after each success. `message: null` means lightweight tag. */
export const checkoutCommit = (path: string, hash: string): Promise<void> =>
  host.invoke<void>('checkout_commit', { path, hash });

export const createTag = (
  path: string,
  name: string,
  target: string,
  message: string | null,
): Promise<void> => host.invoke<void>('create_tag', { path, name, target, message });

/* GIT-92: tag management/inspection. Both commands take a flat camelCase
 * `name`; delete refreshes the host watcher and never touches remotes. */
export const deleteTag = (path: string, name: string): Promise<void> =>
  host.invoke<void>('delete_tag', { path, name });

export const getTagDetails = (path: string, name: string): Promise<TagDetails> =>
  host.invoke<TagDetails>('get_tag_details', { path, name });

export const cherryPick = (path: string, hash: string): Promise<void> =>
  host.invoke<void>('cherry_pick', { path, hash });

export const revertCommit = (path: string, hash: string): Promise<void> =>
  host.invoke<void>('revert_commit', { path, hash });

export const resetBranch = (path: string, hash: string, mode: ResetMode): Promise<void> =>
  host.invoke<void>('reset_branch', { path, hash, mode });

/* GIT-85: quick squash / fixup commits. Flat camelCase params on every host;
 * each returns the new commit OID and is followed by one scoped UI refresh. */
export const squashCommits = (
  path: string,
  oldestOid: string,
  message: string,
): Promise<string> => host.invoke<string>('squash_commits', { path, oldestOid, message });

export const createFixupCommit = (path: string, targetOid: string): Promise<string> =>
  host.invoke<string>('create_fixup_commit', { path, targetOid });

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

/** GIT-84: todo read is pure; applying a plan refreshes both hosts' watchers. */
export const getRebaseTodo = (path: string, ontoOid: string): Promise<RebaseTodo> =>
  host.invoke<RebaseTodo>('get_rebase_todo', { path, ontoOid });

export const runInteractiveRebase = (
  path: string,
  ontoOid: string,
  entries: RebasePlanEntry[],
): Promise<OperationOutcome> =>
  host.invoke<OperationOutcome>('run_interactive_rebase', { path, ontoOid, entries });

export const renameBranch = (
  path: string,
  oldName: string,
  newName: string,
): Promise<void> => host.invoke<void>('rename_branch', { path, oldName, newName });

export const continueOperation = (path: string): Promise<void> =>
  host.invoke<void>('continue_operation', { path });

export const abortOperation = (path: string): Promise<void> =>
  host.invoke<void>('abort_operation', { path });

/* GIT-83: conflict payloads are fetched one file at a time; resolution returns
 * void and the UI performs one scoped snapshot refresh (then auto-advances). */
export const getConflictFile = (path: string, filePath: string): Promise<ConflictFileContent> =>
  host.invoke<ConflictFileContent>('get_conflict_file', { path, filePath });

export const resolveConflictFile = (
  path: string,
  filePath: string,
  resolution: ConflictResolution,
): Promise<void> => host.invoke<void>('resolve_conflict_file', { path, filePath, resolution });

/** Remote sync (GIT-49/50/51): each command is followed by one scoped refresh. */
/** GIT-90: `prune: true` passes `--prune` and deletes stale remote-tracking refs. */
export const fetchRepo = (path: string, prune?: boolean): Promise<void> =>
  host.invoke<void>('fetch_repo', { path, prune: prune ?? false });

/**
 * GIT-91: `strategy` is a flat, validated `PullStrategy` wire value. A missing
 * or null strategy means "Git config default". Conflicts come back as a normal
 * `OperationOutcome` so the UI can refresh the operation banner immediately.
 */
export const pullRemote = (
  path: string,
  strategy?: PullStrategy | null,
): Promise<OperationOutcome> =>
  host.invoke<OperationOutcome>('pull_remote', { path, strategy: strategy ?? null });

/** GIT-89: omitting options keeps the ordinary fast-forward push. Force always
 * means `--force-with-lease`; raw `--force` is never exposed to the UI. */
export const pushRepo = (path: string, options: PushOptions = {}): Promise<void> =>
  host.invoke<void>('push_remote', { path, options });

/** Backward-compatible alias for callers that used the old export name. */
export const pushRemote = pushRepo;

/** Publish one local tag with an explicit `refs/tags/<name>` refspec. */
export const pushTag = (path: string, remote: string, tagName: string): Promise<string> =>
  host.invoke<string>('push_tag', { path, remote, tagName });

/** Delete one remote tag with an explicit `:refs/tags/<name>` refspec. */
export const deleteRemoteTag = (
  path: string,
  remote: string,
  tagName: string,
): Promise<string> => host.invoke<string>('delete_remote_tag', { path, remote, tagName });

/* GIT-90: remote management. Listing is read-only; every mutation is followed
 * by one scoped refresh (the watcher baseline is already updated in both hosts). */
export const listRemotes = (path: string): Promise<RemoteInfo[]> =>
  host.invoke<RemoteInfo[]>('list_remotes', { path });

export const addRemote = (path: string, name: string, url: string): Promise<void> =>
  host.invoke<void>('add_remote', { path, name, url });

export const setRemoteUrl = (
  path: string,
  name: string,
  url: string,
  pushUrl: string | null,
): Promise<void> => host.invoke<void>('set_remote_url', { path, name, url, pushUrl });

export const removeRemote = (path: string, name: string): Promise<void> =>
  host.invoke<void>('remove_remote', { path, name });

/** `upstream: null` clears tracking; otherwise use `<remote>/<branch>`. */
export const setBranchUpstream = (
  path: string,
  branch: string,
  upstream: string | null,
): Promise<void> => host.invoke<void>('set_branch_upstream', { path, branch, upstream });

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

/* GIT-70: hunk/line patches travel as text; `target` and `reverse` select one
 * of stage / unstage / discard. Only WorkingTreeStatus comes back. */
export const applyWorkingPatch = (
  path: string,
  patch: string,
  target: PatchTarget,
  reverse: boolean,
): Promise<WorkingTreeStatus> =>
  host.invoke<WorkingTreeStatus>('apply_working_patch', { path, patch, target, reverse });

export const stageAll = (path: string): Promise<WorkingTreeStatus> =>
  host.invoke<WorkingTreeStatus>('stage_all', { path });

export const unstageAll = (path: string): Promise<WorkingTreeStatus> =>
  host.invoke<WorkingTreeStatus>('unstage_all', { path });

/** GIT-97: append one ignore rule. Flat camelCase `path` / `pattern` params. */
export const addToGitignore = (path: string, pattern: string): Promise<AddGitignoreResult> =>
  host.invoke<AddGitignoreResult>('add_to_gitignore', { path, pattern });

/** The Rust command is called `commit`; the JS export avoids shadowing it. */
export const commitChanges = (path: string, opts: CommitOptions): Promise<void> =>
  host.invoke<void>('commit', { path, opts });

/** GIT-77: worktree lifecycle; each mutation is followed by one scoped refresh. */
export const createWorktree = (
  path: string,
  opts: CreateWorktreeOptions,
): Promise<string> => host.invoke<string>('create_worktree', { path, opts });

export const removeWorktree = (
  path: string,
  worktreePath: string,
  force: boolean,
): Promise<void> => host.invoke<void>('remove_worktree', { path, worktreePath, force });

export const lockWorktree = (
  path: string,
  worktreePath: string,
  reason: string | null,
): Promise<void> => host.invoke<void>('lock_worktree', { path, worktreePath, reason });

export const unlockWorktree = (path: string, worktreePath: string): Promise<void> =>
  host.invoke<void>('unlock_worktree', { path, worktreePath });

export const pruneWorktrees = (path: string): Promise<void> =>
  host.invoke<void>('prune_worktrees', { path });

/* GIT-95: submodule listing is read-only (fast path with no .gitmodules sends
 * no git subprocess at all); updates mutate the submodule working trees and
 * refresh both hosts' watcher baselines before the UI does one scoped reload. */
export const listSubmodules = (path: string): Promise<SubmoduleInfo[]> =>
  host.invoke<SubmoduleInfo[]>('list_submodules', { path });

export const updateSubmodules = (
  path: string,
  submodulePath: string | null,
  init: boolean,
  recursive: boolean,
): Promise<string> =>
  host.invoke<string>('update_submodules', { path, submodulePath, init, recursive });

/** GIT-72: stash mutations return void; the UI does one scoped refresh. */
export const stashPush = (
  path: string,
  message: string | null,
  includeUntracked: boolean,
): Promise<void> => host.invoke<void>('stash_push', { path, message, includeUntracked });

export const stashApply = (path: string, reference: string): Promise<void> =>
  host.invoke<void>('stash_apply', { path, reference });

export const stashPop = (path: string, reference: string): Promise<void> =>
  host.invoke<void>('stash_pop', { path, reference });

export const stashDrop = (path: string, reference: string): Promise<void> =>
  host.invoke<void>('stash_drop', { path, reference });

export const headLabel = (path: string): Promise<string> =>
  host.invoke<string>('head_label', { path });

/* GIT-94: in-memory activity console. Both params are flat camelCase keys;
 * the core clamps `limit` to 200 and `repoPath: null` means all tabs. */
export const getCommandLog = (
  repoPath?: string | null,
  limit?: number | null,
): Promise<GitCommandLogEntry[]> =>
  host.invoke<GitCommandLogEntry[]>('get_command_log', { repoPath, limit });

export const clearCommandLog = (): Promise<void> =>
  host.invoke<void>('clear_command_log', {});

/* GIT-98: commit signing, identity and message guides. All three commands use
 * flat camelCase params on every host; only setRepoIdentity mutates config. */
export const getRepoCommitConfig = (path: string): Promise<RepoCommitConfig> =>
  host.invoke<RepoCommitConfig>('get_repo_commit_config', { path });

export const setRepoIdentity = (
  path: string,
  name: string,
  email: string,
): Promise<void> => host.invoke<void>('set_repo_identity', { path, name, email });

export const getCommitSignature = (path: string, oid: string): Promise<CommitSignature> =>
  host.invoke<CommitSignature>('get_commit_signature', { path, oid });
