//! Shared helpers for invoking the installed `git` binary.

use std::env;
use std::ffi::{OsStr, OsString};
use std::io::{self, Write};
use std::path::Path;
use std::process::{Command, Output, Stdio};
use std::time::Instant;

use crate::error::{GitError, Result};

/// Test-only recorder of the `git` argv issued on the current thread. It lets a
/// test assert which subprocesses a code path spawns without mutating global
/// process state (which would race with other tests). Compiled out entirely in
/// non-test builds.
#[cfg(test)]
pub(crate) mod git_call_log {
    use std::cell::RefCell;
    use std::sync::{Arc, Mutex};

    thread_local! {
        static LOG: RefCell<Option<Arc<Mutex<Vec<Vec<String>>>>>> = RefCell::new(None);
    }

    /// Records every `git` argv on this thread until dropped.
    pub(crate) struct Recorder {
        calls: Arc<Mutex<Vec<Vec<String>>>>,
    }

    impl Recorder {
        pub(crate) fn start() -> Self {
            let calls = Arc::new(Mutex::new(Vec::new()));
            LOG.with(|slot| *slot.borrow_mut() = Some(Arc::clone(&calls)));
            Self { calls }
        }

        pub(crate) fn calls(&self) -> Vec<Vec<String>> {
            self.calls.lock().expect("git call log poisoned").clone()
        }
    }

    impl Drop for Recorder {
        fn drop(&mut self) {
            LOG.with(|slot| *slot.borrow_mut() = None);
        }
    }

    pub(crate) fn record(args: &[String]) {
        LOG.with(|slot| {
            if let Some(calls) = slot.borrow().as_ref() {
                calls
                    .lock()
                    .expect("git call log poisoned")
                    .push(args.to_vec());
            }
        });
    }
}

/// Force a stable C message locale on a command whose output is parsed as text.
///
/// Git translates stderr and `%(upstream:track)` (e.g. `ahead`/`behind`) via
/// gettext, so parsing must not depend on the caller's locale. `LC_ALL`
/// overrides `LC_MESSAGES` and therefore has to be removed explicitly (without
/// pinning it to `C`, which would force an ASCII `LC_CTYPE`); `LANGUAGE` is a
/// GNU gettext override that must be neutralized as well.
pub(crate) fn force_c_locale(cmd: &mut Command) {
    cmd.env_remove("LC_ALL")
        .env("LC_MESSAGES", "C")
        .env("LANGUAGE", "C");
}

/// Build a `git` command in `repo` with the environment and platform settings
/// every invocation needs.
///
/// `GitError::from_command` matches English phrases in git's stderr, so the
/// child's message locale is pinned to C regardless of the user's settings
/// while their character classification locale is preserved. On Windows,
/// release GUI builds (`windows_subsystem = "windows"`) would otherwise flash
/// a console window on every command, including background polls.
fn git_command<I, S>(repo: &Path, args: I) -> Command
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let args: Vec<S> = args.into_iter().collect();
    #[cfg(test)]
    git_call_log::record(
        &args
            .iter()
            .map(|arg| arg.as_ref().to_string_lossy().into_owned())
            .collect::<Vec<_>>(),
    );

    let mut command = Command::new("git");

    // When `LC_CTYPE` was not configured by the caller, reuse the old `LC_ALL`
    // value so the character classification the user chose is not lost when
    // `LC_ALL` is removed below.
    let lctype_from_lc_all = if env::var_os("LC_CTYPE").is_none() {
        env::var_os("LC_ALL")
    } else {
        None
    };

    command
        .arg("-C")
        .arg(repo)
        .args(args)
        .stdin(Stdio::null())
        // A desktop app must never block forever on an interactive credential
        // prompt (GIT-50). `GIT_TERMINAL_PROMPT=0` makes credential helpers fail
        // fast instead; it is harmless for purely local commands and, unlike a
        // per-call override, protects every future remote invocation too.
        .env("GIT_TERMINAL_PROMPT", "0");
    force_c_locale(&mut command);

    if let Some(lctype) = lctype_from_lc_all {
        command.env("LC_CTYPE", lctype);
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    command
}

