//! End-to-end tests (GIT-27) against real, hermetic temporary repositories.
//!
//! The six core workflows are exercised through the public `GitRepo` API that
//! the Tauri command layer calls, not through bespoke test-only code paths.

mod common;

use std::collections::HashMap;
use std::path::Path;

use common::{
    commit_all, git, git_allow_fail, git_command, git_text, read_text, set_local_identity,
    write_file, write_text, Fixture, TempDir, WithoutIdentity,
};
use git_core::{
    graph, pull_repo, BranchOptions, CommitOptions, CommitSummary, Decoration, FileStatus,
    GitErrorKind, GitRepo, HistoryOptions, HistoryScope, LineOrigin, OperationOutcome, PullStrategy,
    PushOptions, RepoOperation, SnapshotOptions,
};

/// `walk_history` must be topological, and every parent must be present in the
/// returned slice (otherwise lane layout cannot draw its connections).
fn assert_topological(commits: &[CommitSummary]) {
    assert!(
        graph::is_topological(commits),
        "is_topological rejected the returned order"
    );
    let mut positions: HashMap<&str, usize> = HashMap::new();
    for (i, c) in commits.iter().enumerate() {
        assert_eq!(
            positions.insert(c.hash.as_str(), i),
            None,
            "duplicate commit hash {}",
            c.hash
        );
    }
    for (i, c) in commits.iter().enumerate() {
        for parent in &c.parents {
            let p = positions
                .get(parent.as_str())
                .unwrap_or_else(|| panic!("parent {} of {} missing from history", parent, c.hash));
            assert!(
                i < *p,
                "commit {} at row {} appears after its parent {} at row {}",
                c.short_hash,
                i,
                parent,
                p
            );
        }
    }
}

fn find_branch<'a>(branches: &'a [git_core::BranchInfo], name: &str) -> &'a git_core::BranchInfo {
    branches
        .iter()
        .find(|b| b.name == name)
        .unwrap_or_else(|| panic!("branch {} not found", name))
}

fn has_local_branch(decorations: &[Decoration], name: &str) -> bool {
    decorations
        .iter()
        .any(|d| matches!(d, Decoration::LocalBranch { name: n, .. } if n == name))
}

fn has_remote_branch(decorations: &[Decoration], remote: &str, name_hint: &str) -> bool {
    // Workers may store the short name ("main") or the full name ("origin/main").
    decorations.iter().any(|d| {
        matches!(d, Decoration::RemoteBranch { remote: r, name: n }
            if r == remote && n.contains(name_hint))
    })
}

fn has_tag(decorations: &[Decoration], name: &str, annotated: bool) -> bool {
    decorations.iter().any(
        |d| matches!(d, Decoration::Tag { name: n, annotated: a } if n == name && *a == annotated),
    )
}

// ---------------------------------------------------------------------------
// GIT-27 scenario 1 — validation and sub-directory root discovery
// ---------------------------------------------------------------------------

#[test]
fn non_git_directory_is_rejected_and_subdirectory_finds_repo_root() {
    let plain = TempDir::new("not-a-repo");
    let err = GitRepo::open(plain.path()).expect_err("plain directory must not open");
    assert_eq!(err.kind, GitErrorKind::NotARepository);

    let validation = GitRepo::validate(plain.path());
    assert!(!validation.valid);
    assert!(validation.reason.is_some());
    assert!(validation.root.is_none());

    let missing = plain.path().join("does-not-exist");
    assert_eq!(
        GitRepo::open(&missing).expect_err("missing path").kind,
        GitErrorKind::InvalidPath
    );

    let fixture = Fixture::new("nested-root");
    let nested = fixture.path().join("src").join("deep");
    std::fs::create_dir_all(&nested).unwrap();

    let opened = GitRepo::open(&nested).expect("open from nested directory");
    common::assert_same_path(opened.root(), fixture.path());

    let validation = GitRepo::validate(&nested);
    assert!(validation.valid, "{:?}", validation.reason);
    assert!(validation.is_empty, "fresh init must report an empty repo");
    let root = Path::new(validation.root.as_ref().expect("root"));
    common::assert_same_path(root, fixture.path());
}

// ---------------------------------------------------------------------------
// GIT-27 scenario 2 — empty repo → stage → initial commit → timeline
// ---------------------------------------------------------------------------

#[test]
fn empty_repo_stages_and_creates_initial_commit_visible_in_timeline() {
    let fixture = Fixture::new("initial-commit");
    let repo = &fixture.repo;

    let head = repo.head_info().unwrap();
    assert!(head.unborn);
    assert!(!head.detached);
    assert!(head.commit_hash.is_none());
    assert_eq!(head.branch.as_deref(), Some(fixture.branch.as_str()));
    assert!(repo.walk_history().unwrap().is_empty());
    let empty = repo.snapshot().unwrap();
    assert!(empty.commits.is_empty());
    assert!(empty.decorations.is_empty());
    assert!(empty
        .status
        .as_ref()
        .expect("default snapshot includes status")
        .staged
        .is_empty());

    write_text(fixture.path(), "readme.txt", "hello world\n");
    repo.stage_files(&["readme.txt".to_string()]).unwrap();

    let status = repo.worktree_status().unwrap();
    assert_eq!(status.staged.len(), 1);
    assert_eq!(status.staged[0].path, "readme.txt");
    assert_eq!(status.staged[0].status, FileStatus::Added);
    assert!(status.untracked.is_empty());

    let staged = repo.working_diff(true).unwrap();
    assert_eq!(staged.len(), 1);
    assert_eq!(staged[0].path, "readme.txt");
    assert!(!staged[0].hunks.is_empty());

    let committed = repo
        .commit(&CommitOptions {
            summary: "Initial commit".into(),
            description: String::new(),
            amend: false,
        })
        .unwrap();
    assert_eq!(committed.subject, "Initial commit");
    assert!(committed.parents.is_empty());
    assert!(!committed.has_body);

    let head = repo.head_info().unwrap();
    assert!(!head.unborn);
    assert_eq!(head.branch.as_deref(), Some(fixture.branch.as_str()));
    assert_eq!(head.commit_hash.as_deref(), Some(committed.hash.as_str()));

    let commits = repo.walk_history().unwrap();
    assert_topological(&commits);
    assert_eq!(commits.len(), 1);
    assert_eq!(commits[0].hash, committed.hash);

    let diff = repo.commit_diff(&committed.hash).unwrap();
    assert_eq!(diff.len(), 1);
    assert_eq!(diff[0].path, "readme.txt");
    assert_eq!(diff[0].status, FileStatus::Added);
    assert!(diff[0]
        .hunks
        .iter()
        .any(|h| h.lines.iter().any(|l| l.origin == LineOrigin::Addition)));

    let snapshot = repo.refresh().unwrap();
    assert_eq!(snapshot.commits.len(), 1);
    assert_eq!(snapshot.commits[0].hash, committed.hash);
    assert!(snapshot
        .status
        .as_ref()
        .expect("default snapshot includes status")
        .staged
        .is_empty());
    assert_eq!(
        snapshot.head.short_hash.as_deref(),
        Some(committed.short_hash.as_str())
    );
}

// ---------------------------------------------------------------------------
// GIT-27 scenario 3 — multi-branch + merge + tags: history, graph, decorations,
// text/rename/binary/merge/root diffs, and working-tree diff
// ---------------------------------------------------------------------------

