/**
 * TypeScript mirror of `git-core/src/model.rs`.
 *
 * Rust serializes every model with `#[serde(rename_all = "camelCase")]`, so the
 * names below must match exactly what crosses the Tauri IPC boundary. Enums are
 * declared as string unions (unit variants) or adjacent-tagged unions where
 * `model.rs` uses `tag = "type", content = "data"`.
 */

export type FileStatus =
  | 'added'
  | 'modified'
  | 'deleted'
  | 'renamed'
  | 'copied'
  | 'untracked'
  | 'typeChanged'
  | 'conflict';

export type LineOrigin = 'context' | 'addition' | 'deletion';
export type EdgeKind = 'direct' | 'merge';

export type GitErrorKind =
  | 'notARepository'
  | 'invalidPath'
  | 'gitCommand'
  | 'io'
  | 'missingIdentity'
  | 'branchExists'
  | 'branchNotFound'
  | 'activeBranch'
  | 'unmerged'
  | 'conflict'
  | 'detachedHead'
  | 'nothingToCommit'
  | 'network'
  | 'other';

/** Shape produced by the custom `Serialize` impl in `git-core/src/error.rs`. */
export interface GitError {
  kind: GitErrorKind;
  message: string;
  hint: string | null;
  details: string | null;
  friendly: string;
}

export interface RepoValidation {
  valid: boolean;
  path: string;
  root: string | null;
  reason: string | null;
  isEmpty: boolean;
}

/**
 * GIT-96: `clone_repository` and `init_repository` create a new repository and
 * return its canonical path (a plain string on all three host surfaces).
 */
export type RepoPath = string;

/** Injectable seams used by the clone/init dialogs and their tests. */
export type CloneRepositoryFn = (
  url: string,
  parentDir: string,
  folderName?: string | null,
) => Promise<RepoPath>;
export type InitRepositoryFn = (
  targetDir: string,
  defaultBranch?: string | null,
) => Promise<RepoPath>;

export interface HeadInfo {
  /** Branch short name, or null when HEAD is detached. */
  branch: string | null;
  detached: boolean;
  commitHash: string | null;
  shortHash: string | null;
  /** True when the repository has no commits yet (unborn HEAD). */
  unborn: boolean;
}

export interface CommitSummary {
  hash: string;
  shortHash: string;
  parents: string[];
  authorName: string;
  authorEmail: string;
  /** Unix timestamp in milliseconds. */
  authorTime: number;
  committerName: string;
  committerEmail: string;
  committerTime: number;
  subject: string;
  hasBody: boolean;
  body: string | null;
}

/** GIT-98: effective commit-authoring settings for the open repository. */
export interface RepoCommitConfig {
  /** Effective `user.name` (local override or global/system fallback). */
  userName: string | null;
  /** Effective `user.email` (local override or global/system fallback). */
  userEmail: string | null;
  /** True when either identity field is overridden in `--local` config. */
  isLocalIdentity: boolean;
  /** UTF-8 content of `commit.template`, capped at 64 KiB by the core. */
  commitTemplate: string | null;
  /** `git config --bool commit.gpgsign` resolved to true. */
  gpgSignEnabled: boolean;
}

/** GIT-98: git's `%G?` verification status plus the optional signer/key id. */
export type CommitSignatureStatus =
  | 'good'
  | 'bad'
  | 'untrusted'
  | 'expired_key'
  | 'expired_sig'
  | 'revoked'
  | 'no_key'
  | 'unsigned'
  | 'unknown';

export interface CommitSignature {
  status: CommitSignatureStatus;
  signer: string | null;
  keyId: string | null;
}

/**
 * `Decoration` is ADJACENTLY tagged in Rust:
 * `#[serde(rename_all = "camelCase", tag = "type", content = "data")]`.
 * Rust's unit variant `Head` serializes without a `data` field, so `data` is
 * absent (not `null`): `{ type: 'head' }`. Other variants carry `data`, e.g.
 * `{ type: 'localBranch', data: { name, upstream } }`.
 */
export type Decoration =
  | { type: 'head'; data?: undefined }
  | { type: 'localBranch'; data: { name: string; upstream: string | null } }
  | { type: 'remoteBranch'; data: { remote: string; name: string } }
  | { type: 'tag'; data: { name: string; annotated: boolean } };

