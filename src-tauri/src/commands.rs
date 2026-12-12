//! Thin Tauri command adapters over `git-core`.
//!
//! Every command here does blocking filesystem / `git` subprocess work, so its
//! body is executed on the async runtime's blocking pool rather than on the
//! IPC event loop (GIT-30). Command names and argument order are unchanged so
//! the TypeScript UI keeps working as-is.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use git_core::{
    BranchOptions, CommitOptions, FileDiff, GitError, GitErrorKind, GitRepo, RepoSnapshot,
    RepoValidation, RepoWatcher, Result,
};

fn repo(path: &str) -> Result<GitRepo> {
    GitRepo::open(path)
}

/// One poll-based watcher per repository, kept in Tauri state so the UI can
/// cheaply ask whether an external `git` process changed the repository (GIT-9).
fn watchers() -> &'static Mutex<HashMap<String, RepoWatcher>> {
    static WATCHERS: OnceLock<Mutex<HashMap<String, RepoWatcher>>> = OnceLock::new();
    WATCHERS.get_or_init(|| Mutex::new(HashMap::new()))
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

#[tauri::command]
pub async fn check_external_changes(path: String) -> Result<bool> {
    blocking(move || {
        let r = repo(&path)?;
        let key = r.root().to_string_lossy().to_string();
        let mut map = watchers().lock().map_err(|_| {
            GitError::new(
                GitErrorKind::Other,
                "Repository watcher state is unavailable. Try reopening the repository.",
            )
        })?;
        let watcher = map
            .entry(key)
            .or_insert_with(|| RepoWatcher::new(r.root().to_path_buf()));
        let changed = watcher.changed()?;
        if changed {
            watcher.mark_clean()?;
        }
        Ok(changed)
    })
    .await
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
pub async fn open_repository(path: String) -> Result<RepoSnapshot> {
    blocking(move || repo(&path)?.snapshot()).await
}

#[tauri::command]
pub async fn get_snapshot(path: String) -> Result<RepoSnapshot> {
    blocking(move || repo(&path)?.snapshot()).await
}

#[tauri::command]
pub async fn get_commit_diff(path: String, hash: String) -> Result<Vec<FileDiff>> {
    blocking(move || repo(&path)?.commit_diff(&hash)).await
}

#[tauri::command]
pub async fn get_working_diff(path: String, staged: bool) -> Result<Vec<FileDiff>> {
    blocking(move || repo(&path)?.working_diff(staged)).await
}

#[tauri::command]
pub async fn checkout_branch(path: String, name: String) -> Result<RepoSnapshot> {
    blocking(move || {
        let r = repo(&path)?;
        r.checkout_branch(&name)?;
        r.snapshot()
    })
    .await
}

#[tauri::command]
pub async fn create_branch(path: String, opts: BranchOptions) -> Result<RepoSnapshot> {
    blocking(move || {
        let r = repo(&path)?;
        r.create_branch(&opts)?;
        r.snapshot()
    })
    .await
}

#[tauri::command]
pub async fn delete_branch(
    path: String,
    name: String,
    force: bool,
    delete_remote: bool,
) -> Result<RepoSnapshot> {
    blocking(move || {
        let r = repo(&path)?;
        r.delete_branch(&name, force, delete_remote)?;
        r.snapshot()
    })
    .await
}

#[tauri::command]
pub async fn stage_files(path: String, paths: Vec<String>) -> Result<RepoSnapshot> {
    blocking(move || {
        let r = repo(&path)?;
        r.stage_files(&paths)?;
        r.snapshot()
    })
    .await
}

#[tauri::command]
pub async fn unstage_files(path: String, paths: Vec<String>) -> Result<RepoSnapshot> {
    blocking(move || {
        let r = repo(&path)?;
        r.unstage_files(&paths)?;
        r.snapshot()
    })
    .await
}

#[tauri::command]
pub async fn stage_all(path: String) -> Result<RepoSnapshot> {
    blocking(move || {
        let r = repo(&path)?;
        r.stage_all()?;
        r.snapshot()
    })
    .await
}

#[tauri::command]
pub async fn unstage_all(path: String) -> Result<RepoSnapshot> {
    blocking(move || {
        let r = repo(&path)?;
        r.unstage_all()?;
        r.snapshot()
    })
    .await
}

#[tauri::command]
pub async fn commit(path: String, opts: CommitOptions) -> Result<RepoSnapshot> {
    blocking(move || {
        let r = repo(&path)?;
        r.commit(&opts)?;
        r.snapshot()
    })
    .await
}

#[tauri::command]
pub async fn head_label(path: String) -> Result<String> {
    blocking(move || repo(&path)?.head_label()).await
}

// Ensure GitError is part of the public command surface's error type.
#[allow(dead_code)]
fn _assert_error_is_serializable(e: GitError) -> String {
    serde_json::to_string(&e).unwrap_or_default()
}
