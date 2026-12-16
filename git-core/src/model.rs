//! Shared view models returned by `git-core` to the UI layer.
//!
//! All structs are serde-serialized with camelCase keys so the TypeScript UI
//! can consume them without a mapping layer.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RepoValidation {
    pub valid: bool,
    pub path: String,
    pub root: Option<String>,
    pub reason: Option<String>,
    pub is_empty: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HeadInfo {
    /// Branch short name, or `None` when HEAD is detached.
    pub branch: Option<String>,
    pub detached: bool,
    pub commit_hash: Option<String>,
    pub short_hash: Option<String>,
    /// True when the repository has no commits yet (unborn HEAD).
    pub unborn: bool,
}

/// In-progress multi-step operation detected from the worktree's private
/// `git_dir` state files (GIT-76). Linked worktrees each have their own
/// `git_dir`, so one worktree's conflict never leaks into another's snapshot.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum RepoOperation {
    Merge,
    Rebase,
    CherryPick,
    Revert,
}
/// How far `reset_branch` moves HEAD (GIT-74). The wire values are camelCase
/// (`soft`, `mixed`, `hard`) on both hosts.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ResetMode {
    /// Move HEAD only; leave the index and working tree untouched.
    Soft,
    /// Move HEAD and reset the index; leave the working tree untouched.
    Mixed,
    /// Move HEAD, reset the index and discard all tracked working-tree changes.
    Hard,
}

