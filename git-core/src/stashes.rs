//! Git stash management (GIT-72).
//!
//! Listing is a metadata-only read of the stash reflog (`git stash list
//! --format=...`): no commit walk and no working-tree scan, so it is cheap
//! enough to include on every `RepoSnapshot`. All mutating commands validate
//! their `stash@{N}` selector before handing it to Git, and never pass a
//! user-supplied string through as an option or an arbitrary revision.

use crate::error::{GitError, GitErrorKind, Result};
use crate::model::{FileDiff, FileDiffSummary, StashEntry};
use crate::util::{parse_git_timestamp, run_git_checked, run_git_text, short_hash};
use crate::GitRepo;

/// Unit separator-delimited fields: hash, selector, reflog subject, time.
const STASH_FORMAT: &str = "%H%x1f%gd%x1f%gs%x1f%ct";

impl GitRepo {
    /// List stashes newest first (`stash@{0}`), from reflog metadata only.
    pub fn list_stashes(&self) -> Result<Vec<StashEntry>> {
        let format = format!("--format={STASH_FORMAT}");
        let raw = run_git_text(self.root(), ["stash", "list", format.as_str()])?;
        Ok(raw.lines().filter_map(parse_stash_line).collect())
    }

    /// Save local changes to a new stash. Rejects a clean tree before spawning
    /// Git so the UI gets an actionable message instead of git's "No local
    /// changes to save" (which the shared error classifier does not know).
    pub fn stash_push(&self, message: Option<&str>, include_untracked: bool) -> Result<()> {
        let status = self.worktree_status()?;
        if status.has_conflicts {
            return Err(GitError::new(
                GitErrorKind::Conflict,
                "Resolve the merge conflicts before creating a stash.",
            ));
        }
        if status.staged.is_empty() && status.unstaged.is_empty() && status.untracked.is_empty() {
            return Err(GitError::new(
                GitErrorKind::NothingToCommit,
                "There are no local changes to save in a stash.",
            ));
        }
        if status.staged.is_empty() && status.unstaged.is_empty() && !include_untracked {
            return Err(GitError::new(
                GitErrorKind::NothingToCommit,
                "Only untracked files are present. Enable 'Include untracked files' to stash them.",
            ));
        }

        let mut args: Vec<&str> = vec!["stash", "push"];
        if include_untracked {
            args.push("--include-untracked");
        }
        let message = message.map(str::trim).filter(|value| !value.is_empty());
        if let Some(message) = message {
            args.push("-m");
            args.push(message);
        }

        let output = run_git_checked(self.root(), &args)?;
        if output.status.success() {
            return Ok(());
        }
        let combined = command_output(&output);
        let lower = combined.to_lowercase();
        if lower.contains("no local changes to save") {
            Err(GitError::new(
                GitErrorKind::NothingToCommit,
                "There are no local changes to save in a stash.",
            ))
        } else if is_conflict(&lower) {
            Err(stash_conflict_error(&combined))
        } else {
            Err(GitError::from_command(&args, &output))
        }
    }

    /// Reapply a stash without removing it from the stash list.
    pub fn stash_apply(&self, reference: &str) -> Result<()> {
        let reference = canonical_stash_ref(reference)?;
        self.run_stash_mutation("apply", &reference)
    }

    /// Reapply a stash and drop it from the list on success.
    pub fn stash_pop(&self, reference: &str) -> Result<()> {
        let reference = canonical_stash_ref(reference)?;
        self.run_stash_mutation("pop", &reference)
    }

    /// Permanently remove a stash entry.
    pub fn stash_drop(&self, reference: &str) -> Result<()> {
        let reference = canonical_stash_ref(reference)?;
        self.run_stash_mutation("drop", &reference)
    }

    /// Lightweight changed-file list for a stash commit, including files that
    /// were stashed with `--include-untracked` (Git keeps those in `stash^3`).
    /// Commit inspection is stash-aware, so resolving the validated selector to
    /// an OID is enough to include the untracked snapshot.
    pub fn stash_files(&self, reference: &str) -> Result<Vec<FileDiffSummary>> {
        let oid = self.resolve_stash_oid(reference)?;
        self.commit_files(&oid)
    }

    /// One file's patch from a stash commit, falling back to the untracked
    /// snapshot in `stash^3` when the file was stashed with `--include-untracked`.
    pub fn stash_file_diff(
        &self,
        reference: &str,
        file_path: &str,
        old_path: Option<&str>,
    ) -> Result<Option<FileDiff>> {
        let oid = self.resolve_stash_oid(reference)?;
        self.commit_file_diff(&oid, file_path, old_path)
    }

