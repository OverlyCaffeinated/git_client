//! Branch integration and conflict-recovery operations (GIT-76).
//!
//! Merge, rebase, rename, continue and abort are thin wrappers over the git CLI.
//! Every mutation goes through [`crate::util::run_git`] (or
//! [`crate::util::run_git_no_editor`] for `--continue`), so the shared
//! `GIT_TERMINAL_PROMPT=0` guardrail applies and an editor can never hang the
//! desktop app. Conflicts are normal outcomes here: they map to
//! [`GitErrorKind::Conflict`] and leave the operation state files in place so
//! `RepoSnapshot.operation` can drive the in-progress banner.

use std::path::Path;

use crate::error::{GitError, GitErrorKind, Result};
use crate::util::{run_git, run_git_checked, run_git_no_editor};
use crate::GitRepo;

/// Reject blank names and leading dashes (option injection) before touching git.
fn validate_arg(name: &str, action: &str) -> Result<()> {
    if name.trim().is_empty() || name.starts_with('-') {
        return Err(GitError::new(
            GitErrorKind::BranchNotFound,
            format!("Enter a valid ref to {action}."),
        ));
    }
    Ok(())
}

/// True when `full_ref` exists (same helper semantics as `branches.rs`).
fn ref_exists(root: &Path, full_ref: &str) -> bool {
    run_git_checked(root, ["show-ref", "--verify", "--quiet", full_ref])
        .map(|out| out.status.success())
        .unwrap_or(false)
}

/// Resolve a local branch (`feature`) or remote-tracking branch
/// (`origin/feature`) to a full ref. Returning the full ref avoids git's
/// branch/tag ambiguity warnings and keeps path-like names literal after `--`.
fn integration_ref(root: &Path, name: &str) -> Result<String> {
    let local = format!("refs/heads/{name}");
    if ref_exists(root, &local) {
        return Ok(local);
    }
    let remote = format!("refs/remotes/{name}");
    if ref_exists(root, &remote) {
        return Ok(remote);
    }
    Err(GitError::new(
        GitErrorKind::BranchNotFound,
        format!("Branch '{name}' no longer exists. Choose a local or remote branch."),
    ))
}

/// Convert a failed integration command into a `Conflict` when git reported
/// (or left behind) one, with an actionable recovery message.
fn map_conflict(repo: &GitRepo, err: GitError, action: &str) -> GitError {
    let details = err.details.clone().unwrap_or_default();
    let lower = format!("{details} {}", err.message).to_lowercase();
    // A dirty worktree makes git refuse before starting; there is no operation
    // to Continue/Abort then. Only a real in-progress operation earns the
    // banner-style recovery message.
    let operation_in_progress = repo.current_operation().ok().flatten().is_some();
    if operation_in_progress
        && (err.kind == GitErrorKind::Conflict
            || lower.contains("conflict")
            || lower.contains("could not apply"))
    {
        GitError::with_details(
            GitErrorKind::Conflict,
            format!(
                "The {action} stopped with conflicts. Resolve the conflicting files in Changes, then Continue or Abort from the banner."
            ),
            details,
        )
    } else {
        err
    }
}

fn run_mapped(repo: &GitRepo, args: &[&str], action: &str, no_editor: bool) -> Result<()> {
    let root = repo.root();
    let outcome = if no_editor {
        run_git_no_editor(root, args)
    } else {
        run_git(root, args)
    };
    match outcome {
        Ok(_) => Ok(()),
        Err(err) => Err(map_conflict(repo, err, action)),
    }
}