/// Build a git command with extra environment variables (GIT-84). Used by the
/// interactive-rebase driver for its non-interactive sequence/commit editors;
/// the shared builder still supplies `-C <repo>`, null stdin, the C locale and
/// `GIT_TERMINAL_PROMPT=0`. Callers must pass literal values only — no shell
/// interprets these variables, and no user text is ever placed in an editor
/// command string.
pub(crate) fn git_command_with_env<I, S>(
    repo: &Path,
    args: I,
    envs: &[(&str, OsString)],
) -> Command
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let mut command = git_command(repo, args);
    for (key, value) in envs {
        command.env(key, value);
    }
    command
}

/// Render argv for the activity log (GIT-94). `-C <repo>` is added by
/// [`git_command`] itself and is deliberately not recorded.
fn command_args<S: AsRef<OsStr>>(args: &[S]) -> Vec<String> {
    args.iter()
        .map(|arg| arg.as_ref().to_string_lossy().into_owned())
        .collect()
}

/// Buffer one finished invocation in the activity log (GIT-94). Called only
/// after `output()` / `wait_with_output()` returned, so the log mutex is never
/// held while a child is spawning or running. Redaction and preview truncation
/// happen inside [`crate::activity::record`], before anything is stored.
fn record_invocation(repo: &Path, args: &[String], start: Instant, output: &Output) {
    crate::activity::record(
        repo,
        args,
        output.status.code().unwrap_or(-1),
        start.elapsed().as_millis() as u64,
        &output.stdout,
        &output.stderr,
    );
}

/// Run a child, then record either its finished output or (when spawning or
/// waiting failed) the IO error with exit code `-1`. The log mutex is only
/// touched after the child is gone.
fn output_or_record<F>(
    repo: &Path,
    args: &[String],
    start: Instant,
    run: F,
) -> Result<Output>
where
    F: FnOnce() -> io::Result<Output>,
{
    match run() {
        Ok(output) => {
            record_invocation(repo, args, start, &output);
            Ok(output)
        }
        Err(error) => {
            crate::activity::record_io_failure(
                repo,
                args,
                start.elapsed().as_millis() as u64,
                &error,
            );
            Err(GitError::io(error))
        }
    }
}

/// Run a git command built by [`git_command_with_env`] and record its finished
/// invocation (GIT-94). The interactive-rebase driver uses this so its editor
/// overrides do not bypass the command log.
pub(crate) fn run_git_with_env<I, S>(
    repo: &Path,
    args: I,
    envs: &[(&str, OsString)],
) -> Result<Output>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let args: Vec<S> = args.into_iter().collect();
    let arg_strings = command_args(&args);
    let start = Instant::now();
    output_or_record(repo, &arg_strings, start, || {
        git_command_with_env(repo, &args, envs).output()
    })
}

/// Run git in `repo` and fail with a translated [`GitError`] on non-zero exit.
pub fn run_git<I, S>(repo: &Path, args: I) -> Result<Output>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let args: Vec<S> = args.into_iter().collect();
    let arg_strings = command_args(&args);
    let start = Instant::now();
    let output = output_or_record(repo, &arg_strings, start, || git_command(repo, &args).output())?;

    if !output.status.success() {
        let strs: Vec<&str> = args
            .iter()
            .map(|a| a.as_ref().to_str().unwrap_or("?"))
            .collect();
        return Err(GitError::from_command(&strs, &output));
    }
    Ok(output)
}

/// Build a git command with editor programs disabled, for operations that
/// would otherwise open `$EDITOR` (e.g. `merge --continue` / `rebase
/// --continue`). `GIT_TERMINAL_PROMPT=0` comes from [`git_command`] already;
/// GIT-76 adds `GIT_EDITOR=true` and `GIT_SEQUENCE_EDITOR=true` so a desktop
/// app can never hang waiting for an interactive editor on a commit-message
/// prompt.
fn git_command_no_editor<I, S>(repo: &Path, args: I) -> Command
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let args: Vec<S> = args.into_iter().collect();
    let mut command = git_command(repo, &args);
    command
        .env("GIT_EDITOR", "true")
        .env("GIT_SEQUENCE_EDITOR", "true");
    command
}

