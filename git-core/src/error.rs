//! Unified Git error model (GIT-25).
//!
//! Every fallible operation in `git-core` returns this single error type so the
//! UI can translate failures into actionable, user-friendly notifications with
//! expandable raw details. No raw `git` stderr is ever shown to the user as-is.

use std::fmt;
use std::process::Output;

use serde::Serialize;

/// Coarse classification used by the UI to pick an icon, title and recovery hint.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum GitErrorKind {
    NotARepository,
    InvalidPath,
    GitCommand,
    Io,
    MissingIdentity,
    BranchExists,
    BranchNotFound,
    ActiveBranch,
    Unmerged,
    Conflict,
    DetachedHead,
    NothingToCommit,
    Network,
    Other,
}

impl GitErrorKind {
    pub fn as_str(&self) -> &'static str {
        match self {
            Self::NotARepository => "notARepository",
            Self::InvalidPath => "invalidPath",
            Self::GitCommand => "gitCommand",
            Self::Io => "io",
            Self::MissingIdentity => "missingIdentity",
            Self::BranchExists => "branchExists",
            Self::BranchNotFound => "branchNotFound",
            Self::ActiveBranch => "activeBranch",
            Self::Unmerged => "unmerged",
            Self::Conflict => "conflict",
            Self::DetachedHead => "detachedHead",
            Self::NothingToCommit => "nothingToCommit",
            Self::Network => "network",
            Self::Other => "other",
        }
    }
}

#[derive(Debug, Clone)]
pub struct GitError {
    pub kind: GitErrorKind,
    /// User-friendly, actionable summary.
    pub message: String,
    /// Raw git output (stderr/stdout) for the "Show details" expander.
    pub details: Option<String>,
}

