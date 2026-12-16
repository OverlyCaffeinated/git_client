//! In-memory activity log for the `git` subprocesses run by [`crate::util`]
//! (GIT-94).
//!
//! The log is process-global but bounded: at most [`COMMAND_LOG_CAPACITY`]
//! entries are retained, with each stdout/stderr preview capped at
//! [`PREVIEW_LIMIT_BYTES`]. Entries are appended **after** a child process has
//! finished, so the mutex is never held while spawning or waiting on `git`.
//!
//! Everything buffered here is untrusted output from a child process, so basic
//! auth credentials in URLs are redacted before an entry is stored.

use std::collections::VecDeque;
use std::io;
use std::path::Path;
use std::sync::{Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;

use crate::error::Result;

/// Maximum number of entries retained in the ring buffer.
pub const COMMAND_LOG_CAPACITY: usize = 200;
/// Maximum size (in bytes) of each stored stdout/stderr preview: 4 KiB.
pub const PREVIEW_LIMIT_BYTES: usize = 4 * 1024;

/// One recorded `git` invocation. All fields are camelCase on the wire.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommandLogEntry {
    /// Monotonically increasing id; survives clearing the buffer.
    pub id: u64,
    /// Wall-clock time when the entry was recorded, in Unix milliseconds.
    pub timestamp_ms: u64,
    /// Repository path passed to `git -C`.
    pub repo_path: String,
    /// The arguments following `git -C <repo>` (no binary, no `-C <repo>`).
    pub args: Vec<String>,
    /// Child exit status; `-1` when it was terminated by a signal.
    pub exit_code: i32,
    /// Wall-clock time spent in the child process, in milliseconds.
    pub duration_ms: u64,
    /// UTF-8 stdout, redacted and truncated to 4 KiB.
    pub stdout_preview: String,
    /// UTF-8 stderr, redacted and truncated to 4 KiB.
    pub stderr_preview: String,
    /// Heuristic: true for commands that can change the repository.
    pub is_mutation: bool,
    /// Spawn/IO failure text when the child could not be started (`exit_code`
    /// is then `-1`). Absent for invocations that actually produced an output.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub io_error: Option<String>,
}

/// The ring buffer itself. Keeping `record` / `get` / `clear` as methods lets
/// tests exercise them on isolated instances instead of racing on the process
/// global buffer with the many other tests that spawn git concurrently.
#[derive(Debug, Default)]
pub(crate) struct CommandLog {
    entries: VecDeque<GitCommandLogEntry>,
    next_id: u64,
}

impl CommandLog {
    /// Append one finished invocation to the ring buffer. The caller has
    /// already waited on the child, so no lock is held while git runs.
    fn record(
        &mut self,
        repo: &Path,
        args: &[String],
        exit_code: i32,
        duration_ms: u64,
        stdout: &[u8],
        stderr: &[u8],
    ) {
        self.record_with_io_error(repo, args, exit_code, duration_ms, stdout, stderr, None);
    }

    fn record_with_io_error(
        &mut self,
        repo: &Path,
        args: &[String],
        exit_code: i32,
        duration_ms: u64,
        stdout: &[u8],
        stderr: &[u8],
        io_error: Option<String>,
    ) {
        let args: Vec<String> = args.iter().map(|arg| redact_credentials(arg)).collect();
        let stdout_preview = truncate_preview(&redact_credentials(&String::from_utf8_lossy(stdout)));
        let stderr_preview = truncate_preview(&redact_credentials(&String::from_utf8_lossy(stderr)));
        let is_mutation = is_mutation(&args);

        if self.entries.len() >= COMMAND_LOG_CAPACITY {
            self.entries.pop_front();
        }
        let id = self.next_id;
        self.next_id = self.next_id.saturating_add(1);
        self.entries.push_back(GitCommandLogEntry {
            id,
            timestamp_ms: now_ms(),
            repo_path: repo.to_string_lossy().into_owned(),
            args,
            exit_code,
            duration_ms,
            stdout_preview,
            stderr_preview,
            is_mutation,
            io_error,
        });
    }

