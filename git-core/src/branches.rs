//! Branch, remote-tracking branch and tag operations (GIT-15/16/17/18).
//!
//! All ref metadata comes from `git for-each-ref`; relationship queries use
//! `git merge-base` / `git rev-list`. No external Git library is involved, so
//! packed refs, reflog-based upstreams and exotic ref layouts behave exactly
//! as they do on the command line.

use std::path::Path;

use crate::error::{GitError, GitErrorKind, Result};
use crate::model::{BranchInfo, BranchOptions, RemoteBranchInfo, TagInfo};
use crate::util::{run_git, run_git_checked, run_git_text, run_git_text_c_locale};
use crate::GitRepo;

/// Unit separator used in `for-each-ref` formats. Branch, tag and remote names
/// cannot contain control characters, so parsing stays unambiguous.
const UNIT: char = '\u{1f}';

/// Short name of the checked-out branch, or `None` for a detached/unborn HEAD.
/// Strip `refs/heads/` ourselves: `--short` returns `heads/<name>` when a tag
/// shares the branch name, which would break every name-keyed operation.
fn current_branch(root: &Path) -> Option<String> {
    let full = run_git_checked(root, ["symbolic-ref", "--quiet", "HEAD"])
        .ok()
        .filter(|out| out.status.success())
        .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
        .filter(|name| !name.is_empty())?;
    full.strip_prefix("refs/heads/")
        .filter(|name| !name.is_empty())
        .map(str::to_string)
}

/// Full ref name of the configured upstream
/// (`refs/remotes/origin/main`), if any. Keeping the full ref avoids
/// branch/tag ambiguity in downstream `rev-list` calls.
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

/// Short display name for a full ref (`refs/remotes/origin/main` ->
/// `origin/main`).
fn short_ref_name(full: &str) -> &str {
    full.strip_prefix("refs/remotes/")
        .or_else(|| full.strip_prefix("refs/heads/"))
        .unwrap_or(full)
}

/// Resolve a rev to a full object id without raising an error.
fn tip_hash(root: &Path, rev: &str) -> Option<String> {
    run_git_checked(root, ["rev-parse", "--verify", "--quiet", rev])
        .ok()
        .filter(|out| out.status.success())
        .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
        .filter(|hash| !hash.is_empty())
}

/// True when `full_ref` exists (used to avoid git's ambiguous error messages).
fn ref_exists(root: &Path, full_ref: &str) -> bool {
    run_git_checked(root, ["show-ref", "--verify", "--quiet", full_ref])
        .map(|out| out.status.success())
        .unwrap_or(false)
}

/// `git merge-base --is-ancestor`, with a non-zero/missing result treated as
/// "not an ancestor" (this also covers an unborn HEAD).
fn is_ancestor(root: &Path, ancestor: &str, descendant: &str) -> bool {
    run_git_checked(root, ["merge-base", "--is-ancestor", ancestor, descendant])
        .map(|out| out.status.success())
        .unwrap_or(false)
}

/// Count commits selected by a rev range; a malformed/failing range (e.g. an
/// unborn/orphan `HEAD`) is `None` and must never be mistaken for "merged".
///
/// Callers pass full refnames (e.g. `HEAD..refs/heads/foo`) and the trailing
/// `--` keeps a same-named worktree path from being interpreted as a pathspec.
fn count_commits(root: &Path, range: &str) -> Option<usize> {
    run_git_text(root, ["rev-list", "--count", range, "--"])
        .ok()?
        .trim()
        .parse::<usize>()
        .ok()
}

/// (ahead, behind) between any two revs: left-only commits, right-only commits.
/// Both revs should be full refnames; `--` closes the revision list.
fn ahead_behind_between(root: &Path, left: &str, right: &str) -> (usize, usize) {
    let range = format!("{}...{}", left, right);
    let raw = match run_git_text(
        root,
        ["rev-list", "--left-right", "--count", range.as_str(), "--"],
    ) {
        Ok(raw) => raw,
        Err(_) => return (0, 0),
    };
    let mut columns = raw.split_whitespace();
    let ahead = columns
        .next()
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(0);
    let behind = columns
        .next()
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(0);
    (ahead, behind)
}

/// Parse `%(upstream:track)` output such as `[ahead 2, behind 1]` (or the
/// single-sided / `[gone]` variants) into (ahead, behind).
fn parse_track_counts(raw: &str) -> (usize, usize) {
    fn count_for(raw: &str, label: &str) -> usize {
        let Some(start) = raw.find(label) else {
            return 0;
        };
        raw[start + label.len()..]
            .trim_start()
            .chars()
            .take_while(|c| c.is_ascii_digit())
            .collect::<String>()
            .parse()
            .unwrap_or(0)
    }
    (count_for(raw, "ahead"), count_for(raw, "behind"))
}

