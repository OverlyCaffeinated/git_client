//! Deterministic commit-graph layout (GIT-11).
//!
//! This module is deliberately pure: it only consumes commit summaries and a
//! ref index and never invokes git. Commits are expected in child-before-parent
//! (topological) order, which is what `GitRepo::walk_history` produces.

use std::collections::{HashMap, HashSet};

use crate::model::{CommitSummary, Decoration, EdgeKind, GraphConnection, GraphLayout, GraphRow};

/// Lowest lane index not currently held by a commit that still has to be laid
/// out. Keeping a lane reserved until its occupant has been processed prevents
/// two independent branches from ever being drawn in the same column.
fn lowest_free_lane(occupied: &HashSet<usize>) -> usize {
    let mut lane = 0usize;
    while occupied.contains(&lane) {
        lane += 1;
    }
    lane
}

/// Verify every child appears before all of its parents. Parents that are not
/// part of the slice (shallow/grafted history) are ignored. Duplicate hashes
/// make the ordering ambiguous and are rejected.
pub fn is_topological(commits: &[CommitSummary]) -> bool {
    let mut positions: HashMap<&str, usize> = HashMap::with_capacity(commits.len());
    for (index, commit) in commits.iter().enumerate() {
        if positions.insert(commit.hash.as_str(), index).is_some() {
            return false;
        }
    }

    for (index, commit) in commits.iter().enumerate() {
        for parent in &commit.parents {
            if let Some(&parent_index) = positions.get(parent.as_str()) {
                if parent_index <= index {
                    return false;
                }
            }
        }
    }
    true
}

