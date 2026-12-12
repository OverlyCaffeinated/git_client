//! Unified diff inspection (GIT-14).
//!
//! Everything in this module is built on `git diff`. The same parser serves
//! commit diffs and working-tree diffs so the UI sees one consistent model.

use std::fs;

use crate::error::Result;
use crate::model::{DiffHunk, DiffLine, FileDiff, FileStatus, LineOrigin};
use crate::util::{run_git, run_git_text};
use crate::GitRepo;

/// Diffs larger than this are cut short; the UI offers to load the full text.
pub(crate) const MAX_DIFF_LINES: usize = 5000;

impl GitRepo {
    /// Unified diffs for every changed file of a commit. Root commits are
    /// compared against the empty tree; merge commits against their first
    /// parent. The same parser used for working-tree diffs is reused here.
    pub fn commit_diff(&self, hash: &str) -> Result<Vec<FileDiff>> {
        // "<commit> [<parent> ...]" — a root commit prints only its own hash.
        let parents_line = run_git_text(self.root(), ["rev-list", "--parents", "-n", "1", hash])?;
        let mut fields = parents_line.split_whitespace();
        let _commit = fields.next();
        let base = match fields.next() {
            Some(parent) => parent.to_string(),
            None => {
                // With stdin at EOF `hash-object` hashes an empty tree. Computing
                // it (instead of hard-coding the SHA-1 value) also works for
                // repositories using SHA-256 object ids.
                run_git_text(self.root(), ["hash-object", "-t", "tree", "--stdin"])?
            }
        };
        self.diff_between(&base, hash)
    }

    /// Diff between two tree-ish expressions. The special tokens `INDEX` and
    /// `WORKTREE` are accepted so callers can describe the three-way state
    /// without needing plumbing commands.
    pub fn diff_between(&self, from: &str, to: &str) -> Result<Vec<FileDiff>> {
        let mut args: Vec<String> = vec![
            "diff".into(),
            "--no-color".into(),
            "--no-ext-diff".into(),
            "--find-renames".into(),
            "--full-index".into(),
        ];
        args.extend(diff_revisions(from, to));

        let output = run_git(self.root(), &args)?;
        // Lossy conversion guarantees no invalid UTF-8 ever reaches the UI.
        let text = String::from_utf8_lossy(&output.stdout);
        parse_unified_diff(self, &text)
    }
}

/// Translate the public `from`/`to` tokens into `git diff` arguments.
fn diff_revisions(from: &str, to: &str) -> Vec<String> {
    let is_worktree = |s: &str| s.eq_ignore_ascii_case("worktree");
    let is_index = |s: &str| s.eq_ignore_ascii_case("index");

    if is_worktree(to) {
        if is_index(from) {
            // index -> worktree: plain `git diff`.
            Vec::new()
        } else {
            vec![from.to_string()]
        }
    } else if is_index(to) {
        if is_index(from) {
            // No difference; a pathspec that cannot match keeps the call cheap.
            vec![
                "--cached".into(),
                "--".into(),
                "__gitcore_no_such_path__".into(),
            ]
        } else {
            // commit -> index.
            vec!["--cached".into(), to.to_string()]
        }
    } else if is_worktree(from) {
        // worktree -> commit: reverse the ordinary commit/worktree comparison.
        vec!["-R".into(), to.to_string()]
    } else if is_index(from) {
        // index -> commit: reverse the cached comparison.
        vec!["-R".into(), "--cached".into(), to.to_string()]
    } else {
        vec![from.to_string(), to.to_string()]
    }
}

/// Builder for one hunk while its lines are being read.
#[derive(Default)]
struct HunkBuilder {
    header: String,
    old_start: usize,
    old_lines: usize,
    new_start: usize,
    new_lines: usize,
    lines: Vec<DiffLine>,
    old_cursor: usize,
    new_cursor: usize,
}