#[test]
fn history_graph_decorations_and_all_diff_kinds() {
    let fixture = Fixture::new("history-graph");
    let root = fixture.path();
    let repo = &fixture.repo;

    // A: root commit (root diff ground truth).
    write_text(root, "a.txt", "line one\n");
    let root_hash = commit_all(root, "A: root");

    // B: plain text modification → textual unified diff with an addition.
    write_text(root, "a.txt", "line one\nline two\n");
    let second_hash = commit_all(root, "B: add line two");

    // C/D: feature branch, ending with a pure rename.
    git(root, &["checkout", "-q", "-b", "feature"]);
    write_text(root, "feature-a.txt", "feature content\n");
    let feature_first = commit_all(root, "C: feature one");
    git(root, &["mv", "feature-a.txt", "feature-renamed.txt"]);
    let rename_hash = commit_all(root, "D: rename feature file");

    // E: independent commit on the primary branch, plus a binary blob commit.
    git(root, &["checkout", "-q", &fixture.branch]);
    write_text(root, "main-c.txt", "main only\n");
    let main_third = commit_all(root, "E: main third");
    write_file(root, "image.bin", &[0u8, 1, 2, 3, 255]);
    let binary_hash = commit_all(root, "F: add binary");

    // Merge (--no-ff keeps a real merge commit with two parents).
    git(
        root,
        &["merge", "--no-ff", "-q", "-m", "Merge feature", "feature"],
    );
    let merge_hash = git_text(root, &["rev-parse", "HEAD"]);

    // Annotated tag on the merge, lightweight tag on a feature commit, and a
    // synthetic remote-tracking ref so all decoration kinds are represented.
    git(
        root,
        &["tag", "-a", "v1.0", "-m", "Release 1.0", &merge_hash],
    );
    git(root, &["tag", "light", &feature_first]);
    git(
        root,
        &["update-ref", "refs/remotes/origin/main", &merge_hash],
    );

    // Commit metadata and missing-commit handling.
    let detail = repo
        .commit_detail(&second_hash)
        .unwrap()
        .expect("commit detail");
    assert_eq!(detail.subject, "B: add line two");
    assert!(repo
        .commit_detail("0000000000000000000000000000000000000000")
        .unwrap()
        .is_none());

    // -- history and topology -------------------------------------------------
    let commits = repo.walk_history().unwrap();
    assert_topological(&commits);
    assert_eq!(commits.len(), 7, "A,B,C,D,E,F,merge");
    let by_hash: HashMap<&str, &CommitSummary> =
        commits.iter().map(|c| (c.hash.as_str(), c)).collect();
    for hash in [
        root_hash.as_str(),
        second_hash.as_str(),
        feature_first.as_str(),
        rename_hash.as_str(),
        main_third.as_str(),
        binary_hash.as_str(),
        merge_hash.as_str(),
    ] {
        assert!(by_hash.contains_key(hash), "missing {} from history", hash);
    }
    let merge = by_hash[merge_hash.as_str()];
    assert_eq!(merge.parents.len(), 2, "merge must have two parents");
    assert!(merge.parents.contains(&binary_hash));
    assert!(merge.parents.contains(&rename_hash));
    assert!(by_hash[root_hash.as_str()].parents.is_empty());

    // -- decorations ----------------------------------------------------------
    let decorations = repo.build_ref_index().unwrap();
    let head_decor = decorations.get(&merge_hash).expect("HEAD decoration");
    assert!(head_decor.iter().any(|d| matches!(d, Decoration::Head)));
    assert!(has_local_branch(head_decor, &fixture.branch));
    assert!(has_remote_branch(head_decor, "origin", "main"));
    assert!(has_tag(head_decor, "v1.0", true));
    let feature_decor = decorations
        .get(&feature_first)
        .expect("light tag decoration");
    assert!(has_local_branch(
        decorations.get(&rename_hash).unwrap(),
        "feature"
    ));
    assert!(has_tag(feature_decor, "light", false));

    // -- lane layout ----------------------------------------------------------
    let layout = graph::layout_graph(&commits, &decorations);
    assert_eq!(layout.rows.len(), commits.len());
    assert!(layout.max_lane >= 1 && layout.max_lane <= commits.len());
    assert!(layout.max_lane >= 2, "a merge must use at least two lanes");
    for (i, row) in layout.rows.iter().enumerate() {
        assert_eq!(row.hash, commits[i].hash);
        assert_eq!(row.color_index, row.lane % 8);
        assert!(row.lane < layout.max_lane);
        assert_eq!(row.connections.len(), commits[i].parents.len());
        for connection in &row.connections {
            assert!(commits[i].parents.contains(&connection.to_hash));
            assert!(by_hash.contains_key(connection.to_hash.as_str()));
            assert!(connection.to_lane < layout.max_lane);
        }
    }

    // -- commit diffs: root / text / rename / binary / merge ------------------
    let root_diff = repo.commit_diff(&root_hash).unwrap();
    assert_eq!(root_diff.len(), 1);
    assert_eq!(root_diff[0].path, "a.txt");
    assert_eq!(root_diff[0].status, FileStatus::Added);
    assert!(root_diff[0]
        .hunks
        .iter()
        .any(|h| h.lines.iter().any(|l| l.content.contains("line one"))));

    let text_diff = repo.commit_diff(&second_hash).unwrap();
    assert_eq!(text_diff.len(), 1);
    assert_eq!(text_diff[0].status, FileStatus::Modified);
    let hunk = text_diff[0]
        .hunks
        .iter()
        .find(|h| h.lines.iter().any(|l| l.content.contains("line two")))
        .expect("text hunk with the added line");
    assert_eq!(hunk.old_start, 1);
    assert_eq!(hunk.new_start, 1);
    assert!(hunk.lines.iter().any(|l| {
        l.origin == LineOrigin::Addition
            && l.content.contains("line two")
            && l.new_number == Some(2)
    }));

    let rename_diff = repo.commit_diff(&rename_hash).unwrap();
    let rename = rename_diff
        .iter()
        .find(|d| d.path.contains("feature-renamed.txt"))
        .expect("rename diff");
    assert_eq!(rename.status, FileStatus::Renamed);
    assert_eq!(rename.old_path.as_deref(), Some("feature-a.txt"));
    assert!(rename
        .notice
        .as_deref()
        .unwrap_or("")
        .to_lowercase()
        .contains("rename"));

    let binary_diff = repo.commit_diff(&binary_hash).unwrap();
    let binary = binary_diff
        .iter()
        .find(|d| d.path == "image.bin")
        .expect("binary diff");
    assert!(binary.is_binary);
    assert!(binary.old_size.is_some() || binary.new_size.is_some());
    assert!(binary
        .notice
        .as_deref()
        .unwrap_or("")
        .to_lowercase()
        .contains("binary"));
    assert!(
        binary.hunks.is_empty(),
        "binary files have no textual hunks"
    );

    let merge_diff = repo.commit_diff(&merge_hash).unwrap();
    assert!(
        merge_diff.iter().any(|d| d.path == "feature-renamed.txt"),
        "merge diff should be relative to the first parent"
    );

    // -- working-tree diff, staged vs unstaged --------------------------------
    write_text(root, "a.txt", "line one\nline two\nlocal edit\n");
    let unstaged = repo.working_diff(false).unwrap();
    assert!(unstaged.iter().any(|d| d.path == "a.txt"
        && d.hunks
            .iter()
            .any(|h| h.lines.iter().any(|l| l.content.contains("local edit")))));
    assert!(!repo
        .working_diff(true)
        .unwrap()
        .iter()
        .any(|d| d.path == "a.txt"));

    repo.stage_files(&["a.txt".to_string()]).unwrap();
    assert!(repo
        .working_diff(true)
        .unwrap()
        .iter()
        .any(|d| d.path == "a.txt"));
    assert!(!repo
        .working_diff(false)
        .unwrap()
        .iter()
        .any(|d| d.path == "a.txt"));
}

// ---------------------------------------------------------------------------
// GIT-27 scenario 4 — branch create/checkout/delete rules
// ---------------------------------------------------------------------------

#[test]
fn branch_creation_checkout_and_deletion_rules() {
    let fixture = Fixture::new("branches");
    let root = fixture.path();
    let repo = &fixture.repo;

    write_text(root, "tracked.txt", "v1\n");
    let first = commit_all(root, "root");
    write_text(root, "second.txt", "s\n");
    let second = commit_all(root, "second on primary");

    // A branch with an unmerged commit, prepared while the tree is clean.
    git(root, &["checkout", "-q", "-b", "conflicting"]);
    write_text(root, "tracked.txt", "conflicting version\n");
    commit_all(root, "conflicting change");
    git(root, &["checkout", "-q", &fixture.branch]);

    // From HEAD, without checkout.
    repo.create_branch(&BranchOptions {
        name: "no-checkout".into(),
        start_point: None,
        checkout: false,
    })
    .unwrap();
    assert_eq!(
        repo.head_info().unwrap().branch.as_deref(),
        Some(fixture.branch.as_str())
    );
    let branches = repo.list_branches().unwrap();
    let no_checkout = find_branch(&branches, "no-checkout");
    assert_eq!(no_checkout.tip_hash.as_deref(), Some(second.as_str()));
    assert!(!no_checkout.is_active);

    // From HEAD, with checkout.
    repo.create_branch(&BranchOptions {
        name: "with-checkout".into(),
        start_point: None,
        checkout: true,
    })
    .unwrap();
    let head = repo.head_info().unwrap();
    assert_eq!(head.branch.as_deref(), Some("with-checkout"));
    assert_eq!(head.commit_hash.as_deref(), Some(second.as_str()));

    // From a historical commit, with and without checkout.
    repo.create_branch(&BranchOptions {
        name: "from-old".into(),
        start_point: Some(first.clone()),
        checkout: false,
    })
    .unwrap();
    assert_eq!(
        find_branch(&repo.list_branches().unwrap(), "from-old")
            .tip_hash
            .as_deref(),
        Some(first.as_str())
    );
    repo.create_branch(&BranchOptions {
        name: "from-old-checkout".into(),
        start_point: Some(first.clone()),
        checkout: true,
    })
    .unwrap();
    let head = repo.head_info().unwrap();
    assert_eq!(head.branch.as_deref(), Some("from-old-checkout"));
    assert_eq!(head.commit_hash.as_deref(), Some(first.as_str()));

    // Clean checkout.
    repo.checkout_branch("with-checkout").unwrap();
    assert_eq!(
        repo.head_info().unwrap().branch.as_deref(),
        Some("with-checkout")
    );

    // Dirty modifications carry over when the file is identical on both sides.
    write_text(root, "tracked.txt", "v1\ndirty\n");
    repo.checkout_branch("from-old").unwrap();
    assert_eq!(
        repo.head_info().unwrap().branch.as_deref(),
        Some("from-old")
    );
    assert_eq!(read_text(root, "tracked.txt"), "v1\ndirty\n");
    let status = repo.worktree_status().unwrap();
    assert!(status
        .unstaged
        .iter()
        .any(|c| c.path == "tracked.txt" && c.status == FileStatus::Modified));

    // A conflicting dirty checkout is refused and the work is preserved.
    assert!(repo.checkout_branch("conflicting").is_err());
    assert_eq!(
        repo.head_info().unwrap().branch.as_deref(),
        Some("from-old")
    );
    assert_eq!(read_text(root, "tracked.txt"), "v1\ndirty\n");

    // Restore the file before exercising deletion rules.
    write_text(root, "tracked.txt", "v1\n");
    assert_eq!(
        repo.delete_branch("from-old", false, false)
            .expect_err("active branch")
            .kind,
        GitErrorKind::ActiveBranch
    );

    // Merged branches delete with -d; unmerged needs force.
    repo.checkout_branch(&fixture.branch).unwrap();
    repo.delete_branch("no-checkout", false, false).unwrap();
    repo.delete_branch("with-checkout", false, false).unwrap();
    assert_eq!(
        repo.delete_branch("conflicting", false, false)
            .expect_err("unmerged branch")
            .kind,
        GitErrorKind::Unmerged
    );
    repo.delete_branch("conflicting", true, false).unwrap();

    let branches = repo.list_branches().unwrap();
    for gone in ["no-checkout", "with-checkout", "conflicting"] {
        assert!(
            !branches.iter().any(|b| b.name == gone),
            "{} still exists",
            gone
        );
    }
    assert!(branches
        .iter()
        .any(|b| b.name == fixture.branch && b.is_active));
}

