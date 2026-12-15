//! End-to-end tests for the GIT-83 three-way conflict resolver.
//!
//! Every case uses a real, hermetic repository with a real merge so the index
//! stages, work-tree markers and watcher fingerprint match production exactly.

mod common;

use std::path::Path;

use common::{commit_all, git, git_allow_fail, git_text, read_text, write_text, Fixture, TempDir};
use git_core::{
    get_conflict_file as load_conflict, resolve_conflict_file as resolve,
    ConflictKind, ConflictResolution, GitErrorKind,
};

const PATH: &str = "conflict.txt";

/// A two-sided content conflict on `main` (ours) vs `feature` (theirs).
fn content_conflict(label: &str) -> Fixture {
    let t = Fixture::new(label);
    t.initial_commit();
    write_text(t.path(), PATH, "base line\n");
    commit_all(t.path(), "add conflict file");
    git(t.path(), &["checkout", "-b", "feature"]);
    write_text(t.path(), PATH, "feature line\n");
    commit_all(t.path(), "feature change");
    git(t.path(), &["checkout", t.branch.as_str()]);
    write_text(t.path(), PATH, "main line\n");
    commit_all(t.path(), "main change");
    let outcome = git_allow_fail(t.path(), &["merge", "feature"]);
    assert!(!outcome.status.success(), "expected a conflicting merge");
    assert_eq!(unmerged(t.path(), PATH), 3);
    t
}

/// Number of unmerged index records for one path (three per conflict).
fn unmerged(dir: &Path, path: &str) -> usize {
    let out = git_text(dir, &["ls-files", "--unmerged", "--", path]);
    if out.trim().is_empty() {
        0
    } else {
        out.lines().count()
    }
}

#[test]
fn get_conflict_file_reads_all_three_stages_and_the_work_tree() {
    let t = content_conflict("content-read");
    let file = t.repo.get_conflict_file(PATH).expect("read conflict");
    assert_eq!(file.path, PATH);
    assert_eq!(file.conflict_kind, ConflictKind::Content);
    assert!(!file.is_binary);
    assert!(!file.truncated);
    assert_eq!(file.base.as_deref(), Some("base line\n"));
    assert_eq!(file.ours.as_deref(), Some("main line\n"));
    assert_eq!(file.theirs.as_deref(), Some("feature line\n"));
    let working = file.working_tree.clone().expect("work-tree markers");
    assert!(working.contains("<<<<<<<"), "missing start marker: {working}");
    assert!(working.contains("======="), "missing separator: {working}");
    assert!(working.contains(">>>>>>>"), "missing end marker: {working}");
    assert_eq!(file.ours_label, t.branch);
    assert_eq!(file.theirs_label, "feature");

    // The free-function form used by both hosts behaves identically.
    let free = load_conflict(t.path(), PATH).expect("free-function read");
    assert_eq!(free, file);
}

#[test]
fn resolve_with_content_writes_and_stages_the_resolution() {
    let t = content_conflict("content-mode");
    t.repo
        .resolve_conflict_file(
            PATH,
            ConflictResolution::Content {
                content: "resolved line\n".to_string(),
            },
        )
        .expect("resolve with content");
    assert_eq!(read_text(t.path(), PATH), "resolved line\n");
    assert_eq!(git_text(t.path(), &["show", &format!(":{PATH}")]), "resolved line");
    assert_eq!(unmerged(t.path(), PATH), 0);
}

#[test]
fn resolve_with_ours_and_theirs_clears_unmerged_status() {
    {
        let t = content_conflict("ours-mode");
        t.repo
            .resolve_conflict_file(PATH, ConflictResolution::Ours)
            .expect("resolve ours");
        assert_eq!(read_text(t.path(), PATH), "main line\n");
        assert_eq!(git_text(t.path(), &["show", &format!(":{PATH}")]), "main line");
        assert_eq!(unmerged(t.path(), PATH), 0);
    }
    {
        let t = content_conflict("theirs-mode");
        t.repo
            .resolve_conflict_file(PATH, ConflictResolution::Theirs)
            .expect("resolve theirs");
        assert_eq!(read_text(t.path(), PATH), "feature line\n");
        assert_eq!(git_text(t.path(), &["show", &format!(":{PATH}")]), "feature line");
        assert_eq!(unmerged(t.path(), PATH), 0);
    }
}

#[test]
fn content_resolution_preserves_crlf_line_endings() {
    let t = content_conflict("crlf");
    let crlf_worktree = "before\r\n<<<<<<< HEAD\r\nmain line\r\n=======\r\nfeature line\r\n>>>>>>> feature\r\n";
    std::fs::write(t.path().join(PATH), crlf_worktree.as_bytes()).unwrap();
    t.repo
        .resolve_conflict_file(
            PATH,
            ConflictResolution::Content {
                content: "first\nsecond\n".to_string(),
            },
        )
        .expect("resolve crlf");
    let bytes = std::fs::read(t.path().join(PATH)).unwrap();
    assert_eq!(bytes, b"first\r\nsecond\r\n");
    assert_eq!(unmerged(t.path(), PATH), 0);
}

