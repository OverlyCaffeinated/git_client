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
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant, UNIX_EPOCH};

use crate::error::Result;
use crate::util::run_git_text;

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

    /// Cheap hash of `.git/HEAD`, `.git/index`, `packed-refs` and every file
    /// under `refs/`. mtime (nanosecond precision where available) and size
    /// are hashed; the tiny HEAD and ref files are hashed by content too, so
    /// same-size rewrites in the same second are still detected.
    ///
    /// The shared `--git-common-dir` is hashed as well: in a linked worktree
    /// most refs live in the main repository's git dir, so watching only the
    /// worktree's private git dir would miss ref changes made elsewhere.
    pub fn fingerprint(&self) -> Result<String> {
        let git_dir_text = run_git_text(&self.path, ["rev-parse", "--absolute-git-dir"])?;
        let git_dir = PathBuf::from(git_dir_text);
        let common_dir_text = run_git_text(&self.path, ["rev-parse", "--git-common-dir"])?;
        let common_dir = resolve_git_path(&self.path, &common_dir_text);

        let mut hasher = DefaultHasher::new();
        // Keep watches on distinct git dirs (including separate worktrees)
        // from sharing a fingerprint purely by coincidence of metadata.
        git_dir.to_string_lossy().hash(&mut hasher);

        hash_file(&mut hasher, &git_dir.join("HEAD"), true);
        hash_file(&mut hasher, &git_dir.join("index"), false);
        hash_file(&mut hasher, &git_dir.join("packed-refs"), false);
        hash_ref_tree(&mut hasher, &git_dir, &git_dir.join("refs"));

        // For an ordinary repository the common dir *is* the git dir (git
        // reports it as a relative `.git`), so avoid hashing it twice.
        if !same_dir(&git_dir, &common_dir) {
            "shared-common-dir".hash(&mut hasher);
            common_dir.to_string_lossy().hash(&mut hasher);
            hash_file(&mut hasher, &common_dir.join("packed-refs"), false);
            hash_ref_tree(&mut hasher, &common_dir, &common_dir.join("refs"));
        }

        Ok(format!("{:016x}", hasher.finish()))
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

/// Hash a single file's existence, size, modification time and optionally its
/// contents. Missing/unreadable files hash a stable sentinel instead of
/// failing: an unborn repository simply has no `index` or `packed-refs` yet.
fn hash_file(hasher: &mut DefaultHasher, path: &Path, include_contents: bool) {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            meta.is_file().hash(hasher);
            hash_metadata(hasher, &meta);
            if include_contents {
                if let Ok(bytes) = fs::read(path) {
                    bytes.hash(hasher);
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

/// Walk `refs/` deterministically (read_dir order is not guaranteed), hashing
/// each directory and file once. Ref files are tiny, so their contents are
/// included as well as metadata.
fn hash_ref_tree(hasher: &mut DefaultHasher, git_dir: &Path, dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let mut paths: Vec<PathBuf> = entries
        .filter_map(|entry| entry.ok().map(|e| e.path()))
        .collect();
    paths.sort();

    for path in paths {
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        let relative = path.strip_prefix(git_dir).unwrap_or(&path);
        relative.to_string_lossy().hash(hasher);
        hash_metadata(hasher, &meta);
        if meta.is_dir() {
            hash_ref_tree(hasher, git_dir, &path);
        } else {
            hash_file(hasher, &path, true);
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