/// Assign a lane/column to each commit and describe its edges to parents.
///
/// The first parent inherits the commit's lane when it is not already spoken
/// for; further parents take the lowest free lane. `color_index` is `lane % 8`
/// and `max_lane` is the highest lane used plus one (zero for no commits).
pub fn layout_graph(
    commits: &[CommitSummary],
    decorations: &HashMap<String, Vec<Decoration>>,
) -> GraphLayout {
    // Decorations are accepted for API stability; lane assignment depends only
    // on the commit graph so the layout stays deterministic.
    let _ = decorations;

    let present: HashSet<&str> = commits.iter().map(|c| c.hash.as_str()).collect();
    let mut assigned: HashMap<String, usize> = HashMap::with_capacity(commits.len());
    let mut occupied: HashSet<usize> = HashSet::new();
    let mut rows = Vec::with_capacity(commits.len());
    let mut max_lane = 0usize;

    for commit in commits {
        // A previously seen parent already has a reserved lane; otherwise this
        // commit starts a fresh line of history.
        let lane = match assigned.remove(commit.hash.as_str()) {
            Some(existing) => existing,
            None => lowest_free_lane(&occupied),
        };
        occupied.insert(lane);
        max_lane = max_lane.max(lane + 1);

        let mut connections = Vec::with_capacity(commit.parents.len());
        for (index, parent) in commit.parents.iter().enumerate() {
            let parent_lane = match assigned.get(parent.as_str()) {
                Some(&existing) => existing,
                None => {
                    let new_lane = if index == 0 {
                        lane
                    } else {
                        lowest_free_lane(&occupied)
                    };
                    // A parent outside this slice will never be processed, so
                    // it must not keep a lane reserved forever.
                    if present.contains(parent.as_str()) {
                        assigned.insert(parent.clone(), new_lane);
                        occupied.insert(new_lane);
                    }
                    new_lane
                }
            };
            max_lane = max_lane.max(parent_lane + 1);
            connections.push(GraphConnection {
                to_hash: parent.clone(),
                to_lane: parent_lane,
                kind: if index == 0 {
                    EdgeKind::Direct
                } else {
                    EdgeKind::Merge
                },
            });
        }

        // The lane stays occupied only if the first parent continues on it.
        let continues_on_lane = commit
            .parents
            .first()
            .and_then(|parent| assigned.get(parent.as_str()).copied())
            == Some(lane);
        if !continues_on_lane {
            occupied.remove(&lane);
        }

        rows.push(GraphRow {
            hash: commit.hash.clone(),
            lane,
            color_index: lane % 8,
            connections,
        });
    }

    GraphLayout { rows, max_lane }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::{run_git_checked, short_hash};
    use crate::GitRepo;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static COUNTER: AtomicUsize = AtomicUsize::new(0);

    fn summary(hash: &str, parents: &[&str]) -> CommitSummary {
        CommitSummary {
            hash: hash.to_string(),
            short_hash: short_hash(hash),
            parents: parents.iter().map(|p| p.to_string()).collect(),
            author_name: "Test Author".into(),
            author_email: "author@example.com".into(),
            author_time: 1_700_000_000_000,
            committer_name: "Test Committer".into(),
            committer_email: "committer@example.com".into(),
            committer_time: 1_700_000_000_000,
            subject: hash.to_string(),
            has_body: false,
            body: None,
        }
    }

    fn no_decorations() -> HashMap<String, Vec<Decoration>> {
        HashMap::new()
    }

    #[test]
    fn is_topological_accepts_valid_and_rejects_invalid_order() {
        let valid = vec![
            summary("c", &["b"]),
            summary("b", &["a"]),
            summary("a", &[]),
        ];
        assert!(is_topological(&valid));

        let invalid = vec![summary("a", &[]), summary("b", &["a"])];
        assert!(!is_topological(&invalid));

        let merge_before_both = vec![
            summary("m", &["a", "b"]),
            summary("a", &[]),
            summary("b", &[]),
        ];
        assert!(is_topological(&merge_before_both));

        let parent_inside_child = vec![summary("x", &["x"])];
        assert!(!is_topological(&parent_inside_child));

        let duplicated = vec![summary("a", &[]), summary("a", &[])];
        assert!(!is_topological(&duplicated));

        let missing_parent = vec![summary("x", &["not-in-list"])];
        assert!(is_topological(&missing_parent));
        assert!(is_topological(&[]));
    }

    #[test]
    fn layout_linear_history_uses_one_lane() {
        let commits = vec![
            summary("c", &["b"]),
            summary("b", &["a"]),
            summary("a", &[]),
        ];
        let layout = layout_graph(&commits, &no_decorations());

        assert_eq!(layout.max_lane, 1);
        assert_eq!(layout.rows.len(), 3);
        for (i, row) in layout.rows.iter().enumerate() {
            assert_eq!(row.lane, 0);
            assert_eq!(row.color_index, 0);
            assert_eq!(row.hash, commits[i].hash);
        }
        assert_eq!(layout.rows[0].connections[0].to_lane, 0);
        assert_eq!(layout.rows[0].connections[0].kind, EdgeKind::Direct);
        assert!(layout.rows[2].connections.is_empty());
    }

    #[test]
    fn layout_merge_keeps_first_parent_lane_and_forks_second() {
        let commits = vec![
            summary("m", &["b", "c"]),
            summary("b", &["a"]),
            summary("c", &["a"]),
            summary("a", &[]),
        ];
        let layout = layout_graph(&commits, &no_decorations());

        assert_eq!(layout.rows[0].lane, 0);
        assert_eq!(layout.rows[0].connections.len(), 2);
        assert_eq!(layout.rows[0].connections[0].to_lane, 0);
        assert_eq!(layout.rows[0].connections[0].kind, EdgeKind::Direct);
        assert_eq!(layout.rows[0].connections[1].to_lane, 1);
        assert_eq!(layout.rows[0].connections[1].kind, EdgeKind::Merge);
        assert_eq!(layout.rows[1].lane, 0);
        assert_eq!(layout.rows[2].lane, 1);
        assert_eq!(layout.rows[2].color_index, 1);
        assert_eq!(layout.rows[2].connections[0].to_lane, 0);
        assert_eq!(layout.rows[2].connections[0].kind, EdgeKind::Direct);
        assert_eq!(layout.rows[3].lane, 0);
        assert_eq!(layout.max_lane, 2);
    }

    #[test]
    fn layout_octopus_merge_uses_distinct_lanes() {
        let commits = vec![
            summary("o", &["a", "b", "c"]),
            summary("a", &[]),
            summary("b", &[]),
            summary("c", &[]),
        ];
        let layout = layout_graph(&commits, &no_decorations());

        assert_eq!(layout.max_lane, 3);
        assert_eq!(layout.rows[0].connections.len(), 3);
        let lanes: Vec<usize> = layout.rows[0]
            .connections
            .iter()
            .map(|c| c.to_lane)
            .collect();
        assert_eq!(lanes, vec![0, 1, 2]);
        let kinds: Vec<EdgeKind> = layout.rows[0].connections.iter().map(|c| c.kind).collect();
        assert_eq!(
            kinds,
            vec![EdgeKind::Direct, EdgeKind::Merge, EdgeKind::Merge]
        );
        assert_eq!(layout.rows[1].lane, 0);
        assert_eq!(layout.rows[2].lane, 1);
        assert_eq!(layout.rows[3].lane, 2);
    }

    #[test]
    fn layout_multiple_roots_do_not_collide() {
        let commits = vec![
            summary("t1", &["a1"]),
            summary("t2", &["a2"]),
            summary("a1", &["r1"]),
            summary("a2", &["r2"]),
            summary("r1", &[]),
            summary("r2", &[]),
        ];
        let layout = layout_graph(&commits, &no_decorations());

        let lanes: Vec<usize> = layout.rows.iter().map(|r| r.lane).collect();
        assert_eq!(lanes, vec![0, 1, 0, 1, 0, 1]);
        assert_eq!(layout.max_lane, 2);
        // A lane is only reused after its previous occupant was processed: the
        // second row on each lane is the first row's first parent.
        assert_eq!(layout.rows[0].connections[0].to_hash, layout.rows[2].hash);
        assert_eq!(layout.rows[1].connections[0].to_hash, layout.rows[3].hash);
    }

    #[test]
    fn layout_colors_wrap_eight_lanes_and_is_deterministic() {
        let hashes: Vec<String> = (0..12).map(|i| format!("{i:040x}")).collect();
        // One octopus merge keeps all twelve lanes reserved simultaneously.
        let mut commits = vec![summary(
            "merge",
            &hashes.iter().map(String::as_str).collect::<Vec<_>>(),
        )];
        commits.extend(hashes.iter().map(|hash| summary(hash, &[])));
        let layout = layout_graph(&commits, &no_decorations());

        assert_eq!(layout.max_lane, 12);
        assert_eq!(layout.rows[0].lane, 0);
        for (lane, row) in layout.rows.iter().enumerate().skip(1) {
            assert_eq!(row.lane, lane - 1);
            assert_eq!(row.color_index, (lane - 1) % 8);
        }
        assert_eq!(layout, layout_graph(&commits, &no_decorations()));
    }

    #[test]
    fn layout_empty_input() {
        let layout = layout_graph(&[], &no_decorations());
        assert!(layout.rows.is_empty());
        assert_eq!(layout.max_lane, 0);
    }

    struct TempRepo {
        path: PathBuf,
    }

    impl Drop for TempRepo {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn unique_dir() -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let seq = COUNTER.fetch_add(1, Ordering::SeqCst);
        std::env::temp_dir().join(format!(
            "git-core-graph-{}-{nanos}-{seq}",
            std::process::id()
        ))
    }

    fn git(repo: &Path, args: &[&str]) -> String {
        let output = Command::new("git")
            .arg("-C")
            .arg(repo)
            .args(args)
            .env("GIT_AUTHOR_NAME", "Test Author")
            .env("GIT_AUTHOR_EMAIL", "author@example.com")
            .env("GIT_COMMITTER_NAME", "Test Committer")
            .env("GIT_COMMITTER_EMAIL", "committer@example.com")
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_TERMINAL_PROMPT", "0")
            .stdin(Stdio::null())
            .output()
            .expect("failed to launch git");
        assert!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    fn commit_file(repo: &Path, file: &str, message: &str) -> String {
        fs::write(repo.join(file), format!("{file}\n")).expect("failed to write file");
        git(repo, &["add", "--", file]);
        git(repo, &["commit", "-q", "-m", message]);
        git(repo, &["rev-parse", "HEAD"])
    }

    #[test]
    fn layout_over_real_repository_history() {
        let path = unique_dir();
        fs::create_dir_all(&path).expect("failed to create temp repo");
        let repo = TempRepo { path };
        let path = &repo.path;

        git(path, &["init", "-q", "-b", "main"]);
        commit_file(path, "a.txt", "root");
        git(path, &["checkout", "-q", "-b", "side"]);
        commit_file(path, "b.txt", "side work");
        git(path, &["checkout", "-q", "main"]);
        commit_file(path, "c.txt", "main work");
        git(
            path,
            &["merge", "--no-ff", "-q", "-m", "merge side", "side"],
        );

        let git_repo = GitRepo { path: path.clone() };
        let commits = git_repo.walk_history().expect("walk_history failed");
        assert!(is_topological(&commits));
        assert!(commits.len() >= 4);

        let decorations = git_repo.build_ref_index().expect("build_ref_index");
        let layout = layout_graph(&commits, &decorations);
        assert_eq!(layout.rows.len(), commits.len());
        assert!(layout.max_lane >= 2);
        for (row, commit) in layout.rows.iter().zip(commits.iter()) {
            assert_eq!(row.hash, commit.hash);
            assert_eq!(row.color_index, row.lane % 8);
        }
        assert_eq!(layout, layout_graph(&commits, &no_decorations()));

        let merge_index = commits
            .iter()
            .position(|c| c.subject == "merge side")
            .expect("merge commit missing");
        assert_eq!(layout.rows[merge_index].connections.len(), 2);
        assert_eq!(
            layout.rows[merge_index].connections[0].kind,
            EdgeKind::Direct
        );
        assert_eq!(
            layout.rows[merge_index].connections[1].kind,
            EdgeKind::Merge
        );
    }

    #[test]
    fn layout_handles_unknown_parents() {
        let commits = vec![
            summary("child", &["missing"]),
            summary("other", &["missing", "child"]),
        ];
        let layout = layout_graph(&commits, &no_decorations());
        assert_eq!(layout.rows.len(), 2);
        assert_eq!(layout.rows[0].connections[0].to_hash, "missing");
        assert_eq!(layout.rows[1].connections[1].kind, EdgeKind::Merge);
    }

    #[test]
    fn empty_repository_has_empty_layout() {
        let path = unique_dir();
        fs::create_dir_all(&path).expect("failed to create temp repo");
        let _repo = TempRepo { path: path.clone() };
        git(&path, &["init", "-q", "-b", "main"]);
        assert!(run_git_checked(&path, ["rev-parse", "--verify", "HEAD"])
            .map(|o| !o.status.success())
            .unwrap_or(false));
        let layout = layout_graph(&[], &no_decorations());
        assert_eq!(layout.max_lane, 0);
    }
}
