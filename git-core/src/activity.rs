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
}

#[derive(Debug, Default)]
struct CommandLog {
    entries: VecDeque<GitCommandLogEntry>,
    next_id: u64,
}

static COMMAND_LOG: OnceLock<Mutex<CommandLog>> = OnceLock::new();

/// Serializes tests that inspect or clear the global log. Test-only so normal
/// builds do not pay for a second lock.
#[cfg(test)]
pub(crate) static TEST_LOCK: Mutex<()> = Mutex::new(());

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

        if let Some(at) = authority.find('@') {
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

/// First subcommand of a git argv, skipping global options and their values.
fn subcommand(args: &[String]) -> Option<&str> {
    let mut index = 0usize;
    while index < args.len() {
        let arg = args[index].as_str();
        if !arg.starts_with('-') {
            return Some(arg);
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

/// Commands that can change the worktree, index, refs or the remote. Anything
/// not listed (including unknown future read commands) is treated as read-only
/// so background polling does not drown out user actions in the UI.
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
    match subcommand(args) {
        Some(command) => MUTATIONS.contains(&command),
        None => false,
    }
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

/// Append one finished invocation to the ring buffer. Called by the central
/// git runner *after* `wait`/`output` has returned; the lock covers only this
/// short, bounded copy.
pub(crate) fn record(
    repo: &Path,
    args: &[String],
    exit_code: i32,
    duration_ms: u64,
    stdout: &[u8],
    stderr: &[u8],
) {
    let args: Vec<String> = args.iter().map(|arg| redact_credentials(arg)).collect();
    let stdout_preview = truncate_preview(&redact_credentials(&String::from_utf8_lossy(stdout)));
    let stderr_preview = truncate_preview(&redact_credentials(&String::from_utf8_lossy(stderr)));
    let is_mutation = is_mutation(&args);

    let mut log = lock_log();
    if log.entries.len() >= COMMAND_LOG_CAPACITY {
        log.entries.pop_front();
    }
    let id = log.next_id;
    log.next_id = log.next_id.saturating_add(1);
    log.entries.push_back(GitCommandLogEntry {
        id,
        timestamp_ms: now_ms(),
        repo_path: repo.to_string_lossy().into_owned(),
        args,
        exit_code,
        duration_ms,
        stdout_preview,
        stderr_preview,
        is_mutation,
    });
}

/// Most recent entries first, optionally limited to one repository and clamped
/// to [`COMMAND_LOG_CAPACITY`].
pub fn get_command_log(
    repo_path: Option<String>,
    limit: Option<usize>,
) -> Result<Vec<GitCommandLogEntry>> {
    let log = lock_log();
    let wanted = limit.unwrap_or(COMMAND_LOG_CAPACITY).min(COMMAND_LOG_CAPACITY);
    Ok(log
        .entries
        .iter()
        .rev()
        .filter(|entry| repo_path.as_deref().is_none_or(|path| entry.repo_path == path))
        .take(wanted)
        .cloned()
        .collect())
}

/// Drop all buffered entries. Ids keep increasing across a clear.
pub fn clear_command_log() -> Result<()> {
    lock_log().entries.clear();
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
    fn get_and_clear_command_log() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(PoisonError::into_inner);
        clear_command_log().expect("clear");
        assert!(get_command_log(None, None).expect("read").is_empty());

        record(
            Path::new("/repo-a"),
            &["status".into(), "--short".into()],
            0,
            3,
            b" M file\n",
            b"",
        );
        record(
            Path::new("/repo-b"),
            &["fetch".into(), "https://alice:secret@example.com/x".into()],
            128,
            12,
            b"",
            b"fatal: https://alice:secret@example.com/x",
        );

        let all = get_command_log(None, None).expect("read");
        assert_eq!(all.len(), 2);
        assert_eq!(all[0].args, ["fetch", "https://***@example.com/x"]);
        assert_eq!(all[0].exit_code, 128);
        assert_eq!(all[0].duration_ms, 12);
        assert!(all[0].is_mutation);
        assert_eq!(
            all[0].stderr_preview,
            "fatal: https://***@example.com/x"
        );
        assert!(!all[1].is_mutation);
        assert!(all[0].id > all[1].id);

        let filtered = get_command_log(Some("/repo-a".into()), None).expect("read");
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0].args, ["status", "--short"]);
        assert_eq!(get_command_log(None, Some(1)).expect("read").len(), 1);

        clear_command_log().expect("clear");
        assert!(get_command_log(None, None).expect("read").is_empty());
    }

    #[test]
    fn ring_buffer_evicts_oldest_entries_at_capacity() {
        let _guard = TEST_LOCK.lock().unwrap_or_else(PoisonError::into_inner);
        clear_command_log().expect("clear");
        for i in 0..(COMMAND_LOG_CAPACITY as u64 + 5) {
            record(
                Path::new("/cap"),
                &[format!("rev-parse #{i}")],
                0,
                i,
                b"",
                b"",
            );
        }
        let entries = get_command_log(Some("/cap".into()), None).expect("read");
        assert_eq!(entries.len(), COMMAND_LOG_CAPACITY);
        assert!(!entries.iter().any(|entry| entry.args[0] == "rev-parse #0"));
        assert!(entries.iter().any(|entry| entry.args[0] == "rev-parse #204"));
        // Entries are returned most-recent-first, so ids descend in this list.
        for pair in entries.windows(2) {
            assert!(pair[0].id > pair[1].id);
        }
    }
}
