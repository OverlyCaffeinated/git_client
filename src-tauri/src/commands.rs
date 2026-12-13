//! Thin Tauri command adapters over `git-core`.
//!
//! Every command here does blocking filesystem / `git` subprocess work, so its
//! body is executed on the async runtime's blocking pool rather than on the
//! IPC event loop (GIT-30). Command names and argument order are unchanged so
//! the TypeScript UI keeps working as-is.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use tauri::State;

use git_core::{
    BranchOptions, CommitOptions, FileDiff, GitError, GitErrorKind, GitRepo, RepoSnapshot,
    RepoValidation, RepoWatcher, Result,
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
/// `git` and is always done on the blocking pool before taking it.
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

#[tauri::command]
pub async fn check_external_changes(
    path: String,
    state: State<'_, WatcherState>,
) -> Result<bool> {
    let (root, current) = blocking(move || {
        let r = repo(&path)?;
        let root = r.root().to_path_buf();
        // Fingerprint once on the blocking pool, outside the state lock.
        let current = RepoWatcher::new(&root).fingerprint()?;
        Ok((root, current))
    })
    .await?;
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
    state: State<'_, WatcherState>,
) -> Result<RepoSnapshot> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        let snap = r.snapshot()?;
        Ok((r.root().to_path_buf(), snap))
    })
    .await
}

#[tauri::command]
pub async fn get_snapshot(
    path: String,
    state: State<'_, WatcherState>,
) -> Result<RepoSnapshot> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        let snap = r.snapshot()?;
        Ok((r.root().to_path_buf(), snap))
    })
    .await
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
pub async fn checkout_branch(
    path: String,
    name: String,
    state: State<'_, WatcherState>,
) -> Result<RepoSnapshot> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.checkout_branch(&name)?;
        let snap = r.snapshot()?;
        Ok((r.root().to_path_buf(), snap))
    })
    .await
}

#[tauri::command]
pub async fn create_branch(
    path: String,
    opts: BranchOptions,
    state: State<'_, WatcherState>,
) -> Result<RepoSnapshot> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.create_branch(&opts)?;
        let snap = r.snapshot()?;
        Ok((r.root().to_path_buf(), snap))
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
) -> Result<RepoSnapshot> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.delete_branch(&name, force, delete_remote)?;
        let snap = r.snapshot()?;
        Ok((r.root().to_path_buf(), snap))
    })
    .await
}

#[tauri::command]
pub async fn stage_files(
    path: String,
    paths: Vec<String>,
    state: State<'_, WatcherState>,
) -> Result<RepoSnapshot> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.stage_files(&paths)?;
        let snap = r.snapshot()?;
        Ok((r.root().to_path_buf(), snap))
    })
    .await
}

#[tauri::command]
pub async fn unstage_files(
    path: String,
    paths: Vec<String>,
    state: State<'_, WatcherState>,
) -> Result<RepoSnapshot> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.unstage_files(&paths)?;
        let snap = r.snapshot()?;
        Ok((r.root().to_path_buf(), snap))
    })
    .await
}

#[tauri::command]
pub async fn stage_all(path: String, state: State<'_, WatcherState>) -> Result<RepoSnapshot> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.stage_all()?;
        let snap = r.snapshot()?;
        Ok((r.root().to_path_buf(), snap))
    })
    .await
}

#[tauri::command]
pub async fn unstage_all(path: String, state: State<'_, WatcherState>) -> Result<RepoSnapshot> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.unstage_all()?;
        let snap = r.snapshot()?;
        Ok((r.root().to_path_buf(), snap))
    })
    .await
}

#[tauri::command]
pub async fn commit(
    path: String,
    opts: CommitOptions,
    state: State<'_, WatcherState>,
) -> Result<RepoSnapshot> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.commit(&opts)?;
        let snap = r.snapshot()?;
        Ok((r.root().to_path_buf(), snap))
    })
    .await
}

/// Remote sync commands (GIT-50). All three run off the event loop through
/// `blocking_with_clean` so a slow remote never freezes the UI and the watcher
/// baseline is refreshed from the resulting repository state.

#[tauri::command]
pub async fn fetch_remote(path: String, state: State<'_, WatcherState>) -> Result<RepoSnapshot> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.fetch()?;
        let snap = r.snapshot()?;
        Ok((r.root().to_path_buf(), snap))
    })
    .await
}

#[tauri::command]
pub async fn pull_remote(path: String, state: State<'_, WatcherState>) -> Result<RepoSnapshot> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.pull()?;
        let snap = r.snapshot()?;
        Ok((r.root().to_path_buf(), snap))
    })
    .await
}

#[tauri::command]
pub async fn push_remote(path: String, state: State<'_, WatcherState>) -> Result<RepoSnapshot> {
    blocking_with_clean(&state, move || {
        let r = repo(&path)?;
        r.push()?;
        let snap = r.snapshot()?;
        Ok((r.root().to_path_buf(), snap))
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
