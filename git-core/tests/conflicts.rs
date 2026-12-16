//! End-to-end tests for the GIT-83 three-way conflict resolver.
//!
//! Every case uses a real, hermetic repository with a real merge so the index
//! stages, work-tree markers and watcher fingerprint match production exactly.

mod common;

use std::path::Path;

use common::{
    commit_all, git, git_allow_fail, git_text, read_text, write_file, write_text, Fixture, TempDir,
};
use git_core::{
    get_conflict_file as load_conflict, resolve_conflict_file as resolve,
    ConflictKind, ConflictResolution, GitErrorKind,
};

const PATH: &str = "conflict.txt";

/// A two-sided content conflict on `main` (ours) vs `feature` (theirs).
fn content_conflict(label: &str) -> Fixture {
    content_conflict_at(label, PATH)
}

/// Same conflict, but at an arbitrary (possibly nested) path.
fn content_conflict_at(label: &str, path: &str) -> Fixture {
    let t = Fixture::new(label);
    t.initial_commit();
    write_text(t.path(), path, "base line\n");
    commit_all(t.path(), "add conflict file");
    git(t.path(), &["checkout", "-b", "feature"]);
    write_text(t.path(), path, "feature line\n");
    commit_all(t.path(), "feature change");
    git(t.path(), &["checkout", t.branch.as_str()]);
    write_text(t.path(), path, "main line\n");
    commit_all(t.path(), "main change");
    let outcome = git_allow_fail(t.path(), &["merge", "feature"]);
    assert!(!outcome.status.success(), "expected a conflicting merge");
    assert_eq!(unmerged(t.path(), path), 3);
    t
}

