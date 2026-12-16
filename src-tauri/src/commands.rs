//! Thin Tauri command adapters over `git-core`.
//!
//! Every command here does blocking filesystem / `git` subprocess work, so its
//! body is executed on the async runtime's blocking pool rather than on the
//! IPC event loop (GIT-30). Command names and argument order are unchanged so
//! the TypeScript UI keeps working as-is.

use std::path::{Path, PathBuf};

use tauri::State;

use git_core::{
    root_and_fingerprint, AddGitignoreResult, BlameResult, BranchDeleteInfo, BranchOptions,
    CommitOptions, CommitSignature, CommitSummary, ConflictFileContent, ConflictResolution,
    CreateWorktreeOptions, DiffOptions, FileBlobContent, FileDiff, FileDiffSummary,
    FileHistoryPage, GitCommandLogEntry, GitError, GitErrorKind, GitRepo, HistoryOptions,
    HistoryPage, OperationOutcome, PatchTarget, PullStrategy, PushOptions, RebasePlanEntry,
    RebaseTodo, ReflogEntry, RemoteInfo, RepoCommitConfig, RepoSnapshot, RepoValidation,
    RepoWatcher, ResetMode, Result, SnapshotOptions, SubmoduleInfo, TagDetails, WatcherState,
    WorkingTreeStatus,
};

fn repo(path: &str) -> Result<GitRepo> {
    GitRepo::open(path)
}

/// Translate a panicked or cancelled blocking task into the unified error model.
fn join_error(err: tauri::Error) -> GitError {
    GitError::new(
        GitErrorKind::Other,
        format!("A background Git task failed: {err}"),
    )
}

/// Run a blocking `git-core` operation off the event loop, translating a failed
/// join into a regular `GitError` the UI already knows how to display.
async fn blocking<T, F>(func: F) -> Result<T>
where
    F: FnOnce() -> Result<T> + Send + 'static,
    T: Send + 'static,
{
    tauri::async_runtime::spawn_blocking(func)
        .await
        .map_err(join_error)?
}

/// Run a blocking repo operation off the event loop, then record a fresh
/// watcher baseline in `WatcherState` (best effort) so the next poll does not
/// mistake our own load or mutation for an external change.
async fn blocking_with_clean<T, F>(state: &WatcherState, func: F) -> Result<T>
where
    F: FnOnce() -> Result<(PathBuf, T)> + Send + 'static,
    T: Send + 'static,
{
    let (root, value, fingerprint) = blocking(move || {
        let (root, value) = func()?;
        let fingerprint = RepoWatcher::new(&root).fingerprint().ok();
        Ok((root, value, fingerprint))
    })
    .await?;
    if let Some(current) = fingerprint {
        state.observe(&root, current);
    }
    Ok(value)
}

/// Like [`blocking_with_clean`], for ref-mutating commands whose operation can
/// legitimately fail (a merge/rebase conflict). The inner `Result` is captured
/// and returned *after* the watcher baseline is refreshed, so a conflict still
/// shows the in-progress banner and unmerged files on the next UI refresh
/// (GIT-76).
async fn blocking_with_clean_result<T, F>(state: &WatcherState, func: F) -> Result<T>
where
    F: FnOnce() -> Result<(PathBuf, Result<T>)> + Send + 'static,
    T: Send + 'static,
{
    let (root, result, fingerprint) = blocking(move || {
        let (root, result) = func()?;
        let fingerprint = RepoWatcher::new(&root).fingerprint().ok();
        Ok((root, result, fingerprint))
    })
    .await?;
    if let Some(current) = fingerprint {
        state.observe(&root, current);
    }
    result
}

#[tauri::command]
pub async fn check_external_changes(
    path: String,
    state: State<'_, WatcherState>,
) -> Result<bool> {
    // Fingerprint on the blocking pool, outside the state lock. The helper
    // caches the canonical root and git dirs, so steady-state polls spawn no
    // `git rev-parse` subprocesses (unlike opening the repo on every tick).
    let (root, current) = blocking(move || root_and_fingerprint(Path::new(&path))).await?;
    Ok(state.observe(&root, current))
}