impl ResetMode {
    /// The `git reset` flag for this mode.
    pub fn as_arg(self) -> &'static str {
        match self {
            Self::Soft => "--soft",
            Self::Mixed => "--mixed",
            Self::Hard => "--hard",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CommitSummary {
    pub hash: String,
    pub short_hash: String,
    pub parents: Vec<String>,
    pub author_name: String,
    pub author_email: String,
    /// Unix timestamp in milliseconds.
    pub author_time: i64,
    pub committer_name: String,
    pub committer_email: String,
    pub committer_time: i64,
    pub subject: String,
    pub has_body: bool,
    pub body: Option<String>,
}

/// GIT-98: effective commit-authoring configuration of one repository. The
/// identity fields are the *effective* values (local override or global/system
/// fallback); `is_local_identity` says whether a local override is present.
/// `commit_template` is the plain-text content of `commit.template` (capped at
/// 64 KiB), never a path or an executable. `gpg_sign_enabled` mirrors
/// `git config --bool commit.gpgsign`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RepoCommitConfig {
    pub user_name: Option<String>,
    pub user_email: Option<String>,
    pub is_local_identity: bool,
    pub commit_template: Option<String>,
    pub gpg_sign_enabled: bool,
}

/// GIT-98: signature verification metadata for one commit, read from git's
/// `%G?` / `%GS` / `%GK` placeholders. `status` is one of `good`, `bad`,
/// `untrusted`, `expired_key`, `expired_sig`, `revoked`, `no_key`, `unsigned`
/// (or `unknown` for a code git adds in the future).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CommitSignature {
    pub status: String,
    pub signer: Option<String>,
    pub key_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", tag = "type", content = "data")]
pub enum Decoration {
    Head,
    LocalBranch {
        name: String,
        upstream: Option<String>,
    },
    RemoteBranch {
        remote: String,
        name: String,
    },
    Tag {
        name: String,
        annotated: bool,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BranchInfo {
    pub name: String,
    pub is_active: bool,
    pub tip_hash: Option<String>,
    pub upstream: Option<String>,
    pub ahead: usize,
    pub behind: usize,
    pub is_merged: bool,
    /// Number of commits on this branch not reachable from HEAD.
    pub unmerged_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemoteBranchInfo {
    pub remote: String,
    pub name: String,
    /// e.g. `origin/main`
    pub full_name: String,
    pub tip_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TagInfo {
    pub name: String,
    pub target_hash: String,
    pub annotated: bool,
}

/// GIT-92: full details for one local tag. Lightweight tags have no tagger and
/// no message (`tagger_*` and `message` are `None`); annotated tags carry the
/// tag object's tagger identity, ISO date and complete multi-line body.
/// `target_oid` is the peeled commit OID for annotated tags and the object OID
/// for lightweight tags (non-commit targets are reported, never assumed).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TagDetails {
    pub name: String,
    pub target_oid: String,
    pub is_annotated: bool,
    pub tagger_name: Option<String>,
    pub tagger_email: Option<String>,
    pub tagger_date: Option<String>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileChange {
    pub path: String,
    pub old_path: Option<String>,
    pub status: FileStatus,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum FileStatus {
    Added,
    Modified,
    Deleted,
    Renamed,
    Copied,
    Untracked,
    TypeChanged,
    Conflict,
}

impl FileStatus {
    /// Single-letter badge used by the UI (A/M/D/R/C/U/T/X).
    pub fn badge(&self) -> &'static str {
        match self {
            Self::Added => "A",
            Self::Modified => "M",
            Self::Deleted => "D",
            Self::Renamed => "R",
            Self::Copied => "C",
            Self::Untracked => "U",
            Self::TypeChanged => "T",
            Self::Conflict => "X",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct WorkingTreeStatus {
    pub staged: Vec<FileChange>,
    pub unstaged: Vec<FileChange>,
    pub untracked: Vec<FileChange>,
    pub has_conflicts: bool,
}

/// Which refs a history walk starts from. The default is the current branch
/// (`HEAD`); `all_refs` uses `git log --all`.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum HistoryScope {
    #[default]
    CurrentBranch,
    AllRefs,
}

/// Options for one page of history. Missing/null fields fall back to the same
/// defaults as an omitted `opts` object so old callers keep working.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct HistoryOptions {
    pub limit: Option<usize>,
    pub skip: Option<usize>,
    pub scope: Option<HistoryScope>,
    /// Tip to walk from on `current_branch` (drift-free paging). Falls back to
    /// HEAD when it no longer resolves to a commit.
    pub anchor_hash: Option<String>,
    /// Case-insensitive literal match against the commit message (`--grep`), or
    /// an exact/abbreviated commit hash (GIT-73).
    pub query: Option<String>,
    /// Case-insensitive literal author filter (`--author`, GIT-73).
    pub author: Option<String>,
    /// Literal file/directory path filter (`-- <path>`, GIT-73).
    pub path_filter: Option<String>,
}

impl HistoryOptions {
    pub const DEFAULT_LIMIT: usize = 1000;
    pub const MAX_LIMIT: usize = 5000;

    pub fn limit(&self) -> usize {
        self.limit
            .unwrap_or(Self::DEFAULT_LIMIT)
            .clamp(1, Self::MAX_LIMIT)
    }

    pub fn skip(&self) -> usize {
        self.skip.unwrap_or(0)
    }

    pub fn scope(&self) -> HistoryScope {
        self.scope.unwrap_or_default()
    }
}

/// Options accepted by `open_repository` / `get_snapshot`. In addition to the
/// history paging fields, `include_status` can skip the working-tree scan
/// (reserved for callers that only need ref/history data).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct SnapshotOptions {
    pub limit: Option<usize>,
    pub skip: Option<usize>,
    pub scope: Option<HistoryScope>,
    pub anchor_hash: Option<String>,
    /// Commit filters (GIT-73) travel on snapshots too: the UI's first search
    /// page is a `get_snapshot`, while `Load more` uses `get_history_page`.
    pub query: Option<String>,
    pub author: Option<String>,
    pub path_filter: Option<String>,
    pub include_status: Option<bool>,
}

impl SnapshotOptions {
    pub fn history_options(&self) -> HistoryOptions {
        HistoryOptions {
            limit: self.limit,
            skip: self.skip,
            scope: self.scope,
            anchor_hash: self.anchor_hash.clone(),
            query: self.query.clone(),
            author: self.author.clone(),
            path_filter: self.path_filter.clone(),
        }
    }

    pub fn include_status(&self) -> bool {
        self.include_status.unwrap_or(true)
    }
}

/// One page of a scoped history walk. Decorations are restricted to the
/// returned commits (plus HEAD), so a page never serializes thousands of
/// unrelated refs.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryPage {
    pub commits: Vec<CommitSummary>,
    pub decorations: HashMap<String, Vec<Decoration>>,
    pub has_more: bool,
    pub scope: HistoryScope,
    pub anchor: Option<String>,
}

/// One commit that touched a file in the GIT-86 file-history walk.
///
/// `path_at_commit` is the path the file had *at this commit*, so a rename can
/// be followed both forwards (new path) and backwards (old path). `status` is
/// git's single-letter name-status code (`A`/`M`/`D`/`R`/`C`/`T`).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileHistoryEntry {
    pub oid: String,
    pub short_oid: String,
    /// Commit subject (first line of the message).
    pub summary: String,
    pub author_name: String,
    pub author_email: String,
    /// Unix timestamp in milliseconds.
    pub timestamp: i64,
    pub status: String,
    pub path_at_commit: String,
    /// Old path for a rename/copy (`status == "R"`/`"C"`), else `None`.
    pub previous_path: Option<String>,
}

/// One page of `git log --follow` results for a single file.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileHistoryPage {
    pub entries: Vec<FileHistoryEntry>,
    pub has_more: bool,
}

/// One entry from `git reflog show` of HEAD (GIT-93).
///
/// `selector` is git's reflog selector (e.g. `HEAD@{0}`), `action` is the
/// reflog subject (e.g. `reset: moving to HEAD~1`), and `timestamp` is the
/// committer date in ISO-8601 form (`--date=iso-strict`). The fields are
/// camelCase on the wire so the UI needs no mapping layer.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReflogEntry {
    pub oid: String,
    pub short_oid: String,
    pub selector: String,
    pub action: String,
    pub timestamp: String,
    pub commit_subject: String,
}

/// On-demand information for the delete-branch confirmation dialog.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BranchDeleteInfo {
    pub name: String,
    pub is_merged: bool,
    pub unmerged_count: usize,
    pub has_remote: bool,
}

