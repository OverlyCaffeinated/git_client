//! Repository loading, validation and live state snapshots (GIT-8).

use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

use crate::error::{GitError, GitErrorKind, Result};
use crate::history::filter_decorations;
use crate::model::{HeadInfo, RepoOperation, RepoSnapshot, RepoValidation, SnapshotOptions};
use crate::remotes::redact_credentials;
use crate::util::{is_git_repo, repo_root, run_git, run_git_checked, run_git_text, short_hash};
use crate::GitRepo;

impl GitRepo {
    /// Open a repository from any path inside its work tree. The stored path is
    /// normalised to the work-tree root so every subsequent command is stable.
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let path = path.as_ref();
        if !path.exists() {
            return Err(GitError::with_details(
                GitErrorKind::InvalidPath,
                "The chosen folder does not exist.",
                path.display().to_string(),
            ));
        }
        if !is_git_repo(path) {
            return Err(GitError::with_details(
                GitErrorKind::NotARepository,
                "This folder is not a Git repository. Choose a folder containing a .git directory.",
                path.display().to_string(),
            ));
        }
        let root = repo_root(path)?;
        Ok(Self { path: root })
    }

    /// Non-throwing validation used by the "Open Repository" picker.
    pub fn validate(path: impl AsRef<Path>) -> RepoValidation {
        let path = path.as_ref();
        let path_s = path.to_string_lossy().to_string();
        if !path.exists() {
            return RepoValidation {
                valid: false,
                path: path_s,
                root: None,
                reason: Some("The chosen folder does not exist.".into()),
                is_empty: false,
            };
        }
        if !is_git_repo(path) {
            return RepoValidation {
                valid: false,
                path: path_s,
                root: None,
                reason: Some("Not a Git repository (no .git directory found).".into()),
                is_empty: false,
            };
        }
        match repo_root(path) {
            Err(e) => RepoValidation {
                valid: false,
                path: path_s,
                root: None,
                reason: Some(e.friendly()),
                is_empty: false,
            },
            Ok(root) => {
                let unborn = run_git_checked(&root, ["rev-parse", "--verify", "HEAD"])
                    .map(|o| !o.status.success())
                    .unwrap_or(true);
                RepoValidation {
                    valid: true,
                    path: path_s,
                    root: Some(root.to_string_lossy().to_string()),
                    reason: None,
                    is_empty: unborn,
                }
            }
        }
    }

    pub fn root(&self) -> &Path {
        &self.path
    }

    pub fn name(&self) -> String {
        self.path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| self.path.to_string_lossy().to_string())
    }

    /// HEAD state, including detached and unborn (empty repository) cases.
    pub fn head_info(&self) -> Result<HeadInfo> {
        // A non-zero exit is expected for detached/unborn HEAD; only failures
        // to *run* git (I/O errors) should abort the snapshot.
        let symbolic = run_git_checked(self.root(), ["symbolic-ref", "--quiet", "--short", "HEAD"])?;
        let branch = symbolic
            .status
            .success()
            .then(|| String::from_utf8_lossy(&symbolic.stdout).trim().to_string());

        let detached = branch.is_none();

        let revision = run_git_checked(self.root(), ["rev-parse", "HEAD"])?;
        let commit = revision
            .status
            .success()
            .then(|| String::from_utf8_lossy(&revision.stdout).trim().to_string());

        let unborn = commit.is_none();
        let short = commit.as_ref().map(|h| short_hash(h));

        Ok(HeadInfo {
            branch,
            detached: detached && !unborn,
            commit_hash: commit,
            short_hash: short,
            unborn,
        })
    }

    /// Path to this worktree's **private** git directory (GIT-76).
    ///
    /// `git rev-parse --git-dir` reports `.git` in the main worktree and an
    /// absolute `<common>/.git/worktrees/<name>` path in a linked worktree.
    /// Reading state files here — never in `--git-common-dir` — is what makes
    /// operation detection accurate for each worktree independently.
    pub(crate) fn private_git_dir(root: &Path) -> Result<PathBuf> {
        let raw = run_git_text(root, ["rev-parse", "--git-dir"])?;
        let dir = PathBuf::from(raw.trim());
        Ok(if dir.is_absolute() { dir } else { root.join(dir) })
    }

    /// The operation currently in progress in this worktree, if any. Cheap
    /// filesystem probes only: no extra git subprocess beyond resolving the
    /// private git dir, which is one `rev-parse` per snapshot.
    pub fn current_operation(&self) -> Result<Option<RepoOperation>> {
        Ok(detect_operation(&Self::private_git_dir(self.root())?))
    }

    /// A complete point-in-time view consumed by the UI refresh loop, using
    /// the default history window (current branch, 1000 commits).
    pub fn snapshot(&self) -> Result<RepoSnapshot> {
        self.snapshot_with_options(&SnapshotOptions::default())
    }

    /// Point-in-time view with an explicit history window. All ref metadata is
    /// discovered in ONE `for-each-ref` pass; decorations are trimmed to the
    /// loaded commit window so thousands of unloaded refs are never serialized.
    pub fn snapshot_with_options(&self, opts: &SnapshotOptions) -> Result<RepoSnapshot> {
        let root = self.root().to_string_lossy().to_string();
        let path = root.clone();
        let head = self.head_info()?;
        let history = opts.history_options();
        let history_limit = history.limit();

        // An unborn HEAD has no *history* to walk, but orphan branches still
        // have refs: load them so users can switch back to an existing branch.
        let (commits, has_more_commits, history_anchor, head_hash) =
            self.walk_history_commits(&history)?;
        let refs = self.load_refs_with_head(head.commit_hash.as_deref())?;
        let mut loaded: HashSet<String> =
            commits.iter().map(|commit| commit.hash.clone()).collect();
        if let Some(hash) = head_hash {
            loaded.insert(hash);
        }
        let decorations = filter_decorations(refs.decorations, &loaded);

        // Skipping the scan leaves `status` null on the wire. The UI paints the
        // timeline first and then fills this in via the `get_status` command.
        let status = if opts.include_status() {
            Some(self.worktree_status()?)
        } else {
            None
        };
        let (ahead, behind) = if head.unborn || head.detached {
            (0, 0)
        } else {
            self.ahead_behind()?
        };

        Ok(RepoSnapshot {
            path,
            root,
            name: self.name(),
            head,
            commits,
            decorations,
            branches: refs.branches,
            remote_branches: refs.remote_branches,
            tags: refs.tags,
            worktrees: self.list_worktrees()?,
            operation: self.current_operation()?,
            stashes: self.list_stashes()?,
            status,
            ahead,
            behind,
            has_more_commits,
            history_scope: history.scope(),
            history_limit,
            history_anchor,
        })
    }

    /// Convenience: re-open after external CLI changes and return a fresh snapshot.
    pub fn refresh(&self) -> Result<RepoSnapshot> {
        self.snapshot()
    }

    /// Human-readable current HEAD label used by the top bar / graph badge.
    pub fn head_label(&self) -> Result<String> {
        let head = self.head_info()?;
        if head.unborn {
            Ok("No commits yet".into())
        } else if head.detached {
            Ok(format!(
                "HEAD (detached at {})",
                head.short_hash.unwrap_or_default()
            ))
        } else {
            Ok(head.branch.unwrap_or_else(|| "HEAD".into()))
        }
    }

    /// The full author identity, or `None` when Git identity is not configured.
    pub fn author_identity(&self) -> Result<Option<(String, String)>> {
        let name = run_git_text(self.root(), ["config", "user.name"]).unwrap_or_default();
        let email = run_git_text(self.root(), ["config", "user.email"]).unwrap_or_default();
        if name.trim().is_empty() || email.trim().is_empty() {
            Ok(None)
        } else {
            Ok(Some((name, email)))
        }
    }
}

