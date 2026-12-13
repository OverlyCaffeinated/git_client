//! Repository loading, validation and live state snapshots (GIT-8).

use std::path::{Path, PathBuf};

use crate::error::{GitError, GitErrorKind, Result};
use crate::model::{HeadInfo, RepoSnapshot, RepoValidation};
use crate::util::{is_git_repo, repo_root, run_git_checked, run_git_text, short_hash};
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

    /// A complete point-in-time view consumed by the UI refresh loop.
    pub fn snapshot(&self) -> Result<RepoSnapshot> {
        let root = self.root().to_string_lossy().to_string();
        let path = root.clone();
        let head = self.head_info()?;

        // An unborn HEAD has no *history* to walk, but orphan branches still
        // have refs: load them so users can switch back to an existing branch.
        let commits = if head.unborn {
            Vec::new()
        } else {
            self.walk_history()?
        };
        let decorations = if head.unborn {
            std::collections::HashMap::new()
        } else {
            self.build_ref_index()?
        };
        let branches = self.list_branches()?;
        let remote_branches = self.list_remote_branches()?;
        let tags = self.list_tags()?;
        let status = self.worktree_status()?;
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
            branches,
            remote_branches,
            tags,
            status,
            ahead,
            behind,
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

#[allow(dead_code)]
fn _unused_path_type(_: &PathBuf) {}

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
}