/// Builder for one `diff --git` section.
#[derive(Default)]
struct FileBuilder {
    path: String,
    old_path: Option<String>,
    status: Option<FileStatus>,
    is_binary: bool,
    old_hash: Option<String>,
    new_hash: Option<String>,
    similarity: Option<u32>,
    old_mode: Option<String>,
    new_mode: Option<String>,
    hunks: Vec<DiffHunk>,
    current_hunk: Option<HunkBuilder>,
}

impl FileBuilder {
    fn flush_hunk(&mut self) {
        if let Some(hunk) = self.current_hunk.take() {
            if !hunk.lines.is_empty() {
                self.hunks.push(DiffHunk {
                    header: hunk.header,
                    old_start: hunk.old_start,
                    old_lines: hunk.old_lines,
                    new_start: hunk.new_start,
                    new_lines: hunk.new_lines,
                    lines: hunk.lines,
                });
            }
        }
    }

    fn append_line(&mut self, line: &str) {
        let Some(hunk) = self.current_hunk.as_mut() else {
            return;
        };
        let (origin, content) = if let Some(rest) = line.strip_prefix(' ') {
            (LineOrigin::Context, rest)
        } else if let Some(rest) = line.strip_prefix('-') {
            (LineOrigin::Deletion, rest)
        } else if let Some(rest) = line.strip_prefix('+') {
            (LineOrigin::Addition, rest)
        } else {
            // "\ No newline at end of file" and similar markers carry no
            // diff line numbers and are not content.
            return;
        };

        match origin {
            LineOrigin::Context => {
                hunk.lines.push(DiffLine {
                    origin,
                    old_number: Some(hunk.old_cursor),
                    new_number: Some(hunk.new_cursor),
                    content: content.to_string(),
                });
                hunk.old_cursor += 1;
                hunk.new_cursor += 1;
            }
            LineOrigin::Deletion => {
                hunk.lines.push(DiffLine {
                    origin,
                    old_number: Some(hunk.old_cursor),
                    new_number: None,
                    content: content.to_string(),
                });
                hunk.old_cursor += 1;
            }
            LineOrigin::Addition => {
                hunk.lines.push(DiffLine {
                    origin,
                    old_number: None,
                    new_number: Some(hunk.new_cursor),
                    content: content.to_string(),
                });
                hunk.new_cursor += 1;
            }
        }
    }

    fn set_new_path(&mut self, value: &str) {
        if let Some(path) = path_from_marker(value, "b/") {
            self.path = path;
        }
    }

    fn set_old_path(&mut self, value: &str) {
        self.old_path = path_from_marker(value, "a/");
    }

    fn finish(mut self, repo: &GitRepo) -> FileDiff {
        self.flush_hunk();

        let total_lines: usize = self.hunks.iter().map(|h| h.lines.len()).sum();
        let truncated = total_lines > MAX_DIFF_LINES;
        let hunks = if truncated {
            truncate_hunks(self.hunks, MAX_DIFF_LINES)
        } else {
            self.hunks
        };

        let mut status = self.status;
        if status.is_none() {
            if let (Some(old), Some(new)) = (&self.old_mode, &self.new_mode) {
                if mode_type(old) != mode_type(new) {
                    status = Some(FileStatus::TypeChanged);
                }
            }
        }
        let status = status.unwrap_or(FileStatus::Modified);

        let old_size = if self.is_binary {
            blob_size(repo, self.old_hash.as_deref())
        } else {
            None
        };
        let mut new_size = if self.is_binary {
            blob_size(repo, self.new_hash.as_deref())
        } else {
            None
        };
        if self.is_binary && new_size.is_none() {
            // Working-tree blobs are not in the object database; fall back to
            // the file on disk for a useful size in the notice.
            new_size = worktree_size(repo, &self.path);
        }

        let path = if self.path.is_empty() {
            self.old_path.clone().unwrap_or_default()
        } else {
            self.path
        };

        let notice = if status == FileStatus::Renamed {
            Some(format!(
                "File renamed with {}% similarity",
                self.similarity.unwrap_or(100)
            ))
        } else if self.is_binary {
            Some(format!(
                "Binary file changed ({} → {} bytes)",
                old_size.unwrap_or(0),
                new_size.unwrap_or(0)
            ))
        } else if self.old_mode.is_some()
            && self.new_mode.is_some()
            && self.similarity.is_none()
            && !hunks.iter().any(|h| !h.lines.is_empty())
        {
            Some("File mode changed".to_string())
        } else {
            None
        };

        FileDiff {
            path,
            old_path: self.old_path,
            status,
            is_binary: self.is_binary,
            old_size,
            new_size,
            hunks,
            truncated,
            total_lines,
            notice,
        }
    }
}