    /// Record a failed spawn/IO attempt: there is no child output to capture,
    /// so the diagnostic lives in `io_error` and the exit code is `-1`.
    fn record_io_failure(
        &mut self,
        repo: &Path,
        args: &[String],
        duration_ms: u64,
        error: &io::Error,
    ) {
        self.record_with_io_error(
            repo,
            args,
            -1,
            duration_ms,
            b"",
            b"",
            Some(redact_credentials(&error.to_string())),
        );
    }

    /// Most recent entries first, optionally limited to one repository and
    /// clamped to [`COMMAND_LOG_CAPACITY`].
    fn get(&self, repo_path: Option<&str>, limit: Option<usize>) -> Vec<GitCommandLogEntry> {
        let wanted = limit.unwrap_or(COMMAND_LOG_CAPACITY).min(COMMAND_LOG_CAPACITY);
        let wanted_repo = repo_path.map(repo_key);
        self.entries
            .iter()
            .rev()
            .filter(|entry| {
                wanted_repo
                    .as_deref()
                    .is_none_or(|key| repo_key(&entry.repo_path) == key)
            })
            .take(wanted)
            .cloned()
            .collect()
    }

    /// Drop all buffered entries. Ids keep increasing across a clear.
    fn clear(&mut self) {
        self.entries.clear();
    }
}

/// Mirror of the UI's `rootKey`: strip trailing separators and fold Windows
/// drive-letter casing so the optional repo filter means the same thing on
/// both sides of the host bridge (a trailing `/` is not a different repo).
fn repo_key(path: &str) -> String {
    let trimmed = path.trim().trim_end_matches(|c| c == '/' || c == '\\');
    let is_windows = trimmed.starts_with("\\\\")
        || (trimmed.len() >= 2
            && trimmed.as_bytes()[0].is_ascii_alphabetic()
            && trimmed.as_bytes()[1] == b':');
    if is_windows {
        trimmed.to_ascii_lowercase()
    } else {
        trimmed.to_string()
    }
}

static COMMAND_LOG: OnceLock<Mutex<CommandLog>> = OnceLock::new();

fn log() -> &'static Mutex<CommandLog> {
    COMMAND_LOG.get_or_init(|| Mutex::new(CommandLog::default()))
}

fn lock_log() -> MutexGuard<'static, CommandLog> {
    // A panic in one worker must not permanently break the activity console.
    log().lock().unwrap_or_else(PoisonError::into_inner)
}

/// Replace `scheme://user:pass@host` with `scheme://***@host` in any string.
///
/// Applied to arguments, stdout and stderr before they reach the ring buffer,
/// so a remote URL can never leak a token into the UI. The scan only considers
/// the authority of a `scheme://` URL, so ordinary e-mail addresses in git
/// output (`alice@example.com`) are left alone.
pub(crate) fn redact_credentials(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    let mut copied = 0usize;
    let mut search = 0usize;

    while let Some(relative) = input[search..].find("://") {
        let scheme_end = search + relative + 3;
        // The authority ends at the path, query, fragment, a quote/bracket or
        // whitespace (several URLs can appear in one git error message).
        let authority_end = input[scheme_end..]
            .find(|c: char| {
                matches!(c, '/' | '?' | '#' | '\'' | '"' | '<' | '>' | ',' | ')' | '(')
                    || c.is_whitespace()
            })
            .map(|offset| scheme_end + offset)
            .unwrap_or(input.len());
        let authority = &input[scheme_end..authority_end];

        // Use the *last* '@': a password may itself contain '@' (e.g.
        // `https://alice:p@ss@example.com`), and redacting at the first one
        // would leak the password tail into the ring buffer and the UI.
        if let Some(at) = authority.rfind('@') {
            if at > 0 {
                out.push_str(&input[copied..scheme_end]);
                out.push_str("***");
                // Keep the '@' and everything after it; only userinfo is hidden.
                copied = scheme_end + at;
            }
        }
        search = authority_end;
    }

    out.push_str(&input[copied..]);
    out
}

