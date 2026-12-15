//! Poll-based external-change detection (GIT-9).
//!
//! A fingerprint is a cheap hash of the metadata that Git itself updates when
//! refs, the index or HEAD change. No watcher library or native file-event API
//! is needed: the Tauri/UI layer can poll `changed()` on its existing refresh
//! timer. The git directory is resolved via `git rev-parse`, so linked
//! worktrees (where `.git` is a *file*) work as well as ordinary repositories.
//!
//! This module also owns [`WatcherState`], the process-wide registry of
//! watchers keyed by repository root (GIT-53). It lives in `git-core` so the
//! Tauri desktop shell and the `git-rpc` host share exactly the same lifecycle,
//! LRU/TTL eviction and poison recovery.

use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::fs;
use std::hash::{Hash, Hasher};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant, UNIX_EPOCH};

use crate::error::Result;
use crate::util::run_git_text;

/// Git directories and canonical work-tree root resolved on the first
/// fingerprint for a repository path. A linked worktree has a *private* git dir
/// (`HEAD`, `index`, active ref) and a *shared* common dir (`packed-refs`,
/// `refs/`), so both are retained. The root is cached alongside them so a
/// steady-state `check_external_changes` poll never re-runs `GitRepo::open`'s
/// two `git rev-parse` subprocesses just to learn which watcher key to observe.
#[derive(Clone)]
struct ResolvedDirs {
    git_dir: PathBuf,
    common_dir: PathBuf,
    root: PathBuf,
}

/// Process-wide resolution cache. Hosts construct a fresh `RepoWatcher` for
/// every poll (`check_external_changes` in both hosts), so an instance field
/// alone would still pay for two `git rev-parse` subprocesses each time. Keying
/// the cache by the repository path removes those calls from the steady-state
/// poll while keeping [`RepoWatcher::new`] cheap and unchanged.
static GIT_DIR_CACHE: OnceLock<Mutex<HashMap<PathBuf, ResolvedDirs>>> = OnceLock::new();

/// Upper bound on cached repository paths; evicting everything once exceeded
/// only costs a re-resolution on the next poll and keeps long sessions bounded.
const MAX_RESOLVED_DIRS: usize = 128;

fn git_dir_cache() -> &'static Mutex<HashMap<PathBuf, ResolvedDirs>> {
    GIT_DIR_CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Resolve (and cache) the private and common git dirs for `path`. A cached
/// entry is reused until its `HEAD` vanishes (the repo was moved or removed),
/// at which point the dirs are resolved from git again.
fn resolve_dirs(path: &Path) -> Result<ResolvedDirs> {
    {
        let cache = git_dir_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(dirs) = cache.get(path) {
            if dirs.git_dir.join("HEAD").symlink_metadata().is_ok() {
                return Ok(dirs.clone());
            }
        }
    }

    // Cache miss: this is the only point that pays for subprocess-based
    // resolution. `GitRepo::open` supplies the canonical work-tree root; the
    // git dirs come from `git rev-parse` so linked worktrees resolve correctly.
    let root = crate::GitRepo::open(path)?.root().to_path_buf();
    let git_dir_text = run_git_text(path, ["rev-parse", "--absolute-git-dir"])?;
    let git_dir = PathBuf::from(git_dir_text);
    let common_dir_text = run_git_text(path, ["rev-parse", "--git-common-dir"])?;
    let common_dir = resolve_git_path(path, &common_dir_text);
    let dirs = ResolvedDirs {
        git_dir,
        common_dir,
        root,
    };
    let mut cache = git_dir_cache().lock().unwrap_or_else(|e| e.into_inner());
    if cache.len() >= MAX_RESOLVED_DIRS {
        cache.clear();
    }
    cache.insert(path.to_path_buf(), dirs.clone());
    Ok(dirs)
}

/// Poll-based detector for changes made by external tools (CLI, other apps).
pub struct RepoWatcher {
    /// Work tree (or any path inside it) being watched.
    pub path: PathBuf,
    /// Fingerprint recorded by the last successful `mark_clean()`.
    last_fingerprint: Option<String>,
}