    /// Third parent holding `--include-untracked` files, but only for commits
    /// actually listed in `refs/stash`: an octopus merge also has a third
    /// parent and must not be treated as one. Used by commit inspection so a
    /// stash hash clicked in the sidebar shows all of its files on both hosts.
    pub(crate) fn stash_untracked_parent(&self, oid: &str) -> Option<String> {
        let listed = run_git_text(self.root(), ["stash", "list", "--format=%H"]).ok()?;
        if !listed.lines().any(|line| line.trim() == oid) {
            return None;
        }
        self.third_parent(oid)
    }

    /// Run `git stash <action> <validated ref>` and translate conflicts into
    /// the shared `GitErrorKind::Conflict` with a stash-specific recovery hint.
    fn run_stash_mutation(&self, action: &str, reference: &str) -> Result<()> {
        let args: Vec<&str> = vec!["stash", action, reference];
        let output = run_git_checked(self.root(), &args)?;
        if output.status.success() {
            return Ok(());
        }
        let combined = command_output(&output);
        if is_conflict(&combined) {
            return Err(stash_conflict_error(&combined));
        }
        Err(GitError::from_command(&args, &output))
    }

    /// Resolve a *validated* selector to a commit OID so the diff helpers never
    /// see a user-controlled revision string.
    fn resolve_stash_oid(&self, reference: &str) -> Result<String> {
        let reference = canonical_stash_ref(reference)?;
        let revision = format!("{reference}^{{commit}}");
        let output = run_git_checked(
            self.root(),
            ["rev-parse", "--verify", "--quiet", revision.as_str()],
        )?;
        if !output.status.success() {
            return Err(GitError::new(
                GitErrorKind::BranchNotFound,
                "This stash no longer exists. Refresh and try again.",
            ));
        }
        Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
    }

    /// OID of the optional third parent that carries `--include-untracked` files.
    fn third_parent(&self, oid: &str) -> Option<String> {
        let line = run_git_text(self.root(), ["rev-list", "--parents", "-n", "1", oid]).ok()?;
        line.split_whitespace().nth(3).map(str::to_string)
    }
}

/// Both stdout and stderr feed the classifier: `git stash apply` reports
/// conflicts on stdout while other diagnostics go to stderr.
fn command_output(output: &std::process::Output) -> String {
    let stderr = String::from_utf8_lossy(&output.stderr);
    let stdout = String::from_utf8_lossy(&output.stdout);
    format!("{}\n{}", stderr.trim(), stdout.trim())
}

fn stash_conflict_error(details: &str) -> GitError {
    GitError::with_details(
        GitErrorKind::Conflict,
        "The stash conflicts with your current changes. Resolve the conflicts, then commit or stash those changes first.",
        details,
    )
}

/// Phrases Git uses when an apply/pop cannot proceed because of local changes.
fn is_conflict(value: &str) -> bool {
    let lower = value.to_lowercase();
    lower.contains("conflict")
        || lower.contains("could not restore untracked")
        || lower.contains("would be overwritten")
        || lower.contains("needs merge")
        || lower.contains("unmerged")
}

/// Accept only exactly `stash@{<digits>}`; never let a caller smuggle an option
/// or an arbitrary revision through the reference parameter.
fn validate_stash_reference(reference: &str) -> Result<usize> {
    let invalid = || {
        GitError::new(
            GitErrorKind::Other,
            format!("Invalid stash reference '{reference}'. Use stash@{{N}}."),
        )
    };
    let digits = reference
        .strip_prefix("stash@{")
        .and_then(|value| value.strip_suffix('}'))
        .ok_or_else(invalid)?;
    if digits.is_empty() || !digits.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(invalid());
    }
    digits.parse::<usize>().map_err(|_| invalid())
}

fn canonical_stash_ref(reference: &str) -> Result<String> {
    let index = validate_stash_reference(reference)?;
    Ok(format!("stash@{{{index}}}"))
}

/// `git stash list` reflog subjects look like `WIP on main: abc1234 subject`,
/// `On main: my message`, or `index on main: abc1234 subject`.
fn branch_from_reflog(subject: &str) -> Option<String> {
    let rest = ["WIP on ", "On ", "index on "]
        .iter()
        .find_map(|prefix| subject.strip_prefix(prefix))?;
    let branch = rest.split(": ").next()?.trim();
    if branch.is_empty() || branch == "(no branch)" {
        None
    } else {
        Some(branch.to_string())
    }
}

