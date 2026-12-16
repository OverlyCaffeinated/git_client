//! Git blame / annotate viewer (GIT-87).
//!
//! Read-only: every git call goes through [`crate::util`], so argv arrays, the C
//! message locale and `GIT_TERMINAL_PROMPT=0` are shared with the rest of the
//! crate. A file is never blamed until its blob has been sized and sniffed for
//! binary content, so a huge or non-text blob cannot stall the daemon.

use std::collections::HashMap;
use std::path::{Component, Path};

use serde::{Deserialize, Serialize};

use crate::error::{GitError, GitErrorKind, Result};
use crate::util::{parse_git_timestamp, run_git, run_git_checked};
use crate::GitRepo;

/// Blobs larger than this are reported as `truncated` without running blame.
pub const MAX_BLAME_BYTES: usize = 1024 * 1024;
/// Git's own binary heuristic inspects the first 8 KiB for a NUL byte.
const BINARY_SNIFF_BYTES: usize = 8000;

/// Per-OID commit metadata. `--porcelain` only emits these headers the first
/// time an OID appears, so the parser caches them once per OID.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BlameCommitMeta {
    pub author: String,
    pub author_email: String,
    /// Unix timestamp in milliseconds.
    pub author_time: i64,
    pub summary: String,
}

/// One blamed source line, attributed to a commit OID.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BlameLine {
    pub line_number: u32,
    pub oid: String,
    pub content: String,
}

/// Compact blame payload: commit metadata is deduplicated into `commits` so a
/// 2,000-line file still produces a small JSON frame over git-rpc stdio.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BlameResult {
    pub path: String,
    /// The requested revision (`HEAD` when omitted), echoed for the UI badge.
    pub rev: String,
    pub is_binary: bool,
    pub truncated: bool,
    pub commits: HashMap<String, BlameCommitMeta>,
    pub lines: Vec<BlameLine>,
}

/// Free-function form of the command, taking an explicit repository path.
pub fn get_file_blame(
    repo_path: &Path,
    file_path: &str,
    rev: Option<String>,
) -> Result<BlameResult> {
    GitRepo::open(repo_path)?.get_file_blame(file_path, rev)
}

impl GitRepo {
    /// Blame one tracked file at `rev` (HEAD when omitted).
    pub fn get_file_blame(&self, file_path: &str, rev: Option<String>) -> Result<BlameResult> {
        let path = safe_blame_path(file_path)?;
        let label = rev
            .as_deref()
            .map(str::trim)
            .filter(|value| !value.is_empty())
            .unwrap_or("HEAD")
            .to_string();
        let oid = resolve_blame_rev(self.root(), rev.as_deref())?;
        let spec = format!("{oid}:{path}");
        ensure_blob(self.root(), &spec)?;

        // Size and binary guards run BEFORE blame: a >1 MiB or binary blob is
        // flagged with an empty line list instead of being streamed to the UI.
        let size = blob_size(self.root(), &spec)?;
        if size > MAX_BLAME_BYTES {
            return Ok(BlameResult {
                path,
                rev: label,
                is_binary: false,
                truncated: true,
                commits: HashMap::new(),
                lines: Vec::new(),
            });
        }
        if blob_is_binary(self.root(), &spec) {
            return Ok(BlameResult {
                path,
                rev: label,
                is_binary: true,
                truncated: false,
                commits: HashMap::new(),
                lines: Vec::new(),
            });
        }

        // `--literal-pathspecs` is a global option (before the subcommand);
        // it keeps globs, colons and leading dashes in the path literal. The
        // resolved full OID is used as the revision so a user string can never
        // be reinterpreted as an option here either.
        let output = run_git(
            self.root(),
            [
                "--literal-pathspecs",
                "blame",
                "--porcelain",
                oid.as_str(),
                "--",
                path.as_str(),
            ],
        )?;
        let mut result = BlameResult {
            path,
            rev: label,
            is_binary: false,
            truncated: false,
            commits: HashMap::new(),
            lines: Vec::new(),
        };
        parse_porcelain(&output.stdout, &mut result);
        Ok(result)
    }
}