#[tauri::command]
pub async fn validate_path(path: String) -> RepoValidation {
    // `validate_path` returns a value rather than a `Result`, so a failed join
    // is reported as an invalid validation with a user-facing reason instead of
    // changing the command's response shape.
    let validation_path = path.clone();
    match tauri::async_runtime::spawn_blocking(move || GitRepo::validate(&path)).await {
        Ok(validation) => validation,
        Err(err) => RepoValidation {
            valid: false,
            path: validation_path,
            root: None,
            reason: Some(join_error(err).friendly()),
            is_empty: false,
        },
    }
}

#[tauri::command]
pub async fn open_repository(
    path: String,
    opts: Option<SnapshotOptions>,
    state: State<'_, WatcherState>,
) -> Result<RepoSnapshot> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        let snap = match &opts {
            Some(opts) => r.snapshot_with_options(opts)?,
            None => r.snapshot()?,
        };
        Ok((r.root().to_path_buf(), snap))
    })
    .await
}

#[tauri::command]
pub async fn get_snapshot(
    path: String,
    opts: Option<SnapshotOptions>,
    state: State<'_, WatcherState>,
) -> Result<RepoSnapshot> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        let snap = match &opts {
            Some(opts) => r.snapshot_with_options(opts)?,
            None => r.snapshot()?,
        };
        Ok((r.root().to_path_buf(), snap))
    })
    .await
}

/// Working-tree status loaded after the initial snapshot has painted. Reading
/// status does not mutate the repository, so no watcher baseline is needed.
#[tauri::command]
pub async fn get_status(path: String) -> Result<WorkingTreeStatus> {
    blocking(move || repo(&path)?.get_status()).await
}

/// One page of scoped history. Never re-sends branches, tags or status.
#[tauri::command]
pub async fn get_history_page(path: String, opts: HistoryOptions) -> Result<HistoryPage> {
    blocking(move || repo(&path)?.walk_history_page(&opts)).await
}

/// Full metadata for one commit, including commits outside the loaded window.
#[tauri::command]
pub async fn get_commit_detail(path: String, hash: String) -> Result<Option<CommitSummary>> {
    blocking(move || repo(&path)?.commit_detail(&hash)).await
}

/// GIT-93: recent HEAD reflog entries for commit recovery. Pure read, so no
/// watcher baseline is refreshed; the blocking work stays off the event loop.
#[tauri::command]
pub async fn get_reflog(path: String, max_count: Option<usize>) -> Result<Vec<ReflogEntry>> {
    blocking(move || git_core::get_reflog(Path::new(&path), max_count)).await
}

/// On-demand delete confirmation details for a single local branch.
#[tauri::command]
pub async fn get_branch_delete_info(path: String, name: String) -> Result<BranchDeleteInfo> {
    blocking(move || repo(&path)?.branch_delete_info(&name)).await
}

#[tauri::command]
pub async fn get_commit_diff(
    path: String,
    hash: String,
    options: Option<DiffOptions>,
) -> Result<Vec<FileDiff>> {
    let options = options.unwrap_or_default();
    blocking(move || repo(&path)?.commit_diff_with_options(&hash, &options)).await
}

/// Whole-file content at a revision for the "View Full File" toggle (GIT-88).
#[tauri::command]
pub async fn get_file_content_at_rev(
    path: String,
    rev: String,
    file_path: String,
) -> Result<FileBlobContent> {
    blocking(move || repo(&path)?.get_file_content_at_rev(&rev, &file_path)).await
}

/// Lightweight changed-file list for a commit (no hunks yet, GIT-64).
#[tauri::command]
pub async fn get_commit_files(path: String, hash: String) -> Result<Vec<FileDiffSummary>> {
    blocking(move || repo(&path)?.commit_files(&hash)).await
}

/// GIT-87: line-by-line authorship for one tracked file. Read-only, so no
/// watcher baseline is needed; blocking work stays off the IPC event loop.
#[tauri::command]
pub async fn get_file_blame(
    path: String,
    file_path: String,
    rev: Option<String>,
) -> Result<BlameResult> {
    blocking(move || git_core::get_file_blame(Path::new(&path), &file_path, rev)).await
}