// ---------------------------------------------------------------------------
// GIT-27 scenario 5 — detached HEAD and branch rescue
// ---------------------------------------------------------------------------

#[test]
fn detached_head_is_detected_and_can_be_rescued_with_a_branch() {
    let fixture = Fixture::new("detached");
    let root = fixture.path();
    let repo = &fixture.repo;

    write_text(root, "a.txt", "one\n");
    let first = commit_all(root, "root");
    write_text(root, "b.txt", "two\n");
    commit_all(root, "second");

    git(root, &["checkout", "-q", "--detach", &first]);
    let head = repo.head_info().unwrap();
    assert!(head.detached);
    assert!(head.branch.is_none());
    assert_eq!(head.commit_hash.as_deref(), Some(first.as_str()));
    assert!(repo
        .head_label()
        .unwrap()
        .to_lowercase()
        .contains("detached"));

    // Explicit start point, no checkout: HEAD stays detached.
    repo.create_branch(&BranchOptions {
        name: "rescue-explicit".into(),
        start_point: Some(first.clone()),
        checkout: false,
    })
    .unwrap();
    assert!(repo.head_info().unwrap().detached);
    assert_eq!(
        find_branch(&repo.list_branches().unwrap(), "rescue-explicit")
            .tip_hash
            .as_deref(),
        Some(first.as_str())
    );

    // Default start point (HEAD) with checkout: branch created from detached
    // HEAD and immediately checked out.
    repo.create_branch(&BranchOptions {
        name: "rescue".into(),
        start_point: None,
        checkout: true,
    })
    .unwrap();
    let head = repo.head_info().unwrap();
    assert!(!head.detached);
    assert_eq!(head.branch.as_deref(), Some("rescue"));
    assert_eq!(head.commit_hash.as_deref(), Some(first.as_str()));
    assert!(find_branch(&repo.list_branches().unwrap(), "rescue").is_active);

    // A new commit on the rescued branch keeps working normally.
    write_text(root, "c.txt", "three\n");
    let third = commit_all(root, "after rescue");
    assert_eq!(
        repo.head_info().unwrap().commit_hash.as_deref(),
        Some(third.as_str())
    );
    assert_eq!(repo.walk_history().unwrap().len(), 3);
}

// ---------------------------------------------------------------------------
// GIT-27 scenario 6 — staging, partial staging, commit validation, refresh
// ---------------------------------------------------------------------------

#[test]
fn staging_partial_staging_validation_and_refresh_snapshot() {
    let fixture = Fixture::new("staging");
    let root = fixture.path();
    let repo = &fixture.repo;
    fixture.initial_commit();

    let clean = repo.worktree_status().unwrap();
    assert!(clean.staged.is_empty() && clean.unstaged.is_empty() && clean.untracked.is_empty());

    write_text(
        root,
        "base.txt",
        "base line 1\nbase line 2\nstaged change\n",
    );
    write_text(root, "new.txt", "brand new\n");

    // Stage one individual file: partial staging across the work tree.
    repo.stage_files(&["base.txt".to_string()]).unwrap();
    let status = repo.worktree_status().unwrap();
    assert!(status
        .staged
        .iter()
        .any(|c| c.path == "base.txt" && c.status == FileStatus::Modified));
    assert!(!status.staged.iter().any(|c| c.path == "new.txt"));
    assert!(status.untracked.iter().any(|c| c.path == "new.txt"));
    assert!(repo
        .working_diff(true)
        .unwrap()
        .iter()
        .any(|d| d.path == "base.txt"));

    // Partially stage the *same* file: index has version 1, work tree version 2.
    write_text(
        root,
        "base.txt",
        "base line 1\nbase line 2\nstaged change\nworktree change\n",
    );
    let status = repo.worktree_status().unwrap();
    assert!(status.staged.iter().any(|c| c.path == "base.txt"));
    assert!(status.unstaged.iter().any(|c| c.path == "base.txt"));
    assert!(repo
        .working_diff(true)
        .unwrap()
        .iter()
        .any(|d| d.path == "base.txt"));
    assert!(repo
        .working_diff(false)
        .unwrap()
        .iter()
        .any(|d| d.path == "base.txt"
            && d.hunks.iter().any(|h| h
                .lines
                .iter()
                .any(|l| l.content.contains("worktree change")))));

    // Unstage an individual file.
    repo.unstage_files(&["base.txt".to_string()]).unwrap();
    let status = repo.worktree_status().unwrap();
    assert!(status.staged.is_empty());
    assert!(status.unstaged.iter().any(|c| c.path == "base.txt"));

    // Stage All / Unstage All.
    repo.stage_all().unwrap();
    let status = repo.worktree_status().unwrap();
    assert!(status.staged.iter().any(|c| c.path == "base.txt"));
    assert!(status.staged.iter().any(|c| c.path == "new.txt"));
    assert!(status.untracked.is_empty());
    assert!(status.unstaged.is_empty());

    repo.unstage_all().unwrap();
    let status = repo.worktree_status().unwrap();
    assert!(status.staged.is_empty());
    assert!(status.unstaged.iter().any(|c| c.path == "base.txt"));
    assert!(status.untracked.iter().any(|c| c.path == "new.txt"));

    // Commit validation: blank summary and nothing staged are both rejected.
    repo.stage_all().unwrap();
    assert!(repo
        .commit(&CommitOptions {
            summary: "   ".into(),
            description: String::new(),
            amend: false,
        })
        .is_err());
    repo.unstage_all().unwrap();
    assert!(repo
        .commit(&CommitOptions {
            summary: "Valid summary".into(),
            description: String::new(),
            amend: false,
        })
        .is_err());

    // Successful commit with a multi-paragraph message.
    repo.stage_all().unwrap();
    let before = repo.walk_history().unwrap().len();
    let committed = repo
        .commit(&CommitOptions {
            summary: "Batch changes".into(),
            description: "Detail line one\nDetail line two".into(),
            amend: false,
        })
        .unwrap();
    assert_eq!(committed.subject, "Batch changes");
    assert!(committed.has_body);
    assert!(committed
        .body
        .as_deref()
        .unwrap_or("")
        .contains("Detail line two"));
    assert_eq!(committed.parents.len(), 1);

    // Auto-refresh: the fresh snapshot shows the new commit and clean tree.
    let snapshot = repo.refresh().unwrap();
    assert_eq!(snapshot.commits.len(), before + 1);
    assert_eq!(snapshot.commits[0].hash, committed.hash);
    assert_eq!(
        snapshot.head.commit_hash.as_deref(),
        Some(committed.hash.as_str())
    );
    assert_eq!(
        snapshot.head.branch.as_deref(),
        Some(fixture.branch.as_str())
    );
    let status = snapshot
        .status
        .as_ref()
        .expect("default snapshot includes status");
    assert!(status.staged.is_empty());
    assert!(status.unstaged.is_empty());
    assert!(status.untracked.is_empty());
    assert_eq!(
        git_text(root, &["log", "-1", "--format=%s"]),
        "Batch changes"
    );
}