/// Reject absolute paths, `..`, NUL, leading dashes and `.git` components,
/// then normalize to the `/`-separated form git's porcelain output uses.
/// This operation never touches the filesystem, so no symlink walk is needed.
fn safe_blame_path(path: &str) -> Result<String> {
    let invalid = |message: String| GitError::new(GitErrorKind::InvalidPath, message);
    if path.trim().is_empty() {
        return Err(invalid("Enter a file path to blame.".to_string()));
    }
    if path.as_bytes().contains(&0) {
        return Err(invalid("Refusing a path containing a NUL byte.".to_string()));
    }
    if path.starts_with('-') {
        return Err(invalid(format!(
            "Refusing to blame path '{path}': it starts with '-'."
        )));
    }
    let raw = Path::new(path);
    if raw.is_absolute() {
        return Err(invalid(format!("Refusing absolute path '{path}'.")));
    }

    let mut parts: Vec<String> = Vec::new();
    for component in raw.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(part) => {
                if part.eq_ignore_ascii_case(".git") {
                    return Err(invalid(format!(
                        "Refusing to blame a path inside '.git': '{path}'."
                    )));
                }
                parts.push(part.to_string_lossy().into_owned());
            }
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(invalid(format!(
                    "Refusing to blame a path outside the repository: '{path}'."
                )));
            }
        }
    }
    if parts.is_empty() {
        return Err(invalid("Enter a file path to blame.".to_string()));
    }
    let display = parts.join("/");
    // `./-name` normalizes to `-name`, which git would read as an option.
    if display.starts_with('-') {
        return Err(invalid(format!(
            "Refusing to blame path '{path}': it starts with '-'."
        )));
    }
    Ok(display)
}

