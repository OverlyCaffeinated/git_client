//! Index staging and working-tree diffs (GIT-21).

use std::fs;
use std::io::{BufRead, BufReader, Seek, SeekFrom};

use crate::diff::{parse_unified_diff, MAX_DIFF_LINES};
use crate::error::Result;
use crate::model::{DiffHunk, DiffLine, FileDiff, FileStatus, LineOrigin};
use crate::util::run_git;
use crate::GitRepo;

/// Only the first 8 KiB of an untracked file are examined for NUL bytes.
const BINARY_SNIFF_BYTES: usize = 8192;
/// Retained preview lines are bounded so one enormous line cannot inflate the
/// model. The remainder of the line is still streamed, never materialised.
const MAX_PREVIEW_LINE_BYTES: usize = 1024;

impl GitRepo {
    /// Stage exactly the given paths. `--literal-pathspecs` stops Git from
    /// interpreting `[id]`, `*`, `?` or a leading `:` as pathspec magic;
    /// `--` also keeps names beginning with a dash from becoming options.
    pub fn stage_files(&self, paths: &[String]) -> Result<()> {
        if paths.is_empty() {
            return Ok(());
        }
        let mut args: Vec<&str> = vec!["--literal-pathspecs", "add", "--"];
        args.extend(paths.iter().map(String::as_str));
        run_git(self.root(), args)?;
        Ok(())
    }

    /// Remove the given paths from the index, leaving the work tree untouched.
    pub fn unstage_files(&self, paths: &[String]) -> Result<()> {
        if paths.is_empty() {
            return Ok(());
        }
        if self.head_is_unborn() {
            // `git restore --staged` needs HEAD; an unborn repository has no
            // tree to restore from, so drop the index entries directly.
            let mut args: Vec<&str> =
                vec!["--literal-pathspecs", "rm", "--cached", "-r", "--"];
            args.extend(paths.iter().map(String::as_str));
            run_git(self.root(), args)?;
        } else {
            let mut args: Vec<&str> = vec!["--literal-pathspecs", "restore", "--staged", "--"];
            args.extend(paths.iter().map(String::as_str));
            run_git(self.root(), args)?;
        }
        Ok(())
    }

    /// Stage every change, including deletions and new files.
    pub fn stage_all(&self) -> Result<()> {
        run_git(self.root(), ["add", "-A"])?;
        Ok(())
    }

    /// Unstage every change without modifying working-tree files.
    pub fn unstage_all(&self) -> Result<()> {
        if self.head_is_unborn() {
            // With an empty index `--ignore-unmatch` makes `git rm` a no-op
            // instead of failing with "pathspec '.' did not match any files".
            run_git(
                self.root(),
                [
                    "--literal-pathspecs",
                    "rm",
                    "--cached",
                    "-r",
                    "--ignore-unmatch",
                    "--",
                    ".",
                ],
            )?;
        } else {
            run_git(
                self.root(),
                ["--literal-pathspecs", "restore", "--staged", "--", "."],
            )?;
        }
        Ok(())
    }

    /// Diff for the staging panel: `HEAD -> index` when `staged`, otherwise
    /// `index -> work tree`. Untracked files get a synthetic content preview
    /// because Git does not include them in a normal `git diff`.
    pub fn working_diff(&self, staged: bool) -> Result<Vec<FileDiff>> {
        let mut args: Vec<&str> = vec![
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--find-renames",
            "--full-index",
        ];
        if staged {
            args.push("--cached");
        }
        let output = run_git(self.root(), args)?;
        let text = String::from_utf8_lossy(&output.stdout);
        let mut files = parse_unified_diff(self, &text)?;
        if !staged {
            files.extend(self.untracked_previews()?);
        }
        files.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(files)
    }

    fn head_is_unborn(&self) -> bool {
        self.head_info().map(|head| head.unborn).unwrap_or(false)
    }

    fn untracked_previews(&self) -> Result<Vec<FileDiff>> {
        let output = run_git(
            self.root(),
            ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
        )?;
        let mut previews = Vec::new();
        for record in output.stdout.split(|&byte| byte == 0) {
            if record.len() < 4 || record[0] != b'?' || record[1] != b'?' || record[2] != b' ' {
                continue;
            }
            let path = String::from_utf8_lossy(&record[3..]).into_owned();
            if let Some(preview) = self.preview_untracked(&path) {
                previews.push(preview);
            }
        }
        previews.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(previews)
    }