/// One entry from `git worktree list --porcelain` (GIT-68).
///
/// Mirrored field-for-field in `ui/src/types.ts`; both hosts receive it on
/// `RepoSnapshot` without a dedicated RPC command.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeInfo {
    /// Absolute filesystem path of the worktree root.
    pub path: String,
    /// Directory basename used as the concise display label.
    pub name: String,
    /// Short local branch name (e.g. `main`, `feature/auth`), or `None` when
    /// detached/bare.
    pub branch: Option<String>,
    /// Full HEAD commit OID, or `None` for unborn HEAD (all-zero OID) or bare
    /// entries.
    pub head_hash: Option<String>,
    /// True for the worktree currently open in this `GitRepo` snapshot.
    pub is_current: bool,
    /// True for the primary/main worktree (first stanza of `git worktree list`).
    pub is_main: bool,
    /// True when HEAD is detached.
    pub is_detached: bool,
    /// True when the entry is bare.
    pub is_bare: bool,
    /// True when the worktree is locked (`locked` attribute).
    pub is_locked: bool,
    /// True when the worktree directory is missing on disk (`prunable`
    /// attribute).
    pub is_prunable: bool,
}

/// One entry from `git stash list --format=...` (GIT-72).
///
/// Mirrored field-for-field in `ui/src/types.ts`; both hosts receive it on
/// `RepoSnapshot` without a dedicated RPC command.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StashEntry {
    /// Zero-based index (`0` for `stash@{0}`).
    pub index: usize,
    /// Ref selector (`stash@{0}`).
    pub reference: String,
    /// Full commit OID of the stash commit.
    pub hash: String,
    /// Shortened OID.
    pub short_hash: String,
    /// Stash message / subject.
    pub message: String,
    /// Branch name parsed from the reflog entry if available.
    pub branch: Option<String>,
    /// Unix timestamp in milliseconds.
    pub timestamp: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RepoSnapshot {
    pub path: String,
    pub root: String,
    pub name: String,
    pub head: HeadInfo,
    pub commits: Vec<CommitSummary>,
    pub decorations: HashMap<String, Vec<Decoration>>,
    pub branches: Vec<BranchInfo>,
    pub remote_branches: Vec<RemoteBranchInfo>,
    pub tags: Vec<TagInfo>,
    /// Linked worktrees of this repository, main worktree first (GIT-68).
    pub worktrees: Vec<WorktreeInfo>,
    /// In-progress operation for *this worktree* (GIT-76), or `None`. Detected
    /// from private `git_dir` state files, never the shared `common_dir`.
    pub operation: Option<RepoOperation>,
    /// Stash entries, newest first (`stash@{0}`), loaded from the reflog
    /// metadata only (GIT-72). Present on status-free snapshots too.
    pub stashes: Vec<StashEntry>,
    /// `None` when the snapshot skipped the working-tree scan (`includeStatus:
    /// false`); the UI then loads it asynchronously via `get_status`.
    pub status: Option<WorkingTreeStatus>,
    pub ahead: usize,
    pub behind: usize,
    /// True when more commits exist beyond the loaded history window.
    pub has_more_commits: bool,
    /// Scope used to load `commits`.
    pub history_scope: HistoryScope,
    /// Effective per-page limit (clamped to 1..=5000).
    pub history_limit: usize,
    /// HEAD OID when `current_branch` was opened; use as `anchorHash` for the
    /// next page so new commits cannot shift the window.
    pub history_anchor: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum LineOrigin {
    Context,
    Addition,
    Deletion,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiffLine {
    pub origin: LineOrigin,
    pub old_number: Option<usize>,
    pub new_number: Option<usize>,
    pub content: String,
    /// True when Git emitted `\ No newline at end of file` after this line.
    /// The UI needs it to rebuild a patch that still applies (GIT-70).
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub no_newline: bool,
}

/// Where `apply_working_patch` writes a patch (GIT-70). Serialized as
/// `'index'` / `'worktree'` so both hosts and the UI share one wire value.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum PatchTarget {
    Index,
    Worktree,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiffHunk {
    pub header: String,
    pub old_start: usize,
    pub old_lines: usize,
    pub new_start: usize,
    pub new_lines: usize,
    pub lines: Vec<DiffLine>,
}

/// Lightweight changed-file metadata for one commit or side of the working
/// tree. Generated from `--raw`/`--numstat`, so no hunks are serialized until
/// the user actually opens a file (GIT-64).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileDiffSummary {
    pub path: String,
    pub old_path: Option<String>,
    pub status: FileStatus,
    pub additions: usize,
    pub deletions: usize,
    pub is_binary: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileDiff {
    pub path: String,
    pub old_path: Option<String>,
    pub status: FileStatus,
    pub is_binary: bool,
    pub old_size: Option<u64>,
    pub new_size: Option<u64>,
    pub hunks: Vec<DiffHunk>,
    /// True when the diff was cut short; UI shows a "Load full diff" action.
    pub truncated: bool,
    pub total_lines: usize,
    /// Notice for rename-only / mode-only / binary changes.
    pub notice: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct CommitOptions {
    pub summary: String,
    pub description: String,
    /// Rewrite HEAD instead of creating a new commit. Defaults to false so
    /// older callers that omit the field keep creating regular commits.
    #[serde(default)]
    pub amend: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BranchOptions {
    pub name: String,
    /// Commit hash or ref to branch from. Defaults to HEAD.
    pub start_point: Option<String>,
    pub checkout: bool,
}

/// Options accepted by `create_worktree` (GIT-77). Wired with camelCase keys
/// (`targetPath`, `startPoint`, `newBranch`) across both hosts.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CreateWorktreeOptions {
    /// Destination directory path for the new worktree.
    pub target_path: String,
    /// Existing branch name or commit ref to check out (when `new_branch` is
    /// absent), or start point when `new_branch` is set (defaults to HEAD).
    pub start_point: Option<String>,
    /// When present, create this branch with `-b <name>`.
    pub new_branch: Option<String>,
    /// Check out in detached HEAD mode when no branch is requested.
    #[serde(default)]
    pub detach: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GraphConnection {
    /// Hash of the parent this edge points to.
    pub to_hash: String,
    pub to_lane: usize,
    pub kind: EdgeKind,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum EdgeKind {
    Direct,
    Merge,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GraphRow {
    pub hash: String,
    pub lane: usize,
    pub color_index: usize,
    pub connections: Vec<GraphConnection>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct GraphLayout {
    pub rows: Vec<GraphRow>,
    pub max_lane: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OperationResult {
    pub ok: bool,
    pub message: String,
    pub snapshot: Option<RepoSnapshot>,
}

// --- GIT-84: interactive rebase --------------------------------------------

/// One line of an interactive-rebase todo. The wire action is `pick`,
/// `reword`, `edit`, `squash`, `fixup` or `drop` (camelCase serde rename).
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub enum RebaseAction {
    #[default]
    Pick,
    Reword,
    Edit,
    Squash,
    Fixup,
    Drop,
}

impl RebaseAction {
    /// The verb written into `git-rebase-todo`.
    pub fn as_arg(self) -> &'static str {
        match self {
            Self::Pick => "pick",
            Self::Reword => "reword",
            Self::Edit => "edit",
            Self::Squash => "squash",
            Self::Fixup => "fixup",
            Self::Drop => "drop",
        }
    }

    /// True for actions that need an inline commit-message editor in the UI.
    pub fn edits_message(self) -> bool {
        matches!(self, Self::Reword | Self::Squash)
    }
}

/// One commit offered for interactive rebasing, oldest first (apply order).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RebaseTodoItem {
    pub oid: String,
    pub short_oid: String,
    pub summary: String,
    pub author: String,
    /// ISO 8601 author date (`%aI`).
    pub date: String,
    pub action: RebaseAction,
}

/// A capped todo listing. `truncated` is true when the range held more commits
/// than [`crate::operations::MAX_REBASE_TODO_ITEMS`]; `total` is the full count.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RebaseTodo {
    pub items: Vec<RebaseTodoItem>,
    pub truncated: bool,
    pub total: usize,
}

/// One user-edited row sent to `run_interactive_rebase`. `newMessage` is
/// required for `reword` and optional for `squash`; absent means keep git's
/// composed message.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RebasePlanEntry {
    pub action: RebaseAction,
    pub oid: String,
    #[serde(default)]
    pub new_message: Option<String>,
}

/// Result of an interactive rebase. `conflicts` / `stoppedForEdit` are normal
/// outcomes: the operation state is left in place for the Continue/Abort
/// banner, exactly like GIT-76's merge/rebase conflict handling.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", tag = "type")]
pub enum OperationOutcome {
    Completed { message: String },
    StoppedForEdit { message: String },
    Conflicts { message: String },
}