/// Clone a repository into `parent_dir/<folder_name>` and return the canonical
/// path of the new work tree (GIT-96).
///
/// The URL is passed as a literal argv element after `--`, never through a
/// shell, and commands that could execute a helper (`ext::`, `fd::`) or start
/// with `-` are rejected before Git runs. The new repository is not watched
/// yet; opening the returned path starts a watcher in the usual way.
pub fn clone_repository(
    url: &str,
    parent_dir: &Path,
    folder_name: Option<String>,
) -> Result<String> {
    let url = url.trim();
    validate_clone_url(url)?;
    let name = match folder_name {
        Some(name) => name.trim().to_string(),
        None => derive_folder_name(url)?,
    };
    validate_folder_name(&name)?;

    if !parent_dir.exists() || !parent_dir.is_dir() {
        return Err(GitError::with_details(
            GitErrorKind::InvalidPath,
            "The parent folder does not exist or is not a directory.",
            parent_dir.display().to_string(),
        ));
    }
    let target = parent_dir.join(&name);
    if target.exists() {
        // Git will happily clone into an existing *empty* directory, but must
        // never be pointed at a directory that already holds someone's work.
        let empty = target.is_dir()
            && fs::read_dir(&target)
                .map(|mut entries| entries.next().is_none())
                .unwrap_or(false);
        if !empty {
            return Err(GitError::with_details(
                GitErrorKind::Other,
                "The destination folder already exists and is not empty. Choose another folder name.",
                target.display().to_string(),
            ));
        }
    }

    let target_arg = target.to_string_lossy().into_owned();
    // `run_git` supplies null stdin, the C message locale and
    // `GIT_TERMINAL_PROMPT=0`, so a private URL fails fast instead of hanging.
    match run_git(parent_dir, ["clone", "--", url, target_arg.as_str()]) {
        Ok(_) => canonical_path(&target),
        Err(error) => Err(redact_git_error(error)),
    }
}