/** Which refs a history walk starts from (default: current branch / HEAD). */
export type HistoryScope = 'currentBranch' | 'allRefs';

/** `git reset` mode for `resetBranch` (GIT-74); mirrors `git_core::ResetMode`. */
export type ResetMode = 'soft' | 'mixed' | 'hard';

/**
 * GIT-91: wire values of `git_core::PullStrategy` (serde kebab-case). `default`
 * honours the repository/global `pull.*` config; the other three map to
 * `--no-rebase`, `--rebase` and `--ff-only` respectively.
 */
export type PullStrategy = 'default' | 'merge' | 'rebase' | 'ff-only';

/** Options for one page of history. Omitted/null fields use defaults. */
export interface HistoryOptions {
  /** Default 1000, clamped to 1..=5000. */
  limit?: number | null;
  /** Default 0. */
  skip?: number | null;
  /** Default 'currentBranch'. */
  scope?: HistoryScope | null;
  /** Pin the tip while paging 'currentBranch' (drift-free). */
  anchorHash?: string | null;
  /** Case-insensitive literal message match, or an exact/abbreviated SHA. */
  query?: string | null;
  /** Case-insensitive literal author match. */
  author?: string | null;
  /** Literal file/directory path filter (no glob magic). */
  pathFilter?: string | null;
}

/** Options accepted by openRepository / getSnapshot. */
export interface SnapshotOptions extends HistoryOptions {
  /** Skip the working-tree scan when false (default true). */
  includeStatus?: boolean | null;
}

/** One page returned by getHistoryPage. */
export interface HistoryPage {
  commits: CommitSummary[];
  decorations: Record<string, Decoration[]>;
  hasMore: boolean;
  scope: HistoryScope;
  anchor: string | null;
}

/** Single-letter status of one GIT-86 file-history entry. */
export type FileHistoryStatus = 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U';

/** One commit that touched a file (GIT-86), following renames backwards. */
export interface FileHistoryEntry {
  oid: string;
  shortOid: string;
  summary: string;
  authorName: string;
  authorEmail: string;
  /** Unix timestamp in milliseconds. */
  timestamp: number;
  status: FileHistoryStatus;
  /** Path the file had at this commit (use this for the diff at that commit). */
  pathAtCommit: string;
  /** Old path for a rename/copy; shown as `renamed from <previousPath>`. */
  previousPath: string | null;
}

/** One page of per-file history; `hasMore` drives the Load more button. */
export interface FileHistoryPage {
  entries: FileHistoryEntry[];
  hasMore: boolean;
}

/** GIT-93: one HEAD reflog entry used for commit recovery. Mirrors the
  * camelCase `ReflogEntry` model from `git-core`. */
export interface ReflogEntry {
  oid: string;
  shortOid: string;
  /** Reflog selector, e.g. `HEAD@{2026-01-02T03:04:05Z}`. */
  selector: string;
  /** Reflog action/subject, e.g. `reset: moving to HEAD~1`. */
  action: string;
  /** Committer date in ISO-8601 form (`--date=iso-strict`). */
  timestamp: string;
  commitSubject: string;
}

/** On-demand details for the delete-branch confirmation dialog. */
export interface BranchDeleteInfo {
  name: string;
  isMerged: boolean;
  unmergedCount: number;
  hasRemote: boolean;
}

export interface BranchInfo {
  name: string;
  isActive: boolean;
  tipHash: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  isMerged: boolean;
  /** Zero in listings; use getBranchDeleteInfo for the exact count. */
  unmergedCount: number;
}

export interface RemoteBranchInfo {
  remote: string;
  name: string;
  /** e.g. `origin/main`. */
  fullName: string;
  tipHash: string;
}

export interface TagInfo {
  name: string;
  targetHash: string;
  annotated: boolean;
}

/** GIT-92: full details for one tag. Tagger/message are null for lightweight
 * tags; annotated tags carry the complete multi-line body. */
export interface TagDetails {
  name: string;
  targetOid: string;
  isAnnotated: boolean;
  taggerName: string | null;
  taggerEmail: string | null;
  taggerDate: string | null;
  message: string | null;
}

export interface FileChange {
  path: string;
  oldPath: string | null;
  status: FileStatus;
}

