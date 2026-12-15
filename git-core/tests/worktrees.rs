//! End-to-end worktree discovery (GIT-68) against real `git worktree add`
//! repositories. Every directory lives under one `TempDir`, so linked worktrees
//! are cleaned up together with the main one.

mod common;

use std::fs;
use std::path::{Path, PathBuf};

use common::{commit_all, default_branch, git, set_local_identity, write_text, TempDir};
use git_core::{CreateWorktreeOptions, GitErrorKind, GitRepo, SnapshotOptions, WorktreeInfo};

fn opts(
    target: &Path,
    new_branch: Option<&str>,
    start_point: Option<&str>,
    detach: bool,
) -> CreateWorktreeOptions {
    CreateWorktreeOptions {
        target_path: target.to_string_lossy().into_owned(),
        new_branch: new_branch.map(str::to_owned),
        start_point: start_point.map(str::to_owned),
        detach,
    }
}

fn path_str(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// A main worktree with spaces in its path and a parent directory that owns
/// every linked worktree created by the tests.
struct WorktreeFixture {
    dir: TempDir,
    main: PathBuf,
    repo: GitRepo,
    branch: String,
}

impl WorktreeFixture {
    fn new(label: &str) -> Self {
        let dir = TempDir::new(label);
        let main = dir.path().join("main with spaces");
        fs::create_dir_all(&main).expect("create main worktree");
        git(&main, &["init", "-q"]);
        set_local_identity(&main);
        write_text(&main, "base.txt", "base\n");
        let branch = default_branch(&main);
        let repo = GitRepo::open(&main).expect("open main worktree");
        Self {
            dir,
            main,
            repo,
            branch,
        }
    }

    fn add_branch(&self, dir_name: &str, branch: &str) -> PathBuf {
        let path = self.dir.path().join(dir_name);
        let path_s = path.to_string_lossy().into_owned();
        git(&self.main, &["worktree", "add", "-q", "-b", branch, &path_s]);
        path
    }

    fn add_detached(&self, dir_name: &str) -> PathBuf {
        let path = self.dir.path().join(dir_name);
        let path_s = path.to_string_lossy().into_owned();
        git(&self.main, &["worktree", "add", "-q", "--detach", &path_s]);
        path
    }
}

fn find<'a>(worktrees: &'a [WorktreeInfo], name: &str) -> &'a WorktreeInfo {
    worktrees
        .iter()
        .find(|worktree| worktree.name == name)
        .unwrap_or_else(|| panic!("worktree {:?} not found in {:?}", name, worktrees))
}

fn assert_same(actual: &Path, expected: &Path) {
    assert_eq!(
        common::canonical(actual),
        common::canonical(expected),
        "{} != {}",
        actual.display(),
        expected.display()
    );
}

#[test]
fn list_worktrees_reports_main_linked_detached_and_locked() {
    let fixture = WorktreeFixture::new("worktrees-basic");
    let hash = commit_all(&fixture.main, "base");
    let linked = fixture.add_branch("linked with spaces", "feature/auth");
    let detached = fixture.add_detached("detached copy");

    let path_s = linked.to_string_lossy().into_owned();
    git(
        &fixture.main,
        &["worktree", "lock", "--reason", "keep for QA", &path_s],
    );

    let worktrees = fixture.repo.list_worktrees().expect("list worktrees");
    assert_eq!(worktrees.len(), 3);
    let main = &worktrees[0];
    assert!(main.is_main && main.is_current);
    assert_eq!(main.branch.as_deref(), Some(fixture.branch.as_str()));
    assert_eq!(main.head_hash.as_deref(), Some(hash.as_str()));
    assert!(!main.is_detached && !main.is_bare && !main.is_locked);
    assert_same(Path::new(&main.path), &fixture.main);

    let linked_info = find(&worktrees, "linked with spaces");
    assert_eq!(linked_info.branch.as_deref(), Some("feature/auth"));
    assert_eq!(linked_info.head_hash.as_deref(), Some(hash.as_str()));
    assert!(linked_info.is_locked);
    assert!(!linked_info.is_current && !linked_info.is_main);
    assert_same(Path::new(&linked_info.path), &linked);

    let detached_info = find(&worktrees, "detached copy");
    assert!(detached_info.is_detached);
    assert_eq!(detached_info.branch, None);
    assert_eq!(detached_info.head_hash.as_deref(), Some(hash.as_str()));
    assert_same(Path::new(&detached_info.path), &detached);

    // Opening a linked worktree as its own GitRepo flips only that entry's
    // `is_current`; the main worktree stays first and `is_main`.
    let linked_repo = GitRepo::open(&linked).expect("open linked worktree");
    let from_linked = linked_repo.list_worktrees().expect("list from linked");
    assert!(from_linked[0].is_main && !from_linked[0].is_current);
    assert!(find(&from_linked, "linked with spaces").is_current);
}