// Additional commit-validation case: no identity anywhere means the commit is
// rejected; adding a repo-local identity makes the same commit succeed.
#[test]
fn commit_requires_an_identity_and_never_uses_developer_global_config() {
    common::setup_hermetic_env();
    let _lock = common::ENV_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let no_identity = WithoutIdentity::install();

    let fixture = Fixture::new_without_identity("missing-identity");
    assert!(
        fixture.repo.author_identity().unwrap().is_none(),
        "empty global config + unset local config must mean no identity"
    );
    write_text(fixture.path(), "a.txt", "content\n");
    fixture.repo.stage_files(&["a.txt".to_string()]).unwrap();
    let err = fixture
        .repo
        .commit(&CommitOptions {
            summary: "No identity".into(),
            description: String::new(),
            amend: false,
        })
        .expect_err("commit without identity must fail");
    assert_eq!(err.kind, GitErrorKind::MissingIdentity);

    drop(no_identity);
    set_local_identity(fixture.path());
    let committed = fixture
        .repo
        .commit(&CommitOptions {
            summary: "With identity".into(),
            description: String::new(),
            amend: false,
        })
        .unwrap();
    assert_eq!(committed.subject, "With identity");
    assert_eq!(committed.author_name, common::TEST_NAME);
    assert_eq!(committed.author_email, common::TEST_EMAIL);
}

// ---------------------------------------------------------------------------
// GIT-71 — amend last commit (message only, staged changes, unborn HEAD)
// ---------------------------------------------------------------------------

#[test]
fn amend_rewrites_only_the_message_when_nothing_is_staged() {
    common::setup_hermetic_env();
    let fixture = Fixture::new("amend-message-only");
    write_text(fixture.path(), "a.txt", "a\n");
    fixture.repo.stage_all().unwrap();
    let first = fixture
        .repo
        .commit(&CommitOptions {
            summary: "Original".into(),
            description: "Old body".into(),
            amend: false,
        })
        .unwrap();
    let tree = git_text(fixture.path(), &["rev-parse", "HEAD^{tree}"]);
    assert!(fixture.repo.worktree_status().unwrap().staged.is_empty());

    let amended = fixture
        .repo
        .commit(&CommitOptions {
            summary: "Fixed".into(),
            description: "New body".into(),
            amend: true,
        })
        .unwrap();
    assert_eq!(amended.subject, "Fixed");
    assert!(amended.body.as_deref().unwrap_or("").contains("New body"));
    assert_ne!(amended.hash, first.hash);
    assert_eq!(amended.parents, first.parents);
    assert_eq!(git_text(fixture.path(), &["rev-parse", "HEAD^{tree}"]), tree);
    assert_eq!(git_text(fixture.path(), &["rev-parse", "HEAD"]), amended.hash);
}

#[test]
fn amend_includes_staged_changes() {
    common::setup_hermetic_env();
    let fixture = Fixture::new("amend-staged");
    write_text(fixture.path(), "a.txt", "a\n");
    fixture.repo.stage_all().unwrap();
    let first = fixture
        .repo
        .commit(&CommitOptions {
            summary: "base".into(),
            description: String::new(),
            amend: false,
        })
        .unwrap();

    write_text(fixture.path(), "b.txt", "b\n");
    fixture.repo.stage_all().unwrap();
    let amended = fixture
        .repo
        .commit(&CommitOptions {
            summary: "base with b".into(),
            description: String::new(),
            amend: true,
        })
        .unwrap();
    assert_eq!(amended.parents, first.parents);
    assert_ne!(amended.hash, first.hash);
    let files = git_text(fixture.path(), &["ls-tree", "--name-only", "HEAD"]);
    assert!(files.contains("a.txt"), "missing a.txt: {files}");
    assert!(files.contains("b.txt"), "missing b.txt: {files}");
    assert!(fixture.repo.worktree_status().unwrap().staged.is_empty());
}

#[test]
fn amend_rejects_unborn_head() {
    common::setup_hermetic_env();
    let fixture = Fixture::new("amend-unborn");
    assert!(fixture.repo.head_info().unwrap().unborn);
    write_text(fixture.path(), "a.txt", "a\n");
    fixture.repo.stage_all().unwrap();

    let err = fixture
        .repo
        .commit(&CommitOptions {
            summary: "nope".into(),
            description: String::new(),
            amend: true,
        })
        .expect_err("amend must reject an unborn HEAD");
    assert_eq!(err.kind, GitErrorKind::Other);
    assert!(err.message.to_lowercase().contains("no commits yet"));
    assert!(fixture.repo.head_info().unwrap().unborn);
    assert!(git_text(fixture.path(), &["status", "--porcelain=v1"]).contains("a.txt"));
}

// ---------------------------------------------------------------------------
// GIT-50 — remote sync against local bare repositories
// ---------------------------------------------------------------------------

/// A `git init --bare` repository used as a real (but local) remote, so the
/// tests never need network access or credentials.
struct BareRemote {
    _dir: TempDir,
}

impl BareRemote {
    fn new(label: &str) -> Self {
        let dir = TempDir::new(label);
        git(dir.path(), &["init", "-q", "--bare"]);
        Self { _dir: dir }
    }

    fn url(&self) -> String {
        self._dir.path().to_string_lossy().to_string()
    }

    fn has_branch(&self, branch: &str) -> bool {
        let refname = format!("refs/heads/{branch}");
        git_allow_fail(self._dir.path(), &["show-ref", "--verify", "--quiet", &refname])
            .status
            .success()
    }

    fn tip(&self, branch: &str) -> String {
        git_text(
            self._dir.path(),
            &["rev-parse", &format!("refs/heads/{branch}")],
        )
    }
}

/// Clone a bare fixture into another unique temp directory ("a teammate").
fn clone_remote(url: &str, label: &str) -> TempDir {
    let dir = TempDir::new(label);
    git(
        std::env::temp_dir().as_path(),
        &["clone", "-q", url, dir.path().to_str().expect("utf-8 path")],
    );
    dir
}

/// A local repository with one commit already pushed to a bare `origin`.
fn local_with_bare_remote(label: &str) -> (BareRemote, Fixture) {
    let remote = BareRemote::new(&format!("{label}-remote"));
    let fixture = Fixture::new(&format!("{label}-local"));
    write_text(fixture.path(), "base.txt", "base\n");
    commit_all(fixture.path(), "base");
    git(
        fixture.path(),
        &["remote", "add", "origin", &remote.url()],
    );
    git(
        fixture.path(),
        &["push", "-q", "-u", "origin", &fixture.branch],
    );
    (remote, fixture)
}

#[test]
fn fetch_retrieves_remote_commits_and_prunes_deleted_branches() {
    let (remote, local) = local_with_bare_remote("fetch");
    let root = local.path();
    let branch = local.branch.clone();
    let peer = clone_remote(&remote.url(), "fetch-peer");

    // A teammate publishes a new commit on the tracked branch.
    write_text(peer.path(), "peer.txt", "from the peer\n");
    let peer_tip = commit_all(peer.path(), "peer commit");
    git(peer.path(), &["push", "-q", "origin", &branch]);

    // A second branch is published, fetched locally, then deleted remotely.
    git(peer.path(), &["checkout", "-q", "-b", "ephemeral"]);
    write_text(peer.path(), "temp.txt", "temporary\n");
    commit_all(peer.path(), "ephemeral commit");
    git(peer.path(), &["push", "-q", "origin", "ephemeral"]);
    local.repo.fetch().expect("first fetch");
    assert!(git_allow_fail(
        root,
        &[
            "show-ref",
            "--verify",
            "--quiet",
            "refs/remotes/origin/ephemeral",
        ],
    )
    .status
    .success());

    git(peer.path(), &["push", "-q", "origin", "--delete", "ephemeral"]);

    local.repo.fetch().expect("fetch with pruning");
    assert_eq!(
        git_text(root, &["rev-parse", &format!("refs/remotes/origin/{branch}")]),
        peer_tip
    );
    assert!(
        !git_allow_fail(
            root,
            &[
                "show-ref",
                "--verify",
                "--quiet",
                "refs/remotes/origin/ephemeral",
            ],
        )
        .status
        .success(),
        "deleted remote branch must be pruned"
    );

    let snapshot = local.repo.snapshot().expect("fresh snapshot after fetch");
    let tracked = snapshot
        .remote_branches
        .iter()
        .find(|b| b.full_name == format!("origin/{branch}"))
        .expect("tracked remote branch");
    assert_eq!(tracked.tip_hash, peer_tip);
    assert!(!snapshot
        .remote_branches
        .iter()
        .any(|b| b.full_name == "origin/ephemeral"));
}

#[test]
fn fetch_without_a_remote_fails_clearly_instead_of_hanging() {
    let fixture = Fixture::new("fetch-no-remote");
    let err = fixture.repo.fetch().expect_err("no remotes configured");
    assert_eq!(err.kind, GitErrorKind::Network);
    assert!(
        err.message.to_lowercase().contains("remote"),
        "error must tell the user what to configure: {}",
        err.message
    );
    assert!(err.details.is_none());
}

