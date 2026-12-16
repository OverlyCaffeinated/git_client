//! Remote synchronisation: fetch, pull and push (GIT-50).
//!
//! Every command here goes through [`crate::util::run_git`], so it inherits the
//! shared `GIT_TERMINAL_PROMPT=0` guardrail: a desktop app can never hang on an
//! interactive credential prompt. Failures are translated into the unified
//! [`GitError`] model with actionable messages.
//!
//! GIT-89 adds safe history-rewriting pushes (`--force-with-lease`, never the
//! destructive raw `--force`) and explicit single-tag publish/delete refspecs.

use std::path::Path;
use std::process::Output;

use serde::{Deserialize, Serialize};

use crate::error::{GitError, GitErrorKind, Result};
use crate::model::OperationOutcome;
use crate::util::{run_git, run_git_checked, run_git_no_editor, run_git_text};
use crate::GitRepo;

/// Options for [`GitRepo::push_repo`]. All fields default so older callers that
/// send only `path` (or an empty object) keep the original push behaviour:
/// a first push sets up its upstream, and nothing is forced.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushOptions {
    /// Use `--force-with-lease`: rewrite remote history only when it still
    /// matches the tracking ref we last saw. Never maps to raw `--force`.
    #[serde(default)]
    pub force_with_lease: bool,
    /// Use `-u` on a first push so the branch tracks the chosen remote.
    #[serde(default = "default_set_upstream")]
    pub set_upstream: bool,
    /// Pass `--tags` to publish all local tags alongside the branch.
    #[serde(default)]
    pub push_tags: bool,
}

fn default_set_upstream() -> bool {
    true
}

impl Default for PushOptions {
    fn default() -> Self {
        Self {
            force_with_lease: false,
            set_upstream: default_set_upstream(),
            push_tags: false,
        }
    }
}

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

/// Validate a user-supplied remote name before it reaches argv. A leading `-`
/// could otherwise be parsed as a `git push` option, and an unknown name would
/// only fail late with a cryptic transport error.
fn validate_remote(root: &Path, remote: &str) -> Result<()> {
    if remote.is_empty() || remote.starts_with('-') {
        return Err(GitError::new(
            GitErrorKind::Network,
            "Invalid remote name. Choose a configured remote from the list.",
        ));
    }
    if !remote_names(root).iter().any(|name| name == remote) {
        return Err(GitError::new(
            GitErrorKind::Network,
            format!("Remote '{remote}' is not configured for this repository."),
        ));
    }
    Ok(())
}

/// Validate a tag name and return its fully qualified ref. `check-ref-format`
/// rejects `..`, spaces, control characters and other malformed refs; the
/// explicit leading-`-` check closes the option-injection hole even for names
/// git itself would accept (e.g. `--foo`). A NUL is rejected locally so the
/// malformed ref never reaches argv (where Rust would panic on a CString).
fn validate_tag_ref(root: &Path, tag_name: &str) -> Result<String> {
    if tag_name.is_empty() || tag_name.starts_with('-') || tag_name.contains('\0') {
        return Err(GitError::new(
            GitErrorKind::Other,
            "Invalid tag name. Tag names cannot be empty, start with '-', or contain NUL bytes.",
        ));
    }
    let full = format!("refs/tags/{tag_name}");
    let checked = run_git_checked(root, ["check-ref-format", full.as_str()])?;
    if !checked.status.success() {
        return Err(GitError::new(
            GitErrorKind::Other,
            format!("'{tag_name}' is not a valid tag name."),
        ));
    }
    Ok(full)
}

