//! Branch, remote-tracking branch and tag operations (GIT-15/16/17/18).
//!
//! All ref metadata comes from `git for-each-ref`; relationship queries use
//! `git merge-base` / `git rev-list`. No external Git library is involved, so
//! packed refs, reflog-based upstreams and exotic ref layouts behave exactly
//! as they do on the command line.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use crate::error::{GitError, GitErrorKind, Result};
use crate::history::{decoration_sort_key, push_decoration};
use crate::model::{
    BranchDeleteInfo, BranchInfo, BranchOptions, Decoration, RemoteBranchInfo, TagInfo,
};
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

/// All ref metadata produced by ONE `git for-each-ref` pass. `snapshot()` uses
/// this directly; the public `list_*` helpers stay as compatibility wrappers.
#[derive(Debug, Default)]
pub(crate) struct RefIndex {
    pub branches: Vec<BranchInfo>,
    pub remote_branches: Vec<RemoteBranchInfo>,
    pub tags: Vec<TagInfo>,
    pub decorations: HashMap<String, Vec<Decoration>>,
    /// Commit hash -> first full ref name pointing at it (HEAD included).
    pub ref_by_hash: HashMap<String, String>,
}

/// Ref namespaces exposed by the UI. Restricting `for-each-ref` to these
/// prefixes keeps `refs/pull/*`, `refs/notes/*`, etc. out of the index and out
/// of every page's decoration map.
const UI_REF_PREFIXES: [&str; 3] = ["refs/heads/", "refs/remotes/", "refs/tags/"];

/// Full refnames of local branches already merged into HEAD. A single batch
/// call replaces the old per-branch `rev-list --count HEAD..<branch>` loop.
fn merged_refs(root: &Path, head_born: bool) -> HashSet<String> {
    if !head_born {
        return HashSet::new();
    }
    run_git_text(
        root,
        [
            "for-each-ref",
            "--merged",
            "HEAD",
            "--format=%(refname)",
            "refs/heads/",
        ],
    )
    .unwrap_or_default()
    .lines()
    .map(str::trim)
    .filter(|name| !name.is_empty())
    .map(str::to_string)
    .collect()
}

/// One `for-each-ref` pass with all branch metadata: upstream tracking, HEAD
/// marker and merge proof. `%(upstream)` keeps the full ref;
/// `%(upstream:short)` would emit `remotes/<remote>/<branch>` on a collision.
fn full_ref_args() -> Vec<String> {
    let mut args = vec![
        "for-each-ref".to_string(),
        "--format=%(refname)%1f%(objectname)%1f%(objecttype)%1f%(upstream)%1f%(upstream:track)%1f%(HEAD)%1f%(*objectname)%1f%(*objecttype)".to_string(),
    ];
    args.extend(UI_REF_PREFIXES.iter().map(|prefix| prefix.to_string()));
    args
}

/// Decoration-only `for-each-ref`: no `--merged HEAD` and no
/// `%(upstream:track)` (which computes ahead/behind for every tracked branch).
/// `%(upstream)` is kept so branch badge tooltips stay identical to the full
/// loader's output.
fn decoration_ref_args() -> Vec<String> {
    let mut args = vec![
        "for-each-ref".to_string(),
        "--format=%(refname)%1f%(objectname)%1f%(objecttype)%1f%(upstream)%1f%(*objectname)%1f%(*objecttype)".to_string(),
    ];
    args.extend(UI_REF_PREFIXES.iter().map(|prefix| prefix.to_string()));
    args
}

