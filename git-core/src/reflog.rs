//! Read-only access to the HEAD reflog for commit recovery (GIT-93).
//!
//! `git reflog show` records every movement of HEAD, including commits that
//! became unreachable after a `reset --hard`, rebase, amend or branch deletion.
//! The command is executed with a fixed argv (never a shell), and its output is
//! parsed with NUL-delimited fields so commit subjects and reflog actions may
//! contain pipes, tabs or other punctuation without shifting the fields.

use std::path::Path;

use crate::error::Result;
use crate::model::ReflogEntry;
use crate::util::{run_git, run_git_checked, short_hash};
use crate::GitRepo;

/// Default number of reflog entries returned when the caller supplies no limit.
const DEFAULT_REFLOG_LIMIT: usize = 100;
/// Upper bound so a malformed/oversized request cannot flood the UI.
const MAX_REFLOG_LIMIT: usize = 500;

/// Five NUL separators make six fields: oid, short oid, selector, action,
/// committer date (ISO-8601) and commit subject. NUL keeps punctuation in the
/// action/subject from being mistaken for a field boundary.
const REFLOG_FORMAT: &str = "--format=%H%x00%h%x00%gd%x00%gs%x00%cd%x00%s";

/// Clamp a caller-supplied limit into `1..=500`, defaulting to 100.
fn reflog_limit(max_count: Option<usize>) -> usize {
    max_count
        .unwrap_or(DEFAULT_REFLOG_LIMIT)
        .clamp(1, MAX_REFLOG_LIMIT)
}