#[cfg(unix)]
#[test]
fn list_worktrees_matches_symlinked_and_normalized_roots() {
    use std::os::unix::fs::symlink;

    let fixture = WorktreeFixture::new("worktrees-symlink");
    commit_all(&fixture.main, "base");
    fixture.add_branch("symlinked linked", "feature/symlink");

    // A GitRepo whose path is a symlink must still identify the main worktree
    // as current: Git reports the physical path while the handle keeps ours.
    let link = fixture.dir.path().join("symlink-to-main");
    symlink(&fixture.main, &link).expect("create symlink");
    let via_symlink = GitRepo {
        path: link.clone(),
    };
    let worktrees = via_symlink.list_worktrees().expect("list via symlink");
    assert_eq!(worktrees.len(), 2);
    assert!(worktrees[0].is_main && worktrees[0].is_current);
    assert!(!find(&worktrees, "symlinked linked").is_current);

    // A trailing `/.` path is another spelling of the same root.
    let detour = fixture.main.join(".");
    let via_detour = GitRepo { path: detour };
    let worktrees = via_detour.list_worktrees().expect("list via detour");
    assert!(worktrees[0].is_current);
}

#[test]
fn list_worktrees_marks_prunable_and_unborn_head() {
    let fixture = WorktreeFixture::new("worktrees-prunable");
    let hash = commit_all(&fixture.main, "base");
    let gone = fixture.add_branch("removed directory", "feature/gone");
    fs::remove_dir_all(&gone).expect("remove linked worktree directory");

    // An orphan/unborn branch reports an all-zero HEAD OID for the main entry.
    git(&fixture.main, &["checkout", "-q", "--orphan", "fresh"]);

    let worktrees = fixture.repo.list_worktrees().expect("list worktrees");
    assert_eq!(worktrees.len(), 2);
    assert_eq!(worktrees[0].branch.as_deref(), Some("fresh"));
    assert_eq!(worktrees[0].head_hash, None, "unborn HEAD has no commit OID");
    assert!(worktrees[0].is_current && worktrees[0].is_main);

    let missing = find(&worktrees, "removed directory");
    assert!(missing.is_prunable);
    assert!(!missing.is_current);
    assert_eq!(missing.branch.as_deref(), Some("feature/gone"));
    assert_eq!(missing.head_hash.as_deref(), Some(hash.as_str()));
}

