//! Commit history walking, reference decorations and commit inspection (GIT-10).
//!
//! Everything is derived from the installed `git` CLI. Records are separated by
//! an ASCII record separator (`0x1e`) and fields by a unit separator (`0x1f`),
//! which keeps multi-line commit messages intact without relying on a fragile
//! line-based format.

use std::collections::{HashMap, HashSet};
use std::path::Path;

use crate::error::Result;
use crate::model::{CommitSummary, Decoration, HistoryOptions, HistoryPage, HistoryScope};
use crate::util::{parse_git_timestamp, run_git, run_git_checked, short_hash};
use crate::GitRepo;

const RECORD_SEP: char = '\u{1e}';
const FIELD_SEP: char = '\u{1f}';
const FIELD_COUNT: usize = 9;
const LOG_FORMAT: &str = "--format=%x1e%H%x1f%P%x1f%an%x1f%ae%x1f%at%x1f%cn%x1f%ce%x1f%ct%x1f%B";

/// Minimal sanity check so a garbled record is skipped instead of leaking into
/// the UI as a bogus commit.
fn looks_like_hash(value: &str) -> bool {
    value.len() >= 7 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

/// Resolve any rev (full hash, ref name, `HEAD`) to a commit OID without
/// raising an error for missing or malformed input. Used for anchor hashes and
/// by `commit_detail`, so an off-page hash never aborts a request.
fn resolve_commit(root: &Path, rev: &str) -> Option<String> {
    if rev.trim().is_empty() || rev.starts_with('-') {
        return None;
    }
    let spec = format!("{rev}^{{commit}}");
    let resolved = run_git_checked(root, ["rev-parse", "--verify", "--quiet", spec.as_str()])
        .ok()
        .filter(|out| out.status.success())?;
    let hash = String::from_utf8_lossy(&resolved.stdout).trim().to_string();
    looks_like_hash(&hash).then_some(hash)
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
pub(crate) fn decoration_sort_key(decoration: &Decoration) -> (u8, String, String) {
    match decoration {
        Decoration::Head => (0, String::new(), String::new()),
        Decoration::LocalBranch { name, upstream } => {
            (1, name.clone(), upstream.clone().unwrap_or_default())
        }
        Decoration::RemoteBranch { remote, name } => (2, remote.clone(), name.clone()),
        Decoration::Tag { name, .. } => (3, name.clone(), String::new()),
    }
}

pub(crate) fn push_decoration(
    index: &mut HashMap<String, Vec<Decoration>>,
    hash: impl Into<String>,
    decoration: Decoration,
) {
    index.entry(hash.into()).or_default().push(decoration);
}

/// Keep only decorations for hashes actually present in the loaded window
/// (the caller includes HEAD so a detached/unloaded tip is still labelled).
pub(crate) fn filter_decorations(
    index: HashMap<String, Vec<Decoration>>,
    hashes: &HashSet<String>,
) -> HashMap<String, Vec<Decoration>> {
    index
        .into_iter()
        .filter(|(hash, _)| hashes.contains(hash))
        .collect()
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

    /// Walk only the commits of one page. Deliberately uses git's default
    /// streaming order: `--topo-order`/`--date-order` force a full-graph walk
    /// before the first record can be emitted on large repositories.
    ///
    /// Returns `(commits, has_more, effective_anchor, head_hash)`. Fetching
    /// `limit + 1` records answers `has_more` without a second `rev-list`.
    pub(crate) fn walk_history_commits(
        &self,
        opts: &HistoryOptions,
    ) -> Result<(Vec<CommitSummary>, bool, Option<String>, Option<String>)> {
        let limit = opts.limit();
        let skip = opts.skip();
        let scope = opts.scope();
        let root = self.root();

        // An unborn HEAD has no walkable history, even when orphan refs exist.
        let head = run_git_checked(root, ["rev-parse", "--verify", "HEAD"])?;
        if !head.status.success() {
            return Ok((Vec::new(), false, None, None));
        }
        let head_hash = String::from_utf8_lossy(&head.stdout).trim().to_string();
        if !looks_like_hash(&head_hash) {
            return Ok((Vec::new(), false, None, None));
        }

        let max_count = (limit.saturating_add(1)).to_string();
        let skip_arg = format!("--skip={skip}");
        let count_arg = format!("--max-count={max_count}");
        // An anchor from an earlier page pins the tip so commits arriving
        // mid-pagination cannot shift the window. All-refs walks report no
        // anchor: the UI deduplicates by hash on page append.
        let anchor = match scope {
            HistoryScope::CurrentBranch => Some(
                opts.anchor_hash
                    .as_deref()
                    .and_then(|hash| resolve_commit(root, hash))
                    .unwrap_or_else(|| head_hash.clone()),
            ),
            HistoryScope::AllRefs => None,
        };

        let output = match scope {
            HistoryScope::AllRefs => run_git(
                root,
                [
                    "log",
                    "--all",
                    count_arg.as_str(),
                    skip_arg.as_str(),
                    LOG_FORMAT,
                ],
            )?,
            HistoryScope::CurrentBranch => run_git(
                root,
                [
                    "log",
                    anchor.as_deref().unwrap_or("HEAD"),
                    count_arg.as_str(),
                    skip_arg.as_str(),
                    LOG_FORMAT,
                ],
            )?,
        };

        let mut commits = parse_log_records(&output.stdout);
        let has_more = commits.len() > limit;
        commits.truncate(limit);
        Ok((commits, has_more, anchor, Some(head_hash)))
    }

    /// One page of scoped history, with decorations restricted to the loaded
    /// commit hashes (plus HEAD).
    pub fn walk_history_page(&self, opts: &HistoryOptions) -> Result<HistoryPage> {
        let scope = opts.scope();
        let (commits, has_more, anchor, head_hash) = self.walk_history_commits(opts)?;
        let mut hashes: HashSet<String> =
            commits.iter().map(|commit| commit.hash.clone()).collect();
        if let Some(hash) = head_hash.as_deref() {
            hashes.insert(hash.to_string());
        }
        // The walk already resolved HEAD; the decoration-only loader reuses it
        // instead of re-running `rev-parse`, `--merged HEAD` or ahead/behind
        // tracking on every page.
        let decorations = filter_decorations(
            self.load_decorations_with_head(head_hash.as_deref())?
                .decorations,
            &hashes,
        );
        Ok(HistoryPage {
            commits,
            decorations,
            has_more,
            scope,
            anchor,
        })
    }

    /// Map commit hash -> typed decorations (Head/LocalBranch/RemoteBranch/Tag).
    /// Kept for callers that need all refs; paged callers use the filtered map.
    pub fn build_ref_index(&self) -> Result<HashMap<String, Vec<Decoration>>> {
        Ok(self.load_refs()?.decorations)
    }

    /// Full commit metadata (used by the inspector). Returns None if not found.
    /// Works for hashes outside the loaded window and for symbolic refs.
    pub fn commit_detail(&self, hash: &str) -> Result<Option<CommitSummary>> {
        let Some(resolved_hash) = resolve_commit(self.root(), hash) else {
            return Ok(None);
        };
        let output = run_git(
            self.root(),
            ["log", "-1", LOG_FORMAT, resolved_hash.as_str()],
        )?;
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

    #[test]
    fn history_options_defaults_and_clamps_limit() {
        let default = HistoryOptions::default();
        assert_eq!(default.limit(), HistoryOptions::DEFAULT_LIMIT);
        assert_eq!(default.skip(), 0);
        assert_eq!(default.scope(), HistoryScope::CurrentBranch);

        assert_eq!(
            HistoryOptions {
                limit: Some(0),
                ..Default::default()
            }
            .limit(),
            1
        );
        assert_eq!(
            HistoryOptions {
                limit: Some(usize::MAX),
                ..Default::default()
            }
            .limit(),
            HistoryOptions::MAX_LIMIT
        );
    }

    #[test]
    fn walk_history_page_paginates_and_sets_has_more() {
        let repo = init("page");
        let first = commit_file(&repo.path, "a.txt", "one");
        let second = commit_file(&repo.path, "b.txt", "two");
        let third = commit_file(&repo.path, "c.txt", "three");
        let git_repo = repo.git_repo();

        let all = git_repo
            .walk_history_page(&HistoryOptions::default())
            .expect("default page");
        assert_eq!(all.commits.len(), 3);
        assert!(!all.has_more);
        assert_eq!(all.scope, HistoryScope::CurrentBranch);
        assert_eq!(all.anchor.as_deref(), Some(third.as_str()));
        assert!(all.decorations.contains_key(&third));

        let first_page = git_repo
            .walk_history_page(&HistoryOptions {
                limit: Some(2),
                ..Default::default()
            })
            .expect("first page");
        assert_eq!(first_page.commits.len(), 2);
        assert!(first_page.has_more);
        assert_eq!(first_page.commits[0].hash, third);
        assert_eq!(first_page.commits[1].hash, second);

        let last_page = git_repo
            .walk_history_page(&HistoryOptions {
                limit: Some(2),
                skip: Some(2),
                ..Default::default()
            })
            .expect("last page");
        assert_eq!(last_page.commits.len(), 1);
        assert_eq!(last_page.commits[0].hash, first);
        assert!(!last_page.has_more);
    }

    #[test]
    fn walk_history_page_all_refs_includes_commits_off_head() {
        let repo = init("scope");
        commit_file(&repo.path, "a.txt", "base");
        git_ok(&repo.path, &["checkout", "-q", "-b", "side"]);
        let side = commit_file(&repo.path, "side.txt", "side only");
        git_ok(&repo.path, &["checkout", "-q", "main"]);
        let head = commit_file(&repo.path, "main.txt", "main tip");
        let git_repo = repo.git_repo();

        let current = git_repo
            .walk_history_page(&HistoryOptions::default())
            .expect("current branch page");
        assert!(
            current.commits.iter().all(|commit| commit.hash != side),
            "currentBranch must not include the unmerged side branch"
        );
        assert_eq!(current.anchor.as_deref(), Some(head.as_str()));

        let all = git_repo
            .walk_history_page(&HistoryOptions {
                scope: Some(HistoryScope::AllRefs),
                limit: Some(50),
                ..Default::default()
            })
            .expect("all refs page");
        assert_eq!(all.scope, HistoryScope::AllRefs);
        assert_eq!(all.anchor, None);
        assert!(
            all.commits.iter().any(|commit| commit.hash == side),
            "allRefs must include commits reachable only from side"
        );
    }

    #[test]
    fn walk_history_page_anchor_hash_pins_an_old_tip() {
        let repo = init("anchor");
        let first = commit_file(&repo.path, "a.txt", "one");
        let git_repo = repo.git_repo();

        let opening = git_repo
            .walk_history_page(&HistoryOptions::default())
            .expect("opening page");
        let anchor = opening.anchor.expect("HEAD anchor");
        assert_eq!(anchor, first);

        commit_file(&repo.path, "b.txt", "two");
        assert_eq!(
            git_repo
                .walk_history_page(&HistoryOptions::default())
                .expect("fresh page")
                .commits
                .len(),
            2
        );

        let pinned = git_repo
            .walk_history_page(&HistoryOptions {
                anchor_hash: Some(anchor.clone()),
                ..Default::default()
            })
            .expect("pinned page");
        assert_eq!(pinned.commits.len(), 1);
        assert_eq!(pinned.commits[0].hash, first);
        assert_eq!(pinned.anchor.as_deref(), Some(anchor.as_str()));

        let invalid = git_repo
            .walk_history_page(&HistoryOptions {
                anchor_hash: Some("not-a-rev".into()),
                ..Default::default()
            })
            .expect("invalid anchor must not error");
        assert_eq!(
            invalid.commits.len(),
            2,
            "an invalid anchor falls back to HEAD"
        );
    }

    #[test]
    fn walk_history_page_unborn_head_and_filtered_decorations() {
        let empty = init("page-empty");
        let page = empty
            .git_repo()
            .walk_history_page(&HistoryOptions::default())
            .expect("unborn page");
        assert!(page.commits.is_empty());
        assert!(!page.has_more);
        assert!(page.decorations.is_empty());
        assert_eq!(page.anchor, None);

        let repo = init("page-decor");
        let old = commit_file(&repo.path, "a.txt", "tagged commit");
        git_ok(&repo.path, &["tag", "v1", &old]);
        let tip = commit_file(&repo.path, "b.txt", "tip commit");
        let page = repo
            .git_repo()
            .walk_history_page(&HistoryOptions {
                limit: Some(1),
                ..Default::default()
            })
            .expect("one-commit page");
        assert_eq!(page.commits.len(), 1);
        assert_eq!(page.commits[0].hash, tip);
        assert!(page.decorations.contains_key(&tip));
        assert!(
            !page.decorations.contains_key(&old),
            "a tag on an unloaded commit must not be serialized in the page"
        );
    }

    /// A page must resolve HEAD once and load decorations with a single,
    /// restricted `for-each-ref`; no `--merged HEAD`, no ahead/behind tracking
    /// and no second `rev-parse`. The full loader still supplies those fields
    /// for callers that need branch metadata.
    #[test]
    fn walk_history_page_uses_lightweight_decoration_loader() {
        let repo = init("page-git-calls");
        let head = commit_file(&repo.path, "a.txt", "one");
        git_ok(&repo.path, &["branch", "keep"]);
        git_ok(&repo.path, &["tag", "v1", &head]);
        git_ok(
            &repo.path,
            &["update-ref", "refs/remotes/origin/main", &head],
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
        let git_repo = repo.git_repo();

        let recorder = crate::util::git_call_log::Recorder::start();
        let page = git_repo
            .walk_history_page(&HistoryOptions::default())
            .expect("page");
        let calls = recorder.calls();
        drop(recorder);

        let head_resolves: Vec<_> = calls
            .iter()
            .filter(|argv| {
                argv.iter().any(|arg| arg == "rev-parse")
                    && argv.iter().any(|arg| arg == "--verify")
                    && argv.iter().any(|arg| arg == "HEAD")
            })
            .collect();
        assert_eq!(head_resolves.len(), 1, "HEAD resolved once: {calls:?}");
        assert!(
            !calls
                .iter()
                .any(|argv| argv.iter().any(|arg| arg == "--merged")),
            "paged history must not compute --merged HEAD: {calls:?}"
        );
        assert!(
            !calls
                .iter()
                .any(|argv| argv.iter().any(|arg| arg.contains("upstream:track"))),
            "paged history must not compute ahead/behind: {calls:?}"
        );

        let ref_passes: Vec<_> = calls
            .iter()
            .filter(|argv| argv.iter().any(|arg| arg == "for-each-ref"))
            .collect();
        assert_eq!(ref_passes.len(), 1, "one ref pass per page: {calls:?}");
        for prefix in ["refs/heads/", "refs/remotes/", "refs/tags/"] {
            assert!(
                ref_passes[0].iter().any(|arg| arg == prefix),
                "for-each-ref restricted to {prefix}: {:?}",
                ref_passes[0]
            );
        }
        assert!(
            !ref_passes[0].iter().any(|arg| {
                arg.starts_with("refs/")
                    && !["refs/heads/", "refs/remotes/", "refs/tags/"].contains(&arg.as_str())
            }),
            "unexpected ref namespace: {:?}",
            ref_passes[0]
        );

        // Decoration parity: all four badge kinds are still on the page.
        let decorations = page.decorations.get(&head).expect("head decorations");
        assert!(decorations.iter().any(|d| matches!(d, Decoration::Head)));
        assert!(decorations
            .iter()
            .any(|d| matches!(d, Decoration::LocalBranch { name, upstream }
                if name == "main" && upstream.as_deref() == Some("origin/main"))));
        assert!(decorations
            .iter()
            .any(|d| matches!(d, Decoration::RemoteBranch { .. })));
        assert!(decorations
            .iter()
            .any(|d| matches!(d, Decoration::Tag { name, .. } if name == "v1")));

        // Other callers still get the full metadata pass.
        let recorder = crate::util::git_call_log::Recorder::start();
        let _ = git_repo.build_ref_index().expect("full ref index");
        let full_calls = recorder.calls();
        drop(recorder);
        assert!(
            full_calls
                .iter()
                .any(|argv| argv.iter().any(|arg| arg == "--merged")),
            "full loader must still prove merges: {full_calls:?}"
        );
        let full_pass = full_calls
            .iter()
            .find(|argv| argv.iter().any(|arg| arg.contains("upstream:track")))
            .expect("full loader must request upstream tracking");
        for prefix in ["refs/heads/", "refs/remotes/", "refs/tags/"] {
            assert!(
                full_pass.iter().any(|arg| arg == prefix),
                "full for-each-ref restricted to {prefix}: {full_pass:?}"
            );
        }
    }
}
