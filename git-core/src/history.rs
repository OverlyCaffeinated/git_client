//! Commit history walking, reference decorations and commit inspection (GIT-10).
//!
//! Everything is derived from the installed `git` CLI. Records are separated by
//! an ASCII record separator (`0x1e`) and fields by a unit separator (`0x1f`),
//! which keeps multi-line commit messages intact without relying on a fragile
//! line-based format.

use std::collections::HashMap;

use crate::error::Result;
use crate::model::{CommitSummary, Decoration};
use crate::util::{parse_git_timestamp, run_git, run_git_checked, short_hash};
use crate::GitRepo;

const RECORD_SEP: char = '\u{1e}';
const FIELD_SEP: char = '\u{1f}';
const FIELD_COUNT: usize = 9;
const LOG_FORMAT: &str = "--format=%x1e%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%cn%x1f%ce%x1f%ct%x1f%B";
const REF_FORMAT: &str = "--format=%(refname)%00%(objectname)%00%(objecttype)%00%(upstream:short)%00%(*objectname)%00%(*objecttype)";

/// Minimal sanity check so a garbled record is skipped instead of leaking into
/// the UI as a bogus commit.
fn looks_like_hash(value: &str) -> bool {
    value.len() >= 7 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Split a raw commit message (`%B`) into its subject and its remaining body.
/// Leading blank lines in the body are dropped, interior blank lines are kept
/// so paragraphs and multi-line bodies survive intact.
fn split_message(raw: &str) -> (String, Option<String>) {
    let cleaned = raw.trim_end_matches(|c| c == '\n' || c == '\r');
    let mut lines = cleaned.lines();
    let subject = lines.next().unwrap_or("").to_string();
    let remainder: Vec<&str> = lines.collect();
    match remainder.iter().position(|line| !line.trim().is_empty()) {
        Some(start) => (subject, Some(remainder[start..].join("\n"))),
        None => (subject, None),
    }
}

/// Parse every well-formed record in a `git log` stdout buffer. Malformed
/// records are ignored; this function never panics on unexpected input.
fn parse_log_records(stdout: &[u8]) -> Vec<CommitSummary> {
    let text = String::from_utf8_lossy(stdout);
    let mut commits = Vec::new();

    for raw_record in text.split(RECORD_SEP) {
        let record = raw_record.trim_start_matches('\n').trim_end_matches('\n');
        if record.is_empty() {
            continue;
        }

        // `splitn` keeps any separator characters inside the final `%B` field.
        let fields: Vec<&str> = record.splitn(FIELD_COUNT, FIELD_SEP).collect();
        if fields.len() != FIELD_COUNT {
            continue;
        }

        let hash = fields[0].trim();
        if !looks_like_hash(hash) {
            continue;
        }

        let parents: Vec<String> = fields[1]
            .split_whitespace()
            .filter(|parent| looks_like_hash(parent))
            .map(str::to_string)
            .collect();
        let (subject, body) = split_message(fields[8]);

        commits.push(CommitSummary {
            hash: hash.to_string(),
            short_hash: short_hash(hash),
            parents,
            author_name: fields[2].to_string(),
            author_email: fields[3].to_string(),
            author_time: parse_git_timestamp(fields[4]),
            committer_name: fields[5].to_string(),
            committer_email: fields[6].to_string(),
            committer_time: parse_git_timestamp(fields[7]),
            subject,
            has_body: body.is_some(),
            body,
        });
    }

    commits
}

/// Deterministic ordering for the decoration badges attached to one commit.
fn decoration_sort_key(decoration: &Decoration) -> (u8, String, String) {
    match decoration {
        Decoration::Head => (0, String::new(), String::new()),
        Decoration::LocalBranch { name, upstream } => {
            (1, name.clone(), upstream.clone().unwrap_or_default())
        }
        Decoration::RemoteBranch { remote, name } => (2, remote.clone(), name.clone()),
        Decoration::Tag { name, .. } => (3, name.clone(), String::new()),
    }
}

fn push_decoration(
    index: &mut HashMap<String, Vec<Decoration>>,
    hash: impl Into<String>,
    decoration: Decoration,
) {
    index.entry(hash.into()).or_default().push(decoration);
}

impl GitRepo {
    /// Commits across ALL refs in topological + time order, child before
    /// parents. An unborn HEAD yields an empty list rather than an error.
    pub fn walk_history(&self) -> Result<Vec<CommitSummary>> {
        // `git log --all` may complain about an unborn HEAD even when other
        // refs exist, so check HEAD explicitly first.
        let head = run_git_checked(self.root(), ["rev-parse", "--verify", "HEAD"])?;
        if !head.status.success() {
            return Ok(Vec::new());
        }

        let output = run_git(
            self.root(),
            ["log", "--all", "--topo-order", "--date-order", LOG_FORMAT],
        )?;
        Ok(parse_log_records(&output.stdout))
    }

    /// Map commit hash -> typed decorations (Head/LocalBranch/RemoteBranch/Tag).
    pub fn build_ref_index(&self) -> Result<HashMap<String, Vec<Decoration>>> {
        let mut index: HashMap<String, Vec<Decoration>> = HashMap::new();

        // HEAD works for both a symbolic and a detached HEAD. An unborn HEAD
        // simply contributes no decoration.
        let head = run_git_checked(self.root(), ["rev-parse", "--verify", "HEAD"])?;
        if head.status.success() {
            let hash = String::from_utf8_lossy(&head.stdout).trim().to_string();
            if looks_like_hash(&hash) {
                push_decoration(&mut index, hash, Decoration::Head);
            }
        }

        let output = run_git(self.root(), ["for-each-ref", REF_FORMAT])?;
        let text = String::from_utf8_lossy(&output.stdout);

        for record in text.lines() {
            if record.is_empty() {
                continue;
            }
            let fields: Vec<&str> = record.split('\0').collect();
            if fields.len() < 6 {
                continue;
            }
            let refname = fields[0];
            let object = fields[1];
            let object_type = fields[2];
            if !looks_like_hash(object) {
                continue;
            }

            if let Some(name) = refname.strip_prefix("refs/heads/") {
                if name.is_empty() {
                    continue;
                }
                let upstream = fields[3];
                push_decoration(
                    &mut index,
                    object,
                    Decoration::LocalBranch {
                        name: name.to_string(),
                        upstream: if upstream.is_empty() {
                            None
                        } else {
                            Some(upstream.to_string())
                        },
                    },
                );
            } else if let Some(full_name) = refname.strip_prefix("refs/remotes/") {
                // `origin/HEAD` is a symbolic convenience ref, not a branch.
                let (remote, name) = match full_name.split_once('/') {
                    Some(parts) => parts,
                    None => continue,
                };
                if name.is_empty() || name == "HEAD" {
                    continue;
                }
                push_decoration(
                    &mut index,
                    object,
                    Decoration::RemoteBranch {
                        remote: remote.to_string(),
                        name: name.to_string(),
                    },
                );
            } else if let Some(name) = refname.strip_prefix("refs/tags/") {
                if name.is_empty() {
                    continue;
                }
                // `for-each-ref` already peeled annotated tags for us via
                // `%(*objectname)` / `%(*objecttype)`; no per-tag `rev-parse`
                // subprocess is needed.
                let (target, annotated) = if object_type == "commit" {
                    // Lightweight tag: points straight at a commit.
                    (object, false)
                } else if object_type == "tag" {
                    // Annotated tag (possibly nested): decorate the commit it
                    // ultimately peels to, if that is a commit at all.
                    let peeled = fields[4];
                    if fields[5] != "commit" || !looks_like_hash(peeled) {
                        continue;
                    }
                    (peeled, true)
                } else {
                    // Tags pointing at trees/blobs are not commit decorations.
                    continue;
                };
                push_decoration(
                    &mut index,
                    target,
                    Decoration::Tag {
                        name: name.to_string(),
                        annotated,
                    },
                );
            }
        }

        for decorations in index.values_mut() {
            decorations.sort_by_key(decoration_sort_key);
        }
        Ok(index)
    }

    /// Full commit metadata (used by the inspector). Returns None if not found.
    pub fn commit_detail(&self, hash: &str) -> Result<Option<CommitSummary>> {
        if hash.trim().is_empty() {
            return Ok(None);
        }
        let spec = format!("{hash}^{{commit}}");
        let resolved = run_git_checked(self.root(), ["rev-parse", "--verify", &spec])?;
        if !resolved.status.success() {
            return Ok(None);
        }
        let resolved_hash = String::from_utf8_lossy(&resolved.stdout).trim().to_string();
        if !looks_like_hash(&resolved_hash) {
            return Ok(None);
        }

        let output = run_git(self.root(), ["log", "-1", LOG_FORMAT, &resolved_hash])?;
        Ok(parse_log_records(&output.stdout).into_iter().next())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::util::short_hash;
    use std::fs;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Output, Stdio};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static COUNTER: AtomicUsize = AtomicUsize::new(0);

    struct TempRepo {
        path: PathBuf,
    }

    impl Drop for TempRepo {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    impl TempRepo {
        fn git_repo(&self) -> GitRepo {
            GitRepo {
                path: self.path.clone(),
            }
        }
    }

    fn unique_dir(label: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        let seq = COUNTER.fetch_add(1, Ordering::SeqCst);
        std::env::temp_dir().join(format!(
            "git-core-history-{label}-{}-{nanos}-{seq}",
            std::process::id()
        ))
    }

    /// Run git with a hermetic identity and no user/system configuration so the
    /// tests do not depend on the machine's global git state.
    fn git(repo: &Path, args: &[&str]) -> Output {
        Command::new("git")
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
            .expect("failed to launch git")
    }

    fn git_ok(repo: &Path, args: &[&str]) -> String {
        let output = git(repo, args);
        assert!(
            output.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&output.stderr)
        );
        String::from_utf8_lossy(&output.stdout).trim().to_string()
    }

    fn init(label: &str) -> TempRepo {
        let path = unique_dir(label);
        fs::create_dir_all(&path).expect("failed to create temp repo");
        git_ok(&path, &["init", "-q", "-b", "main"]);
        TempRepo { path }
    }

    /// Commit a uniquely named file and return the resulting hash.
    fn commit_with(repo: &Path, file: &str, commit_args: &[&str]) -> String {
        fs::write(repo.join(file), format!("{file}\n")).expect("failed to write file");
        git_ok(repo, &["add", "--", file]);
        let mut args = vec!["commit", "-q"];
        args.extend_from_slice(commit_args);
        git_ok(repo, &args);
        git_ok(repo, &["rev-parse", "HEAD"])
    }

    fn commit_file(repo: &Path, file: &str, message: &str) -> String {
        commit_with(repo, file, &["-m", message])
    }

    #[test]
    fn walk_history_linear_order_and_metadata() {
        let repo = init("linear");
        let h1 = commit_file(&repo.path, "a.txt", "first commit");
        let h2 = commit_file(&repo.path, "b.txt", "second commit");
        let h3 = commit_file(&repo.path, "c.txt", "third commit");

        let commits = repo.git_repo().walk_history().expect("walk_history failed");
        assert_eq!(commits.len(), 3);
        assert_eq!(commits[0].hash, h3);
        assert_eq!(commits[0].parents, vec![h2.clone()]);
        assert_eq!(commits[0].subject, "third commit");
        assert_eq!(commits[1].parents, vec![h1.clone()]);
        assert_eq!(commits[2].parents, Vec::<String>::new());
        assert_eq!(commits[0].author_name, "Test Author");
        assert_eq!(commits[0].author_email, "author@example.com");
        assert_eq!(commits[0].committer_name, "Test Committer");
        assert_eq!(commits[0].committer_email, "committer@example.com");
        assert!(commits[0].author_time > 0);
        assert!(commits[0].committer_time > 0);
        assert_eq!(commits[0].short_hash, short_hash(&h3));
        assert!(!commits[0].has_body);
        assert_eq!(commits[0].body, None);
    }

    #[test]
    fn walk_history_preserves_multiline_body() {
        let repo = init("body");
        commit_with(
            &repo.path,
            "a.txt",
            &["-m", "Subject line", "-m", "paragraph one\n\nparagraph two"],
        );

        let commits = repo.git_repo().walk_history().expect("walk_history failed");
        assert_eq!(commits.len(), 1);
        assert_eq!(commits[0].subject, "Subject line");
        assert!(commits[0].has_body);
        let body = commits[0].body.as_deref().expect("body missing");
        assert!(body.contains("paragraph one"));
        assert!(body.contains("paragraph two"));
        assert!(body.contains("\n\n"));
        assert!(!body.contains("Subject line"));
    }

    #[test]
    fn walk_history_branched_merge_and_octopus() {
        let repo = init("merges");
        let h1 = commit_file(&repo.path, "a.txt", "root commit");

        git_ok(&repo.path, &["checkout", "-q", "-b", "feature"]);
        commit_file(&repo.path, "b.txt", "feature one");

        git_ok(&repo.path, &["checkout", "-q", "main"]);
        commit_file(&repo.path, "c.txt", "main one");
        git_ok(
            &repo.path,
            &["merge", "--no-ff", "-q", "-m", "merge feature", "feature"],
        );
        let merge = git_ok(&repo.path, &["rev-parse", "HEAD"]);

        git_ok(&repo.path, &["checkout", "-q", "-b", "o1", &h1]);
        commit_file(&repo.path, "d.txt", "octopus one");
        git_ok(&repo.path, &["checkout", "-q", "-b", "o2", &h1]);
        commit_file(&repo.path, "e.txt", "octopus two");
        git_ok(&repo.path, &["checkout", "-q", "main"]);
        git_ok(
            &repo.path,
            &["merge", "--no-ff", "-q", "-m", "octopus merge", "o1", "o2"],
        );
        let octopus = git_ok(&repo.path, &["rev-parse", "HEAD"]);

        let commits = repo.git_repo().walk_history().expect("walk_history failed");
        let merge_commit = commits
            .iter()
            .find(|c| c.hash == merge)
            .expect("merge commit missing");
        let octopus_commit = commits
            .iter()
            .find(|c| c.hash == octopus)
            .expect("octopus commit missing");
        assert_eq!(merge_commit.parents.len(), 2);
        assert_eq!(merge_commit.subject, "merge feature");
        assert_eq!(octopus_commit.parents.len(), 3);
        assert_eq!(octopus_commit.subject, "octopus merge");
        assert!(commits.iter().all(|c| !c.hash.is_empty()));
    }

    #[test]
    fn walk_history_empty_repo_and_unborn_head() {
        let empty = init("empty");
        let repo = empty.git_repo();
        assert!(repo.walk_history().expect("walk failed").is_empty());
        assert!(repo.build_ref_index().expect("refs failed").is_empty());
        assert!(repo.commit_detail("HEAD").expect("detail failed").is_none());

        let orphan = init("orphan");
        let hash = commit_file(&orphan.path, "a.txt", "only commit");
        git_ok(&orphan.path, &["branch", "keep", &hash]);
        git_ok(&orphan.path, &["checkout", "-q", "--orphan", "fresh"]);
        assert!(orphan
            .git_repo()
            .walk_history()
            .expect("unborn HEAD must not error")
            .is_empty());
    }

    #[test]
    fn ref_index_head_local_branch_upstream_and_remote() {
        let repo = init("refs");
        let hash = commit_file(&repo.path, "a.txt", "first commit");
        git_ok(
            &repo.path,
            &["update-ref", "refs/remotes/origin/main", &hash],
        );
        git_ok(&repo.path, &["config", "remote.origin.url", "."]);
        git_ok(
            &repo.path,
            &[
                "config",
                "remote.origin.fetch",
                "+refs/heads/*:refs/remotes/origin/*",
            ],
        );
        git_ok(&repo.path, &["config", "branch.main.remote", "origin"]);
        git_ok(
            &repo.path,
            &["config", "branch.main.merge", "refs/heads/main"],
        );

        let index = repo.git_repo().build_ref_index().expect("build_ref_index");
        let decorations = index.get(&hash).expect("no decorations at HEAD");
        assert!(
            decorations.iter().any(|d| matches!(d, Decoration::Head)),
            "missing Head: {decorations:?}"
        );
        assert!(decorations
            .iter()
            .any(|d| matches!(d, Decoration::LocalBranch { name, upstream }
                if name == "main" && upstream.as_deref() == Some("origin/main"))));
        assert!(decorations
            .iter()
            .any(|d| matches!(d, Decoration::RemoteBranch { remote, name }
                if remote == "origin" && name == "main")));
    }

    #[test]
    fn ref_index_detached_head() {
        let repo = init("detached");
        let hash = commit_file(&repo.path, "a.txt", "first commit");
        git_ok(&repo.path, &["checkout", "-q", "--detach", &hash]);

        let index = repo.git_repo().build_ref_index().expect("build_ref_index");
        let decorations = index.get(&hash).expect("no decorations at HEAD");
        assert!(decorations.iter().any(|d| matches!(d, Decoration::Head)));
        assert!(decorations
            .iter()
            .any(|d| matches!(d, Decoration::LocalBranch { name, .. } if name == "main")));
    }

    #[test]
    fn ref_index_annotated_and_lightweight_tags() {
        let repo = init("tags");
        let hash = commit_file(&repo.path, "a.txt", "tagged commit");
        git_ok(&repo.path, &["tag", "light", &hash]);
        git_ok(
            &repo.path,
            &["tag", "-a", "annotated", "-m", "tag message", &hash],
        );

        let index = repo.git_repo().build_ref_index().expect("build_ref_index");
        let decorations = index.get(&hash).expect("no decorations at tagged commit");
        assert!(decorations
            .iter()
            .any(|d| matches!(d, Decoration::Tag { name, annotated }
                if name == "light" && !annotated)));
        assert!(decorations
            .iter()
            .any(|d| matches!(d, Decoration::Tag { name, annotated }
                if name == "annotated" && *annotated)));
    }

    #[test]
    fn ref_index_annotated_tag_colliding_with_branch_uses_peeled_commit() {
        let repo = init("collide");
        let tag_target = commit_file(&repo.path, "a.txt", "first commit");
        git_ok(
            &repo.path,
            &["tag", "-a", "docs", "-m", "annotated tag", &tag_target],
        );
        let branch_target = commit_file(&repo.path, "b.txt", "second commit");
        git_ok(&repo.path, &["branch", "docs"]);

        let index = repo.git_repo().build_ref_index().expect("build_ref_index");

        // The peeled object from for-each-ref must decorate the tagged commit,
        // and the colliding name must be plain `docs`, not `tags/docs`.
        let tag_decorations = index
            .get(&tag_target)
            .expect("annotated tag must decorate its peeled commit");
        assert!(
            tag_decorations.iter().any(
                |d| matches!(d, Decoration::Tag { name, annotated } if name == "docs" && *annotated)
            ),
            "missing annotated tag decoration: {tag_decorations:?}"
        );

        let branch_decorations = index
            .get(&branch_target)
            .expect("branch must decorate its own tip");
        assert!(
            branch_decorations
                .iter()
                .any(|d| matches!(d, Decoration::LocalBranch { name, .. } if name == "docs")),
            "missing local branch decoration: {branch_decorations:?}"
        );
    }

    #[test]
    fn commit_detail_by_hash_and_invalid_hash() {
        let repo = init("detail");
        let _first = commit_file(&repo.path, "a.txt", "first commit");
        let second = commit_file(&repo.path, "b.txt", "second commit");

        let detail = repo
            .git_repo()
            .commit_detail(&second)
            .expect("commit_detail failed")
            .expect("commit not found");
        assert_eq!(detail.hash, second);
        assert_eq!(detail.subject, "second commit");

        let by_head = repo
            .git_repo()
            .commit_detail("HEAD")
            .expect("commit_detail failed")
            .expect("HEAD not found");
        assert_eq!(by_head.hash, second);

        assert!(repo
            .git_repo()
            .commit_detail("0000000000000000000000000000000000000000")
            .expect("invalid hash should not error")
            .is_none());
        assert!(repo
            .git_repo()
            .commit_detail("")
            .expect("empty hash should not error")
            .is_none());
    }

    #[test]
    fn parse_log_records_skips_garbage() {
        let junk = format!("garbage\x1e{nope}\x1fshort", nope = "not-a-hash");
        assert!(parse_log_records(junk.as_bytes()).is_empty());
        assert!(parse_log_records(b"").is_empty());
    }
}
