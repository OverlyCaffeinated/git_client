//! End-to-end tests (GIT-27) against real, hermetic temporary repositories.
//!
//! The six core workflows are exercised through the public `GitRepo` API that
//! the Tauri command layer calls, not through bespoke test-only code paths.

mod common;

use std::collections::HashMap;
use std::path::Path;

use common::{
    commit_all, git, git_text, read_text, set_local_identity, write_file, write_text, Fixture,
    TempDir, WithoutIdentity,
};
use git_core::{
    graph, BranchOptions, CommitOptions, CommitSummary, Decoration, FileStatus, GitErrorKind,
    GitRepo, LineOrigin,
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
    assert!(empty.status.staged.is_empty());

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
    assert!(snapshot.status.staged.is_empty());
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
        })
        .is_err());
    repo.unstage_all().unwrap();
    assert!(repo
        .commit(&CommitOptions {
            summary: "Valid summary".into(),
            description: String::new(),
        })
        .is_err());

    // Successful commit with a multi-paragraph message.
    repo.stage_all().unwrap();
    let before = repo.walk_history().unwrap().len();
    let committed = repo
        .commit(&CommitOptions {
            summary: "Batch changes".into(),
            description: "Detail line one\nDetail line two".into(),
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
    assert!(snapshot.status.staged.is_empty());
    assert!(snapshot.status.unstaged.is_empty());
    assert!(snapshot.status.untracked.is_empty());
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
        })
        .unwrap();
    assert_eq!(committed.subject, "With identity");
    assert_eq!(committed.author_name, common::TEST_NAME);
    assert_eq!(committed.author_email, common::TEST_EMAIL);
}