/// Parse one `for-each-ref` buffer into a `RefIndex`. `full` selects the
/// eight-field layout with branch metadata; the decoration-only path uses the
/// six-field layout and skips branch/remote/tag metadata while still building
/// the same decorations.
fn parse_ref_index(root: &Path, raw: &str, head_hash: Option<&str>, full: bool) -> RefIndex {
    let merged = if full {
        merged_refs(root, head_hash.is_some())
    } else {
        HashSet::new()
    };
    let remotes = remote_names(root);
    let mut refs = RefIndex::default();

    if let Some(hash) = head_hash.filter(|hash| !hash.is_empty()) {
        push_decoration(&mut refs.decorations, hash, Decoration::Head);
        refs.ref_by_hash
            .entry(hash.to_string())
            .or_insert_with(|| "HEAD".to_string());
    }

    let min_fields = if full { 8 } else { 6 };
    for line in raw.lines() {
        let fields: Vec<&str> = line.split(UNIT).collect();
        if fields.len() < min_fields {
            // Never let a malformed record invent a ref in the UI.
            continue;
        }
        let full_ref = fields[0].trim();
        let object = fields[1].trim();
        let object_type = fields[2].trim();
        if object.is_empty() {
            continue;
        }
        // `%(refname:short)` returns `heads/<name>` on a branch/tag name
        // collision, so the full refname is split below instead.
        let upstream = fields[3].trim();
        let upstream_short = if upstream.is_empty() {
            None
        } else {
            Some(short_ref_name(upstream).to_string())
        };
        let peeled = if full {
            fields[6].trim()
        } else {
            fields[4].trim()
        };
        let peeled_type = if full {
            fields[7].trim()
        } else {
            fields[5].trim()
        };

        if let Some(name) = full_ref.strip_prefix("refs/heads/") {
            if name.is_empty() {
                continue;
            }
            if full {
                let (ahead, behind) = parse_track_counts(fields[4]);
                refs.branches.push(BranchInfo {
                    name: name.to_string(),
                    is_active: fields[5].trim() == "*",
                    tip_hash: Some(object.to_string()),
                    upstream: upstream_short.clone(),
                    ahead,
                    behind,
                    // Only a batch `--merged HEAD` proof counts as merged.
                    is_merged: merged.contains(full_ref),
                    // Deferred: computing this per branch was the N+1 bottleneck.
                    unmerged_count: 0,
                });
            }
            push_decoration(
                &mut refs.decorations,
                object,
                Decoration::LocalBranch {
                    name: name.to_string(),
                    upstream: upstream_short,
                },
            );
            refs.ref_by_hash
                .entry(object.to_string())
                .or_insert_with(|| full_ref.to_string());
        } else if let Some(short) = full_ref.strip_prefix("refs/remotes/") {
            if short.is_empty() || short == "HEAD" || short.ends_with("/HEAD") {
                continue;
            }
            let Some((remote, name)) = split_remote_short(short, &remotes) else {
                continue;
            };
            if remote.is_empty() || name.is_empty() {
                continue;
            }
            if full {
                refs.remote_branches.push(RemoteBranchInfo {
                    remote: remote.clone(),
                    name: name.clone(),
                    full_name: short.to_string(),
                    tip_hash: object.to_string(),
                });
            }
            push_decoration(
                &mut refs.decorations,
                object,
                Decoration::RemoteBranch { remote, name },
            );
            refs.ref_by_hash
                .entry(object.to_string())
                .or_insert_with(|| full_ref.to_string());
        } else if let Some(name) = full_ref.strip_prefix("refs/tags/") {
            if name.is_empty() {
                continue;
            }
            // `for-each-ref` peels annotated tags for us; no per-tag
            // `rev-parse`/`cat-file` subprocess is needed.
            let (target, annotated) = if object_type == "commit" {
                (object, false)
            } else if object_type == "tag" {
                if peeled_type != "commit" || peeled.is_empty() {
                    continue;
                }
                (peeled, true)
            } else {
                continue;
            };
            if full {
                refs.tags.push(TagInfo {
                    name: name.to_string(),
                    target_hash: target.to_string(),
                    annotated,
                });
            }
            push_decoration(
                &mut refs.decorations,
                target,
                Decoration::Tag {
                    name: name.to_string(),
                    annotated,
                },
            );
            refs.ref_by_hash
                .entry(target.to_string())
                .or_insert_with(|| full_ref.to_string());
        }
    }

    for decorations in refs.decorations.values_mut() {
        decorations.sort_by_key(decoration_sort_key);
    }
    refs
}

