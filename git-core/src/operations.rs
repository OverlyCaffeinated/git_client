//! Branch integration and conflict-recovery operations (GIT-76).
//!
//! Merge, rebase, rename, continue and abort are thin wrappers over the git CLI.
//! Every mutation goes through [`crate::util::run_git`] (or
//! [`crate::util::run_git_no_editor`] for `--continue`), so the shared
//! `GIT_TERMINAL_PROMPT=0` guardrail applies and an editor can never hang the
//! desktop app. Conflicts are normal outcomes here: they map to
//! [`GitErrorKind::Conflict`] and leave the operation state files in place so
//! `RepoSnapshot.operation` can drive the in-progress banner.

use std::collections::HashSet;
use std::env;
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use tempfile::TempDir;

use crate::editor_helper::{HELPER_BIN_ENV, MODE_ENV, PAYLOAD_ENV};
use crate::error::{GitError, GitErrorKind, Result};
use crate::model::{OperationOutcome, RebaseAction, RebasePlanEntry, RebaseTodo, RebaseTodoItem};
use crate::util::{run_git, run_git_checked, run_git_no_editor, run_git_text, run_git_with_env};
use crate::GitRepo;

/// Upper bound on commits offered in one interactive rebase. Beyond this the
/// todo is capped and `RebaseTodo.truncated` tells the UI to explain it.
pub const MAX_REBASE_TODO_ITEMS: usize = 200;

/// Reject blank names and leading dashes (option injection) before touching git.
fn validate_arg(name: &str, action: &str) -> Result<()> {
    if name.trim().is_empty() || name.starts_with('-') {
        return Err(GitError::new(
            GitErrorKind::BranchNotFound,
            format!("Enter a valid ref to {action}."),
        ));
    }
    Ok(())
}

/// True when `full_ref` exists (same helper semantics as `branches.rs`).
fn ref_exists(root: &Path, full_ref: &str) -> bool {
    run_git_checked(root, ["show-ref", "--verify", "--quiet", full_ref])
        .map(|out| out.status.success())
        .unwrap_or(false)
}

/// Resolve a local branch (`feature`) or remote-tracking branch
/// (`origin/feature`) to a full ref. Returning the full ref avoids git's
/// branch/tag ambiguity warnings and keeps path-like names literal after `--`.
fn integration_ref(root: &Path, name: &str) -> Result<String> {
    let local = format!("refs/heads/{name}");
    if ref_exists(root, &local) {
        return Ok(local);
    }
    let remote = format!("refs/remotes/{name}");
    if ref_exists(root, &remote) {
        return Ok(remote);
    }
    Err(GitError::new(
        GitErrorKind::BranchNotFound,
        format!("Branch '{name}' no longer exists. Choose a local or remote branch."),
    ))
}

/// Convert a failed integration command into a `Conflict` when git reported
/// (or left behind) one, with an actionable recovery message.
fn map_conflict(repo: &GitRepo, err: GitError, action: &str) -> GitError {
    let details = err.details.clone().unwrap_or_default();
    let lower = format!("{details} {}", err.message).to_lowercase();
    // A dirty worktree makes git refuse before starting; there is no operation
    // to Continue/Abort then. Only a real in-progress operation earns the
    // banner-style recovery message.
    let operation_in_progress = repo.current_operation().ok().flatten().is_some();
    if operation_in_progress
        && (err.kind == GitErrorKind::Conflict
            || lower.contains("conflict")
            || lower.contains("could not apply"))
    {
        GitError::with_details(
            GitErrorKind::Conflict,
            format!(
                "The {action} stopped with conflicts. Resolve the conflicting files in Changes, then Continue or Abort from the banner."
            ),
            details,
        )
    } else {
        err
    }
}

fn run_mapped(repo: &GitRepo, args: &[&str], action: &str, no_editor: bool) -> Result<()> {
    let root = repo.root();
    let outcome = if no_editor {
        run_git_no_editor(root, args)
    } else {
        run_git(root, args)
    };
    match outcome {
        Ok(_) => Ok(()),
        Err(err) => Err(map_conflict(repo, err, action)),
    }
}

