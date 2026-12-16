//! Portable non-interactive editor driver for `git rebase -i` (GIT-84).
//!
//! Git launches its sequence editor and commit-message editor as *external
//! programs*, appending the file to edit as the last argument. We point both
//! variables at a program that overwrites that file from a private payload
//! directory created by [`crate::GitRepo::run_interactive_rebase`]:
//!
//! * `GIT_SEQUENCE_EDITOR` runs the program with no flags → it copies the
//!   generated todo file over git's `git-rebase-todo`.
//! * `GIT_EDITOR` runs the program with `--message` → it consumes the next
//!   message from a length-prefixed queue and writes it to the commit-message
//!   file git handed us (reword/squash with a supplied message). A `K` record
//!   explicitly means "keep git's template", so a blank squash message cannot
//!   shift a later reword's message onto it. Each record corresponds to one
//!   real `GIT_EDITOR` invocation (a contiguous squash/fixup run counts once).
//!
//! In the shipped apps the program is the app executable itself: each host
//! calls [`maybe_run`] at the very top of `main`, before any GUI/daemon
//! startup. A private `GIT84_EDITOR_MODE` flag (set only on the `git rebase`
//! child) switches it into helper mode. Tests instead set `GIT84_EDITOR_BIN`
//! to the small `git84-editor-helper` binary Cargo builds for this crate.
//!
//! No `sh -c`, no script file, no user message or OID in an editor command
//! string, and no TTY: the only data in the editor command is a validated,
//! quoted executable path and the static `--message` flag.

use std::env;
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};

/// Set on the git child process to put the host executable into helper mode.
pub const MODE_ENV: &str = "GIT84_EDITOR_MODE";
/// Absolute path of the directory holding `todo`, `messages` and `message-index`.
pub const PAYLOAD_ENV: &str = "GIT84_PAYLOAD_DIR";
/// Test-only override for the helper executable (production uses `current_exe`).
pub const HELPER_BIN_ENV: &str = "GIT84_EDITOR_BIN";
/// Static marker that selects the commit-message queue instead of the todo.
const MESSAGE_FLAG: &str = "--message";

/// Return `true` when this process is a Git editor invocation, after writing
/// the file Git asked us to edit. Hosts call this before any GUI initialisation:
///
/// ```ignore
/// fn main() {
///     if git_core::maybe_run_editor_helper() { return; }
///     // ... normal app startup
/// }
/// ```
///
/// A helper failure exits non-zero so `git rebase -i` aborts instead of
/// silently continuing with an unedited todo.
pub fn maybe_run() -> bool {
    if env::var_os(MODE_ENV).is_none() {
        return false;
    }
    finish(run());
    true
}

/// Run as the dedicated helper binary (never returns).
pub fn run_editor_helper() -> ! {
    finish(run());
    std::process::exit(0)
}

fn finish(result: Result<(), String>) {
    if let Err(message) = result {
        eprintln!("git84 editor helper: {message}");
        std::process::exit(1);
    }
}

fn run() -> Result<(), String> {
    let args: Vec<OsString> = env::args_os().skip(1).collect();
    let message_mode = args.iter().any(|arg| arg == MESSAGE_FLAG);
    let target = args.last().ok_or("git did not pass a file to edit")?;
    let payload = PathBuf::from(
        env::var_os(PAYLOAD_ENV).ok_or("missing GIT84_PAYLOAD_DIR for editor helper")?,
    );
    if message_mode {
        write_next_message(&payload, Path::new(target))
    } else {
        fs::copy(payload.join("todo"), target)
            .map(|_| ())
            .map_err(|err| format!("could not write the rebase todo: {err}"))
    }
}