impl GitRepo {
    /// Merge `name` (a local branch or a remote-tracking branch such as
    /// `origin/main`) into the checked-out branch.
    ///
    /// `--no-edit` keeps git from opening an editor for the merge commit;
    /// `--no-ff` is opt-in from the confirmation dialog. A conflicting merge
    /// surfaces as `GitErrorKind::Conflict` while leaving `MERGE_HEAD` behind.
    pub fn merge_branch(&self, name: &str, no_fast_forward: bool) -> Result<()> {
        validate_arg(name, "merge")?;
        let root = self.root();
        let target = integration_ref(root, name)?;
        // Keep the full ref as the merge argument (unambiguous, literal after
        // `--`) but set the commit subject to the short name the user chose;
        // otherwise git writes "Merge branch 'refs/heads/name'".
        let subject = format!("Merge branch '{name}'");
        let mut args = vec!["merge", "--no-edit"];
        if no_fast_forward {
            args.push("--no-ff");
        }
        args.push("-m");
        args.push(subject.as_str());
        args.push("--");
        args.push(target.as_str());
        run_mapped(self, &args, "merge", false)
    }

    /// Rebase the checked-out branch onto `name` (local or remote-tracking).
    /// Conflicts map to `GitErrorKind::Conflict` and leave rebase state behind.
    pub fn rebase_branch(&self, onto: &str) -> Result<()> {
        validate_arg(onto, "rebase onto")?;
        let root = self.root();
        let target = integration_ref(root, onto)?;
        run_mapped(self, &["rebase", "--", target.as_str()], "rebase", false)
    }

    /// Rename a local branch with `git branch -m`. The old name must exist and
    /// the new one must satisfy `git check-ref-format refs/heads/<newName>`;
    /// neither is allowed to begin with a dash.
    pub fn rename_branch(&self, old_name: &str, new_name: &str) -> Result<()> {
        validate_arg(old_name, "rename")?;
        validate_arg(new_name, "rename to")?;
        let root = self.root();
        let old_ref = format!("refs/heads/{old_name}");
        if !ref_exists(root, &old_ref) {
            return Err(GitError::new(
                GitErrorKind::BranchNotFound,
                format!("Branch '{old_name}' no longer exists."),
            ));
        }
        let new_ref = format!("refs/heads/{new_name}");
        let outcome = run_git_checked(root, ["check-ref-format", new_ref.as_str()])?;
        if !outcome.status.success() {
            return Err(GitError::with_details(
                GitErrorKind::Other,
                "That branch name is not valid. Avoid spaces, '..', '~', '^', ':' and '*'.",
                String::from_utf8_lossy(&outcome.stderr).trim().to_string(),
            ));
        }
        if ref_exists(root, &new_ref) {
            return Err(GitError::new(
                GitErrorKind::BranchExists,
                format!("A branch named '{new_name}' already exists."),
            ));
        }
        run_git(root, ["branch", "-m", "--", old_name, new_name])?;
        Ok(())
    }

    /// Continue the operation detected in this worktree. `GIT_EDITOR=true`
    /// makes `merge --continue` / `rebase --continue` non-interactive.
    pub fn continue_operation(&self) -> Result<()> {
        let operation = self.current_operation()?.ok_or_else(|| {
            GitError::new(
                GitErrorKind::Other,
                "There is no operation in progress to continue.",
            )
        })?;
        let verb = match operation {
            crate::model::RepoOperation::Merge => "merge",
            crate::model::RepoOperation::Rebase => "rebase",
            crate::model::RepoOperation::CherryPick => "cherry-pick",
            crate::model::RepoOperation::Revert => "revert",
        };
        run_mapped(self, &[verb, "--continue"], "continue", true)
    }

    /// Abort the operation detected in this worktree, restoring the pre-operation
    /// state. No editor is involved.
    pub fn abort_operation(&self) -> Result<()> {
        let operation = self.current_operation()?.ok_or_else(|| {
            GitError::new(
                GitErrorKind::Other,
                "There is no operation in progress to abort.",
            )
        })?;
        let verb = match operation {
            crate::model::RepoOperation::Merge => "merge",
            crate::model::RepoOperation::Rebase => "rebase",
            crate::model::RepoOperation::CherryPick => "cherry-pick",
            crate::model::RepoOperation::Revert => "revert",
        };
        run_git(self.root(), [verb, "--abort"])?;
        Ok(())
    }
}
