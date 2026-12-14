//! Working-tree status (GIT-19).

use crate::error::Result;
use crate::model::{FileChange, FileStatus, WorkingTreeStatus};
use crate::util::run_git;
use crate::GitRepo;

impl GitRepo {
    /// Standalone working-tree status for the UI's post-paint `get_status`
    /// command. Kept as a thin alias so the snapshot and RPC paths share one
    /// parser.
    pub fn get_status(&self) -> Result<WorkingTreeStatus> {
        self.worktree_status()
    }

    /// Parse `git status --porcelain=v1 -z --untracked-files=normal` into the
    /// staged / unstaged / untracked buckets shown in the UI.
    ///
    /// `normal` collapses a wholly untracked directory to a single `dir/`
    /// record instead of walking every file inside it (e.g. `node_modules`),
    /// which keeps repo open / refresh off the critical path. The UI stages
    /// such an entry as a literal pathspec and hides its "Open file" action.
    ///
    /// `-z` records are `XY path\0`; rename and copy records carry the original
    /// path as a second NUL-terminated field after the new path.
    pub fn worktree_status(&self) -> Result<WorkingTreeStatus> {
        let output = run_git(
            self.root(),
            ["status", "--porcelain=v1", "-z", "--untracked-files=normal"],
        )?;

        let records: Vec<&[u8]> = output
            .stdout
            .split(|&byte| byte == 0)
            .filter(|record| !record.is_empty())
            .collect();

        let mut result = WorkingTreeStatus::default();
        let mut index = 0;
        while index < records.len() {
            let record = records[index];
            index += 1;

            // A record is at least "XY path" (the byte at position 2 is a space).
            if record.len() < 4 || record[2] != b' ' {
                continue;
            }
            let x = record[0] as char;
            let y = record[1] as char;
            let path = String::from_utf8_lossy(&record[3..]).into_owned();

            let mut old_path = None;
            // `git status --porcelain=v1 -z` emits the original path only when
            // X (the index status) is R or C. Y never carries a second path.
            if matches!(x, 'R' | 'C') {
                if let Some(original) = records.get(index) {
                    old_path = Some(String::from_utf8_lossy(original).into_owned());
                    index += 1;
                }
            }

            let conflict = x == 'U' || y == 'U' || (x == 'A' && y == 'A') || (x == 'D' && y == 'D');
            if conflict {
                result.has_conflicts = true;
            }

            if x == '?' && y == '?' {
                result.untracked.push(FileChange {
                    path,
                    old_path: None,
                    status: FileStatus::Untracked,
                });
                continue;
            }

            if x != ' ' && x != '?' {
                result.staged.push(FileChange {
                    path: path.clone(),
                    old_path,
                    status: if conflict {
                        FileStatus::Conflict
                    } else {
                        status_from_code(x).unwrap_or(FileStatus::Modified)
                    },
                });
            }
            if y != ' ' && y != '?' {
                result.unstaged.push(FileChange {
                    path,
                    // The rename source belongs to the index (staged) entry;
                    // a later work-tree edit does not rename the file again.
                    old_path: None,
                    status: if conflict {
                        FileStatus::Conflict
                    } else {
                        status_from_code(y).unwrap_or(FileStatus::Modified)
                    },
                });
            }
        }

        // `sort_by` is stable, keeping git's order for equal paths.
        result.staged.sort_by(|a, b| a.path.cmp(&b.path));
        result.unstaged.sort_by(|a, b| a.path.cmp(&b.path));
        result.untracked.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(result)
    }
}