fn truncate_hunks(hunks: Vec<DiffHunk>, limit: usize) -> Vec<DiffHunk> {
    let mut kept = Vec::new();
    let mut remaining = limit;
    for mut hunk in hunks {
        if remaining == 0 {
            break;
        }
        if hunk.lines.len() > remaining {
            hunk.lines.truncate(remaining);
        }
        remaining -= hunk.lines.len();
        if !hunk.lines.is_empty() {
            kept.push(hunk);
        }
    }
    kept
}

/// Parse a `git diff` unified patch into view models. Shared by commit diffs
/// and working-tree diffs so both go through identical hunk/line numbering.
pub(crate) fn parse_unified_diff(repo: &GitRepo, text: &str) -> Result<Vec<FileDiff>> {
    let mut files = Vec::new();
    let mut current: Option<FileBuilder> = None;

    for raw in text.lines() {
        let line = raw.trim_end_matches('\r');

        if let Some(rest) = line.strip_prefix("diff --git ") {
            if let Some(previous) = current.take() {
                files.push(previous.finish(repo));
            }
            let mut builder = FileBuilder::default();
            if let Some((old, new)) = diff_git_paths(rest) {
                builder.old_path = Some(old);
                builder.path = new;
            }
            current = Some(builder);
            continue;
        }

        let Some(builder) = current.as_mut() else {
            continue;
        };

        if line.starts_with("@@") {
            builder.flush_hunk();
            builder.current_hunk = parse_hunk_header(line);
        } else if let Some(value) = line.strip_prefix("--- ") {
            builder.set_old_path(value);
        } else if let Some(value) = line.strip_prefix("+++ ") {
            builder.set_new_path(value);
        } else if let Some(value) = line.strip_prefix("rename from ") {
            builder.old_path = Some(unquote_path(value));
            builder.status = Some(FileStatus::Renamed);
        } else if let Some(value) = line.strip_prefix("rename to ") {
            builder.path = unquote_path(value);
            builder.status = Some(FileStatus::Renamed);
        } else if let Some(value) = line.strip_prefix("copy from ") {
            builder.old_path = Some(unquote_path(value));
            builder.status = Some(FileStatus::Copied);
        } else if let Some(value) = line.strip_prefix("copy to ") {
            builder.path = unquote_path(value);
            builder.status = Some(FileStatus::Copied);
        } else if let Some(value) = line.strip_prefix("similarity index ") {
            builder.similarity = parse_percent(value);
        } else if line.starts_with("new file mode ") {
            builder.status = Some(FileStatus::Added);
        } else if line.starts_with("deleted file mode ") {
            builder.status = Some(FileStatus::Deleted);
        } else if let Some(value) = line.strip_prefix("old mode ") {
            builder.old_mode = Some(value.trim().to_string());
        } else if let Some(value) = line.strip_prefix("new mode ") {
            builder.new_mode = Some(value.trim().to_string());
        } else if let Some(value) = line.strip_prefix("index ") {
            if let Some((old, new)) = parse_index_line(value) {
                builder.old_hash = Some(old);
                builder.new_hash = Some(new);
            }
        } else if line.starts_with("Binary files ") || line.starts_with("GIT binary patch") {
            builder.is_binary = true;
        } else if line.starts_with('\\') {
            // "\ No newline at end of file": metadata, not a diff line.
            continue;
        } else {
            builder.append_line(line);
        }
    }

    if let Some(last) = current {
        files.push(last.finish(repo));
    }
    Ok(files)
}