/// Build the `git push` argv from options. `remote` is `None` when the branch
/// already tracks an upstream, in which case plain `git push` honours it.
/// Keeping this pure lets tests assert that no raw `--force` is ever emitted.
fn push_args(options: &PushOptions, remote: Option<&str>, branch: &str) -> Vec<String> {
    let mut args: Vec<String> = vec!["push".to_string()];
    if options.force_with_lease {
        args.push("--force-with-lease".to_string());
    }
    if options.push_tags {
        args.push("--tags".to_string());
    }
    if let Some(remote) = remote {
        if options.set_upstream {
            args.push("-u".to_string());
        }
        // End option parsing before the positional remote/branch so neither
        // can ever be interpreted as a flag.
        args.push("--".to_string());
        args.push(remote.to_string());
        args.push(branch.to_string());
    }
    args
}

/// Redact the `user:pass@` userinfo of any URL embedded in git's output so a
/// credential-bearing remote address cannot leak into a success toast.
fn redact_url_credentials(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(index) = rest.find("://") {
        out.push_str(&rest[..index + 3]);
        let after = &rest[index + 3..];
        let authority_end = after
            .find(|c: char| c == '/' || c.is_whitespace())
            .unwrap_or(after.len());
        let authority = &after[..authority_end];
        match authority.rfind('@') {
            Some(at) => {
                out.push_str("***@");
                out.push_str(&authority[at + 1..]);
            }
            None => out.push_str(authority),
        }
        rest = &after[authority_end..];
    }
    out.push_str(rest);
    out
}