#[test]
fn add_add_conflict_has_no_base_and_resolves_cleanly() {
    let t = Fixture::new("add-add");
    t.initial_commit();
    git(t.path(), &["checkout", "-b", "feature"]);
    write_text(t.path(), "both.txt", "from feature\n");
    commit_all(t.path(), "feature adds file");
    git(t.path(), &["checkout", t.branch.as_str()]);
    write_text(t.path(), "both.txt", "from main\n");
    commit_all(t.path(), "main adds file");
    let _ = git_allow_fail(t.path(), &["merge", "feature"]);

    let file = t.repo.get_conflict_file("both.txt").expect("read add/add");
    assert_eq!(file.conflict_kind, ConflictKind::AddAdd);
    assert_eq!(file.base, None);
    assert_eq!(file.ours.as_deref(), Some("from main\n"));
    assert_eq!(file.theirs.as_deref(), Some("from feature\n"));

    resolve(t.path(), "both.txt", ConflictResolution::Ours).expect("resolve add/add");
    assert_eq!(read_text(t.path(), "both.txt"), "from main\n");
    assert_eq!(unmerged(t.path(), "both.txt"), 0);
}

#[test]
fn modify_delete_conflict_can_be_deleted_and_staged() {
    let t = Fixture::new("modify-delete");
    t.initial_commit();
    write_text(t.path(), "shared.txt", "original\n");
    commit_all(t.path(), "add shared file");
    git(t.path(), &["checkout", "-b", "feature"]);
    git(t.path(), &["rm", "shared.txt"]);
    commit_all(t.path(), "feature deletes file");
    git(t.path(), &["checkout", t.branch.as_str()]);
    write_text(t.path(), "shared.txt", "modified on main\n");
    commit_all(t.path(), "main modifies file");
    let _ = git_allow_fail(t.path(), &["merge", "feature"]);

    let file = t.repo.get_conflict_file("shared.txt").expect("read modify/delete");
    assert_eq!(file.conflict_kind, ConflictKind::ModifyDelete);
    assert_eq!(file.ours.as_deref(), Some("modified on main\n"));
    assert_eq!(file.theirs, None);

    t.repo
        .resolve_conflict_file("shared.txt", ConflictResolution::Delete)
        .expect("delete conflicted file");
    assert!(!t.path().join("shared.txt").exists());
    assert_eq!(unmerged(t.path(), "shared.txt"), 0);
    // The deletion itself is staged, not merely dropped from the work tree.
    assert_eq!(git_text(t.path(), &["ls-files", "--", "shared.txt"]), "");
}

#[test]
fn delete_modify_conflict_resolves_to_our_deletion() {
    let t = Fixture::new("delete-modify");
    t.initial_commit();
    write_text(t.path(), "shared.txt", "original\n");
    commit_all(t.path(), "add shared file");
    git(t.path(), &["checkout", "-b", "feature"]);
    write_text(t.path(), "shared.txt", "modified on feature\n");
    commit_all(t.path(), "feature modifies file");
    git(t.path(), &["checkout", t.branch.as_str()]);
    git(t.path(), &["rm", "shared.txt"]);
    commit_all(t.path(), "main deletes file");
    let _ = git_allow_fail(t.path(), &["merge", "feature"]);

    let file = t.repo.get_conflict_file("shared.txt").expect("read delete/modify");
    assert_eq!(file.conflict_kind, ConflictKind::DeleteModify);
    assert_eq!(file.ours, None);
    assert_eq!(file.theirs.as_deref(), Some("modified on feature\n"));

    // "Ours" means keeping our deletion, so the file is removed and staged.
    t.repo
        .resolve_conflict_file("shared.txt", ConflictResolution::Ours)
        .expect("keep our deletion");
    assert!(!t.path().join("shared.txt").exists());
    assert_eq!(unmerged(t.path(), "shared.txt"), 0);
}

#[test]
fn unsafe_paths_are_rejected_before_any_git_call() {
    let t = content_conflict("path-safety");
    for path in [
        "../outside.txt",
        "dir/../../outside.txt",
        "/etc/passwd",
        "-rf",
        "a\0b",
        ".git/config",
        "",
    ] {
        let error = t.repo.get_conflict_file(path).unwrap_err();
        assert_eq!(error.kind, GitErrorKind::InvalidPath, "path was {path:?}");
        let error = resolve(
            t.path(),
            path,
            ConflictResolution::Content {
                content: "nope".to_string(),
            },
        )
        .unwrap_err();
        assert_eq!(error.kind, GitErrorKind::InvalidPath, "path was {path:?}");
    }
    // The rejected resolution must not have disturbed the real conflict.
    assert_eq!(unmerged(t.path(), PATH), 3);
}

#[test]
#[cfg(unix)]
fn symlinked_parent_escaping_the_repo_is_rejected() {
    let t = content_conflict("symlink");
    let outside = TempDir::new("outside");
    write_text(outside.path(), "secret.txt", "secret\n");
    std::os::unix::fs::symlink(outside.path(), t.path().join("escape")).unwrap();

    let error = t.repo.get_conflict_file("escape/secret.txt").unwrap_err();
    assert_eq!(error.kind, GitErrorKind::InvalidPath);
    let error = resolve(
        t.path(),
        "escape/secret.txt",
        ConflictResolution::Delete,
    )
    .unwrap_err();
    assert_eq!(error.kind, GitErrorKind::InvalidPath);
    assert_eq!(read_text(outside.path(), "secret.txt"), "secret\n");
}

#[test]
fn non_conflicted_paths_are_rejected() {
    let t = content_conflict("not-conflicted");
    let error = t.repo.get_conflict_file("base.txt").unwrap_err();
    assert_eq!(error.kind, GitErrorKind::Unmerged);
    let error = resolve(t.path(), "base.txt", ConflictResolution::Delete).unwrap_err();
    assert_eq!(error.kind, GitErrorKind::Unmerged);
}