impl RepoWatcher {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self {
            path: path.into(),
            last_fingerprint: None,
        }
    }

    /// Bounded, subprocess-free hash of the state Git itself updates:
    /// `HEAD` (metadata + content), `index`/`packed-refs` metadata, the exact
    /// loose ref file `HEAD` points at (metadata + content), and the mtimes of
    /// the top-level `refs/` directories (plus a small bounded subdirectory
    /// walk). The git dirs are cached after the first call, so steady-state
    /// polls never spawn `git rev-parse` and never recursively `fs::read`
    /// thousands of loose refs.
    ///
    /// Linked worktrees are covered by hashing both the private git dir and the
    /// shared common dir: commits/amends hit the active branch ref while
    /// branches created elsewhere hit the common `refs/` directory mtimes.
    pub fn fingerprint(&self) -> Result<String> {
        Ok(fingerprint_from(&resolve_dirs(&self.path)?))
    }

    /// Baseline recorded by the last successful `mark_clean()`, if any.
    pub fn baseline(&self) -> Option<&str> {
        self.last_fingerprint.as_deref()
    }

    /// Compare an already-computed fingerprint with the stored baseline and
    /// advance the baseline in the same step. Callers that own the watcher
    /// across blocking filesystem work can compute the fingerprint themselves
    /// (outside any lock) and use this to avoid a `changed()`/`mark_clean()`
    /// double computation and the race window between them.
    pub fn observe(&mut self, fingerprint: String) -> bool {
        let changed = self.baseline() != Some(fingerprint.as_str());
        self.last_fingerprint = Some(fingerprint);
        changed
    }

    /// True when the repository fingerprint differs from the recorded
    /// baseline. With no baseline yet this returns `true`, prompting the
    /// caller to establish one with [`RepoWatcher::mark_clean`]. This method
    /// is a pure query: it does *not* advance the baseline itself.
    pub fn changed(&mut self) -> Result<bool> {
        let current = self.fingerprint()?;
        Ok(match &self.last_fingerprint {
            Some(last) => last != &current,
            None => true,
        })
    }

    /// Record the current state as the baseline for later `changed()` polls.
    pub fn mark_clean(&mut self) -> Result<()> {
        self.last_fingerprint = Some(self.fingerprint()?);
        Ok(())
    }
}

/// Resolve a repository's canonical root and its current fingerprint together.
///
/// Both hosts call this from `check_external_changes` instead of opening the
/// repo first: the root and git dirs are cached after the first call for a path,
/// so steady-state polls spawn **no** `git rev-parse` subprocesses. Resolution
/// (via `GitRepo::open`) only happens on a cache miss or after the repository's
/// `HEAD` disappears (it was moved or removed).
pub fn root_and_fingerprint(path: &Path) -> Result<(PathBuf, String)> {
    let dirs = resolve_dirs(path)?;
    let root = dirs.root.clone();
    Ok((root, fingerprint_from(&dirs)))
}

/// Hash the git state covered by a fingerprint, given already-resolved dirs.
fn fingerprint_from(dirs: &ResolvedDirs) -> String {
    let ResolvedDirs {
        git_dir,
        common_dir,
        ..
    } = dirs;

    let mut hasher = DefaultHasher::new();
    // Keep watches on distinct git dirs (including separate worktrees)
    // from sharing a fingerprint purely by coincidence of metadata.
    git_dir.to_string_lossy().hash(&mut hasher);

    let head = git_dir.join("HEAD");
    hash_file(&mut hasher, &head, true);
    hash_file(&mut hasher, &git_dir.join("index"), false);
    hash_file(&mut hasher, &common_dir.join("packed-refs"), false);
    // An external CLI operation can pause with a clean index (e.g. an
    // interactive rebase stopped on `edit`). Hash the private operation state
    // so the next poll notices it instead of reporting "no changes" (GIT-76).
    for state in [
        "MERGE_HEAD",
        "rebase-merge",
        "rebase-apply",
        "CHERRY_PICK_HEAD",
        "REVERT_HEAD",
    ] {
        hash_file(&mut hasher, &git_dir.join(state), false);
    }

    // A commit/amend rewrites only the tiny loose ref file that HEAD names,
    // leaving directory mtimes untouched — hash that file's contents too.
    if let Some(branch_ref) = symbolic_ref(&head) {
        branch_ref.to_string_lossy().hash(&mut hasher);
        hash_file(&mut hasher, &git_dir.join(&branch_ref), true);
        if !same_dir(&git_dir, &common_dir) {
            hash_file(&mut hasher, &common_dir.join(&branch_ref), true);
        }
    }

    hash_ref_dirs(&mut hasher, &git_dir);

    // For an ordinary repository the common dir *is* the git dir (git
    // reports it as a relative `.git`), so avoid hashing it twice.
    if !same_dir(&git_dir, &common_dir) {
        "shared-common-dir".hash(&mut hasher);
        common_dir.to_string_lossy().hash(&mut hasher);
        hash_ref_dirs(&mut hasher, &common_dir);
    }

    format!("{:016x}", hasher.finish())
}