/// Truncate on a UTF-8 character boundary, never splitting a multi-byte char.
fn truncate_preview(text: &str) -> String {
    if text.len() <= PREVIEW_LIMIT_BYTES {
        return text.to_string();
    }
    let mut end = PREVIEW_LIMIT_BYTES;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    text[..end].to_string()
}

/// Index of the git subcommand, skipping global options and their values.
fn subcommand_index(args: &[String]) -> Option<usize> {
    let mut index = 0usize;
    while index < args.len() {
        let arg = args[index].as_str();
        if !arg.starts_with('-') {
            return Some(index);
        }
        // Global options that consume the next token must not be mistaken for
        // the subcommand (e.g. `git -C /repo commit`).
        let takes_value = matches!(
            arg,
            "-C" | "-c" | "--git-dir" | "--work-tree" | "--namespace" | "--exec-path"
                | "--super-prefix" | "--config-env"
        );
        index += if takes_value { 2 } else { 1 };
    }
    None
}

/// Non-option tokens of a subcommand's argv, ignoring the values consumed by
/// options such as `stash -m <message>` or `branch --contains <commit>`.
fn positional_args<'a>(args: &'a [String], takes_value: fn(&str) -> bool) -> Vec<&'a str> {
    let mut out = Vec::new();
    let mut index = 0usize;
    while index < args.len() {
        let arg = args[index].as_str();
        if arg == "--" {
            out.extend(args[index + 1..].iter().map(String::as_str));
            break;
        }
        if arg.starts_with('-') {
            // `--opt=value` embeds its value, so it never consumes a token.
            if takes_value(arg) && !arg.contains('=') {
                index += 1;
            }
        } else {
            out.push(arg);
        }
        index += 1;
    }
    out
}