/// Messages are stored as `8 hex digits` (byte length), a newline, then the
/// message bytes. A tiny decimal counter records which step has been served;
/// rebase applies steps strictly in order, so no locking is needed.
fn write_next_message(payload: &Path, target: &Path) -> Result<(), String> {
    let index_path = payload.join("message-index");
    let current: usize = fs::read_to_string(&index_path)
        .unwrap_or_default()
        .trim()
        .parse()
        .unwrap_or(0);

    let bytes = fs::read(payload.join("messages"))
        .map_err(|err| format!("could not read the message queue: {err}"))?;
    let mut offset = 0usize;
    let mut index = 0usize;
    while offset < bytes.len() {
        let header_end = bytes[offset..]
            .iter()
            .position(|byte| *byte == b'\n')
            .ok_or("malformed message queue header")?
            + offset;
        let header = std::str::from_utf8(&bytes[offset..header_end])
            .map_err(|err| format!("malformed message queue header: {err}"))?;

        // `K` is an explicit "keep git's composed message" record. Git still
        // opens the message editor for a squash run whose message was left
        // blank, so the queue must contain a record for it — otherwise later
        // reword messages would be consumed one step too early.
        if header == "K" {
            if index == current {
                fs::write(&index_path, (current + 1).to_string())
                    .map_err(|err| format!("could not advance the message queue: {err}"))?;
                return Ok(());
            }
            offset = header_end + 1;
            index += 1;
            continue;
        }

        let length = usize::from_str_radix(header, 16)
            .map_err(|err| format!("malformed message queue length: {err}"))?;
        let body_start = header_end + 1;
        let body_end = body_start
            .checked_add(length)
            .ok_or("malformed message queue length")?;
        if body_end > bytes.len() {
            return Err("truncated message queue".into());
        }
        if index == current {
            fs::write(target, &bytes[body_start..body_end])
                .map_err(|err| format!("could not write the commit message: {err}"))?;
            fs::write(&index_path, (current + 1).to_string())
                .map_err(|err| format!("could not advance the message queue: {err}"))?;
            return Ok(());
        }
        // Skip the trailing newline that separates two length-prefixed records.
        offset = body_end + 1;
        index += 1;
    }
    // No message queued for this step: keep git's own template (e.g. a squash
    // composed from the original commit messages).
    Ok(())
}

/// Encode one message as a length-prefixed record (see [`write_next_message`]).
pub(crate) fn encode_message(into: &mut Vec<u8>, message: &str) {
    let bytes = message.trim_end_matches(['\n', '\r']).as_bytes();
    into.extend_from_slice(format!("{:08x}\n", bytes.len()).as_bytes());
    into.extend_from_slice(bytes);
    into.push(b'\n');
}

/// Encode one "keep git's default template" record. Unlike `W` records this
/// has no body; the header's newline is also the record separator.
pub(crate) fn encode_keep(into: &mut Vec<u8>) {
    into.extend_from_slice(b"K\n");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn message_records_keep_newlines_and_unicode() {
        let mut queue = Vec::new();
        encode_message(&mut queue, "first\n\nbody");
        encode_message(&mut queue, " Zweite Zeile ✓ ");
        let text = String::from_utf8(queue.clone()).unwrap();
        assert!(text.starts_with("0000000b\nfirst\n\nbody\n"));
        assert!(text.ends_with(" \n"));

        // Parse exactly as the helper does and verify both records round-trip.
        let mut decoded = Vec::new();
        let mut offset = 0;
        while offset < queue.len() {
            let end = queue[offset..].iter().position(|b| *b == b'\n').unwrap() + offset;
            let len = usize::from_str_radix(
                std::str::from_utf8(&queue[offset..end]).unwrap(),
                16,
            )
            .unwrap();
            let start = end + 1;
            decoded.push(String::from_utf8(queue[start..start + len].to_vec()).unwrap());
            offset = start + len + 1;
        }
        assert_eq!(decoded, ["first\n\nbody", " Zweite Zeile ✓ "]);
    }

    #[test]
    fn keep_records_advance_the_queue_without_touching_the_target() {
        let dir = tempfile::tempdir().unwrap();
        let payload = dir.path();
        let mut queue = Vec::new();
        encode_keep(&mut queue);
        encode_message(&mut queue, "reword subject");
        fs::write(payload.join("messages"), &queue).unwrap();
        fs::write(payload.join("message-index"), "0").unwrap();
        let target = payload.join("commit-message");
        fs::write(&target, "git's composed squash message\n").unwrap();

        // The squash with a blank message keeps git's template but still
        // consumes a queue slot; the following reword gets its own message.
        write_next_message(payload, &target).unwrap();
        assert_eq!(
            fs::read_to_string(&target).unwrap(),
            "git's composed squash message\n"
        );
        assert_eq!(fs::read_to_string(payload.join("message-index")).unwrap(), "1");

        write_next_message(payload, &target).unwrap();
        assert_eq!(fs::read_to_string(&target).unwrap(), "reword subject");
        assert_eq!(fs::read_to_string(payload.join("message-index")).unwrap(), "2");
    }
}