/// At most this many watchers are kept alive; entries are evicted by age and
/// then least-recently-used so a long session cannot grow the map without
/// bound.
pub const MAX_WATCHERS: usize = 32;

/// A watcher that has not been polled for this long is discarded on the next
/// access, regardless of how many slots remain.
pub const WATCHER_TTL: Duration = Duration::from_secs(15 * 60);

struct WatcherEntry {
    watcher: RepoWatcher,
    last_used: Instant,
}

/// One poll-based watcher per repository, shared by every host (Tauri desktop
/// and `git-rpc`) so the UI can cheaply ask whether an external `git` process
/// changed the repository (GIT-9/GIT-53). The lock is held only for short
/// bookkeeping: fingerprinting spawns `git` and is always done before taking it
/// by the caller, which passes the already-computed value to [`Self::observe`].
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
    pub fn observe(&self, key: &Path, current: String) -> bool {
        self.observe_at(key, current, Instant::now())
    }

    /// Same as [`Self::observe`], with an explicit clock for deterministic tests.
    fn observe_at(&self, key: &Path, current: String, now: Instant) -> bool {
        let mut entries = self.entries();
        Self::entry(&mut entries, key, now).watcher.observe(current)
    }
}

impl Default for WatcherState {
    fn default() -> Self {
        Self::new()
    }
}

/// `git rev-parse --git-common-dir` reports a path relative to the repository
/// (typically `.git`) for a normal repo, but an absolute path in a linked
/// worktree. Resolve the relative form against the repo path so both can be
/// compared with `--absolute-git-dir` and used for filesystem access.
fn resolve_git_path(repo: &Path, raw: &str) -> PathBuf {
    let path = PathBuf::from(raw);
    if path.is_absolute() {
        path
    } else {
        repo.join(path)
    }
}

fn same_dir(a: &Path, b: &Path) -> bool {
    match (fs::canonicalize(a), fs::canonicalize(b)) {
        (Ok(a), Ok(b)) => a == b,
        _ => a == b,
    }
}

/// Cap for files whose *contents* are hashed. Refs and HEAD are tiny; a
/// corrupt or malicious target must never make us read an unbounded file.
const MAX_HASHED_FILE_BYTES: u64 = 4096;

/// Hash a single file's existence, size, modification time and optionally its
/// contents. Missing/unreadable files hash a stable sentinel instead of
/// failing: an unborn repository simply has no `index` or `packed-refs` yet.
/// Contents are read only for a real regular file (never a symlink/FIFO) and
/// only within [`MAX_HASHED_FILE_BYTES`], so a hostile ref target cannot make
/// us follow a link or stream an arbitrarily large file.
fn hash_file(hasher: &mut DefaultHasher, path: &Path, include_contents: bool) {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            let is_file = meta.is_file();
            is_file.hash(hasher);
            hash_metadata(hasher, &meta);
            if include_contents {
                if is_file && meta.len() <= MAX_HASHED_FILE_BYTES {
                    if let Ok(bytes) = fs::read(path) {
                        bytes.hash(hasher);
                    } else {
                        (-1i64).hash(hasher);
                    }
                } else {
                    (-1i64).hash(hasher);
                }
            }
        }
        Err(_) => (-1i64).hash(hasher),
    }
}

fn hash_metadata(hasher: &mut DefaultHasher, meta: &fs::Metadata) {
    meta.len().hash(hasher);
    match meta.modified() {
        Ok(time) => match time.duration_since(UNIX_EPOCH) {
            Ok(age) => {
                age.as_secs().hash(hasher);
                age.subsec_nanos().hash(hasher);
            }
            Err(_) => (-1i64).hash(hasher),
        },
        Err(_) => (-1i64).hash(hasher),
    }
}