/// One file's patch from a commit; `oldPath` is supplied for renames.
#[tauri::command]
pub async fn get_commit_file_diff(
    path: String,
    hash: String,
    file_path: String,
    old_path: Option<String>,
    options: Option<DiffOptions>,
) -> Result<Option<FileDiff>> {
    let options = options.unwrap_or_default();
    blocking(move || {
        repo(&path)?.commit_file_diff_with_options(&hash, &file_path, old_path.as_deref(), &options)
    })
    .await
}

// GIT-86: per-file history. Both reads are pure, so no watcher baseline is taken.

/// One page of `git log --follow` for a single file (renames included).
#[tauri::command]
pub async fn get_file_history(
    path: String,
    file_path: String,
    max_count: Option<usize>,
    skip: Option<usize>,
) -> Result<FileHistoryPage> {
    blocking(move || git_core::get_file_history(Path::new(&path), &file_path, max_count, skip)).await
}

/// The patch of one file at the given historical commit.
#[tauri::command]
pub async fn get_file_diff_at_commit(
    path: String,
    oid: String,
    file_path: String,
) -> Result<FileDiff> {
    blocking(move || git_core::get_file_diff_at_commit(Path::new(&path), &oid, &file_path)).await
}

// --- GIT-75: compare two commits/branches (same lazy pattern as GIT-64) -----

/// Lightweight changed-file list for a comparison; no hunks are generated.
#[tauri::command]
pub async fn get_compare_files(
    path: String,
    base: String,
    target: String,
    three_dot: bool,
) -> Result<Vec<FileDiffSummary>> {
    blocking(move || repo(&path)?.get_compare_files(&base, &target, three_dot)).await
}

/// One file's patch from a comparison; `oldPath` is supplied for renames.
#[tauri::command]
pub async fn get_compare_file_diff(
    path: String,
    base: String,
    target: String,
    three_dot: bool,
    file_path: String,
    old_path: Option<String>,
    options: Option<DiffOptions>,
) -> Result<Option<FileDiff>> {
    let options = options.unwrap_or_default();
    blocking(move || {
        repo(&path)?.get_compare_file_diff_with_options(
            &base,
            &target,
            three_dot,
            &file_path,
            old_path.as_deref(),
            &options,
        )
    })
    .await
}

/// Capped full diff for a comparison ("All files").
#[tauri::command]
pub async fn get_compare_diff(
    path: String,
    base: String,
    target: String,
    three_dot: bool,
    options: Option<DiffOptions>,
) -> Result<Vec<FileDiff>> {
    let options = options.unwrap_or_default();
    blocking(move || {
        repo(&path)?.get_compare_diff_with_options(&base, &target, three_dot, &options)
    })
    .await
}

#[tauri::command]
pub async fn get_working_diff(
    path: String,
    staged: bool,
    options: Option<DiffOptions>,
) -> Result<Vec<FileDiff>> {
    let options = options.unwrap_or_default();
    blocking(move || repo(&path)?.working_diff_with_options(staged, &options)).await
}

/// One file's patch from the index or work tree; untracked files are previewed
/// individually instead of scanning every untracked file in the repository.
#[tauri::command]
pub async fn get_working_file_diff(
    path: String,
    staged: bool,
    file_path: String,
    old_path: Option<String>,
    options: Option<DiffOptions>,
) -> Result<Option<FileDiff>> {
    let options = options.unwrap_or_default();
    blocking(move || {
        repo(&path)?.working_file_diff_with_options(
            staged,
            &file_path,
            old_path.as_deref(),
            &options,
        )
    })
    .await
}

#[tauri::command]
pub async fn checkout_branch(
    path: String,
    name: String,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.checkout_branch(&name)?;
        Ok((r.root().to_path_buf(), ()))
    })
    .await
}

#[tauri::command]
pub async fn create_branch(
    path: String,
    opts: BranchOptions,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.create_branch(&opts)?;
        Ok((r.root().to_path_buf(), ()))
    })
    .await
}