/// Reject blank names, leading dashes (option injection) and anything git's
/// own ref-format validator refuses.
fn validate_branch_name(root: &Path, name: &str) -> Result<()> {
    if name.trim().is_empty() || name.starts_with('-') {
        return Err(GitError::new(
            GitErrorKind::Other,
            "Enter a branch name that does not start with a dash.",
        ));
    }
    let full = format!("refs/heads/{}", name);
    let outcome = run_git_checked(root, ["check-ref-format", full.as_str()]);
    match outcome {
        Ok(out) if out.status.success() => Ok(()),
        Ok(out) => Err(GitError::with_details(
            GitErrorKind::Other,
            "That branch name is not valid. Avoid spaces, '..', '~', '^', ':', '?' and '*'.",
            String::from_utf8_lossy(&out.stderr).trim().to_string(),
        )),
        Err(err) => Err(err),
    }
}

/// Configured remote names. Used to split `origin/feature/x` correctly even
/// when a remote itself contains a slash (`team/remote/feature/x`).
fn remote_names(root: &Path) -> Vec<String> {
    run_git_text(root, ["remote"])
        .unwrap_or_default()
        .lines()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .map(str::to_string)
        .collect()
}

/// Split a short remote-tracking ref into (remote, branch name), preferring
/// the longest configured remote name and falling back to the first segment.
fn split_remote_short(short: &str, remotes: &[String]) -> Option<(String, String)> {
    let mut best: Option<&str> = None;
    for remote in remotes {
        if short.starts_with(remote.as_str())
            && short.as_bytes().get(remote.len()) == Some(&b'/')
            && best.map_or(true, |current| remote.len() > current.len())
        {
            best = Some(remote.as_str());
        }
    }
    match best {
        Some(remote) => Some((remote.to_string(), short[remote.len() + 1..].to_string())),
        None => short
            .split_once('/')
            .map(|(remote, branch)| (remote.to_string(), branch.to_string())),
    }
}

/// Find the remote and remote branch name matching a local branch. The
/// configured upstream is preferred; otherwise remote-tracking refs with the
/// same leaf name are searched. Call this *before* deleting the local branch,
/// because `@{upstream}` needs the local ref to resolve.
fn matching_remote_ref(root: &Path, branch: &str) -> Option<(String, String)> {
    let remotes = remote_names(root);
    if let Some(upstream) = upstream_of(root, branch) {
        if let Some((remote, remote_branch)) =
            split_remote_short(short_ref_name(&upstream), &remotes)
        {
            if !remote.is_empty() && !remote_branch.is_empty() {
                return Some((remote, remote_branch));
            }
        }
    }
    // `%(refname:short)` may return `remotes/<remote>/<branch>` when a tag or
    // branch shares the name. Use the full refname and strip the prefix here.
    let raw = run_git_text(
        root,
        ["for-each-ref", "--format=%(refname)", "refs/remotes/"],
    )
    .ok()?;
    for line in raw.lines() {
        let Some(short) = line.trim().strip_prefix("refs/remotes/") else {
            continue;
        };
        if short.is_empty() || short.ends_with("/HEAD") {
            continue;
        }
        if let Some((remote, remote_branch)) = split_remote_short(short, &remotes) {
            if remote_branch == branch {
                return Some((remote, remote_branch));
            }
        }
    }
    None
}

impl GitRepo {
    /// Local branches with tracking status and merge/ahead information.
    pub fn list_branches(&self) -> Result<Vec<BranchInfo>> {
        let root = self.root();
        // `%(refname:short)` returns `heads/<name>` when a branch and a tag
        // share a name, which breaks every operation keyed by that name. Use
        // the full refname and strip the known prefix ourselves.
        // `%(upstream:track)` supplies ahead/behind directly, removing one
        // `rev-list` subprocess per tracked branch. Git localizes that text,
        // so this call forces a C locale (see `run_git_text_c_locale`).
        // `%(upstream)` keeps the full ref; `%(upstream:short)` would emit
        // `remotes/<remote>/<branch>` on a name collision with a tag.
        let format = format!(
            "--format=%(refname)%1f%(objectname)%1f%(upstream)%1f%(upstream:track)%1f%(HEAD)"
        );
        let raw =
            run_git_text_c_locale(root, ["for-each-ref", format.as_str(), "refs/heads/"])?;

        let mut branches = Vec::new();
        for line in raw.lines() {
            let fields: Vec<&str> = line.split(UNIT).collect();
            if fields.len() < 5 {
                // Never let a malformed record invent a branch in the UI.
                continue;
            }
            let full_ref = fields[0].trim();
            let Some(name) = full_ref.strip_prefix("refs/heads/") else {
                continue;
            };
            if name.is_empty() {
                continue;
            }
            let tip = if fields[1].is_empty() {
                None
            } else {
                Some(fields[1].trim().to_string())
            };
            let upstream = if fields[2].is_empty() {
                None
            } else {
                Some(short_ref_name(fields[2].trim()).to_string())
            };
            let (ahead, behind) = parse_track_counts(fields[3]);
            let is_active = fields[4].trim() == "*";

            // `HEAD..<branch>` is empty exactly when the branch tip is an
            // ancestor of HEAD. A failed range (unborn/orphan HEAD or any
            // rev-list error) is *not* merged; only Some(0) proves ancestry.
            let (is_merged, unmerged_count) = match tip {
                Some(_) => match count_commits(root, &format!("HEAD..{}", full_ref)) {
                    Some(count) => (count == 0, count),
                    None => (false, 0),
                },
                None => (false, 0),
            };

            branches.push(BranchInfo {
                name: name.to_string(),
                is_active,
                tip_hash: tip,
                upstream,
                ahead,
                behind,
                is_merged,
                unmerged_count,
            });
        }
        Ok(branches)
    }

