//! Linked worktree discovery (GIT-68) and lifecycle (GIT-68/77).
//!
//! `git worktree list --porcelain` is a metadata-only read of the worktree
//! registry: it does no commit walk and does not scan any working tree, so it is
//! cheap enough to run on every snapshot. The output is a sequence of blank-line
//! separated stanzas, e.g.
//!
//! ```text
//! worktree /path/to/main
//! HEAD <oid>
//! branch refs/heads/main
//!
//! worktree /path/to/linked
//! HEAD <oid>
//! detached
//! locked keep me
//! ```
//!
//! The main worktree is always emitted first; linked worktrees are emitted in a
//! deterministic (path-sorted) order by Git, and that order is preserved here.

use std::fs;
use std::path::{Component, Path, PathBuf};

use crate::error::{GitError, GitErrorKind, Result};
use crate::model::{CreateWorktreeOptions, WorktreeInfo};
use crate::util::{repo_root, run_git, run_git_checked, run_git_text};
use crate::GitRepo;

impl GitRepo {
    /// List every registered worktree of the repository, main worktree first.
    ///
    /// `is_current` is resolved against this handle's root by canonical path
    /// comparison (so macOS `/var` vs `/private/var` and symlinked roots match),
    /// with a lexical path comparison as a fallback for missing/prunable
    /// directories that cannot be canonicalized.
    pub fn list_worktrees(&self) -> Result<Vec<WorktreeInfo>> {
        let raw = run_git_text(self.root(), ["worktree", "list", "--porcelain"])?;
        let mut worktrees: Vec<WorktreeInfo> = raw
            .split("\n\n")
            .filter_map(parse_stanza)
            .collect();

        // Git emits the main worktree first. Keep that order: it is already
        // deterministic and matches the order users see in `git worktree list`.
        for (index, worktree) in worktrees.iter_mut().enumerate() {
            worktree.is_main = index == 0;
            worktree.is_current = same_path(Path::new(&worktree.path), self.root());
        }
        Ok(worktrees)
    }