#[test]
fn list_worktrees_handles_a_bare_main_worktree_safely() {
    let dir = TempDir::new("worktrees-bare-main");
    let bare = dir.path().join("bare.git");
    let bare_s = bare.to_string_lossy().into_owned();
    git(dir.path(), &["init", "-q", "--bare", "bare.git"]);

    let clone = dir.path().join("clone");
    let clone_s = clone.to_string_lossy().into_owned();
    git(dir.path(), &["clone", "-q", &bare_s, &clone_s]);
    set_local_identity(&clone);
    write_text(&clone, "file.txt", "base\n");
    commit_all(&clone, "base");
    git(&clone, &["push", "-q", "origin", "HEAD:refs/heads/main"]);
    // A fresh bare repo's HEAD still points at the default branch name, which
    // may differ from the branch just pushed.
    git(&bare, &["symbolic-ref", "HEAD", "refs/heads/main"]);

    let linked = dir.path().join("linked from bare");
    let linked_s = linked.to_string_lossy().into_owned();
    git(&bare, &["worktree", "add", "-q", "-b", "feature", &linked_s]);

    // `GitRepo::open` requires a work tree, so construct the handle directly
    // for the bare entry — exactly the shape a stale tab path could produce.
    let repo = GitRepo { path: bare.clone() };
    let worktrees = repo.list_worktrees().expect("list from bare repo");
    assert_eq!(worktrees.len(), 2);
    assert!(worktrees[0].is_main && worktrees[0].is_current);
    assert!(worktrees[0].is_bare);
    assert_eq!(worktrees[0].head_hash, None, "bare entries have no commit");
    assert_eq!(worktrees[0].branch, None);
    assert_same(Path::new(&worktrees[0].path), &bare);

    let linked_info = find(&worktrees, "linked from bare");
    assert!(!linked_info.is_bare);
    assert_eq!(linked_info.branch.as_deref(), Some("feature"));
    assert_same(Path::new(&linked_info.path), &linked);
}

#[test]
fn snapshot_carries_camelcase_worktrees_with_and_without_status() {
    let fixture = WorktreeFixture::new("worktrees-snapshot");
    let hash = commit_all(&fixture.main, "base");
    fixture.add_branch("snapshot linked", "feature/snapshot");

    let full = fixture.repo.snapshot().expect("snapshot");
    assert_eq!(full.worktrees.len(), 2);
    assert!(full.worktrees[0].is_current);
    assert_eq!(find(&full.worktrees, "snapshot linked").branch.as_deref(), Some("feature/snapshot"));

    let status_free = fixture
        .repo
        .snapshot_with_options(&SnapshotOptions {
            include_status: Some(false),
            ..Default::default()
        })
        .expect("status-free snapshot");
    assert!(status_free.status.is_none());
    assert_eq!(status_free.worktrees.len(), 2);
    assert_eq!(status_free.worktrees[0].head_hash.as_deref(), Some(hash.as_str()));

    // The wire keys are camelCase in both hosts; check the serialized shape.
    let wire = serde_json::to_value(&status_free).expect("serialize snapshot");
    let entry = &wire["worktrees"][1];
    assert!(entry["headHash"].is_string());
    assert!(entry["isCurrent"].is_boolean());
    assert!(entry["isMain"].is_boolean());
    assert!(entry["isDetached"].is_boolean());
    assert!(entry["isBare"].is_boolean());
    assert!(entry["isLocked"].is_boolean());
    assert!(entry["isPrunable"].is_boolean());
}

/* ---------- GIT-77: worktree lifecycle ---------- */

