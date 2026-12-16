//! GIT-84: interactive rebase against real, hermetic temporary repositories.
//!
//! The sequence/commit-message editors are the dedicated helper binary Cargo
//! builds for this crate (`CARGO_BIN_EXE_git84-editor-helper`), so these tests
//! exercise exactly the file-rewriting path the shipped hosts use via
//! `current_exe()` self-invocation — no shell script and no interactive TTY.

mod common;

use std::env;
use std::sync::Once;

use common::{commit_all, git, git_text, read_text, write_text, Fixture};
use git_core::{OperationOutcome, RebaseAction, RebasePlanEntry, RepoOperation};

static HELPER_INIT: Once = Once::new();

fn use_helper_binary() {
    HELPER_INIT.call_once(|| {
        env::set_var(
            "GIT84_EDITOR_BIN",
            env!("CARGO_BIN_EXE_git84-editor-helper"),
        );
    });
}

fn pick(oid: &str) -> RebasePlanEntry {
    RebasePlanEntry {
        action: RebaseAction::Pick,
        oid: oid.into(),
        new_message: None,
    }
}

fn head_message(path: &std::path::Path) -> String {
    git_text(path, &["log", "-1", "--format=%s"])
}

#[test]
fn todo_lists_commits_in_apply_order_and_reports_truncation() {
    use_helper_binary();
    let fixture = Fixture::new("rebase-todo");
    write_text(fixture.path(), "base.txt", "base\n");
    let base = commit_all(fixture.path(), "base");
    write_text(fixture.path(), "one.txt", "one\n");
    let one = commit_all(fixture.path(), "first change");
    write_text(fixture.path(), "two.txt", "two\n");
    let two = commit_all(fixture.path(), "second change");

    let todo = fixture.repo.get_rebase_todo(&base).expect("todo");
    assert!(!todo.truncated);
    assert_eq!(todo.total, 2);
    assert_eq!(
        todo.items.iter().map(|item| item.oid.as_str()).collect::<Vec<_>>(),
        vec![one.as_str(), two.as_str()],
        "oldest commit must be first in apply order"
    );
    assert_eq!(todo.items[0].summary, "first change");
    assert_eq!(todo.items[0].action, RebaseAction::Pick);
    assert_eq!(todo.items[0].short_oid.len(), 7);

    // Leading dashes and unknown revisions are rejected before git sees them.
    assert!(fixture.repo.get_rebase_todo("--help").is_err());
    assert!(fixture.repo.get_rebase_todo("does-not-exist").is_err());
}

#[test]
fn reorders_two_commits_cleanly() {
    use_helper_binary();
    let fixture = Fixture::new("rebase-reorder");
    write_text(fixture.path(), "base.txt", "base\n");
    let base = commit_all(fixture.path(), "base");
    write_text(fixture.path(), "a.txt", "a\n");
    let first = commit_all(fixture.path(), "add a");
    write_text(fixture.path(), "b.txt", "b\n");
    let second = commit_all(fixture.path(), "add b");
    assert_eq!(head_message(fixture.path()), "add b");

    let outcome = fixture
        .repo
        .run_interactive_rebase(&base, vec![pick(&second), pick(&first)])
        .expect("reorder must complete");
    assert_eq!(outcome, OperationOutcome::Completed { message: "Interactive rebase completed.".into() });
    assert_eq!(head_message(fixture.path()), "add a", "the plan's order wins");
    let subjects = git_text(fixture.path(), &["log", "--format=%s", "-2"]);
    assert_eq!(subjects.lines().collect::<Vec<_>>(), ["add a", "add b"]);
    assert_eq!(read_text(fixture.path(), "a.txt"), "a\n");
    assert_eq!(read_text(fixture.path(), "b.txt"), "b\n");
    assert_eq!(fixture.repo.current_operation().unwrap(), None);
}