impl GitError {
    pub fn new(kind: GitErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
            details: None,
        }
    }

    pub fn with_details(
        kind: GitErrorKind,
        message: impl Into<String>,
        details: impl Into<String>,
    ) -> Self {
        Self {
            kind,
            message: message.into(),
            details: Some(details.into()),
        }
    }

    pub fn io(err: std::io::Error) -> Self {
        Self::with_details(
            GitErrorKind::Io,
            "Could not run Git. Make sure Git is installed and on your PATH.",
            err.to_string(),
        )
    }

    /// Build an error from a failed `git` invocation, translating common
    /// failure modes into actionable messages while retaining raw details.
    pub fn from_command(args: &[&str], output: &Output) -> Self {
        // Git is inconsistent about which stream carries the useful message:
        // fetch progress goes to stderr, but merge conflict reports ("CONFLICT
        // (content)", "Automatic merge failed") go to stdout. Classify from
        // both so a pull conflict is never mistaken for a generic failure.
        let stderr = String::from_utf8_lossy(&output.stderr);
        let stdout = String::from_utf8_lossy(&output.stdout);
        let combined = format!("{}\n{}", stderr.trim(), stdout.trim());
        let combined = combined.trim();
        let lower = combined.to_lowercase();

        let (kind, message) = if lower.contains("not a git repository")
            || lower.contains("cannot find git directory")
        {
            (
                GitErrorKind::NotARepository,
                "This folder is not a Git repository. Choose a folder containing a .git directory.",
            )
        } else if lower.contains("could not find repository")
            || lower.contains("no such file or directory")
        {
            (
                GitErrorKind::InvalidPath,
                "The repository path could not be found. It may have been moved or deleted.",
            )
        } else if lower.contains("unable to auto-detect email")
            || lower.contains("empty ident name")
            || lower.contains("user.email")
            || lower.contains("user.name")
        {
            (
                GitErrorKind::MissingIdentity,
                "Git needs an author identity. Configure user.name and user.email in your Git settings, then try again.",
            )
        } else if lower.contains("already exists") || lower.contains("a branch named") {
            (
                GitErrorKind::BranchExists,
                "A branch or ref with that name already exists. Choose a different name.",
            )
        } else if lower.contains("did not match any") || lower.contains("unknown revision") {
            (
                GitErrorKind::BranchNotFound,
                "The branch, tag or commit could not be found. It may have been deleted or renamed.",
            )
        } else if lower.contains("cannot delete branch") || lower.contains("checked out at") {
            (
                GitErrorKind::ActiveBranch,
                "You cannot delete the branch that is currently checked out. Switch to another branch first.",
            )
        } else if lower.contains("not fully merged") || lower.contains("would be lost") {
            (
                GitErrorKind::Unmerged,
                "This branch contains commits that are not merged yet. Use force delete only if you are sure you want to discard them.",
            )
        } else if lower.contains("need to specify how to reconcile divergent branches")
            || lower.contains("reconcile divergent branches")
        {
            (
                GitErrorKind::Conflict,
                "Your branch and its upstream have diverged. Set 'git config pull.rebase true' to rebase or 'git config pull.rebase false' to merge, then pull again.",
            )
        } else if lower.contains("automatic merge failed")
            || lower.contains("merge conflict")
            || lower.contains("conflict (content)")
            || (lower.contains("could not apply") && lower.contains("rebase"))
        {
            // A pull that stops mid-merge/rebase is a different recovery to a
            // checkout blocked by dirty files, even though both are conflicts.
            (
                GitErrorKind::Conflict,
                "The pull introduced merge conflicts. Resolve the conflicting files, then commit or continue the rebase.",
            )
        } else if lower.contains("conflict")
            || lower.contains("would be overwritten by")
            || lower.contains("unmerged files")
        {
            (
                GitErrorKind::Conflict,
                "The operation was blocked by uncommitted changes. Commit or stash them first.",
            )
        } else if lower.contains("nothing to commit") || lower.contains("no changes added") {
            (
                GitErrorKind::NothingToCommit,
                "There are no staged changes to commit. Stage at least one file first.",
            )
        } else if lower.contains("no remote")
            || lower.contains("no such remote")
        {
            (
                GitErrorKind::Network,
                "No remote is configured for this repository. Add one with 'git remote add origin <url>' first.",
            )
        } else if lower.contains("no upstream")
            || lower.contains("no tracking information")
            || lower.contains("has no upstream branch")
        {
            (
                GitErrorKind::Network,
                "The current branch has no upstream branch. Push it with 'git push -u <remote> <branch>' or set an upstream before pulling.",
            )
        } else if lower.contains("not possible to fast-forward")
            || lower.contains("cannot fast-forward")
            || lower.contains("can't fast-forward")
        {
            // GIT-91: `git pull --ff-only` refuses a diverged branch without
            // creating a merge/rebase operation, so this is a clean failure
            // with a next-step suggestion rather than a conflict.
            (
                GitErrorKind::GitCommand,
                "The pull could not fast-forward because the branch has diverged. Choose Pull (Merge) or Pull (Rebase), then try again.",
            )
        } else if lower.contains("non-fast-forward")
            || lower.contains("updates were rejected")
            || lower.contains("failed to push some refs")
            || lower.contains("fetch first")
        {
            (
                GitErrorKind::Network,
                "The push was rejected because the remote branch has newer commits. Pull those changes first, then push again.",
            )
        } else if lower.contains("could not resolve host")
            || lower.contains("authentication failed")
            || lower.contains("permission denied")
            || lower.contains("repository not found")
            || lower.contains("ssl")
            || lower.contains("unreachable")
            || lower.contains("could not read username")
            || lower.contains("could not read password")
            || lower.contains("terminal prompts disabled")
            || lower.contains("does not appear to be a git repository")
            || lower.contains("timed out")
            || lower.contains("connection refused")
        {
            (
                GitErrorKind::Network,
                "The remote operation failed. Check your network connection and credentials, then try again.",
            )
        } else if lower.contains("detached head") {
            (
                GitErrorKind::DetachedHead,
                "This action is not available while HEAD is detached. Create a branch from this commit first.",
            )
        } else {
            (
                GitErrorKind::GitCommand,
                "Git could not complete the operation. Expand the details for the raw error.",
            )
        };

        let details = format!("git {}\n{}", args.join(" "), combined);
        Self::with_details(kind, message, details)
    }

    /// Short actionable hint shown under the message in a toast.
    pub fn hint(&self) -> Option<&'static str> {
        match self.kind {
            GitErrorKind::NotARepository | GitErrorKind::InvalidPath => {
                Some("Choose a valid repository folder and try again.")
            }
            GitErrorKind::MissingIdentity => Some(
                "Run: git config user.name \"Your Name\" and git config user.email you@example.com",
            ),
            GitErrorKind::ActiveBranch => Some("Switch branches, then delete this one."),
            GitErrorKind::Unmerged => Some("Review the commits, then confirm force delete."),
            GitErrorKind::Conflict => {
                let lower = self.message.to_lowercase();
                if lower.contains("diverged") {
                    Some("Choose rebase or merge in your Git settings, then pull again.")
                } else if lower.contains("stash conflicts") {
                    // The stash message already explains how to recover; avoid
                    // appending a conflicting "commit or stash first" hint.
                    Some("Resolve them in the Changes panel, then retry.")
                } else if lower.contains("pull") {
                    Some("Resolve the conflicting files, then commit or continue the rebase.")
                } else if lower.contains("resolve")
                    || lower.contains("--abort")
                    || lower.contains("continue")
                    || lower.contains("stash conflicts")
                {
                    // The message already tells the user how to recover from a
                    // real conflict; a "commit or stash first" hint would be
                    // contradictory (e.g. cherry-pick/revert/stash conflicts).
                    Some("Resolve them in the Changes panel, then retry.")
                } else {
                    Some("Commit or stash your changes first.")
                }
            }
            GitErrorKind::Network => Some("Verify credentials and connectivity."),
            GitErrorKind::NothingToCommit => {
                if self.message.to_lowercase().contains("untracked") {
                    Some("Enable 'Include untracked files' or stage them first.")
                } else {
                    Some("Stage files in the Working Changes panel.")
                }
            }
            _ => None,
        }
    }

    pub fn friendly(&self) -> String {
        match &self.hint() {
            Some(hint) => format!("{} {}", self.message, hint),
            None => self.message.clone(),
        }
    }
}

