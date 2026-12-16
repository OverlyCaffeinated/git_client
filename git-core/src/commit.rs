//! Creating commits (GIT-22), amending HEAD (GIT-71) and commit-level history
//! operations (GIT-74), plus quick squash / fixup commits (GIT-85).
//!
//! Every history mutation resolves its `hash` through [`resolve_commit`] before
//! running git, so a user-supplied value can never become an option or an
//! ambiguous ref/path name. All of them mutate refs and/or the work tree; the
//! hosts call them through `blocking_with_clean` and refresh the UI once.

use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::process::Output;

use crate::error::{GitError, GitErrorKind, Result};
use crate::model::{CommitOptions, CommitSummary, RepoCommitConfig, ResetMode, TagDetails};
use crate::util::{run_git, run_git_checked, run_git_no_editor, run_git_stdin};
use crate::GitRepo;

/// GIT-98: never read more than 64 KiB from a `commit.template` file. It is
/// plain text only — nothing inside it is ever executed or expanded by us.
const MAX_TEMPLATE_BYTES: u64 = 64 * 1024;

impl GitRepo {
    /// Validate the composer input, create a commit (honouring Git hooks) and
    /// return the freshly created commit as seen from `HEAD`. With
    /// `opts.amend` set, rewrite `HEAD` instead: staged changes are folded into
    /// it, and a message-only amend needs no staged files at all (GIT-71).
    pub fn commit(&self, opts: &CommitOptions) -> Result<CommitSummary> {
        let summary = opts.summary.trim();
        if summary.is_empty() {
            return Err(GitError::new(
                GitErrorKind::Other,
                "Enter a short commit summary before committing.",
            ));
        }

        if self.author_identity()?.is_none() {
            return Err(GitError::new(
                GitErrorKind::MissingIdentity,
                "Configure a Git name and email before committing. Open the Git settings and set user.name and user.email.",
            ));
        }

        if opts.amend && self.head_info()?.unborn {
            return Err(GitError::new(
                GitErrorKind::Other,
                "Cannot amend when there are no commits yet.",
            ));
        }

        let status = self.worktree_status()?;
        // Conflicted entries are pushed into `staged`, so check them before
        // treating the staged bucket as committable changes.
        if status.has_conflicts {
            return Err(GitError::new(
                GitErrorKind::Conflict,
                "Resolve the merge conflicts before committing. Stage the resolved files first.",
            ));
        }
        // A message-only amend is a valid `git commit --amend` invocation; the
        // staged-changes requirement applies only to brand new commits.
        if !opts.amend && status.staged.is_empty() {
            return Err(GitError::new(
                GitErrorKind::NothingToCommit,
                "There are no staged changes to commit. Stage at least one file first.",
            ));
        }

        let mut args: Vec<&str> = vec!["commit"];
        if opts.amend {
            args.push("--amend");
        }
        args.push("-m");
        args.push(summary);
        let description = opts.description.trim();
        if !description.is_empty() {
            args.push("-m");
            args.push(description);
        }
        // Deliberately no --no-verify: user hooks must keep running.
        run_git(self.root(), &args)?;

        match self.commit_detail("HEAD")? {
            Some(commit) => Ok(commit),
            None => Err(GitError::new(
                GitErrorKind::GitCommand,
                "The commit was created but could not be read back. Refresh and try again.",
            )),
        }
    }

    /// Check out one commit with a detached HEAD (GIT-74). The resolved OID can
    /// never be mistaken for a path or an option; dirty-worktree conflicts are
    /// translated by `GitError::from_command`.
    pub fn checkout_commit(&self, hash: &str) -> Result<()> {
        let oid = resolve_commit(self, hash)?;
        run_git(self.root(), ["checkout", "--detach", oid.as_str(), "--"])?;
        Ok(())
    }

    /// Create a tag at a commit (GIT-74). An empty/absent message creates a
    /// lightweight tag, a non-empty message an annotated one. The name is
    /// checked with `git check-ref-format` and a leading dash is rejected so it
    /// can never be parsed as an option.
    pub fn create_tag(&self, name: &str, target: &str, message: Option<&str>) -> Result<()> {
        let root = self.root();
        validate_tag_name(root, name)?;
        let oid = resolve_commit(self, target)?;

        let full_ref = format!("refs/tags/{name}");
        let exists = run_git_checked(root, ["show-ref", "--verify", "--quiet", full_ref.as_str()])
            .map(|out| out.status.success())
            .unwrap_or(false);
        if exists {
            return Err(GitError::new(
                GitErrorKind::BranchExists,
                format!("A tag named '{name}' already exists."),
            ));
        }

        match message {
            Some(message) if !message.trim().is_empty() => {
                run_git(root, ["tag", "-a", "-m", message, "--", name, oid.as_str()])?;
            }
            _ => {
                run_git(root, ["tag", "--", name, oid.as_str()])?;
            }
        }
        Ok(())
    }

    /// GIT-92: delete one local tag. The name passes the same ref-format guard
    /// as `create_tag` (so a leading dash can never become a git option), and
    /// an exact-ref check gives a friendly error before `git tag -d` runs.
    /// This never touches remotes — remote tag deletion is a separate feature.
    pub fn delete_tag(&self, name: &str) -> Result<()> {
        let root = self.root();
        validate_tag_name(root, name)?;
        let full_ref = format!("refs/tags/{name}");
        if !tag_exists(root, &full_ref) {
            return Err(GitError::new(
                GitErrorKind::BranchNotFound,
                format!("Tag '{name}' no longer exists."),
            ));
        }
        // `--` keeps a validated but unusual name from being read as a flag.
        run_git(root, ["tag", "-d", "--", name])?;
        Ok(())
    }

    /// GIT-92: inspect one local tag without checking it out. A single
    /// `for-each-ref` call distinguishes lightweight from annotated tags and
    /// carries the peeled OID, tagger identity/date and the complete tag body.
    /// Tags on non-commit objects are reported as-is instead of being peeled
    /// into a commit that does not exist.
    pub fn get_tag_details(&self, name: &str) -> Result<TagDetails> {
        let root = self.root();
        validate_tag_name(root, name)?;
        let full_ref = format!("refs/tags/{name}");
        if !tag_exists(root, &full_ref) {
            return Err(GitError::new(
                GitErrorKind::BranchNotFound,
                format!("Tag '{name}' no longer exists."),
            ));
        }

        // 0x1f separates fields, 0x1e terminates a ref record (`for-each-ref`
        // uses `%1f`/`%1e`, not the `%xNN` spelling of `git log`). Both bytes
        // are rejected in a ref name by check-ref-format, so parsing stays
        // unambiguous even when the annotated tag message spans many lines.
        let format = concat!(
            "%(refname)%1f%(objecttype)%1f%(objectname)%1f",
            "%(*objecttype)%1f%(*objectname)%1f%(taggername)%1f",
            "%(taggeremail)%1f%(taggerdate:iso-strict)%1f%(contents)%1e",
        );
        let format_arg = format!("--format={format}");
        // `--` keeps the validated ref pattern from being read as an option.
        let output = run_git(root, [
            "for-each-ref",
            format_arg.as_str(),
            "--",
            full_ref.as_str(),
        ])?;
        let raw = String::from_utf8_lossy(&output.stdout);

        // `for-each-ref` appends one newline after each formatted record;
        // `%(contents)` itself may contain newlines. Drop exactly that one
        // terminator so the tag body keeps its own trailing newline.
        let record = raw
            .split('\x1e')
            .map(|part| part.strip_suffix('\n').unwrap_or(part))
            .map(|part| part.strip_suffix('\r').unwrap_or(part))
            .find(|part| part.split('\x1f').next() == Some(full_ref.as_str()))
            .ok_or_else(|| {
                GitError::new(
                    GitErrorKind::BranchNotFound,
                    format!("Tag '{name}' no longer exists."),
                )
            })?;

        let mut fields = record.splitn(9, '\x1f');
        let _refname = fields.next();
        let object_type = fields.next().unwrap_or("");
        let object_oid = fields.next().unwrap_or("");
        let _peeled_type = fields.next().unwrap_or("");
        let peeled_oid = fields.next().unwrap_or("");
        let tagger_name = fields.next().unwrap_or("");
        let tagger_email = fields.next().unwrap_or("");
        let tagger_date = fields.next().unwrap_or("");
        let contents = fields.next().unwrap_or("");

        let is_annotated = object_type == "tag";
        let target_oid = if peeled_oid.is_empty() {
            object_oid
        } else {
            peeled_oid
        };
        // Lightweight tags have no tag object: `%(taggername)`/`%(contents)`
        // would otherwise describe the pointed-at commit, not the tag.
        Ok(TagDetails {
            name: name.to_string(),
            target_oid: target_oid.to_string(),
            is_annotated,
            tagger_name: is_annotated.then(|| non_empty(tagger_name)).flatten(),
            tagger_email: is_annotated
                .then(|| non_empty(tagger_email.trim_matches(|c| c == '<' || c == '>')))
                .flatten(),
            tagger_date: is_annotated.then(|| non_empty(tagger_date)).flatten(),
            // `%(contents)` on a lightweight tag is the *commit* message; it
            // is discarded above so lightweight `message` stays null.
            message: is_annotated.then(|| non_empty(contents)).flatten(),
        })
    }