#[test]
fn pull_integrates_upstream_and_reports_conflicts_detached_and_no_upstream() {
    let (remote, local) = local_with_bare_remote("pull");
    let root = local.path();
    let branch = local.branch.clone();
    let peer = clone_remote(&remote.url(), "pull-peer");

    write_text(peer.path(), "base.txt", "base\nfrom the peer\n");
    let peer_tip = commit_all(peer.path(), "peer commit");
    git(peer.path(), &["push", "-q", "origin", &branch]);

    local.repo.pull().expect("fast-forward pull");
    assert_eq!(git_text(root, &["rev-parse", "HEAD"]), peer_tip);
    assert_eq!(read_text(root, "base.txt"), "base\nfrom the peer\n");

    // Detached HEAD has no branch to integrate into.
    git(root, &["checkout", "-q", "--detach", "HEAD~1"]);
    assert_eq!(
        local.repo.pull().expect_err("detached HEAD").kind,
        GitErrorKind::DetachedHead
    );
    git(root, &["checkout", "-q", &branch]);

    // An unborn HEAD is rejected with the same kind.
    let unborn = Fixture::new("pull-unborn");
    assert_eq!(
        unborn.repo.pull().expect_err("unborn HEAD").kind,
        GitErrorKind::DetachedHead
    );

    // A branch without an upstream gets an actionable network error.
    git(root, &["checkout", "-q", "-b", "no-upstream"]);
    let err = local.repo.pull().expect_err("no upstream");
    assert_eq!(err.kind, GitErrorKind::Network);
    assert!(err.message.to_lowercase().contains("upstream"));
    git(root, &["checkout", "-q", &branch]);

    // Respect the user's pull configuration: ask for a merge so a divergent
    // pull exercises the conflict path (with rebase it would be a rebase stop).
    git(root, &["config", "pull.rebase", "false"]);

    // Divergent edits to the same line produce a conflict, not a silent merge.
    write_text(root, "base.txt", "local version\n");
    commit_all(root, "local change");
    write_text(peer.path(), "base.txt", "peer version\n");
    let peer_conflict_tip = commit_all(peer.path(), "peer conflicting change");
    git(peer.path(), &["push", "-q", "origin", &branch]);

    let err = local.repo.pull().expect_err("merge conflict");
    assert_eq!(err.kind, GitErrorKind::Conflict, "{err:?}");
    assert!(err
        .hint()
        .unwrap_or("")
        .to_lowercase()
        .contains("resolve"));
    assert!(
        read_text(root, "base.txt").contains("<<<<<<<"),
        "conflict markers must be left for the user to resolve"
    );
    assert_eq!(remote.tip(&branch), peer_conflict_tip);
}

/// Build a diverged pair: each side adds its own file on top of the shared
/// base commit. Neither side conflicts, so merge and rebase can both succeed.
fn diverged_pair(label: &str) -> (BareRemote, Fixture, TempDir, String, String) {
    let (remote, local) = local_with_bare_remote(label);
    let peer = clone_remote(&remote.url(), &format!("{label}-peer"));
    write_text(local.path(), "local.txt", "local\n");
    let local_tip = commit_all(local.path(), "local change");
    write_text(peer.path(), "peer.txt", "peer\n");
    let peer_tip = commit_all(peer.path(), "peer change");
    git(peer.path(), &["push", "-q", "origin", &local.branch]);
    (remote, local, peer, local_tip, peer_tip)
}

#[test]
fn pull_ff_only_refuses_diverged_branches_without_moving_head() {
    let (remote, local, _peer, local_tip, peer_tip) = diverged_pair("pull-ff-only");
    let root = local.path();

    let err = pull_repo(root, Some(PullStrategy::FfOnly))
        .expect_err("--ff-only must refuse a non-fast-forward pull");
    // A refused fast-forward is not a conflict: no operation state is left.
    assert_ne!(err.kind, GitErrorKind::Conflict, "{err:?}");
    assert!(err.message.len() > 20);
    assert_eq!(git_text(root, &["rev-parse", "HEAD"]), local_tip);
    assert_eq!(remote.tip(&local.branch), peer_tip);
    assert!(!root.join("peer.txt").exists(), "remote commit must not be applied");
    assert_eq!(
        local.repo.snapshot().expect("snapshot").operation,
        None,
        "a refused fast-forward must not start an operation"
    );
}

#[test]
fn pull_merge_creates_two_parent_commit_without_waiting_for_an_editor() {
    let (_remote, local, _peer, local_tip, peer_tip) = diverged_pair("pull-merge");
    let root = local.path();

    let outcome = pull_repo(root, Some(PullStrategy::Merge)).expect("merge pull");
    assert!(matches!(outcome, OperationOutcome::Completed { .. }), "{outcome:?}");

    // A new merge commit has both tips as parents, and neither file was lost.
    let head_line = git_text(root, &["rev-list", "--parents", "-n", "1", "HEAD"]);
    let hashes: Vec<&str> = head_line.split_whitespace().collect();
    assert_eq!(hashes.len(), 3, "expected a 2-parent merge commit: {head_line}");
    assert_eq!(hashes[0], git_text(root, &["rev-parse", "HEAD"]));
    assert!(hashes[1..].contains(&local_tip.as_str()));
    assert!(hashes[1..].contains(&peer_tip.as_str()));
    assert_eq!(read_text(root, "local.txt"), "local\n");
    assert_eq!(read_text(root, "peer.txt"), "peer\n");
    assert_eq!(local.repo.snapshot().expect("snapshot").operation, None);

    // GIT_EDITOR=true is installed by the shared no-editor runner, so this
    // test would hang forever if a commit-message editor were ever launched.
}

#[test]
fn pull_rebase_replays_the_local_commit_linearly_on_top_of_upstream() {
    let (_remote, local, _peer, _local_tip, peer_tip) = diverged_pair("pull-rebase");
    let root = local.path();

    let outcome = pull_repo(root, Some(PullStrategy::Rebase)).expect("rebase pull");
    assert!(matches!(outcome, OperationOutcome::Completed { .. }), "{outcome:?}");

    // Rebase creates no merge commit: HEAD has exactly one parent, the tip we
    // pulled, and the local subject is replayed on top of it.
    let head_line = git_text(root, &["rev-list", "--parents", "-n", "1", "HEAD"]);
    let hashes: Vec<&str> = head_line.split_whitespace().collect();
    assert_eq!(hashes.len(), 2, "rebase must stay linear: {head_line}");
    assert_eq!(hashes[1], peer_tip);
    assert_eq!(git_text(root, &["log", "-1", "--format=%s"]), "local change");
    assert_eq!(read_text(root, "local.txt"), "local\n");
    assert_eq!(read_text(root, "peer.txt"), "peer\n");
    assert_eq!(local.repo.snapshot().expect("snapshot").operation, None);
}

#[test]
fn pull_conflicts_leave_operation_state_and_return_a_conflict_outcome() {
    for strategy in [PullStrategy::Merge, PullStrategy::Rebase] {
        let (remote, local, _peer, _local_tip, _peer_tip) =
            diverged_pair(&format!("pull-conflict-{:?}", strategy));
        let root = local.path();

        // Both sides edit the SAME line so the integration cannot be automatic.
        write_text(root, "base.txt", "local version\n");
        let local_tip = commit_all(root, "local conflicting change");
        let peer = clone_remote(&remote.url(), &format!("peer-{:?}", strategy));
        write_text(peer.path(), "base.txt", "peer version\n");
        let peer_tip = commit_all(peer.path(), "peer conflicting change");
        git(peer.path(), &["push", "-q", "origin", &local.branch]);
        assert_ne!(local_tip, peer_tip);

        let outcome = pull_repo(root, Some(strategy)).expect("conflict is a normal outcome");
        match &outcome {
            OperationOutcome::Conflicts { message } => {
                assert!(message.to_lowercase().contains("conflict"), "{message}");
            }
            other => panic!("expected Conflicts outcome, got {other:?}"),
        }
        let expected = match strategy {
            PullStrategy::Rebase => RepoOperation::Rebase,
            _ => RepoOperation::Merge,
        };
        let snapshot = local.repo.snapshot().expect("snapshot after conflicting pull");
        assert_eq!(snapshot.operation, Some(expected));
        assert!(
            snapshot.status.expect("status").has_conflicts,
            "conflicted paths must be visible without another refresh"
        );
        assert!(read_text(root, "base.txt").contains("<<<<<<<"));
    }
}