    /// Remote-tracking branches, e.g. `origin/main`, grouped by remote via the
    /// `remote` field. The symbolic `origin/HEAD` alias is omitted.
    pub fn list_remote_branches(&self) -> Result<Vec<RemoteBranchInfo>> {
        let raw = run_git_text(
            self.root(),
            [
                "for-each-ref",
                "--format=%(refname)%1f%(objectname)",
                "refs/remotes/",
            ],
        )?;
        let remotes = remote_names(self.root());

        let mut branches = Vec::new();
        for line in raw.lines() {
            let fields: Vec<&str> = line.split(UNIT).collect();
            if fields.len() < 2 {
                continue;
            }
            let full_ref = fields[0].trim();
            let Some(short) = full_ref.strip_prefix("refs/remotes/") else {
                continue;
            };
            if short.is_empty() || short == "HEAD" || short.ends_with("/HEAD") {
                continue;
            }
            let Some((remote, name)) = split_remote_short(short, &remotes) else {
                continue;
            };
            if remote.is_empty() || name.is_empty() {
                continue;
            }
            branches.push(RemoteBranchInfo {
                remote,
                name,
                full_name: short.to_string(),
                tip_hash: fields[1].trim().to_string(),
            });
        }
        Ok(branches)
    }

    /// Tags with their peeled commit. `annotated` is decided by the object type
    /// of the tag ref (`tag` vs `commit`).
    pub fn list_tags(&self) -> Result<Vec<TagInfo>> {
        let raw = run_git_text(
            self.root(),
            [
                "for-each-ref",
                "--format=%(refname)%1f%(objectname)%1f%(*objectname)%1f%(objecttype)",
                "refs/tags/",
            ],
        )?;

        let mut tags = Vec::new();
        for line in raw.lines() {
            let fields: Vec<&str> = line.split(UNIT).collect();
            if fields.len() < 4 {
                continue;
            }
            // Full refnames avoid `tags/<name>` when a tag and branch collide.
            let Some(name) = fields[0].trim().strip_prefix("refs/tags/") else {
                continue;
            };
            if name.is_empty() {
                continue;
            }
            let object = fields[1].trim();
            // Annotated tags peel to a commit; lightweight tags have no peeled
            // entry and already point at the object we want.
            let target = if fields[2].trim().is_empty() {
                object
            } else {
                fields[2].trim()
            };
            tags.push(TagInfo {
                name: name.to_string(),
                target_hash: target.to_string(),
                // `%(objecttype)` comes from the same for-each-ref call, so no
                // `cat-file -t` subprocess is needed per tag.
                annotated: fields[3].trim() == "tag",
            });
        }
        Ok(tags)
    }

    /// Ahead/behind counts for the current branch against its upstream.
    /// Detached HEAD, unborn HEAD and branches without an upstream yield (0, 0).
    pub fn ahead_behind(&self) -> Result<(usize, usize)> {
        let root = self.root();
        let Some(branch) = current_branch(root) else {
            return Ok((0, 0));
        };
        let Some(upstream) = upstream_of(root, &branch) else {
            return Ok((0, 0));
        };
        let full_branch = format!("refs/heads/{}", branch);
        Ok(ahead_behind_between(root, &full_branch, &upstream))
    }

    /// Switch to a local branch. Checkout conflicts are translated by
    /// [`crate::error::GitError::from_command`].
    pub fn checkout_branch(&self, name: &str) -> Result<()> {
        if name.trim().is_empty() || name.starts_with('-') {
            return Err(GitError::new(
                GitErrorKind::BranchNotFound,
                "Choose a branch to switch to.",
            ));
        }
        let root = self.root();
        let full_ref = format!("refs/heads/{}", name);
        // Verify an actual local branch exists *before* touching the worktree.
        // `git checkout <name>` otherwise treats a same-named worktree file as
        // a path and silently overwrites uncommitted edits to it.
        if !ref_exists(root, &full_ref) {
            return Err(GitError::new(
                GitErrorKind::BranchNotFound,
                format!("Branch '{}' no longer exists.", name),
            ));
        }
        // `switch` only accepts branches, so a same-named file/directory can
        // never be mistaken for a pathspec; `--` makes that intent explicit.
        run_git(root, ["switch", "--", name])?;
        Ok(())
    }