/// Resolve an OID/ref to a full commit hash. `--end-of-options` and the
/// explicit leading-dash rejection stop a hostile value from becoming a git
/// option; `^{commit}` also rejects tags pointing at non-commits.
fn resolve_commit(root: &Path, oid: &str, action: &str) -> Result<String> {
    if oid.trim().is_empty() || oid.starts_with('-') {
        return Err(GitError::new(
            GitErrorKind::BranchNotFound,
            format!("Enter a valid commit to {action}."),
        ));
    }
    let spec = format!("{oid}^{{commit}}");
    let outcome = run_git_checked(
        root,
        ["rev-parse", "--verify", "--end-of-options", spec.as_str()],
    )?;
    if !outcome.status.success() {
        return Err(GitError::new(
            GitErrorKind::BranchNotFound,
            format!("The commit to {action} could not be found. It may have been rewritten."),
        ));
    }
    Ok(String::from_utf8_lossy(&outcome.stdout).trim().to_string())
}

/// A validated, canonical plan row: action + full OID + optional new message.
type PlannedEntry = (RebaseAction, String, Option<String>);

/// A contiguous `squash`/`fixup` run. Git opens the commit-message editor at
/// most once for the whole run, and only if at least one line is a squash, so
/// the message queue needs exactly one record for it (a `K` when blank).
#[derive(Default)]
struct SquashGroup {
    has_squash: bool,
    message: Option<String>,
}

/// Emit the single queue record for a finished squash/fixup run. A fixup-only
/// run never invokes the editor, and a blank squash message keeps git's own
/// composed template via an explicit `K` record.
fn emit_squash_message(messages: &mut Vec<u8>, run: SquashGroup) {
    if !run.has_squash {
        return;
    }
    match run.message {
        Some(message) => crate::editor_helper::encode_message(messages, &message),
        None => crate::editor_helper::encode_keep(messages),
    }
}

/// Generated todo and per-step commit messages. The `TempDir` owns every file
/// involved, so an early return, conflict or panic can never leave orphans.
struct RebasePayload {
    dir: TempDir,
}

impl RebasePayload {
    fn new(plan: &[PlannedEntry]) -> Result<Self> {
        let dir = tempfile::Builder::new()
            .prefix("git84-rebase-")
            .tempdir()
            .map_err(GitError::io)?;
        let mut todo = String::new();
        let mut messages = Vec::new();
        let mut run: Option<SquashGroup> = None;
        for (action, oid, new_message) in plan {
            if matches!(action, RebaseAction::Squash | RebaseAction::Fixup) {
                // Consecutive squash/fixup lines are one editor invocation.
                // The last non-blank message in the run wins; a blank run is
                // represented by an explicit Keep record below.
                let group = run.get_or_insert_with(SquashGroup::default);
                if *action == RebaseAction::Squash {
                    group.has_squash = true;
                }
                if let Some(message) = new_message {
                    if !message.trim().is_empty() {
                        group.message = Some(message.clone());
                    }
                }
            } else {
                // Any other line ends the run; git finalises the combined
                // commit (and calls the editor, if needed) before the next
                // command is applied.
                if let Some(group) = run.take() {
                    emit_squash_message(&mut messages, group);
                }
                // An explicit `drop` line keeps git's `missingCommitsCheck`
                // from rejecting a plan that intentionally removes commits.
                if *action == RebaseAction::Drop {
                    todo.push_str("drop ");
                    todo.push_str(oid);
                    todo.push('\n');
                    continue;
                }
            }
            todo.push_str(action.as_arg());
            todo.push(' ');
            todo.push_str(oid);
            todo.push('\n');
            if *action == RebaseAction::Reword {
                match new_message {
                    Some(message) if !message.trim().is_empty() => {
                        crate::editor_helper::encode_message(&mut messages, message);
                    }
                    // Unreachable via the public API (reword messages are
                    // validated), but keep the queue aligned if reused.
                    _ => crate::editor_helper::encode_keep(&mut messages),
                }
            }
        }
        if let Some(group) = run.take() {
            emit_squash_message(&mut messages, group);
        }
        std::fs::write(dir.path().join("todo"), todo).map_err(GitError::io)?;
        std::fs::write(dir.path().join("messages"), messages).map_err(GitError::io)?;
        std::fs::write(dir.path().join("message-index"), "0").map_err(GitError::io)?;
        Ok(Self { dir })
    }