/// Peel a user revision to a full commit OID. A leading dash is rejected and
/// `--end-of-options` stops the value from being parsed as a git option.
fn resolve_blame_rev(root: &Path, rev: Option<&str>) -> Result<String> {
    let spec = match rev {
        None => "HEAD".to_string(),
        Some(value) => {
            let trimmed = value.trim();
            // An empty/whitespace revision is the same as omitting it (HEAD),
            // matching the label computed by `get_file_blame`.
            if trimmed.is_empty() {
                "HEAD".to_string()
            } else if trimmed.starts_with('-') {
                return Err(GitError::new(
                    GitErrorKind::Other,
                    "Enter a revision that does not start with a dash.",
                ));
            } else {
                trimmed.to_string()
            }
        }
    };
    let query = format!("{spec}^{{commit}}");
    let output = run_git_checked(
        root,
        ["rev-parse", "--verify", "--end-of-options", query.as_str()],
    )?;
    if !output.status.success() {
        return Err(GitError::with_details(
            GitErrorKind::BranchNotFound,
            "The revision or file could not be found at this commit.",
            String::from_utf8_lossy(&output.stderr).trim().to_string(),
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// Reject a tree (directory) path: `cat-file -s <rev>:<dir>` would otherwise
/// report the tree object's size and `git blame -- <dir>` would emit lines for
/// several files with their own `filename` headers.
fn ensure_blob(root: &Path, spec: &str) -> Result<()> {
    let output = run_git_checked(root, ["cat-file", "-t", spec])?;
    let details = String::from_utf8_lossy(&output.stderr).trim().to_string();
    // A missing/untracked/deleted file makes `cat-file -t` exit non-zero and
    // produces no object kind at all. That is a different problem from a tree
    // object that exists but is a directory, so give each its own message.
    if !output.status.success() {
        return Err(GitError::with_details(
            GitErrorKind::InvalidPath,
            "This file is not tracked at the selected revision.",
            details,
        ));
    }
    let kind = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if kind != "blob" {
        return Err(GitError::with_details(
            GitErrorKind::InvalidPath,
            "Select a file, not a directory, to blame.",
            details,
        ));
    }
    Ok(())
}

/// Blob size via `git cat-file -s <oid>:<path>`; a missing path is a clean,
/// user-facing error rather than a panic.
fn blob_size(root: &Path, spec: &str) -> Result<usize> {
    let output = run_git_checked(root, ["cat-file", "-s", spec])?;
    if !output.status.success() {
        return Err(GitError::with_details(
            GitErrorKind::InvalidPath,
            "This file is not tracked at the selected revision.",
            String::from_utf8_lossy(&output.stderr).trim().to_string(),
        ));
    }
    String::from_utf8_lossy(&output.stdout)
        .trim()
        .parse::<usize>()
        .map_err(|_| GitError::new(GitErrorKind::GitCommand, "Could not read the blob size."))
}

/// Git's own binary heuristic: a NUL byte in the first 8 KiB marks a blob as
/// binary. The blob is already known to be at most 1 MiB at this point.
fn blob_is_binary(root: &Path, spec: &str) -> bool {
    match run_git_checked(root, ["cat-file", "blob", spec]) {
        Ok(output) if output.status.success() => looks_binary(&output.stdout),
        _ => false,
    }
}

fn looks_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(BINARY_SNIFF_BYTES).any(|&byte| byte == 0)
}

/// A porcelain header is `<40-hex-oid> <orig-line> <final-line> [count]`.
fn is_porcelain_header(line: &str) -> bool {
    let mut parts = line.split_whitespace();
    match (parts.next(), parts.next(), parts.next()) {
        (Some(oid), Some(orig), Some(final_line)) => {
            oid.len() == 40
                && oid.bytes().all(|byte| byte.is_ascii_hexdigit())
                && orig.parse::<u32>().is_ok()
                && final_line.parse::<u32>().is_ok()
        }
        _ => false,
    }
}

/// Metadata used when porcelain omits the headers for an OID (repeated OIDs)
/// or for the all-zero "uncommitted boundary" OID.
fn fallback_meta(oid: &str) -> BlameCommitMeta {
    let uncommitted = oid.len() == 40 && oid.bytes().all(|byte| byte == b'0');
    BlameCommitMeta {
        author: if uncommitted {
            "Not Committed Yet".to_string()
        } else {
            String::new()
        },
        author_email: String::new(),
        author_time: 0,
        summary: if uncommitted {
            "Uncommitted changes".to_string()
        } else {
            String::new()
        },
    }
}

/// Parse `git blame --porcelain` output. Each line is preceded by a header
/// carrying its OID and final line number; author/summary headers appear only
/// on a OID's first occurrence, so they are cached and reused for later lines.
fn parse_porcelain(bytes: &[u8], result: &mut BlameResult) {
    let text = String::from_utf8_lossy(bytes);
    let mut current_oid: Option<String> = None;
    let mut current_line: u32 = 0;
    let mut pending: Option<BlameCommitMeta> = None;

    for raw in text.lines() {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        if let Some(content) = line.strip_prefix('\t') {
            let oid = current_oid.take().unwrap_or_default();
            let meta = pending
                .take()
                .unwrap_or_else(|| fallback_meta(&oid));
            // Repeated OIDs already have metadata in the map; `or_insert`
            // keeps the first (fully populated) copy and the JSON compact.
            result.commits.entry(oid.clone()).or_insert(meta);
            result.lines.push(BlameLine {
                line_number: current_line,
                oid,
                content: content.to_string(),
            });
            continue;
        }
        if is_porcelain_header(line) {
            let mut parts = line.split_whitespace();
            let oid = parts.next().unwrap_or_default().to_string();
            let _original = parts.next();
            current_line = parts
                .next()
                .and_then(|value| value.parse::<u32>().ok())
                .unwrap_or(0);
            current_oid = Some(oid.clone());
            pending = if result.commits.contains_key(&oid) {
                None
            } else {
                Some(fallback_meta(&oid))
            };
            continue;
        }
        if let Some(meta) = pending.as_mut() {
            if let Some(value) = line.strip_prefix("author ") {
                meta.author = value.to_string();
            } else if let Some(value) = line.strip_prefix("author-mail ") {
                meta.author_email = value
                    .trim()
                    .trim_start_matches('<')
                    .trim_end_matches('>')
                    .to_string();
            } else if let Some(value) = line.strip_prefix("author-time ") {
                meta.author_time = parse_git_timestamp(value);
            } else if let Some(value) = line.strip_prefix("summary ") {
                meta.summary = value.to_string();
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::process::Command;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static NEXT: AtomicUsize = AtomicUsize::new(0);

    struct TestRepo {
        dir: std::path::PathBuf,
        config_file: std::path::PathBuf,
    }

    impl TestRepo {
        fn new() -> Self {
            let unique = format!(
                "gitcore-blame-{}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|duration| duration.as_nanos())
                    .unwrap_or(0),
                NEXT.fetch_add(1, Ordering::Relaxed)
            );
            let dir = std::env::temp_dir().join(&unique);
            fs::create_dir_all(&dir).expect("create temp dir");
            let config_file = std::env::temp_dir().join(format!("{unique}-gitconfig"));
            fs::write(&config_file, b"").expect("create empty git config");
            let test = Self {
                dir: dir.clone(),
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
                fs::create_dir_all(parent).expect("create parent dir");
            }
            fs::write(target, content).expect("write file");
        }

        fn commit_as(&self, name: &str, email: &str, date: &str, message: &str) -> String {
            self.git(&["add", "-A"]);
            let output = Command::new("git")
                .arg("-C")
                .arg(&self.dir)
                .env("GIT_AUTHOR_NAME", name)
                .env("GIT_AUTHOR_EMAIL", email)
                .env("GIT_AUTHOR_DATE", date)
                .env("GIT_COMMITTER_NAME", name)
                .env("GIT_COMMITTER_EMAIL", email)
                .env("GIT_COMMITTER_DATE", date)
                .env("GIT_CONFIG_GLOBAL", &self.config_file)
                .env("GIT_CONFIG_SYSTEM", &self.config_file)
                .args(["commit", "-q", "-m", message])
                .output()
                .expect("commit");
            assert!(
                output.status.success(),
                "commit failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
            self.git(&["rev-parse", "HEAD"])
        }
    }

    impl Drop for TestRepo {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
            let _ = fs::remove_file(&self.config_file);
        }
    }

    #[test]
    fn blame_attributes_two_authors_and_reuses_cached_metadata() {
        let test = TestRepo::new();
        test.write("file.txt", b"alpha\nbeta\ngamma\n");
        let first = test.commit_as(
            "Alice Example",
            "alice@example.com",
            "2020-01-01T12:00:00+0000",
            "first commit",
        );
        test.write("file.txt", b"alpha\nbeta edited\ngamma\n");
        let second = test.commit_as(
            "Bob Builder",
            "bob@example.com",
            "2021-06-01T12:00:00+0000",
            "second commit by bob",
        );

        let blame = get_file_blame(&test.dir, "file.txt", None).expect("blame");
        assert_eq!(blame.path, "file.txt");
        assert_eq!(blame.rev, "HEAD");
        assert!(!blame.is_binary);
        assert!(!blame.truncated);
        assert_eq!(blame.lines.len(), 3);
        // The third line repeats the first OID; porcelain omits its metadata.
        assert_eq!(blame.lines[0].oid, first);
        assert_eq!(blame.lines[1].oid, second);
        assert_eq!(blame.lines[2].oid, first);
        assert_eq!(blame.lines[1].content, "beta edited");
        assert_eq!(blame.lines[0].line_number, 1);
        assert_eq!(blame.lines[2].line_number, 3);
        assert_eq!(blame.commits.len(), 2);
        assert_eq!(blame.commits[&first].author, "Alice Example");
        assert_eq!(blame.commits[&first].author_email, "alice@example.com");
        assert_eq!(blame.commits[&first].summary, "first commit");
        assert_eq!(blame.commits[&second].author, "Bob Builder");
        assert_eq!(blame.commits[&second].summary, "second commit by bob");
        assert!(blame.commits[&second].author_time > blame.commits[&first].author_time);
    }

    #[test]
    fn blame_at_an_older_rev_reflects_historical_state() {
        let test = TestRepo::new();
        test.write("file.txt", b"one\ntwo\nthree\n");
        let first = test.commit_as(
            "Alice Example",
            "alice@example.com",
            "2020-01-01T12:00:00+0000",
            "historical commit",
        );
        test.write("file.txt", b"one\nTWO CHANGED\nthree\n");
        test.commit_as(
            "Bob Builder",
            "bob@example.com",
            "2021-01-01T12:00:00+0000",
            "later commit",
        );

        let blame = get_file_blame(&test.dir, "file.txt", Some(first.clone())).expect("blame");
        assert_eq!(blame.rev, first);
        assert_eq!(blame.lines.len(), 3);
        assert!(blame.lines.iter().all(|line| line.oid == first));
        assert_eq!(blame.lines[1].content, "two");
        assert_eq!(blame.commits.len(), 1);
    }

    #[test]
    fn blame_reports_binary_files_without_lines() {
        let test = TestRepo::new();
        test.write("image.bin", b"\x89PNG\x00\x01\x02binary");
        test.commit_as("Alice", "alice@example.com", "2020-01-01T00:00:00+0000", "add binary");

        let blame = get_file_blame(&test.dir, "image.bin", None).expect("blame");
        assert!(blame.is_binary);
        assert!(!blame.truncated);
        assert!(blame.lines.is_empty());
        assert!(blame.commits.is_empty());
    }

    #[test]
    fn blame_flags_oversized_files_without_running_blame() {
        let test = TestRepo::new();
        let huge = vec![b'x'; MAX_BLAME_BYTES + 1];
        test.write("huge.txt", &huge);
        test.commit_as("Alice", "alice@example.com", "2020-01-01T00:00:00+0000", "add huge");

        let blame = get_file_blame(&test.dir, "huge.txt", None).expect("blame");
        assert!(blame.truncated);
        assert!(!blame.is_binary);
        assert!(blame.lines.is_empty());
    }

    #[test]
    fn blame_rejects_invalid_revs_and_unsafe_paths() {
        let test = TestRepo::new();
        test.write("file.txt", b"content\n");
        test.write("nested/inner.txt", b"nested\n");
        test.commit_as("Alice", "alice@example.com", "2020-01-01T00:00:00+0000", "add file");

        assert!(get_file_blame(&test.dir, "file.txt", Some("-bad".into())).is_err());
        assert!(get_file_blame(&test.dir, "file.txt", Some("does-not-exist".into())).is_err());
        assert!(get_file_blame(&test.dir, "../secret.txt", None).is_err());
        assert!(get_file_blame(&test.dir, "-file.txt", None).is_err());
        assert!(get_file_blame(&test.dir, "/etc/passwd", None).is_err());
        assert!(get_file_blame(&test.dir, ".git/config", None).is_err());
        assert!(get_file_blame(&test.dir, "missing.txt", None).is_err());
        // A directory is a tree object, not a blameable file.
        assert!(get_file_blame(&test.dir, "nested", None).is_err());
    }

    #[test]
    fn blame_distinguishes_missing_revision_files_from_directories() {
        let test = TestRepo::new();
        test.write("tracked.txt", b"tracked\n");
        test.write("nested/inner.txt", b"nested\n");
        let first = test.commit_as(
            "Alice",
            "alice@example.com",
            "2020-01-01T00:00:00+0000",
            "add files",
        );

        // `cat-file -t` exits non-zero for a path that is not in the tree.
        let missing = get_file_blame(&test.dir, "missing.txt", None)
            .expect_err("a path absent at HEAD must fail");
        assert_eq!(
            missing.message,
            "This file is not tracked at the selected revision."
        );

        // The same applies to a file that exists at HEAD but not at an older
        // revision (e.g. blaming a newly added file at its parent commit).
        test.write("later.txt", b"later\n");
        test.commit_as(
            "Bob",
            "bob@example.com",
            "2021-01-01T00:00:00+0000",
            "add later file",
        );
        let older = get_file_blame(&test.dir, "later.txt", Some(first))
            .expect_err("a path absent at the older rev must fail");
        assert_eq!(
            older.message,
            "This file is not tracked at the selected revision."
        );

        // A tree object does exist, so `cat-file -t` succeeds — but it is not a
        // blob and must keep the dedicated directory message.
        let directory =
            get_file_blame(&test.dir, "nested", None).expect_err("a directory must fail");
        assert_eq!(
            directory.message,
            "Select a file, not a directory, to blame."
        );

        // A blank/whitespace revision is HEAD, not a leading-dash error.
        let blank = get_file_blame(&test.dir, "tracked.txt", Some("  ".into()))
            .expect("a blank rev blames HEAD");
        assert_eq!(blank.rev, "HEAD");
        assert_eq!(blank.lines.len(), 1);
    }

    #[test]
    fn porcelain_parser_handles_zero_oids_and_repeated_headers() {
        let a = "a".repeat(40);
        let zero = "0".repeat(40);
        let stream = format!(
            "{a} 1 1 1\nauthor Alice\nauthor-mail <alice@example.com>\nauthor-time 1577880000 +0000\nsummary first\n\tone\n\
             {a} 2 2\n\ttwo\n\
             {zero} 3 3 1\n\tuncommitted\n"
        );
        let mut result = BlameResult {
            path: "file.txt".to_string(),
            rev: "HEAD".to_string(),
            is_binary: false,
            truncated: false,
            commits: HashMap::new(),
            lines: Vec::new(),
        };
        parse_porcelain(stream.as_bytes(), &mut result);
        assert_eq!(result.lines.len(), 3);
        assert_eq!(result.lines[1].oid, a);
        assert_eq!(result.commits.len(), 2);
        assert_eq!(result.commits[&a].author, "Alice");
        assert_eq!(result.commits[&a].author_email, "alice@example.com");
        assert_eq!(result.commits[&zero].author, "Not Committed Yet");
    }

    #[test]
    fn binary_heuristic_follows_gits_nul_rule() {
        assert!(looks_binary(b"png\x00bytes"));
        assert!(!looks_binary(format!("{}\x00", "x".repeat(BINARY_SNIFF_BYTES)).as_bytes()));
        assert!(!looks_binary("plain utf8 ✓\n".as_bytes()));
    }

    #[test]
    fn wire_model_uses_camel_case_keys() {
        let result = BlameResult {
            path: "a.txt".into(),
            rev: "HEAD".into(),
            is_binary: false,
            truncated: false,
            commits: HashMap::new(),
            lines: Vec::new(),
        };
        let value = serde_json::to_value(result).expect("serialize");
        for key in ["path", "rev", "isBinary", "truncated", "commits", "lines"] {
            assert!(value.get(key).is_some(), "missing camelCase key {key}");
        }
    }
}
