//! Thin Tauri command adapters over `git-core`.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use tauri::State;

use git_core::{
    BranchOptions, CommitOptions, FileDiff, GitError, GitRepo, RepoSnapshot, RepoValidation,
    RepoWatcher, Result,
};

fn repo(path: &str) -> Result<GitRepo> {
    GitRepo::open(path)
}

/// At most this many watchers are kept alive; entries are evicted by age and
/// then least-recently-used so a long session cannot grow the map without
/// bound.
const MAX_WATCHERS: usize = 32;
const WATCHER_TTL: Duration = Duration::from_secs(15 * 60);

struct WatcherEntry {
    watcher: RepoWatcher,
    last_used: Instant,
}

/// One poll-based watcher per repository, held in Tauri-managed state so the
/// UI can cheaply ask whether an external `git` process changed the repository
/// (GIT-9). The lock is held only for short bookkeeping: fingerprinting spawns
/// `git` and is always done before taking it.
pub struct WatcherState {
    entries: Mutex<HashMap<PathBuf, WatcherEntry>>,
}

impl WatcherState {
    pub fn new() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
        }
    }

    /// Recover from a poisoned lock instead of failing every future poll.
    fn entries(&self) -> MutexGuard<'_, HashMap<PathBuf, WatcherEntry>> {
        self.entries.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn entry<'a>(
        entries: &'a mut HashMap<PathBuf, WatcherEntry>,
        key: &Path,
        now: Instant,
    ) -> &'a mut WatcherEntry {
        entries.retain(|_, e| now.saturating_duration_since(e.last_used) <= WATCHER_TTL);
        if !entries.contains_key(key) {
            if entries.len() >= MAX_WATCHERS {
                let oldest = entries
                    .iter()
                    .min_by_key(|(_, e)| e.last_used)
                    .map(|(k, _)| k.clone());
                if let Some(oldest) = oldest {
                    entries.remove(&oldest);
                }
            }
            entries.insert(
                key.to_path_buf(),
                WatcherEntry {
                    watcher: RepoWatcher::new(key),
                    last_used: now,
                },
            );
        }
        let entry = entries.get_mut(key).expect("entry was just inserted");
        entry.last_used = now;
        entry
    }

    /// Compare `current` against the stored baseline and advance it in a
    /// single lock acquisition. `current` must have been computed before
    /// locking so no blocking `git` I/O happens while the map is held.
    fn observe(&self, key: &Path, current: String) -> bool {
        let mut entries = self.entries();
        Self::entry(&mut entries, key, Instant::now())
            .watcher
            .observe(current)
    }
}

/// Establish or refresh a watcher baseline after loading or mutating a repo,
/// so the next poll does not mistake our own work for an external change.
/// Best effort: watcher bookkeeping must never fail a successful command.
fn mark_clean(state: &WatcherState, root: &Path) {
    if let Ok(current) = RepoWatcher::new(root).fingerprint() {
        state.observe(root, current);
    }
}

#[tauri::command]
pub fn check_external_changes(path: String, state: State<'_, WatcherState>) -> Result<bool> {
    let r = repo(&path)?;
    let root = r.root();
    // Fingerprint once, outside the state lock: `rev-parse` is blocking I/O.
    let current = RepoWatcher::new(root).fingerprint()?;
    Ok(state.observe(root, current))
}

#[tauri::command]
pub fn validate_path(path: String) -> RepoValidation {
    GitRepo::validate(&path)
}

#[tauri::command]
pub fn open_repository(path: String, state: State<'_, WatcherState>) -> Result<RepoSnapshot> {
    let r = repo(&path)?;
    let snap = r.snapshot()?;
    mark_clean(&state, r.root());
    Ok(snap)
}

#[tauri::command]
pub fn get_snapshot(path: String, state: State<'_, WatcherState>) -> Result<RepoSnapshot> {
    let r = repo(&path)?;
    let snap = r.snapshot()?;
    mark_clean(&state, r.root());
    Ok(snap)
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
pub fn checkout_branch(
    path: String,
    name: String,
    state: State<'_, WatcherState>,
) -> Result<RepoSnapshot> {
    let r = repo(&path)?;
    r.checkout_branch(&name)?;
    let snap = r.snapshot()?;
    mark_clean(&state, r.root());
    Ok(snap)
}

#[tauri::command]
pub fn create_branch(
    path: String,
    opts: BranchOptions,
    state: State<'_, WatcherState>,
) -> Result<RepoSnapshot> {
    let r = repo(&path)?;
    r.create_branch(&opts)?;
    let snap = r.snapshot()?;
    mark_clean(&state, r.root());
    Ok(snap)
}

#[tauri::command]
pub fn delete_branch(
    path: String,
    name: String,
    force: bool,
    delete_remote: bool,
    state: State<'_, WatcherState>,
) -> Result<RepoSnapshot> {
    let r = repo(&path)?;
    r.delete_branch(&name, force, delete_remote)?;
    let snap = r.snapshot()?;
    mark_clean(&state, r.root());
    Ok(snap)
}

#[tauri::command]
pub fn stage_files(
    path: String,
    paths: Vec<String>,
    state: State<'_, WatcherState>,
) -> Result<RepoSnapshot> {
    let r = repo(&path)?;
    r.stage_files(&paths)?;
    let snap = r.snapshot()?;
    mark_clean(&state, r.root());
    Ok(snap)
}

#[tauri::command]
pub fn unstage_files(
    path: String,
    paths: Vec<String>,
    state: State<'_, WatcherState>,
) -> Result<RepoSnapshot> {
    let r = repo(&path)?;
    r.unstage_files(&paths)?;
    let snap = r.snapshot()?;
    mark_clean(&state, r.root());
    Ok(snap)
}

#[tauri::command]
pub fn stage_all(path: String, state: State<'_, WatcherState>) -> Result<RepoSnapshot> {
    let r = repo(&path)?;
    r.stage_all()?;
    let snap = r.snapshot()?;
    mark_clean(&state, r.root());
    Ok(snap)
}

#[tauri::command]
pub fn unstage_all(path: String, state: State<'_, WatcherState>) -> Result<RepoSnapshot> {
    let r = repo(&path)?;
    r.unstage_all()?;
    let snap = r.snapshot()?;
    mark_clean(&state, r.root());
    Ok(snap)
}

#[tauri::command]
pub fn commit(
    path: String,
    opts: CommitOptions,
    state: State<'_, WatcherState>,
) -> Result<RepoSnapshot> {
    let r = repo(&path)?;
    r.commit(&opts)?;
    let snap = r.snapshot()?;
    mark_clean(&state, r.root());
    Ok(snap)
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