#[test]
fn pull_dirty_tree_refusal_returns_err_with_details_and_no_operation() {
    let (remote, local, peer, _local_tip, _peer_tip) = diverged_pair("pull-dirty-tree");
    let root = local.path();

    // The teammate changes a tracked file that is dirty locally. Git refuses
    // before starting a merge: the error is classified as a conflict, but no
    // operation state exists, so it must stay a full error with raw details.
    write_text(peer.path(), "base.txt", "peer version\n");
    commit_all(peer.path(), "peer edits base");
    git(peer.path(), &["push", "-q", "origin", &local.branch]);
    write_text(root, "base.txt", "dirty local version\n");

    let err = pull_repo(root, Some(PullStrategy::Merge))
        .expect_err("dirty worktree must refuse the pull");
    assert_eq!(err.kind, GitErrorKind::Conflict, "{err:?}");
    let details = err.details.expect("raw git output must survive");
    assert!(
        details.to_lowercase().contains("would be overwritten"),
        "details must explain why the pull was refused: {details}"
    );
    assert!(details.contains("base.txt"), "details must name the blocking file: {details}");
    assert_eq!(
        local.repo.snapshot().expect("snapshot").operation,
        None,
        "a pre-flight refusal must not leave an operation"
    );
    assert_eq!(read_text(root, "base.txt"), "dirty local version\n");
    assert_eq!(remote.tip(&local.branch), git_text(peer.path(), &["rev-parse", "HEAD"]));
}

#[test]
fn pull_unconfigured_divergence_returns_err_with_details_and_no_operation() {
    let (_remote, local, _peer, local_tip, peer_tip) = diverged_pair("pull-no-config");
    let root = local.path();

    // A plain pull on divergent branches with no pull.rebase configured is
    // refused by Git itself; no merge/rebase is started and its hint must not
    // be downgraded to a warning toast.
    let err = pull_repo(root, None).expect_err("unconfigured divergence must refuse the pull");
    assert_eq!(err.kind, GitErrorKind::Conflict, "{err:?}");
    let details = err.details.expect("raw git output must survive");
    assert!(
        details.to_lowercase().contains("reconcile divergent branches"),
        "details must include Git's reconciliation hint: {details}"
    );
    assert_eq!(git_text(root, &["rev-parse", "HEAD"]), local_tip);
    assert_eq!(
        local.repo.snapshot().expect("snapshot").operation,
        None,
        "a refused plain pull must not start an operation"
    );
    assert_eq!(
        git_text(root, &["rev-parse", &format!("refs/remotes/origin/{}", local.branch)]),
        peer_tip
    );
}

#[test]
fn push_sets_upstream_on_first_push_and_rejects_bad_states() {
    let remote = BareRemote::new("push-remote");
    let fixture = Fixture::new("push-local");
    let root = fixture.path();
    let branch = fixture.branch.clone();
    write_text(root, "a.txt", "one\n");
    commit_all(root, "first commit");
    git(root, &["remote", "add", "origin", &remote.url()]);

    // Detached HEAD is rejected before any network I/O.
    git(root, &["checkout", "-q", "--detach", "HEAD"]);
    assert_eq!(
        fixture.repo.push().expect_err("detached HEAD").kind,
        GitErrorKind::DetachedHead
    );
    git(root, &["checkout", "-q", &branch]);

    // First push has no upstream: -u origin <branch> sets one up.
    fixture.repo.push().expect("first push");
    assert_eq!(remote.tip(&branch), git_text(root, &["rev-parse", "HEAD"]));
    assert_eq!(
        git_text(
            root,
            &[
                "rev-parse",
                "--symbolic-full-name",
                &format!("{branch}@{{upstream}}"),
            ],
        ),
        format!("refs/remotes/origin/{branch}")
    );
    assert!(fixture
        .repo
        .snapshot()
        .expect("snapshot")
        .remote_branches
        .iter()
        .any(|b| b.full_name == format!("origin/{branch}")));

    // Later pushes use the configured upstream.
    write_text(root, "a.txt", "two\n");
    commit_all(root, "second commit");
    fixture.repo.push().expect("second push");
    assert_eq!(remote.tip(&branch), git_text(root, &["rev-parse", "HEAD"]));

    // No remote at all is an actionable error.
    let no_remote = Fixture::new("push-no-remote");
    write_text(no_remote.path(), "a.txt", "solo\n");
    commit_all(no_remote.path(), "base");
    let err = no_remote.repo.push().expect_err("no remote");
    assert_eq!(err.kind, GitErrorKind::Network);
    assert!(err.message.to_lowercase().contains("remote"));

    // A sole remote is used even when it is not named origin.
    let solo_remote = BareRemote::new("push-solo-remote");
    let solo = Fixture::new("push-solo");
    write_text(solo.path(), "a.txt", "solo\n");
    commit_all(solo.path(), "solo commit");
    git(
        solo.path(),
        &["remote", "add", "upstream", &solo_remote.url()],
    );
    solo.repo.push().expect("push to sole remote");
    assert!(solo_remote.has_branch(&solo.branch));

    // Multiple remotes without origin are ambiguous.
    let other_remote = BareRemote::new("push-other-remote");
    let multi = Fixture::new("push-multi");
    write_text(multi.path(), "a.txt", "multi\n");
    commit_all(multi.path(), "multi commit");
    git(
        multi.path(),
        &["remote", "add", "upstream", &solo_remote.url()],
    );
    git(
        multi.path(),
        &["remote", "add", "backup", &other_remote.url()],
    );
    let err = multi.repo.push().expect_err("ambiguous remote");
    assert_eq!(err.kind, GitErrorKind::Network);
    assert!(
        err.message.to_lowercase().contains("origin"),
        "error must suggest configuring origin: {}",
        err.message
    );

    // A remote that is ahead rejects the push as non-fast-forward.
    let ff_remote = BareRemote::new("push-nff-remote");
    let base = Fixture::new("push-nff-local");
    write_text(base.path(), "nff.txt", "base\n");
    commit_all(base.path(), "base");
    write_text(base.path(), "nff.txt", "local second\n");
    commit_all(base.path(), "local second");
    git(
        base.path(),
        &["remote", "add", "origin", &ff_remote.url()],
    );
    git(
        base.path(),
        &["push", "-q", "-u", "origin", &base.branch],
    );
    let peer = clone_remote(&ff_remote.url(), "push-nff-peer");
    write_text(peer.path(), "nff.txt", "peer wins\n");
    let peer_tip = commit_all(peer.path(), "peer wins");
    git(peer.path(), &["push", "-q", "origin", &base.branch]);
    git(base.path(), &["reset", "-q", "--hard", "HEAD~1"]);

    let err = base.repo.push().expect_err("non-fast-forward push");
    assert_eq!(err.kind, GitErrorKind::Network, "{err:?}");
    let message = err.message.to_lowercase();
    assert!(
        message.contains("newer") || message.contains("pull"),
        "error must tell the user to integrate remote changes: {}",
        err.message
    );
    assert_eq!(ff_remote.tip(&base.branch), peer_tip);
}

// ---------------------------------------------------------------------------
// GIT-89 — safe force push and remote tag operations
// ---------------------------------------------------------------------------

/// Add a local edit and amend the published commit, without fetching.
fn amend_head(root: &std::path::Path, file: &str, content: &str) {
    write_text(root, file, content);
    git(root, &["add", "-A"]);
    git(root, &["commit", "-q", "--amend", "-m", "rewritten history"]);
}

#[test]
fn force_with_lease_rewrites_an_amended_push_but_a_normal_push_fails() {
    let (remote, local) = local_with_bare_remote("push-lease");
    let root = local.path();
    let branch = local.branch.clone();
    let published = git_text(root, &["rev-parse", "HEAD"]);
    assert_eq!(remote.tip(&branch), published);

    amend_head(root, "base.txt", "amended locally\n");
    let rewritten = git_text(root, &["rev-parse", "HEAD"]);
    assert_ne!(rewritten, published);

    // A plain push is rejected: the remote would lose the published commit.
    let err = local.repo.push().expect_err("non-fast-forward push");
    assert_eq!(err.kind, GitErrorKind::Network, "{err:?}");
    assert_eq!(remote.tip(&branch), published, "remote must be untouched");

    // The lease allows the rewrite because our tracking ref still matches the
    // remote (nobody else published in the meantime).
    local
        .repo
        .push_repo(&PushOptions {
            force_with_lease: true,
            ..PushOptions::default()
        })
        .expect("force-with-lease push");
    assert_eq!(remote.tip(&branch), rewritten);
}

#[test]
fn force_with_lease_refuses_to_overwrite_an_unseen_remote_commit() {
    let (remote, local) = local_with_bare_remote("push-lease-unseen");
    let root = local.path();
    let branch = local.branch.clone();

    // A teammate publishes a commit. The local clone deliberately does NOT
    // fetch, so its tracking ref still points at the old remote tip.
    let peer = clone_remote(&remote.url(), "push-lease-unseen-peer");
    write_text(peer.path(), "peer.txt", "from the peer\n");
    let peer_tip = commit_all(peer.path(), "peer commit");
    git(peer.path(), &["push", "-q", "origin", &branch]);

    amend_head(root, "base.txt", "local rewrite\n");

    let err = local
        .repo
        .push_repo(&PushOptions {
            force_with_lease: true,
            ..PushOptions::default()
        })
        .expect_err("lease must protect the unseen commit");
    assert_eq!(err.kind, GitErrorKind::Network, "{err:?}");
    assert_eq!(
        remote.tip(&branch),
        peer_tip,
        "unseen remote commit must survive"
    );
}

