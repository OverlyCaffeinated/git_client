//! Synthetic large-repo / multi-branch regression tests (GIT-66).
//!
//! A single `git fast-import` process seeds 2,000 commits on the default
//! branch and 200 topic branches whose tips are not reachable from HEAD. This
//! keeps the fixture fast enough for every `cargo test --workspace` run while
//! exercising the paginated-history and watcher paths that used to degrade on
//! large repositories.

mod common;

use std::collections::HashSet;
use std::io::Write;
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant};

use common::{git, git_command, git_text, Fixture};
use git_core::{Decoration, HistoryOptions, HistoryScope, RepoWatcher, SnapshotOptions};

const MAIN_COMMITS: usize = 2000;
const TOPIC_BRANCHES: usize = 200;
const MAIN_START_TIME: u64 = 1_000_000_000;
// Topic commits are newer than every main commit so an `allRefs` first page
// deterministically surfaces them ahead of the older main history.
const TOPIC_START_TIME: u64 = 2_000_000_000;

/// Feed one `git fast-import` stream to a repository. All commits are created
/// by a single process instead of thousands of `git commit` subprocesses.
fn fast_import(root: &Path, stream: &str) {
    let mut child = git_command(root)
        .arg("fast-import")
        .arg("--quiet")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn git fast-import");
    child
        .stdin
        .take()
        .expect("fast-import stdin")
        .write_all(stream.as_bytes())
        .expect("write fast-import stream");
    let output = child.wait_with_output().expect("wait for fast-import");
    assert!(
        output.status.success(),
        "git fast-import failed:\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

/// Returns `(main hashes oldest-first, topic hashes)`.
fn seed_large_repo(fixture: &Fixture) -> (Vec<String>, Vec<String>) {
    let root = fixture.path();

    // Linear history on the checked-out branch, one unique blob per commit so
    // every hash is distinct.
    let mut stream = String::with_capacity(MAIN_COMMITS * 192);
    for index in 0..MAIN_COMMITS {
        let message = format!("main change {index}");
        let content = format!("line {index}\n");
        stream.push_str(&format!("commit refs/heads/{}\n", fixture.branch));
        stream.push_str(&format!("mark :{}\n", index + 1));
        stream.push_str(&format!(
            "committer Test Author <test.author@example.com> {} +0000\n",
            MAIN_START_TIME + index as u64
        ));
        stream.push_str(&format!("data {}\n{}\n", message.len(), message));
        if index > 0 {
            stream.push_str(&format!("from :{}\n", index));
        }
        stream.push_str("M 100644 inline counter.txt\n");
        stream.push_str(&format!("data {}\n{}\n", content.len(), content));
        stream.push('\n');
    }
    fast_import(root, &stream);

    let main_hashes: Vec<String> = git_text(root, &["rev-list", "--reverse", &fixture.branch])
        .lines()
        .map(str::to_owned)
        .collect();
    assert_eq!(main_hashes.len(), MAIN_COMMITS);

    // 200 commits that live only on their own branches, all forked from the
    // main tip. These are the commits an `allRefs` switch must surface.
    let main_tip = git_text(root, &["rev-parse", &fixture.branch]);
    let mut stream = String::with_capacity(TOPIC_BRANCHES * 224);
    for index in 0..TOPIC_BRANCHES {
        let message = format!("topic change {index}");
        let content = format!("topic {index}\n");
        stream.push_str(&format!("commit refs/heads/topic-{index:03}\n"));
        stream.push_str(&format!(
            "committer Test Author <test.author@example.com> {} +0000\n",
            TOPIC_START_TIME + index as u64
        ));
        stream.push_str(&format!("data {}\n{}\n", message.len(), message));
        stream.push_str(&format!("from {main_tip}\n"));
        stream.push_str("M 100644 inline topic.txt\n");
        stream.push_str(&format!("data {}\n{}\n", content.len(), content));
        stream.push('\n');
    }
    fast_import(root, &stream);

    let topic_hashes: Vec<String> = git_text(
        root,
        &[
            "for-each-ref",
            "--format=%(objectname)",
            "refs/heads/topic-*",
        ],
    )
    .lines()
    .map(str::to_owned)
    .collect();
    assert_eq!(topic_hashes.len(), TOPIC_BRANCHES);
    (main_hashes, topic_hashes)
}

#[test]
fn large_multi_branch_repo_stays_responsive_and_paginated() {
    let fixture = Fixture::new("large-repo");
    let root = fixture.path();
    let repo = &fixture.repo;
    let (main_hashes, topic_hashes) = seed_large_repo(&fixture);

    // --- Initial open: default limit 1000, current branch, fast and bounded.
    let started = Instant::now();
    let snapshot = repo
        .snapshot_with_options(&SnapshotOptions::default())
        .expect("default snapshot on a large repository");
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(5),
        "initial snapshot took {elapsed:?} with {MAIN_COMMITS} commits"
    );
    assert_eq!(snapshot.history_scope, HistoryScope::CurrentBranch);
    assert_eq!(snapshot.history_limit, 1000);
    assert_eq!(snapshot.commits.len(), 1000);
    assert!(snapshot.has_more_commits, "more than one page must exist");
    assert_eq!(snapshot.commits[0].hash, main_hashes[MAIN_COMMITS - 1]);

    // Decorations are trimmed to the returned commits (plus HEAD), never to
    // the 200 topic tips or the older 1,000 main commits.
    let first_page: HashSet<&str> = snapshot.commits.iter().map(|c| c.hash.as_str()).collect();
    for hash in snapshot.decorations.keys() {
        assert!(
            first_page.contains(hash.as_str()),
            "decoration leaked for off-page commit {hash}"
        );
    }
    let head = main_hashes[MAIN_COMMITS - 1].as_str();
    assert!(snapshot.decorations.contains_key(head));
    assert!(snapshot.decorations[head]
        .iter()
        .any(|decoration| matches!(decoration, Decoration::Head)));

    // --- Page 2: next disjoint slice of the same pinned tip.
    let page = repo
        .walk_history_page(&HistoryOptions {
            limit: Some(1000),
            skip: Some(1000),
            scope: Some(HistoryScope::CurrentBranch),
            anchor_hash: snapshot.history_anchor.clone(),
            ..Default::default()
        })
        .expect("second history page");
    assert_eq!(page.commits.len(), 1000);
    assert!(!page.has_more, "two pages cover the whole main branch");
    let second_page: HashSet<&str> = page.commits.iter().map(|c| c.hash.as_str()).collect();
    for hash in &second_page {
        assert!(
            !first_page.contains(hash),
            "duplicate hash {hash} across pages"
        );
    }
    assert_eq!(first_page.len() + second_page.len(), MAIN_COMMITS);

    // --- Scope toggle: AllRefs surfaces commits that only topic branches own.
    let all = repo
        .snapshot_with_options(&SnapshotOptions {
            scope: Some(HistoryScope::AllRefs),
            ..Default::default()
        })
        .expect("all-refs snapshot");
    assert_eq!(all.history_scope, HistoryScope::AllRefs);
    assert_eq!(all.commits.len(), 1000);
    assert!(all.has_more_commits);
    let all_hashes: HashSet<&str> = all.commits.iter().map(|c| c.hash.as_str()).collect();
    for hash in &topic_hashes {
        assert!(
            all_hashes.contains(hash.as_str()),
            "AllRefs page must include topic-only commit {hash}"
        );
    }
    assert!(!first_page.contains(topic_hashes[0].as_str()));

    // --- Watcher fingerprint stays cheap with 201 loose refs and is stable
    // until a ref actually changes.
    let watcher = RepoWatcher::new(root);
    let started = Instant::now();
    let fingerprint = watcher.fingerprint().expect("fingerprint with many refs");
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(2),
        "fingerprint took {elapsed:?} with {TOPIC_BRANCHES} loose refs"
    );
    assert_eq!(
        watcher.fingerprint().expect("repeat fingerprint"),
        fingerprint,
        "an unchanged repository has a stable fingerprint"
    );
    git(
        root,
        &["update-ref", "refs/heads/watcher-probe", &topic_hashes[0]],
    );
    assert_ne!(
        RepoWatcher::new(root)
            .fingerprint()
            .expect("fingerprint after ref change"),
        fingerprint,
        "adding a loose ref must be observable"
    );
}