export interface WorkingTreeStatus {
  staged: FileChange[];
  unstaged: FileChange[];
  untracked: FileChange[];
  hasConflicts: boolean;
}

/** GIT-97: outcome of appending one rule to `.gitignore`. Mirrors the
  * camelCase `AddGitignoreResult` model from `git-core`. */
export interface AddGitignoreResult {
  added: boolean;
  alreadyPresent: boolean;
  pattern: string;
}

/**
 * The two buckets used by `discardFiles` (GIT-69). The UI derives them from the
 * status it displayed to the user; the backend never guesses which paths are
 * untracked, so a raced refresh can never delete a tracked file.
 */
export interface DiscardOptions {
  trackedPaths: string[];
  untrackedPaths: string[];
}

/**
 * One configured remote, folded from the two lines `git remote -v` prints
 * (GIT-90). `pushUrl` may be empty when it matches the fetch URL.
 */
export interface RemoteInfo {
  name: string;
  fetchUrl: string;
  pushUrl: string;
}

/** One entry from `git worktree list --porcelain` (GIT-68). */
export interface WorktreeInfo {
  /** Absolute filesystem path of the worktree root. */
  path: string;
  /** Directory basename used as the concise display label. */
  name: string;
  /** Short local branch name, or null when detached/bare. */
  branch: string | null;
  /** Full HEAD OID, or null for unborn HEAD or bare entries. */
  headHash: string | null;
  /** True for the worktree open in this snapshot. */
  isCurrent: boolean;
  /** True for the primary/main worktree. */
  isMain: boolean;
  /** True when HEAD is detached. */
  isDetached: boolean;
  /** True when the entry is bare. */
  isBare: boolean;
  /** True when the worktree is locked. */
  isLocked: boolean;
  /** True when the worktree directory is missing on disk. */
  isPrunable: boolean;
}

/** Status of one submodule relative to the superproject index (GIT-95). */
export type SubmoduleStatus = 'clean' | 'uninitialized' | 'modified' | 'conflicted';

/** One entry from `git submodule status --recursive` (GIT-95). */
export interface SubmoduleInfo {
  /** Repository-relative POSIX path. */
  path: string;
  /** Resolved absolute path, used by the "Open in New Tab" action. */
  absPath: string;
  /** Full pinned commit OID recorded by the superproject. */
  oid: string;
  /** Short (seven-character) OID for compact display. */
  shortOid: string;
  /** Git's `describe` suffix when available. */
  describe: string | null;
  status: SubmoduleStatus;
  /** URL from `.gitmodules`, when declared. */
  url: string | null;
}

/** One conflicted file for the GIT-83 resolver. Wire values are snake_case. */
export type ConflictKind = 'content' | 'add_add' | 'modify_delete' | 'delete_modify' | 'binary';

export interface ConflictFileContent {
  path: string;
  conflictKind: ConflictKind;
  isBinary: boolean;
  /** Common ancestor (`:1:`), absent for add/add conflicts. */
  base: string | null;
  /** Our side (`:2:`), absent when we deleted the file. */
  ours: string | null;
  /** Their side (`:3:`), absent when they deleted the file. */
  theirs: string | null;
  /** Whether each index stage exists, independent of text availability.
   * A binary or oversized side still exists even though its text is null, so
   * these flags decide whether a side can be kept. */
  hasBase: boolean;
  hasOurs: boolean;
  hasTheirs: boolean;
  /** Work-tree text with conflict markers; null for binary/oversized files. */
  workingTree: string | null;
  oursLabel: string;
  theirsLabel: string;
  /** True when the work-tree file exceeded the 2 MiB inline limit. */
  truncated: boolean;
}

/** Internally tagged in Rust with `#[serde(tag = "mode")]`. */
export type ConflictResolution =
  | { mode: 'ours' }
  | { mode: 'theirs' }
  | { mode: 'content'; content: string }
  | { mode: 'delete' };

/** In-progress operation for the worktree behind a snapshot (GIT-76). */
export type RepoOperation = 'merge' | 'rebase' | 'cherryPick' | 'revert';
/** One entry from `git stash list` (GIT-72), newest first. */
export interface StashEntry {
  /** Zero-based index (`0` for `stash@{0}`). */
  index: number;
  /** Ref selector (`stash@{0}`). */
  reference: string;
  /** Full commit OID of the stash commit. */
  hash: string;
  /** Shortened OID. */
  shortHash: string;
  /** Stash message / subject. */
  message: string;
  /** Branch name parsed from the reflog entry if available. */
  branch: string | null;
  /** Unix timestamp in milliseconds. */
  timestamp: number;
}