#[test]
fn push_tag_and_delete_remote_tag_only_touch_tag_refs() {
    let (remote, local) = local_with_bare_remote("push-tag");
    let root = local.path();
    let branch = local.branch.clone();
    let branch_tip = git_text(root, &["rev-parse", &format!("refs/heads/{branch}")]);
    git(root, &["tag", "v1"]);

    // A remote branch with the exact same name as the tag makes the explicit
    // :refs/tags/v1 refspec observable: a bare-name deletion would kill it.
    git(root, &["push", "-q", "origin", &format!("{branch}:v1")]);
    let remote_branch_v1_tip = remote.tip("v1");
    assert!(
        remote.has_branch("v1"),
        "remote branch v1 must exist for this test"
    );

    let output = local.repo.push_tag("origin", "v1").expect("publish tag");
    assert!(
        output.contains("v1") || output.is_empty(),
        "push output should mention the tag: {output:?}"
    );
    assert!(
        git_allow_fail(
            Path::new(&remote.url()),
            &["show-ref", "--verify", "--quiet", "refs/tags/v1"],
        )
        .status
        .success(),
        "tag must exist on the bare remote"
    );

    local
        .repo
        .delete_remote_tag("origin", "v1")
        .expect("delete remote tag");
    assert!(
        !git_allow_fail(
            Path::new(&remote.url()),
            &["show-ref", "--verify", "--quiet", "refs/tags/v1"],
        )
        .status
        .success(),
        "remote tag must be gone"
    );

    // Neither operation touched local tags or local branches.
    assert!(
        git_allow_fail(root, &["show-ref", "--verify", "--quiet", "refs/tags/v1"])
            .status
            .success(),
        "local tag must remain"
    );
    assert_eq!(
        git_text(root, &["rev-parse", &format!("refs/heads/{branch}")]),
        branch_tip,
        "local branch must be untouched"
    );
    assert!(
        remote.has_branch(&branch),
        "remote branch must be untouched"
    );
    assert!(
        remote.has_branch("v1"),
        "delete_remote_tag must not delete the same-named remote branch refs/heads/v1"
    );
    assert_eq!(
        remote.tip("v1"),
        remote_branch_v1_tip,
        "refs/heads/v1 must be byte-for-byte unchanged"
    );

    // Invalid inputs are rejected before any push happens.
    assert_eq!(
        local
            .repo
            .push_tag("origin", "--delete")
            .expect_err("option-like tag")
            .kind,
        GitErrorKind::Other
    );
    assert_eq!(
        local
            .repo
            .delete_remote_tag("--upload-pack=x", "v1")
            .expect_err("option-like remote")
            .kind,
        GitErrorKind::Network
    );
    assert_eq!(
        local
            .repo
            .push_tag("missing-remote", "v1")
            .expect_err("unknown remote")
            .kind,
        GitErrorKind::Network
    );
}

// ---------------------------------------------------------------------------
// GIT-61 — scoped/paginated history, on-demand commit and branch detail
// ---------------------------------------------------------------------------

