//! Hermetic helpers for the `git-core` integration suite.
//!
//! Every repository is created under a unique directory in `std::env::temp_dir()`
//! and removed when the handle is dropped. Every `git` command — both fixture
//! setup and library calls (which inherit the process environment) — runs with
//! an explicitly minimal Git environment: empty global/system config and fixed
//! author/committer identity. No developer identity or config can leak in.

#![allow(dead_code)]

use std::env;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, Once, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use git_core::GitRepo;

pub const TEST_NAME: &str = "Test Author";
pub const TEST_EMAIL: &str = "test.author@example.com";

/// Serializes tests that temporarily strip identity from the environment.
pub static ENV_LOCK: Mutex<()> = Mutex::new(());

static ENV_INIT: Once = Once::new();
static DIR_COUNTER: AtomicU64 = AtomicU64::new(0);
static HERMETIC_HOME: OnceLock<PathBuf> = OnceLock::new();

/// Environment variables explicitly forwarded to every `git` child process.
/// Values come from the process environment configured by `setup_hermetic_env`;
/// a test that removes identity variables intentionally leaves them absent.
const GIT_ENV_KEYS: &[&str] = &[
    "HOME",
    "GIT_CONFIG_GLOBAL",
    "GIT_CONFIG_SYSTEM",
    "GIT_CONFIG_NOSYSTEM",
    "GIT_ATTR_NOSYSTEM",
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
    "GIT_DEFAULT_BRANCH",
    "GIT_TERMINAL_PROMPT",
    "GIT_MERGE_AUTOEDIT",
    "GIT_EDITOR",
    "GIT_PAGER",
    "LC_ALL",
];

fn hermetic_home() -> &'static Path {
    HERMETIC_HOME.get_or_init(|| {
        let base = env::temp_dir().join(format!("git-core-testenv-{}", std::process::id()));
        fs::create_dir_all(&base).expect("create hermetic git home");
        // Empty global and system config files: no user.name/email, aliases,
        // hooks config, init.defaultBranch, or attributes can leak into tests.
        fs::write(base.join("global.gitconfig"), "").unwrap();
        fs::write(base.join("system.gitconfig"), "").unwrap();
        base
    })
}

/// Install the hermetic environment once for the whole test process.
/// `git-core` invokes `git` through `Command`, which inherits this environment,
/// so this covers library operations as well as fixture setup. Individual
/// commands additionally receive the values explicitly (see `git_command`).
pub fn setup_hermetic_env() {
    ENV_INIT.call_once(|| {
        let home = hermetic_home();
        env::set_var("HOME", home);
        env::set_var("GIT_CONFIG_GLOBAL", home.join("global.gitconfig"));
        env::set_var("GIT_CONFIG_SYSTEM", home.join("system.gitconfig"));
        env::set_var("GIT_CONFIG_NOSYSTEM", "1");
        env::set_var("GIT_ATTR_NOSYSTEM", "1");
        env::set_var("GIT_AUTHOR_NAME", TEST_NAME);
        env::set_var("GIT_AUTHOR_EMAIL", TEST_EMAIL);
        env::set_var("GIT_COMMITTER_NAME", TEST_NAME);
        env::set_var("GIT_COMMITTER_EMAIL", TEST_EMAIL);
        env::set_var("GIT_DEFAULT_BRANCH", "main");
        env::set_var("GIT_TERMINAL_PROMPT", "0");
        env::set_var("GIT_MERGE_AUTOEDIT", "no");
        env::set_var("GIT_EDITOR", "true");
        env::set_var("GIT_PAGER", "cat");
        env::set_var("LC_ALL", "C");
    });
}

/// A `git` command with the hermetic environment explicitly attached.
pub fn git_command(dir: &Path) -> Command {
    let mut command = Command::new("git");
    command.current_dir(dir).stdin(Stdio::null());
    for key in GIT_ENV_KEYS {
        if let Some(value) = env::var_os(key) {
            command.env(key, value);
        }
    }
    command
}

/// Temporarily remove all identity variables (global and env). Used only by
/// the missing-identity validation test, under `ENV_LOCK`.
pub struct WithoutIdentity {
    saved: Vec<(&'static str, Option<OsString>)>,
}

impl WithoutIdentity {
    pub fn install() -> Self {
        let keys = [
            "GIT_AUTHOR_NAME",
            "GIT_AUTHOR_EMAIL",
            "GIT_COMMITTER_NAME",
            "GIT_COMMITTER_EMAIL",
        ];
        let saved = keys.iter().map(|key| (*key, env::var_os(key))).collect();
        for key in keys {
            env::remove_var(key);
        }
        Self { saved }
    }
}

impl Drop for WithoutIdentity {
    fn drop(&mut self) {
        for (key, value) in &self.saved {
            match value {
                Some(v) => env::set_var(key, v),
                None => env::remove_var(key),
            }
        }
    }
}

/// A unique temporary directory that is recursively removed on drop.
pub struct TempDir {
    path: PathBuf,
}

impl TempDir {
    pub fn new(label: &str) -> Self {
        setup_hermetic_env();
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let seq = DIR_COUNTER.fetch_add(1, Ordering::Relaxed);
        let name = format!(
            "git-core-{}-{}-{}-{}",
            label,
            std::process::id(),
            nanos,
            seq
        );
        let path = env::temp_dir().join(name);
        fs::create_dir_all(&path).expect("create test temp dir");
        Self { path }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        remove_dir_all_force(&self.path);
    }
}

fn set_removable(path: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = fs::metadata(path) {
            let mut perms = meta.permissions();
            perms.set_mode(0o700);
            let _ = fs::set_permissions(path, perms);
        }
    }
    #[cfg(not(unix))]
    {
        if let Ok(meta) = fs::metadata(path) {
            let mut perms = meta.permissions();
            perms.set_readonly(false);
            let _ = fs::set_permissions(path, perms);
        }
    }
}