export interface RepoSnapshot {
  path: string;
  root: string;
  name: string;
  head: HeadInfo;
  commits: CommitSummary[];
  decorations: Record<string, Decoration[]>;
  branches: BranchInfo[];
  remoteBranches: RemoteBranchInfo[];
  tags: TagInfo[];
  /** Linked worktrees, main first; travels on every snapshot (GIT-68). */
  worktrees: WorktreeInfo[];
  /** In-progress operation for this worktree, or null (GIT-76). */
  operation: RepoOperation | null;
  /** Stashes, newest first; reflog metadata travels on every snapshot (GIT-72). */
  stashes: StashEntry[];
  /** Null when the snapshot skipped the scan (`includeStatus: false`); it is
   * filled in right after paint by `getStatus`. */
  status: WorkingTreeStatus | null;
  ahead: number;
  behind: number;
  /** True when more commits exist beyond the loaded history window. */
  hasMoreCommits: boolean;
  /** Scope used to load `commits`. */
  historyScope: HistoryScope;
  /** Effective per-page limit (clamped to 1..=5000). */
  historyLimit: number;
  /** HEAD OID for 'currentBranch'; pass as `HistoryOptions.anchorHash`. */
  historyAnchor: string | null;
}

/**
 * Optional diff knobs (GIT-88). Every field is optional so older callers keep
 * Git's defaults; `contextLines` is clamped to 0..=10000 in git-core.
 */
export interface DiffOptions {
  ignoreWhitespace?: boolean | null;
  contextLines?: number | null;
}

/** Whole-file text at a revision, used by the "View Full File" toggle. */
export interface FileBlobContent {
  path: string;
  rev: string;
  /** UTF-8 text, or null for binary/oversized blobs. */
  content: string | null;
  isBinary: boolean;
  truncated: boolean;
  sizeBytes: number;
}

export interface DiffLine {
  origin: LineOrigin;
  oldNumber: number | null;
  newNumber: number | null;
  content: string;
  /** Set when Git emitted `\ No newline at end of file` for this line. */
  noNewline?: boolean;
}

/** Where a patch is applied (GIT-70): the index or the work tree. */
export type PatchTarget = 'index' | 'worktree';

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

/**
 * GIT-75: the five values that identify a comparison shown in FullDiffModal.
 * These travel as flat camelCase command params on both hosts, not as a nested
 * opts object.
 */
export interface CompareRequest {
  base: string;
  target: string;
  baseLabel: string;
  targetLabel: string;
  threeDot: boolean;
}

/** Lightweight changed-file metadata: no hunks are generated or transferred. */
export interface FileDiffSummary {
  path: string;
  oldPath: string | null;
  status: FileStatus;
  additions: number;
  deletions: number;
  isBinary: boolean;
}

export interface FileDiff {
  path: string;
  oldPath: string | null;
  status: FileStatus;
  isBinary: boolean;
  oldSize: number | null;
  newSize: number | null;
  hunks: DiffHunk[];
  /** True when the diff was cut short; the UI can offer a full-diff action. */
  truncated: boolean;
  totalLines: number;
  /** Notice for rename-only / mode-only / binary changes. */
  notice: string | null;
}

// --- GIT-87: read-only blame / annotate ------------------------------------

/** Commit metadata shared by all lines attributed to the same OID. */
export interface BlameCommitMeta {
  author: string;
  authorEmail: string;
  /** Unix timestamp in milliseconds. */
  authorTime: number;
  summary: string;
}

/** One blamed source line, attributed to a commit OID. */
export interface BlameLine {
  lineNumber: number;
  oid: string;
  content: string;
}

/** Compact blame payload: `commits` is deduplicated by full OID. */
export interface BlameResult {
  path: string;
  /** Requested revision (`HEAD` when omitted), echoed for the UI badge. */
  rev: string;
  isBinary: boolean;
  /** True when the blob exceeded 1 MiB and no lines were produced. */
  truncated: boolean;
  commits: Record<string, BlameCommitMeta>;
  lines: BlameLine[];
}