    /// The editor command handed to git through the environment. It contains
    /// only a validated path (and a static flag) — never a commit message,
    /// author name or OID — and is quoted for both POSIX shells and `cmd.exe`,
    /// which is how Git itself launches editors on each platform.
    fn editor_command(&self, message_mode: bool) -> Result<String> {
        let path = helper_path()?;
        // Git for Windows runs editors through its bundled sh.exe; forward
        // slashes are accepted by CreateProcess and avoid backslash escapes.
        #[cfg(windows)]
        let literal = path.to_string_lossy().replace('\\', "/");
        #[cfg(not(windows))]
        let literal = path.to_string_lossy().into_owned();
        if literal.contains('"')
            || literal.contains('\n')
            || literal.contains('\r')
            || literal.contains('$')
            || literal.contains('`')
            // Backslashes are special inside POSIX double quotes; on Windows
            // they were already replaced with forward slashes above.
            || (cfg!(not(windows)) && literal.contains('\\'))
        {
            return Err(GitError::new(
                GitErrorKind::Other,
                "The interactive rebase helper path contains unsupported characters.",
            ));
        }
        let command = format!("\"{literal}\"");
        Ok(if message_mode {
            format!("{command} --message")
        } else {
            command
        })
    }
}

/// Production uses the running app/rpc executable; tests override it with the
/// `git84-editor-helper` binary Cargo builds for this crate.
fn helper_path() -> Result<PathBuf> {
    if let Some(path) = env::var_os(HELPER_BIN_ENV) {
        return Ok(PathBuf::from(path));
    }
    env::current_exe().map_err(GitError::io)
}

impl GitRepo {
    /// Merge `name` (a local branch or a remote-tracking branch such as
    /// `origin/main`) into the checked-out branch.
    ///
    /// `--no-edit` keeps git from opening an editor for the merge commit;
    /// `--no-ff` is opt-in from the confirmation dialog. A conflicting merge
    /// surfaces as `GitErrorKind::Conflict` while leaving `MERGE_HEAD` behind.
    pub fn merge_branch(&self, name: &str, no_fast_forward: bool) -> Result<()> {
        validate_arg(name, "merge")?;
        let root = self.root();
        let target = integration_ref(root, name)?;
        // Keep the full ref as the merge argument (unambiguous, literal after
        // `--`) but set the commit subject to the short name the user chose;
        // otherwise git writes "Merge branch 'refs/heads/name'".
        let subject = format!("Merge branch '{name}'");
        let mut args = vec!["merge", "--no-edit"];
        if no_fast_forward {
            args.push("--no-ff");
        }
        args.push("-m");
        args.push(subject.as_str());
        args.push("--");
        args.push(target.as_str());
        run_mapped(self, &args, "merge", false)
    }

    /// Rebase the checked-out branch onto `name` (local or remote-tracking).
    /// Conflicts map to `GitErrorKind::Conflict` and leave rebase state behind.
    pub fn rebase_branch(&self, onto: &str) -> Result<()> {
        validate_arg(onto, "rebase onto")?;
        let root = self.root();
        let target = integration_ref(root, onto)?;
        run_mapped(self, &["rebase", "--", target.as_str()], "rebase", false)
    }

    /// Rename a local branch with `git branch -m`. The old name must exist and
    /// the new one must satisfy `git check-ref-format refs/heads/<newName>`;
    /// neither is allowed to begin with a dash.
    pub fn rename_branch(&self, old_name: &str, new_name: &str) -> Result<()> {
        validate_arg(old_name, "rename")?;
        validate_arg(new_name, "rename to")?;
        let root = self.root();
        let old_ref = format!("refs/heads/{old_name}");
        if !ref_exists(root, &old_ref) {
            return Err(GitError::new(
                GitErrorKind::BranchNotFound,
                format!("Branch '{old_name}' no longer exists."),
            ));
        }
        let new_ref = format!("refs/heads/{new_name}");
        let outcome = run_git_checked(root, ["check-ref-format", new_ref.as_str()])?;
        if !outcome.status.success() {
            return Err(GitError::with_details(
                GitErrorKind::Other,
                "That branch name is not valid. Avoid spaces, '..', '~', '^', ':' and '*'.",
                String::from_utf8_lossy(&outcome.stderr).trim().to_string(),
            ));
        }
        if ref_exists(root, &new_ref) {
            return Err(GitError::new(
                GitErrorKind::BranchExists,
                format!("A branch named '{new_name}' already exists."),
            ));
        }
        run_git(root, ["branch", "-m", "--", old_name, new_name])?;
        Ok(())
    }

    /// Continue the operation detected in this worktree. `GIT_EDITOR=true`
    /// makes `merge --continue` / `rebase --continue` non-interactive.
    pub fn continue_operation(&self) -> Result<()> {
        let operation = self.current_operation()?.ok_or_else(|| {
            GitError::new(
                GitErrorKind::Other,
                "There is no operation in progress to continue.",
            )
        })?;
        let verb = match operation {
            crate::model::RepoOperation::Merge => "merge",
            crate::model::RepoOperation::Rebase => "rebase",
            crate::model::RepoOperation::CherryPick => "cherry-pick",
            crate::model::RepoOperation::Revert => "revert",
        };
        run_mapped(self, &[verb, "--continue"], "continue", true)
    }