fn status_from_code(code: char) -> Option<FileStatus> {
    match code {
        'A' => Some(FileStatus::Added),
        'M' => Some(FileStatus::Modified),
        'D' => Some(FileStatus::Deleted),
        'R' => Some(FileStatus::Renamed),
        'C' => Some(FileStatus::Copied),
        'T' => Some(FileStatus::TypeChanged),
        'U' => Some(FileStatus::Conflict),
        _ => None,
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
        /// Empty config file outside the work tree; suppresses global/system
        /// configuration so tests do not depend on the developer's machine.
        config_file: PathBuf,
    }

    impl TestRepo {
        fn new() -> Self {
            let unique = format!(
                "gitcore-status-{}-{}-{}",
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

        fn default_branch(&self) -> String {
            self.git(&["symbolic-ref", "--short", "HEAD"])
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

    #[test]
    fn status_splits_staged_unstaged_and_untracked() {
        let t = TestRepo::new();
        t.write("base.txt", b"base\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        // A genuinely new file staged as `A`, then edited again in the work
        // tree, must appear as `A` in `staged` and `M` in `unstaged` (X/Y).
        t.write("staged.txt", b"added\n");
        t.git(&["add", "staged.txt"]);
        t.write("staged.txt", b"staged plus working edit\n");
        t.write("base.txt", b"working only\n");
        t.write("untracked.txt", b"new\n");
        t.write("nested/other.txt", b"nested\n");

        let status = t.repo.worktree_status().expect("status");
        assert!(!status.has_conflicts);

        assert_eq!(status.staged.len(), 1);
        assert_eq!(status.staged[0].path, "staged.txt");
        assert_eq!(status.staged[0].status, FileStatus::Added);

        let unstaged: Vec<_> = status.unstaged.iter().map(|c| c.path.as_str()).collect();
        assert_eq!(unstaged, vec!["base.txt", "staged.txt"]);
        assert!(status
            .unstaged
            .iter()
            .all(|c| c.status == FileStatus::Modified));

        // --untracked-files=normal collapses the wholly untracked directory to
        // one record instead of enumerating every file inside it.
        let untracked: Vec<_> = status.untracked.iter().map(|c| c.path.as_str()).collect();
        assert_eq!(untracked, vec!["nested/", "untracked.txt"]);
        assert!(status
            .untracked
            .iter()
            .all(|c| c.status == FileStatus::Untracked));
    }

    #[test]
    fn status_collapses_untracked_directories_and_get_status_matches() {
        let t = TestRepo::new();
        t.write("base.txt", b"base\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        t.write("newdir/one.txt", b"one\n");
        t.write("newdir/two.txt", b"two\n");
        t.write("loose.txt", b"loose\n");

        let status = t.repo.get_status().expect("get_status");
        let paths: Vec<_> = status.untracked.iter().map(|c| c.path.as_str()).collect();
        assert_eq!(paths, vec!["loose.txt", "newdir/"]);
        assert!(status
            .untracked
            .iter()
            .all(|c| c.status == FileStatus::Untracked));
        assert_eq!(status.untracked.len(), 2, "the directory is one entry");
        assert_eq!(status, t.repo.worktree_status().expect("worktree_status"));
    }

    #[test]
    fn status_rename_carries_old_path() {
        let t = TestRepo::new();
        t.write("before.txt", b"content\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        fs::rename(t.dir.join("before.txt"), t.dir.join("after.txt")).expect("rename");
        t.git(&["add", "-A"]);

        let status = t.repo.worktree_status().expect("status");
        assert_eq!(status.staged.len(), 1);
        assert_eq!(status.staged[0].path, "after.txt");
        assert_eq!(status.staged[0].old_path.as_deref(), Some("before.txt"));
        assert_eq!(status.staged[0].status, FileStatus::Renamed);
    }

    #[test]
    fn staged_rename_with_unstaged_edit_has_no_old_path_on_unstaged_entry() {
        let t = TestRepo::new();
        t.write("before.txt", b"content\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        // `RM`: the rename is staged, then the renamed file is edited again.
        // -z emits `RM after.txt\0before.txt\0`, so only the staged entry
        // owns the original path. The next record must still be parsed.
        fs::rename(t.dir.join("before.txt"), t.dir.join("after.txt")).expect("rename");
        t.git(&["add", "-A"]);
        t.write("after.txt", b"edited after rename\n");
        t.write("extra.txt", b"extra\n");
        t.git(&["add", "extra.txt"]);

        let status = t.repo.worktree_status().expect("status");
        assert!(!status.has_conflicts);

        assert_eq!(status.staged.len(), 2);
        let renamed = status
            .staged
            .iter()
            .find(|change| change.path == "after.txt")
            .expect("staged rename");
        assert_eq!(renamed.old_path.as_deref(), Some("before.txt"));
        assert_eq!(renamed.status, FileStatus::Renamed);
        assert!(status
            .staged
            .iter()
            .any(|change| change.path == "extra.txt" && change.old_path.is_none()));

        assert_eq!(status.unstaged.len(), 1);
        assert_eq!(status.unstaged[0].path, "after.txt");
        assert_eq!(status.unstaged[0].old_path, None);
        assert_eq!(status.unstaged[0].status, FileStatus::Modified);
    }

    #[test]
    fn status_detects_merge_conflicts() {
        let t = TestRepo::new();
        t.write("file.txt", b"base\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        let first_branch = t.default_branch();
        t.git(&["checkout", "-q", "-b", "other"]);
        t.write("file.txt", b"other branch\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "other"]);

        t.git(&["checkout", "-q", &first_branch]);
        t.write("file.txt", b"master branch\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "master"]);

        let output = Command::new("git")
            .arg("-C")
            .arg(&t.dir)
            .env("GIT_AUTHOR_NAME", "Test User")
            .env("GIT_AUTHOR_EMAIL", "test@example.com")
            .env("GIT_COMMITTER_NAME", "Test User")
            .env("GIT_COMMITTER_EMAIL", "test@example.com")
            .env("GIT_CONFIG_GLOBAL", &t.config_file)
            .env("GIT_CONFIG_SYSTEM", &t.config_file)
            .args(["merge", "other"])
            .output()
            .expect("merge");
        assert!(!output.status.success(), "merge should conflict");

        let status = t.repo.worktree_status().expect("status");
        assert!(status.has_conflicts);
        assert!(status
            .staged
            .iter()
            .chain(status.unstaged.iter())
            .any(|c| c.path == "file.txt" && c.status == FileStatus::Conflict));
    }

    #[test]
    fn status_is_empty_for_clean_repo() {
        let t = TestRepo::new();
        t.write("file.txt", b"hello\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        let status = t.repo.worktree_status().expect("status");
        assert!(!status.has_conflicts);
        assert!(status.staged.is_empty());
        assert!(status.unstaged.is_empty());
        assert!(status.untracked.is_empty());
    }

    #[test]
    fn status_code_mapping() {
        assert_eq!(status_from_code('A'), Some(FileStatus::Added));
        assert_eq!(status_from_code('M'), Some(FileStatus::Modified));
        assert_eq!(status_from_code('D'), Some(FileStatus::Deleted));
        assert_eq!(status_from_code('R'), Some(FileStatus::Renamed));
        assert_eq!(status_from_code('C'), Some(FileStatus::Copied));
        assert_eq!(status_from_code('T'), Some(FileStatus::TypeChanged));
        assert_eq!(status_from_code('U'), Some(FileStatus::Conflict));
        assert_eq!(status_from_code(' '), None);
    }
}