    /// Apply a commit's changes to HEAD (GIT-74). Conflicts stop the sequence
    /// and are mapped to `GitErrorKind::Conflict` with recovery instructions.
    pub fn cherry_pick(&self, hash: &str) -> Result<()> {
        let oid = resolve_commit(self, hash)?;
        let args = ["cherry-pick", oid.as_str()];
        let output = run_git_checked(self.root(), args)?;
        if !output.status.success() {
            return Err(mutation_error(&args, &output, "cherry-pick"));
        }
        Ok(())
    }

    /// Apply the inverse of a commit as a new commit (GIT-74). `--no-edit`
    /// keeps the operation non-interactive; merge commits need an explicit
    /// parent and get a clear message instead of raw git output.
    pub fn revert_commit(&self, hash: &str) -> Result<()> {
        let oid = resolve_commit(self, hash)?;
        let args = ["revert", "--no-edit", oid.as_str()];
        let output = run_git_checked(self.root(), args)?;
        if !output.status.success() {
            return Err(mutation_error(&args, &output, "revert"));
        }
        Ok(())
    }

    /// Move HEAD (and optionally the index and working tree) to a commit
    /// (GIT-74). The mode is one of soft/mixed/hard; the resolved OID prevents
    /// option injection and ref/path ambiguity.
    pub fn reset_branch(&self, hash: &str, mode: ResetMode) -> Result<()> {
        let oid = resolve_commit(self, hash)?;
        run_git(self.root(), ["reset", mode.as_arg(), oid.as_str()])?;
        Ok(())
    }

    /// Squash the contiguous, linear range `oldest_oid..HEAD` into one commit
    /// with `message` (GIT-85). This is deliberately *not* an interactive
    /// rebase: every precondition is checked before anything is mutated, and a
    /// failed `git commit` restores the original HEAD with `reset --soft`.
    pub fn squash_commits(&self, oldest_oid: &str, message: &str) -> Result<String> {
        let message = message.trim();
        if message.is_empty() {
            return Err(GitError::new(
                GitErrorKind::Other,
                "Enter a commit message before squashing.",
            ));
        }
        let oldest = resolve_commit(self, oldest_oid)?;
        let head = resolve_commit(self, "HEAD")?;

        // A staged index must not be swept silently into the squashed commit.
        if has_staged_changes(self)? {
            return Err(GitError::new(
                GitErrorKind::Other,
                "You have staged changes. Unstage, stash, or commit them before squashing so they are not swept into the combined commit.",
            ));
        }
        if oldest == head {
            return Err(GitError::new(
                GitErrorKind::Other,
                "Select a commit older than HEAD to squash into.",
            ));
        }

        // `merge-base --is-ancestor` exits 0 for an ancestor, 1 for a commit
        // that is not reachable from HEAD, and >1 for a real git error.
        let ancestor = run_git_checked(
            self.root(),
            ["merge-base", "--is-ancestor", oldest.as_str(), "HEAD"],
        )?;
        match ancestor.status.code() {
            Some(0) => {}
            Some(1) => {
                return Err(GitError::new(
                    GitErrorKind::Other,
                    "The selected commit is not an ancestor of HEAD on the current branch.",
                ));
            }
            _ => {
                return Err(GitError::from_command(
                    &["merge-base", "--is-ancestor"],
                    &ancestor,
                ));
            }
        }

        // The oldest commit must have a parent to soft-reset onto. Resolve it
        // before the merge check: the squashed range is inclusive of `oldest`,
        // so a merge commit at the target must be detected too.
        let parent_spec = format!("{oldest}^1");
        let parent = run_git_checked(
            self.root(),
            ["rev-parse", "--verify", "--end-of-options", parent_spec.as_str()],
        )?;
        if !parent.status.success() {
            return Err(GitError::new(
                GitErrorKind::Other,
                "Cannot squash a root commit. Select a commit that has a parent.",
            ));
        }
        let parent = String::from_utf8_lossy(&parent.stdout).trim().to_string();

        // A merge anywhere in the inclusive range would be lost by a linear
        // soft reset, including when `oldest` itself is that merge commit.
        let merges = run_git(
            self.root(),
            ["rev-list", "--merges", &format!("{parent}..HEAD"), "--"],
        )?;
        if !String::from_utf8_lossy(&merges.stdout).trim().is_empty() {
            return Err(GitError::new(
                GitErrorKind::Other,
                "Cannot squash a range that contains merge commits. Choose a commit above the last merge instead.",
            ));
        }

        // From here on the repository is mutated. `reset --soft` keeps the
        // combined tree in the index; the message travels through stdin so no
        // shell or argv escaping is involved.
        run_git(self.root(), ["reset", "--soft", parent.as_str()])?;
        if let Err(error) = run_git_stdin(self.root(), ["commit", "-F", "-"], message.as_bytes()) {
            // A hook (or any other refusal) must not leave HEAD rewritten with
            // the whole range still staged. Restore the original commit first.
            let _ = run_git(self.root(), ["reset", "--soft", head.as_str()]);
            return Err(error);
        }

        resolve_commit(self, "HEAD")
    }

    /// Create a `fixup! <subject>` commit from the staged changes, targeting an
    /// existing commit (GIT-85). The editor and terminal prompts are disabled so
    /// a desktop/webview host can never block interactive git.
    pub fn create_fixup_commit(&self, target_oid: &str) -> Result<String> {
        let target = resolve_commit(self, target_oid)?;
        if !has_staged_changes(self)? {
            return Err(GitError::new(
                GitErrorKind::NothingToCommit,
                "Stage changes before creating a fixup commit.",
            ));
        }

        let fixup = format!("--fixup={target}");
        run_git_no_editor(self.root(), ["commit", fixup.as_str()])?;
        resolve_commit(self, "HEAD")
    }
}

// --- GIT-98: commit authoring configuration ---------------------------------

/// Read one `git config` value. A missing key exits 1, which is a normal
/// "unset" answer rather than an error; unreadable/invalid output is also
/// treated as unset so callers can offer a sane default.
fn config_value(root: &Path, args: &[&str]) -> Option<String> {
    let output = run_git_checked(root, args).ok()?;
    if !output.status.success() {
        return None;
    }
    let value = String::from_utf8_lossy(&output.stdout).trim().to_string();
    (!value.is_empty()).then_some(value)
}

/// Whether `key` is overridden in the repository's *local* config, even when
/// its value is empty (an empty local value intentionally masks a global one).
fn local_config_present(root: &Path, key: &str) -> bool {
    run_git_checked(root, ["config", "--local", "--get", key])
        .map(|output| output.status.success())
        .unwrap_or(false)
}