    /// Abort the operation detected in this worktree, restoring the pre-operation
    /// state. No editor is involved.
    pub fn abort_operation(&self) -> Result<()> {
        let operation = self.current_operation()?.ok_or_else(|| {
            GitError::new(
                GitErrorKind::Other,
                "There is no operation in progress to abort.",
            )
        })?;
        let verb = match operation {
            crate::model::RepoOperation::Merge => "merge",
            crate::model::RepoOperation::Rebase => "rebase",
            crate::model::RepoOperation::CherryPick => "cherry-pick",
            crate::model::RepoOperation::Revert => "revert",
        };
        run_git(self.root(), [verb, "--abort"])?;
        Ok(())
    }

    /// Commits in `<onto>..HEAD` in chronological apply order (oldest first),
    /// for the interactive rebase planner (GIT-84). Merge commits are rejected
    /// up front: v1 produces a linear todo and cannot preserve their topology.
    /// At most [`MAX_REBASE_TODO_ITEMS`] are returned; `truncated` reports that
    /// the range was larger so the UI can explain the cap.
    pub fn get_rebase_todo(&self, onto_oid: &str) -> Result<RebaseTodo> {
        let root = self.root();
        let onto = resolve_commit(root, onto_oid, "rebase from")?;
        let range = format!("{onto}..HEAD");

        let merges = run_git_text(root, ["log", "--merges", "--format=%H", range.as_str(), "--"])?;
        if !merges.trim().is_empty() {
            return Err(GitError::new(
                GitErrorKind::Other,
                "This range contains merge commits. Interactive rebase currently supports linear history only; choose a base after the last merge.",
            ));
        }

        let total: usize = run_git_text(root, ["rev-list", "--count", range.as_str(), "--"])?
            .trim()
            .parse()
            .unwrap_or(0);
        // Git applies --max-count before --reverse, so skipping the *newest*
        // excess commits is what leaves the oldest `MAX_REBASE_TODO_ITEMS`
        // commits in apply order.
        let max_arg = format!("--max-count={MAX_REBASE_TODO_ITEMS}");
        let skip_arg = format!("--skip={}", total.saturating_sub(MAX_REBASE_TODO_ITEMS));
        let log = run_git_text(
            root,
            [
                "log",
                "--reverse",
                "--no-merges",
                max_arg.as_str(),
                skip_arg.as_str(),
                "--format=%H%x00%h%x00%s%x00%an%x00%aI",
                range.as_str(),
                "--",
            ],
        )?;

        let mut items = Vec::new();
        for record in log.lines() {
            let fields: Vec<&str> = record.split('\0').collect();
            if fields.len() < 5 {
                continue;
            }
            items.push(RebaseTodoItem {
                oid: fields[0].to_string(),
                short_oid: fields[1].to_string(),
                summary: fields[2].to_string(),
                author: fields[3].to_string(),
                date: fields[4].to_string(),
                action: RebaseAction::Pick,
            });
        }
        Ok(RebaseTodo {
            truncated: total > items.len(),
            total,
            items,
        })
    }