impl fmt::Display for GitError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.friendly())
    }
}

impl std::error::Error for GitError {}

impl Serialize for GitError {
    fn serialize<S>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error>
    where
        S: serde::Serializer,
    {
        use serde::ser::SerializeStruct;
        let mut s = serializer.serialize_struct("GitError", 5)?;
        s.serialize_field("kind", self.kind.as_str())?;
        s.serialize_field("message", &self.message)?;
        s.serialize_field("hint", &self.hint())?;
        s.serialize_field("details", &self.details)?;
        s.serialize_field("friendly", &self.friendly())?;
        s.end()
    }
}

pub type Result<T> = std::result::Result<T, GitError>;

#[cfg(test)]
mod tests {
    use std::process::Command;

    use super::*;

    /// Build a failed-command output without relying on a real git failure.
    /// `from_command` classifies from the captured text, not the exit status.
    fn failure(stderr: &str) -> GitError {
        let status = Command::new("git")
            .arg("--version")
            .output()
            .expect("git must be installed")
            .status;
        GitError::from_command(
            &["checkout", "main"],
            &Output {
                status,
                stdout: Vec::new(),
                stderr: stderr.as_bytes().to_vec(),
            },
        )
    }

    #[test]
    fn checkout_overwrite_and_unmerged_files_are_conflicts() {
        let overwrite = failure(
            "error: Your local changes to the following files would be overwritten by checkout:\n\tfile.txt\nPlease commit your changes or stash them before you switch branches.",
        );
        assert_eq!(overwrite.kind, GitErrorKind::Conflict);
        assert_eq!(overwrite.hint(), Some("Commit or stash your changes first."));

        let unmerged = failure(
            "error: Committing is not possible because you have unmerged files.\nhint: Fix them up in the work tree, and then use 'git add/rm <file>'.",
        );
        assert_eq!(unmerged.kind, GitErrorKind::Conflict);
    }