/// Read a configured template as plain text, capped at [`MAX_TEMPLATE_BYTES`].
/// Missing or unreadable files degrade to `None` instead of failing the whole
/// config lookup; invalid UTF-8 bytes are replaced lossily. Only regular files
/// are read — a FIFO would otherwise block `read_to_end` forever.
fn read_template(path: &Path) -> Option<String> {
    let mut file = File::open(path).ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    file.by_ref()
        .take(MAX_TEMPLATE_BYTES)
        .read_to_end(&mut bytes)
        .ok()?;
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// GIT-98: effective commit-authoring settings for one repository. Free-function
/// form (like `get_reflog`) so both hosts can call it without a `GitRepo` handle.
pub fn get_repo_commit_config(repo_path: &Path) -> Result<RepoCommitConfig> {
    let root = GitRepo::open(repo_path)?.root().to_path_buf();
    // `--path` expands `~` and resolves relative paths against the repo root.
    let template_path = config_value(&root, &["config", "--path", "commit.template"]);

    Ok(RepoCommitConfig {
        user_name: config_value(&root, &["config", "--get", "user.name"]),
        user_email: config_value(&root, &["config", "--get", "user.email"]),
        is_local_identity: local_config_present(&root, "user.name")
            || local_config_present(&root, "user.email"),
        commit_template: template_path.and_then(|raw| {
            // A relative template path is relative to the repository, not to
            // the process CWD of the git child we spawned with `-C`.
            let path = Path::new(&raw);
            let resolved = if path.is_absolute() {
                path.to_path_buf()
            } else {
                root.join(path)
            };
            read_template(&resolved)
        }),
        gpg_sign_enabled: config_value(&root, &["config", "--bool", "commit.gpgsign"])
            .is_some_and(|value| value.eq_ignore_ascii_case("true")),
    })
}

/// Reject blank identities and anything that could inject extra config lines
/// or confuse a log message. Returns the trimmed value that will be stored.
fn validate_identity(value: &str, field: &str) -> Result<String> {
    // `is_control` also covers '\n', '\r' and '\0', so no control byte can
    // smuggle an extra config line into the value we pass to git.
    if value.chars().any(char::is_control) {
        return Err(GitError::new(
            GitErrorKind::Other,
            format!("Git {field} must not contain line breaks, NUL bytes or other control characters."),
        ));
    }
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(GitError::new(
            GitErrorKind::Other,
            format!("Enter a Git {field} before saving the local identity."),
        ));
    }
    Ok(trimmed.to_string())
}

/// GIT-98: write `user.name` / `user.email` to the repository-local config.
/// Only validated single-line values reach git, never the raw UI string.
pub fn set_repo_identity(repo_path: &Path, name: &str, email: &str) -> Result<()> {
    let name = validate_identity(name, "name")?;
    let email = validate_identity(email, "email")?;
    let root = GitRepo::open(repo_path)?.root().to_path_buf();
    // `--` ends git config's option parsing: a validated value that happens to
    // start with a dash (e.g. "--unset") must be stored literally, not treated
    // as another config option.
    run_git(&root, ["config", "--local", "--", "user.name", name.as_str()])?;
    run_git(&root, ["config", "--local", "--", "user.email", email.as_str()])?;
    Ok(())
}

/// `git diff --cached --quiet` exits 0 when the index matches HEAD, 1 when
/// staged differences exist, and >1 on a real error. Both commands share the
/// check so a fixup never runs on an empty index and a squash never sweeps in
/// staged files.
fn has_staged_changes(repo: &GitRepo) -> Result<bool> {
    let args = ["diff", "--cached", "--quiet"];
    let output = run_git_checked(repo.root(), args)?;
    match output.status.code() {
        Some(0) => Ok(false),
        Some(1) => Ok(true),
        _ => Err(GitError::from_command(&args, &output)),
    }
}