#[tauri::command]
pub async fn delete_branch(
    path: String,
    name: String,
    force: bool,
    delete_remote: bool,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.delete_branch(&name, force, delete_remote)?;
        Ok((r.root().to_path_buf(), ()))
    })
    .await
}

/// Branch integration and conflict recovery (GIT-76). All five return `void`:
/// the UI performs one scoped refresh after success, and also refreshes on a
/// conflict error so the in-progress banner and conflicted files appear at once.
///
/// The operation result is captured inside `blocking_with_clean_result` rather
/// than propagated with `?`: that way the watcher baseline is refreshed even
/// when a merge/rebase stops mid-conflict, so the next external-change poll is
/// not confused by our own mutation.
#[tauri::command]
pub async fn merge_branch(
    path: String,
    name: String,
    no_fast_forward: bool,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean_result(&state, move || {
        let r = repo(&path)?;
        let result = r.merge_branch(&name, no_fast_forward);
        Ok((r.root().to_path_buf(), result))
    })
    .await
}
/* Commit-level history actions (GIT-74). All mutate refs and/or the work tree,
 * so they use `blocking_with_clean` and return void; the UI performs exactly
 * one scoped `get_snapshot` refresh after success (GIT-63). */

#[tauri::command]
pub async fn checkout_commit(
    path: String,
    hash: String,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.checkout_commit(&hash)?;
        Ok((r.root().to_path_buf(), ()))
    })
    .await
}

#[tauri::command]
pub async fn create_tag(
    path: String,
    name: String,
    target: String,
    message: Option<String>,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.create_tag(&name, &target, message.as_deref())?;
        Ok((r.root().to_path_buf(), ()))
    })
    .await
}

/// GIT-92: delete one local tag. Like every ref mutation it refreshes
/// `WatcherState` on the blocking pool; remote tags are never touched here.
#[tauri::command]
pub async fn delete_tag(
    path: String,
    name: String,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.delete_tag(&name)?;
        Ok((r.root().to_path_buf(), ()))
    })
    .await
}

/// GIT-92: tag inspection is read-only, so it takes the plain blocking pool
/// with no watcher baseline change.
#[tauri::command]
pub async fn get_tag_details(path: String, name: String) -> Result<TagDetails> {
    blocking(move || GitRepo::open(&path)?.get_tag_details(&name)).await
}

#[tauri::command]
pub async fn rebase_branch(path: String, onto: String, state: State<'_, WatcherState>) -> Result<()> {
    blocking_with_clean_result(&state, move || {
        let r = repo(&path)?;
        let result = r.rebase_branch(&onto);
        Ok((r.root().to_path_buf(), result))
    })
    .await
}

/// GIT-84: chronological `onto..HEAD` commit list for the rebase planner.
/// Read-only, so no watcher baseline is taken here.
#[tauri::command]
pub async fn get_rebase_todo(path: String, onto_oid: String) -> Result<RebaseTodo> {
    blocking(move || GitRepo::open(&path)?.get_rebase_todo(&onto_oid)).await
}

/// GIT-84: apply a reordered/edited plan. Like merge/rebase (GIT-76), the
/// watcher baseline must be refreshed even when the operation stops at a
/// conflict or `edit`, so the in-progress banner appears on the next refresh.
#[tauri::command]
pub async fn run_interactive_rebase(
    path: String,
    onto_oid: String,
    entries: Vec<RebasePlanEntry>,
    state: State<'_, WatcherState>,
) -> Result<OperationOutcome> {
    blocking_with_clean_result(&state, move || {
        let r = repo(&path)?;
        let result = r.run_interactive_rebase(&onto_oid, entries);
        Ok((r.root().to_path_buf(), result))
    })
    .await
}

#[tauri::command]
pub async fn rename_branch(
    path: String,
    old_name: String,
    new_name: String,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean_result(&state, move || {
        let r = repo(&path)?;
        let result = r.rename_branch(&old_name, &new_name);
        Ok((r.root().to_path_buf(), result))
    })
    .await
}
#[tauri::command]
pub async fn cherry_pick(
    path: String,
    hash: String,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.cherry_pick(&hash)?;
        Ok((r.root().to_path_buf(), ()))
    })
    .await
}