export interface CommitOptions {
  summary: string;
  description: string;
  /** Rewrite HEAD instead of creating a new commit (default false on the wire). */
  amend?: boolean;
}

/**
 * Availability of a Timeline context-menu action (GIT-85). `reason` is shown as
 * the button's tooltip when the action is visible but disabled.
 */
export interface CommitActionState {
  visible: boolean;
  disabled: boolean;
  reason?: string;
}

export interface BranchOptions {
  name: string;
  /** Commit hash or ref to branch from. Defaults to HEAD. */
  startPoint: string | null;
  checkout: boolean;
}

/** Options accepted by `createWorktree` (GIT-77). */
export interface CreateWorktreeOptions {
  /** Destination directory; must not exist as a non-empty directory. */
  targetPath: string;
  /** Existing branch/ref to check out, or start point for a new branch. */
  startPoint: string | null;
  /** When set, create this branch with `-b <name>`. */
  newBranch: string | null;
  /** Detached HEAD when neither a new nor an existing branch is selected. */
  detach: boolean;
}

export interface GraphConnection {
  /** Hash of the parent this edge points to. */
  toHash: string;
  toLane: number;
  kind: EdgeKind;
}

export interface GraphRow {
  hash: string;
  lane: number;
  colorIndex: number;
  connections: GraphConnection[];
}

export interface GraphLayout {
  rows: GraphRow[];
  maxLane: number;
}

export interface OperationResult {
  ok: boolean;
  message: string;
  snapshot: RepoSnapshot | null;
}

// --- GIT-84: interactive rebase --------------------------------------------

/** Wire values of `git_core::RebaseAction` (serde camelCase). */
export type RebaseAction = 'pick' | 'reword' | 'edit' | 'squash' | 'fixup' | 'drop';

/** One commit offered for interactive rebasing, oldest first (apply order). */
export interface RebaseTodoItem {
  oid: string;
  shortOid: string;
  summary: string;
  author: string;
  date: string;
  action: RebaseAction;
}

/** Capped todo listing; `truncated` means more commits exist than `items`. */
export interface RebaseTodo {
  items: RebaseTodoItem[];
  truncated: boolean;
  total: number;
}

/** One edited todo row sent to `runInteractiveRebase`. */
export interface RebasePlanEntry {
  action: RebaseAction;
  oid: string;
  /** Required for reword, optional for squash; `null` keeps git's template. */
  newMessage: string | null;
}

/** `git_core::OperationOutcome`, adjacently tagged as `{ type, message }`. */
export type OperationOutcome =
  | { type: 'completed'; message: string }
  | { type: 'stoppedForEdit'; message: string }
  | { type: 'conflicts'; message: string };

/** GIT-94: one finished git invocation from the in-memory activity log. */
export interface GitCommandLogEntry {
  id: number;
  /** Wall-clock timestamp in Unix milliseconds. */
  timestampMs: number;
  repoPath: string;
  /** Arguments after `git -C <repo>`. */
  args: string[];
  exitCode: number;
  durationMs: number;
  /** Redacted stdout, truncated to 4 KiB by the backend. */
  stdoutPreview: string;
  /** Redacted stderr, truncated to 4 KiB by the backend. */
  stderrPreview: string;
  /** True for commands that can change the worktree, index, refs or remotes. */
  isMutation: boolean;
  /** Present only when the child could not be started (exitCode is -1). */
  ioError?: string;
}

// --- GIT-89: safe force push and remote tag operations -----------------------

/** `git_core::PushOptions` (serde camelCase). All fields are optional so an
 * empty object keeps the historical push behaviour; force always means lease. */
export interface PushOptions {
  forceWithLease?: boolean;
  setUpstream?: boolean;
  pushTags?: boolean;
}

/** Optional recovery action rendered as a button on an error toast. */
export interface ToastAction {
  label: string;
  onClick(): void;
}

/** Notification shown by `ErrorToasts`. */
export interface Toast {
  id: string;
  kind: string;
  message: string;
  hint?: string;
  details?: string;
  friendly?: string;
  /** e.g. retry a rejected push as a confirmed force-with-lease push. */
  action?: ToastAction;
}