/// A two-sided binary conflict. Each side has a NUL in its first bytes, so
/// `decode_side` cannot produce text even though both index stages exist.
fn binary_conflict(label: &str) -> Fixture {
    let t = Fixture::new(label);
    t.initial_commit();
    write_file(t.path(), PATH, b"base\x00bytes\n");
    commit_all(t.path(), "add binary file");
    git(t.path(), &["checkout", "-b", "feature"]);
    write_file(t.path(), PATH, b"feature\x00bytes\n");
    commit_all(t.path(), "feature binary change");
    git(t.path(), &["checkout", t.branch.as_str()]);
    write_file(t.path(), PATH, b"main\x00bytes\n");
    commit_all(t.path(), "main binary change");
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
    assert!(file.has_base && file.has_ours && file.has_theirs);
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
    assert!(!file.has_base && file.has_ours && file.has_theirs);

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
    assert!(file.has_ours && !file.has_theirs);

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
    assert!(!file.has_ours && file.has_theirs);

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
        "./-rf", // normalizes to a leading dash after path cleanup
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

#[test]
fn parent_directory_of_a_conflict_is_not_resolvable() {
    let nested = "src/conflict.txt";
    let t = content_conflict_at("directory-path", nested);
    // `git ls-files --unmerged -- src` would list the file below `src`, but
    // resolving a directory must never be treated as resolving one conflict.
    let error = t.repo.get_conflict_file("src").unwrap_err();
    assert_eq!(error.kind, GitErrorKind::Unmerged);
    let error = resolve(t.path(), "src", ConflictResolution::Ours).unwrap_err();
    assert_eq!(error.kind, GitErrorKind::Unmerged);
    let error = resolve(t.path(), "src", ConflictResolution::Theirs).unwrap_err();
    assert_eq!(error.kind, GitErrorKind::Unmerged);
    // Nothing above got staged: the real conflict is still intact.
    assert_eq!(unmerged(t.path(), nested), 3);
    assert_eq!(t.repo.get_conflict_file(nested).expect("nested conflict").path, nested);
}

#[test]
fn binary_conflict_keeps_both_sides_resolvable() {
    {
        let t = binary_conflict("binary-ours");
        let file = t.repo.get_conflict_file(PATH).expect("read binary conflict");
        assert_eq!(file.path, PATH);
        assert_eq!(file.conflict_kind, ConflictKind::Binary);
        assert!(file.is_binary);
        assert!(!file.truncated);
        // Binary stages have no decodable text, but both sides are present, so
        // Keep Ours / Keep Theirs must stay enabled in the UI.
        assert!(file.has_base && file.has_ours && file.has_theirs);
        assert_eq!(file.base, None);
        assert_eq!(file.ours, None);
        assert_eq!(file.theirs, None);

        t.repo
            .resolve_conflict_file(PATH, ConflictResolution::Ours)
            .expect("keep binary ours");
        assert_eq!(
            std::fs::read(t.path().join(PATH)).unwrap(),
            b"main\x00bytes\n"
        );
        assert_eq!(unmerged(t.path(), PATH), 0);
    }
    {
        let t = binary_conflict("binary-theirs");
        let file = t.repo.get_conflict_file(PATH).expect("read binary conflict");
        assert!(file.has_ours && file.has_theirs);
        t.repo
            .resolve_conflict_file(PATH, ConflictResolution::Theirs)
            .expect("keep binary theirs");
        assert_eq!(
            std::fs::read(t.path().join(PATH)).unwrap(),
            b"feature\x00bytes\n"
        );
        assert_eq!(unmerged(t.path(), PATH), 0);
    }
}

#[test]
fn binary_modify_delete_identifies_the_missing_side() {
    let t = Fixture::new("binary-modify-delete");
    t.initial_commit();
    write_file(t.path(), PATH, b"base\x00bytes\n");
    commit_all(t.path(), "add binary file");
    git(t.path(), &["checkout", "-b", "feature"]);
    git(t.path(), &["rm", PATH]);
    commit_all(t.path(), "feature deletes binary file");
    git(t.path(), &["checkout", t.branch.as_str()]);
    write_file(t.path(), PATH, b"main\x00bytes\n");
    commit_all(t.path(), "main modifies binary file");
    let _ = git_allow_fail(t.path(), &["merge", "feature"]);

    let file = t.repo.get_conflict_file(PATH).expect("read binary conflict");
    assert_eq!(file.conflict_kind, ConflictKind::Binary);
    assert!(file.is_binary);
    assert!(file.has_ours && !file.has_theirs);
    assert_eq!(file.ours, None);
    assert_eq!(file.theirs, None);
    // Only Keep Theirs is disabled: the missing stage, not the binary preview.
    t.repo
        .resolve_conflict_file(PATH, ConflictResolution::Ours)
        .expect("keep binary ours");
    assert_eq!(std::fs::read(t.path().join(PATH)).unwrap(), b"main\x00bytes\n");
    assert_eq!(unmerged(t.path(), PATH), 0);
}

#[test]
fn oversized_stage_blobs_are_omitted_but_still_resolvable() {
    let t = Fixture::new("oversized-stage");
    t.initial_commit();
    let big_ours = format!("{}\nours-line\n", "x".repeat(2 * 1024 * 1024 + 128));
    let big_theirs = format!("{}\ntheirs-line\n", "y".repeat(2 * 1024 * 1024 + 128));
    git(t.path(), &["checkout", "-b", "feature"]);
    write_text(t.path(), PATH, &big_theirs);
    commit_all(t.path(), "feature adds large file");
    git(t.path(), &["checkout", t.branch.as_str()]);
    write_text(t.path(), PATH, &big_ours);
    commit_all(t.path(), "main adds large file");
    let _ = git_allow_fail(t.path(), &["merge", "feature"]);

    let file = t.repo.get_conflict_file(PATH).expect("read oversized conflict");
    assert_eq!(file.conflict_kind, ConflictKind::AddAdd);
    assert!(file.truncated);
    assert!(!file.is_binary);
    assert!(file.has_ours && file.has_theirs);
    assert_eq!(file.ours, None);
    assert_eq!(file.theirs, None);
    assert_eq!(file.working_tree, None);

    // No text is available, but Keep Ours still resolves the conflict.
    t.repo
        .resolve_conflict_file(PATH, ConflictResolution::Ours)
        .expect("keep oversized ours");
    assert_eq!(std::fs::read(t.path().join(PATH)).unwrap(), big_ours.as_bytes());
    assert_eq!(unmerged(t.path(), PATH), 0);
}

#[test]
#[cfg(unix)]
fn content_resolution_preserves_executable_mode() {
    use std::os::unix::fs::PermissionsExt;

    let t = content_conflict("exec-mode");
    let path = t.path().join(PATH);
    let mut permissions = std::fs::metadata(&path).unwrap().permissions();
    permissions.set_mode(0o755);
    std::fs::set_permissions(&path, permissions).unwrap();

    t.repo
        .resolve_conflict_file(
            PATH,
            ConflictResolution::Content {
                content: "#!/bin/sh\necho resolved\n".to_string(),
            },
        )
        .expect("resolve executable file");
    let mode = std::fs::metadata(&path).unwrap().permissions().mode();
    assert_eq!(mode & 0o777, 0o755);
    assert_eq!(unmerged(t.path(), PATH), 0);
}