fn parse_hunk_header(line: &str) -> Option<HunkBuilder> {
    let after = line.strip_prefix("@@ -")?;
    let (old_spec, rest) = after.split_once(' ')?;
    let new_spec = rest.strip_prefix('+')?.split_whitespace().next()?;
    let (old_start, old_lines) = parse_range(old_spec)?;
    let (new_start, new_lines) = parse_range(new_spec)?;
    Some(HunkBuilder {
        header: line.to_string(),
        old_start,
        old_lines,
        new_start,
        new_lines,
        lines: Vec::new(),
        old_cursor: old_start,
        new_cursor: new_start,
    })
}

fn parse_range(spec: &str) -> Option<(usize, usize)> {
    let mut parts = spec.split(',');
    let start = parts.next()?.parse::<usize>().ok()?;
    let count = match parts.next() {
        Some(value) => value.parse::<usize>().ok()?,
        None => 1,
    };
    Some((start, count))
}

fn parse_percent(value: &str) -> Option<u32> {
    let value = value.trim().strip_suffix('%')?;
    value.trim().parse::<u32>().ok()
}

fn parse_index_line(value: &str) -> Option<(String, String)> {
    let hashes = value.split_whitespace().next()?;
    let (old, new) = hashes.split_once("..")?;
    if old.is_empty() || new.is_empty() {
        return None;
    }
    Some((old.to_string(), new.to_string()))
}

/// Size of a blob that exists in the object database. All-zero hashes (the
/// "missing" side of an add/delete) have no object and yield `None`.
fn blob_size(repo: &GitRepo, hash: Option<&str>) -> Option<u64> {
    let hash = hash?;
    if hash.is_empty() || hash.chars().all(|c| c == '0') {
        return None;
    }
    run_git_text(repo.root(), ["cat-file", "-s", hash])
        .ok()?
        .trim()
        .parse::<u64>()
        .ok()
}

fn worktree_size(repo: &GitRepo, path: &str) -> Option<u64> {
    if path.is_empty() {
        return None;
    }
    fs::metadata(repo.root().join(path)).ok().map(|m| m.len())
}

/// The file-type bits of a git mode (regular file / symlink / gitlink / tree).
fn mode_type(mode: &str) -> u32 {
    mode.parse::<u32>().unwrap_or(0) & 0o170_000
}

/// Parse the two paths in a `diff --git a/... b/...` header. The fallback is
/// only used when a section lacks `---`/`+++` or rename/copy headers.
fn diff_git_paths(rest: &str) -> Option<(String, String)> {
    let rest = rest.trim();
    if rest.starts_with('"') {
        let (first, remainder) = take_quoted(rest)?;
        let (second, _) = take_quoted(remainder.trim_start())?;
        let first = unquote_path(first);
        let second = unquote_path(second);
        return Some((
            first.strip_prefix("a/").unwrap_or(&first).to_string(),
            second.strip_prefix("b/").unwrap_or(&second).to_string(),
        ));
    }
    // Use the last " b/" so spaces in the old path do not confuse the split.
    let split = rest.rfind(" b/")?;
    let old = &rest[..split];
    let new = &rest[split + 1..];
    Some((
        old.strip_prefix("a/").unwrap_or(old).to_string(),
        new.strip_prefix("b/").unwrap_or(new).to_string(),
    ))
}

/// Extract a double-quoted token, honouring backslash escapes.
fn take_quoted(input: &str) -> Option<(&str, &str)> {
    let body = input.strip_prefix('"')?;
    let bytes = body.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => i += 2,
            b'"' => return Some((&body[..i], &body[i + 1..])),
            _ => i += 1,
        }
    }
    None
}