#[test]
fn create_worktree_supports_new_branch_existing_branch_and_detached() {
    let fixture = WorktreeFixture::new("worktrees-create");
    let hash = commit_all(&fixture.main, "base");

    // New branch from an explicit start point.
    let fresh = fixture.dir.path().join("created branch");
    let created = fixture
        .repo
        .create_worktree(&opts(&fresh, Some("feature/fresh"), Some(&hash), false))
        .expect("create worktree with new branch");
    assert_same(Path::new(&created), &fresh);
    assert_eq!(common::canonical(Path::new(&created)), common::canonical(&fresh));
    assert!(fresh.join(".git").is_file());
    assert_eq!(common::read_text(&fresh, "base.txt"), "base\n");

    // Existing branch: the branch name is the start point, not a new branch.
    git(&fixture.main, &["branch", "feature/existing"]);
    let existing = fixture.dir.path().join("created existing");
    let created = fixture
        .repo
        .create_worktree(&opts(&existing, None, Some("feature/existing"), false))
        .expect("create worktree from existing branch");
    assert_same(Path::new(&created), &existing);

    // Detached HEAD with a commit start point.
    let detached = fixture.dir.path().join("created detached");
    let created = fixture
        .repo
        .create_worktree(&opts(&detached, None, Some(&hash), true))
        .expect("create detached worktree");
    assert_same(Path::new(&created), &detached);

    let worktrees = fixture.repo.list_worktrees().expect("list worktrees");
    assert_eq!(worktrees.len(), 4);
    let fresh_info = find(&worktrees, "created branch");
    assert_eq!(fresh_info.branch.as_deref(), Some("feature/fresh"));
    assert_eq!(fresh_info.head_hash.as_deref(), Some(hash.as_str()));
    let existing_info = find(&worktrees, "created existing");
    assert_eq!(existing_info.branch.as_deref(), Some("feature/existing"));
    let detached_info = find(&worktrees, "created detached");
    assert!(detached_info.is_detached);
    assert_eq!(detached_info.branch, None);
}

#[test]
fn create_worktree_rejects_unsafe_targets_and_refs() {
    let fixture = WorktreeFixture::new("worktrees-create-invalid");
    commit_all(&fixture.main, "base");

    let cases: Vec<(CreateWorktreeOptions, &str)> = vec![
        (opts(Path::new(""), Some("bad/empty"), None, false), "empty"),
        (
            opts(Path::new("-danger"), Some("bad/dash"), None, false),
            "leading dash",
        ),
    ];
    for (options, label) in cases {
        let error = fixture
            .repo
            .create_worktree(&options)
            .expect_err("invalid target must be rejected");
        assert_eq!(error.kind, GitErrorKind::InvalidPath, "case: {label}");
    }

    // A dash-prefixed *basename* inside an absolute path is safe: `--` keeps
    // Git from reading it as an option.
    let dashed = fixture.dir.path().join("-safe");
    fixture
        .repo
        .create_worktree(&opts(&dashed, Some("feature/dash"), None, false))
        .expect("absolute path with dashed basename is safe");
    assert!(dashed.join(".git").is_file());

    // A non-empty directory is never overwritten.
    let occupied = fixture.dir.path().join("occupied");
    fs::create_dir_all(&occupied).expect("create occupied dir");
    write_text(&occupied, "keep.txt", "keep\n");
    assert_eq!(
        fixture
            .repo
            .create_worktree(&opts(&occupied, Some("bad/occupied"), None, false))
            .expect_err("non-empty directory must be rejected")
            .kind,
        GitErrorKind::InvalidPath
    );

    // Invalid branch names and unresolvable start points never reach `git worktree add`.
    let target = fixture.dir.path().join("bad refs");
    assert_ne!(
        fixture
            .repo
            .create_worktree(&opts(&target, Some("bad..name"), None, false))
            .expect_err("invalid branch name")
            .kind,
        GitErrorKind::GitCommand
    );
    assert_eq!(
        fixture
            .repo
            .create_worktree(&opts(&target, None, Some("no/such/ref"), false))
            .expect_err("missing start point")
            .kind,
        GitErrorKind::BranchNotFound
    );
    // Leading dashes are rejected before they could become Git options.
    assert!(
        fixture
            .repo
            .create_worktree(&opts(&target, Some("-bad"), None, false))
            .is_err(),
        "a dashed branch name must be rejected"
    );
    assert!(
        fixture
            .repo
            .create_worktree(&opts(&target, None, Some("-danger"), true))
            .is_err(),
        "a dashed start point must be rejected"
    );
    assert!(!target.exists(), "nothing should be created on validation failure");
}

