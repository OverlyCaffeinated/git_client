//! Shared helpers for invoking the installed `git` binary.

use std::ffi::OsStr;
use std::path::Path;
use std::process::{Command, Output, Stdio};

use crate::error::{GitError, Result};

/// Build a `git` command in `repo` with the environment and platform settings
/// every invocation needs.
///
/// `GitError::from_command` matches English phrases in git's stderr, so the
/// child is pinned to the C locale regardless of the user's settings. On
/// Windows, release GUI builds (`windows_subsystem = "windows"`) would otherwise
/// flash a console window on every command, including background polls.
fn git_command<I, S>(repo: &Path, args: I) -> Command
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let mut command = Command::new("git");
    command
        .arg("-C")
        .arg(repo)
        .args(args)
        .env("LC_MESSAGES", "C")
        .env("LANGUAGE", "C")
        // `LC_ALL` overrides `LC_MESSAGES` where present, so neutralise it too.
        .env("LC_ALL", "C")
        .stdin(Stdio::null());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    command
}

/// Run git in `repo` and fail with a translated [`GitError`] on non-zero exit.
pub fn run_git<I, S>(repo: &Path, args: I) -> Result<Output>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let args: Vec<S> = args.into_iter().collect();
    let output = git_command(repo, &args).output().map_err(GitError::io)?;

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
    git_command(repo, args).output().map_err(GitError::io)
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
    secs * 1000
}

/// Shorten a full hash to the standard 7 characters.
pub fn short_hash(hash: &str) -> String {
    hash.chars().take(7).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every git child must pin the C locale so `GitError::from_command`'s
    /// English phrase matching works under non-English system locales.
    #[test]
    fn git_command_forces_c_locale() {
        let command = git_command(Path::new("/tmp"), ["status", "--short"]);
        let envs: Vec<_> = command.get_envs().collect();
        for key in ["LC_MESSAGES", "LANGUAGE", "LC_ALL"] {
            assert!(
                envs.iter()
                    .any(|(k, v)| *k == OsStr::new(key) && *v == Some(OsStr::new("C"))),
                "git command must set {}=C, got {:?}",
                key,
                envs
            );
        }
    }

    /// The shared builder must still target the requested repository and pass
    /// arguments through unchanged.
    #[test]
    fn git_command_targets_repo_and_forwards_args() {
        let command = git_command(Path::new("/repo"), ["rev-parse", "--git-dir"]);
        let args: Vec<_> = command.get_args().collect();
        assert_eq!(
            args,
            vec![
                OsStr::new("-C"),
                OsStr::new("/repo"),
                OsStr::new("rev-parse"),
                OsStr::new("--git-dir"),
            ]
        );
    }
}