#[tauri::command]
pub async fn continue_operation(path: String, state: State<'_, WatcherState>) -> Result<()> {
    blocking_with_clean_result(&state, move || {
        let r = repo(&path)?;
        let result = r.continue_operation();
        Ok((r.root().to_path_buf(), result))
    })
    .await
}

/* GIT-83: three-way conflict inspection and resolution. Reading is a plain
 * blocking call; the resolving mutation refreshes WatcherState in both hosts. */
#[tauri::command]
pub async fn get_conflict_file(path: String, file_path: String) -> Result<ConflictFileContent> {
    blocking(move || git_core::get_conflict_file(Path::new(&path), &file_path)).await
}

#[tauri::command]
pub async fn resolve_conflict_file(
    path: String,
    file_path: String,
    resolution: ConflictResolution,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.resolve_conflict_file(&file_path, resolution)?;
        Ok((r.root().to_path_buf(), ()))
    })
    .await
}
#[tauri::command]
pub async fn revert_commit(
    path: String,
    hash: String,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.revert_commit(&hash)?;
        Ok((r.root().to_path_buf(), ()))
    })
    .await
}

#[tauri::command]
pub async fn abort_operation(path: String, state: State<'_, WatcherState>) -> Result<()> {
    blocking_with_clean_result(&state, move || {
        let r = repo(&path)?;
        let result = r.abort_operation();
        Ok((r.root().to_path_buf(), result))
    })
    .await
}
#[tauri::command]
pub async fn reset_branch(
    path: String,
    hash: String,
    mode: ResetMode,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.reset_branch(&hash, mode)?;
        Ok((r.root().to_path_buf(), ()))
    })
    .await
}

/// GIT-85: squash the linear range from `oldest_oid` to HEAD into one commit.
/// The watcher baseline is refreshed on success so the next poll cannot report
/// our own history rewrite as an external change.
#[tauri::command]
pub async fn squash_commits(
    path: String,
    oldest_oid: String,
    message: String,
    state: State<'_, WatcherState>,
) -> Result<String> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        let oid = r.squash_commits(&oldest_oid, &message)?;
        Ok((r.root().to_path_buf(), oid))
    })
    .await
}

/// GIT-85: create a `fixup! <subject>` commit from the staged changes.
#[tauri::command]
pub async fn create_fixup_commit(
    path: String,
    target_oid: String,
    state: State<'_, WatcherState>,
) -> Result<String> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        let oid = r.create_fixup_commit(&target_oid)?;
        Ok((r.root().to_path_buf(), oid))
    })
    .await
}

/// Staging never changes commits or refs: return only the new working-tree
/// status so the UI does not re-walk history for a one-file index change.
#[tauri::command]
pub async fn stage_files(
    path: String,
    paths: Vec<String>,
    state: State<'_, WatcherState>,
) -> Result<WorkingTreeStatus> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.stage_files(&paths)?;
        let status = r.get_status()?;
        Ok((r.root().to_path_buf(), status))
    })
    .await
}

#[tauri::command]
pub async fn unstage_files(
    path: String,
    paths: Vec<String>,
    state: State<'_, WatcherState>,
) -> Result<WorkingTreeStatus> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.unstage_files(&paths)?;
        let status = r.get_status()?;
        Ok((r.root().to_path_buf(), status))
    })
    .await
}

/// Discard unstaged work-tree edits and delete untracked entries. Explicit
/// tracked/untracked lists keep the two operations distinct (GIT-69), and the
/// command returns only the new status so no history is re-walked.
#[tauri::command]
pub async fn discard_files(
    path: String,
    tracked_paths: Vec<String>,
    untracked_paths: Vec<String>,
    state: State<'_, WatcherState>,
) -> Result<WorkingTreeStatus> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.discard_files(&tracked_paths, &untracked_paths)?;
        let status = r.get_status()?;
        Ok((r.root().to_path_buf(), status))
    })
    .await
}

