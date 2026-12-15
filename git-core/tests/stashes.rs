//! End-to-end stash management (GIT-72) against real `git stash` repositories.
//! Fixtures come from `common` so every child Git process is hermetic.

mod common;

use common::{commit_all, git, git_text, read_text, write_text, Fixture};
use git_core::{GitErrorKind, SnapshotOptions};

fn stash(f: &Fixture, content: &str, untracked: bool) {
    write_text(f.dir.path(), "a.txt", content);
    if untracked {
        write_text(f.dir.path(), "new.txt", "untracked content\n");
    }
    f.repo
        .stash_push(Some("named stash"), untracked)
        .expect("stash push");
}

#[test]
fn push_lists_and_inspects_a_stash_with_untracked_files() {
    let f = Fixture::new("stash-push-list");
    write_text(f.dir.path(), "a.txt", "base\n");
    commit_all(f.dir.path(), "base");

    stash(&f, "stashed content\n", true);

    // Nothing dirty remains after a successful push.
    let status = f.repo.worktree_status().expect("status");
    assert!(status.staged.is_empty() && status.unstaged.is_empty() && status.untracked.is_empty());

    let entries = f.repo.list_stashes().expect("list stashes");
    assert_eq!(entries.len(), 1);
    let entry = &entries[0];
    assert_eq!(entry.index, 0);
    assert_eq!(entry.reference, "stash@{0}");
    assert_eq!(entry.hash.len(), 40);
    assert_eq!(entry.short_hash, entry.hash.chars().take(7).collect::<String>());
    assert!(entry.message.contains("named stash"));
    assert_eq!(entry.branch.as_deref(), Some(f.branch.as_str()));
    assert!(entry.timestamp > 0);

    // A status-free snapshot still carries the reflog metadata.
    let snapshot = f
        .repo
        .snapshot_with_options(&SnapshotOptions {
            include_status: Some(false),
            ..Default::default()
        })
        .expect("snapshot");
    assert!(snapshot.status.is_none());
    assert_eq!(snapshot.stashes, entries);

    // Both the tracked change and the include-untracked snapshot are visible.
    let files = f.repo.stash_files("stash@{0}").expect("stash files");
    let paths: Vec<&str> = files.iter().map(|file| file.path.as_str()).collect();
    assert_eq!(paths, vec!["a.txt", "new.txt"]);
    let untracked = files.iter().find(|file| file.path == "new.txt").expect("new.txt");
    assert_eq!(untracked.additions, 1);

    let patch = f
        .repo
        .stash_file_diff("stash@{0}", "new.txt", None)
        .expect("untracked patch")
        .expect("untracked file");
    assert!(patch
        .hunks
        .iter()
        .flat_map(|hunk| &hunk.lines)
        .any(|line| line.content.contains("untracked content")));
}

#[test]
fn inspecting_a_stash_by_hash_includes_untracked_files() {
    let f = Fixture::new("stash-inspect-by-hash");
    write_text(f.dir.path(), "a.txt", "base\n");
    commit_all(f.dir.path(), "base");
    stash(&f, "stashed content\n", true);

    // The sidebar hands Inspector the stash hash, not a `stash@{N}` selector.
    // Ordinary commit inspection must therefore see the third-parent files on
    // both hosts without any new command or UI-specific parameter.
    let hash = &f.repo.list_stashes().expect("list")[0].hash;

    let files = f.repo.commit_files(hash).expect("commit files");
    let paths: Vec<&str> = files.iter().map(|file| file.path.as_str()).collect();
    assert_eq!(paths, vec!["a.txt", "new.txt"]);

    let patch = f
        .repo
        .commit_file_diff(hash, "new.txt", None)
        .expect("untracked patch")
        .expect("untracked file");
    assert!(patch
        .hunks
        .iter()
        .flat_map(|hunk| &hunk.lines)
        .any(|line| line.content.contains("untracked content")));

    let all = f.repo.commit_diff(hash).expect("commit diff");
    assert!(all.iter().any(|file| file.path == "new.txt"));

    // A regular commit is unaffected: stash detection checks the stash reflog,
    // not merely the presence of a third parent (an octopus merge has one too).
    write_text(f.dir.path(), "b.txt", "b\n");
    commit_all(f.dir.path(), "after");
    let head = git_text(f.dir.path(), &["rev-parse", "HEAD"]);
    let head_files = f.repo.commit_files(head.trim()).expect("head files");
    assert!(head_files.iter().any(|file| file.path == "b.txt"));
    assert!(!head_files.iter().any(|file| file.path == "new.txt"));
}