/// Initialise a new repository in `target_dir` (optionally on a chosen branch)
/// and return its canonical path (GIT-96).
///
/// Like `clone_repository`, this creates a repository that is not yet watched,
/// so neither host refreshes `WatcherState` here.
pub fn init_repository(target_dir: &Path, default_branch: Option<String>) -> Result<String> {
    if !target_dir.exists() || !target_dir.is_dir() {
        return Err(GitError::with_details(
            GitErrorKind::InvalidPath,
            "The destination folder does not exist or is not a directory.",
            target_dir.display().to_string(),
        ));
    }
    if is_git_repo(target_dir) {
        return Err(GitError::new(
            GitErrorKind::Other,
            "This folder is already a Git repository. Open it instead, or choose an empty folder.",
        ));
    }

    let branch = default_branch
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    if let Some(branch) = &branch {
        validate_default_branch(target_dir, branch)?;
    }

    let mut args: Vec<&str> = vec!["init"];
    if let Some(branch) = &branch {
        args.extend(["-b", branch.as_str()]);
    }
    match run_git(target_dir, args) {
        Ok(_) => canonical_path(target_dir),
        Err(error) => Err(redact_git_error(error)),
    }
}

/// Validate a URL that will be handed to `git clone`.
fn validate_clone_url(url: &str) -> Result<()> {
    let invalid = || {
        GitError::new(
            GitErrorKind::Other,
            "Invalid repository URL. Enter a non-empty URL without a leading dash or control characters.",
        )
    };
    if url.is_empty() || url.starts_with('-') || url.chars().any(char::is_control) {
        return Err(invalid());
    }
    // `ext::`/`fd::` ask Git to execute a helper program. Reject them
    // case-insensitively so a mixed-case URL cannot smuggle the transport in.
    let lower = url.to_ascii_lowercase();
    if lower.starts_with("ext::") || lower.starts_with("fd::") {
        return Err(GitError::new(
            GitErrorKind::Other,
            "This URL uses a Git transport that can execute a command. Use an https://, ssh:// or local path instead.",
        ));
    }
    Ok(())
}