/// Run git with editor programs disabled. See [`git_command_no_editor`].
pub fn run_git_no_editor<I, S>(repo: &Path, args: I) -> Result<Output>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let args: Vec<S> = args.into_iter().collect();
    let arg_strings = command_args(&args);
    let start = Instant::now();
    let output = output_or_record(repo, &arg_strings, start, || {
        git_command_no_editor(repo, &args).output()
    })?;

    if !output.status.success() {
        let strs: Vec<&str> = args
            .iter()
            .map(|a| a.as_ref().to_str().unwrap_or("?"))
            .collect();
        return Err(GitError::from_command(&strs, &output));
    }
    Ok(output)
}

/// Run git with `input` piped to the child's stdin. `git apply` reads the patch
/// from stdin (`-`), which avoids shell quoting and temporary-file races. A
/// broken pipe is ignored so git's own stderr still becomes the `GitError`.
pub fn run_git_stdin<I, S>(repo: &Path, args: I, input: &[u8]) -> Result<Output>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let args: Vec<S> = args.into_iter().collect();
    let arg_strings = command_args(&args);
    let start = Instant::now();
    let output = output_or_record(repo, &arg_strings, start, || {
        let mut child = git_command(repo, &args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()?;
        if let Some(mut stdin) = child.stdin.take() {
            // Git may reject the patch header before consuming every byte;
            // keep reading its output so the failure carries the diagnostic.
            let _ = stdin.write_all(input);
        }
        child.wait_with_output()
    })?;
    if !output.status.success() {
        let strs: Vec<&str> = args
            .iter()
            .map(|a| a.as_ref().to_str().unwrap_or("?"))
            .collect();
        return Err(GitError::from_command(&strs, &output));
    }
    Ok(output)
}

