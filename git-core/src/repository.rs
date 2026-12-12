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
        let branch = run_git_checked(self.root(), ["symbolic-ref", "--quiet", "--short", "HEAD"])
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());

        let detached = branch.is_none();

        let commit = run_git_checked(self.root(), ["rev-parse", "HEAD"])
            .ok()
            .filter(|o| o.status.success())
            .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string());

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

        // An unborn HEAD has no commits, refs or status entries to walk.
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
        let branches = if head.unborn {
            Vec::new()
        } else {
            self.list_branches()?
        };
        let remote_branches = if head.unborn {
            Vec::new()
        } else {
            self.list_remote_branches()?
        };
        let tags = if head.unborn {
            Vec::new()
        } else {
            self.list_tags()?
        };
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
