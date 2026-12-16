//! `git-core` — a UI-agnostic library for inspecting and mutating local Git
//! repositories. Implemented on top of the installed `git` CLI so credential
//! helpers, commit hooks and all ref formats behave exactly as developers expect.
//!
//! The whole crate returns one [`error::GitError`] type, which the UI translates
//! into actionable notifications (GIT-25).

pub mod activity;
pub mod blame;
pub mod branches;
pub mod commit;
pub mod conflicts;
pub mod diff;
pub mod editor_helper;
pub mod error;
pub mod graph;
pub mod history;
pub mod model;
pub mod operations;
pub mod reflog;
pub mod remotes;
pub mod repository;
pub mod staging;
pub mod stashes;
pub mod status;
pub mod submodules;
pub mod util;
pub mod watcher;
pub mod worktrees;

// GIT-94: the activity ring buffer is process-global and needs no `GitRepo`
// handle; both hosts expose these two functions as plain commands.
pub use activity::{clear_command_log, get_command_log, GitCommandLogEntry};
pub use blame::{get_file_blame, BlameCommitMeta, BlameLine, BlameResult};
pub use commit::{get_repo_commit_config, set_repo_identity};
pub use conflicts::{get_conflict_file, resolve_conflict_file, ConflictFileContent, ConflictKind, ConflictResolution};
pub use diff::{get_file_content_at_rev, DiffOptions, FileBlobContent};
pub use editor_helper::{maybe_run as maybe_run_editor_helper, run_editor_helper};
pub use error::{GitError, GitErrorKind, Result};
// GIT-86: per-file history commands (free-function form, like conflict reading).
// GIT-98: signature verification joins them as another read-only free function.
pub use history::{get_commit_signature, get_file_diff_at_commit, get_file_history};
pub use model::*;
// GIT-93: reflog reading is a free function (like file history/blame); the
// camelCase `ReflogEntry` model is exported by `pub use model::*` above.
pub use reflog::get_reflog;
// GIT-96: clone/init create a repository from scratch and return its canonical
// path; they are free functions (like `get_reflog`), not `GitRepo` methods.
pub use repository::{clone_repository, init_repository};
// GIT-95: submodule status/update are free functions (like reflog/remotes); the
// camelCase `SubmoduleInfo` model travels on both hosts via the RPC commands.
pub use submodules::{list_submodules, update_submodules, SubmoduleInfo};
// GIT-97: add a rule to the repository's .gitignore. Free function like reflog.
pub use staging::{add_to_gitignore, AddGitignoreResult};
// GIT-89 / GIT-90 / GIT-91: remote management, pull strategy and push options.
pub use remotes::{
    add_remote, fetch_repo, list_remotes, pull_repo, redact_credentials, remove_remote,
    set_branch_upstream, set_remote_url, PullStrategy, PushOptions, RemoteInfo,
};
// GIT-92: `TagDetails` is a camelCase model in `model.rs` (covered by the
// glob above); the `GitRepo::delete_tag` / `GitRepo::get_tag_details` methods
// live beside `create_tag` in `commit.rs` and are exposed by `pub mod commit`.
pub use watcher::{root_and_fingerprint, RepoWatcher, WatcherState};

use std::path::PathBuf;

/// A handle to one local repository. All operations are methods implemented in
/// the focused modules above; each is independently unit-testable.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitRepo {
    /// Path supplied by the user (may be a subdirectory of the work tree).
    pub path: PathBuf,
}