#[test]
fn reword_updates_message_without_hanging() {
    use_helper_binary();
    let fixture = Fixture::new("rebase-reword");
    write_text(fixture.path(), "base.txt", "base\n");
    let base = commit_all(fixture.path(), "base");
    write_text(fixture.path(), "file.txt", "content\n");
    let head = commit_all(fixture.path(), "original subject");

    let outcome = fixture
        .repo
        .run_interactive_rebase(
            &base,
            vec![RebasePlanEntry {
                action: RebaseAction::Reword,
                oid: head,
                new_message: Some("a rewritten subject\n\nwith a body".into()),
            }],
        )
        .expect("reword must complete");
    assert!(matches!(outcome, OperationOutcome::Completed { .. }));
    assert_eq!(head_message(fixture.path()), "a rewritten subject");
    let body = git_text(fixture.path(), &["log", "-1", "--format=%b"]);
    assert!(body.contains("with a body"));
    assert_eq!(fixture.repo.current_operation().unwrap(), None);
}

#[test]
fn reword_and_squash_consume_messages_in_apply_order() {
    use_helper_binary();
    let fixture = Fixture::new("rebase-message-queue");
    write_text(fixture.path(), "base.txt", "base\n");
    let base = commit_all(fixture.path(), "base");
    write_text(fixture.path(), "one.txt", "one\n");
    let first = commit_all(fixture.path(), "first original");
    write_text(fixture.path(), "two.txt", "two\n");
    let second = commit_all(fixture.path(), "second original");
    write_text(fixture.path(), "three.txt", "three\n");
    let third = commit_all(fixture.path(), "third original");

    let outcome = fixture
        .repo
        .run_interactive_rebase(
            &base,
            vec![
                RebasePlanEntry {
                    action: RebaseAction::Reword,
                    oid: first,
                    new_message: Some("first rewritten".into()),
                },
                pick(&second),
                RebasePlanEntry {
                    action: RebaseAction::Squash,
                    oid: third,
                    new_message: Some("combined subject".into()),
                },
            ],
        )
        .expect("reword + squash must complete");
    assert!(
        matches!(outcome, OperationOutcome::Completed { .. }),
        "outcome: {outcome:?}"
    );
    assert_eq!(head_message(fixture.path()), "combined subject");
    assert_eq!(
        git_text(fixture.path(), &["rev-list", "--count", &format!("{base}..HEAD")]),
        "2"
    );
    let first_subject = git_text(fixture.path(), &["log", "--format=%s", "--skip=1", "-1"]);
    assert_eq!(first_subject, "first rewritten");
}

#[test]
fn squash_with_blank_message_keeps_template_and_reword_gets_its_own_message() {
    use_helper_binary();
    let fixture = Fixture::new("rebase-squash-blank-reword");
    write_text(fixture.path(), "base.txt", "base\n");
    let base = commit_all(fixture.path(), "base");
    write_text(fixture.path(), "a.txt", "a\n");
    let a = commit_all(fixture.path(), "A original");
    write_text(fixture.path(), "b.txt", "b\n");
    let b = commit_all(fixture.path(), "B original");
    write_text(fixture.path(), "c.txt", "c\n");
    let c = commit_all(fixture.path(), "C original");

    let outcome = fixture
        .repo
        .run_interactive_rebase(
            &base,
            vec![
                pick(&a),
                RebasePlanEntry {
                    action: RebaseAction::Squash,
                    oid: b,
                    new_message: None,
                },
                RebasePlanEntry {
                    action: RebaseAction::Reword,
                    oid: c,
                    new_message: Some("C rewritten".into()),
                },
            ],
        )
        .expect("squash + reword must complete");
    assert!(
        matches!(outcome, OperationOutcome::Completed { .. }),
        "outcome: {outcome:?}"
    );
    assert_eq!(head_message(fixture.path()), "C rewritten");
    assert_eq!(
        git_text(fixture.path(), &["rev-list", "--count", &format!("{base}..HEAD")]),
        "2"
    );
    let first = git_text(fixture.path(), &["log", "-1", "--format=%B", "HEAD~1"]);
    assert!(
        first.contains("A original") && first.contains("B original"),
        "the blank squash must keep git's composed message: {first}"
    );
    assert!(!first.contains("C rewritten"));
    assert_eq!(fixture.repo.current_operation().unwrap(), None);
}