    /// Create a branch at `start_point` (HEAD by default) and optionally check
    /// it out. Invalid and duplicate names are rejected before touching git.
    pub fn create_branch(&self, opts: &BranchOptions) -> Result<()> {
        let root = self.root();
        validate_branch_name(root, &opts.name)?;

        let full_ref = format!("refs/heads/{}", opts.name);
        if ref_exists(root, &full_ref) {
            return Err(GitError::new(
                GitErrorKind::BranchExists,
                format!("A branch named '{}' already exists.", opts.name),
            ));
        }

        let start_point = opts.start_point.as_deref().unwrap_or("HEAD");
        if start_point.is_empty() || start_point.starts_with('-') {
            return Err(GitError::new(
                GitErrorKind::BranchNotFound,
                "Choose a valid commit or ref to branch from.",
            ));
        }
        if tip_hash(root, start_point).is_none() {
            return Err(GitError::new(
                GitErrorKind::BranchNotFound,
                format!(
                    "Cannot branch from '{}': that commit or ref was not found.",
                    start_point
                ),
            ));
        }

        if opts.checkout {
            // Atomic: the branch is created only if the checkout succeeds, so
            // a conflicting worktree never leaves a stray branch behind. The
            // trailing `--` disambiguates a branch from a same-named path.
            run_git(
                root,
                ["checkout", "-b", opts.name.as_str(), start_point, "--"],
            )?;
        } else {
            run_git(root, ["branch", opts.name.as_str(), start_point])?;
        }
        Ok(())
    }

