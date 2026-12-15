//! Creating commits (GIT-22) and amending HEAD (GIT-71).

use crate::error::{GitError, GitErrorKind, Result};
use crate::model::{CommitOptions, CommitSummary};
use crate::util::run_git;
use crate::GitRepo;

impl GitRepo {
    /// Validate the composer input, create a commit (honouring Git hooks) and
    /// return the freshly created commit as seen from `HEAD`. With
    /// `opts.amend` set, rewrite `HEAD` instead: staged changes are folded into
    /// it, and a message-only amend needs no staged files at all (GIT-71).
    pub fn commit(&self, opts: &CommitOptions) -> Result<CommitSummary> {
        let summary = opts.summary.trim();
        if summary.is_empty() {
            return Err(GitError::new(
                GitErrorKind::Other,
                "Enter a short commit summary before committing.",
            ));
        }

        if self.author_identity()?.is_none() {
            return Err(GitError::new(
                GitErrorKind::MissingIdentity,
                "Configure a Git name and email before committing. Open the Git settings and set user.name and user.email.",
            ));
        }

        if opts.amend && self.head_info()?.unborn {
            return Err(GitError::new(
                GitErrorKind::Other,
                "Cannot amend when there are no commits yet.",
            ));
        }

        let status = self.worktree_status()?;
        // Conflicted entries are pushed into `staged`, so check them before
        // treating the staged bucket as committable changes.
        if status.has_conflicts {
            return Err(GitError::new(
                GitErrorKind::Conflict,
                "Resolve the merge conflicts before committing. Stage the resolved files first.",
            ));
        }
        // A message-only amend is a valid `git commit --amend` invocation; the
        // staged-changes requirement applies only to brand new commits.
        if !opts.amend && status.staged.is_empty() {
            return Err(GitError::new(
                GitErrorKind::NothingToCommit,
                "There are no staged changes to commit. Stage at least one file first.",
            ));
        }

        let mut args: Vec<&str> = vec!["commit"];
        if opts.amend {
            args.push("--amend");
        }
        args.push("-m");
        args.push(summary);
        let description = opts.description.trim();
        if !description.is_empty() {
            args.push("-m");
            args.push(description);
        }
        // Deliberately no --no-verify: user hooks must keep running.
        run_git(self.root(), &args)?;

        match self.commit_detail("HEAD")? {
            Some(commit) => Ok(commit),
            None => Err(GitError::new(
                GitErrorKind::GitCommand,
                "The commit was created but could not be read back. Refresh and try again.",
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::model::CommitOptions;
    use crate::GitRepo;

    static NEXT: AtomicUsize = AtomicUsize::new(0);

    struct TestRepo {
        dir: PathBuf,
        repo: GitRepo,
        /// Empty config file outside the work tree; suppresses global/system
        /// Git config in every helper command.
        config_file: PathBuf,
    }

    impl TestRepo {
        fn new() -> Self {
            let unique = format!(
                "gitcore-commit-{}-{}-{}",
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

        fn default_branch(&self) -> String {
            self.git(&["symbolic-ref", "--short", "HEAD"])
        }

        fn options(summary: &str, description: &str) -> CommitOptions {
            CommitOptions {
                summary: summary.to_string(),
                description: description.to_string(),
                amend: false,
            }
        }

        fn amend_options(summary: &str, description: &str) -> CommitOptions {
            CommitOptions {
                amend: true,
                ..Self::options(summary, description)
            }
        }
    }

    impl Drop for TestRepo {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
            let _ = fs::remove_file(&self.config_file);
        }
    }

    #[test]
    fn commit_with_body_returns_commit_detail() {
        let t = TestRepo::new();
        t.write("file.txt", b"content\n");
        t.repo.stage_all().expect("stage");

        let commit = t
            .repo
            .commit(&TestRepo::options(
                "Add file",
                "Detailed explanation\nSecond paragraph",
            ))
            .expect("commit");

        assert_eq!(commit.subject, "Add file");
        assert_eq!(commit.author_name, "Test User");
        assert_eq!(commit.author_email, "test@example.com");
        assert!(commit.parents.is_empty(), "root commit has no parents");
        assert!(commit.has_body);
        assert!(commit
            .body
            .as_deref()
            .is_some_and(|body| body.contains("Detailed explanation")));
        assert_eq!(t.git(&["rev-parse", "HEAD"]), commit.hash);
    }

    #[test]
    fn commit_supports_follow_up_commits() {
        let t = TestRepo::new();
        t.write("a.txt", b"a\n");
        t.repo.stage_all().expect("stage");
        let first = t
            .repo
            .commit(&TestRepo::options("first", ""))
            .expect("first");

        t.write("b.txt", b"b\n");
        t.repo.stage_all().expect("stage");
        let second = t
            .repo
            .commit(&TestRepo::options("second", ""))
            .expect("second");

        assert_eq!(second.parents, vec![first.hash.clone()]);
        assert_ne!(first.hash, second.hash);
    }

    #[test]
    fn commit_rejects_blank_summary() {
        let t = TestRepo::new();
        t.write("file.txt", b"content\n");
        t.repo.stage_all().expect("stage");

        let err = t
            .repo
            .commit(&TestRepo::options("   \n  ", ""))
            .expect_err("blank summary must fail");
        assert_ne!(err.kind, GitErrorKind::MissingIdentity);
        assert!(err.message.to_lowercase().contains("summary"));
        assert!(t.git(&["status", "--porcelain=v1"]).contains("A  file.txt"));
    }

    #[test]
    fn commit_requires_configured_identity() {
        let t = TestRepo::new();
        // Production `author_identity()` goes through `run_git`, which inherits
        // the test process environment. Empty *local* values override any
        // machine-global identity regardless of the helper's env overrides.
        t.git(&["config", "--local", "user.name", ""]);
        t.git(&["config", "--local", "user.email", ""]);
        assert_eq!(t.repo.author_identity().expect("identity check"), None);
        t.write("file.txt", b"content\n");
        t.repo.stage_all().expect("stage");

        let err = t
            .repo
            .commit(&TestRepo::options("message", ""))
            .expect_err("missing identity must fail");
        assert_eq!(err.kind, GitErrorKind::MissingIdentity);
        assert!(t.git(&["status", "--porcelain=v1"]).contains("A  file.txt"));
    }

    #[test]
    fn commit_requires_staged_changes() {
        let t = TestRepo::new();
        t.write("file.txt", b"base\n");
        t.repo.stage_all().expect("stage");
        t.repo.commit(&TestRepo::options("base", "")).expect("base");

        t.write("file.txt", b"unstaged edit\n");
        let err = t
            .repo
            .commit(&TestRepo::options("message", ""))
            .expect_err("unstaged-only must fail");
        assert_eq!(err.kind, GitErrorKind::NothingToCommit);
    }

    #[test]
    fn commit_honours_pre_commit_hooks() {
        let t = TestRepo::new();
        let hooks = t.dir.join(".git").join("hooks");
        fs::create_dir_all(&hooks).expect("hooks dir");
        let hook = hooks.join("pre-commit");
        fs::write(&hook, b"#!/bin/sh\necho hook blocked >&2\nexit 1\n").expect("write hook");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&hook, fs::Permissions::from_mode(0o755)).expect("chmod hook");
        }

        t.write("file.txt", b"content\n");
        t.repo.stage_all().expect("stage");
        let err = t
            .repo
            .commit(&TestRepo::options("message", ""))
            .expect_err("hook must block the commit");
        assert_eq!(err.kind, GitErrorKind::GitCommand);
        assert_eq!(t.repo.worktree_status().expect("status").staged.len(), 1);
    }

    #[test]
    fn commit_can_start_from_unborn_head() {
        let t = TestRepo::new();
        assert!(t.repo.head_info().expect("head").unborn);
        t.write("first.txt", b"first\n");
        t.repo.stage_all().expect("stage");

        let commit = t
            .repo
            .commit(&TestRepo::options("initial commit", ""))
            .expect("root commit");
        assert!(!t.repo.head_info().expect("head").unborn);
        assert_eq!(commit.parents.len(), 0);
        assert_eq!(commit.subject, "initial commit");
    }

    #[test]
    fn commit_rejects_conflicted_index_before_creating_a_commit() {
        let t = TestRepo::new();
        t.write("file.txt", b"base\n");
        t.repo.stage_all().expect("stage");
        t.repo.commit(&TestRepo::options("base", "")).expect("base");

        let original = t.default_branch();
        t.git(&["checkout", "-q", "-b", "other"]);
        t.write("file.txt", b"other branch\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "other"]);
        t.git(&["checkout", "-q", &original]);
        t.write("file.txt", b"original branch\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "original"]);

        let merge = Command::new("git")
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
        assert!(!merge.status.success(), "merge should conflict");
        assert!(t.repo.worktree_status().expect("status").has_conflicts);

        let err = t
            .repo
            .commit(&TestRepo::options("resolve", ""))
            .expect_err("conflicts must block the commit");
        assert_eq!(err.kind, GitErrorKind::Conflict);
        assert_eq!(t.git(&["log", "-1", "--format=%s"]), "original");
    }

    #[test]
    fn amend_rewrites_message_without_staged_changes() {
        let t = TestRepo::new();
        t.write("file.txt", b"content\n");
        t.repo.stage_all().expect("stage");
        let original = t
            .repo
            .commit(&TestRepo::options("Original", "Old body"))
            .expect("original");
        let original_tree = t.git(&["rev-parse", "HEAD^{tree}"]);
        assert!(t.repo.worktree_status().expect("status").staged.is_empty());

        let amended = t
            .repo
            .commit(&TestRepo::amend_options("Fixed summary", "New body"))
            .expect("message-only amend");

        assert_eq!(amended.subject, "Fixed summary");
        assert!(amended
            .body
            .as_deref()
            .is_some_and(|body| body.contains("New body")));
        assert_ne!(amended.hash, original.hash);
        assert_eq!(amended.parents, original.parents);
        // The tree is untouched: only the commit object was rewritten.
        assert_eq!(t.git(&["rev-parse", "HEAD^{tree}"]), original_tree);
        assert_eq!(t.git(&["rev-parse", "HEAD"]), amended.hash);
    }

    #[test]
    fn amend_includes_staged_changes() {
        let t = TestRepo::new();
        t.write("a.txt", b"a\n");
        t.repo.stage_all().expect("stage");
        let original = t
            .repo
            .commit(&TestRepo::options("base", ""))
            .expect("base");

        t.write("b.txt", b"b\n");
        t.repo.stage_all().expect("stage b");
        let amended = t
            .repo
            .commit(&TestRepo::amend_options("base with b", ""))
            .expect("staged amend");

        assert_eq!(amended.subject, "base with b");
        assert_eq!(amended.parents, original.parents);
        assert_ne!(amended.hash, original.hash);
        let files = t.git(&["ls-tree", "--name-only", "HEAD"]);
        assert!(files.contains("a.txt"), "original file missing: {files}");
        assert!(files.contains("b.txt"), "staged file missing: {files}");
        assert!(t.repo.worktree_status().expect("status").staged.is_empty());
    }

    #[test]
    fn amend_rejects_unborn_head() {
        let t = TestRepo::new();
        assert!(t.repo.head_info().expect("head").unborn);
        t.write("file.txt", b"content\n");
        t.repo.stage_all().expect("stage");

        let err = t
            .repo
            .commit(&TestRepo::amend_options("nope", ""))
            .expect_err("amend must fail on an unborn HEAD");
        assert_eq!(err.kind, GitErrorKind::Other);
        assert!(err.message.to_lowercase().contains("no commits yet"));
        assert!(t.repo.head_info().expect("head").unborn);
        assert!(t.git(&["status", "--porcelain=v1"]).contains("A  file.txt"));

        // Message-only amends must be rejected just as clearly.
        t.repo.unstage_all().expect("unstage");
        let err = t
            .repo
            .commit(&TestRepo::amend_options("nope", ""))
            .expect_err("message-only amend must fail on an unborn HEAD");
        assert_eq!(err.kind, GitErrorKind::Other);
        assert!(t.repo.head_info().expect("head").unborn);
    }

    #[test]
    fn amend_keeps_identity_and_conflict_guards() {
        let t = TestRepo::new();
        t.git(&["config", "--local", "user.name", ""]);
        t.git(&["config", "--local", "user.email", ""]);
        t.write("file.txt", b"base\n");
        t.repo.stage_all().expect("stage");
        // Seed HEAD with the helper (env identity), then clear local identity.
        t.git(&["commit", "-q", "-m", "base"]);
        assert_eq!(t.repo.author_identity().expect("identity check"), None);
        let err = t
            .repo
            .commit(&TestRepo::amend_options("message", ""))
            .expect_err("missing identity must block an amend");
        assert_eq!(err.kind, GitErrorKind::MissingIdentity);
        t.git(&["config", "--local", "user.name", "Test User"]);
        t.git(&["config", "--local", "user.email", "test@example.com"]);

        let branch = t.default_branch();
        t.git(&["checkout", "-q", "-b", "other"]);
        t.write("file.txt", b"other branch\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "other"]);
        t.git(&["checkout", "-q", &branch]);
        t.write("file.txt", b"original branch\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "original"]);
        let original = t.git(&["rev-parse", "HEAD"]);
        let merge = Command::new("git")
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
        assert!(!merge.status.success(), "merge should conflict");
        assert!(t.repo.worktree_status().expect("status").has_conflicts);
        let err = t
            .repo
            .commit(&TestRepo::amend_options("resolve", ""))
            .expect_err("conflicts must block an amend");
        assert_eq!(err.kind, GitErrorKind::Conflict);
        assert_eq!(t.git(&["rev-parse", "HEAD"]), original);
    }
}