    fn preview_untracked(&self, path: &str) -> Option<FileDiff> {
        let full = self.root().join(path);
        // Never follow the link: showing its destination as content would
        // leak files outside the work tree, and broken links would vanish.
        let meta = fs::symlink_metadata(&full).ok()?;

        if meta.file_type().is_symlink() {
            let target = fs::read_link(&full).ok()?;
            return Some(FileDiff {
                path: path.to_string(),
                old_path: None,
                status: FileStatus::Untracked,
                is_binary: false,
                old_size: None,
                new_size: None,
                hunks: Vec::new(),
                truncated: false,
                total_lines: 0,
                notice: Some(format!("Untracked symlink → {}", target.to_string_lossy())),
            });
        }

        // FIFOs, sockets, devices and directories are skipped rather than
        // opened: reading a FIFO without a writer would block forever.
        if !meta.file_type().is_file() {
            return None;
        }

        let size = meta.len();
        let file = fs::File::open(&full).ok()?;
        let mut reader = BufReader::new(file);
        if sniff_binary(&mut reader).ok()? {
            return Some(FileDiff {
                path: path.to_string(),
                old_path: None,
                status: FileStatus::Untracked,
                is_binary: true,
                old_size: None,
                new_size: Some(size),
                hunks: Vec::new(),
                truncated: false,
                total_lines: 0,
                notice: Some(format!("Untracked binary file ({} bytes)", size)),
            });
        }

        let (total_lines, preview) = stream_preview_lines(&mut reader).ok()?;
        let kept = preview.len();
        let lines: Vec<DiffLine> = preview
            .into_iter()
            .enumerate()
            .map(|(i, content)| DiffLine {
                origin: LineOrigin::Addition,
                old_number: None,
                new_number: Some(i + 1),
                content,
            })
            .collect();
        let hunk = DiffHunk {
            header: "Untracked file — content preview".to_string(),
            old_start: 0,
            old_lines: 0,
            new_start: 1,
            new_lines: kept,
            lines,
        };
        Some(FileDiff {
            path: path.to_string(),
            old_path: None,
            status: FileStatus::Untracked,
            is_binary: false,
            old_size: None,
            new_size: Some(size),
            hunks: vec![hunk],
            truncated: total_lines > MAX_DIFF_LINES,
            total_lines,
            notice: None,
        })
    }
}

/// Look for a NUL byte in the first `BINARY_SNIFF_BYTES` only, then rewind so
/// the same reader can be streamed for the text preview. No whole-file read.
fn sniff_binary<R: BufRead + Seek>(reader: &mut R) -> std::io::Result<bool> {
    let mut head = vec![0u8; BINARY_SNIFF_BYTES];
    let mut filled = 0;
    while filled < head.len() {
        let read = reader.read(&mut head[filled..])?;
        if read == 0 {
            break;
        }
        filled += read;
    }
    reader.seek(SeekFrom::Start(0))?;
    Ok(head[..filled].contains(&0))
}

/// Count every line of a (text) file but retain at most `MAX_DIFF_LINES`
/// lines of at most `MAX_PREVIEW_LINE_BYTES` bytes each. The reader is
/// consumed incrementally, so peak memory is independent of file size.
fn stream_preview_lines<R: BufRead>(reader: &mut R) -> std::io::Result<(usize, Vec<String>)> {
    let mut total_lines = 0;
    let mut kept: Vec<String> = Vec::new();
    let mut current: Vec<u8> = Vec::new();
    let mut has_content = false;

    loop {
        let chunk = reader.fill_buf()?;
        if chunk.is_empty() {
            if has_content {
                total_lines += 1;
                if kept.len() < MAX_DIFF_LINES {
                    kept.push(preview_line(&current));
                }
            }
            break;
        }

        let mut consumed = 0;
        for &byte in chunk {
            consumed += 1;
            if byte == b'\n' {
                total_lines += 1;
                if kept.len() < MAX_DIFF_LINES {
                    kept.push(preview_line(&current));
                }
                current.clear();
                has_content = false;
            } else {
                has_content = true;
                if kept.len() < MAX_DIFF_LINES && current.len() < MAX_PREVIEW_LINE_BYTES {
                    current.push(byte);
                }
            }
        }
        reader.consume(consumed);
    }
    Ok((total_lines, kept))
}