    #[test]
    fn generic_refname_error_is_not_branch_exists() {
        let invalid = failure("fatal: refname 'refs/heads/feature..x' is invalid");
        assert_ne!(invalid.kind, GitErrorKind::BranchExists);
        assert_eq!(invalid.kind, GitErrorKind::GitCommand);

        let exists = failure("fatal: a branch named 'feature' already exists");
        assert_eq!(exists.kind, GitErrorKind::BranchExists);
    }

    /// Remote sync failures must be actionable, not raw git stderr (GIT-50).
    #[test]
    fn remote_failures_are_classified_as_network_errors() {
        let cases = [
            (
                "fatal: 'origin' does not appear to be a git repository\nhint: Did you run 'git remote add'?",
                "remote",
            ),
            (
                "fatal: The current branch main has no upstream branch.",
                "upstream",
            ),
            (
                "error: failed to push some refs to '/tmp/remote.git'\nhint: Updates were rejected because the tip of your current branch is behind\nhint: its remote counterpart (non-fast-forward)",
                "rejected",
            ),
            (
                "fatal: unable to access 'https://example.invalid/repo.git': Could not resolve host: example.invalid",
                "host",
            ),
            (
                "fatal: could not read Username for 'https://example.invalid': terminal prompts disabled",
                "credentials",
            ),
            (
                "fatal: could not read Password for 'https://user@example.invalid': terminal prompts disabled",
                "password prompt",
            ),
        ];
        for (stderr, label) in cases {
            let err = failure(stderr);
            assert_eq!(err.kind, GitErrorKind::Network, "case: {label}");
            assert!(err.message.len() > 20, "case: {label}");
            assert!(err.hint().is_some(), "case: {label}");
        }
    }

    /// `git pull` prints fetch progress to stderr but the actual CONFLICT
    /// report to stdout; both streams must feed the classifier.
    #[test]
    fn merge_conflicts_on_stdout_are_classified_from_both_streams() {
        let status = Command::new("git")
            .arg("--version")
            .output()
            .expect("git must be installed")
            .status;
        let err = GitError::from_command(
            &["pull"],
            &Output {
                status,
                stdout: b"Auto-merging base.txt\nCONFLICT (content): Merge conflict in base.txt\nAutomatic merge failed; fix conflicts and then commit the result.".to_vec(),
                stderr: b"From /tmp/remote\n   abcdef0..1234567  master -> origin/master".to_vec(),
            },
        );
        assert_eq!(err.kind, GitErrorKind::Conflict);
        assert!(err.details.expect("details").contains("CONFLICT"));
    }

    /// GIT-91: a refused fast-forward is a clean, actionable failure and never
    /// leaves merge/rebase state behind, so it must not be a conflict.
    #[test]
    fn refused_fast_forward_is_an_actionable_non_conflict_error() {
        let err = failure("fatal: Not possible to fast-forward, aborting.");
        assert_eq!(err.kind, GitErrorKind::GitCommand);
        assert!(err.message.contains("fast-forward"), "{}", err.message);
        assert!(err.message.contains("Merge"), "{}", err.message);
        assert!(!err.message.to_lowercase().contains("conflict"));
    }

    #[test]
    fn pull_merge_conflicts_are_conflicts_with_a_resolution_hint() {
        let err = failure(
            "Auto-merging a.txt\nCONFLICT (content): Merge conflict in a.txt\nAutomatic merge failed; fix conflicts and then commit the result.",
        );
        assert_eq!(err.kind, GitErrorKind::Conflict);
        let hint = err.hint().expect("conflict hint");
        assert!(
            hint.to_lowercase().contains("resolve"),
            "hint should explain how to recover: {hint}"
        );

        // Modern Git refuses a divergent pull until the user chooses a
        // reconciliation strategy; that is actionable, not a generic error.
        let divergent = failure(
            "hint: You have divergent branches and need to specify how to reconcile them.\nfatal: Need to specify how to reconcile divergent branches.",
        );
        assert_eq!(divergent.kind, GitErrorKind::Conflict);
        assert!(divergent.message.contains("diverged"));
        assert!(divergent.hint().unwrap_or("").contains("rebase or merge"));
    }
}