/// Decode a path used in a diff header. Git quotes paths containing spaces or
/// control characters and appends a tab as a terminator in `---`/`+++` lines.
fn unquote_path(value: &str) -> String {
    let value = value.trim_end_matches('\t');
    if value.len() >= 2 && value.starts_with('"') && value.ends_with('"') {
        decode_c_quotes(&value[1..value.len() - 1])
    } else {
        value.to_string()
    }
}

fn decode_c_quotes(inner: &str) -> String {
    let bytes = inner.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            i += 1;
            match bytes[i] {
                b'n' => out.push(b'\n'),
                b't' => out.push(b'\t'),
                b'r' => out.push(b'\r'),
                b'a' => out.push(7),
                b'b' => out.push(8),
                b'f' => out.push(12),
                b'v' => out.push(11),
                b'\\' => out.push(b'\\'),
                b'"' => out.push(b'"'),
                digit @ b'0'..=b'7' => {
                    let mut value = (digit - b'0') as u32;
                    let mut copied = 1;
                    while copied < 3 && i + 1 < bytes.len() && (b'0'..=b'7').contains(&bytes[i + 1])
                    {
                        i += 1;
                        value = value * 8 + (bytes[i] - b'0') as u32;
                        copied += 1;
                    }
                    out.push(value as u8);
                }
                other => out.push(other),
            }
        } else {
            out.push(bytes[i]);
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn path_from_marker(value: &str, prefix: &str) -> Option<String> {
    let decoded = unquote_path(value);
    if decoded == "/dev/null" || decoded.is_empty() {
        return None;
    }
    Some(decoded.strip_prefix(prefix).unwrap_or(&decoded).to_string())
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::model::CommitSummary;
    use crate::GitRepo;

    static NEXT: AtomicUsize = AtomicUsize::new(0);

    struct TestRepo {
        dir: PathBuf,
        repo: GitRepo,
        /// Empty config file kept outside the work tree: Suppresses the
        /// machine's global/system Git config without polluting status.
        config_file: PathBuf,
    }

    impl TestRepo {
        fn new() -> Self {
            let unique = format!(
                "gitcore-diff-{}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0),
                NEXT.fetch_add(1, Ordering::Relaxed)
            );
            let dir = std::env::temp_dir().join(&unique);
            fs::create_dir_all(&dir).expect("create temp dir");
            let config_file = std::env::temp_dir().join(format!("{}-gitconfig", unique));
            fs::write(&config_file, b"").expect("create empty git config");
            let test = Self {
                dir: dir.clone(),
                repo: GitRepo { path: dir },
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

        /// The environment's default branch may be `main`, not `master`.
        fn default_branch(&self) -> String {
            self.git(&["symbolic-ref", "--short", "HEAD"])
        }

        fn write(&self, rel: &str, content: &[u8]) {
            let target = self.dir.join(rel);
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).expect("create parent dir");
            }
            fs::write(target, content).expect("write file");
        }

        fn commit(&self, message: &str) -> CommitSummary {
            self.git(&["add", "-A"]);
            self.git(&["commit", "-q", "-m", message]);
            let hash = self.git(&["rev-parse", "HEAD"]);
            self.repo
                .commit_detail(&hash)
                .expect("commit_detail")
                .expect("commit exists")
        }
    }

    impl Drop for TestRepo {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
            let _ = fs::remove_file(&self.config_file);
        }
    }

    #[test]
    fn commit_diff_reports_add_modify_delete_and_hunk_numbers() {
        let t = TestRepo::new();
        t.write("added.txt", b"one\n");
        t.write("modified.txt", b"a\nb\nc\n");
        t.write("deleted.txt", b"gone\n");
        let first = t.commit("base");

        t.write("modified.txt", b"a\nB\nc\nd\n");
        t.write("new.txt", b"brand new\n");
        fs::remove_file(t.dir.join("deleted.txt")).expect("delete file");
        let second = t.commit("changes");

        let diff = t.repo.commit_diff(&second.hash).expect("commit_diff");
        // `added.txt` is unchanged in the second commit, so only three files
        // (one modified, one added, one deleted) should appear.
        assert_eq!(diff.len(), 3);
        let by_path: std::collections::HashMap<_, _> =
            diff.iter().map(|f| (f.path.as_str(), f)).collect();

        assert_eq!(by_path["new.txt"].status, FileStatus::Added);
        assert_eq!(by_path["deleted.txt"].status, FileStatus::Deleted);
        assert_eq!(by_path["modified.txt"].status, FileStatus::Modified);

        let hunk = &by_path["modified.txt"].hunks[0];
        assert_eq!((hunk.old_start, hunk.old_lines), (1, 3));
        assert_eq!((hunk.new_start, hunk.new_lines), (1, 4));
        let numbered: Vec<_> = hunk
            .lines
            .iter()
            .map(|l| (l.origin, l.old_number, l.new_number))
            .collect();
        assert_eq!(
            numbered,
            vec![
                (LineOrigin::Context, Some(1), Some(1)),
                (LineOrigin::Deletion, Some(2), None),
                (LineOrigin::Addition, None, Some(2)),
                (LineOrigin::Context, Some(3), Some(3)),
                (LineOrigin::Addition, None, Some(4)),
            ]
        );

        // A root commit diffed against the empty tree reports everything added.
        let root = t.repo.commit_diff(&first.hash).expect("root diff");
        assert_eq!(root.len(), 3);
        assert!(root.iter().all(|f| f.status == FileStatus::Added));
    }

    #[test]
    fn commit_diff_detects_rename_with_similarity_notice() {
        let t = TestRepo::new();
        t.write("old.txt", b"same content\n");
        t.commit("base");
        fs::rename(t.dir.join("old.txt"), t.dir.join("new.txt")).expect("rename");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "rename"]);
        let hash = t.git(&["rev-parse", "HEAD"]);

        let diff = t.repo.commit_diff(&hash).expect("commit_diff");
        assert_eq!(diff.len(), 1);
        assert_eq!(diff[0].status, FileStatus::Renamed);
        assert_eq!(diff[0].path, "new.txt");
        assert_eq!(diff[0].old_path.as_deref(), Some("old.txt"));
        assert!(diff[0]
            .notice
            .as_deref()
            .is_some_and(|n| n.starts_with("File renamed with ") && n.ends_with("% similarity")));
    }

    #[test]
    fn commit_diff_handles_binary_files_with_sizes() {
        let t = TestRepo::new();
        t.write("image.bin", b"\x00\x01\x02\xff");
        t.commit("base");
        t.write("image.bin", b"\x00\x01\x02\xff\x10\x20\x30");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "binary edit"]);
        let hash = t.git(&["rev-parse", "HEAD"]);

        let diff = t.repo.commit_diff(&hash).expect("commit_diff");
        assert_eq!(diff.len(), 1);
        assert!(diff[0].is_binary);
        assert_eq!(diff[0].old_size, Some(4));
        assert_eq!(diff[0].new_size, Some(7));
        assert!(diff[0]
            .notice
            .as_deref()
            .is_some_and(|n| n.contains("Binary file changed (4 → 7 bytes)")));
        assert!(diff[0].hunks.is_empty());
    }

    #[test]
    fn commit_diff_truncates_large_diffs() {
        let t = TestRepo::new();
        let original: String = (0..6000).map(|i| format!("line {}\n", i)).collect();
        t.write("large.txt", original.as_bytes());
        t.commit("base");

        let changed: String = (0..6000).map(|i| format!("changed line {}\n", i)).collect();
        t.write("large.txt", changed.as_bytes());
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "large change"]);
        let hash = t.git(&["rev-parse", "HEAD"]);

        let diff = t.repo.commit_diff(&hash).expect("commit_diff");
        assert_eq!(diff.len(), 1);
        assert!(diff[0].truncated);
        assert_eq!(diff[0].total_lines, 12000);
        let kept: usize = diff[0].hunks.iter().map(|h| h.lines.len()).sum();
        assert_eq!(kept, MAX_DIFF_LINES);
    }

    #[test]
    fn commit_diff_notices_mode_only_changes() {
        let t = TestRepo::new();
        t.write("script.sh", b"#!/bin/sh\necho hi\n");
        t.commit("base");
        t.git(&["update-index", "--chmod=+x", "script.sh"]);
        t.git(&["commit", "-q", "-m", "make executable"]);
        let hash = t.git(&["rev-parse", "HEAD"]);

        let diff = t.repo.commit_diff(&hash).expect("commit_diff");
        assert_eq!(diff.len(), 1);
        assert_eq!(diff[0].notice.as_deref(), Some("File mode changed"));
    }

    #[test]
    fn diff_between_merges_use_first_parent() {
        let t = TestRepo::new();
        t.write("file.txt", b"base\n");
        t.commit("base");
        let first_branch = t.default_branch();
        t.git(&["checkout", "-q", "-b", "side"]);
        t.write("side.txt", b"side\n");
        t.commit("side work");
        t.git(&["checkout", "-q", &first_branch]);
        t.write("main.txt", b"main\n");
        t.commit("main work");
        t.git(&["merge", "-q", "--no-ff", "side", "-m", "merge side"]);
        let hash = t.git(&["rev-parse", "HEAD"]);

        let diff = t.repo.commit_diff(&hash).expect("commit_diff");
        // Diffed against the first parent: only the side branch's file appears.
        assert_eq!(diff.len(), 1);
        assert_eq!(diff[0].path, "side.txt");
    }

    #[test]
    fn parse_unified_diff_handles_paths_with_spaces() {
        let t = TestRepo::new();
        t.write("with space.txt", b"hello\n");
        t.commit("base");
        t.write("with space.txt", b"hello world\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "edit"]);
        let hash = t.git(&["rev-parse", "HEAD"]);

        let diff = t.repo.commit_diff(&hash).expect("commit_diff");
        assert_eq!(diff.len(), 1);
        assert_eq!(diff[0].path, "with space.txt");
        assert_eq!(diff[0].hunks[0].lines.len(), 2);
    }

    #[test]
    fn parse_unified_diff_from_raw_text() {
        let t = TestRepo::new();
        // `concat!` keeps the leading space on context lines intact; a `\`
        // line continuation would strip it and turn `ctx` into a non-diff line.
        let text = concat!(
            "diff --git a/f.txt b/f.txt\n",
            "index 1111111..2222222 100644\n",
            "--- a/f.txt\n",
            "+++ b/f.txt\n",
            "@@ -2,2 +2,3 @@ heading\n",
            " ctx\n",
            "-old\n",
            "+new\n",
            "+extra\n",
        );
        let files = parse_unified_diff(&t.repo, text).expect("parse");
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, "f.txt");
        assert_eq!(files[0].hunks[0].header, "@@ -2,2 +2,3 @@ heading");
        assert_eq!(files[0].hunks[0].lines.len(), 4);
        assert_eq!(files[0].hunks[0].lines[1].content, "old");
    }

    #[test]
    fn path_helpers_decode_quotes() {
        assert_eq!(unquote_path("\"a/my\\tfile\""), "a/my\tfile");
        assert_eq!(
            path_from_marker("b/my file.txt\t", "b/"),
            Some("my file.txt".into())
        );
        assert_eq!(path_from_marker("/dev/null", "a/"), None);
        assert_eq!(parse_percent("95%"), Some(95));
    }
}
