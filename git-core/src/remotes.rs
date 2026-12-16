//! Remote synchronisation: fetch, pull and push (GIT-50).
//!
//! Every command here goes through [`crate::util::run_git`], so it inherits the
//! shared `GIT_TERMINAL_PROMPT=0` guardrail: a desktop app can never hang on an
//! interactive credential prompt. Failures are translated into the unified
//! [`GitError`] model with actionable messages.

use std::path::Path;

use serde::{Deserialize, Serialize};

use crate::error::{GitError, GitErrorKind, Result};
use crate::model::OperationOutcome;
use crate::util::{run_git, run_git_checked, run_git_no_editor, run_git_text};
use crate::GitRepo;

/// How `pull_repo` integrates the upstream branch (GIT-91).
///
/// The wire values are kebab-case so both hosts deserialize the same strict
/// four-value enum — an arbitrary user string can never become a git flag.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum PullStrategy {
    /// Honour the repository/global `pull.rebase` / `pull.ff` config (plain
    /// `git pull`). This is also what an absent/null strategy means.
    #[default]
    Default,
    /// Always create a merge commit: `git pull --no-rebase`.
    Merge,
    /// Replay local commits on top of upstream: `git pull --rebase`.
    Rebase,
    /// Refuse anything but a fast-forward: `git pull --ff-only`.
    FfOnly,
}

impl PullStrategy {
    /// The single git flag for an explicit strategy. `None` means "no flag",
    /// i.e. fall back to Git's own `pull.*` configuration.
    pub fn as_arg(self) -> Option<&'static str> {
        match self {
            Self::Default => None,
            Self::Merge => Some("--no-rebase"),
            Self::Rebase => Some("--rebase"),
            Self::FfOnly => Some("--ff-only"),
        }
    }

    /// Human-readable name used in the completion message and UI tooltips.
    pub fn label(self) -> &'static str {
        match self {
            Self::Default => "Git Config Default",
            Self::Merge => "Merge",
            Self::Rebase => "Rebase",
            Self::FfOnly => "Fast-Forward Only",
        }
    }
}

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

/// The actual pull, shared by the legacy `GitRepo::pull` and [`pull_repo`].
///
/// Both the detached/unborn HEAD and missing upstream guards live here so every
/// entry point returns the same friendly error. `run_git_no_editor` inherits
/// `GIT_TERMINAL_PROMPT=0` from the shared command builder and adds
/// `GIT_EDITOR=true`, so a `--no-rebase` merge can never hang waiting for a
/// commit-message editor in a desktop app.
fn run_pull(repo: &GitRepo, strategy: Option<PullStrategy>) -> Result<()> {
    let branch = require_branch(repo, "pull")?;
    let root = repo.root();
    if upstream_of(root, &branch).is_none() {
        return Err(GitError::new(
            GitErrorKind::Network,
            format!(
                "Branch '{branch}' has no upstream tracking branch. Push it with 'git push -u <remote> {branch}' or set an upstream before pulling."
            ),
        ));
    }
    match strategy.unwrap_or_default().as_arg() {
        Some(flag) => run_git_no_editor(root, ["pull", flag])?,
        None => run_git_no_editor(root, ["pull"])?,
    };
    Ok(())
}

/// Pull the current branch's upstream with an explicit strategy (GIT-91).
///
/// `None` and [`PullStrategy::Default`] both mean "plain `git pull`", so older
/// callers keep Git's configured behaviour. Only literal flags chosen by
/// [`PullStrategy::as_arg`] ever reach the command line; the enum is deserialized
/// strictly from the four kebab-case wire values on both hosts.
///
/// A merge/rebase conflict is a *normal* outcome here: the operation state is
/// deliberately left in place for the existing Continue/Abort banner and the
/// caller reports it as [`OperationOutcome::Conflicts`]. A Git-classified
/// "conflict" that left no operation behind (dirty worktree, unconfigured
/// divergent branches) is a pre-flight refusal, so the full error — including
/// `details` listing the blocking files — is propagated as `Err`.
pub fn pull_repo(repo_path: &Path, strategy: Option<PullStrategy>) -> Result<OperationOutcome> {
    GitRepo::open(repo_path)?.pull_with_strategy(strategy)
}

impl GitRepo {
    /// Pull with an explicit strategy on an already-open repo. Host commands
    /// call this directly so the repo root is opened only once (they also need
    /// it for the watcher baseline).
    pub fn pull_with_strategy(&self, strategy: Option<PullStrategy>) -> Result<OperationOutcome> {
        let label = strategy.unwrap_or_default();
        match run_pull(self, strategy) {
            Ok(()) => Ok(OperationOutcome::Completed {
                message: format!("Pulled using the {} strategy.", label.label()),
            }),
            Err(err)
                if err.kind == GitErrorKind::Conflict
                    && self.current_operation().ok().flatten().is_some() =>
            {
                Ok(OperationOutcome::Conflicts {
                    message: err.friendly(),
                })
            }
            Err(err) => Err(err),
        }
    }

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

    /// Integrate the current branch's upstream, honouring the user's Git
    /// configuration (`pull.ff` / `pull.rebase` / `branch.<name>.rebase`).
    ///
    /// Kept for callers that want the original void-shaped API. New callers
    /// should use [`pull_repo`], which reports a conflict as a normal
    /// [`OperationOutcome::Conflicts`] outcome instead of an error so the UI can
    /// refresh the in-progress banner while still showing one clear toast.
    pub fn pull(&self) -> Result<()> {
        run_pull(self, None)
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pull_strategy_uses_only_literal_git_flags() {
        assert_eq!(PullStrategy::Default.as_arg(), None);
        assert_eq!(None::<PullStrategy>.unwrap_or_default().as_arg(), None);
        assert_eq!(PullStrategy::Merge.as_arg(), Some("--no-rebase"));
        assert_eq!(PullStrategy::Rebase.as_arg(), Some("--rebase"));
        assert_eq!(PullStrategy::FfOnly.as_arg(), Some("--ff-only"));
    }

    #[test]
    fn pull_strategy_deserializes_strictly_from_kebab_case() {
        for (strategy, wire) in [
            (PullStrategy::Default, "default"),
            (PullStrategy::Merge, "merge"),
            (PullStrategy::Rebase, "rebase"),
            (PullStrategy::FfOnly, "ff-only"),
        ] {
            assert_eq!(serde_json::to_string(&strategy).unwrap(), format!("\"{wire}\""));
            assert_eq!(
                serde_json::from_str::<PullStrategy>(&format!("\"{wire}\"")).unwrap(),
                strategy
            );
        }
        // Arbitrary user text can never turn into a git flag.
        for bad in ["\"--rebase\"", "\"force-push\"", "\"FF_ONLY\"", "null", "3"] {
            assert!(
                serde_json::from_str::<PullStrategy>(bad).is_err(),
                "must reject {bad}"
            );
        }
    }
}