/// Match `str::lines()`: drop a CR before LF and replace invalid UTF-8.
fn preview_line(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes.strip_suffix(b"\r").unwrap_or(bytes)).into_owned()
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::GitRepo;

    static NEXT: AtomicUsize = AtomicUsize::new(0);

    struct TestRepo {
        dir: PathBuf,
        repo: GitRepo,
        /// Empty config file outside the work tree; keeps tests independent of
        /// global/system Git configuration.
        config_file: PathBuf,
    }

    impl TestRepo {
        fn new() -> Self {
            let unique = format!(
                "gitcore-staging-{}-{}-{}",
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

        fn write(&self, rel: &str, content: &[u8]) {
            let target = self.dir.join(rel);
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).expect("create parent");
            }
            fs::write(target, content).expect("write");
        }
    }

    impl Drop for TestRepo {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
            let _ = fs::remove_file(&self.config_file);
        }
    }

    fn paths(values: &[&str]) -> Vec<String> {
        values.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn stage_and_unstage_selected_files() {
        let t = TestRepo::new();
        t.write("a.txt", b"a\n");
        t.write("b.txt", b"b\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        t.write("a.txt", b"a changed\n");
        t.write("b.txt", b"b changed\n");
        t.repo.stage_files(&paths(&["a.txt"])).expect("stage");

        let status = t.repo.worktree_status().expect("status");
        assert_eq!(status.staged.len(), 1);
        assert_eq!(status.staged[0].path, "a.txt");
        assert_eq!(status.unstaged.len(), 1);
        assert_eq!(status.unstaged[0].path, "b.txt");

        t.repo.unstage_files(&paths(&["a.txt"])).expect("unstage");
        let status = t.repo.worktree_status().expect("status");
        assert!(status.staged.is_empty());
        assert_eq!(status.unstaged.len(), 2);
    }

    #[test]
    fn empty_path_lists_are_noops() {
        let t = TestRepo::new();
        t.repo.stage_files(&[]).expect("stage empty");
        t.repo.unstage_files(&[]).expect("unstage empty");
        // Also works before the first commit.
        assert!(t.repo.head_info().expect("head").unborn);
    }

    #[test]
    fn stage_all_and_unstage_all_including_unborn() {
        let t = TestRepo::new();
        t.write("tracked.txt", b"one\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        t.write("tracked.txt", b"two\n");
        t.write("new.txt", b"new\n");
        t.write("untracked.txt", b"raw\n");
        t.repo.stage_all().expect("stage all");
        // The tracked modification plus both new files are staged.
        assert_eq!(t.repo.worktree_status().expect("status").staged.len(), 3);

        t.repo.unstage_all().expect("unstage all");
        let status = t.repo.worktree_status().expect("status");
        assert!(status.staged.is_empty());
        assert_eq!(status.untracked.len(), 2);

        // Unborn HEAD: restore cannot resolve HEAD, so the fallback must work.
        let u = TestRepo::new();
        u.write("fresh.txt", b"fresh\n");
        u.repo.stage_all().expect("stage all on unborn");
        assert_eq!(u.repo.worktree_status().expect("status").staged.len(), 1);
        u.repo.unstage_all().expect("unstage all on unborn");
        let status = u.repo.worktree_status().expect("status");
        assert!(status.staged.is_empty());
        assert_eq!(status.untracked.len(), 1);
    }

    #[test]
    fn working_diff_distinguishes_staged_from_unstaged() {
        let t = TestRepo::new();
        t.write("file.txt", b"base\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        t.write("file.txt", b"staged version\n");
        t.repo.stage_files(&paths(&["file.txt"])).expect("stage");
        t.write("file.txt", b"working version\n");

        let staged = t.repo.working_diff(true).expect("staged diff");
        assert_eq!(staged.len(), 1);
        assert_eq!(staged[0].path, "file.txt");
        let staged_text: String = staged[0]
            .hunks
            .iter()
            .flat_map(|h| h.lines.iter())
            .map(|l| format!("{}", l.content))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(staged_text.contains("staged version"));
        assert!(!staged_text.contains("working version"));

        let unstaged = t.repo.working_diff(false).expect("unstaged diff");
        assert_eq!(unstaged.len(), 1);
        assert_eq!(unstaged[0].path, "file.txt");
        let unstaged_text: String = unstaged[0]
            .hunks
            .iter()
            .flat_map(|h| h.lines.iter())
            .map(|l| l.content.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(unstaged_text.contains("working version"));
        assert!(unstaged_text.contains("staged version"));
    }

    #[test]
    fn working_diff_previews_untracked_text_and_skips_binary() {
        let t = TestRepo::new();
        t.write("note.txt", b"first\nsecond\nthird\n");
        t.write("picture.bin", b"\x00\x01\x02\xff\xfe");

        let diff = t.repo.working_diff(false).expect("working diff");
        assert_eq!(diff.len(), 2);

        let note = diff.iter().find(|f| f.path == "note.txt").expect("note");
        assert_eq!(note.status, FileStatus::Untracked);
        assert_eq!(note.hunks.len(), 1);
        assert_eq!(note.hunks[0].header, "Untracked file — content preview");
        assert_eq!(note.hunks[0].lines.len(), 3);
        assert!(note
            .hunks
            .iter()
            .flat_map(|h| &h.lines)
            .all(|l| l.origin == LineOrigin::Addition && l.new_number.is_some()));

        let binary = diff
            .iter()
            .find(|f| f.path == "picture.bin")
            .expect("binary");
        assert!(binary.is_binary);
        assert!(binary.hunks.is_empty());
        assert_eq!(binary.new_size, Some(5));
    }

    #[test]
    fn working_diff_truncates_large_untracked_preview() {
        let t = TestRepo::new();
        let content: String = (0..6000).map(|i| format!("{}\n", i)).collect();
        t.write("big.txt", content.as_bytes());

        let diff = t.repo.working_diff(false).expect("working diff");
        assert_eq!(diff.len(), 1);
        assert!(diff[0].truncated);
        assert_eq!(diff[0].total_lines, 6000);
        assert_eq!(diff[0].hunks[0].lines.len(), MAX_DIFF_LINES);
        assert_eq!(diff[0].hunks[0].lines[0].new_number, Some(1));
        assert_eq!(diff[0].hunks[0].lines[4999].new_number, Some(5000));
    }

    #[test]
    fn stage_files_uses_pathspec_separator_for_odd_names() {
        let t = TestRepo::new();
        t.write("-dash.txt", b"dash\n");
        t.write("normal.txt", b"normal\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        t.write("-dash.txt", b"dash changed\n");
        t.repo.stage_files(&paths(&["./-dash.txt"])).expect("stage");
        let status = t.repo.worktree_status().expect("status");
        assert_eq!(status.staged.len(), 1);
        assert_eq!(status.staged[0].path, "-dash.txt");
    }

    #[test]
    fn literal_pathspecs_treat_glob_and_colon_names_exactly() {
        let odd = [
            "app/users/[id]/page.tsx",
            "a*b.txt",
            "q?.txt",
            ":leading.txt",
        ];
        let t = TestRepo::new();
        for path in odd {
            t.write(path, b"base\n");
        }
        t.write("plain.txt", b"base\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        for path in odd {
            t.write(path, b"changed\n");
        }
        t.write("plain.txt", b"changed\n");

        t.repo
            .stage_files(&paths(&odd))
            .expect("stage literal pathspecs");
        let status = t.repo.worktree_status().expect("status");
        let mut staged: Vec<&str> = status.staged.iter().map(|f| f.path.as_str()).collect();
        staged.sort_unstable();
        let mut expected: Vec<&str> = odd.to_vec();
        expected.sort_unstable();
        assert_eq!(staged, expected);
        assert!(status.unstaged.iter().any(|f| f.path == "plain.txt"));

        t.repo
            .unstage_files(&paths(&odd))
            .expect("unstage literal pathspecs");
        let status = t.repo.worktree_status().expect("status");
        assert!(status.staged.is_empty(), "staged: {:?}", status.staged);
        assert_eq!(status.unstaged.len(), odd.len() + 1);

        // The unborn-head fallback uses `git rm --cached` and needs the same
        // literal treatment for these names.
        let u = TestRepo::new();
        for path in odd {
            u.write(path, b"fresh\n");
        }
        u.repo
            .stage_files(&paths(&odd))
            .expect("stage literal pathspecs on unborn HEAD");
        assert_eq!(u.repo.worktree_status().expect("status").staged.len(), 4);
        u.repo
            .unstage_files(&paths(&odd))
            .expect("unstage literal pathspecs on unborn HEAD");
        let status = u.repo.worktree_status().expect("status");
        assert!(status.staged.is_empty());
        assert_eq!(status.untracked.len(), odd.len());
    }

    #[cfg(unix)]
    #[test]
    fn untracked_preview_renders_symlinks_and_skips_special_files() {
        use std::os::unix::fs::symlink;

        let t = TestRepo::new();
        t.write("target.txt", b"secret target content\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        symlink("target.txt", t.dir.join("link.txt")).expect("symlink");
        symlink("missing.txt", t.dir.join("broken.txt")).expect("broken symlink");

        let outside = std::env::temp_dir().join(format!("git35-outside-{}", std::process::id()));
        fs::write(&outside, b"outside secret content\n").expect("outside file");
        symlink(&outside, t.dir.join("outside-link.txt")).expect("outside symlink");

        let fifo = t.dir.join("pipe");
        assert!(Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .expect("mkfifo")
            .success());

        // A FIFO must not be opened at all: fs::read on it would block.
        assert!(t.repo.preview_untracked("pipe").is_none());

        let diff = t.repo.working_diff(false).expect("working diff");
        assert!(!diff.iter().any(|f| f.path == "pipe"));

        let link = diff
            .iter()
            .find(|f| f.path == "link.txt")
            .expect("symlink preview");
        assert_eq!(link.status, FileStatus::Untracked);
        assert!(link.hunks.is_empty());
        assert_eq!(
            link.notice.as_deref(),
            Some("Untracked symlink → target.txt")
        );

        let broken = diff
            .iter()
            .find(|f| f.path == "broken.txt")
            .expect("broken symlink preview");
        assert_eq!(
            broken.notice.as_deref(),
            Some("Untracked symlink → missing.txt")
        );

        let outside_link = diff
            .iter()
            .find(|f| f.path == "outside-link.txt")
            .expect("outside symlink preview");
        assert!(outside_link
            .notice
            .as_deref()
            .is_some_and(|n| n.contains(outside.to_string_lossy().as_ref())));

        // No preview may contain the contents of a symlink's target.
        for file in &diff {
            for hunk in &file.hunks {
                for line in &hunk.lines {
                    assert!(!line.content.contains("secret target content"));
                    assert!(!line.content.contains("outside secret content"));
                }
            }
        }
        let _ = fs::remove_file(&outside);
    }

    #[test]
    fn unstage_all_is_noop_on_empty_unborn_head() {
        let t = TestRepo::new();
        assert!(t.repo.head_info().expect("head").unborn);
        t.repo.unstage_all().expect("empty unborn unstage");
        assert!(t.repo.worktree_status().expect("status").staged.is_empty());

        // Still works when the first commit exists but nothing is staged.
        t.write("file.txt", b"one\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);
        t.repo.unstage_all().expect("nothing staged");
        assert!(t.repo.worktree_status().expect("status").staged.is_empty());
    }

    #[test]
    fn untracked_preview_sniffs_only_first_8kib_and_bounds_line_length() {
        let t = TestRepo::new();
        // A NUL past the 8 KiB sniff window must not mark the file as binary.
        let mut content = vec![b'a'; 9000];
        content.extend_from_slice(b"\x00\n");
        t.write("late-nul.txt", &content);
        // A single enormous line must not be materialised in the model.
        t.write("long-line.txt", &[vec![b'x'; 200_000], vec![b'\n']].concat());

        let diff = t.repo.working_diff(false).expect("working diff");
        assert_eq!(diff.len(), 2);
        let late = diff.iter().find(|f| f.path == "late-nul.txt").expect("late");
        assert!(!late.is_binary);
        assert_eq!(late.hunks[0].lines.len(), 1);
        assert_eq!(late.hunks[0].lines[0].content.len(), MAX_PREVIEW_LINE_BYTES);

        let long = diff
            .iter()
            .find(|f| f.path == "long-line.txt")
            .expect("long");
        assert!(!long.is_binary);
        assert_eq!(long.total_lines, 1);
        assert_eq!(long.hunks[0].lines.len(), 1);
        assert_eq!(long.hunks[0].lines[0].content.len(), MAX_PREVIEW_LINE_BYTES);
    }
}