#[test]
fn remove_worktree_cleans_and_force_removes_but_rejects_unsafe_paths() {
    let fixture = WorktreeFixture::new("worktrees-remove");
    commit_all(&fixture.main, "base");

    let clean = fixture.dir.path().join("clean linked");
    fixture
        .repo
        .create_worktree(&opts(&clean, Some("feature/clean"), None, false))
        .expect("create clean worktree");
    fixture
        .repo
        .remove_worktree(&path_str(&clean), false)
        .expect("remove clean worktree");
    assert!(!clean.exists());
    assert_eq!(fixture.repo.list_worktrees().expect("list").len(), 1);

    // A dirty worktree needs --force.
    let dirty = fixture.dir.path().join("dirty linked");
    fixture
        .repo
        .create_worktree(&opts(&dirty, Some("feature/dirty"), None, false))
        .expect("create dirty worktree");
    write_text(&dirty, "scratch.txt", "uncommitted\n");
    assert!(
        fixture
            .repo
            .remove_worktree(&path_str(&dirty), false)
            .is_err(),
        "git must refuse a dirty worktree without --force"
    );
    fixture
        .repo
        .remove_worktree(&path_str(&dirty), true)
        .expect("force remove dirty worktree");
    assert!(!dirty.exists());

    // Main, unregistered and currently open worktrees are all rejected.
    assert!(
        fixture
            .repo
            .remove_worktree(&path_str(&fixture.main), true)
            .is_err(),
        "main worktree must never be removable"
    );
    let unregistered = fixture.dir.path().join("never registered");
    assert_eq!(
        fixture
            .repo
            .remove_worktree(&path_str(&unregistered), true)
            .expect_err("unregistered path")
            .kind,
        GitErrorKind::InvalidPath
    );

    let linked = fixture.dir.path().join("open elsewhere");
    fixture
        .repo
        .create_worktree(&opts(&linked, Some("feature/open"), None, false))
        .expect("create linked worktree");
    let linked_repo = GitRepo::open(&linked).expect("open linked worktree");
    assert!(
        linked_repo
            .remove_worktree(&path_str(&linked), true)
            .is_err(),
        "the current worktree cannot be removed through another handle"
    );
    // A non-current handle can still remove it.
    fixture
        .repo
        .remove_worktree(&path_str(&linked), true)
        .expect("remove from main handle");
    assert!(!linked.exists());
}

#[test]
fn lock_unlock_and_prune_worktrees_and_reject_unsafe_paths() {
    let fixture = WorktreeFixture::new("worktrees-lifecycle");
    commit_all(&fixture.main, "base");

    let linked = fixture.dir.path().join("locked linked");
    fixture
        .repo
        .create_worktree(&opts(&linked, Some("feature/locked"), None, false))
        .expect("create worktree");

    fixture
        .repo
        .lock_worktree(&path_str(&linked), Some("keep for QA"))
        .expect("lock with reason");
    let worktrees = fixture.repo.list_worktrees().expect("list after lock");
    assert!(find(&worktrees, "locked linked").is_locked);

    fixture
        .repo
        .unlock_worktree(&path_str(&linked))
        .expect("unlock");
    let worktrees = fixture.repo.list_worktrees().expect("list after unlock");
    assert!(!find(&worktrees, "locked linked").is_locked);

    // Main and unregistered paths cannot be locked or unlocked.
    assert!(
        fixture
            .repo
            .lock_worktree(&path_str(&fixture.main), Some("nope"))
            .is_err(),
        "main worktree cannot be locked"
    );
    assert!(
        fixture
            .repo
            .unlock_worktree(&path_str(&fixture.dir.path().join("unregistered")))
            .is_err(),
        "unregistered worktree cannot be unlocked"
    );

    // Removing the directory makes the entry prunable; prune clears it.
    fs::remove_dir_all(&linked).expect("delete linked directory");
    let worktrees = fixture.repo.list_worktrees().expect("list prunable");
    assert!(find(&worktrees, "locked linked").is_prunable);
    fixture.repo.prune_worktrees().expect("prune missing worktrees");
    let worktrees = fixture.repo.list_worktrees().expect("list after prune");
    assert_eq!(worktrees.len(), 1);
    assert!(worktrees[0].is_main);
}