#[test]
fn push_rejects_clean_trees_and_untracked_without_opt_in() {
    let f = Fixture::new("stash-push-clean");
    write_text(f.dir.path(), "a.txt", "base\n");
    commit_all(f.dir.path(), "base");

    let err = f
        .repo
        .stash_push(None, false)
        .expect_err("clean tree must not stash");
    assert_eq!(err.kind, GitErrorKind::NothingToCommit);

    write_text(f.dir.path(), "loose.txt", "loose\n");
    let err = f
        .repo
        .stash_push(None, false)
        .expect_err("untracked-only needs the opt-in");
    assert_eq!(err.kind, GitErrorKind::NothingToCommit);
    assert!(err.message.to_lowercase().contains("untracked"));
    assert!(f.repo.list_stashes().expect("stashes").is_empty());

    f.repo
        .stash_push(None, true)
        .expect("include untracked should stash it");
    assert_eq!(f.repo.list_stashes().expect("stashes").len(), 1);
    assert!(!f.dir.path().join("loose.txt").exists());
}

#[test]
fn apply_and_pop_restore_changes_with_the_expected_list_effects() {
    let f = Fixture::new("stash-apply-pop");
    write_text(f.dir.path(), "a.txt", "base\n");
    commit_all(f.dir.path(), "base");
    stash(&f, "stashed content\n", false);
    assert_eq!(read_text(f.dir.path(), "a.txt"), "base\n");

    f.repo.stash_apply("stash@{0}").expect("apply");
    assert_eq!(read_text(f.dir.path(), "a.txt"), "stashed content\n");
    assert_eq!(f.repo.list_stashes().expect("stashes").len(), 1, "apply keeps the stash");

    // Restore a clean tree before popping the same entry.
    git(f.dir.path(), &["checkout", "--", "a.txt"]);
    f.repo.stash_pop("stash@{0}").expect("pop");
    assert_eq!(read_text(f.dir.path(), "a.txt"), "stashed content\n");
    assert!(f.repo.list_stashes().expect("stashes").is_empty(), "pop drops the stash");
}

#[test]
fn drop_removes_only_the_requested_entry() {
    let f = Fixture::new("stash-drop");
    write_text(f.dir.path(), "a.txt", "base\n");
    commit_all(f.dir.path(), "base");
    stash(&f, "first stash\n", false);
    stash(&f, "second stash\n", false);

    let entries = f.repo.list_stashes().expect("list");
    assert_eq!(entries.len(), 2);
    let older = entries[1].clone();

    f.repo.stash_drop("stash@{0}").expect("drop");
    let remaining = f.repo.list_stashes().expect("list after drop");
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].index, 0);
    assert_eq!(remaining[0].hash, older.hash);
    assert_eq!(remaining[0].message, older.message);
}

#[test]
fn references_are_validated_strictly_before_touching_git() {
    let f = Fixture::new("stash-invalid-ref");
    write_text(f.dir.path(), "a.txt", "base\n");
    commit_all(f.dir.path(), "base");
    stash(&f, "stashed\n", false);

    for bad in [
        "HEAD",
        "stash",
        "stash@{}",
        "stash@{-1}",
        "stash@{0}; echo injected",
        "stash@{0} --all",
        "../stash@{0}",
    ] {
        for err in [
            f.repo.stash_apply(bad).expect_err("apply must reject"),
            f.repo.stash_pop(bad).expect_err("pop must reject"),
            f.repo.stash_drop(bad).expect_err("drop must reject"),
            f.repo.stash_files(bad).expect_err("files must reject"),
        ] {
            assert_eq!(err.kind, GitErrorKind::Other, "reference {bad:?}");
            assert!(err.message.contains("Invalid stash reference"));
        }
    }
    // No bad selector may have changed the stash list.
    assert_eq!(f.repo.list_stashes().expect("list").len(), 1);

    // A well-formed but missing selector is a git-level failure, not a conflict.
    let err = f
        .repo
        .stash_apply("stash@{9}")
        .expect_err("missing stash must fail");
    assert_ne!(err.kind, GitErrorKind::Conflict);
}

#[test]
fn conflicting_apply_maps_to_a_conflict_error() {
    let f = Fixture::new("stash-conflict");
    write_text(f.dir.path(), "a.txt", "base\n");
    commit_all(f.dir.path(), "base");
    stash(&f, "stashed version\n", false);

    // Advance the same file so the stash can no longer apply cleanly.
    write_text(f.dir.path(), "a.txt", "other version\n");
    commit_all(f.dir.path(), "other");

    let err = f
        .repo
        .stash_apply("stash@{0}")
        .expect_err("conflicting stash must fail");
    assert_eq!(err.kind, GitErrorKind::Conflict);
    assert!(err.message.to_lowercase().contains("conflict"));
    assert!(err.details.as_deref().is_some_and(|d| d.to_lowercase().contains("conflict")));
    assert_eq!(git_text(f.dir.path(), &["log", "-1", "--format=%s"]), "other");
    // Git leaves the failed stash in place for the user to retry after resolving.
    assert_eq!(f.repo.list_stashes().expect("list").len(), 1);
}