/// Like [`run_git_text`], forcing a C message locale so git's localized text
/// (notably `%(upstream:track)`) stays parseable on non-English systems.
pub fn run_git_text_c_locale<I, S>(repo: &Path, args: I) -> Result<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    run_git_text(repo, args)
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
    let args: Vec<S> = args.into_iter().collect();
    let arg_strings = command_args(&args);
    let start = Instant::now();
    output_or_record(repo, &arg_strings, start, || git_command(repo, &args).output())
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

    /// Every git child must produce English messages so
    /// `GitError::from_command`'s phrase matching works under non-English
    /// system locales, but must do so without pinning `LC_ALL=C` (which would
    /// silently force an ASCII `LC_CTYPE` and break UTF-8 handling).
    #[test]
    fn git_command_forces_c_locale() {
        let command = git_command(Path::new("/tmp"), ["status", "--short"]);
        let envs: Vec<_> = command.get_envs().collect();

        for key in ["LC_MESSAGES", "LANGUAGE"] {
            assert!(
                envs.iter()
                    .any(|(k, v)| *k == OsStr::new(key) && *v == Some(OsStr::new("C"))),
                "git command must set {}=C, got {:?}",
                key,
                envs
            );
        }

        assert!(
            envs.iter()
                .any(|(k, v)| *k == OsStr::new("LC_ALL") && v.is_none()),
            "git command must remove LC_ALL so it cannot override LC_MESSAGES \
             or clobber LC_CTYPE, got {:?}",
            envs
        );
    }

    /// Once `LC_ALL` is removed, the caller's character classification must be
    /// preserved: an existing `LC_CTYPE` stays inherited, and only when it is
    /// unset is the previous `LC_ALL` value copied into `LC_CTYPE`.
    #[test]
    fn git_command_preserves_lctype_when_lc_all_is_removed() {
        let command = git_command(Path::new("/tmp"), ["status", "--short"]);
        let envs: Vec<_> = command.get_envs().collect();

        let expected = if env::var_os("LC_CTYPE").is_none() {
            env::var_os("LC_ALL")
        } else {
            None
        };

        match expected {
            Some(value) => assert!(
                envs.iter()
                    .any(|(k, v)| *k == OsStr::new("LC_CTYPE") && *v == Some(value.as_os_str())),
                "git command must copy LC_ALL into an unset LC_CTYPE, got {:?}",
                envs
            ),
            None => assert!(
                envs.iter().all(|(k, _)| *k != OsStr::new("LC_CTYPE")),
                "git command must leave LC_CTYPE inherited when no fallback is needed, got {:?}",
                envs
            ),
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

    /// Remote commands must fail fast rather than wait on stdin for a username
    /// or password; the safety is installed on the shared builder so it also
    /// covers future commands that talk to a remote.
    #[test]
    fn git_command_disables_interactive_terminal_prompts() {
        let command = git_command(Path::new("/tmp"), ["fetch", "--all"]);
        let envs: Vec<_> = command.get_envs().collect();
        assert!(
            envs.iter().any(|(k, v)| {
                *k == OsStr::new("GIT_TERMINAL_PROMPT") && *v == Some(OsStr::new("0"))
            }),
            "git command must set GIT_TERMINAL_PROMPT=0, got {:?}",
            envs
        );
    }

    /// `--continue` must never block on an interactive editor: both the
    /// commit-message and the todo-list editors are replaced by `true`, while
    /// the shared terminal-prompt guardrail remains in place (GIT-76).
    #[test]
    fn git_command_no_editor_disables_interactive_editors() {
        let command = git_command_no_editor(Path::new("/tmp"), ["rebase", "--continue"]);
        let envs: Vec<_> = command.get_envs().collect();
        for key in ["GIT_EDITOR", "GIT_SEQUENCE_EDITOR", "GIT_TERMINAL_PROMPT"] {
            let expected = if key == "GIT_TERMINAL_PROMPT" {
                "0"
            } else {
                "true"
            };
            assert!(
                envs.iter().any(|(k, v)| {
                    *k == OsStr::new(key) && *v == Some(OsStr::new(expected))
                }),
                "no-editor git command must set {key}={expected}, got {envs:?}"
            );
        }
        let args: Vec<_> = command.get_args().collect();
        assert_eq!(
            args,
            vec![
                OsStr::new("-C"),
                OsStr::new("/tmp"),
                OsStr::new("rebase"),
                OsStr::new("--continue"),
            ]
        );
    }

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

    /// GIT-94: every central runner records its finished invocation with the
    /// real argv, exit code and wall-clock duration (a non-zero exit is still
    /// logged when the caller uses `run_git_checked`).
    #[test]
    fn git_invocations_populate_the_activity_log() {
        // The buffer is process-global and other tests spawn git concurrently.
        // This test only inspects its own unique tempdir, so it neither clears
        // the global log nor asserts anything about entries from other repos.
        let dir = tempfile::tempdir().expect("create temp repo");
        let repo = dir.path();
        assert!(Command::new("git")
            .arg("init")
            .arg("-q")
            .current_dir(repo)
            .status()
            .expect("git init")
            .success());

        assert_eq!(
            run_git_text(repo, ["rev-parse", "--is-inside-work-tree"]).expect("rev-parse"),
            "true"
        );
        let failed = run_git_checked(repo, ["cat-file", "-e", "no-such-object"])
            .expect("checked command must not error");
        assert!(!failed.status.success());

        let path = repo.to_string_lossy().into_owned();
        let entries = crate::activity::get_command_log(Some(path), None).expect("read log");
        let ok = entries
            .iter()
            .find(|entry| entry.args.first().map(String::as_str) == Some("rev-parse"))
            .expect("successful invocation logged");
        assert_eq!(ok.args, ["rev-parse", "--is-inside-work-tree"]);
        assert_eq!(ok.exit_code, 0);
        assert!(!ok.is_mutation);
        assert!(ok.duration_ms < 60_000, "duration must be wall-clock ms");

        let bad = entries
            .iter()
            .find(|entry| entry.args.first().map(String::as_str) == Some("cat-file"))
            .expect("failed invocation logged");
        assert_ne!(bad.exit_code, 0);
        assert!(!bad.stderr_preview.is_empty(), "stderr preview is captured");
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