/// Commands that can change the worktree, index, refs or the remote. Anything
/// not listed (including unknown future read commands) is treated as read-only
/// so background polling does not drown out user actions in the UI. For a few
/// listed commands the sub-arguments decide: a read-only form (e.g. `stash
/// list`, `branch --list`, `config user.name`) must not be counted as a
/// mutation just because the command also has a write form.
pub(crate) fn is_mutation(args: &[String]) -> bool {
    const MUTATIONS: &[&str] = &[
        "add",
        "am",
        "apply",
        "archive",
        "branch",
        "checkout",
        "cherry-pick",
        "clean",
        "clone",
        "commit",
        "commit-tree",
        "config",
        "fetch",
        "gc",
        "hash-object",
        "init",
        "merge",
        "mv",
        "notes",
        "prune",
        "pull",
        "push",
        "rebase",
        "remote",
        "replace",
        "reset",
        "restore",
        "revert",
        "rm",
        "sparse-checkout",
        "stash",
        "submodule",
        "switch",
        "tag",
        "update-index",
        "update-ref",
        "worktree",
    ];
    // Query/list flags that never write, shared by `branch` and `tag`.
    const QUERY_FLAGS: &[&str] = &[
        "-l",
        "--list",
        "-a",
        "--all",
        "-r",
        "--remotes",
        "-v",
        "-vv",
        "--verbose",
        "--show-current",
        "--contains",
        "--no-contains",
        "--merged",
        "--no-merged",
        "--points-at",
        "--verify",
    ];

    let Some(index) = subcommand_index(args) else {
        return false;
    };
    let command = args[index].as_str();
    if !MUTATIONS.contains(&command) {
        return false;
    }
    let rest = &args[index + 1..];

    match command {
        // `git stash list` / `git stash show` only read the stash stack. Note
        // that `-m` takes a value, so `stash push -m show` stays a mutation.
        "stash" => !matches!(
            positional_args(rest, |arg| arg == "-m" || arg == "--message").first().copied(),
            Some("list" | "show")
        ),
        "worktree" => positional_args(rest, |_| false).first().copied() != Some("list"),
        // Bare `git remote` / `git remote -v` just lists remotes; `show` and
        // `get-url` are reads too. Everything else adds/removes/renames.
        "remote" => !matches!(
            positional_args(rest, |_| false).first().copied(),
            None | Some("show" | "get-url")
        ),
        "config" => {
            let read_flag = rest
                .iter()
                .any(|arg| arg.starts_with("--get") || arg == "--list" || arg == "-l");
            let write_flag = rest.iter().any(|arg| {
                matches!(
                    arg.as_str(),
                    "--add"
                        | "--replace-all"
                        | "--unset"
                        | "--unset-all"
                        | "--remove-section"
                        | "--rename-section"
                )
            });
            let positional_count = positional_args(rest, |arg| {
                matches!(
                    arg,
                    "-f" | "--file"
                        | "--get"
                        | "--get-all"
                        | "--get-regexp"
                        | "--add"
                        | "--replace-all"
                        | "--unset"
                        | "--unset-all"
                        | "--remove-section"
                        | "--rename-section"
                        | "--type"
                )
            })
            .len();
            !(read_flag || (!write_flag && positional_count < 2))
        }
        "branch" | "tag" => {
            // `tag -a` creates an annotated tag; only `branch -a` means "all".
            let query_flag = rest.iter().any(|arg| {
                QUERY_FLAGS.contains(&arg.as_str()) && !(command == "tag" && arg == "-a")
            });
            let positional_count = positional_args(rest, |arg| {
                matches!(
                    arg,
                    "--contains"
                        | "--no-contains"
                        | "--merged"
                        | "--no-merged"
                        | "--points-at"
                )
            })
            .len();
            !(query_flag || positional_count == 0)
        }
        // Hashing without `-w` never writes an object to the object database.
        "hash-object" => rest.iter().any(|arg| arg == "-w"),
        _ => true,
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Append one finished invocation to the global ring buffer. Called by the
/// central git runner *after* `wait`/`output` has returned; the lock covers
/// only this short, bounded copy.
pub(crate) fn record(
    repo: &Path,
    args: &[String],
    exit_code: i32,
    duration_ms: u64,
    stdout: &[u8],
    stderr: &[u8],
) {
    lock_log().record(repo, args, exit_code, duration_ms, stdout, stderr);
}

/// Like [`record`], for invocations that failed before a child produced output.
pub(crate) fn record_io_failure(
    repo: &Path,
    args: &[String],
    duration_ms: u64,
    error: &io::Error,
) {
    lock_log().record_io_failure(repo, args, duration_ms, error);
}

/// Most recent entries first, optionally limited to one repository and clamped
/// to [`COMMAND_LOG_CAPACITY`].
pub fn get_command_log(
    repo_path: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<GitCommandLogEntry>> {
    Ok(lock_log().get(repo_path.as_deref(), limit))
}

/// Drop all buffered entries. Ids keep increasing across a clear.
pub fn clear_command_log() -> Result<()> {
    lock_log().clear();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_basic_auth_credentials_in_urls() {
        assert_eq!(
            redact_credentials("git fetch https://alice:secret@example.com/repo.git"),
            "git fetch https://***@example.com/repo.git"
        );
        assert_eq!(
            redact_credentials("fatal: unable to access 'ssh://git@host/x'"),
            "fatal: unable to access 'ssh://***@host/x'"
        );
        // No userinfo, or no URL at all: leave the text untouched.
        assert_eq!(
            redact_credentials("https://example.com/repo.git alice@example.com"),
            "https://example.com/repo.git alice@example.com"
        );
    }

    #[test]
    fn redacts_password_tail_when_password_contains_at() {
        // The last '@' delimits userinfo; redacting the first one would leak
        // `ss` into the log (and into the UI).
        assert_eq!(
            redact_credentials("https://alice:p@ss@example.com/repo.git"),
            "https://***@example.com/repo.git"
        );
        assert_eq!(
            redact_credentials("git push https://u:p@ss@word@host/x"),
            "git push https://***@host/x"
        );
    }

    #[test]
    fn truncates_previews_on_utf8_boundaries() {
        let multibyte = "é".repeat(3000); // 6000 bytes
        let truncated = truncate_preview(&multibyte);
        assert!(truncated.len() <= PREVIEW_LIMIT_BYTES);
        assert_eq!(truncated.len() % 2, 0, "must end on a char boundary");
        assert_eq!(truncated.chars().count(), PREVIEW_LIMIT_BYTES / 2);
        assert_eq!(truncate_preview("short"), "short");
    }

    #[test]
    fn classifies_mutations_and_reads() {
        assert!(is_mutation(&["commit".into(), "-m".into(), "msg".into()]));
        assert!(is_mutation(&["-C".into(), "/repo".into(), "push".into()]));
        assert!(is_mutation(&["-c".into(), "core.quotePath=false".into(), "stash".into()]));
        assert!(!is_mutation(&["status".into(), "--short".into()]));
        assert!(!is_mutation(&["log".into(), "--oneline".into()]));
        assert!(!is_mutation(&["-C".into(), "/repo".into(), "rev-parse".into()]));
    }

    #[test]
    fn classifies_read_only_forms_of_multi_form_commands() {
        // stash: list/show only read; push/pop/drop/apply and bare stash write.
        assert!(!is_mutation(&["stash".into(), "list".into(), "--format=%H".into()]));
        assert!(!is_mutation(&["stash".into(), "show".into(), "-p".into()]));
        assert!(is_mutation(&["stash".into(), "push".into(), "-m".into(), "show".into()]));
        assert!(is_mutation(&["stash".into(), "pop".into()]));
        assert!(is_mutation(&["stash".into()]));

        // worktree: `list --porcelain` is a poll; add/remove/lock/prune write.
        assert!(!is_mutation(&["worktree".into(), "list".into(), "--porcelain".into()]));
        assert!(is_mutation(&["worktree".into(), "add".into(), "/tmp/wt".into()]));
        assert!(is_mutation(&["worktree".into(), "prune".into()]));

        // remote: bare / -v / show / get-url read; add / rename / set-url write.
        assert!(!is_mutation(&["remote".into()]));
        assert!(!is_mutation(&["remote".into(), "-v".into()]));
        assert!(!is_mutation(&["remote".into(), "--verbose".into()]));
        assert!(!is_mutation(&["remote".into(), "show".into(), "origin".into()]));
        assert!(!is_mutation(&["remote".into(), "get-url".into(), "origin".into()]));
        assert!(is_mutation(&["remote".into(), "add".into(), "origin".into(), "url".into()]));
        assert!(is_mutation(&["remote".into(), "remove".into(), "origin".into()]));

        // config: get/list/one-key reads vs. writes (two positionals or flags).
        assert!(!is_mutation(&["config".into(), "--get".into(), "user.name".into()]));
        assert!(!is_mutation(&["config".into(), "--get-all".into(), "user.name".into()]));
        assert!(!is_mutation(&["config".into(), "--list".into()]));
        assert!(!is_mutation(&["config".into(), "-l".into()]));
        assert!(!is_mutation(&["config".into(), "user.name".into()]));
        assert!(!is_mutation(&["config".into(), "-f".into(), "/x/cfg".into(), "user.name".into()]));
        assert!(is_mutation(&["config".into(), "user.name".into(), "Test User".into()]));
        assert!(is_mutation(&["config".into(), "--add".into(), "a.b".into(), "c".into()]));
        assert!(is_mutation(&["config".into(), "--unset".into(), "user.name".into()]));

        // branch / tag: bare, list and query flags read; create/rename/delete write.
        assert!(!is_mutation(&["branch".into()]));
        assert!(!is_mutation(&["branch".into(), "-a".into()]));
        assert!(!is_mutation(&["branch".into(), "--list".into()]));
        assert!(!is_mutation(&["branch".into(), "--show-current".into()]));
        assert!(!is_mutation(&["branch".into(), "--contains".into(), "HEAD".into()]));
        assert!(!is_mutation(&["branch".into(), "-vv".into()]));
        assert!(is_mutation(&["branch".into(), "feature".into()]));
        assert!(is_mutation(&["branch".into(), "-m".into(), "old".into(), "new".into()]));
        assert!(is_mutation(&["branch".into(), "-D".into(), "feature".into()]));
        assert!(!is_mutation(&["tag".into()]));
        assert!(!is_mutation(&["tag".into(), "-l".into()]));
        assert!(!is_mutation(&["tag".into(), "--verify".into(), "v1".into()]));
        assert!(is_mutation(&["tag".into(), "v1".into()]));
        assert!(is_mutation(&["tag".into(), "-a".into(), "-m".into(), "msg".into(), "v1".into()]));
        assert!(is_mutation(&["tag".into(), "-d".into(), "v1".into()]));

        // hash-object writes only with -w (`diff` uses `--stdin` without it).
        assert!(!is_mutation(&["hash-object".into(), "-t".into(), "tree".into(), "--stdin".into()]));
        assert!(is_mutation(&["hash-object".into(), "-w".into(), "file".into()]));
    }

    #[test]
    fn record_get_and_clear_on_an_isolated_log() {
        let mut log = CommandLog::default();
        assert!(log.get(None, None).is_empty());

        log.record(
            Path::new("/repo-a"),
            &["status".into(), "--short".into()],
            0,
            3,
            b" M file\n",
            b"",
        );
        log.record(
            Path::new("/repo-b"),
            &["fetch".into(), "https://alice:secret@example.com/x".into()],
            128,
            12,
            b"",
            b"fatal: https://alice:secret@example.com/x",
        );

        let all = log.get(None, None);
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].args, ["fetch", "https://***@example.com/x"]);
        assert_eq!(all[0].exit_code, 128);
        assert_eq!(all[0].duration_ms, 12);
        assert!(all[0].is_mutation);
        assert_eq!(all[0].stderr_preview, "fatal: https://***@example.com/x");
        assert!(!all[1].is_mutation);
        assert!(all[0].id > all[1].id);

        // Filtering matches the UI's rootKey: trailing separators are the same
        // repo, and unrelated paths are excluded.
        let filtered = log.get(Some("/repo-a/"), None);
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].args, ["status", "--short"]);
        assert!(log.get(Some("/none"), None).is_empty());
        assert_eq!(log.get(None, Some(1)).len(), 1);

        // Ids keep climbing after a clear, so the UI can use them as React keys.
        log.clear();
        assert!(log.get(None, None).is_empty());
        log.record(Path::new("/repo-a"), &["status".into()], 0, 1, b"", b"");
        assert!(log.get(None, None)[0].id > all[0].id);
    }

    #[test]
    fn ring_buffer_evicts_oldest_entries_at_capacity() {
        let mut log = CommandLog::default();
        for i in 0..(COMMAND_LOG_CAPACITY as u64 + 5) {
            log.record(
                Path::new("/cap"),
                &[format!("rev-parse #{i}")],
                0,
                i,
                b"",
                b"",
            );
        }
        let entries = log.get(Some("/cap"), None);
        assert_eq!(entries.len(), COMMAND_LOG_CAPACITY);
        assert!(!entries.iter().any(|entry| entry.args[0] == "rev-parse #0"));
        assert!(entries.iter().any(|entry| entry.args[0] == "rev-parse #204"));
        // Entries are returned most-recent-first, so ids descend in this list.
        for pair in entries.windows(2) {
            assert!(pair[0].id > pair[1].id);
        }
    }

    #[test]
    fn spawn_failure_is_recorded_with_io_error_and_exit_code_minus_one() {
        let mut log = CommandLog::default();
        let error = io::Error::new(io::ErrorKind::NotFound, "git not found");
        log.record_io_failure(Path::new("/repo"), &["status".into()], 5, &error);
        let entries = log.get(None, None);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].exit_code, -1);
        assert_eq!(entries[0].io_error.as_deref(), Some("git not found"));
        assert!(entries[0].stdout_preview.is_empty());
    }
}