/// Peel a user-supplied revision to a full commit OID. Leading dashes are
/// rejected and `--end-of-options` keeps the value from being parsed as a git
/// option; resolving the OID also avoids ref/path ambiguity in every mutation.
fn resolve_commit(repo: &GitRepo, revision: &str) -> Result<String> {
    let revision = revision.trim();
    if revision.is_empty() || revision.starts_with('-') {
        return Err(GitError::new(
            GitErrorKind::Other,
            "Enter a commit hash that does not start with a dash.",
        ));
    }
    let spec = format!("{revision}^{{commit}}");
    let output = run_git_checked(
        repo.root(),
        ["rev-parse", "--verify", "--end-of-options", spec.as_str()],
    )?;
    if !output.status.success() {
        return Err(GitError::with_details(
            GitErrorKind::BranchNotFound,
            "That commit could not be found. It may have been deleted or rewritten.",
            String::from_utf8_lossy(&output.stderr).trim().to_string(),
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// Reject blank tag names, leading dashes and anything git's own ref-format
/// validator refuses, before touching the repository.
fn validate_tag_name(root: &Path, name: &str) -> Result<()> {
    if name.trim().is_empty() || name.starts_with('-') {
        return Err(GitError::new(
            GitErrorKind::Other,
            "Enter a tag name that does not start with a dash.",
        ));
    }
    let full_ref = format!("refs/tags/{name}");
    let outcome = run_git_checked(root, ["check-ref-format", full_ref.as_str()])?;
    if outcome.status.success() {
        Ok(())
    } else {
        Err(GitError::with_details(
            GitErrorKind::Other,
            "That tag name is not valid. Avoid spaces, '..', '~', '^', ':', '?' and '*'.",
            String::from_utf8_lossy(&outcome.stderr).trim().to_string(),
        ))
    }
}

/// Exact local-tag existence check (`show-ref --verify`, not `rev-parse`, which
/// would also accept rev-syntax and tag names nested under the requested one).
fn tag_exists(root: &Path, full_ref: &str) -> bool {
    run_git_checked(root, ["show-ref", "--verify", "--quiet", full_ref])
        .map(|out| out.status.success())
        .unwrap_or(false)
}

/// Git's `%(...)` atoms are empty strings when they do not apply; map those to
/// `None` so the wire model carries real nulls for lightweight tags.
fn non_empty(value: &str) -> Option<String> {
    if value.is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

/// Cherry-pick and revert stop mid-sequence on conflicts; translate that into
/// an actionable `Conflict` error instead of a generic command failure. Merge
/// commits (which require `-m <parent>`) get an equally explicit hint.
fn mutation_error(args: &[&str], output: &Output, operation: &str) -> GitError {
    let base = GitError::from_command(args, output);
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stderr),
        String::from_utf8_lossy(&output.stdout)
    )
    .to_lowercase();

    if combined.contains("is a merge but no -m option") {
        GitError::with_details(
            GitErrorKind::Other,
            format!(
                "Cannot {operation} a merge commit without choosing a parent. Pick a non-merge commit, or run 'git {operation} -m <parent>' in a terminal."
            ),
            base.details.unwrap_or_default(),
        )
    } else if combined.contains("previous cherry-pick is now empty") {
        // An empty cherry-pick is not a merge conflict; the user needs --skip.
        GitError::with_details(
            GitErrorKind::NothingToCommit,
            "The cherry-pick is empty: those changes are already in HEAD. Use 'git cherry-pick --skip' or '--abort' in a terminal.",
            base.details.unwrap_or_default(),
        )
    } else if combined.contains("would be overwritten by")
        || combined.contains("local changes to the following files")
    {
        // Git refused before starting: there is no sequence to continue/abort.
        base
    } else if combined.contains("could not apply")
        || combined.contains("conflict (")
        || combined.contains("merge conflict")
        || combined.contains("after resolving the conflicts")
    {
        GitError::with_details(
            GitErrorKind::Conflict,
            format!(
                "The {operation} stopped because of conflicts. Resolve the conflicting files, then commit the result or run 'git {operation} --abort'."
            ),
            base.details.unwrap_or_default(),
        )
    } else {
        base
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::model::CommitOptions;
    use crate::GitRepo;

    static NEXT: AtomicUsize = AtomicUsize::new(0);

    struct TestRepo {
        dir: PathBuf,
        repo: GitRepo,
        /// Empty config file outside the work tree; suppresses global/system
        /// Git config in every helper command.
        config_file: PathBuf,
    }

    impl TestRepo {
        fn new() -> Self {
            let unique = format!(
                "gitcore-commit-{}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0),
                NEXT.fetch_add(1, Ordering::Relaxed)
            );
            let dir = std::env::temp_dir().join(&unique);
            fs::create_dir_all(&dir).expect("create temp dir");
            let config_file = std::env::temp_dir().join(format!("{}-gitconfig", unique));
            fs::write(&config_file, b"").expect("create empty git config");
            let test = Self {
                dir: dir.clone(),
                repo: GitRepo { path: dir },
                config_file,
            };
            test.git(&["init", "-q"]);
            test.git(&["config", "user.name", "Test User"]);
            test.git(&["config", "user.email", "test@example.com"]);
            test
        }

        fn git(&self, args: &[&str]) -> String {
            let output = Command::new("git")
                .arg("-C")
                .arg(&self.dir)
                .env("GIT_AUTHOR_NAME", "Test User")
                .env("GIT_AUTHOR_EMAIL", "test@example.com")
                .env("GIT_COMMITTER_NAME", "Test User")
                .env("GIT_COMMITTER_EMAIL", "test@example.com")
                .env("GIT_CONFIG_GLOBAL", &self.config_file)
                .env("GIT_CONFIG_SYSTEM", &self.config_file)
                .args(args)
                .output()
                .expect("run git");
            assert!(
                output.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8_lossy(&output.stdout).trim().to_string()
        }

        fn write(&self, rel: &str, content: &[u8]) {
            let target = self.dir.join(rel);
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).expect("create parent");
            }
            fs::write(target, content).expect("write");
        }

        fn default_branch(&self) -> String {
            self.git(&["symbolic-ref", "--short", "HEAD"])
        }

        fn options(summary: &str, description: &str) -> CommitOptions {
            CommitOptions {
                summary: summary.to_string(),
                description: description.to_string(),
                amend: false,
            }
        }

        fn amend_options(summary: &str, description: &str) -> CommitOptions {
            CommitOptions {
                amend: true,
                ..Self::options(summary, description)
            }
        }
    }

    impl Drop for TestRepo {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
            let _ = fs::remove_file(&self.config_file);
        }
    }

    #[test]
    fn commit_with_body_returns_commit_detail() {
        let t = TestRepo::new();
        t.write("file.txt", b"content\n");
        t.repo.stage_all().expect("stage");

        let commit = t
            .repo
            .commit(&TestRepo::options(
                "Add file",
                "Detailed explanation\nSecond paragraph",
            ))
            .expect("commit");

        assert_eq!(commit.subject, "Add file");
        assert_eq!(commit.author_name, "Test User");
        assert_eq!(commit.author_email, "test@example.com");
        assert!(commit.parents.is_empty(), "root commit has no parents");
        assert!(commit.has_body);
        assert!(commit
            .body
            .as_deref()
            .is_some_and(|body| body.contains("Detailed explanation")));
        assert_eq!(t.git(&["rev-parse", "HEAD"]), commit.hash);
    }

    #[test]
    fn commit_supports_follow_up_commits() {
        let t = TestRepo::new();
        t.write("a.txt", b"a\n");
        t.repo.stage_all().expect("stage");
        let first = t
            .repo
            .commit(&TestRepo::options("first", ""))
            .expect("first");

        t.write("b.txt", b"b\n");
        t.repo.stage_all().expect("stage");
        let second = t
            .repo
            .commit(&TestRepo::options("second", ""))
            .expect("second");

        assert_eq!(second.parents, vec![first.hash.clone()]);
        assert_ne!(first.hash, second.hash);
    }

    #[test]
    fn commit_rejects_blank_summary() {
        let t = TestRepo::new();
        t.write("file.txt", b"content\n");
        t.repo.stage_all().expect("stage");

        let err = t
            .repo
            .commit(&TestRepo::options("   \n  ", ""))
            .expect_err("blank summary must fail");
        assert_ne!(err.kind, GitErrorKind::MissingIdentity);
        assert!(err.message.to_lowercase().contains("summary"));
        assert!(t.git(&["status", "--porcelain=v1"]).contains("A  file.txt"));
    }

    #[test]
    fn commit_requires_configured_identity() {
        let t = TestRepo::new();
        // Production `author_identity()` goes through `run_git`, which inherits
        // the test process environment. Empty *local* values override any
        // machine-global identity regardless of the helper's env overrides.
        t.git(&["config", "--local", "user.name", ""]);
        t.git(&["config", "--local", "user.email", ""]);
        assert_eq!(t.repo.author_identity().expect("identity check"), None);
        t.write("file.txt", b"content\n");
        t.repo.stage_all().expect("stage");

        let err = t
            .repo
            .commit(&TestRepo::options("message", ""))
            .expect_err("missing identity must fail");
        assert_eq!(err.kind, GitErrorKind::MissingIdentity);
        assert!(t.git(&["status", "--porcelain=v1"]).contains("A  file.txt"));
    }

    #[test]
    fn commit_requires_staged_changes() {
        let t = TestRepo::new();
        t.write("file.txt", b"base\n");
        t.repo.stage_all().expect("stage");
        t.repo.commit(&TestRepo::options("base", "")).expect("base");

        t.write("file.txt", b"unstaged edit\n");
        let err = t
            .repo
            .commit(&TestRepo::options("message", ""))
            .expect_err("unstaged-only must fail");
        assert_eq!(err.kind, GitErrorKind::NothingToCommit);
    }

    #[test]
    fn commit_honours_pre_commit_hooks() {
        let t = TestRepo::new();
        let hooks = t.dir.join(".git").join("hooks");
        fs::create_dir_all(&hooks).expect("hooks dir");
        let hook = hooks.join("pre-commit");
        fs::write(&hook, b"#!/bin/sh\necho hook blocked >&2\nexit 1\n").expect("write hook");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).expect("chmod hook");
        }

        t.write("file.txt", b"content\n");
        t.repo.stage_all().expect("stage");
        let err = t
            .repo
            .commit(&TestRepo::options("message", ""))
            .expect_err("hook must block the commit");
        assert_eq!(err.kind, GitErrorKind::GitCommand);
        assert_eq!(t.repo.worktree_status().expect("status").staged.len(), 1);
    }

    #[test]
    fn commit_can_start_from_unborn_head() {
        let t = TestRepo::new();
        assert!(t.repo.head_info().expect("head").unborn);
        t.write("first.txt", b"first\n");
        t.repo.stage_all().expect("stage");

        let commit = t
            .repo
            .commit(&TestRepo::options("initial commit", ""))
            .expect("root commit");
        assert!(!t.repo.head_info().expect("head").unborn);
        assert_eq!(commit.parents.len(), 0);
        assert_eq!(commit.subject, "initial commit");
    }

    #[test]
    fn commit_rejects_conflicted_index_before_creating_a_commit() {
        let t = TestRepo::new();
        t.write("file.txt", b"base\n");
        t.repo.stage_all().expect("stage");
        t.repo.commit(&TestRepo::options("base", "")).expect("base");

        let original = t.default_branch();
        t.git(&["checkout", "-q", "-b", "other"]);
        t.write("file.txt", b"other branch\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "other"]);
        t.git(&["checkout", "-q", &original]);
        t.write("file.txt", b"original branch\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "original"]);

        let merge = Command::new("git")
            .arg("-C")
            .arg(&t.dir)
            .env("GIT_AUTHOR_NAME", "Test User")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test User")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .env("GIT_CONFIG_GLOBAL", &t.config_file)
            .env("GIT_CONFIG_SYSTEM", &t.config_file)
            .args(["merge", "other"])
            .output()
            .expect("merge");
        assert!(!merge.status.success(), "merge should conflict");
        assert!(t.repo.worktree_status().expect("status").has_conflicts);

        let err = t
            .repo
            .commit(&TestRepo::options("resolve", ""))
            .expect_err("conflicts must block the commit");
        assert_eq!(err.kind, GitErrorKind::Conflict);
        assert_eq!(t.git(&["log", "-1", "--format=%s"]), "original");
    }

    #[test]
    fn checkout_commit_detaches_head_and_rejects_bad_revisions() {
        let t = TestRepo::new();
        t.write("a.txt", b"a\n");
        t.repo.stage_all().expect("stage");
        let first = t
            .repo
            .commit(&TestRepo::options("first", ""))
            .expect("first")
            .hash;
        t.write("b.txt", b"b\n");
        t.repo.stage_all().expect("stage");
        t.repo
            .commit(&TestRepo::options("second", ""))
            .expect("second");

        t.repo.checkout_commit(&first).expect("detached checkout");
        let head = t.repo.head_info().expect("head info");
        assert!(head.detached, "HEAD must be detached");
        assert_eq!(head.commit_hash.as_deref(), Some(first.as_str()));
        assert!(!t.dir.join("b.txt").exists(), "worktree follows the OID");

        let missing = t
            .repo
            .checkout_commit("no-such-commit")
            .expect_err("unknown revision");
        assert_eq!(missing.kind, GitErrorKind::BranchNotFound);
        let option = t
            .repo
            .checkout_commit("--help")
            .expect_err("leading dash is an option injection");
        assert_eq!(option.kind, GitErrorKind::Other);
        assert_eq!(t.git(&["rev-parse", "HEAD"]), first);
    }

    #[test]
    fn create_tag_supports_lightweight_and_annotated_tags() {
        let t = TestRepo::new();
        t.write("a.txt", b"a\n");
        t.repo.stage_all().expect("stage");
        let hash = t
            .repo
            .commit(&TestRepo::options("base", ""))
            .expect("base")
            .hash;

        t.repo.create_tag("v-light", &hash, None).expect("lightweight");
        t.repo
            .create_tag("v-ann", &hash, Some("release one"))
            .expect("annotated");

        let tags = t.repo.list_tags().expect("tags");
        assert_eq!(tags.len(), 2);
        let light = tags.iter().find(|tag| tag.name == "v-light").expect("v-light");
        assert!(!light.annotated);
        assert_eq!(light.target_hash, hash);
        let ann = tags.iter().find(|tag| tag.name == "v-ann").expect("v-ann");
        assert!(ann.annotated);
        assert_eq!(ann.target_hash, hash);
        assert!(t
            .git(&["cat-file", "-p", "refs/tags/v-ann"])
            .contains("release one"));

        let duplicate = t
            .repo
            .create_tag("v-light", &hash, None)
            .expect_err("duplicate tag");
        assert_eq!(duplicate.kind, GitErrorKind::BranchExists);
        let bad_name = t
            .repo
            .create_tag("bad name", &hash, None)
            .expect_err("invalid ref name");
        assert_eq!(bad_name.kind, GitErrorKind::Other);
        let dash = t
            .repo
            .create_tag("-v", &hash, None)
            .expect_err("leading dash");
        assert_eq!(dash.kind, GitErrorKind::Other);
        let bad_target = t
            .repo
            .create_tag("v-missing", "no-such-commit", None)
            .expect_err("unknown target");
        assert_eq!(bad_target.kind, GitErrorKind::BranchNotFound);
        assert_eq!(t.repo.list_tags().expect("tags unchanged").len(), 2);
    }

    #[test]
    fn get_tag_details_distinguishes_lightweight_and_annotated_tags() {
        let t = TestRepo::new();
        t.write("a.txt", b"a\n");
        t.repo.stage_all().expect("stage");
        let hash = t
            .repo
            .commit(&TestRepo::options("base", ""))
            .expect("base")
            .hash;

        t.repo.create_tag("v-light", &hash, None).expect("lightweight");
        // `create_tag` takes one -m; write the multi-line body directly so the
        // full annotated message (including blank lines) is exercised.
        t.git(&[
            "tag",
            "-a",
            "-m",
            "release one\n\nnotes\nsecond line",
            "v-ann",
            &hash,
        ]);

        let light = t.repo.get_tag_details("v-light").expect("light details");
        assert_eq!(light.name, "v-light");
        assert_eq!(light.target_oid, hash);
        assert!(!light.is_annotated);
        assert_eq!(light.tagger_name, None);
        assert_eq!(light.tagger_email, None);
        assert_eq!(light.tagger_date, None);
        assert_eq!(light.message, None);

        let ann = t.repo.get_tag_details("v-ann").expect("annotated details");
        assert_eq!(ann.name, "v-ann");
        assert_eq!(ann.target_oid, hash, "peeled commit OID");
        assert!(ann.is_annotated);
        assert_eq!(ann.tagger_name.as_deref(), Some("Test User"));
        assert_eq!(ann.tagger_email.as_deref(), Some("test@example.com"));
        let date = ann.tagger_date.expect("tagger date");
        assert!(date.contains('T') && date.len() >= 20, "ISO date: {date}");
        let message = ann.message.expect("tag message");
        assert!(message.contains("release one"), "message: {message:?}");
        assert!(message.contains("\n\n"), "blank line preserved: {message:?}");
        assert!(message.contains("second line"), "multiline: {message:?}");
    }

    #[test]
    fn get_tag_details_handles_non_commit_targets_and_missing_tags() {
        let t = TestRepo::new();
        t.write("blob.txt", b"just bytes\n");
        let blob = t.git(&["hash-object", "-w", "blob.txt"]);
        assert_eq!(blob.len(), 40);

        // A lightweight tag on a blob has no peel; an annotated one peels to
        // the blob object itself. Neither may be treated as a commit.
        t.git(&["tag", "blob-light", &blob]);
        t.git(&["tag", "-a", "-m", "blob tag", "blob-ann", &blob]);

        let light = t.repo.get_tag_details("blob-light").expect("blob tag");
        assert_eq!(light.target_oid, blob);
        assert!(!light.is_annotated);
        assert_eq!(light.message, None);

        let ann = t.repo.get_tag_details("blob-ann").expect("annotated blob tag");
        assert_eq!(ann.target_oid, blob);
        assert!(ann.is_annotated);
        assert!(ann.tagger_name.is_some());

        let missing = t
            .repo
            .get_tag_details("no-such-tag")
            .expect_err("missing tag");
        assert_eq!(missing.kind, GitErrorKind::BranchNotFound);
        let dash = t.repo.get_tag_details("-bad").expect_err("leading dash");
        assert_eq!(dash.kind, GitErrorKind::Other);
    }

    #[test]
    fn delete_tag_removes_local_tag_and_rejects_bad_names() {
        let t = TestRepo::new();
        t.write("a.txt", b"a\n");
        t.repo.stage_all().expect("stage");
        let hash = t
            .repo
            .commit(&TestRepo::options("base", ""))
            .expect("base")
            .hash;
        t.repo.create_tag("v-one", &hash, None).expect("first tag");
        t.repo.create_tag("v-two", &hash, None).expect("second tag");

        t.repo.delete_tag("v-one").expect("delete local tag");
        assert!(t.git(&["tag", "-l"]).lines().all(|name| name != "v-one"));
        let tags = t.repo.list_tags().expect("tags");
        assert_eq!(tags.len(), 1);
        assert_eq!(tags[0].name, "v-two");

        let missing = t.repo.delete_tag("v-one").expect_err("already deleted");
        assert_eq!(missing.kind, GitErrorKind::BranchNotFound);
        let dash = t.repo.delete_tag("-bad").expect_err("leading dash");
        assert_eq!(dash.kind, GitErrorKind::Other);
        let invalid = t.repo.delete_tag("bad name").expect_err("invalid ref");
        assert_eq!(invalid.kind, GitErrorKind::Other);
        assert_eq!(t.git(&["tag", "-l"]), "v-two", "failed deletes change nothing");
    }

    #[test]
    fn cherry_pick_applies_a_commit_and_maps_conflicts() {
        let t = TestRepo::new();
        t.write("base.txt", b"base\n");
        t.repo.stage_all().expect("stage");
        t.repo.commit(&TestRepo::options("base", "")).expect("base");
        let original = t.default_branch();

        t.git(&["checkout", "-q", "-b", "feature"]);
        t.write("feature.txt", b"feature\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "feature"]);
        let feature = t.git(&["rev-parse", "HEAD"]);
        t.git(&["checkout", "-q", &original]);

        t.repo.cherry_pick(&feature).expect("cherry-pick");
        assert!(t.dir.join("feature.txt").exists());
        assert_eq!(t.git(&["log", "-1", "--format=%s"]), "feature");

        // Conflicting edits stop the sequence and produce an actionable error.
        let c = TestRepo::new();
        c.write("file.txt", b"base\n");
        c.repo.stage_all().expect("stage");
        c.repo.commit(&TestRepo::options("base", "")).expect("base");
        let base_branch = c.default_branch();
        c.git(&["checkout", "-q", "-b", "other"]);
        c.write("file.txt", b"other\n");
        c.git(&["commit", "-qam", "other"]);
        let other = c.git(&["rev-parse", "HEAD"]);
        c.git(&["checkout", "-q", &base_branch]);
        c.write("file.txt", b"main\n");
        c.git(&["commit", "-qam", "main"]);

        let err = c.repo.cherry_pick(&other).expect_err("conflict");
        assert_eq!(err.kind, GitErrorKind::Conflict);
        assert!(err.message.to_lowercase().contains("resolve"));
        assert!(c.repo.worktree_status().expect("status").has_conflicts);
        c.git(&["cherry-pick", "--abort"]);
        assert!(!c.repo.worktree_status().expect("status").has_conflicts);
    }

    #[test]
    fn cherry_pick_refusal_and_empty_pick_are_not_conflicts_to_abort() {
        let t = TestRepo::new();
        t.write("a.txt", b"a\n");
        t.repo.stage_all().expect("stage");
        t.repo.commit(&TestRepo::options("a", "")).expect("a");
        let original = t.default_branch();
        let tip = t.git(&["rev-parse", "HEAD"]);

        // Re-picking the current tip is empty, not a merge conflict.
        let empty = t.repo.cherry_pick(&tip).expect_err("empty cherry-pick");
        assert_eq!(empty.kind, GitErrorKind::NothingToCommit);
        assert!(empty.message.to_lowercase().contains("empty"), "{empty:?}");
        assert!(!empty.message.contains("stopped because of conflicts"), "{empty:?}");

        // A second branch edits the same file while main stays dirty: git
        // refuses before starting, so there is no sequence to --abort.
        t.git(&["checkout", "-q", "-b", "other"]);
        t.write("a.txt", b"other\n");
        t.git(&["commit", "-qam", "other"]);
        let other = t.git(&["rev-parse", "HEAD"]);
        t.git(&["checkout", "-q", &original]);
        t.write("a.txt", b"dirty\n");
        let dirty = t.repo.cherry_pick(&other).expect_err("dirty worktree");
        assert!(!dirty.message.contains("--abort"), "{dirty:?}");
        assert!(
            dirty.message.to_lowercase().contains("uncommitted")
                || dirty.message.to_lowercase().contains("overwritten"),
            "{dirty:?}"
        );
    }

    #[test]
    fn revert_commit_creates_an_inverse_commit_and_explains_merge_commits() {
        let t = TestRepo::new();
        t.write("a.txt", b"a\n");
        t.repo.stage_all().expect("stage");
        t.repo.commit(&TestRepo::options("a", "")).expect("a");
        t.write("b.txt", b"b\n");
        t.repo.stage_all().expect("stage");
        t.repo.commit(&TestRepo::options("b", "")).expect("b");
        let second = t.git(&["rev-parse", "HEAD"]);

        t.repo.revert_commit(&second).expect("revert");
        assert!(!t.dir.join("b.txt").exists());
        assert!(t.git(&["log", "-1", "--format=%s"]).contains("Revert"));

        let m = TestRepo::new();
        m.write("base.txt", b"base\n");
        m.repo.stage_all().expect("stage");
        m.repo.commit(&TestRepo::options("base", "")).expect("base");
        let original = m.default_branch();
        m.git(&["checkout", "-q", "-b", "topic"]);
        m.write("topic.txt", b"topic\n");
        m.git(&["add", "-A"]);
        m.git(&["commit", "-q", "-m", "topic"]);
        m.git(&["checkout", "-q", &original]);
        m.write("main.txt", b"main\n");
        m.git(&["add", "-A"]);
        m.git(&["commit", "-q", "-m", "main"]);
        m.git(&["merge", "-q", "--no-ff", "topic", "-m", "merge topic"]);
        let merge = m.git(&["rev-parse", "HEAD"]);

        let err = m.repo.revert_commit(&merge).expect_err("merge needs a parent");
        assert_eq!(err.kind, GitErrorKind::Other);
        assert!(err.message.contains("merge"));
        assert!(err.message.contains("parent"));
    }

    #[test]
    fn reset_branch_soft_mixed_and_hard_have_distinct_effects() {
        let t = TestRepo::new();
        t.write("file.txt", b"A\n");
        t.repo.stage_all().expect("stage");
        t.repo.commit(&TestRepo::options("A", "")).expect("A");
        let first = t.git(&["rev-parse", "HEAD"]);
        t.write("file.txt", b"B\n");
        t.repo.stage_all().expect("stage");
        t.repo.commit(&TestRepo::options("B", "")).expect("B");

        // A dirty tracked edit plus a staged new file distinguishes all modes.
        t.write("file.txt", b"dirty\n");
        t.write("staged.txt", b"new\n");
        t.repo
            .stage_files(&["staged.txt".to_string()])
            .expect("stage new file");

        t.repo.reset_branch(&first, ResetMode::Soft).expect("soft");
        assert_eq!(t.git(&["rev-parse", "HEAD"]), first);
        let soft = t.repo.worktree_status().expect("soft status");
        assert!(soft.staged.iter().any(|file| file.path == "file.txt"));
        assert!(soft.staged.iter().any(|file| file.path == "staged.txt"));
        assert!(soft.unstaged.iter().any(|file| file.path == "file.txt"));

        t.repo.reset_branch(&first, ResetMode::Mixed).expect("mixed");
        let mixed = t.repo.worktree_status().expect("mixed status");
        assert!(mixed.staged.is_empty(), "mixed resets the index");
        assert!(mixed.unstaged.iter().any(|file| file.path == "file.txt"));
        assert!(mixed.untracked.iter().any(|file| file.path == "staged.txt"));

        t.repo.reset_branch(&first, ResetMode::Hard).expect("hard");
        let hard = t.repo.worktree_status().expect("hard status");
        assert!(hard.staged.is_empty());
        assert!(hard.unstaged.is_empty());
        assert_eq!(
            fs::read_to_string(t.dir.join("file.txt")).expect("restored file"),
            "A\n"
        );
        // `--hard` resets tracked paths; it does not delete untracked files.
        assert!(t.dir.join("staged.txt").exists());

        let bad = t
            .repo
            .reset_branch("--hard", ResetMode::Hard)
            .expect_err("option injection");
        assert_eq!(bad.kind, GitErrorKind::Other);
    }

    #[test]
    fn amend_rewrites_message_without_staged_changes() {
        let t = TestRepo::new();
        t.write("file.txt", b"content\n");
        t.repo.stage_all().expect("stage");
        let original = t
            .repo
            .commit(&TestRepo::options("Original", "Old body"))
            .expect("original");
        let original_tree = t.git(&["rev-parse", "HEAD^{tree}"]);
        assert!(t.repo.worktree_status().expect("status").staged.is_empty());

        let amended = t
            .repo
            .commit(&TestRepo::amend_options("Fixed summary", "New body"))
            .expect("message-only amend");

        assert_eq!(amended.subject, "Fixed summary");
        assert!(amended
            .body
            .as_deref()
            .is_some_and(|body| body.contains("New body")));
        assert_ne!(amended.hash, original.hash);
        assert_eq!(amended.parents, original.parents);
        // The tree is untouched: only the commit object was rewritten.
        assert_eq!(t.git(&["rev-parse", "HEAD^{tree}"]), original_tree);
        assert_eq!(t.git(&["rev-parse", "HEAD"]), amended.hash);
    }

    #[test]
    fn amend_includes_staged_changes() {
        let t = TestRepo::new();
        t.write("a.txt", b"a\n");
        t.repo.stage_all().expect("stage");
        let original = t
            .repo
            .commit(&TestRepo::options("base", ""))
            .expect("base");

        t.write("b.txt", b"b\n");
        t.repo.stage_all().expect("stage b");
        let amended = t
            .repo
            .commit(&TestRepo::amend_options("base with b", ""))
            .expect("staged amend");

        assert_eq!(amended.subject, "base with b");
        assert_eq!(amended.parents, original.parents);
        assert_ne!(amended.hash, original.hash);
        let files = t.git(&["ls-tree", "--name-only", "HEAD"]);
        assert!(files.contains("a.txt"), "original file missing: {files}");
        assert!(files.contains("b.txt"), "staged file missing: {files}");
        assert!(t.repo.worktree_status().expect("status").staged.is_empty());
    }

    #[test]
    fn amend_rejects_unborn_head() {
        let t = TestRepo::new();
        assert!(t.repo.head_info().expect("head").unborn);
        t.write("file.txt", b"content\n");
        t.repo.stage_all().expect("stage");

        let err = t
            .repo
            .commit(&TestRepo::amend_options("nope", ""))
            .expect_err("amend must fail on an unborn HEAD");
        assert_eq!(err.kind, GitErrorKind::Other);
        assert!(err.message.to_lowercase().contains("no commits yet"));
        assert!(t.repo.head_info().expect("head").unborn);
        assert!(t.git(&["status", "--porcelain=v1"]).contains("A  file.txt"));

        // Message-only amends must be rejected just as clearly.
        t.repo.unstage_all().expect("unstage");
        let err = t
            .repo
            .commit(&TestRepo::amend_options("nope", ""))
            .expect_err("message-only amend must fail on an unborn HEAD");
        assert_eq!(err.kind, GitErrorKind::Other);
        assert!(t.repo.head_info().expect("head").unborn);
    }

    #[test]
    fn amend_keeps_identity_and_conflict_guards() {
        let t = TestRepo::new();
        t.git(&["config", "--local", "user.name", ""]);
        t.git(&["config", "--local", "user.email", ""]);
        t.write("file.txt", b"base\n");
        t.repo.stage_all().expect("stage");
        // Seed HEAD with the helper (env identity), then clear local identity.
        t.git(&["commit", "-q", "-m", "base"]);
        assert_eq!(t.repo.author_identity().expect("identity check"), None);
        let err = t
            .repo
            .commit(&TestRepo::amend_options("message", ""))
            .expect_err("missing identity must block an amend");
        assert_eq!(err.kind, GitErrorKind::MissingIdentity);
        t.git(&["config", "--local", "user.name", "Test User"]);
        t.git(&["config", "--local", "user.email", "test@example.com"]);

        let branch = t.default_branch();
        t.git(&["checkout", "-q", "-b", "other"]);
        t.write("file.txt", b"other branch\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "other"]);
        t.git(&["checkout", "-q", &branch]);
        t.write("file.txt", b"original branch\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "original"]);
        let original = t.git(&["rev-parse", "HEAD"]);
        let merge = Command::new("git")
            .arg("-C")
            .arg(&t.dir)
            .env("GIT_AUTHOR_NAME", "Test User")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test User")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .env("GIT_CONFIG_GLOBAL", &t.config_file)
            .env("GIT_CONFIG_SYSTEM", &t.config_file)
            .args(["merge", "other"])
            .output()
            .expect("merge");
        assert!(!merge.status.success(), "merge should conflict");
        assert!(t.repo.worktree_status().expect("status").has_conflicts);
        let err = t
            .repo
            .commit(&TestRepo::amend_options("resolve", ""))
            .expect_err("conflicts must block an amend");
        assert_eq!(err.kind, GitErrorKind::Conflict);
        assert_eq!(t.git(&["rev-parse", "HEAD"]), original);
    }

    // ---- GIT-85: quick squash & fixup commits ----------------------------

    #[test]
    fn squash_commits_combines_three_linear_commits_with_custom_message() {
        let t = TestRepo::new();
        // Root commit stays outside the range; the three commits above it are
        // squashed into one, preserving the combined tree.
        t.write("root.txt", b"root\n");
        t.repo.stage_all().expect("stage");
        t.repo.commit(&TestRepo::options("root", "")).expect("root");

        t.write("a.txt", b"a\n");
        t.repo.stage_all().expect("stage");
        let oldest = t.repo.commit(&TestRepo::options("first", "")).expect("first");

        t.write("b.txt", b"b\n");
        t.repo.stage_all().expect("stage");
        t.repo.commit(&TestRepo::options("second", "")).expect("second");

        t.write("c.txt", b"c\n");
        t.repo.stage_all().expect("stage");
        t.repo.commit(&TestRepo::options("third", "")).expect("third");

        let combined_tree = t.git(&["rev-parse", "HEAD^{tree}"]);
        let new_oid = t
            .repo
            .squash_commits(&oldest.hash, "  Squashed history  ")
            .expect("squash");

        assert_eq!(t.git(&["rev-parse", "HEAD"]), new_oid);
        assert_eq!(t.git(&["rev-list", "--count", "HEAD"]), "2"); // root + squashed
        assert_eq!(t.git(&["log", "-1", "--format=%s", "HEAD"]), "Squashed history");
        assert_eq!(t.git(&["rev-parse", "HEAD^{tree}"]), combined_tree);
        for file in ["root.txt", "a.txt", "b.txt", "c.txt"] {
            assert!(t.dir.join(file).exists(), "{file} survived the squash");
        }
    }

    #[test]
    fn squash_commits_refuses_staged_changes_without_moving_head() {
        let t = TestRepo::new();
        t.write("a.txt", b"a\n");
        t.repo.stage_all().expect("stage");
        let first = t.repo.commit(&TestRepo::options("first", "")).expect("first");
        t.write("b.txt", b"b\n");
        t.repo.stage_all().expect("stage");
        t.repo.commit(&TestRepo::options("second", "")).expect("second");

        t.write("staged.txt", b"staged\n");
        t.repo.stage_all().expect("stage staged file");

        let before = t.git(&["rev-parse", "HEAD"]);
        let err = t
            .repo
            .squash_commits(&first.hash, "msg")
            .expect_err("staged changes must block a squash");
        assert!(err.message.to_lowercase().contains("stage"), "{}", err.message);
        assert_eq!(t.git(&["rev-parse", "HEAD"]), before);
        assert!(t
            .git(&["diff", "--cached", "--name-only"])
            .contains("staged.txt"));
    }

    #[test]
    fn squash_commits_refuses_merge_in_range_without_moving_head() {
        let t = TestRepo::new();
        t.write("base.txt", b"base\n");
        t.repo.stage_all().expect("stage");
        t.repo.commit(&TestRepo::options("base", "")).expect("base");

        let main = t.default_branch();
        t.git(&["checkout", "-q", "-b", "side"]);
        t.write("side.txt", b"side\n");
        t.repo.stage_all().expect("stage");
        t.repo.commit(&TestRepo::options("side", "")).expect("side commit");

        t.git(&["checkout", "-q", &main]);
        t.write("main.txt", b"main\n");
        t.repo.stage_all().expect("stage");
        // A non-root target keeps the merge check reachable: the root guard now
        // runs first (so the parent can be used as the inclusive range start).
        let oldest = t.repo.commit(&TestRepo::options("main", "")).expect("main commit");
        t.git(&["merge", "-q", "--no-ff", "-m", "merge side", "side"]);

        let before = t.git(&["rev-parse", "HEAD"]);
        let err = t
            .repo
            .squash_commits(&oldest.hash, "msg")
            .expect_err("a merge in range must block a linear squash");
        assert!(err.message.to_lowercase().contains("merge"), "{}", err.message);
        assert_eq!(t.git(&["rev-parse", "HEAD"]), before);
    }

    #[test]
    fn squash_commits_refuses_merge_as_oldest_without_moving_head() {
        let t = TestRepo::new();
        t.write("base.txt", b"base\n");
        t.repo.stage_all().expect("stage");
        t.repo.commit(&TestRepo::options("base", "")).expect("base");

        let main = t.default_branch();
        t.git(&["checkout", "-q", "-b", "side"]);
        t.write("side.txt", b"side\n");
        t.repo.stage_all().expect("stage");
        t.repo.commit(&TestRepo::options("side", "")).expect("side commit");

        t.git(&["checkout", "-q", &main]);
        t.write("main.txt", b"main\n");
        t.repo.stage_all().expect("stage");
        t.repo.commit(&TestRepo::options("main", "")).expect("main commit");
        t.git(&["merge", "-q", "--no-ff", "-m", "merge side", "side"]);
        let merge = t.git(&["rev-parse", "HEAD"]);

        t.write("tip.txt", b"tip\n");
        t.repo.stage_all().expect("stage");
        t.repo.commit(&TestRepo::options("tip", "")).expect("tip commit");
        let before = t.git(&["rev-parse", "HEAD"]);

        // `merge..HEAD` alone would inspect only the tip and silently drop the
        // merge's second parent, so the target itself must be included.
        let err = t
            .repo
            .squash_commits(&merge, "msg")
            .expect_err("the oldest commit may itself be a merge");
        assert!(err.message.to_lowercase().contains("merge"), "{}", err.message);
        assert_eq!(t.git(&["rev-parse", "HEAD"]), before);
        assert_eq!(
            t.git(&["rev-list", "--parents", "-n", "1", &merge])
                .split_whitespace()
                .count(),
            3, // merge oid + two parents
            "the merge must keep both parents"
        );
    }

    #[test]
    fn squash_commits_restores_head_when_commit_fails() {
        let t = TestRepo::new();
        t.write("file.txt", b"base\n");
        t.repo.stage_all().expect("stage");
        t.repo.commit(&TestRepo::options("base", "")).expect("base");

        t.write("file.txt", b"changed\n");
        t.repo.stage_all().expect("stage");
        let oldest = t.repo.commit(&TestRepo::options("change", "")).expect("change");

        // Net-zero tree change: after `reset --soft <parent>` the index matches
        // HEAD, so `git commit -F -` fails and exercises the rollback path.
        t.write("file.txt", b"base\n");
        t.repo.stage_all().expect("stage");
        t.repo.commit(&TestRepo::options("revert", "")).expect("revert");
        let before = t.git(&["rev-parse", "HEAD"]);

        t.repo
            .squash_commits(&oldest.hash, "msg")
            .expect_err("an empty commit must be refused");
        assert_eq!(t.git(&["rev-parse", "HEAD"]), before);
        assert_eq!(t.git(&["diff", "--cached", "--name-only"]), "");
        assert_eq!(std::fs::read_to_string(t.dir.join("file.txt")).unwrap(), "base\n");
    }

    #[test]
    fn squash_commits_rejects_root_commit_leading_dash_and_blank_message() {
        let t = TestRepo::new();
        t.write("a.txt", b"a\n");
        t.repo.stage_all().expect("stage");
        let first = t.repo.commit(&TestRepo::options("first", "")).expect("first");
        t.write("b.txt", b"b\n");
        t.repo.stage_all().expect("stage");
        t.repo.commit(&TestRepo::options("second", "")).expect("second");

        let before = t.git(&["rev-parse", "HEAD"]);
        let err = t
            .repo
            .squash_commits(&first.hash, "msg")
            .expect_err("a root commit has no parent to reset onto");
        assert!(err.message.to_lowercase().contains("root"), "{}", err.message);

        let err = t
            .repo
            .squash_commits("--all", "msg")
            .expect_err("leading dash must be rejected");
        assert!(err.message.to_lowercase().contains("dash"), "{}", err.message);

        let err = t
            .repo
            .squash_commits(&first.hash, "   ")
            .expect_err("blank message must be rejected");
        assert!(err.message.to_lowercase().contains("message"), "{}", err.message);

        assert_eq!(t.git(&["rev-parse", "HEAD"]), before);
    }

    #[test]
    fn create_fixup_commit_uses_fixup_subject() {
        let t = TestRepo::new();
        t.write("file.txt", b"one\n");
        t.repo.stage_all().expect("stage");
        let first = t
            .repo
            .commit(&TestRepo::options("Original subject", ""))
            .expect("first");

        t.write("file.txt", b"two\n");
        t.repo.stage_all().expect("stage");

        let new_oid = t.repo.create_fixup_commit(&first.hash).expect("fixup");
        assert_eq!(t.git(&["rev-parse", "HEAD"]), new_oid);
        assert_eq!(
            t.git(&["log", "-1", "--format=%s", "HEAD"]),
            "fixup! Original subject"
        );
        assert_eq!(t.git(&["rev-list", "--count", "HEAD"]), "2");
    }

    #[test]
    fn create_fixup_commit_requires_staged_changes() {
        let t = TestRepo::new();
        t.write("file.txt", b"one\n");
        t.repo.stage_all().expect("stage");
        let first = t.repo.commit(&TestRepo::options("subject", "")).expect("first");

        let err = t
            .repo
            .create_fixup_commit(&first.hash)
            .expect_err("no staged changes");
        assert_eq!(err.kind, GitErrorKind::NothingToCommit);
        assert!(err.message.to_lowercase().contains("stage"));
        assert_eq!(t.git(&["rev-parse", "HEAD"]), first.hash);
    }

    // ---- GIT-98: identity, commit.template and gpgsign ---------------------

    #[test]
    fn set_repo_identity_updates_local_config_and_is_read_back() {
        let t = TestRepo::new();
        set_repo_identity(&t.dir, "  Ada Lovelace  ", "ada@example.com").expect("save identity");

        assert_eq!(t.git(&["config", "--local", "user.name"]), "Ada Lovelace");
        assert_eq!(t.git(&["config", "--local", "user.email"]), "ada@example.com");

        let config = get_repo_commit_config(&t.dir).expect("config");
        assert_eq!(config.user_name.as_deref(), Some("Ada Lovelace"));
        assert_eq!(config.user_email.as_deref(), Some("ada@example.com"));
        assert!(config.is_local_identity, "identity was written locally");
        assert_eq!(config.commit_template, None);
        assert!(!config.gpg_sign_enabled);
    }

    #[test]
    fn set_repo_identity_rejects_blank_and_multiline_values() {
        let t = TestRepo::new();
        let before = t.git(&["config", "--local", "user.name"]);
        for (name, email) in [
            ("   ", "ada@example.com"),
            ("Ada", "  "),
            ("Ada\nBash", "ada@example.com"),
            ("Ada", "ada@example.com\r\nnext"),
            ("Ada\0", "ada@example.com"),
            ("Ada\u{1b}", "ada@example.com"),
        ] {
            let err = set_repo_identity(&t.dir, name, email).expect_err("invalid identity");
            assert_eq!(err.kind, GitErrorKind::Other);
        }
        assert_eq!(t.git(&["config", "--local", "user.name"]), before);
    }

    #[test]
    fn set_repo_identity_stores_leading_dash_values_literally() {
        let t = TestRepo::new();
        // Without `--`, git config parses these as its own options (`--unset`
        // would remove the key) instead of as the values to write.
        set_repo_identity(&t.dir, "--unset", "-ada@example.com").expect("save identity");

        assert_eq!(t.git(&["config", "--local", "--get", "user.name"]), "--unset");
        assert_eq!(
            t.git(&["config", "--local", "--get", "user.email"]),
            "-ada@example.com"
        );
        let config = get_repo_commit_config(&t.dir).expect("config");
        assert_eq!(config.user_name.as_deref(), Some("--unset"));
        assert_eq!(config.user_email.as_deref(), Some("-ada@example.com"));
    }

    #[test]
    fn commit_template_is_read_when_configured_and_none_when_missing() {
        let t = TestRepo::new();
        let template = "Subject line\n\n# Please enter the commit message\nBody line\n";
        t.write("commit-message.txt", template.as_bytes());
        t.git(&["config", "commit.template", "commit-message.txt"]);

        let config = get_repo_commit_config(&t.dir).expect("configured template");
        assert_eq!(config.commit_template.as_deref(), Some(template));

        // A configured-but-missing file is ignored gracefully.
        t.git(&["config", "commit.template", "no-such-template.txt"]);
        let missing = get_repo_commit_config(&t.dir).expect("missing template");
        assert_eq!(missing.commit_template, None);

        t.git(&["config", "--unset", "commit.template"]);
        let unset = get_repo_commit_config(&t.dir).expect("unset template");
        assert_eq!(unset.commit_template, None);
    }

    #[test]
    fn commit_template_is_capped_at_64_kib() {
        let t = TestRepo::new();
        let content = "x".repeat(MAX_TEMPLATE_BYTES as usize + 512);
        t.write("huge.txt", content.as_bytes());
        t.git(&["config", "commit.template", "huge.txt"]);
        let config = get_repo_commit_config(&t.dir).expect("capped template");
        assert_eq!(
            config.commit_template.expect("template").len(),
            MAX_TEMPLATE_BYTES as usize
        );
    }

    #[test]
    fn commit_config_reads_gpgsign_bool() {
        let t = TestRepo::new();
        assert!(!get_repo_commit_config(&t.dir).expect("config").gpg_sign_enabled);
        t.git(&["config", "commit.gpgsign", "true"]);
        assert!(get_repo_commit_config(&t.dir).expect("config").gpg_sign_enabled);
        t.git(&["config", "commit.gpgsign", "false"]);
        assert!(!get_repo_commit_config(&t.dir).expect("config").gpg_sign_enabled);
    }
}