impl GitRepo {
    /// Discover every ref in one pass, using the caller's HEAD OID when it is
    /// already known (as in `snapshot()`) to avoid a second `rev-parse`.
    pub(crate) fn load_refs(&self) -> Result<RefIndex> {
        let head_hash = run_git_checked(self.root(), ["rev-parse", "--verify", "HEAD"])
            .ok()
            .filter(|out| out.status.success())
            .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
            .filter(|hash| !hash.is_empty());
        self.load_refs_with_head(head_hash.as_deref())
    }

    pub(crate) fn load_refs_with_head(&self, head_hash: Option<&str>) -> Result<RefIndex> {
        let root = self.root();
        // `%(upstream:track)` is localized by git, hence the C-locale helper.
        let raw = run_git_text_c_locale(root, full_ref_args())?;
        Ok(parse_ref_index(root, &raw, head_hash, true))
    }

    /// Decoration-only view for paged history. The caller already resolved
    /// HEAD, so this avoids a second `rev-parse` and never requests
    /// `--merged HEAD` or `%(upstream:track)`.
    pub(crate) fn load_decorations_with_head(&self, head_hash: Option<&str>) -> Result<RefIndex> {
        let root = self.root();
        let raw = run_git_text(root, decoration_ref_args())?;
        Ok(parse_ref_index(root, &raw, head_hash, false))
    }

    /// Local branches with tracking status and batch-derived merge information.
    /// `unmerged_count` is deliberately zero here — exact counts are computed
    /// only when the user opens the delete dialog (see `branch_delete_info`).
    pub fn list_branches(&self) -> Result<Vec<BranchInfo>> {
        Ok(self.load_refs()?.branches)
    }

    /// Remote-tracking branches, e.g. `origin/main`, grouped by remote via the
    /// `remote` field. The symbolic `origin/HEAD` alias is omitted.
    pub fn list_remote_branches(&self) -> Result<Vec<RemoteBranchInfo>> {
        Ok(self.load_refs()?.remote_branches)
    }

    /// Tags with their peeled commit. `annotated` is decided by the object type
    /// of the tag ref (`tag` vs `commit`).
    pub fn list_tags(&self) -> Result<Vec<TagInfo>> {
        Ok(self.load_refs()?.tags)
    }