/// Hunk/line-level staging, unstaging and discarding (GIT-70). A patch is
/// streamed to `git apply` by `git-core`; only the new status crosses the wire,
/// so no history is re-walked and the watcher baseline is refreshed.
#[tauri::command]
pub async fn apply_working_patch(
    path: String,
    patch: String,
    target: PatchTarget,
    reverse: bool,
    state: State<'_, WatcherState>,
) -> Result<WorkingTreeStatus> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.apply_patch(&patch, target, reverse)?;
        let status = r.get_status()?;
        Ok((r.root().to_path_buf(), status))
    })
    .await
}

#[tauri::command]
pub async fn stage_all(path: String, state: State<'_, WatcherState>) -> Result<WorkingTreeStatus> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.stage_all()?;
        let status = r.get_status()?;
        Ok((r.root().to_path_buf(), status))
    })
    .await
}

#[tauri::command]
pub async fn unstage_all(path: String, state: State<'_, WatcherState>) -> Result<WorkingTreeStatus> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.unstage_all()?;
        let status = r.get_status()?;
        Ok((r.root().to_path_buf(), status))
    })
    .await
}

/// GIT-97: append one rule to the repository's `.gitignore`. This mutates the
/// work tree (the ignored file leaves Untracked and `.gitignore` enters
/// Modified), so the watcher baseline is refreshed like every other mutation.
#[tauri::command]
pub async fn add_to_gitignore(
    path: String,
    pattern: String,
    state: State<'_, WatcherState>,
) -> Result<AddGitignoreResult> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        let result = git_core::add_to_gitignore(r.root(), &pattern)?;
        Ok((r.root().to_path_buf(), result))
    })
    .await
}

/// History/ref mutations do not build a snapshot here. The UI performs a
/// single scoped `get_snapshot` refresh after success, so the commit walk and
/// ref listing happen exactly once (never twice as before).
#[tauri::command]
pub async fn commit(
    path: String,
    opts: CommitOptions,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.commit(&opts)?;
        Ok((r.root().to_path_buf(), ()))
    })
    .await
}

/// Stash mutations (GIT-72). Like other history/ref mutations they return
/// `void` and refresh the watcher baseline; the UI performs one scoped
/// `get_snapshot` refresh after success.
#[tauri::command]
pub async fn stash_push(
    path: String,
    message: Option<String>,
    include_untracked: bool,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.stash_push(message.as_deref(), include_untracked)?;
        Ok((r.root().to_path_buf(), ()))
    })
    .await
}

#[tauri::command]
pub async fn stash_apply(
    path: String,
    reference: String,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.stash_apply(&reference)?;
        Ok((r.root().to_path_buf(), ()))
    })
    .await
}

#[tauri::command]
pub async fn stash_pop(
    path: String,
    reference: String,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.stash_pop(&reference)?;
        Ok((r.root().to_path_buf(), ()))
    })
    .await
}

#[tauri::command]
pub async fn stash_drop(
    path: String,
    reference: String,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.stash_drop(&reference)?;
        Ok((r.root().to_path_buf(), ()))
    })
    .await
}

/// Remote sync commands (GIT-50). All run off the event loop through
/// `blocking_with_clean` so a slow remote never freezes the UI and the watcher
/// baseline is refreshed from the resulting repository state.

/// GIT-90: `prune: true` passes `--prune` so stale remote-tracking branches are
/// removed; a plain fetch leaves them alone.
#[tauri::command]
pub async fn fetch_repo(
    path: String,
    prune: Option<bool>,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        git_core::fetch_repo(r.root(), prune)?;
        Ok((r.root().to_path_buf(), ()))
    })
    .await
}

/// GIT-90: remote management. Listing is read-only, so it only needs the
/// blocking pool; every mutation also refreshes the watcher baseline.
#[tauri::command]
pub async fn list_remotes(path: String) -> Result<Vec<RemoteInfo>> {
    blocking(move || git_core::list_remotes(repo(&path)?.root())).await
}

#[tauri::command]
pub async fn add_remote(
    path: String,
    name: String,
    url: String,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        git_core::add_remote(r.root(), &name, &url)?;
        Ok((r.root().to_path_buf(), ()))
    })
    .await
}

