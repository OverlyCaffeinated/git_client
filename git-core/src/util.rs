//! Shared helpers for invoking the installed `git` binary.

use std::ffi::OsStr;
use std::path::Path;
use std::process::{Command, Output, Stdio};

use crate::error::{GitError, Result};

/// Force a stable C locale on a command whose output is parsed as text.
///
/// Git translates `%(upstream:track)` (e.g. `ahead`/`behind`) via gettext, so
/// parsing must not depend on the caller's locale. `LC_ALL` overrides
/// `LC_MESSAGES` and therefore has to be removed explicitly; `LANGUAGE` is a
/// GNU gettext override that must be neutralized as well.
pub(crate) fn force_c_locale(cmd: &mut Command) {
    cmd.env_remove("LC_ALL")
        .env("LC_MESSAGES", "C")
        .env("LANGUAGE", "C");
}

fn git_command(repo: &Path) -> Command {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(repo).stdin(Stdio::null());
    cmd
}

fn run_git_output<I, S>(repo: &Path, args: I, c_locale: bool) -> Result<Output>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let args: Vec<S> = args.into_iter().collect();
    let mut cmd = git_command(repo);
    if c_locale {
        force_c_locale(&mut cmd);
    }
    let output = cmd.args(&args).output().map_err(GitError::io)?;

    if !output.status.success() {
        let strs: Vec<&str> = args
            .iter()
            .map(|a| a.as_ref().to_str().unwrap_or("?"))
            .collect();
        return Err(GitError::from_command(&strs, &output));
    }
    Ok(output)
}

/// Run git in `repo` and fail with a translated [`GitError`] on non-zero exit.
pub fn run_git<I, S>(repo: &Path, args: I) -> Result<Output>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    run_git_output(repo, args, false)
}

/// Like [`run_git_text`], but forces a C locale so git's localized text
/// (notably `%(upstream:track)`) stays parseable on non-English systems.
pub fn run_git_text_c_locale<I, S>(repo: &Path, args: I) -> Result<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let output = run_git_output(repo, args, true)?;
    Ok(String::from_utf8_lossy(&output.stdout)
        .trim_end_matches(|c| c == '\n' || c == '\r')
        .to_string())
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
    git_command(repo).args(args).output().map_err(GitError::io)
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
    #[cfg(unix)]
    fn force_c_locale_neutralizes_all_inherited_overrides() {
        let mut cmd = Command::new("/bin/sh");
        cmd.env("LC_ALL", "de_DE.UTF-8")
            .env("LC_MESSAGES", "de_DE.UTF-8")
            .env("LANGUAGE", "de")
            .args([
                "-c",
                r#"printf '%s|%s|%s' "${LC_ALL-unset}" "${LC_MESSAGES-unset}" "${LANGUAGE-unset}""#,
            ]);

        // LC_ALL must be gone entirely; the other two must be forced to C.
        force_c_locale(&mut cmd);
        let output = cmd.output().expect("run shell");
        assert!(output.status.success());
        assert_eq!(String::from_utf8_lossy(&output.stdout), "unset|C|C");
    }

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