/// Return the ref path (`refs/heads/main`) a symbolic HEAD points at. Refuse
/// anything that could escape the git dir: Windows separators/prefixes,
/// absolute/rooted paths and `..` components. A valid ref is exactly a
/// slash-separated list of normal components starting with `refs/`.
fn symbolic_ref(head: &Path) -> Option<PathBuf> {
    let bytes = fs::read(head).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    let value = text.strip_prefix("ref:")?.trim();
    if value.is_empty()
        || value.contains('\n')
        || value.contains('\r')
        || value.contains('\\')
        || !value.starts_with("refs/")
        || !Path::new(value)
            .components()
            .all(|component| matches!(component, std::path::Component::Normal(_)))
    {
        return None;
    }
    Some(PathBuf::from(value))
}

/// At most this many entries are stat-ed in the optional `refs/` walk. Large
/// repositories can hold thousands of loose refs; their directory mtimes (and
/// the active branch ref above) already cover the mutations we must detect.
const REF_SCAN_BUDGET: usize = 256;

/// Hash the cheap, fixed set of ref directory mtimes and then a bounded walk
/// of nested ref directories. Unlike the old recursive scan this never calls
/// `fs::read` on loose ref files, so the cost does not grow with ref count.
fn hash_ref_dirs(hasher: &mut DefaultHasher, git_dir: &Path) {
    for relative in ["refs", "refs/heads", "refs/remotes", "refs/tags"] {
        hash_file(hasher, &git_dir.join(relative), false);
    }

    // `git fetch` writes `refs/remotes/<remote>/*`, which only bumps the mtime
    // of the `<remote>` subdirectory. Hash those explicitly *before* the shared
    // budget: with >=256 loose local branches a sorted DFS of `refs/` would
    // spend its whole budget inside `refs/heads` and never reach `remotes`.
    let remotes = git_dir.join("refs").join("remotes");
    if let Ok(entries) = fs::read_dir(&remotes) {
        let mut remote_dirs: Vec<PathBuf> = entries
            .filter_map(|entry| entry.ok().map(|entry| entry.path()))
            .filter(|path| fs::symlink_metadata(path).map(|meta| meta.is_dir()).unwrap_or(false))
            .collect();
        remote_dirs.sort();
        for path in remote_dirs {
            let relative = path.strip_prefix(git_dir).unwrap_or(&path);
            relative.to_string_lossy().hash(hasher);
            match fs::symlink_metadata(&path) {
                Ok(meta) => hash_metadata(hasher, &meta),
                Err(_) => (-1i64).hash(hasher),
            }
        }
    }

    let mut budget = REF_SCAN_BUDGET;
    hash_ref_tree_bounded(hasher, git_dir, &git_dir.join("refs"), &mut budget);
}

