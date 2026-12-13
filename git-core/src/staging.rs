//! Index staging and working-tree diffs (GIT-21).

use std::fs;

use crate::diff::{parse_unified_diff, MAX_DIFF_LINES};
use crate::error::Result;
use crate::model::{DiffHunk, DiffLine, FileDiff, FileStatus, LineOrigin};
use crate::util::run_git;
use crate::GitRepo;

impl GitRepo {
    /// Stage exactly the given paths. Paths are passed after `--` so names
    /// beginning with a dash are never mistaken for options.
    pub fn stage_files(&self, paths: &[String]) -> Result<()> {
        if paths.is_empty() {
            return Ok(());
        }
        let mut args: Vec<&str> = vec!["add", "--"];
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
            let mut args: Vec<&str> = vec!["rm", "--cached", "-r", "--"];
            args.extend(paths.iter().map(String::as_str));
            run_git(self.root(), args)?;
        } else {
            let mut args: Vec<&str> = vec!["restore", "--staged", "--"];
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
            run_git(self.root(), ["rm", "--cached", "-r", "--", "."])?;
        } else {
            run_git(self.root(), ["restore", "--staged", "--", "."])?;
        }
        Ok(())
    }

    /// Diff for the staging panel: `HEAD -> index` when `staged`, otherwise
    /// `index -> work tree`. Untracked files get a synthetic content preview
    /// because Git does not include them in a normal `git diff`.
    pub fn working_diff(&self, staged: bool) -> Result<Vec<FileDiff>> {
        let mut args: Vec<&str> = vec![
            // Keep paths and prefixes predictable regardless of the user's
            // diff.mnemonicPrefix / diff.noprefix / core.quotePath settings.
            "-c",
            "core.quotePath=false",
            "diff",
            "--no-color",
            "--no-ext-diff",
            "--find-renames",
            "--full-index",
            "--src-prefix=a/",
            "--dst-prefix=b/",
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
        let data = fs::read(self.root().join(path)).ok()?;
        let size = data.len() as u64;
        // A NUL byte in the first chunk is a reliable enough binary signal;
        // binary content is deliberately never pushed into the diff view.
        let is_binary = data.iter().take(8192).any(|&byte| byte == 0);

        if is_binary {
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

        let text = String::from_utf8_lossy(&data);
        let all: Vec<String> = text.lines().map(str::to_string).collect();
        let total_lines = all.len();
        let kept = total_lines.min(MAX_DIFF_LINES);
        let lines: Vec<DiffLine> = all
            .into_iter()
            .take(kept)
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
    fn working_diff_ignores_user_prefix_and_quoting_config() {
        let t = TestRepo::new();
        t.git(&["config", "diff.mnemonicPrefix", "true"]);
        t.git(&["config", "diff.noprefix", "true"]);
        t.git(&["config", "core.quotePath", "true"]);
        t.write("file.txt", b"base\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        t.write("file.txt", b"working\n");
        let diff = t.repo.working_diff(false).expect("working diff");
        assert_eq!(diff.len(), 1);
        assert_eq!(diff[0].path, "file.txt");
        let text: String = diff[0]
            .hunks
            .iter()
            .flat_map(|h| h.lines.iter())
            .map(|l| {
                let marker = match l.origin {
                    LineOrigin::Context => ' ',
                    LineOrigin::Deletion => '-',
                    LineOrigin::Addition => '+',
                };
                format!("{marker}{}", l.content)
            })
            .collect::<Vec<_>>()
            .join("\n");
        assert!(text.contains("+working"), "{text}");
        assert!(text.contains("-base"), "{text}");
    }
}