#[test]
fn consecutive_squashes_are_one_editor_step_and_reword_keeps_its_message() {
    use_helper_binary();
    let fixture = Fixture::new("rebase-consecutive-squashes");
    write_text(fixture.path(), "base.txt", "base\n");
    let base = commit_all(fixture.path(), "base");
    write_text(fixture.path(), "a.txt", "a\n");
    let a = commit_all(fixture.path(), "A original");
    write_text(fixture.path(), "b.txt", "b\n");
    let b = commit_all(fixture.path(), "B original");
    write_text(fixture.path(), "c.txt", "c\n");
    let c = commit_all(fixture.path(), "C original");
    write_text(fixture.path(), "d.txt", "d\n");
    let d = commit_all(fixture.path(), "D original");

    let outcome = fixture
        .repo
        .run_interactive_rebase(
            &base,
            vec![
                pick(&a),
                RebasePlanEntry {
                    action: RebaseAction::Squash,
                    oid: b,
                    new_message: None,
                },
                RebasePlanEntry {
                    action: RebaseAction::Squash,
                    oid: c,
                    new_message: None,
                },
                RebasePlanEntry {
                    action: RebaseAction::Reword,
                    oid: d,
                    new_message: Some("D rewritten".into()),
                },
            ],
        )
        .expect("two squashes + reword must complete");
    assert!(
        matches!(outcome, OperationOutcome::Completed { .. }),
        "outcome: {outcome:?}"
    );
    assert_eq!(head_message(fixture.path()), "D rewritten");
    assert_eq!(
        git_text(fixture.path(), &["rev-list", "--count", &format!("{base}..HEAD")]),
        "2"
    );
    let first = git_text(fixture.path(), &["log", "-1", "--format=%B", "HEAD~1"]);
    assert!(
        first.contains("A original")
            && first.contains("B original")
            && first.contains("C original"),
        "both squashes must fold into the first commit: {first}"
    );
    assert!(!first.contains("D rewritten"));
    assert_eq!(fixture.repo.current_operation().unwrap(), None);
}

#[test]
fn fixup_and_drop_change_commit_count_and_tree() {
    use_helper_binary();
    let fixture = Fixture::new("rebase-fixup-drop");
    write_text(fixture.path(), "base.txt", "base\n");
    let base = commit_all(fixture.path(), "base");
    write_text(fixture.path(), "keep.txt", "keep\n");
    let keep = commit_all(fixture.path(), "keep");
    write_text(fixture.path(), "drop.txt", "drop me\n");
    let drop = commit_all(fixture.path(), "drop me");
    write_text(fixture.path(), "fix.txt", "folded in\n");
    let fix = commit_all(fixture.path(), "fixup target");
    // An explicit `drop` line must survive git's strict missing-commit check.
    git(
        fixture.path(),
        &["config", "rebase.missingCommitsCheck", "error"],
    );

    let outcome = fixture
        .repo
        .run_interactive_rebase(
            &base,
            vec![
                pick(&keep),
                RebasePlanEntry {
                    action: RebaseAction::Drop,
                    oid: drop,
                    new_message: None,
                },
                RebasePlanEntry {
                    action: RebaseAction::Fixup,
                    oid: fix,
                    new_message: None,
                },
            ],
        )
        .expect("fixup/drop must complete");
    assert!(matches!(outcome, OperationOutcome::Completed { .. }));
    assert_eq!(git_text(fixture.path(), &["rev-list", "--count", &format!("{base}..HEAD")]), "1");
    assert_eq!(read_text(fixture.path(), "keep.txt"), "keep\n");
    assert_eq!(read_text(fixture.path(), "fix.txt"), "folded in\n");
    assert!(!fixture.path().join("drop.txt").exists());
}