/// Deterministic (sorted) walk bounded by `budget`; directories are followed
/// only while budget remains and files contribute metadata but never contents.
fn hash_ref_tree_bounded(
    hasher: &mut DefaultHasher,
    git_dir: &Path,
    dir: &Path,
    budget: &mut usize,
) {
    if *budget == 0 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut paths: Vec<PathBuf> = entries
        .filter_map(|entry| entry.ok().map(|e| e.path()))
        .collect();
    paths.sort();

    for path in paths {
        if *budget == 0 {
            return;
        }
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        let relative = path.strip_prefix(git_dir).unwrap_or(&path);
        relative.to_string_lossy().hash(hasher);
        hash_metadata(hasher, &meta);
        *budget -= 1;
        if meta.is_dir() {
            hash_ref_tree_bounded(hasher, git_dir, &path, budget);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;

    static NEXT_ID: AtomicU64 = AtomicU64::new(0);

    fn temp_dir(label: &str) -> PathBuf {
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let path = std::env::temp_dir().join(format!(
            "git-core-watcher-{}-{}-{}-{}",
            label,
            std::process::id(),
            id,
            nanos
        ));
        if path.exists() {
            fs::remove_dir_all(&path).ok();
        }
        fs::create_dir_all(&path).expect("create temp dir");
        path
    }

    fn git(repo: &Path, args: &[&str]) -> String {
        let output = Command::new("git")
            .current_dir(repo)
            .args(args)
            .env("GIT_AUTHOR_NAME", "Test User")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test User")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .output()
            .expect("run git");
        assert!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    fn commit(repo: &Path, file: &str, content: &str) {
        fs::write(repo.join(file), content).expect("write file");
        git(repo, &["add", "--", file]);
        git(repo, &["commit", "-q", "-m", "commit"]);
    }

    #[test]
    fn fingerprint_is_stable_and_detects_external_commits() {
        let path = temp_dir("normal");
        git(&path, &["init", "-q", "-b", "main"]);
        commit(&path, "a.txt", "a\n");

        let mut watcher = RepoWatcher::new(path.clone());
        let first = watcher.fingerprint().expect("fingerprint");
        assert_eq!(watcher.fingerprint().expect("fingerprint again"), first);
        assert!(watcher.changed().expect("no baseline yet"));

        watcher.mark_clean().expect("mark clean");
        assert!(!watcher.changed().expect("unchanged"));

        // Simulate an external tool: write + commit directly via the CLI.
        commit(&path, "b.txt", "b\n");
        assert!(watcher.changed().expect("external commit detected"));
        watcher.mark_clean().expect("mark clean again");
        assert!(!watcher.changed().expect("unchanged again"));

        fs::remove_dir_all(&path).ok();
    }

    #[test]
    fn fingerprint_detects_operation_state_files() {
        let path = temp_dir("operation-state");
        git(&path, &["init", "-q", "-b", "main"]);
        commit(&path, "a.txt", "a\n");

        let watcher = RepoWatcher::new(path.clone());
        let first = watcher.fingerprint().expect("fingerprint");
        for state in [
            "MERGE_HEAD",
            "CHERRY_PICK_HEAD",
            "REVERT_HEAD",
            "rebase-merge",
            "rebase-apply",
        ] {
            let marker = path.join(".git").join(state);
            if state.starts_with("rebase-") {
                fs::create_dir_all(&marker).expect("create state dir");
            } else {
                fs::write(&marker, b"abc\n").expect("write state file");
            }
            assert_ne!(
                watcher.fingerprint().expect("changed fingerprint"),
                first,
                "external state {state} must change the fingerprint"
            );
            if marker.is_dir() {
                fs::remove_dir_all(&marker).ok();
            } else {
                fs::remove_file(&marker).ok();
            }
            assert_eq!(
                watcher.fingerprint().expect("restored fingerprint"),
                first,
                "removing {state} must restore the fingerprint"
            );
        }
        fs::remove_dir_all(&path).ok();
    }

    #[test]
    fn fingerprint_caches_resolved_dirs_and_stays_bounded_with_many_refs() {
        let path = temp_dir("fast");
        git(&path, &["init", "-q", "-b", "main"]);
        commit(&path, "a.txt", "a\n");

        // The first fingerprint resolves the git dirs (the only poll that
        // spawns `git rev-parse`) and records them in the process-wide cache.
        let first = RepoWatcher::new(&path)
            .fingerprint()
            .expect("first fingerprint");
        {
            let cache = git_dir_cache().lock().unwrap_or_else(|e| e.into_inner());
            let dirs = cache.get(&path).expect("dirs cached on first fingerprint");
            assert_eq!(
                fs::canonicalize(&dirs.git_dir).expect("canonical git dir"),
                fs::canonicalize(path.join(".git")).expect("canonical .git")
            );
            assert_eq!(
                fs::canonicalize(&dirs.common_dir).expect("canonical common dir"),
                fs::canonicalize(&dirs.git_dir).expect("canonical git dir"),
                "ordinary repo shares its git dir"
            );
            assert_eq!(
                fs::canonicalize(&dirs.root).expect("canonical root"),
                fs::canonicalize(&path).expect("canonical repo path"),
                "canonical work-tree root is cached alongside the git dirs"
            );
        }

        // A brand-new watcher (exactly what a steady-state poll constructs)
        // reuses the cached resolution and gets the identical fingerprint.
        assert_eq!(
            RepoWatcher::new(&path)
                .fingerprint()
                .expect("cached fingerprint"),
            first
        );
        // The helper both hosts use on every poll returns the same cached
        // root/fingerprint without opening the repo again.
        let (root, fingerprint) = root_and_fingerprint(&path).expect("root and fingerprint");
        assert_eq!(
            fs::canonicalize(&root).expect("canonical returned root"),
            fs::canonicalize(&path).expect("canonical repo path")
        );
        assert_eq!(fingerprint, first);

        // Thousands of loose refs must not turn the fingerprint into a full
        // recursive read of `refs/`: hashing stays fast and bounded.
        let refs = path.join(".git").join("refs").join("heads");
        for i in 0..5000 {
            fs::write(
                refs.join(format!("ref-{i:04}")),
                format!("000000000000000000000000000000000000{i:04}\n"),
            )
            .expect("write loose ref");
        }
        let started = Instant::now();
        let with_refs = RepoWatcher::new(&path)
            .fingerprint()
            .expect("fingerprint with many refs");
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_secs(2),
            "bounded fingerprint took {elapsed:?} with 5000 loose refs"
        );
        assert_ne!(with_refs, first, "new loose refs change the ref directory mtime");

        // External commits are still detected on top of the bounded fast path.
        let mut watcher = RepoWatcher::new(path.clone());
        watcher.mark_clean().expect("mark clean");
        commit(&path, "b.txt", "b\n");
        assert!(watcher.changed().expect("external commit detected"));

        // A deleted repository invalidates the cache: the next fingerprint
        // re-resolves from git and fails instead of using stale paths.
        fs::remove_dir_all(path.join(".git")).expect("remove .git");
        assert!(
            RepoWatcher::new(&path).fingerprint().is_err(),
            "stale cached dirs must be re-resolved"
        );
        fs::remove_dir_all(&path).ok();
    }

    #[test]
    fn fingerprint_uses_resolved_git_dir_for_worktrees() {
        let main = temp_dir("main");
        git(&main, &["init", "-q", "-b", "main"]);
        commit(&main, "a.txt", "a\n");
        let worktree = temp_dir("worktree");
        fs::remove_dir_all(&worktree).ok();
        git(
            &main,
            &[
                "worktree",
                "add",
                "-q",
                worktree.to_str().expect("path"),
                "-b",
                "linked",
            ],
        );
        assert!(
            worktree.join(".git").is_file(),
            "worktree .git should be a file"
        );

        let mut watcher = RepoWatcher::new(worktree.clone());
        let before = watcher.fingerprint().expect("worktree fingerprint");
        assert!(!before.is_empty());
        watcher.mark_clean().expect("mark clean");
        assert!(!watcher.changed().expect("no change"));

        commit(&worktree, "linked.txt", "linked\n");
        assert!(watcher.changed().expect("worktree commit detected"));

        git(
            &main,
            &[
                "worktree",
                "remove",
                "--force",
                worktree.to_str().expect("path"),
            ],
        );
        fs::remove_dir_all(&main).ok();
        fs::remove_dir_all(&worktree).ok();
    }

    #[test]
    fn fingerprint_detects_shared_ref_changes_in_linked_worktrees() {
        let main = temp_dir("shared-main");
        git(&main, &["init", "-q", "-b", "main"]);
        commit(&main, "a.txt", "a\n");
        let worktree = temp_dir("shared-worktree");
        fs::remove_dir_all(&worktree).ok();
        git(
            &main,
            &[
                "worktree",
                "add",
                "-q",
                worktree.to_str().expect("path"),
                "-b",
                "linked",
            ],
        );

        let mut watcher = RepoWatcher::new(worktree.clone());
        watcher.mark_clean().expect("mark clean");
        assert!(!watcher.changed().expect("no change"));

        // The fast path keeps BOTH dirs cached: the private worktree git dir
        // plus the shared common dir where the other refs actually live.
        {
            let cache = git_dir_cache().lock().unwrap_or_else(|e| e.into_inner());
            let dirs = cache.get(&worktree).expect("worktree dirs cached");
            assert_ne!(
                fs::canonicalize(&dirs.git_dir).expect("canonical private git dir"),
                fs::canonicalize(&dirs.common_dir).expect("canonical common dir"),
                "worktree git dir is private"
            );
            assert!(dirs.common_dir.join("refs").is_dir());
        }

        // Creating a branch in the main worktree writes refs/ in the shared
        // common git dir, not in the linked worktree's private git dir.
        git(&main, &["branch", "external-branch"]);
        assert!(
            watcher.changed().expect("shared ref change detected"),
            "linked worktree watcher should see refs written via the common dir"
        );

        watcher.mark_clean().expect("mark clean again");
        assert!(!watcher.changed().expect("unchanged again"));

        git(
            &main,
            &[
                "worktree",
                "remove",
                "--force",
                worktree.to_str().expect("path"),
            ],
        );
        fs::remove_dir_all(&main).ok();
        fs::remove_dir_all(&worktree).ok();
    }

    #[test]
    fn fingerprint_detects_fetch_with_many_loose_local_branches() {
        let path = temp_dir("remote-budget");
        git(&path, &["init", "-q", "-b", "main"]);
        commit(&path, "a.txt", "a\n");

        // Exhaust the shared DFS budget entirely inside refs/heads.
        let heads = path.join(".git").join("refs").join("heads");
        for i in 0..(REF_SCAN_BUDGET + 10) {
            fs::write(
                heads.join(format!("local-{i:04}")),
                format!("000000000000000000000000000000000000{i:04}\n"),
            )
            .expect("write loose local ref");
        }

        let mut watcher = RepoWatcher::new(&path);
        watcher.mark_clean().expect("mark clean");
        assert!(!watcher.changed().expect("unchanged"));

        // Simulate `git fetch` writing refs/remotes/origin/main: only the
        // `origin` subdirectory mtime changes, and the general DFS never
        // reaches it because refs/heads consumed the whole budget.
        let origin = path
            .join(".git")
            .join("refs")
            .join("remotes")
            .join("origin");
        fs::create_dir_all(&origin).expect("create remote ref dir");
        fs::write(
            origin.join("main"),
            "1111111111111111111111111111111111111111\n",
        )
        .expect("write remote ref");
        assert!(
            watcher.changed().expect("fetch detected"),
            "fetch must be visible even with >=256 loose local branches"
        );

        fs::remove_dir_all(&path).ok();
    }

    #[test]
    fn symbolic_ref_rejects_escaping_paths() {
        let dir = temp_dir("symbolic-ref");
        let head = dir.join("HEAD");
        for value in [
            "ref: ../../etc/passwd\n",
            "ref: ..\\..\\outside\n",
            "ref: C:foo\n",
            "ref: \\foo\n",
            "ref: /etc/passwd\n",
            "ref: heads/main\n",
            "ref: refs/../heads/main\n",
            "ref: refs\\heads\\main\n",
        ] {
            fs::write(&head, value).expect("write HEAD");
            assert_eq!(symbolic_ref(&head), None, "rejected value: {value:?}");
        }
        fs::write(&head, "ref: refs/heads/main\n").expect("write valid HEAD");
        assert_eq!(
            symbolic_ref(&head),
            Some(PathBuf::from("refs/heads/main"))
        );
        fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn hash_file_never_follows_symlinks_or_reads_huge_files() {
        use std::os::unix::fs::symlink;

        let dir = temp_dir("hash-file");
        let target = dir.join("target");
        fs::write(&target, "secret").expect("write target");
        let link = dir.join("link");
        symlink(&target, &link).expect("symlink");

        let mut linked = DefaultHasher::new();
        let mut regular = DefaultHasher::new();
        hash_file(&mut linked, &link, true);
        hash_file(&mut regular, &target, true);
        assert_ne!(
            format!("{:016x}", linked.finish()),
            format!("{:016x}", regular.finish()),
            "a symlink must never be read as if it were the target ref"
        );

        let big = dir.join("big");
        fs::write(&big, vec![b'x'; (MAX_HASHED_FILE_BYTES + 1) as usize]).expect("write big file");
        let mut big_hasher = DefaultHasher::new();
        hash_file(&mut big_hasher, &big, true);
        // Only metadata plus the "no contents" sentinel is hashed for an
        // oversized file; its bytes are never read.
        let mut expected = DefaultHasher::new();
        true.hash(&mut expected);
        hash_metadata(&mut expected, &fs::symlink_metadata(&big).expect("metadata"));
        (-1i64).hash(&mut expected);
        assert_eq!(
            format!("{:016x}", big_hasher.finish()),
            format!("{:016x}", expected.finish()),
            "oversized files must not have their contents read"
        );

        fs::remove_dir_all(&dir).ok();
    }

    /// Lifecycle tests for the shared `WatcherState` (GIT-53). They use fake
    /// fingerprints and an explicit clock, so no `git` subprocess or sleeping is
    /// needed: only the bookkeeping around the per-repo watchers is exercised.
    mod watcher_state {
        use std::panic::{catch_unwind, AssertUnwindSafe};

        use super::*;

        fn key(name: &str) -> PathBuf {
            PathBuf::from(format!("/repos/{name}"))
        }

        #[test]
        fn observe_initializes_baseline_and_only_reports_real_changes() {
            let state = WatcherState::new();
            let repo = key("baseline");
            let now = Instant::now();

            // No baseline yet: the first observation establishes one and is a
            // change so the caller establishes a clean starting point.
            assert!(state.observe_at(&repo, "fp-1".into(), now));
            {
                let entries = state.entries();
                let entry = entries.get(&repo).expect("entry inserted on observe");
                assert_eq!(entry.watcher.baseline(), Some("fp-1"));
                assert_eq!(entry.last_used, now);
            }

            // Repeated fingerprints are quiet; a new one is reported and
            // immediately becomes the new baseline.
            assert!(!state.observe_at(&repo, "fp-1".into(), now));
            assert!(state.observe_at(&repo, "fp-2".into(), now));
            assert!(!state.observe_at(&repo, "fp-2".into(), now));

            let entries = state.entries();
            assert_eq!(entries.len(), 1);
            assert_eq!(entries[&repo].watcher.baseline(), Some("fp-2"));
        }

        #[test]
        fn observe_evicts_least_recently_used_at_capacity() {
            let state = WatcherState::new();
            // Anchor on `base` and use only positive offsets: subtracting from
            // `Instant::now()` would panic on a fresh CI VM with < 15 min uptime.
            let base = Instant::now();
            let now = base + Duration::from_secs((MAX_WATCHERS + 1) as u64);

            // Fill to capacity; repo-0 is the oldest (at `base`), repo-31 the
            // newest. All are younger than the TTL relative to `now`, so only
            // the LRU rule can evict them.
            for i in 0..MAX_WATCHERS {
                let used = base + Duration::from_secs(i as u64);
                assert!(state.observe_at(&key(&format!("repo-{i}")), format!("fp-{i}"), used));
            }
            assert_eq!(state.entries().len(), MAX_WATCHERS);

            // Touch repo-5, then insert one more watcher: the untouched oldest
            // entry (repo-0) must make room, not the most recently used one.
            assert!(!state.observe_at(&key("repo-5"), "fp-5".into(), now));
            assert!(state.observe_at(&key("new-repo"), "fp-new".into(), now));

            let entries = state.entries();
            assert_eq!(entries.len(), MAX_WATCHERS, "map must stay bounded");
            assert!(!entries.contains_key(&key("repo-0")), "LRU entry evicted");
            assert!(entries.contains_key(&key("repo-5")));
            assert!(entries.contains_key(&key("new-repo")));
            assert_eq!(entries[&key("repo-5")].last_used, now);
        }

        #[test]
        fn observe_expires_entries_older_than_ttl() {
            let state = WatcherState::new();
            // Anchor on `base` and express every other instant as a positive
            // offset; subtracting WATCHER_TTL (15 min) from `Instant::now()`
            // panics on fresh CI VMs whose uptime is under 15 minutes.
            let base = Instant::now();
            let now = base + WATCHER_TTL + Duration::from_secs(1);
            let stale = key("stale");
            let boundary = key("boundary");
            let fresh = key("fresh");

            // `stale` is older than the TTL, `boundary` is exactly at it and
            // must be retained, and `fresh` is well within it.
            state.observe_at(&stale, "old".into(), base);
            state.observe_at(&boundary, "edge".into(), base + Duration::from_secs(1));
            state.observe_at(&fresh, "current".into(), base + WATCHER_TTL);

            assert!(state.observe_at(&fresh, "next".into(), now));

            let entries = state.entries();
            assert!(!entries.contains_key(&stale), "entry past TTL evicted");
            assert!(
                entries.contains_key(&boundary),
                "entry exactly at TTL is still retained"
            );
            assert!(entries.contains_key(&fresh));
            assert_eq!(entries.len(), 2);
        }

        #[test]
        fn observe_recovers_from_poisoned_lock() {
            let state = WatcherState::new();

            // Simulate a panicking worker that dies while holding the map lock.
            let result = catch_unwind(AssertUnwindSafe(|| {
                let _guard = state.entries();
                panic!("poison the watcher map");
            }));
            assert!(result.is_err(), "closure should have panicked");

            // A poisoned lock must not break every future external-change poll:
            // `entries()` recovers the map with `PoisonError::into_inner()`.
            assert!(state.observe(&key("after-poison"), "fp".into()));
            assert!(!state.observe(&key("after-poison"), "fp".into()));
            assert!(state.entries().contains_key(&key("after-poison")));
        }
    }
}