    /// Delete a local branch. `force` uses `-D`, otherwise `-d` (merged only).
    /// Deleting the checked-out branch is always blocked. Remote deletion is
    /// strictly opt-in: the UI is responsible for confirming that destructive
    /// action with the user before passing `delete_remote = true`.
    pub fn delete_branch(&self, name: &str, force: bool, delete_remote: bool) -> Result<()> {
        let root = self.root();
        if name.trim().is_empty() || name.starts_with('-') {
            return Err(GitError::new(
                GitErrorKind::BranchNotFound,
                "Choose a branch to delete.",
            ));
        }

        let full_ref = format!("refs/heads/{}", name);
        if !ref_exists(root, &full_ref) {
            return Err(GitError::new(
                GitErrorKind::BranchNotFound,
                format!("Branch '{}' no longer exists.", name),
            ));
        }
        if current_branch(root).as_deref() == Some(name) {
            return Err(GitError::new(
                GitErrorKind::ActiveBranch,
                "You cannot delete the branch that is currently checked out. Switch branches first.",
            ));
        }
        let tip = tip_hash(root, &full_ref).ok_or_else(|| {
            GitError::new(
                GitErrorKind::BranchNotFound,
                format!("Branch '{}' no longer exists.", name),
            )
        })?;

        let merged = is_ancestor(root, &tip, "HEAD");
        if !merged && !force {
            let unmerged_count = count_commits(root, &format!("HEAD..{}", full_ref))
                .unwrap_or(0);
            return Err(GitError::with_details(
                GitErrorKind::Unmerged,
                format!(
                    "'{}' has {} commit(s) that are not merged into HEAD.",
                    name, unmerged_count
                ),
                format!("unmerged_count={}\ntip={}", unmerged_count, tip),
            ));
        }

        // Resolve the upstream/remote ref while the local branch still exists.
        let remote_target = if delete_remote {
            matching_remote_ref(root, name)
        } else {
            None
        };

        let flag = if force { "-D" } else { "-d" };
        run_git(root, ["branch", flag, name])?;

        if let Some((remote, remote_branch)) = remote_target {
            let target = format!("refs/heads/{}", remote_branch);
            // Remote deletion was explicitly requested; push failures (auth,
            // network, permissions) are translated by `GitError::from_command`.
            run_git(root, ["push", remote.as_str(), "--delete", target.as_str()])?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    use super::*;
    use crate::error::GitErrorKind;

    static NEXT_ID: AtomicU64 = AtomicU64::new(0);
    static COMMIT_SEQ: AtomicU64 = AtomicU64::new(0);

    /// A unique temp repository removed on drop; every git invocation carries
    /// a hermetic author/committer identity (and per-commit unique dates).
    struct TempRepo {
        path: PathBuf,
    }

    impl TempRepo {
        fn new() -> Self {
            let repo = Self::create(false);
            repo.git(&["init", "-q", "-b", "main"]);
            repo
        }

        fn bare() -> Self {
            let repo = Self::create(true);
            repo.git(&["init", "-q", "--bare"]);
            repo
        }

        fn create(bare: bool) -> Self {
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let nanos = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0);
            let suffix = if bare { "bare" } else { "work" };
            let path = std::env::temp_dir().join(format!(
                "git-core-branches-{}-{}-{}-{}",
                suffix,
                std::process::id(),
                id,
                nanos
            ));
            if path.exists() {
                fs::remove_dir_all(&path).ok();
            }
            fs::create_dir_all(&path).expect("create temp dir");
            Self { path }
        }

        /// Base command with identity on *every* invocation so tests never
        /// depend on the developer's global git config.
        fn command(&self, args: &[&str]) -> Command {
            let mut cmd = Command::new("git");
            cmd.current_dir(&self.path)
                .args(args)
                .env("GIT_AUTHOR_NAME", "Test User")
                .env("GIT_AUTHOR_EMAIL", "test@example.com")
                .env("GIT_COMMITTER_NAME", "Test User")
                .env("GIT_COMMITTER_EMAIL", "test@example.com")
                .env("GIT_CONFIG_NOSYSTEM", "1")
                .env("GIT_CONFIG_GLOBAL", "/dev/null")
                .env("GIT_TERMINAL_PROMPT", "0");
            cmd
        }

        fn git(&self, args: &[&str]) -> String {
            let output = self.command(args).output().expect("run git");
            assert!(
                output.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8_lossy(&output.stdout).trim().to_string()
        }

        fn git_succeeds(&self, args: &[&str]) -> bool {
            self.command(args)
                .output()
                .map(|out| out.status.success())
                .unwrap_or(false)
        }

        fn commit(&self, file: &str, content: &str, message: &str) -> String {
            let seq = COMMIT_SEQ.fetch_add(1, Ordering::Relaxed);
            let date = format!("{} +0000", 1_700_000_000 + seq);
            fs::write(self.path.join(file), content).expect("write tracked file");
            self.git(&["add", "--", file]);
            let output = self
                .command(&["commit", "-q", "-m", message])
                .env("GIT_AUTHOR_DATE", &date)
                .env("GIT_COMMITTER_DATE", &date)
                .output()
                .expect("run git commit");
            assert!(
                output.status.success(),
                "git commit failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            self.git(&["rev-parse", "HEAD"])
        }

        fn repo(&self) -> GitRepo {
            GitRepo {
                path: self.path.clone(),
            }
        }

        fn has_ref(&self, full_ref: &str) -> bool {
            self.git_succeeds(&["show-ref", "--verify", "--quiet", full_ref])
        }
    }

    impl Drop for TempRepo {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.path).ok();
        }
    }

    #[test]
    fn active_branch_cannot_be_deleted() {
        let tmp = TempRepo::new();
        tmp.commit("a.txt", "a\n", "base");
        let repo = tmp.repo();

        for force in [false, true] {
            let err = repo
                .delete_branch("main", force, false)
                .expect_err("active branch");
            assert_eq!(err.kind, GitErrorKind::ActiveBranch);
        }
        assert!(tmp.has_ref("refs/heads/main"));
    }

    #[test]
    fn merged_branch_delete_succeeds() {
        let tmp = TempRepo::new();
        tmp.commit("base.txt", "base\n", "base");
        tmp.git(&["checkout", "-q", "-b", "merged"]);
        tmp.commit("merged.txt", "merged\n", "merged work");
        tmp.git(&["checkout", "-q", "main"]);
        tmp.git(&["merge", "-q", "--no-ff", "merged", "-m", "merge merged"]);

        let branches = tmp.repo().list_branches().expect("list branches");
        let merged = branches
            .iter()
            .find(|b| b.name == "merged")
            .expect("merged branch");
        assert!(merged.is_merged);
        assert_eq!(merged.unmerged_count, 0);

        tmp.repo()
            .delete_branch("merged", false, false)
            .expect("delete merged branch");
        assert!(!tmp.has_ref("refs/heads/merged"));
    }

    #[test]
    fn count_commits_distinguishes_empty_range_from_failure() {
        let tmp = TempRepo::new();
        let base = tmp.commit("a.txt", "a\n", "base");
        let root = tmp.path.as_path();

        assert_eq!(count_commits(root, "HEAD..refs/heads/main"), Some(0));
        assert_eq!(count_commits(root, &format!("{}..HEAD", base)), Some(0));
        assert_eq!(count_commits(root, "HEAD..refs/heads/missing"), None);
        assert_eq!(count_commits(root, "no-such-rev..HEAD"), None);
    }

    #[test]
    fn unborn_orphan_head_never_marks_existing_branches_merged() {
        let tmp = TempRepo::new();
        tmp.commit("a.txt", "a\n", "base");
        // An orphan checkout has an unborn HEAD while other branches remain.
        tmp.git(&["checkout", "-q", "--orphan", "orphan"]);
        tmp.git(&["rm", "-q", "-rf", "."]);
        assert_eq!(tmp.git(&["symbolic-ref", "HEAD"]), "refs/heads/orphan");

        let branches = tmp
            .repo()
            .list_branches()
            .expect("list branches with an unborn HEAD");
        let main = branches
            .iter()
            .find(|b| b.name == "main")
            .expect("existing main branch");
        assert!(
            !main.is_merged,
            "a failing rev-list must not be reported as merged: {main:?}"
        );
        assert_eq!(main.unmerged_count, 0);
        assert!(branches.iter().all(|b| !b.is_merged));
    }

    #[test]
    fn unmerged_branch_is_blocked_until_force() {
        let tmp = TempRepo::new();
        tmp.commit("base.txt", "base\n", "base");
        tmp.git(&["checkout", "-q", "-b", "wip"]);
        let tip = tmp.commit("wip.txt", "wip\n", "wip work");
        tmp.git(&["checkout", "-q", "main"]);
        let repo = tmp.repo();

        let branches = repo.list_branches().expect("list branches");
        let wip = branches
            .iter()
            .find(|b| b.name == "wip")
            .expect("wip branch");
        assert!(!wip.is_active);
        assert!(!wip.is_merged);
        assert_eq!(wip.tip_hash.as_deref(), Some(tip.as_str()));
        assert_eq!(wip.unmerged_count, 1);

        let err = repo
            .delete_branch("wip", false, false)
            .expect_err("unmerged");
        assert_eq!(err.kind, GitErrorKind::Unmerged);
        let details = err.details.expect("error details");
        assert!(
            details.contains('1'),
            "details should include the count: {}",
            details
        );
        assert!(
            details.contains(&tip),
            "details should include the tip hash"
        );
        assert!(tmp.has_ref("refs/heads/wip"));

        repo.delete_branch("wip", true, false)
            .expect("force delete unmerged branch");
        assert!(!tmp.has_ref("refs/heads/wip"));
    }

    #[test]
    fn create_branch_from_head_and_historical_commit() {
        let tmp = TempRepo::new();
        let first = tmp.commit("a.txt", "a\n", "first");
        let second = tmp.commit("b.txt", "b\n", "second");
        let repo = tmp.repo();

        repo.create_branch(&BranchOptions {
            name: "from-head".into(),
            start_point: None,
            checkout: false,
        })
        .expect("create from HEAD");
        assert_eq!(tmp.git(&["rev-parse", "refs/heads/from-head"]), second);
        assert_eq!(tmp.git(&["rev-parse", "--abbrev-ref", "HEAD"]), "main");

        repo.create_branch(&BranchOptions {
            name: "from-old".into(),
            start_point: Some(first.clone()),
            checkout: true,
        })
        .expect("create from older commit");
        assert_eq!(tmp.git(&["rev-parse", "--abbrev-ref", "HEAD"]), "from-old");
        assert_eq!(tmp.git(&["rev-parse", "HEAD"]), first);

        let dup = repo
            .create_branch(&BranchOptions {
                name: "from-head".into(),
                start_point: None,
                checkout: false,
            })
            .expect_err("duplicate branch");
        assert_eq!(dup.kind, GitErrorKind::BranchExists);

        let invalid = repo
            .create_branch(&BranchOptions {
                name: "bad name".into(),
                start_point: None,
                checkout: false,
            })
            .expect_err("invalid branch name");
        assert_eq!(invalid.kind, GitErrorKind::Other);
    }

    #[test]
    fn checkout_branch_switches_refs_and_worktree() {
        let tmp = TempRepo::new();
        tmp.commit("one.txt", "one\n", "one");
        tmp.git(&["checkout", "-q", "-b", "feature"]);
        tmp.commit("feature.txt", "feature\n", "feature work");
        tmp.git(&["checkout", "-q", "main"]);
        let repo = tmp.repo();

        repo.checkout_branch("feature").expect("checkout feature");
        assert_eq!(tmp.git(&["rev-parse", "--abbrev-ref", "HEAD"]), "feature");
        assert!(tmp.path.join("feature.txt").exists());
        assert!(
            tmp.path.join("one.txt").exists(),
            "feature descends from main"
        );

        let err = repo.checkout_branch("missing").expect_err("missing branch");
        assert_eq!(err.kind, GitErrorKind::BranchNotFound);
    }

    #[test]
    fn checkout_branch_missing_ref_preserves_worktree_edits() {
        let tmp = TempRepo::new();
        tmp.commit("docs", "tracked\n", "base");
        let repo = tmp.repo();

        // A worktree file named like the requested branch must never be
        // treated as a checkout path (which would discard local edits).
        fs::write(tmp.path.join("docs"), "uncommitted\n").expect("dirty file");
        let err = repo
            .checkout_branch("docs")
            .expect_err("a worktree file is not a branch");
        assert_eq!(err.kind, GitErrorKind::BranchNotFound);
        assert_eq!(
            fs::read_to_string(tmp.path.join("docs")).expect("read file"),
            "uncommitted\n",
            "uncommitted edits must never be overwritten"
        );
    }

    #[test]
    fn checkout_branch_disambiguates_branch_from_worktree_file() {
        let tmp = TempRepo::new();
        tmp.commit("docs", "tracked\n", "base");
        tmp.git(&["checkout", "-q", "-b", "docs"]);
        tmp.git(&["checkout", "-q", "main"]);
        let repo = tmp.repo();

        // A branch and a tracked file share the name; the branch must win.
        repo.checkout_branch("docs")
            .expect("switch to the docs branch");
        assert_eq!(tmp.git(&["rev-parse", "--abbrev-ref", "HEAD"]), "docs");
    }

    #[test]
    fn create_branch_checkout_is_atomic() {
        let tmp = TempRepo::new();
        let first = tmp.commit("a.txt", "one\n", "first");
        tmp.commit("a.txt", "two\n", "second");
        fs::write(tmp.path.join("a.txt"), "dirty\n").expect("dirty file");
        let repo = tmp.repo();

        let err = repo
            .create_branch(&BranchOptions {
                name: "atomic".into(),
                start_point: Some(first),
                checkout: true,
            })
            .expect_err("conflicting local edits must block checkout");
        assert!(
            err.details.is_some(),
            "raw git output should be retained: {err:?}"
        );
        assert!(
            !tmp.has_ref("refs/heads/atomic"),
            "a failed checkout must not leave a stray branch"
        );
        assert_eq!(
            fs::read_to_string(tmp.path.join("a.txt")).expect("read file"),
            "dirty\n"
        );

        // The successful path still creates and checks out the branch.
        repo.create_branch(&BranchOptions {
            name: "atomic-ok".into(),
            start_point: None,
            checkout: true,
        })
        .expect("create and checkout at HEAD");
        assert_eq!(tmp.git(&["rev-parse", "--abbrev-ref", "HEAD"]), "atomic-ok");
        assert_eq!(
            tmp.git(&["rev-parse", "HEAD"]),
            tmp.git(&["rev-parse", "refs/heads/main"])
        );
    }

    #[test]
    fn branch_and_tag_name_collision_are_listed_with_plain_names() {
        let tmp = TempRepo::new();
        let first = tmp.commit("a.txt", "a\n", "base");
        tmp.git(&["branch", "docs"]);
        tmp.git(&["tag", "docs"]);
        tmp.commit("b.txt", "b\n", "second");
        let repo = tmp.repo();

        let branches = repo.list_branches().expect("list branches");
        let docs = branches
            .iter()
            .find(|b| b.name == "docs")
            .expect("docs branch");
        assert!(
            !branches.iter().any(|b| b.name == "heads/docs"),
            "refname:short leaked into branch names: {branches:?}"
        );
        assert_eq!(docs.tip_hash.as_deref(), Some(first.as_str()));
        assert_eq!(docs.unmerged_count, 0);
        assert!(docs.is_merged);

        let tags = repo.list_tags().expect("list tags");
        let tag = tags.iter().find(|t| t.name == "docs").expect("docs tag");
        assert!(
            !tags.iter().any(|t| t.name == "tags/docs"),
            "refname:short leaked into tag names: {tags:?}"
        );
        assert_eq!(tag.target_hash, first);
        assert!(!tag.annotated);

        // Operations keyed by the plain name still work with both refs around.
        repo.checkout_branch("docs")
            .expect("checkout colliding branch");
        // `--short`/`--abbrev-ref` would itself disambiguate to `heads/docs`.
        assert_eq!(tmp.git(&["symbolic-ref", "HEAD"]), "refs/heads/docs");
        let active = repo
            .delete_branch("docs", false, false)
            .expect_err("checked-out branch");
        assert_eq!(active.kind, GitErrorKind::ActiveBranch);
        repo.checkout_branch("main").expect("checkout main");
        repo.delete_branch("docs", false, false)
            .expect("delete colliding branch");
        assert!(!tmp.has_ref("refs/heads/docs"));
        assert!(tmp.has_ref("refs/tags/docs"), "the tag must survive");
    }

    #[test]
    fn list_tags_reports_annotated_flag_from_for_each_ref() {
        let tmp = TempRepo::new();
        let first = tmp.commit("a.txt", "a\n", "base");
        tmp.git(&["branch", "rel"]);
        tmp.git(&["tag", "-a", "rel", "-m", "release", &first]);
        let tags = tmp.repo().list_tags().expect("list tags");

        let rel = tags.iter().find(|t| t.name == "rel").expect("rel tag");
        assert!(rel.annotated);
        assert_eq!(rel.target_hash, first);
        assert!(!tags.iter().any(|t| t.name == "tags/rel"));
    }

    #[test]
    fn ahead_behind_counts_under_branch_tag_collision() {
        let tmp = TempRepo::new();
        tmp.commit("base.txt", "b\n", "base");
        tmp.git(&["checkout", "-q", "-b", "docs"]);
        tmp.commit("f.txt", "f\n", "feature");
        tmp.git(&["checkout", "-q", "main"]);
        tmp.commit("m.txt", "m\n", "main");
        tmp.git(&["checkout", "-q", "docs"]);
        tmp.git(&["branch", "--set-upstream-to=main", "docs"]);
        tmp.git(&["tag", "docs"]);
        let repo = tmp.repo();

        assert_eq!(repo.ahead_behind().expect("counts under collision"), (1, 1));
    }

    #[test]
    fn upstream_short_collision_does_not_leak_into_branch_list() {
        let tmp = TempRepo::new();
        tmp.commit("a.txt", "a\n", "base");
        tmp.git(&["remote", "add", "origin", "/tmp/git-core-dummy-origin.git"]);
        tmp.git(&["update-ref", "refs/remotes/origin/docs", "HEAD"]);
        tmp.git(&["branch", "--set-upstream-to=origin/docs", "main"]);
        // A tag named like the remote ref makes `%(upstream:short)` return
        // `remotes/origin/docs` instead of `origin/docs`.
        tmp.git(&["tag", "origin/docs"]);

        let branches = tmp.repo().list_branches().expect("list branches");
        let main = branches
            .iter()
            .find(|b| b.name == "main")
            .expect("main branch");
        assert_eq!(main.upstream.as_deref(), Some("origin/docs"));
        assert!(
            !branches
                .iter()
                .any(|b| b.upstream.as_deref() == Some("remotes/origin/docs")),
            "upstream:short leaked into branch listing: {branches:?}"
        );
    }

    #[test]
    fn remote_ref_short_collision_does_not_hide_matching_remote() {
        let tmp = TempRepo::new();
        tmp.commit("a.txt", "a\n", "base");
        tmp.git(&["remote", "add", "origin", "/tmp/git-core-dummy-origin.git"]);
        tmp.git(&["update-ref", "refs/remotes/origin/docs", "HEAD"]);
        tmp.git(&["branch", "docs"]);
        // `%(refname:short)` would report `remotes/origin/docs` under this
        // collision, so the fallback remote lookup would miss it entirely.
        tmp.git(&["tag", "origin/docs"]);

        assert_eq!(
            matching_remote_ref(tmp.path.as_path(), "docs"),
            Some(("origin".into(), "docs".into()))
        );
    }

    #[test]
    fn ahead_behind_counts_and_no_upstream() {
        let tmp = TempRepo::new();
        tmp.commit("a.txt", "a\n", "base");
        tmp.git(&["checkout", "-q", "-b", "feature"]);
        tmp.commit("f.txt", "f\n", "feature commit");
        tmp.git(&["checkout", "-q", "main"]);
        let main_tip = tmp.commit("m.txt", "m\n", "main commit");
        tmp.git(&["remote", "add", "origin", "/tmp/git-core-dummy-origin.git"]);
        tmp.git(&["update-ref", "refs/remotes/origin/main", &main_tip]);
        tmp.git(&["branch", "--set-upstream-to=origin/main", "feature"]);
        tmp.git(&["checkout", "-q", "feature"]);
        let repo = tmp.repo();

        assert_eq!(repo.ahead_behind().expect("counts"), (1, 1));
        let branches = repo.list_branches().expect("list branches");
        let feature = branches
            .iter()
            .find(|b| b.name == "feature")
            .expect("feature");
        assert_eq!(feature.upstream.as_deref(), Some("origin/main"));
        assert_eq!((feature.ahead, feature.behind), (1, 1));
        // The checked-out branch is HEAD itself, so nothing is "unmerged".
        assert_eq!(feature.unmerged_count, 0);

        tmp.git(&["checkout", "-q", "main"]);
        assert_eq!(repo.ahead_behind().expect("no upstream"), (0, 0));
        let branches = repo.list_branches().expect("list branches from main");
        let feature = branches
            .iter()
            .find(|b| b.name == "feature")
            .expect("feature");
        assert_eq!(feature.unmerged_count, 1);
    }

    #[test]
    fn annotated_and_lightweight_tags() {
        let tmp = TempRepo::new();
        let commit = tmp.commit("a.txt", "a\n", "base");
        tmp.git(&["tag", "light"]);
        tmp.git(&["tag", "-a", "ann", "-m", "annotated tag"]);

        let tags = tmp.repo().list_tags().expect("list tags");
        assert_eq!(tags.len(), 2);
        let annotated = tags
            .iter()
            .find(|t| t.name == "ann")
            .expect("annotated tag");
        assert!(annotated.annotated);
        assert_eq!(annotated.target_hash, commit);
        let lightweight = tags
            .iter()
            .find(|t| t.name == "light")
            .expect("lightweight tag");
        assert!(!lightweight.annotated);
        assert_eq!(lightweight.target_hash, commit);
    }

    #[test]
    fn remote_tracking_branches_are_listed_and_grouped() {
        let remote = TempRepo::bare();
        let tmp = TempRepo::new();
        let url = remote.path.to_string_lossy().to_string();
        tmp.git(&["remote", "add", "origin", &url]);
        tmp.commit("a.txt", "a\n", "base");
        tmp.git(&["push", "-q", "-u", "origin", "main"]);
        tmp.git(&[
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/main",
        ]);

        let remotes = tmp.repo().list_remote_branches().expect("list remotes");
        assert_eq!(
            remotes.len(),
            1,
            "origin/HEAD must not be listed: {:?}",
            remotes
        );
        assert_eq!(remotes[0].remote, "origin");
        assert_eq!(remotes[0].name, "main");
        assert_eq!(remotes[0].full_name, "origin/main");
        assert_eq!(remotes[0].tip_hash, tmp.git(&["rev-parse", "HEAD"]));
    }

    #[test]
    fn remote_delete_is_opt_in() {
        let remote = TempRepo::bare();
        let tmp = TempRepo::new();
        let url = remote.path.to_string_lossy().to_string();
        tmp.git(&["remote", "add", "origin", &url]);
        tmp.commit("a.txt", "a\n", "base");
        tmp.git(&["push", "-q", "-u", "origin", "main"]);
        tmp.git(&["branch", "keep-remote"]);
        tmp.git(&["branch", "drop-remote"]);
        tmp.git(&[
            "push",
            "-q",
            "origin",
            "refs/heads/keep-remote:refs/heads/keep-remote",
        ]);
        tmp.git(&[
            "push",
            "-q",
            "origin",
            "refs/heads/drop-remote:refs/heads/drop-remote",
        ]);
        tmp.git(&["fetch", "-q", "origin"]);
        let repo = tmp.repo();

        repo.delete_branch("keep-remote", false, false)
            .expect("local-only delete");
        assert!(remote.has_ref("refs/heads/keep-remote"));
        assert!(!tmp.has_ref("refs/heads/keep-remote"));

        repo.delete_branch("drop-remote", false, true)
            .expect("delete local and remote");
        assert!(!tmp.has_ref("refs/heads/drop-remote"));
        assert!(!remote.has_ref("refs/heads/drop-remote"));
    }
}
