//! Shared helpers for invoking the installed `git` binary.

use std::ffi::OsStr;
use std::path::Path;
use std::process::{Command, Output, Stdio};

use crate::error::{GitError, Result};

/// Run git in `repo` and fail with a translated [`GitError`] on non-zero exit.
pub fn run_git<I, S>(repo: &Path, args: I) -> Result<Output>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let args: Vec<S> = args.into_iter().collect();
    let output = Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(&args)
        .stdin(Stdio::null())
        .output()
        .map_err(GitError::io)?;

    if !output.status.success() {
        let strs: Vec<&str> = args
            .iter()
            .map(|a| a.as_ref().to_str().unwrap_or("?"))
            .collect();
        return Err(GitError::from_command(&strs, &output));
    }
    Ok(output)
}

/// Run git and return trimmed stdout as a UTF-8 string (lossy).
pub fn run_git_text<I, S>(repo: &Path, args: I) -> Result<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let output = run_git(repo, args)?;
    Ok(String::from_utf8_lossy(&output.stdout)
        .trim_end_matches(|c| c == '\n' || c == '\r')
        .to_string())
}

/// Run git where a non-zero exit is expected (e.g. checking `rev-parse`).
/// Returns the raw output without raising an error; only I/O failures propagate.
pub fn run_git_checked<I, S>(repo: &Path, args: I) -> Result<Output>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    Command::new("git")
        .arg("-C")
        .arg(repo)
        .args(args)
        .stdin(Stdio::null())
        .output()
        .map_err(GitError::io)
}

/// True when `git -C repo rev-parse --git-dir` succeeds.
pub fn is_git_repo(repo: &Path) -> bool {
    run_git_checked(repo, ["rev-parse", "--git-dir"])
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// Resolve the repository's top-level directory.
pub fn repo_root(repo: &Path) -> Result<std::path::PathBuf> {
    let root = run_git_text(repo, ["rev-parse", "--show-toplevel"])?;
    Ok(std::path::PathBuf::from(root))
}

/// Split a `git log` NUL-delimited record into lines, dropping empties.
pub fn lines(s: &str) -> Vec<&str> {
    s.lines().filter(|l| !l.is_empty()).collect()
}

/// Parse a git "seconds timezone" timestamp into Unix milliseconds.
/// e.g. `1712345678 +0200` -> `1712345678000`.
pub fn parse_git_timestamp(raw: &str) -> i64 {
    let secs = raw
        .split_whitespace()
        .next()
        .and_then(|s| s.parse::<i64>().ok())
        .unwrap_or(0);
    secs.saturating_mul(1000)
}

/// Shorten a full hash to the standard 7 characters.
pub fn short_hash(hash: &str) -> String {
    hash.chars().take(7).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_git_timestamp_converts_seconds_to_millis() {
        assert_eq!(parse_git_timestamp("1712345678 +0200"), 1_712_345_678_000);
        assert_eq!(parse_git_timestamp("0 +0000"), 0);
    }

    #[test]
    fn parse_git_timestamp_saturates_on_oversized_values() {
        // Debug builds panic on integer overflow; clamp to i64::MAX instead.
        let huge = format!("{} +0000", i64::MAX);
        assert_eq!(parse_git_timestamp(&huge), i64::MAX);
        let very_negative = format!("{} +0000", i64::MIN);
        assert_eq!(parse_git_timestamp(&very_negative), i64::MIN);
    }
}