fn remove_dir_all_force(path: &Path) {
    if !path.exists() {
        return;
    }
    if let Ok(entries) = fs::read_dir(path) {
        for entry in entries.flatten() {
            let child = entry.path();
            if child.is_dir() {
                remove_dir_all_force(&child);
            } else {
                set_removable(&child);
                let _ = fs::remove_file(&child);
            }
        }
    }
    set_removable(path);
    let _ = fs::remove_dir(path);
}

/// Run `git` in `dir`, panicking with the captured output on failure.
pub fn git(dir: &Path, args: &[&str]) -> Output {
    let output = git_command(dir)
        .args(args)
        .output()
        .expect("run git (is it installed and on PATH?)");
    assert!(
        output.status.success(),
        "git {} failed:\nstdout: {}\nstderr: {}",
        args.join(" "),
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    output
}

/// Run `git` in `dir` where failure is expected; returns the raw output.
pub fn git_allow_fail(dir: &Path, args: &[&str]) -> Output {
    git_command(dir)
        .args(args)
        .output()
        .expect("run git (is it installed and on PATH?)")
}

/// Run `git` and return trimmed stdout as a string.
pub fn git_text(dir: &Path, args: &[&str]) -> String {
    let output = git(dir, args);
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

/// The repository's initial branch, discovered from HEAD (never hardcoded).
/// Works for both unborn and committed repositories.
pub fn default_branch(dir: &Path) -> String {
    let branch = git_text(dir, &["symbolic-ref", "--short", "HEAD"]);
    assert!(!branch.is_empty(), "could not determine default branch");
    branch
}

/// Write bytes at `root/rel`, creating parent directories as needed.
pub fn write_file(root: &Path, rel: &str, content: &[u8]) {
    let path = root.join(rel);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(path, content).unwrap();
}

pub fn write_text(root: &Path, rel: &str, text: &str) {
    write_file(root, rel, text.as_bytes());
}

pub fn read_text(root: &Path, rel: &str) -> String {
    fs::read_to_string(root.join(rel)).unwrap()
}

/// Set a local (repo-only) identity. Never touches global config.
pub fn set_local_identity(dir: &Path) {
    git(dir, &["config", "user.name", TEST_NAME]);
    git(dir, &["config", "user.email", TEST_EMAIL]);
    git(dir, &["config", "commit.gpgsign", "false"]);
}

/// Remove local identity so `GitRepo::author_identity()` reports none.
pub fn clear_local_identity(dir: &Path) {
    for key in ["user.name", "user.email"] {
        let _ = git_allow_fail(dir, &["config", "--unset", key]);
    }
}

/// Stage everything and create a commit; returns the new commit hash.
pub fn commit_all(dir: &Path, message: &str) -> String {
    git(dir, &["add", "-A"]);
    git(dir, &["commit", "-q", "-m", message]);
    git_text(dir, &["rev-parse", "HEAD"])
}

/// Canonical path (resolves macOS `/var` → `/private/var` symlinks).
pub fn canonical(path: &Path) -> PathBuf {
    fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
}

pub fn assert_same_path(actual: &Path, expected: &Path) {
    assert_eq!(
        canonical(actual),
        canonical(expected),
        "{} != {}",
        actual.display(),
        expected.display()
    );
}

/// A freshly `git init`-ed, empty repository with local test identity.
pub struct Fixture {
    pub dir: TempDir,
    pub repo: GitRepo,
    /// Initial branch name read from HEAD, not assumed.
    pub branch: String,
}

impl Fixture {
    pub fn new(label: &str) -> Self {
        Self::with_identity(label, true)
    }

    /// A fixture with no identity anywhere (empty global config, no env
    /// identity, no local config) for the missing-identity validation case.
    pub fn new_without_identity(label: &str) -> Self {
        Self::with_identity(label, false)
    }

    fn with_identity(label: &str, identity: bool) -> Self {
        setup_hermetic_env();
        let dir = TempDir::new(label);
        git(dir.path(), &["init", "-q"]);
        let branch = default_branch(dir.path());
        if identity {
            set_local_identity(dir.path());
        } else {
            clear_local_identity(dir.path());
        }
        let repo = GitRepo::open(dir.path()).expect("open freshly initialized repo");
        Self { dir, repo, branch }
    }

    pub fn path(&self) -> &Path {
        self.dir.path()
    }

    /// Create a deterministic root commit so staging/commit scenarios have a
    /// tracked file to modify; returns its hash.
    pub fn initial_commit(&self) -> String {
        write_text(self.path(), "base.txt", "base line 1\nbase line 2\n");
        commit_all(self.path(), "Initial commit")
    }
}