/// Minimum sanity check so a garbled record is skipped instead of leaking into
/// the UI as a bogus (possibly option-like) commit id.
fn looks_like_hash(value: &str) -> bool {
    let value = value.trim();
    value.len() >= 7 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

/// Parse `git reflog show --format=%H%x00...%s` output.
///
/// Git emits exactly one format line per entry, terminated by `\n`. Since only
/// the last field (`%s`) is followed by that newline, the NUL stream is walked
/// in six-field records; the newline splits the commit subject from the next
/// record's oid. Newlines inside any of the first five fields (git sanitizes
/// reflog actions to a single line) are preserved rather than treated as
/// record boundaries.
fn parse_reflog(stdout: &[u8]) -> Vec<ReflogEntry> {
    let text = String::from_utf8_lossy(stdout);
    let tokens: Vec<&str> = text.split('\0').collect();
    let mut entries = Vec::new();
    // OID carried over from the newline that ended the previous record's
    // subject (it is the tail of that subject token, not a standalone token).
    let mut next_oid: Option<&str> = None;
    let mut index = 0;

    while index < tokens.len() {
        let (oid, field_start) = match next_oid.take() {
            Some(oid) => (oid, index),
            None => (tokens[index].trim_start_matches(['\n', '\r']), index + 1),
        };
        // `field_start..field_start+3` are short oid, selector, action and
        // date; `field_start+4` is the subject followed by the next record.
        if field_start + 4 >= tokens.len() {
            break;
        }
        let short_oid = tokens[field_start].trim();
        let selector = tokens[field_start + 1].trim();
        let action = tokens[field_start + 2].trim();
        let timestamp = tokens[field_start + 3].trim();
        let (subject, rest) = match tokens[field_start + 4].split_once('\n') {
            Some((subject, rest)) => (subject, rest),
            None => (tokens[field_start + 4], ""),
        };

        if looks_like_hash(oid) {
            entries.push(ReflogEntry {
                oid: oid.to_string(),
                short_oid: if short_oid.is_empty() {
                    short_hash(oid)
                } else {
                    short_oid.to_string()
                },
                selector: selector.to_string(),
                action: action.to_string(),
                timestamp: timestamp.to_string(),
                commit_subject: subject.trim_end_matches('\r').to_string(),
            });
        }

        // Advance past the four standalone fields and the subject token. The
        // next record's oid is the tail after the subject's newline (when the
        // output contains another record).
        index = field_start + 5;
        next_oid = (!rest.trim().is_empty()).then_some(rest);
    }

    entries
}

/// Recent HEAD reflog entries, newest first, for commit recovery.
///
/// Read-only: no watcher baseline is refreshed. An unborn HEAD (empty repo)
/// has no reflog at all and returns an empty vector rather than an error.
pub fn get_reflog(repo_path: &Path, max_count: Option<usize>) -> Result<Vec<ReflogEntry>> {
    let limit = reflog_limit(max_count);
    // Validate and normalize the path like every other free-function command,
    // so a missing/invalid path surfaces a typed error instead of silently
    // producing an empty reflog.
    let repo = GitRepo::open(repo_path)?;
    let root = repo.root();

    // `git reflog show ... HEAD` fails on an unborn HEAD, so detect that case
    // explicitly and return an empty list instead of a translated GitError.
    let head = run_git_checked(root, ["rev-parse", "--verify", "HEAD"])?;
    if !head.status.success() || !looks_like_hash(String::from_utf8_lossy(&head.stdout).trim()) {
        return Ok(Vec::new());
    }

    let count = limit.to_string();
    let args = [
        "reflog",
        "show",
        "--date=iso-strict",
        "-n",
        count.as_str(),
        REFLOG_FORMAT,
        "HEAD",
    ];
    let output = run_git(root, args)?;
    Ok(parse_reflog(&output.stdout))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::GitErrorKind;
    use std::fs;
    use std::path::PathBuf;
    use std::process::{Command, Output, Stdio};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static COUNTER: AtomicUsize = AtomicUsize::new(0);

    struct TempRepo {
        path: PathBuf,
    }

    impl Drop for TempRepo {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn unique_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let seq = COUNTER.fetch_add(1, Ordering::SeqCst);
        std::env::temp_dir().join(format!(
            "git-core-reflog-{label}-{}-{nanos}-{seq}",
            std::process::id()
        ))
    }

    /// Run git with a hermetic identity and no user/system configuration so the
    /// tests do not depend on the machine's global git state.
    fn git(repo: &Path, args: &[&str]) -> Output {
        Command::new("git")
            .arg("-C")
            .arg(repo)
            .args(args)
            .env("GIT_AUTHOR_NAME", "Test Author")
            .env("GIT_AUTHOR_EMAIL", "author@example.com")
            .env("GIT_COMMITTER_NAME", "Test Committer")
            .env("GIT_COMMITTER_EMAIL", "committer@example.com")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(Stdio::null())
            .output()
            .expect("failed to launch git")
    }

    fn git_ok(repo: &Path, args: &[&str]) -> String {
        let output = git(repo, args);
        assert!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    fn init(label: &str) -> TempRepo {
        let path = unique_dir(label);
        fs::create_dir_all(&path).expect("failed to create temp repo");
        git_ok(&path, &["init", "-q", "-b", "main"]);
        TempRepo { path }
    }

    fn commit_file(repo: &Path, file: &str, message: &str) -> String {
        fs::write(repo.join(file), format!("{file}\n")).expect("failed to write file");
        git_ok(repo, &["add", "--", file]);
        git_ok(repo, &["commit", "-q", "-m", message]);
        git_ok(repo, &["rev-parse", "HEAD"])
    }

    #[test]
    fn reflog_limit_default_and_clamp() {
        assert_eq!(reflog_limit(None), 100);
        assert_eq!(reflog_limit(Some(0)), 1);
        assert_eq!(reflog_limit(Some(1)), 1);
        assert_eq!(reflog_limit(Some(250)), 250);
        assert_eq!(reflog_limit(Some(500)), 500);
        assert_eq!(reflog_limit(Some(501)), 500);
        assert_eq!(reflog_limit(Some(usize::MAX)), 500);
    }

    #[test]
    fn parse_reflog_uses_nul_delimiters_and_keeps_punctuation() {
        let a = "a".repeat(40);
        let b = "b".repeat(40);
        // A pipe, a tab and a newline-shaped subject must stay in their own
        // fields; the newline between records must start a fresh entry.
        let raw = format!(
            "{a}\0aaaaaaa\0HEAD@{{0}}\0reset: moving to HEAD~1\0\
             2026-01-02T03:04:05Z\0fix | pipe\tand text\n\
             {b}\0bbbbbbb\0HEAD@{{1}}\0commit: weird | subject\0\
             2026-01-01T03:04:05Z\0second | subject\n"
        );
        let entries = parse_reflog(raw.as_bytes());
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].oid, a);
        assert_eq!(entries[0].short_oid, "aaaaaaa");
        assert_eq!(entries[0].selector, "HEAD@{0}");
        assert_eq!(entries[0].action, "reset: moving to HEAD~1");
        assert_eq!(entries[0].timestamp, "2026-01-02T03:04:05Z");
        assert_eq!(entries[0].commit_subject, "fix | pipe\tand text");
        assert_eq!(entries[1].oid, b);
        assert_eq!(entries[1].commit_subject, "second | subject");

        assert!(parse_reflog(b"").is_empty());
        assert!(parse_reflog(b"garbage\n").is_empty());
    }

    #[test]
    fn get_reflog_includes_reset_and_lost_commit() {
        let repo = init("reset");
        let first = commit_file(&repo.path, "a.txt", "first commit");
        let lost = commit_file(&repo.path, "b.txt", "lost commit");
        git_ok(&repo.path, &["reset", "--hard", "-q", "HEAD~1"]);

        let entries = get_reflog(&repo.path, None).expect("get_reflog failed");
        assert!(
            entries.iter().any(|entry| entry.oid == lost),
            "the reset-away commit must still be recoverable: {entries:?}"
        );
        assert!(
            entries
                .iter()
                .any(|entry| entry.action.starts_with("reset:")),
            "a reset entry must be present: {entries:?}"
        );
        assert!(
            entries.iter().any(|entry| entry.oid == first),
            "the current commit must be present: {entries:?}"
        );
        assert!(entries.iter().any(|entry| entry.selector.starts_with("HEAD@{")));
        assert!(
            entries.iter().all(|entry| !entry.timestamp.is_empty()),
            "every entry needs an ISO-8601 timestamp"
        );
    }

    #[test]
    fn get_reflog_empty_repo_returns_empty_vec() {
        let repo = init("empty");
        assert!(get_reflog(&repo.path, None)
            .expect("unborn HEAD must not error")
            .is_empty());
    }

    #[test]
    fn get_reflog_respects_max_count() {
        let repo = init("limits");
        for index in 0..6 {
            commit_file(&repo.path, &format!("f{index}.txt"), &format!("commit {index}"));
        }
        assert_eq!(get_reflog(&repo.path, Some(2)).expect("limit 2").len(), 2);
        assert_eq!(get_reflog(&repo.path, Some(0)).expect("clamped 0").len(), 1);
        assert_eq!(
            get_reflog(&repo.path, Some(usize::MAX))
                .expect("clamped MAX")
                .len(),
            6,
            "clamping to 500 must still return every available entry"
        );
    }

    #[test]
    fn get_reflog_rejects_non_repo_without_panicking() {
        let missing = unique_dir("missing");
        // No directory is created; `rev-parse` fails and we surface a GitError
        // rather than panicking or spawning a shell.
        let result = get_reflog(&missing, None);
        assert!(result.is_err());
        let error = result.expect_err("expected an error for a non-repository");
        assert!(matches!(
            error.kind,
            GitErrorKind::NotARepository | GitErrorKind::InvalidPath
        ));
    }
}