#[tauri::command]
pub async fn set_remote_url(
    path: String,
    name: String,
    url: String,
    push_url: Option<String>,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        git_core::set_remote_url(r.root(), &name, &url, push_url.as_deref())?;
        Ok((r.root().to_path_buf(), ()))
    })
    .await
}

#[tauri::command]
pub async fn remove_remote(
    path: String,
    name: String,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        git_core::remove_remote(r.root(), &name)?;
        Ok((r.root().to_path_buf(), ()))
    })
    .await
}

#[tauri::command]
pub async fn set_branch_upstream(
    path: String,
    branch: String,
    upstream: Option<String>,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        git_core::set_branch_upstream(r.root(), &branch, upstream.as_deref())?;
        Ok((r.root().to_path_buf(), ()))
    })
    .await
}

/// GIT-91: pull with an explicit (strictly deserialized) strategy. The conflict
/// result is captured by `blocking_with_clean_result` so the watcher baseline is
/// refreshed even when the merge/rebase stops mid-conflict; the UI then refreshes
/// once and shows the existing Continue/Abort operation banner.
#[tauri::command]
pub async fn pull_remote(
    path: String,
    strategy: Option<PullStrategy>,
    state: State<'_, WatcherState>,
) -> Result<OperationOutcome> {
    blocking_with_clean_result(&state, move || {
        let repo = repo(&path)?;
        let root = repo.root().to_path_buf();
        let result = repo.pull_with_strategy(strategy);
        Ok((root, result))
    })
    .await
}

/// GIT-89: `options` is optional so older callers that only send `path` keep the
/// historical fast-forward push behaviour. `--force-with-lease` is the only
/// supported force mode; raw `--force` is never exposed.
#[tauri::command]
pub async fn push_remote(
    path: String,
    options: Option<PushOptions>,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        let options = options.unwrap_or_default();
        r.push_repo(&options)?;
        Ok((r.root().to_path_buf(), ()))
    })
    .await
}

/// GIT-89: publish one tag to a validated remote with an explicit
/// `refs/tags/<name>` refspec. Both mutating tag commands refresh the watcher
/// baseline just like the other remote operations.
#[tauri::command]
pub async fn push_tag(
    path: String,
    remote: String,
    tag_name: String,
    state: State<'_, WatcherState>,
) -> Result<String> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        let output = r.push_tag(&remote, &tag_name)?;
        Ok((r.root().to_path_buf(), output))
    })
    .await
}

/// GIT-89: delete one remote tag with the explicit `:refs/tags/<name>` refspec
/// so a same-named branch can never be deleted by accident.
#[tauri::command]
pub async fn delete_remote_tag(
    path: String,
    remote: String,
    tag_name: String,
    state: State<'_, WatcherState>,
) -> Result<String> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        let output = r.delete_remote_tag(&remote, &tag_name)?;
        Ok((r.root().to_path_buf(), output))
    })
    .await
}

/// Worktree lifecycle (GIT-77). Each mutation runs on the blocking pool and
/// refreshes the shared watcher baseline so the next poll does not report our
/// own change as external; the UI performs one scoped refresh afterwards.
#[tauri::command]
pub async fn create_worktree(
    path: String,
    opts: CreateWorktreeOptions,
    state: State<'_, WatcherState>,
) -> Result<String> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        let created = r.create_worktree(&opts)?;
        Ok((r.root().to_path_buf(), created))
    })
    .await
}

#[tauri::command]
pub async fn remove_worktree(
    path: String,
    worktree_path: String,
    force: bool,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.remove_worktree(&worktree_path, force)?;
        Ok((r.root().to_path_buf(), ()))
    })
    .await
}

#[tauri::command]
pub async fn lock_worktree(
    path: String,
    worktree_path: String,
    reason: Option<String>,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.lock_worktree(&worktree_path, reason.as_deref())?;
        Ok((r.root().to_path_buf(), ()))
    })
    .await
}

#[tauri::command]
pub async fn unlock_worktree(
    path: String,
    worktree_path: String,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.unlock_worktree(&worktree_path)?;
        Ok((r.root().to_path_buf(), ()))
    })
    .await
}

