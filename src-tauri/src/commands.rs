//! Thin Tauri command adapters over `git-core`.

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

#[tauri::command]
pub fn check_external_changes(path: String) -> Result<bool> {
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
}

#[tauri::command]
pub fn validate_path(path: String) -> RepoValidation {
    GitRepo::validate(&path)
}

#[tauri::command]
pub fn open_repository(path: String) -> Result<RepoSnapshot> {
    repo(&path)?.snapshot()
}

#[tauri::command]
pub fn get_snapshot(path: String) -> Result<RepoSnapshot> {
    repo(&path)?.snapshot()
}

#[tauri::command]
pub fn get_commit_diff(path: String, hash: String) -> Result<Vec<FileDiff>> {
    repo(&path)?.commit_diff(&hash)
}

#[tauri::command]
pub fn get_working_diff(path: String, staged: bool) -> Result<Vec<FileDiff>> {
    repo(&path)?.working_diff(staged)
}

#[tauri::command]
pub fn checkout_branch(path: String, name: String) -> Result<RepoSnapshot> {
    let r = repo(&path)?;
    r.checkout_branch(&name)?;
    r.snapshot()
}

#[tauri::command]
pub fn create_branch(path: String, opts: BranchOptions) -> Result<RepoSnapshot> {
    let r = repo(&path)?;
    r.create_branch(&opts)?;
    r.snapshot()
}

#[tauri::command]
pub fn delete_branch(
    path: String,
    name: String,
    force: bool,
    delete_remote: bool,
) -> Result<RepoSnapshot> {
    let r = repo(&path)?;
    r.delete_branch(&name, force, delete_remote)?;
    r.snapshot()
}

#[tauri::command]
pub fn stage_files(path: String, paths: Vec<String>) -> Result<RepoSnapshot> {
    let r = repo(&path)?;
    r.stage_files(&paths)?;
    r.snapshot()
}

#[tauri::command]
pub fn unstage_files(path: String, paths: Vec<String>) -> Result<RepoSnapshot> {
    let r = repo(&path)?;
    r.unstage_files(&paths)?;
    r.snapshot()
}

#[tauri::command]
pub fn stage_all(path: String) -> Result<RepoSnapshot> {
    let r = repo(&path)?;
    r.stage_all()?;
    r.snapshot()
}

#[tauri::command]
pub fn unstage_all(path: String) -> Result<RepoSnapshot> {
    let r = repo(&path)?;
    r.unstage_all()?;
    r.snapshot()
}

#[tauri::command]
pub fn commit(path: String, opts: CommitOptions) -> Result<RepoSnapshot> {
    let r = repo(&path)?;
    r.commit(&opts)?;
    r.snapshot()
}

#[tauri::command]
pub fn head_label(path: String) -> Result<String> {
    repo(&path)?.head_label()
}

// Ensure GitError is part of the public command surface's error type.
#[allow(dead_code)]
fn _assert_error_is_serializable(e: GitError) -> String {
    serde_json::to_string(&e).unwrap_or_default()
}