    /// Create a linked worktree at `opts.target_path` and return its canonical
    /// path so the UI can immediately open it in a new tab (GIT-77).
    ///
    /// `git worktree add [--detach | -b <new_branch>] -- <target_path>
    /// [<start_point>]` is used verbatim: `--` keeps the destination from ever
    /// being parsed as an option, and both the branch name and start point are
    /// validated before they reach Git.
    pub fn create_worktree(&self, opts: &CreateWorktreeOptions) -> Result<String> {
        if opts.target_path.trim().is_empty() || opts.target_path.starts_with('-') {
            return Err(GitError::new(
                GitErrorKind::InvalidPath,
                "Enter a destination path that does not start with a dash.",
            ));
        }
        // Git resolves the destination relative to `self.root()` (`git -C <root>`),
        // so the pre-flight filesystem checks and the final canonicalization must
        // use the same resolved path rather than the process CWD.
        let requested = Path::new(&opts.target_path);
        let target = if requested.is_absolute() {
            requested.to_path_buf()
        } else {
            self.root().join(requested)
        };
        match fs::symlink_metadata(&target) {
            Ok(meta) => {
                if !meta.is_dir() {
                    return Err(GitError::new(
                        GitErrorKind::InvalidPath,
                        "The destination already exists and is not a directory.",
                    ));
                }
                // Git accepts an existing *empty* directory as a destination;
                // never overwrite an existing working tree.
                let mut entries = fs::read_dir(&target).map_err(GitError::io)?;
                if entries.next().is_some() {
                    return Err(GitError::new(
                        GitErrorKind::InvalidPath,
                        "The destination directory is not empty. Choose a different path.",
                    ));
                }
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(GitError::io(err)),
        }

        if let Some(name) = &opts.new_branch {
            validate_new_branch(self.root(), name)?;
        }
        if let Some(start) = &opts.start_point {
            validate_start_point(self.root(), start)?;
        }

        let mut args: Vec<String> = vec!["worktree".into(), "add".into()];
        if opts.new_branch.is_none() && opts.detach {
            args.push("--detach".into());
        }
        if let Some(name) = &opts.new_branch {
            args.push("-b".into());
            args.push(name.clone());
        }
        args.push("--".into());
        args.push(target.to_string_lossy().into_owned());
        if let Some(start) = &opts.start_point {
            args.push(start.clone());
        }
        run_git(self.root(), &args)?;

        // `git worktree add` writes a `.git` file into the destination, so the
        // directory now exists. Return Git's own top-level path: unlike
        // `fs::canonicalize` it never produces a Windows `\\?\` verbatim prefix,
        // and it matches `GitRepo::open` / `list_worktrees` on every OS.
        let canonical = repo_root(&target).unwrap_or_else(|_| target.clone());
        Ok(canonical.to_string_lossy().into_owned())
    }

    /// Remove a registered, linked (non-main, non-current) worktree. Rejecting
    /// arbitrary paths keeps this from becoming a general-purpose directory
    /// deletion command (GIT-77).
    pub fn remove_worktree(&self, worktree_path: &str, force: bool) -> Result<()> {
        let entry = require_linked(self, worktree_path, true)?;
        let mut args: Vec<String> = vec!["worktree".into(), "remove".into()];
        if force {
            args.push("--force".into());
        }
        args.push("--".into());
        args.push(entry.path.clone());
        run_git(self.root(), &args)?;
        Ok(())
    }

    /// Lock a registered linked worktree, with an optional human-readable
    /// reason that Git shows in `worktree list --porcelain` (GIT-77).
    pub fn lock_worktree(&self, worktree_path: &str, reason: Option<&str>) -> Result<()> {
        let entry = require_linked(self, worktree_path, false)?;
        let mut args: Vec<String> = vec!["worktree".into(), "lock".into()];
        let trimmed = reason.map(str::trim).unwrap_or_default();
        if !trimmed.is_empty() {
            args.push("--reason".into());
            args.push(trimmed.to_string());
        }
        args.push("--".into());
        args.push(entry.path.clone());
        run_git(self.root(), &args)?;
        Ok(())
    }

    /// Unlock a registered linked worktree (GIT-77).
    pub fn unlock_worktree(&self, worktree_path: &str) -> Result<()> {
        let entry = require_linked(self, worktree_path, false)?;
        run_git(self.root(), ["worktree", "unlock", "--", entry.path.as_str()])?;
        Ok(())
    }

    /// Prune stale worktree registry entries whose directories are gone
    /// (GIT-77). Never touches a live worktree's files.
    pub fn prune_worktrees(&self) -> Result<()> {
        run_git(self.root(), ["worktree", "prune"])?;
        Ok(())
    }
}

/// Resolve a path against the registry and reject the main or (when asked) the
/// current worktree. Paths are compared canonically so a symlink or `/var`
/// spelling cannot smuggle an unregistered directory past the check.
fn require_linked(repo: &GitRepo, worktree_path: &str, reject_current: bool) -> Result<WorktreeInfo> {
    let target = Path::new(worktree_path);
    let entry = repo
        .list_worktrees()?
        .into_iter()
        .find(|worktree| same_path(Path::new(&worktree.path), target))
        .ok_or_else(|| {
            GitError::new(
                GitErrorKind::InvalidPath,
                "This folder is not a registered worktree of this repository.",
            )
        })?;
    if entry.is_main {
        return Err(GitError::new(
            GitErrorKind::Other,
            "The main worktree cannot be removed, locked or unlocked.",
        ));
    }
    if reject_current && entry.is_current {
        return Err(GitError::new(
            GitErrorKind::Other,
            "The currently open worktree cannot be removed. Open another worktree first.",
        ));
    }
    Ok(entry)
}

/// Reject blank names, leading dashes (option injection) and anything Git's
/// own ref-format validator refuses.
fn validate_new_branch(root: &Path, name: &str) -> Result<()> {
    if name.trim().is_empty() || name.starts_with('-') {
        return Err(GitError::new(
            GitErrorKind::Other,
            "Enter a branch name that does not start with a dash.",
        ));
    }
    let full = format!("refs/heads/{name}");
    let outcome = run_git_checked(root, ["check-ref-format", full.as_str()])?;
    if outcome.status.success() {
        Ok(())
    } else {
        Err(GitError::with_details(
            GitErrorKind::Other,
            "That branch name is not valid. Avoid spaces, '..', '~', '^', ':', '?' and '*'.",
            String::from_utf8_lossy(&outcome.stderr).trim().to_string(),
        ))
    }
}

/// A start point must resolve to a real commit; `--end-of-options` keeps a
/// hostile value from being read as another `rev-parse` flag.
fn validate_start_point(root: &Path, start: &str) -> Result<()> {
    if start.trim().is_empty() || start.starts_with('-') {
        return Err(GitError::new(
            GitErrorKind::BranchNotFound,
            "Enter a branch, tag or commit that does not start with a dash.",
        ));
    }
    let spec = format!("{start}^{{commit}}");
    let outcome = run_git_checked(
        root,
        ["rev-parse", "--verify", "--quiet", "--end-of-options", spec.as_str()],
    )?;
    if outcome.status.success() {
        Ok(())
    } else {
        Err(GitError::new(
            GitErrorKind::BranchNotFound,
            "The branch, tag or commit to start from could not be found.",
        ))
    }
}

/// Parse one blank-line-delimited stanza. Unknown/malformed lines are ignored
/// rather than aborting the whole snapshot; a stanza without a `worktree` line
/// cannot represent a usable entry and is dropped.
fn parse_stanza(stanza: &str) -> Option<WorktreeInfo> {
    let mut path: Option<String> = None;
    let mut head: Option<String> = None;
    let mut branch: Option<String> = None;
    let mut detached = false;
    let mut bare = false;
    let mut locked = false;
    let mut prunable = false;

    for line in stanza.lines() {
        let line = line.trim_end_matches(['\r', '\n']);
        if line.is_empty() {
            continue;
        }
        if let Some(value) = line.strip_prefix("worktree ") {
            path = Some(value.trim().to_string());
        } else if let Some(value) = line.strip_prefix("HEAD ") {
            let oid = value.trim();
            // Unborn branches report an all-zero OID; that is not a commit.
            head = if oid.is_empty() || oid.chars().all(|c| c == '0') {
                None
            } else {
                Some(oid.to_string())
            };
        } else if let Some(value) = line.strip_prefix("branch ") {
            branch = value
                .trim()
                .strip_prefix("refs/heads/")
                .map(|name| name.to_string());
        } else if line == "detached" {
            detached = true;
        } else if line == "bare" {
            bare = true;
        } else if line == "locked" || line.starts_with("locked ") {
            locked = true;
        } else if line == "prunable" || line.starts_with("prunable ") {
            prunable = true;
        }
    }

    let path = path?;
    let name = Path::new(&path)
        .file_name()
        .map(|value| value.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.clone());

    // A bare entry has no checked-out tree and no HEAD commit to open/inspect.
    if bare {
        head = None;
        branch = None;
        detached = false;
    }

    Some(WorktreeInfo {
        path,
        name,
        branch,
        head_hash: head,
        is_current: false,
        is_main: false,
        is_detached: detached,
        is_bare: bare,
        is_locked: locked,
        is_prunable: prunable,
    })
}

/// Compare two worktree roots reliably on macOS, where the same directory may
/// be reachable through `/var` and `/private/var` or through a symlink.
fn same_path(left: &Path, right: &Path) -> bool {
    match (std::fs::canonicalize(left), std::fs::canonicalize(right)) {
        (Ok(left), Ok(right)) => left == right,
        // A prunable worktree's directory no longer exists; fall back to a
        // lexical comparison rather than marking it "not current" by mistake.
        _ => normalize(left) == normalize(right),
    }
}

/// Lexically resolve `.`/`..` and ignore trailing separators without touching
/// symlinks or the filesystem.
fn normalize(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    #[test]
    fn parses_stanzas_with_branch_detached_locked_prunable_and_bare() {
        let oid = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let raw = format!(
            "worktree /repo/main\nHEAD {oid}\nbranch refs/heads/feature/auth\n\
             \nworktree /repo/linked\nHEAD {oid}\ndetached\nlocked keep this\n\
             \nworktree /repo/gone\nHEAD {oid}\nbranch refs/heads/gone\nprunable gitdir missing\n\
             \nworktree /repo/bare.git\nbare\n\
             \nworktree /repo/unborn\nHEAD 0000000000000000000000000000000000000000\nbranch refs/heads/fresh\n"
        );
        let parsed: Vec<WorktreeInfo> = raw.split("\n\n").filter_map(parse_stanza).collect();
        assert_eq!(parsed.len(), 5);

        assert_eq!(parsed[0].name, "main");
        assert_eq!(parsed[0].branch.as_deref(), Some("feature/auth"));
        assert_eq!(parsed[0].head_hash.as_deref(), Some(oid));

        assert_eq!(parsed[1].name, "linked");
        assert!(parsed[1].is_detached);
        assert!(parsed[1].is_locked);
        assert_eq!(parsed[1].branch, None);
        assert_eq!(parsed[1].head_hash.as_deref(), Some(oid));

        assert!(parsed[2].is_prunable);
        assert!(!parsed[2].is_locked);

        assert!(parsed[3].is_bare);
        assert_eq!(parsed[3].head_hash, None);
        assert_eq!(parsed[3].branch, None);

        assert_eq!(parsed[4].head_hash, None, "all-zero OID means unborn HEAD");
        assert_eq!(parsed[4].branch.as_deref(), Some("fresh"));
    }

    #[test]
    fn malformed_and_empty_stanzas_are_skipped() {
        let raw = "HEAD deadbeef\nbranch refs/heads/main\n\n\nworktree /repo/ok\n\n";
        let parsed: Vec<WorktreeInfo> = raw.split("\n\n").filter_map(parse_stanza).collect();
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].path, "/repo/ok");
        assert_eq!(parsed[0].name, "ok");
        assert!(!parsed[0].is_current && !parsed[0].is_main);
    }

    #[test]
    fn same_path_handles_trailing_separators_and_missing_directories() {
        let base = std::env::temp_dir().join(format!("gitcore-worktree-path-{}", std::process::id()));
        let dir = base.join("with spaces");
        fs::create_dir_all(&dir).expect("create test dir");
        assert!(same_path(&dir, &dir.join(".")));
        assert!(same_path(&base.join("missing/../with spaces"), &dir));

        // Neither side exists: the lexical fallback must still match.
        assert!(same_path(&base.join("gone"), &base.join("./gone")));
        assert!(!same_path(&base.join("gone"), &base.join("other")));
        fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn normalize_resolves_dot_and_parent_components() {
        assert_eq!(normalize(Path::new("/a/b/../c/./d")), PathBuf::from("/a/c/d"));
    }
}