#[tauri::command]
pub async fn prune_worktrees(path: String, state: State<'_, WatcherState>) -> Result<()> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.prune_worktrees()?;
        Ok((r.root().to_path_buf(), ()))
    })
    .await
}

/// GIT-95: submodule listing is read-only — no watcher baseline is refreshed.
/// Repositories without `.gitmodules` return an empty list without spawning git.
#[tauri::command]
pub async fn list_submodules(path: String) -> Result<Vec<SubmoduleInfo>> {
    blocking(move || git_core::list_submodules(repo(&path)?.root())).await
}

/// GIT-95: updating submodules mutates their working trees, so both hosts
/// refresh `WatcherState` through `blocking_with_clean` after the git call.
#[tauri::command]
pub async fn update_submodules(
    path: String,
    submodule_path: Option<String>,
    init: bool,
    recursive: bool,
    state: State<'_, WatcherState>,
) -> Result<String> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        let output = git_core::update_submodules(r.root(), submodule_path, init, recursive)?;
        Ok((r.root().to_path_buf(), output))
    })
    .await
}

#[tauri::command]
pub async fn head_label(path: String) -> Result<String> {
    blocking(move || repo(&path)?.head_label()).await
}

/// GIT-94: the activity log is an in-memory ring buffer, not a repo mutation —
/// no `WatcherState` baseline is taken. Both params stay flat camelCase on the
/// wire (`repoPath`, `limit`) and the core clamps `limit` to 200 entries.
#[tauri::command]
pub async fn get_command_log(
    repo_path: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<GitCommandLogEntry>> {
    blocking(move || git_core::get_command_log(repo_path, limit)).await
}

/// GIT-94: clear the in-memory log. Like the read above, this never touches a
/// repository and therefore needs no watcher refresh.
#[tauri::command]
pub async fn clear_command_log() -> Result<()> {
    blocking(|| git_core::clear_command_log()).await
}

/// GIT-96: clone a remote repository. It creates a brand-new repository that
/// isn't in `WatcherState` yet, so no baseline refresh is needed here — opening
/// the returned canonical path starts the watcher normally.
#[tauri::command]
pub async fn clone_repository(
    url: String,
    parent_dir: String,
    folder_name: Option<String>,
) -> Result<String> {
    blocking(move || git_core::clone_repository(&url, Path::new(&parent_dir), folder_name)).await
}

/// GIT-96: initialise a new repository. Like cloning, no existing watcher is
/// involved; the UI opens the returned path in a tab after success.
#[tauri::command]
pub async fn init_repository(
    target_dir: String,
    default_branch: Option<String>,
) -> Result<String> {
    blocking(move || git_core::init_repository(Path::new(&target_dir), default_branch)).await
}

// --- GIT-98: commit signing, identity and message guides --------------------

/// GIT-98: effective identity / template / gpgsign settings. Read-only, so it
/// never takes a watcher baseline.
#[tauri::command]
pub async fn get_repo_commit_config(path: String) -> Result<RepoCommitConfig> {
    blocking(move || git_core::get_repo_commit_config(Path::new(&path))).await
}

/// GIT-98: write the repository-local identity. Like other ref/config mutations
/// it refreshes `WatcherState` so the next poll cannot report our own change.
#[tauri::command]
pub async fn set_repo_identity(
    path: String,
    name: String,
    email: String,
    state: State<'_, WatcherState>,
) -> Result<()> {
    blocking_with_clean(&state, move || {
        let root = repo(&path)?.root().to_path_buf();
        git_core::set_repo_identity(&root, &name, &email)?;
        Ok((root, ()))
    })
    .await
}

/// GIT-98: signature verification for one commit. Read-only; the core sets
/// `GIT_TERMINAL_PROMPT=0` so no keyserver prompt can block the webview.
#[tauri::command]
pub async fn get_commit_signature(path: String, oid: String) -> Result<CommitSignature> {
    blocking(move || git_core::get_commit_signature(Path::new(&path), &oid)).await
}

// Ensure GitError is part of the public command surface's error type.
#[allow(dead_code)]
fn _assert_error_is_serializable(e: GitError) -> String {
    serde_json::to_string(&e).unwrap_or_default()
}