#[test]
fn conflict_outcome_leaves_state_that_abort_recovers() {
    use_helper_binary();
    let fixture = Fixture::new("rebase-conflict");
    write_text(fixture.path(), "shared.txt", "base\n");
    let _base = commit_all(fixture.path(), "base");

    // A side branch changes the same line as the commit we will replay.
    git(fixture.path(), &["checkout", "-q", "-b", "side"]);
    write_text(fixture.path(), "shared.txt", "side\n");
    let side = commit_all(fixture.path(), "side change");
    git(fixture.path(), &["checkout", "-q", "-"]);
    write_text(fixture.path(), "shared.txt", "main\n");
    let main = commit_all(fixture.path(), "main change");
    let original_head = main.clone();

    let outcome = fixture
        .repo
        .run_interactive_rebase(&side, vec![pick(&main)])
        .expect("a conflict is an outcome, not a transport error");
    assert!(
        matches!(outcome, OperationOutcome::Conflicts { .. }),
        "unexpected outcome: {outcome:?}"
    );
    assert_eq!(fixture.repo.current_operation().unwrap(), Some(RepoOperation::Rebase));

    fixture.repo.abort_operation().expect("abort must recover");
    assert_eq!(fixture.repo.current_operation().unwrap(), None);
    assert_eq!(git_text(fixture.path(), &["rev-parse", "HEAD"]), original_head);
    assert_eq!(read_text(fixture.path(), "shared.txt"), "main\n");
    assert!(git_text(fixture.path(), &["status", "--porcelain"]).is_empty());
}

#[test]
fn todo_is_capped_and_flagged_as_truncated() {
    use_helper_binary();
    let fixture = Fixture::new("rebase-truncated");
    write_text(fixture.path(), "base.txt", "base\n");
    let base = commit_all(fixture.path(), "base");
    for index in 0..=git_core::operations::MAX_REBASE_TODO_ITEMS {
        write_text(fixture.path(), "counter.txt", &format!("{index}\n"));
        commit_all(fixture.path(), &format!("change {index}"));
    }
    let todo = fixture.repo.get_rebase_todo(&base).expect("todo");
    assert!(todo.truncated);
    assert_eq!(todo.total, 201);
    assert_eq!(todo.items.len(), 200);
    assert_eq!(todo.items[0].summary, "change 0");

    // A direct caller must not be able to start a truncated range: the plan
    // would silently drop the 201st commit.
    let err = fixture
        .repo
        .run_interactive_rebase(&base, vec![pick(&todo.items[0].oid)])
        .expect_err("a truncated range must be refused by run_interactive_rebase");
    assert!(err.message.contains("200"), "unexpected error: {}", err.message);
    assert_eq!(fixture.repo.current_operation().unwrap(), None);
}

#[test]
fn edit_step_stops_with_operation_state() {
    use_helper_binary();
    let fixture = Fixture::new("rebase-edit-stop");
    write_text(fixture.path(), "base.txt", "base\n");
    let base = commit_all(fixture.path(), "base");
    write_text(fixture.path(), "file.txt", "content\n");
    let head = commit_all(fixture.path(), "to edit");

    let outcome = fixture
        .repo
        .run_interactive_rebase(
            &base,
            vec![RebasePlanEntry {
                action: RebaseAction::Edit,
                oid: head,
                new_message: None,
            }],
        )
        .expect("an edit stop is an outcome");
    assert!(matches!(outcome, OperationOutcome::StoppedForEdit { .. }));
    assert_eq!(fixture.repo.current_operation().unwrap(), Some(RepoOperation::Rebase));
    fixture.repo.abort_operation().expect("abort the edit stop");
    assert_eq!(fixture.repo.current_operation().unwrap(), None);
}

#[test]
fn invalid_plan_is_rejected_before_git_runs() {
    use_helper_binary();
    let fixture = Fixture::new("rebase-validation");
    write_text(fixture.path(), "base.txt", "base\n");
    let base = commit_all(fixture.path(), "base");
    write_text(fixture.path(), "a.txt", "a\n");
    let head = commit_all(fixture.path(), "add a");

    let squash_first = RebasePlanEntry {
        action: RebaseAction::Squash,
        oid: head.clone(),
        new_message: None,
    };
    assert!(fixture.repo.run_interactive_rebase(&base, vec![squash_first]).is_err());
    let empty_reword = RebasePlanEntry {
        action: RebaseAction::Reword,
        oid: head.clone(),
        new_message: Some("   ".into()),
    };
    assert!(fixture.repo.run_interactive_rebase(&base, vec![empty_reword]).is_err());
    assert!(fixture.repo.run_interactive_rebase(&base, vec![pick("--help")]).is_err());
    // Nothing was started, so the worktree stayed clean.
    assert_eq!(fixture.repo.current_operation().unwrap(), None);
}