fn parse_stash_line(line: &str) -> Option<StashEntry> {
    let fields: Vec<&str> = line.split('\x1f').collect();
    if fields.len() < 4 {
        return None;
    }
    let hash = fields[0].trim();
    let index = validate_stash_reference(fields[1].trim()).ok()?;
    if hash.is_empty() {
        return None;
    }
    let subject = fields[2];
    Some(StashEntry {
        index,
        reference: format!("stash@{{{index}}}"),
        hash: hash.to_string(),
        short_hash: short_hash(hash),
        message: subject.to_string(),
        branch: branch_from_reflog(subject),
        timestamp: parse_git_timestamp(fields[3]),
    })
}

#[cfg(test)]
mod tests {
    use std::process::Output;

    use super::*;

    #[test]
    fn stash_references_accept_only_stash_at_digits() {
        assert_eq!(validate_stash_reference("stash@{0}").expect("zero"), 0);
        assert_eq!(validate_stash_reference("stash@{123}").expect("index"), 123);
        for bad in [
            "",
            "HEAD",
            "stash",
            "stash@{}",
            "stash@{1.0}",
            "stash@{-1}",
            "stash@{0",
            "stash@{0}; rm -rf /",
            "stash@{0} --all",
            "--all",
            "stash@{ 1 }",
        ] {
            let err = validate_stash_reference(bad).expect_err("must reject");
            assert_eq!(err.kind, GitErrorKind::Other, "case: {bad:?}");
            assert!(err.message.contains("Invalid stash reference"));
        }
    }

    #[test]
    fn reflog_subjects_yield_branch_when_available() {
        assert_eq!(
            branch_from_reflog("WIP on main: abc1234 base commit").as_deref(),
            Some("main")
        );
        assert_eq!(
            branch_from_reflog("On feature/auth: my named stash").as_deref(),
            Some("feature/auth")
        );
        assert_eq!(
            branch_from_reflog("index on main: abc1234 staged work").as_deref(),
            Some("main")
        );
        assert_eq!(branch_from_reflog("WIP on (no branch): abc1234 x"), None);
        assert_eq!(branch_from_reflog("untracked files on main: abc1234 x"), None);
    }

    #[test]
    fn stash_lines_parse_metadata_without_running_git() {
        let hash = "3774aca92ef3d14648e3f7fbd256a1c8cc307dbe";
        let line = format!("{hash}\x1fstash@{{0}}\x1fOn main: WIP test\x1f1797352502");
        let entry = parse_stash_line(&line).expect("valid stash line");
        assert_eq!(entry.index, 0);
        assert_eq!(entry.reference, "stash@{0}");
        assert_eq!(entry.hash, hash);
        assert_eq!(entry.short_hash, "3774aca");
        assert_eq!(entry.message, "On main: WIP test");
        assert_eq!(entry.branch.as_deref(), Some("main"));
        assert_eq!(entry.timestamp, 1_797_352_502_000);

        assert!(parse_stash_line("garbage").is_none());
        assert!(parse_stash_line(&format!("{hash}\x1fHEAD\x1fmsg\x1f0")).is_none());
    }

    #[test]
    fn stash_apply_conflicts_are_recognised_from_either_stream() {
        assert!(is_conflict("CONFLICT (content): Merge conflict in a.txt"));
        assert!(is_conflict("error: could not restore untracked files from stash"));
        assert!(is_conflict("error: Your local changes to the following files would be overwritten"));
        assert!(!is_conflict("fatal: no such ref was specified"));

        let err = stash_conflict_error("CONFLICT in a.txt");
        assert_eq!(err.kind, GitErrorKind::Conflict);
        assert!(err.message.contains("conflicts"));
        assert!(err.details.as_deref().is_some_and(|d| d.contains("CONFLICT")));
    }

    #[test]
    fn repeated_index_digits_are_canonicalised() {
        assert_eq!(canonical_stash_ref("stash@{007}").expect("selector"), "stash@{7}");
    }

    #[test]
    fn command_output_combines_both_streams() {
        let status = Output {
            status: std::process::Command::new("git")
                .arg("--version")
                .output()
                .expect("git installed")
                .status,
            stdout: b"CONFLICT (content)".to_vec(),
            stderr: b"Auto-merging a.txt".to_vec(),
        };
        let combined = command_output(&status);
        assert!(combined.contains("CONFLICT"));
        assert!(combined.contains("Auto-merging"));
    }
}