#[test]
fn history_pages_and_on_detail_queries_work_across_the_public_api() {
    let fixture = Fixture::new("history-pagination");
    let root = fixture.path();
    let repo = &fixture.repo;
    write_text(root, "a.txt", "first\n");
    let first = commit_all(root, "first");
    git(root, &["tag", "v1", &first]);

    // A side branch holds a commit unreachable from the current branch.
    git(root, &["checkout", "-q", "-b", "side"]);
    write_text(root, "side.txt", "side only\n");
    let side = commit_all(root, "side only");
    git(root, &["checkout", "-q", &fixture.branch]);
    write_text(root, "b.txt", "second\n");
    let second = commit_all(root, "second");
    write_text(root, "c.txt", "third\n");
    let third = commit_all(root, "third");

    let snapshot = repo
        .snapshot_with_options(&SnapshotOptions {
            limit: Some(2),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(snapshot.history_scope, HistoryScope::CurrentBranch);
    assert_eq!(snapshot.history_limit, 2);
    assert_eq!(snapshot.commits.len(), 2);
    assert!(snapshot.has_more_commits);
    assert_eq!(snapshot.history_anchor.as_deref(), Some(third.as_str()));
    assert!(!snapshot.decorations.contains_key(&first));
    assert!(snapshot.decorations.contains_key(&third));

    let page = repo
        .walk_history_page(&HistoryOptions {
            scope: Some(HistoryScope::AllRefs),
            limit: Some(20),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(page.scope, HistoryScope::AllRefs);
    assert_eq!(page.anchor, None);
    assert!(page.commits.iter().any(|commit| commit.hash == second));
    assert!(page.commits.iter().any(|commit| commit.hash == side));

    let detail = repo
        .commit_detail(&side)
        .unwrap()
        .expect("off-page commit detail");
    assert_eq!(detail.subject, "side only");

    git(root, &["checkout", "-q", "side"]);
    write_text(root, "side-later.txt", "later side work\n");
    let unmerged_head = commit_all(root, "later side work");
    git(root, &["checkout", "-q", &fixture.branch]);
    let info = repo.branch_delete_info("side").unwrap();
    assert_eq!(info.name, "side");
    assert!(!info.is_merged);
    assert_eq!(info.unmerged_count, 2);
    assert!(!info.has_remote);
    let _ = unmerged_head;
}

// ---------------------------------------------------------------------------
// GIT-76 — merge, rebase, rename and conflict recovery
// ---------------------------------------------------------------------------

fn parent_count(root: &Path) -> usize {
    let line = git_text(root, &["rev-list", "--parents", "-n", "1", "HEAD"]);
    line.split_whitespace().count().saturating_sub(1)
}

#[test]
fn merge_branch_fast_forward_no_ff_and_rename() {
    let fixture = Fixture::new("merge-ops");
    let root = fixture.path();
    let repo = &fixture.repo;
    let base = fixture.initial_commit();

    write_text(root, "feature.txt", "feature work\n");
    git(root, &["checkout", "-q", "-b", "feature"]);
    commit_all(root, "Feature work");
    git(root, &["checkout", "-q", &fixture.branch]);

    // Fast-forward: no merge commit, the tip is the feature tip.
    repo.merge_branch("feature", false).unwrap();
    assert_eq!(parent_count(root), 1);
    assert_eq!(git_text(root, &["log", "-1", "--format=%s"]), "Feature work");
    assert_eq!(repo.current_operation().unwrap(), None);

    // --no-ff: a real two-parent merge commit.
    git(root, &["checkout", "-qB", &fixture.branch, &base]);
    repo.merge_branch("feature", true).unwrap();
    assert_eq!(parent_count(root), 2);
    assert!(git_text(root, &["log", "-1", "--format=%s"])
        .to_lowercase()
        .contains("merge"));

    // Rename validates both names and updates the checked-out refs.
    repo.rename_branch("feature", "feature/renamed").unwrap();
    let branches = repo.list_branches().unwrap();
    assert!(find_branch(&branches, "feature/renamed").is_active == false);
    assert!(!branches.iter().any(|b| b.name == "feature"));
    assert_eq!(repo.head_info().unwrap().branch.as_deref(), Some(fixture.branch.as_str()));

    assert_eq!(
        repo.rename_branch("missing", "x").unwrap_err().kind,
        GitErrorKind::BranchNotFound
    );
    assert_ne!(
        repo.rename_branch("feature/renamed", "bad..name").unwrap_err().kind,
        GitErrorKind::GitCommand
    );
    assert_eq!(
        repo.rename_branch("feature/renamed", "-dash").unwrap_err().kind,
        GitErrorKind::BranchNotFound
    );
    assert_eq!(
        repo.merge_branch("no-such-branch", false).unwrap_err().kind,
        GitErrorKind::BranchNotFound
    );
    assert_eq!(
        repo.rebase_branch("-oops").unwrap_err().kind,
        GitErrorKind::BranchNotFound
    );
}

#[test]
fn merge_conflict_abort_then_resolve_and_continue() {
    let fixture = Fixture::new("merge-conflict");
    let root = fixture.path();
    let repo = &fixture.repo;
    write_text(root, "file.txt", "base\n");
    commit_all(root, "base");

    git(root, &["checkout", "-q", "-b", "feature"]);
    write_text(root, "file.txt", "theirs\n");
    commit_all(root, "theirs");
    git(root, &["checkout", "-q", &fixture.branch]);
    write_text(root, "file.txt", "ours\n");
    commit_all(root, "ours");

    let err = repo.merge_branch("feature", false).expect_err("conflict");
    assert_eq!(err.kind, GitErrorKind::Conflict);
    let snap = repo.snapshot().unwrap();
    assert_eq!(snap.operation, Some(RepoOperation::Merge));
    assert!(snap.status.as_ref().unwrap().has_conflicts);

    repo.abort_operation().unwrap();
    assert_eq!(repo.current_operation().unwrap(), None);
    assert_eq!(read_text(root, "file.txt"), "ours\n");

    // Conflict again, resolve + stage, then continue with GIT_EDITOR=true.
    assert_eq!(
        repo.merge_branch("feature", false).unwrap_err().kind,
        GitErrorKind::Conflict
    );
    write_text(root, "file.txt", "resolved\n");
    repo.stage_files(&["file.txt".to_string()]).unwrap();
    assert!(!repo.worktree_status().unwrap().has_conflicts);
    repo.continue_operation().unwrap();
    assert_eq!(repo.current_operation().unwrap(), None);
    assert_eq!(read_text(root, "file.txt"), "resolved\n");
    assert!(git_text(root, &["log", "-1", "--format=%s"])
        .to_lowercase()
        .contains("merge"));
    assert_eq!(parent_count(root), 2);

    // Nothing left to continue or abort.
    assert!(repo.continue_operation().is_err());
    assert!(repo.abort_operation().is_err());
}

#[test]
fn rebase_conflict_abort_then_resolve_and_continue() {
    let fixture = Fixture::new("rebase-conflict");
    let root = fixture.path();
    let repo = &fixture.repo;
    write_text(root, "file.txt", "a\nb\nc\n");
    commit_all(root, "base");

    git(root, &["checkout", "-q", "-b", "feature"]);
    write_text(root, "file.txt", "a\ntheirs\nc\n");
    commit_all(root, "theirs");
    git(root, &["checkout", "-q", &fixture.branch]);
    write_text(root, "file.txt", "a\nours\nc\n");
    commit_all(root, "ours");

    let err = repo.rebase_branch("feature").expect_err("conflict");
    assert_eq!(err.kind, GitErrorKind::Conflict);
    assert_eq!(repo.current_operation().unwrap(), Some(RepoOperation::Rebase));

    repo.abort_operation().unwrap();
    assert_eq!(repo.current_operation().unwrap(), None);
    assert_eq!(read_text(root, "file.txt"), "a\nours\nc\n");

    assert_eq!(
        repo.rebase_branch("feature").unwrap_err().kind,
        GitErrorKind::Conflict
    );
    write_text(root, "file.txt", "a\nresolved\nc\n");
    repo.stage_files(&["file.txt".to_string()]).unwrap();
    repo.continue_operation().unwrap();
    assert_eq!(repo.current_operation().unwrap(), None);
    assert_eq!(read_text(root, "file.txt"), "a\nresolved\nc\n");
    assert_eq!(repo.head_info().unwrap().branch.as_deref(), Some(fixture.branch.as_str()));
}

#[test]
fn cherry_pick_and_revert_conflicts_continue_and_abort() {
    let fixture = Fixture::new("sequencer-ops");
    let root = fixture.path();
    let repo = &fixture.repo;

    // Cherry-pick conflict: started via git CLI (there is no UI command for it)
    // but recovered through the shared continue/abort operations.
    write_text(root, "file.txt", "base\n");
    commit_all(root, "base");
    git(root, &["checkout", "-q", "-b", "feature"]);
    write_text(root, "file.txt", "theirs\n");
    commit_all(root, "theirs");
    git(root, &["checkout", "-q", &fixture.branch]);
    write_text(root, "file.txt", "ours\n");
    commit_all(root, "ours");
    git_allow_fail(root, &["cherry-pick", "feature"]);
    assert_eq!(repo.current_operation().unwrap(), Some(RepoOperation::CherryPick));
    repo.abort_operation().unwrap();
    assert_eq!(repo.current_operation().unwrap(), None);

    // Revert conflict: revert a commit whose target line changed afterwards.
    write_text(root, "file.txt", "one\n");
    commit_all(root, "one");
    write_text(root, "file.txt", "two\n");
    let target = commit_all(root, "two");
    write_text(root, "file.txt", "three\n");
    commit_all(root, "three");
    git_allow_fail(root, &["revert", "--no-edit", &target]);
    assert_eq!(repo.current_operation().unwrap(), Some(RepoOperation::Revert));

    write_text(root, "file.txt", "resolved\n");
    repo.stage_files(&["file.txt".to_string()]).unwrap();
    repo.continue_operation().unwrap();
    assert_eq!(repo.current_operation().unwrap(), None);
    assert!(git_text(root, &["log", "-1", "--format=%s"])
        .to_lowercase()
        .contains("revert"));
}
// GIT-75 — compare any two commits or branches through the public API
// ---------------------------------------------------------------------------

#[test]
fn compare_endpoints_resolve_revisions_and_honor_two_vs_three_dot() {
    let fixture = Fixture::new("compare-branches");
    let root = fixture.path();
    let repo = GitRepo::open(root).unwrap();

    write_text(root, "shared.txt", "base\n");
    let _base = commit_all(root, "base");

    git(root, &["checkout", "-q", "-b", "topic"]);
    write_text(root, "topic.txt", "topic work\n");
    write_text(root, "shared.txt", "topic edit\n");
    let topic = commit_all(root, "topic work");

    git(root, &["checkout", "-q", &fixture.branch]);
    write_text(root, "trunk.txt", "trunk work\n");
    let trunk = commit_all(root, "trunk work");

    // Two-dot sees both tips; three-dot starts at the merge base and therefore
    // only reports what the target branch introduced.
    let two = repo.get_compare_files(&trunk, &topic, false).unwrap();
    assert_eq!(two.len(), 3);
    let three = repo.get_compare_files(&trunk, &topic, true).unwrap();
    assert_eq!(three.len(), 2);
    assert!(three.iter().any(|file| file.path == "topic.txt"));
    assert!(!three.iter().any(|file| file.path == "trunk.txt"));

    // Ref names resolve just as safely as full OIDs.
    let by_name = repo.get_compare_diff("HEAD", "topic", true).unwrap();
    assert!(by_name.iter().any(|file| file.path == "topic.txt"));

    // Literal pathspecs keep glob-looking file names exact.
    write_text(root, "q?.txt", "odd\n");
    let odd_commit = commit_all(root, "odd path");
    let one = repo
        .get_compare_file_diff(&trunk, &odd_commit, false, "q?.txt", None)
        .unwrap()
        .expect("odd path patch");
    assert_eq!(one.path, "q?.txt");

    // Injection attempts are rejected before git ever sees them.
    assert!(repo
        .get_compare_files("--output=/tmp/nope", &topic, false)
        .is_err());
    assert!(repo.get_compare_diff(&trunk, "missing-ref", true).is_err());
}

// GIT-73 — message/SHA/author/path search on the public paginated API
// ---------------------------------------------------------------------------

#[test]
fn history_search_filters_through_public_api() {
    let fixture = Fixture::new("history-search");
    let root = fixture.path();
    let repo = &fixture.repo;

    write_text(root, "a.txt", "a\n");
    git(root, &["add", "-A"]);
    let authored = git_command(root)
        .args(["commit", "-q", "-m", "Fix [GIT-60] issue"])
        .env("GIT_AUTHOR_NAME", "Ada Lovelace")
        .env("GIT_AUTHOR_EMAIL", "ada@example.com")
        .output()
        .expect("commit with custom author");
    assert!(authored.status.success(), "author commit failed");
    let first = git_text(root, &["rev-parse", "HEAD"]);
    write_text(root, "src/main.rs", "b\n");
    let second = commit_all(root, "other work");
    write_text(root, "c.txt", "c\n");
    let _third = commit_all(root, "Follow up [GIT-60]");

    // Regex characters are literal and matching ignores case.
    let grep = repo
        .walk_history_page(&HistoryOptions {
            query: Some("git-60".into()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(grep.commits.len(), 2);
    assert_eq!(grep.commits[0].subject, "Follow up [GIT-60]");

    let by_author = repo
        .walk_history_page(&HistoryOptions {
            author: Some("ADA".into()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(by_author.commits.len(), 1);
    assert_eq!(by_author.commits[0].hash, first);

    let by_sha = repo
        .walk_history_page(&HistoryOptions {
            query: Some(first[..10].to_string()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(by_sha.commits.len(), 1);
    assert_eq!(by_sha.commits[0].hash, first);

    let by_path = repo
        .walk_history_page(&HistoryOptions {
            path_filter: Some("src".into()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(by_path.commits.len(), 1);
    assert_eq!(by_path.commits[0].hash, second);

    // Filtered pages keep the same skip/limit/has-more contract.
    let first_page = repo
        .walk_history_page(&HistoryOptions {
            query: Some("git-60".into()),
            limit: Some(1),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(first_page.commits.len(), 1);
    assert!(first_page.has_more);
    let last_page = repo
        .walk_history_page(&HistoryOptions {
            query: Some("git-60".into()),
            limit: Some(1),
            skip: Some(1),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(last_page.commits.len(), 1);
    assert!(!last_page.has_more);
    assert_ne!(first_page.commits[0].hash, last_page.commits[0].hash);

    // The same filters travel on snapshots (the UI's first search page).
    let snapshot = repo
        .snapshot_with_options(&SnapshotOptions {
            query: Some("git-60".into()),
            include_status: Some(false),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(snapshot.commits.len(), 2);
    assert!(snapshot.status.is_none());
}
