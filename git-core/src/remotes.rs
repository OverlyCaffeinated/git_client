//! Remote synchronisation: fetch, pull and push (GIT-50).
//!
//! Every command here goes through [`crate::util::run_git`], so it inherits the
//! shared `GIT_TERMINAL_PROMPT=0` guardrail: a desktop app can never hang on an
//! interactive credential prompt. Failures are translated into the unified
//! [`GitError`] model with actionable messages.

use std::path::Path;

use crate::error::{GitError, GitErrorKind, Result};
use crate::util::{run_git, run_git_checked, run_git_text};
use crate::GitRepo;

/// Short name of the checked-out branch, or `None` for a detached/unborn HEAD.
/// `--short` can return `heads/<name>` on a tag/branch name collision, which is
/// why the prefix is stripped here as in `branches.rs`.
fn current_branch(root: &Path) -> Option<String> {
    let full = run_git_checked(root, ["symbolic-ref", "--quiet", "--short", "HEAD"])
        .ok()
        .filter(|out| out.status.success())
        .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
        .filter(|name| !name.is_empty())?;
    Some(
        full.strip_prefix("heads/")
            .or_else(|| full.strip_prefix("refs/heads/"))
            .unwrap_or(&full)
            .to_string(),
    )
}

/// Full upstream ref (`refs/remotes/origin/main`) for `branch`, if configured.
/// A non-zero exit from `rev-parse --quiet` simply means "no upstream".
fn upstream_of(root: &Path, branch: &str) -> Option<String> {
    let spec = format!("{}@{{upstream}}", branch);
    run_git_checked(
        root,
        [
            "rev-parse",
            "--quiet",
            "--symbolic-full-name",
            spec.as_str(),
        ],
    )
    .ok()
    .filter(|out| out.status.success())
    .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
    .filter(|name| !name.is_empty())
}

/// Names of all configured remotes, in `git remote` order.
fn remote_names(root: &Path) -> Vec<String> {
    run_git_text(root, ["remote"])
        .unwrap_or_default()
        .lines()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string)
        .collect()
}

/// Require a real branch: pull and push are meaningless on an unborn HEAD or
/// a detached HEAD (there is no branch to integrate into / update).
fn require_branch(repo: &GitRepo, action: &str) -> Result<String> {
    let head = repo.head_info()?;
    if head.unborn || head.detached {
        return Err(GitError::new(
            GitErrorKind::DetachedHead,
            format!(
                "Cannot {action} while HEAD is {}. Check out a local branch first.",
                if head.unborn {
                    "unborn (no commits yet)"
                } else {
                    "detached"
                }
            ),
        ));
    }
    current_branch(repo.root()).ok_or_else(|| {
        GitError::new(
            GitErrorKind::DetachedHead,
            format!("Cannot {action} while HEAD is detached. Check out a local branch first."),
        )
    })
}

impl GitRepo {
    /// Fetch all remotes and prune stale remote-tracking branches.
    ///
    /// Git silently succeeds when no remote exists, so the guardrail is checked
    /// explicitly to give the user an actionable error instead.
    pub fn fetch(&self) -> Result<()> {
        let root = self.root();
        if remote_names(root).is_empty() {
            return Err(GitError::new(
                GitErrorKind::Network,
                "No remote is configured. Add one with 'git remote add origin <url>', then fetch again.",
            ));
        }
        run_git(root, ["fetch", "--all", "--prune"])?;
        Ok(())
    }

    /// Integrate the current branch's upstream.
    ///
    /// Plain `git pull` is used deliberately so the user's `pull.ff` /
    /// `pull.rebase` and `branch.<name>.rebase` settings are honoured. Merge and
    /// rebase conflicts surface as [`GitErrorKind::Conflict`] via
    /// [`GitError::from_command`].
    pub fn pull(&self) -> Result<()> {
        let branch = require_branch(self, "pull")?;
        let root = self.root();
        if upstream_of(root, &branch).is_none() {
            return Err(GitError::new(
                GitErrorKind::Network,
                format!(
                    "Branch '{branch}' has no upstream tracking branch. Push it with 'git push -u <remote> {branch}' or set an upstream before pulling."
                ),
            ));
        }
        run_git(root, ["pull"])?;
        Ok(())
    }

    /// Publish the current branch.
    ///
    /// An existing upstream is used as-is; otherwise the first push sets one up
    /// against `origin` (or the sole configured remote) so a new local branch
    /// needs only a single click. Non-fast-forward rejections are translated
    /// into a network error by [`GitError::from_command`].
    pub fn push(&self) -> Result<()> {
        let branch = require_branch(self, "push")?;
        let root = self.root();

        if upstream_of(root, &branch).is_some() {
            run_git(root, ["push"])?;
            return Ok(());
        }

        let remotes = remote_names(root);
        let remote = if remotes.iter().any(|name| name == "origin") {
            "origin".to_string()
        } else if remotes.len() == 1 {
            remotes[0].clone()
        } else if remotes.is_empty() {
            return Err(GitError::new(
                GitErrorKind::Network,
                "No remote is configured. Add one with 'git remote add origin <url>' before pushing.",
            ));
        } else {
            return Err(GitError::new(
                GitErrorKind::Network,
                format!(
                    "Branch '{branch}' has no upstream and multiple remotes are configured, none named 'origin'. Rename one to 'origin' or set an upstream with 'git branch --set-upstream-to=<remote>/{branch}'."
                ),
            ));
        };

        run_git(root, ["push", "-u", remote.as_str(), branch.as_str()])?;
        Ok(())
    }
}
