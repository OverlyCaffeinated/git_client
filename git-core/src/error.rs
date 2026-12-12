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
        let raw = String::from_utf8_lossy(&output.stderr);
        let raw = raw.trim();
        let stdout = String::from_utf8_lossy(&output.stdout);
        let combined = if raw.is_empty() { stdout.trim() } else { raw };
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
        } else if lower.contains("already exists")
            || lower.contains("a branch named")
            || lower.contains("refname")
        {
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
        } else if lower.contains("conflict") {
            (
                GitErrorKind::Conflict,
                "The operation was blocked by uncommitted changes. Commit or stash them first.",
            )
        } else if lower.contains("nothing to commit") || lower.contains("no changes added") {
            (
                GitErrorKind::NothingToCommit,
                "There are no staged changes to commit. Stage at least one file first.",
            )
        } else if lower.contains("could not resolve host")
            || lower.contains("authentication failed")
            || lower.contains("permission denied")
            || lower.contains("repository not found")
            || lower.contains("ssl")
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
            GitErrorKind::Conflict => Some("Commit or stash your changes first."),
            GitErrorKind::Network => Some("Verify credentials and connectivity."),
            GitErrorKind::NothingToCommit => Some("Stage files in the Working Changes panel."),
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