    /// Apply a user-edited rebase plan with `git rebase -i` and a non-interactive
    /// sequence editor (GIT-84). Every OID is validated, the first non-dropped
    /// entry cannot squash/fixup onto nothing, and a dirty or already-in-progress
    /// worktree is refused before git touches any refs.
    ///
    /// A reword/`edit` stop or a conflict is a normal [`OperationOutcome`]: the
    /// `rebase-merge` state is intentionally left behind so the existing
    /// Continue/Abort banner can drive recovery.
    pub fn run_interactive_rebase(
        &self,
        onto_oid: &str,
        entries: Vec<RebasePlanEntry>,
    ) -> Result<OperationOutcome> {
        let root = self.root();
        let onto = resolve_commit(root, onto_oid, "rebase onto")?;

        // The planner caps the todo at MAX_REBASE_TODO_ITEMS. Refuse a larger
        // range here too, so a direct RPC/Tauri caller cannot silently drop
        // every commit past the cap. An unparsable count fails closed.
        let range = format!("{onto}..HEAD");
        let total: usize = run_git_text(root, ["rev-list", "--count", range.as_str(), "--"])?
            .trim()
            .parse()
            .unwrap_or(usize::MAX);
        if total > MAX_REBASE_TODO_ITEMS {
            return Err(GitError::new(
                GitErrorKind::Other,
                format!(
                    "This range has {total} commits; interactive rebase supports at most {MAX_REBASE_TODO_ITEMS}. Choose a more recent base so no commits are dropped."
                ),
            ));
        }

        if self.current_operation()?.is_some() {
            return Err(GitError::new(
                GitErrorKind::Other,
                "Finish or abort the operation already in progress before starting an interactive rebase.",
            ));
        }
        let status = self.get_status()?;
        if status.has_conflicts
            || !status.staged.is_empty()
            || !status.unstaged.is_empty()
            || !status.untracked.is_empty()
        {
            return Err(GitError::new(
                GitErrorKind::Other,
                "Commit or stash your working-tree changes before starting an interactive rebase.",
            ));
        }
        if entries.is_empty() {
            return Err(GitError::new(
                GitErrorKind::Other,
                "There are no commits to rebase. Choose an earlier commit as the base.",
            ));
        }

        let mut seen = HashSet::new();
        let mut first_action: Option<RebaseAction> = None;
        let mut plan = Vec::with_capacity(entries.len());
        for entry in &entries {
            let oid = resolve_commit(root, &entry.oid, "rebase")?;
            if !seen.insert(oid.clone()) {
                return Err(GitError::new(
                    GitErrorKind::Other,
                    "A commit appears more than once in the rebase plan.",
                ));
            }
            if entry.action == RebaseAction::Reword
                && entry
                    .new_message
                    .as_deref()
                    .map(|message| message.trim().is_empty())
                    .unwrap_or(true)
            {
                return Err(GitError::new(
                    GitErrorKind::Other,
                    "Every reword needs a non-empty commit message.",
                ));
            }
            if entry.action != RebaseAction::Drop && first_action.is_none() {
                first_action = Some(entry.action);
            }
            plan.push((entry.action, oid, entry.new_message.clone()));
        }
        if matches!(first_action, Some(RebaseAction::Squash | RebaseAction::Fixup)) {
            return Err(GitError::new(
                GitErrorKind::Other,
                "The first commit in a rebase plan cannot be squash or fixup.",
            ));
        }

        let payload = RebasePayload::new(&plan)?;
        // `GIT_TERMINAL_PROMPT=0`, null stdin and the C locale come from the
        // shared builder; these editors are pure file rewriters, never TTYs.
        let envs = [
            ("GIT_SEQUENCE_EDITOR", OsString::from(payload.editor_command(false)?)),
            ("GIT_EDITOR", OsString::from(payload.editor_command(true)?)),
            (MODE_ENV, OsString::from("1")),
            (PAYLOAD_ENV, payload.dir.path().as_os_str().to_os_string()),
            ("GIT_MERGE_AUTOEDIT", OsString::from("no")),
        ];
        let args = ["rebase", "-i", onto.as_str()];
        let strings = ["rebase", "-i", onto.as_str()];
        // GIT-94: go through the instrumented runner so an interactive rebase
        // is recorded in the command log like every other git invocation.
        let output = run_git_with_env(root, args, &envs)?;
        let details = format!(
            "{}{}",
            String::from_utf8_lossy(&output.stderr),
            String::from_utf8_lossy(&output.stdout)
        );
        let stopped = self.current_operation()?.is_some();

        if output.status.success() {
            return Ok(if stopped {
                OperationOutcome::StoppedForEdit {
                    message: "The interactive rebase stopped at an edit step. Review the commit, then Continue or Abort from the banner."
                        .into(),
                }
            } else {
                OperationOutcome::Completed {
                    message: "Interactive rebase completed.".into(),
                }
            });
        }
        if stopped {
            let lower = details.to_lowercase();
            let message = if lower.contains("conflict") || lower.contains("could not apply") {
                "The interactive rebase stopped with conflicts. Resolve them in Changes, then Continue or Abort from the banner."
            } else {
                "The interactive rebase stopped before finishing. Review the state, then Continue or Abort from the banner."
            };
            // A short git excerpt makes the toast actionable without dumping
            // the whole rebase trace into the UI.
            let excerpt: String = details
                .trim()
                .chars()
                .take(400)
                .collect();
            return Ok(OperationOutcome::Conflicts {
                message: format!("{message}\n{excerpt}"),
            });
        }
        Err(GitError::from_command(&strings, &output))
    }
}