/// Git writes push progress to stderr; return both streams so the UI can show
/// what happened without losing the remote's diagnostics. URLs are redacted
/// before the text reaches a success toast.
fn push_output_text(output: &Output) -> String {
    let mut text = String::from_utf8_lossy(&output.stdout).into_owned();
    let stderr = String::from_utf8_lossy(&output.stderr);
    if !stderr.trim().is_empty() {
        if !text.trim().is_empty() {
            text.push('\n');
        }
        text.push_str(&stderr);
    }
    redact_url_credentials(text.trim())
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

    /// Publish the current branch using historical defaults (GIT-50).
    ///
    /// Kept as the backward-compatible entry point: an existing upstream is
    /// used as-is; the first push sets one up against `origin` (or the sole
    /// configured remote). Equivalent to `push_repo(&PushOptions::default())`.
    pub fn push(&self) -> Result<()> {
        self.push_repo(&PushOptions::default())
    }

    /// Publish the current branch with explicit options (GIT-89).
    ///
    /// `force_with_lease` passes `--force-with-lease` — so a rewritten local
    /// branch cannot silently overwrite commits that appeared on the remote
    /// since our last fetch — and is never translated to raw `--force`.
    /// `push_tags` passes `--tags`. An existing upstream is used as-is; the
    /// first push chooses `origin` (or the sole remote) and records it when
    /// `set_upstream` is enabled. Detached/unborn HEAD is rejected.
    pub fn push_repo(&self, options: &PushOptions) -> Result<()> {
        let branch = require_branch(self, "push")?;
        let root = self.root();

        if upstream_of(root, &branch).is_some() {
            let args = push_args(options, None, &branch);
            run_git(root, &args)?;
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

        let args = push_args(options, Some(&remote), &branch);
        run_git(root, &args)?;
        Ok(())
    }

    /// Publish one local tag to `remote` using an explicit refspec (GIT-89).
    ///
    /// Both inputs are validated before argv construction, and `--` separates
    /// options from the refspec so a tag name can never be read as a flag.
    /// Returns git's combined output so the UI can report progress.
    pub fn push_tag(&self, remote: &str, tag_name: &str) -> Result<String> {
        let root = self.root();
        validate_remote(root, remote)?;
        let tag_ref = validate_tag_ref(root, tag_name)?;
        let output = run_git(root, ["push", "--", remote, tag_ref.as_str()])?;
        Ok(push_output_text(&output))
    }

    /// Delete one tag from `remote` without touching a same-named branch.
    ///
    /// The explicit `:refs/tags/<name>` refspec is essential: a leading colon
    /// with a bare name could delete a remote branch when a branch and a tag
    /// share the name. Returns git's combined output.
    pub fn delete_remote_tag(&self, remote: &str, tag_name: &str) -> Result<String> {
        let root = self.root();
        validate_remote(root, remote)?;
        let tag_ref = validate_tag_ref(root, tag_name)?;
        let deletion = format!(":{tag_ref}");
        let output = run_git(root, ["push", "--", remote, deletion.as_str()])?;
        Ok(push_output_text(&output))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::git_call_log::Recorder;

    #[test]
    fn push_options_default_to_the_historical_behaviour() {
        let options = PushOptions::default();
        assert!(!options.force_with_lease);
        assert!(options.set_upstream);
        assert!(!options.push_tags);

        let decoded: PushOptions = serde_json::from_str("{}").expect("empty options");
        assert_eq!(decoded, options);
        let decoded: PushOptions = serde_json::from_str(
            r#"{"forceWithLease":true,"setUpstream":false,"pushTags":true}"#,
        )
        .expect("camelCase options");
        assert!(decoded.force_with_lease);
        assert!(!decoded.set_upstream);
        assert!(decoded.push_tags);
    }

    /// The argv builder used by `push_repo` must use the safe lease flag and
    /// never the destructive raw `--force`, with or without an explicit remote.
    #[test]
    fn force_with_lease_flag_is_never_raw_force() {
        let options = PushOptions {
            force_with_lease: true,
            set_upstream: true,
            push_tags: true,
        };
        let tracked = push_args(&options, None, "main");
        assert_eq!(tracked, ["push", "--force-with-lease", "--tags"]);
        let first = push_args(&options, Some("origin"), "main");
        assert_eq!(
            first,
            [
                "push",
                "--force-with-lease",
                "--tags",
                "-u",
                "--",
                "origin",
                "main"
            ]
        );
        for args in [&tracked, &first] {
            assert!(!args.iter().any(|arg| arg == "--force"));
        }
    }

    /// A leading dash on a tag is rejected before any push argv is built.
    #[test]
    fn tag_validation_rejects_option_like_names() {
        let recorder = Recorder::start();
        let err = validate_tag_ref(Path::new("/nonexistent"), "--delete").unwrap_err();
        assert_eq!(err.kind, GitErrorKind::Other);
        assert!(
            err.message.contains("'-'"),
            "error should explain the leading-dash rule: {}",
            err.message
        );
        assert!(
            recorder.calls().is_empty(),
            "validation must happen locally, before spawning git: {:?}",
            recorder.calls()
        );
    }

    #[test]
    fn tag_validation_rejects_nul_bytes() {
        let recorder = Recorder::start();
        let err = validate_tag_ref(Path::new("/nonexistent"), "bad\0tag").unwrap_err();
        assert_eq!(err.kind, GitErrorKind::Other);
        assert!(err.message.contains("NUL"), "{}", err.message);
        assert!(
            recorder.calls().is_empty(),
            "a NUL must be rejected before argv construction: {:?}",
            recorder.calls()
        );
    }

    #[test]
    fn push_output_redacts_embedded_url_credentials() {
        let text = "To https://alice:secret@example.com/org/repo.git\n * [new tag] v1 -> v1";
        let redacted = redact_url_credentials(text);
        assert!(
            !redacted.contains("secret"),
            "credentials must not surface: {redacted}"
        );
        assert!(
            !redacted.contains("alice:"),
            "userinfo must be removed: {redacted}"
        );
        assert!(
            redacted.contains("https://***@example.com/org/repo.git"),
            "host/path must remain: {redacted}"
        );
        assert!(
            redacted.contains("[new tag] v1"),
            "progress text must be preserved"
        );
        assert_eq!(redact_url_credentials("no url here"), "no url here");
        assert_eq!(
            redact_url_credentials("To ssh://git@example.com/repo.git"),
            "To ssh://***@example.com/repo.git"
        );
    }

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