/// Derive a destination folder name from the final path segment of a URL.
fn derive_folder_name(url: &str) -> Result<String> {
    let no_name = || {
        GitError::new(
            GitErrorKind::Other,
            "Could not derive a folder name from the URL. Enter a destination folder name.",
        )
    };
    let without_query = url.split(['?', '#']).next().unwrap_or(url);
    let mut candidate = without_query;
    if let Some((scheme, authority_and_path)) = without_query.split_once("://") {
        // A scheme URL needs a path: without one the "last segment" would be
        // the host (or embedded credentials), never a safe folder name.
        let file_scheme = scheme.eq_ignore_ascii_case("file");
        let first_separator = if file_scheme {
            authority_and_path.find(['/', '\\'])
        } else {
            authority_and_path.find('/')
        };
        let Some(at) = first_separator else {
            return Err(no_name());
        };
        candidate = &authority_and_path[at + 1..];
    }
    // Windows paths may end in a backslash (`C:\repos\origin.git\`).
    let trimmed = candidate.trim_end_matches(['/', '\\']);
    let segment = trimmed
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        // scp-style `git@host:repo.git` has no path separator.
        .rsplit(':')
        .next()
        .unwrap_or("");
    let name = if segment.to_ascii_lowercase().ends_with(".git") {
        &segment[..segment.len() - 4]
    } else {
        segment
    };
    if name.is_empty() {
        return Err(no_name());
    }
    Ok(name.to_string())
}

/// A destination must be exactly one safe path component: no separators, dot
/// components, leading dash (an option to Git), colon (Windows drive-relative
/// paths) or control characters.
fn validate_folder_name(name: &str) -> Result<()> {
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
        || name.contains(':')
        || name.contains("..")
        || name.starts_with('-')
        || name.chars().any(char::is_control)
    {
        return Err(GitError::new(
            GitErrorKind::Other,
            format!(
                "Invalid destination folder name '{name}'. Use a single folder name without slashes, colons, '..', a leading dash or control characters."
            ),
        ));
    }
    Ok(())
}

/// Validate a proposed initial branch name with Git itself, after ruling out
/// anything that could be parsed as an option.
fn validate_default_branch(dir: &Path, branch: &str) -> Result<()> {
    let invalid = || {
        GitError::new(
            GitErrorKind::Other,
            format!(
                "Invalid default branch name '{branch}'. Use a valid Git branch name such as 'main'."
            ),
        )
    };
    if branch.is_empty()
        || branch.trim() != branch
        || branch.starts_with('-')
        || branch.chars().any(char::is_control)
    {
        return Err(invalid());
    }
    let output = run_git_checked(dir, ["check-ref-format", "--branch", branch])?;
    if output.status.success() {
        Ok(())
    } else {
        Err(invalid())
    }
}

/// Resolve the path Git actually created (symlinks such as macOS `/var` are
/// folded to their real location) so the UI opens exactly that repository.
fn canonical_path(path: &Path) -> Result<String> {
    fs::canonicalize(path)
        .map(|canonical| canonical.to_string_lossy().into_owned())
        .map_err(|error| {
            GitError::with_details(
                GitErrorKind::Io,
                "Could not resolve the new repository path.",
                error.to_string(),
            )
        })
}

/// Git echoes the URL in its stderr on failure; never leak embedded credentials.
fn redact_git_error(mut error: GitError) -> GitError {
    error.message = redact_credentials(&error.message);
    error.details = error.details.map(|details| redact_credentials(&details));
    error
}

