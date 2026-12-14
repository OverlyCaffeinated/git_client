//! Linked worktree discovery (GIT-68).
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

use std::path::{Component, Path, PathBuf};

use crate::error::Result;
use crate::model::WorktreeInfo;
use crate::util::run_git_text;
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