    /// On-demand details for one local branch, used by the delete confirmation
    /// dialog. Unlike `list_branches()` this runs the (few) exact-count git
    /// commands only for the branch the user actually asked about.
    pub fn branch_delete_info(&self, name: &str) -> Result<BranchDeleteInfo> {
        if name.trim().is_empty() || name.starts_with('-') {
            return Err(GitError::new(
                GitErrorKind::BranchNotFound,
                "Choose a branch to delete.",
            ));
        }
        let root = self.root();
        let full_ref = format!("refs/heads/{}", name);
        // `rev-parse` also resolves rev-syntax (`main~1`, `main^{commit}`), so
        // require a real local branch ref just like `checkout`/`delete` do.
        if !ref_exists(root, &full_ref) {
            return Err(GitError::new(
                GitErrorKind::BranchNotFound,
                format!("Branch '{}' no longer exists.", name),
            ));
        }
        let tip = tip_hash(root, &full_ref).ok_or_else(|| {
            GitError::new(
                GitErrorKind::BranchNotFound,
                format!("Branch '{}' no longer exists.", name),
            )
        })?;

        // A failing `merge-base` (e.g. unborn HEAD) means "not merged".
        let is_merged = is_ancestor(root, &tip, "HEAD");
        let unmerged_range = format!("HEAD..{}", full_ref);
        let unmerged_count = match count_commits(root, &unmerged_range) {
            Some(count) => count,
            // With an unborn/orphan HEAD `HEAD..<ref>` is a bad revision;
            // count the branch itself so the dialog still shows the real
            // number of commits that would be lost.
            None if !is_merged => count_commits(root, &full_ref).unwrap_or(0),
            None => 0,
        };

        Ok(BranchDeleteInfo {
            name: name.to_string(),
            is_merged,
            unmerged_count,
            has_remote: matching_remote_ref(root, name).is_some(),
        })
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
            // `HEAD..<ref>` fails on an unborn/orphan HEAD; fall back to the
            // branch's full commit count so the error is not misleadingly 0.
            let unmerged_range = format!("HEAD..{}", full_ref);
            let unmerged_count = count_commits(root, &unmerged_range)
                .or_else(|| count_commits(root, &full_ref))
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
        // Exact counts are deferred to the on-demand delete-info call; the
        // branch listing must never run `rev-list` per branch.
        assert_eq!(wip.unmerged_count, 0);
        let info = repo
            .branch_delete_info("wip")
            .expect("on-demand branch delete info");
        assert_eq!(info.unmerged_count, 1);
        assert!(!info.is_merged);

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
        assert_eq!(
            feature.unmerged_count, 0,
            "no per-branch rev-list in the list"
        );
        let info = repo
            .branch_delete_info("feature")
            .expect("on-demand branch delete info");
        assert_eq!(info.unmerged_count, 1);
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

    /// One `for-each-ref` pass must supply branches, remotes, tags, decorations
    /// and the hash lookup map together (no four separate discovery passes).
    #[test]
    fn single_pass_ref_discovery_produces_all_views() {
        let tmp = TempRepo::new();
        let first = tmp.commit("a.txt", "a\n", "base");
        tmp.git(&["branch", "keep"]);
        tmp.git(&["tag", "v1", &first]);
        tmp.git(&["remote", "add", "origin", "/tmp/git-core-dummy-origin.git"]);
        tmp.git(&["update-ref", "refs/remotes/origin/main", &first]);
        tmp.git(&[
            "config",
            "remote.origin.fetch",
            "+refs/heads/*:refs/remotes/origin/*",
        ]);
        tmp.git(&["config", "branch.main.remote", "origin"]);
        tmp.git(&["config", "branch.main.merge", "refs/heads/main"]);
        let repo = tmp.repo();

        let refs = repo.load_refs().expect("single-pass ref discovery");
        assert!(refs
            .branches
            .iter()
            .any(|b| b.name == "main" && b.is_active));
        assert!(refs
            .branches
            .iter()
            .any(|b| b.name == "keep" && b.is_merged));
        assert!(refs
            .remote_branches
            .iter()
            .any(|b| b.full_name == "origin/main"));
        assert!(refs.tags.iter().any(|t| t.name == "v1" && !t.annotated));
        let decorations = refs.decorations.get(&first).expect("decorations at HEAD");
        assert!(decorations.iter().any(|d| matches!(d, Decoration::Head)));
        assert!(decorations
            .iter()
            .any(|d| matches!(d, Decoration::Tag { name, .. } if name == "v1")));
        assert_eq!(
            refs.ref_by_hash.get(&first).map(String::as_str),
            Some("HEAD"),
            "HEAD must be in the hash lookup map"
        );
    }

    /// A snapshot with many unmerged branches must not serialize per-branch
    /// counts (the old N+1 behaviour). Exact counts come from delete info only.
    #[test]
    fn many_unmerged_branches_have_zero_listed_counts_and_exact_delete_info() {
        let tmp = TempRepo::new();
        tmp.commit("base.txt", "base\n", "base");
        for index in 0..12 {
            let branch = format!("wip-{index}");
            tmp.git(&["checkout", "-q", "-b", &branch]);
            tmp.commit(&format!("f-{index}.txt"), "work\n", "wip work");
            tmp.git(&["checkout", "-q", "main"]);
        }
        let repo = tmp.repo();

        let branches = repo.list_branches().expect("list branches");
        let wip: Vec<_> = branches
            .iter()
            .filter(|b| b.name.starts_with("wip-"))
            .collect();
        assert_eq!(wip.len(), 12);
        assert!(
            wip.iter().all(|b| !b.is_merged && b.unmerged_count == 0),
            "listing must defer exact counts: {wip:?}"
        );
        for index in 0..12 {
            let branch = format!("wip-{index}");
            let info = repo
                .branch_delete_info(&branch)
                .expect("on-demand delete info");
            assert_eq!(info.name, branch);
            assert_eq!(info.unmerged_count, 1);
            assert!(!info.is_merged);
            assert!(!info.has_remote);
        }
    }

    #[test]
    fn branch_delete_info_reports_remote_and_rejects_missing_branches() {
        let remote = TempRepo::bare();
        let tmp = TempRepo::new();
        let url = remote.path.to_string_lossy().to_string();
        tmp.git(&["remote", "add", "origin", &url]);
        tmp.commit("a.txt", "a\n", "base");
        tmp.git(&["push", "-q", "-u", "origin", "main"]);
        tmp.git(&["branch", "tracked"]);
        tmp.git(&["branch", "local-only"]);
        tmp.git(&[
            "push",
            "-q",
            "origin",
            "refs/heads/tracked:refs/heads/tracked",
        ]);
        tmp.git(&["fetch", "-q", "origin"]);
        let repo = tmp.repo();

        let merged = repo
            .branch_delete_info("tracked")
            .expect("merged branch info");
        assert!(merged.is_merged);
        assert_eq!(merged.unmerged_count, 0);
        assert!(merged.has_remote, "tracked branch has a remote counterpart");

        let local = repo
            .branch_delete_info("local-only")
            .expect("local branch info");
        assert!(!local.has_remote);

        let missing = repo.branch_delete_info("nope").expect_err("missing branch");
        assert_eq!(missing.kind, GitErrorKind::BranchNotFound);
    }

    /// `rev-parse --verify` happily resolves `refs/heads/main~1`; delete info
    /// must reject rev-syntax just like checkout/delete, which verify the ref.
    #[test]
    fn branch_delete_info_rejects_rev_syntax() {
        let tmp = TempRepo::new();
        tmp.commit("a.txt", "a\n", "base");
        tmp.commit("b.txt", "b\n", "second");
        let repo = tmp.repo();

        for rev in ["main~1", "main^", "main^{commit}"] {
            let err = repo
                .branch_delete_info(rev)
                .expect_err("rev-syntax is not a branch name");
            assert_eq!(err.kind, GitErrorKind::BranchNotFound, "rev: {rev}");
            assert!(
                err.message.contains("no longer exists"),
                "unexpected message: {}",
                err.message
            );
        }
        // The real branch is still accepted (and fully merged).
        let info = repo.branch_delete_info("main").expect("real branch");
        assert!(info.is_merged);
        assert_eq!(info.unmerged_count, 0);
    }

    /// An unborn HEAD makes `HEAD..refs/heads/main` fail; the delete dialog
    /// must still see the branch's real commit count, and a non-forced delete
    /// must report the same number instead of a misleading zero.
    #[test]
    fn orphan_head_counts_unmerged_commits_for_delete() {
        let tmp = TempRepo::new();
        tmp.commit("a.txt", "a\n", "base");
        tmp.commit("b.txt", "b\n", "second");
        tmp.git(&["checkout", "-q", "--orphan", "wip"]);
        tmp.git(&["rm", "-q", "-rf", "."]);
        assert_eq!(tmp.git(&["symbolic-ref", "HEAD"]), "refs/heads/wip");
        let repo = tmp.repo();

        let info = repo
            .branch_delete_info("main")
            .expect("delete info under an unborn HEAD");
        assert!(!info.is_merged);
        assert_eq!(info.unmerged_count, 2, "both main commits are unmerged");

        let err = repo
            .delete_branch("main", false, false)
            .expect_err("unmerged branch under an orphan HEAD");
        assert_eq!(err.kind, GitErrorKind::Unmerged);
        assert!(
            err.details
                .as_deref()
                .is_some_and(|details| details.contains("2")),
            "delete error must report the real count: {err:?}"
        );
        assert!(tmp.has_ref("refs/heads/main"));
    }
}