/// Map standard git state files to an in-progress operation. Ordered so that
/// the most specific state wins: a rebase's sequencer directory can coexist
/// with `CHERRY_PICK_HEAD`/`REVERT_HEAD` while applying a patch, but it is
/// still a rebase from the user's point of view.
fn detect_operation(git_dir: &Path) -> Option<RepoOperation> {
    if git_dir.join("MERGE_HEAD").exists() {
        Some(RepoOperation::Merge)
    } else if git_dir.join("rebase-merge").exists() || git_dir.join("rebase-apply").exists() {
        Some(RepoOperation::Rebase)
    } else if git_dir.join("CHERRY_PICK_HEAD").exists() {
        Some(RepoOperation::CherryPick)
    } else if git_dir.join("REVERT_HEAD").exists() {
        Some(RepoOperation::Revert)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    static NEXT: AtomicUsize = AtomicUsize::new(0);

    struct TestRepo {
        dir: PathBuf,
        repo: GitRepo,
        /// Empty config outside the work tree isolates tests from the host.
        config_file: PathBuf,
    }

    impl TestRepo {
        fn new() -> Self {
            let unique = format!(
                "gitcore-repository-{}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0),
                NEXT.fetch_add(1, Ordering::Relaxed)
            );
            let dir = std::env::temp_dir().join(&unique);
            fs::create_dir_all(&dir).expect("create temp dir");
            let config_file = std::env::temp_dir().join(format!("{}-gitconfig", unique));
            fs::write(&config_file, b"").expect("create empty git config");
            let test = Self {
                dir: dir.clone(),
                repo: GitRepo { path: dir },
                config_file,
            };
            test.git(&["init", "-q"]);
            test.git(&["config", "user.name", "Test User"]);
            test.git(&["config", "user.email", "test@example.com"]);
            test
        }

        fn git(&self, args: &[&str]) -> String {
            let output = Command::new("git")
                .arg("-C")
                .arg(&self.dir)
                .env("GIT_AUTHOR_NAME", "Test User")
                .env("GIT_AUTHOR_EMAIL", "test@example.com")
                .env("GIT_COMMITTER_NAME", "Test User")
                .env("GIT_COMMITTER_EMAIL", "test@example.com")
                .env("GIT_CONFIG_GLOBAL", &self.config_file)
                .env("GIT_CONFIG_SYSTEM", &self.config_file)
                .args(args)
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

        /// Like `git` but tolerates a non-zero exit (conflicting operations).
        fn git_allow_fail(&self, args: &[&str]) -> String {
            let output = Command::new("git")
                .arg("-C")
                .arg(&self.dir)
                .env("GIT_AUTHOR_NAME", "Test User")
                .env("GIT_AUTHOR_EMAIL", "test@example.com")
                .env("GIT_COMMITTER_NAME", "Test User")
                .env("GIT_COMMITTER_EMAIL", "test@example.com")
                .env("GIT_EDITOR", "true")
                .env("GIT_MERGE_AUTOEDIT", "no")
                .env("GIT_CONFIG_GLOBAL", &self.config_file)
                .env("GIT_CONFIG_SYSTEM", &self.config_file)
                .args(args)
                .output()
                .expect("run git");
            String::from_utf8_lossy(&output.stdout).to_string()
        }

        fn default_branch(&self) -> String {
            self.git(&["symbolic-ref", "--short", "HEAD"])
        }

        fn write(&self, rel: &str, content: &[u8]) {
            let target = self.dir.join(rel);
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).expect("create parent");
            }
            fs::write(target, content).expect("write");
        }
    }

    impl Drop for TestRepo {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
            let _ = fs::remove_file(&self.config_file);
        }
    }

    #[test]
    fn snapshot_loads_refs_from_an_orphan_branch() {
        let t = TestRepo::new();
        t.write("file.txt", b"base\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);
        let original = t.default_branch();
        t.git(&["tag", "v1"]);
        t.git(&["update-ref", "refs/remotes/origin/main", "HEAD"]);

        t.git(&["checkout", "-q", "--orphan", "fresh"]);
        let head = t.repo.head_info().expect("head info");
        assert!(head.unborn, "orphan HEAD has no commit");
        assert_eq!(head.branch.as_deref(), Some("fresh"));

        let snapshot = t.repo.snapshot().expect("orphan snapshot");
        assert!(snapshot.head.unborn);
        assert!(snapshot.commits.is_empty());
        assert!(snapshot
            .branches
            .iter()
            .any(|branch| branch.name == original && !branch.is_active));
        // An orphan branch has no ref of its own until its first commit, but
        // HEAD still reports its name.
        assert_eq!(snapshot.head.branch.as_deref(), Some("fresh"));
        assert!(snapshot
            .remote_branches
            .iter()
            .any(|branch| branch.full_name == "origin/main"));
        assert!(snapshot.tags.iter().any(|tag| tag.name == "v1"));

        // The listed ref is usable: the user can still switch back.
        t.repo.checkout_branch(&original).expect("switch back");
        assert!(!t.repo.head_info().expect("head info").unborn);
    }

    #[test]
    fn snapshot_paginates_and_trims_decorations_to_the_loaded_window() {
        use crate::model::{HistoryOptions, HistoryScope};

        let t = TestRepo::new();
        t.write("a.txt", b"first\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "first"]);
        let first = t.git(&["rev-parse", "HEAD"]);
        t.git(&["tag", "v1", &first]);
        t.write("b.txt", b"second\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "second"]);
        let second = t.git(&["rev-parse", "HEAD"]);

        let full = t.repo.snapshot().expect("default snapshot");
        assert_eq!(full.commits.len(), 2);
        assert_eq!(full.history_scope, HistoryScope::CurrentBranch);
        assert_eq!(full.history_limit, HistoryOptions::DEFAULT_LIMIT);
        assert!(!full.has_more_commits);
        assert_eq!(full.history_anchor.as_deref(), Some(second.as_str()));
        assert!(
            full.status.is_some(),
            "the default snapshot still includes working-tree status"
        );
        assert_eq!(full.worktrees.len(), 1, "the main worktree travels on snapshots");
        assert!(full.worktrees[0].is_current && full.worktrees[0].is_main);

        let paged = t
            .repo
            .snapshot_with_options(&SnapshotOptions {
                limit: Some(1),
                include_status: Some(false),
                ..Default::default()
            })
            .expect("paged snapshot");
        assert_eq!(paged.commits.len(), 1);
        assert_eq!(paged.commits[0].hash, second);
        assert!(paged.has_more_commits);
        assert_eq!(paged.history_limit, 1);
        assert_eq!(paged.history_scope, HistoryScope::CurrentBranch);
        assert_eq!(paged.history_anchor.as_deref(), Some(second.as_str()));
        assert!(
            paged.status.is_none(),
            "include_status=false must skip the working-tree scan entirely"
        );
        assert_eq!(
            paged.worktrees.len(),
            1,
            "worktrees are metadata and stay on status-free snapshots"
        );
        assert!(
            !paged.decorations.contains_key(&first),
            "decorations for unloaded commits must be filtered out"
        );
        assert!(paged.decorations.contains_key(&second));
        // Ref lists are always complete, independent of the history window.
        assert!(paged.tags.iter().any(|tag| tag.name == "v1"));
    }

    #[test]
    fn detect_operation_reads_private_state_files_in_priority_order() {
        let base = std::env::temp_dir().join(format!(
            "gitcore-operation-state-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        let git_dir = base.join(".git");
        fs::create_dir_all(&git_dir).expect("create fake git dir");
        assert_eq!(detect_operation(&git_dir), None);

        fs::write(git_dir.join("REVERT_HEAD"), b"abc").unwrap();
        assert_eq!(detect_operation(&git_dir), Some(RepoOperation::Revert));
        fs::write(git_dir.join("CHERRY_PICK_HEAD"), b"abc").unwrap();
        assert_eq!(detect_operation(&git_dir), Some(RepoOperation::CherryPick));
        fs::create_dir(git_dir.join("rebase-apply")).unwrap();
        assert_eq!(detect_operation(&git_dir), Some(RepoOperation::Rebase));
        fs::create_dir(git_dir.join("rebase-merge")).unwrap();
        assert_eq!(detect_operation(&git_dir), Some(RepoOperation::Rebase));
        fs::write(git_dir.join("MERGE_HEAD"), b"abc").unwrap();
        // A merge wins even if lower-priority state files also exist.
        assert_eq!(detect_operation(&git_dir), Some(RepoOperation::Merge));

        fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn snapshot_detects_merge_cherry_pick_and_revert_operations() {
        // --- merge conflict ---
        let merge = TestRepo::new();
        merge.write("file.txt", b"base\n");
        merge.git(&["add", "-A"]);
        merge.git(&["commit", "-q", "-m", "base"]);
        let merge_default = merge.default_branch();
        merge.git(&["checkout", "-q", "-b", "feature"]);
        merge.write("file.txt", b"theirs\n");
        merge.git(&["commit", "-qam", "theirs"]);
        merge.git(&["checkout", "-q", &merge_default]);
        merge.write("file.txt", b"ours\n");
        merge.git(&["commit", "-qam", "ours"]);
        assert_eq!(merge.repo.current_operation().expect("operation"), None);
        merge.git_allow_fail(&["merge", "--no-edit", "--", "feature"]);
        assert_eq!(
            merge.repo.snapshot().expect("snapshot").operation,
            Some(RepoOperation::Merge)
        );
        merge.git(&["merge", "--abort"]);
        assert_eq!(merge.repo.current_operation().expect("operation"), None);

        // --- cherry-pick conflict ---
        let pick = TestRepo::new();
        pick.write("file.txt", b"base\n");
        pick.git(&["add", "-A"]);
        pick.git(&["commit", "-q", "-m", "base"]);
        let pick_default = pick.default_branch();
        pick.git(&["checkout", "-q", "-b", "feature"]);
        pick.write("file.txt", b"theirs\n");
        pick.git(&["commit", "-qam", "theirs"]);
        pick.git(&["checkout", "-q", &pick_default]);
        pick.write("file.txt", b"ours\n");
        pick.git(&["commit", "-qam", "ours"]);
        pick.git_allow_fail(&["cherry-pick", "feature"]);
        assert_eq!(
            pick.repo.current_operation().expect("operation"),
            Some(RepoOperation::CherryPick)
        );
        pick.git(&["cherry-pick", "--abort"]);

        // --- revert conflict ---
        let revert = TestRepo::new();
        revert.write("file.txt", b"one\n");
        revert.git(&["add", "-A"]);
        revert.git(&["commit", "-q", "-m", "one"]);
        revert.write("file.txt", b"two\n");
        revert.git(&["commit", "-qam", "two"]);
        let target = revert.git(&["rev-parse", "HEAD"]);
        revert.write("file.txt", b"three\n");
        revert.git(&["commit", "-qam", "three"]);
        revert.git_allow_fail(&["revert", "--no-edit", &target]);
        assert_eq!(
            revert.repo.current_operation().expect("operation"),
            Some(RepoOperation::Revert)
        );
        revert.git(&["revert", "--abort"]);
    }

    #[test]
    fn operation_state_is_private_to_each_linked_worktree() {
        let t = TestRepo::new();
        t.write("file.txt", b"base\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);
        let default_branch = t.default_branch();
        t.git(&["checkout", "-q", "-b", "feature"]);
        t.write("file.txt", b"theirs\n");
        t.git(&["commit", "-qam", "theirs"]);
        t.git(&["checkout", "-q", &default_branch]);
        t.write("file.txt", b"ours\n");
        t.git(&["commit", "-qam", "ours"]);

        // A linked worktree under the main worktree keeps cleanup simple; its
        // private state lives in .git/worktrees/<name>, never in the main .git.
        let linked = t.dir.join("linked");
        t.git(&["worktree", "add", "-q", linked.to_str().unwrap()]);

        // Conflict only in the linked worktree.
        let linked_repo = GitRepo::open(&linked).expect("open linked worktree");
        let out = Command::new("git")
            .arg("-C")
            .arg(&linked)
            .env("GIT_EDITOR", "true")
            .args(["merge", "--no-edit", "--", "feature"])
            .output()
            .expect("merge in linked worktree");
        assert!(!out.status.success(), "merge should conflict");

        assert_eq!(
            t.repo.snapshot().expect("main snapshot").operation,
            None,
            "the main worktree must not report another worktree's merge"
        );
        assert_eq!(
            linked_repo.snapshot().expect("linked snapshot").operation,
            Some(RepoOperation::Merge)
        );
        assert!(
            linked_repo
                .snapshot()
                .expect("linked snapshot")
                .status
                .expect("status")
                .has_conflicts
        );

        // Aborting in the linked worktree clears only its state.
        Command::new("git")
            .arg("-C")
            .arg(&linked)
            .args(["merge", "--abort"])
            .output()
            .expect("abort linked merge");
        assert_eq!(linked_repo.current_operation().expect("operation"), None);
        assert_eq!(t.repo.current_operation().expect("operation"), None);
    }

    fn unique_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "gitcore-{label}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn init_repository_creates_a_repo_on_the_requested_branch_and_returns_its_path() {
        let parent = unique_dir("init");
        let target = parent.join("fresh");
        fs::create_dir_all(&target).expect("create target");

        let returned = init_repository(&target, Some("main".into())).expect("init repository");
        assert_eq!(
            returned,
            fs::canonicalize(&target)
                .expect("canonicalize target")
                .to_string_lossy()
                .into_owned()
        );
        assert!(target.join(".git").is_dir(), "a real .git dir was created");
        let output = Command::new("git")
            .arg("-C")
            .arg(&target)
            .args(["symbolic-ref", "--short", "HEAD"])
            .output()
            .expect("read symbolic HEAD");
        assert!(output.status.success());
        assert_eq!(String::from_utf8_lossy(&output.stdout).trim(), "main");

        // Initialising twice must fail with a clear message, not silently wipe
        // the repository the user just created.
        let error = init_repository(&target, None).expect_err("second init must fail");
        assert!(
            error.message.to_lowercase().contains("already a git repository"),
            "unexpected message: {}",
            error.message
        );

        let other = parent.join("bad-branch");
        fs::create_dir_all(&other).expect("create other target");
        assert!(
            init_repository(&other, Some("not..a..branch".into())).is_err(),
            "invalid ref names must be rejected"
        );
        fs::remove_dir_all(&parent).ok();
    }

    #[test]
    fn clone_repository_clones_a_local_bare_repo_into_the_derived_folder() {
        let source = TestRepo::new();
        source.write("README.md", b"hello from GIT-96\n");
        source.git(&["add", "-A"]);
        source.git(&["commit", "-q", "-m", "initial"]);

        let parent = unique_dir("clone");
        let bare = parent.join("origin.git");
        let output = Command::new("git")
            .arg("clone")
            .arg("--bare")
            .arg(&source.dir)
            .arg(&bare)
            .env("GIT_CONFIG_GLOBAL", &source.config_file)
            .env("GIT_CONFIG_SYSTEM", &source.config_file)
            .output()
            .expect("create bare source repo");
        assert!(
            output.status.success(),
            "bare clone failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );

        let url = bare.to_string_lossy().into_owned();
        let returned = clone_repository(&url, &parent, None).expect("clone repository");
        let target = parent.join("origin");
        assert_eq!(
            returned,
            fs::canonicalize(&target)
                .expect("canonicalize target")
                .to_string_lossy()
                .into_owned()
        );
        assert!(target.join(".git").is_dir(), "a real clone was created");
        assert_eq!(
            fs::read_to_string(target.join("README.md")).expect("cloned file"),
            "hello from GIT-96\n"
        );

        // An explicit folder name overrides the URL-derived one.
        let named = clone_repository(&url, &parent, Some("explicit".into()))
            .expect("clone into explicit folder");
        assert_eq!(
            named,
            fs::canonicalize(parent.join("explicit"))
                .expect("canonicalize explicit")
                .to_string_lossy()
                .into_owned()
        );

        fs::remove_dir_all(&parent).ok();
    }

    #[test]
    fn clone_repository_rejects_dangerous_urls_and_unsafe_folder_names() {
        let parent = unique_dir("clone-unsafe");
        let url = "https://example.invalid/org/repo.git";

        for bad_url in [
            "ext::sh -c 'touch /tmp/git96-pwned'",
            "EXT::sh -c 'touch /tmp/git96-pwned'",
            "-bad-flag",
            "",
        ] {
            assert!(
                clone_repository(bad_url, &parent, None).is_err(),
                "URL must be rejected: {bad_url}"
            );
        }
        for bad_name in [
            "-bad", "../escape", "a/b", "a\\b", "C:drive", "..", ".", "", "bad\0name",
        ] {
            assert!(
                clone_repository(url, &parent, Some(bad_name.into())).is_err(),
                "folder name must be rejected: {bad_name}"
            );
        }
        // Assert the derivation failure directly: calling clone_repository here
        // would spawn `git clone` and only fail after a slow DNS lookup.
        for no_path in [
            "https://example.invalid/",
            "https://example.invalid",
            "https://alice:secret@github.com/",
        ] {
            assert!(
                derive_folder_name(no_path).is_err(),
                "a scheme URL with no path segment cannot derive a folder name: {no_path}"
            );
        }
        assert_eq!(
            derive_folder_name("https://example.invalid/org/repo.git").expect("derive repo"),
            "repo"
        );
        assert_eq!(
            derive_folder_name("C:\\repos\\origin.git\\").expect("derive windows path"),
            "origin"
        );
        assert!(!parent.join("escape").exists(), "no path escaped the parent");
        assert_eq!(
            fs::read_dir(&parent)
                .expect("read parent")
                .count(),
            0,
            "rejected clones created no directories"
        );
        fs::remove_dir_all(&parent).ok();
    }
}
