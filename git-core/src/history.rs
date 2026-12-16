//! Commit history walking, reference decorations and commit inspection (GIT-10).
//!
//! Everything is derived from the installed `git` CLI. Records are separated by
//! an ASCII record separator (`0x1e`) and fields by a unit separator (`0x1f`),
//! which keeps multi-line commit messages intact without relying on a fragile
//! line-based format.

use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::fs;
use std::path::{Component, Path, PathBuf};

use crate::diff::parse_unified_diff;
use crate::error::{GitError, GitErrorKind, Result};
use crate::model::{
    CommitSignature, CommitSummary, Decoration, FileDiff, FileHistoryEntry, FileHistoryPage,
    FileStatus, HistoryOptions, HistoryPage, HistoryScope,
};
use crate::util::{
    parse_git_timestamp, run_git, run_git_checked, run_git_with_env, short_hash,
};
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

/// Git accepts abbreviated object names from four hex digits up to a full OID.
fn looks_like_hex_rev(value: &str) -> bool {
    (4..=40).contains(&value.len()) && value.bytes().all(|b| b.is_ascii_hexdigit())
}

/// A query must be at least this long before it is treated as an exact SHA
/// lookup. Shorter all-hex words (`dead`, `added`, `cafe`, `facade`, ...) are
/// far more likely to be message text and must keep grepping messages (GIT-73).
/// Short SHAs shown by `git log --oneline`, the Timeline and the UI's Copy
/// Short SHA action are 7 characters, so accept that as the minimum exact
/// lookup length (4–6 char hex words stay literal message greps).
const MIN_SHA_QUERY_LEN: usize = 7;

/// Filter values are always appended as a single `--<opt>=<value>` argument (or
/// after a `--` separator for paths). Trimming whitespace and stripping control
/// characters keeps an empty/whitespace input from adding a meaningless option
/// while still honouring text pasted with newlines or tabs (GIT-73).
fn clean_filter(value: Option<&String>) -> Option<String> {
    let cleaned: String = value?
        .chars()
        .filter(|character| !character.is_control())
        .collect();
    let cleaned = cleaned.trim().to_string();
    (!cleaned.is_empty()).then_some(cleaned)
}

/// Whether a path filter is lexically inside the repository. A path typed
/// mid-keystroke can be absolute (`/tmp/file`) or escape via `..` (`../foo`);
/// git rejects those with exit 128. Treat them as "no matches" so a debounced
/// keystroke does not surface an error toast (GIT-73).
fn path_filter_in_repo(root: &Path, value: &str) -> bool {
    let canonical_root = fs::canonicalize(root).unwrap_or_else(|_| root.to_path_buf());
    let candidate = Path::new(value);
    let joined = if candidate.is_absolute() {
        candidate.to_path_buf()
    } else {
        canonical_root.join(candidate)
    };
    // Lexically normalize `.`/`..` without touching the filesystem, keeping the
    // root component so the result stays absolute and comparable with `root`.
    let mut normalized = PathBuf::new();
    for component in joined.components() {
        match component {
            Component::RootDir | Component::Prefix(_) => normalized.push(component.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            Component::Normal(part) => normalized.push(part),
        }
    }
    normalized.starts_with(&canonical_root)
}

/// Whether a resolved SHA is reachable in the active scope. An exact lookup
/// must never surface a commit outside the scope (a dangling commit under
/// all-refs, or an off-branch commit), and must never hide literal message
/// matches for a hex-looking word (GIT-73).
fn sha_in_scope(root: &Path, hash: &str, scope: HistoryScope, tip: Option<&str>) -> Result<bool> {
    match scope {
        HistoryScope::CurrentBranch => Ok(run_git_checked(
            root,
            ["merge-base", "--is-ancestor", hash, tip.unwrap_or("HEAD")],
        )?
        .status
        .success()),
        HistoryScope::AllRefs => {
            let contains = format!("--contains={hash}");
            let refs = run_git_checked(
                root,
                ["for-each-ref", contains.as_str(), "--format=%(refname)"],
            )?;
            if refs.status.success()
                && String::from_utf8_lossy(&refs.stdout).lines().next().is_some()
            {
                return Ok(true);
            }
            // `--all` also includes HEAD, which may be detached and unlabelled.
            Ok(
                run_git_checked(root, ["merge-base", "--is-ancestor", hash, "HEAD"])?
                    .status
                    .success(),
            )
        }
    }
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

// --- GIT-86: per-file history (`git log --follow`) ---------------------------

/// Metadata recorded once per commit in the file-history walk. `%x1e` brackets
/// the record and `%x1f` separates its fields, so a subject containing tabs or
/// separator-like text cannot shift the following name-status fields. The
/// name-status block itself is NUL-delimited (`-z`), which is what keeps
/// filenames with spaces, tabs, quotes or glob characters intact.
const FILE_HISTORY_FORMAT: &str = "--format=%x1e%H%x1f%an%x1f%ae%x1f%at%x1f%s%x1e";
const DEFAULT_FILE_HISTORY_LIMIT: usize = 50;
const MAX_FILE_HISTORY_LIMIT: usize = 5000;

/// Normalize a UI-supplied repository-relative file path and reject anything
/// that could escape the work tree or be read as a git option. Windows-style
/// backslashes are folded to `/` because git pathspecs always use forward
/// slashes, even on Windows.
fn safe_file_path(file_path: &str) -> Result<String> {
    let invalid = |message: String| GitError::new(GitErrorKind::InvalidPath, message);
    if file_path.is_empty() || file_path.trim().is_empty() {
        return Err(invalid("Enter a file path to inspect its history.".to_string()));
    }
    if file_path.as_bytes().contains(&0) {
        return Err(invalid("Refusing a path containing a NUL byte.".to_string()));
    }
    if file_path.starts_with('-') {
        return Err(invalid(format!(
            "Refusing path '{file_path}' because it starts with '-'."
        )));
    }
    if file_path.starts_with('/') {
        return Err(invalid(format!(
            "Refusing absolute path '{file_path}'. Use a path relative to the repository."
        )));
    }

    let normalized = file_path.replace('\\', "/");
    let mut parts: Vec<String> = Vec::new();
    for component in Path::new(&normalized).components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                return Err(invalid(format!(
                    "Refusing path '{file_path}' because it contains '..'."
                )));
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err(invalid(format!(
                    "Refusing absolute path '{file_path}'. Use a path relative to the repository."
                )));
            }
            Component::Normal(part) => {
                if part.eq_ignore_ascii_case(".git") {
                    return Err(invalid(format!(
                        "Refusing a path inside '.git': '{file_path}'."
                    )));
                }
                parts.push(part.to_string_lossy().into_owned());
            }
        }
    }
    if parts.is_empty() {
        return Err(invalid("Enter a file path to inspect its history.".to_string()));
    }
    // `./-foo.txt` normalizes to the same pathspec as `-foo.txt`; reject both.
    if parts[0].starts_with('-') {
        return Err(invalid(format!(
            "Refusing path '{file_path}' because it starts with '-'."
        )));
    }
    Ok(parts.join("/"))
}

/// Parse `git log --follow -z --name-status` output. Each NUL-delimited field is
/// either a commit header (`\x1e ... \x1e`) or a name-status token: the status
/// code, then one path for `A`/`M`/`D`, or two paths (old then new) for `R`/`C`.
fn parse_file_history(stdout: &[u8]) -> Vec<FileHistoryEntry> {
    let text = String::from_utf8_lossy(stdout);
    let fields: Vec<&str> = text.split('\0').collect();
    let mut entries = Vec::new();
    let mut index = 0;

    while index < fields.len() {
        let header = fields[index].trim_start_matches(['\n', '\r']);
        index += 1;
        if !header.starts_with(RECORD_SEP) {
            continue;
        }
        let Some((metadata, _)) = header[RECORD_SEP.len_utf8()..].split_once(RECORD_SEP) else {
            continue;
        };
        // `splitn` keeps any separator-like byte inside the subject itself.
        let parts: Vec<&str> = metadata.splitn(5, FIELD_SEP).collect();
        if parts.len() != 5 {
            continue;
        }
        let oid = parts[0].trim();
        if !looks_like_hash(oid) {
            continue;
        }

        let status_field = fields
            .get(index)
            .map(|field| field.trim_start_matches(['\n', '\r']).trim())
            .unwrap_or("");
        // A commit with no name-status block (e.g. a merge without `-m`) is
        // followed immediately by the next commit's header. Leave `index` on
        // that header so the next loop parses it instead of swallowing it.
        if status_field.starts_with(RECORD_SEP) {
            continue;
        }
        index += 1;
        if status_field.is_empty() {
            continue;
        }
        let status = status_field.chars().next().unwrap_or('M').to_string();
        let paired = matches!(status.as_str(), "R" | "C");

        let Some(first_path) = fields.get(index) else {
            break;
        };
        let first_path = first_path.trim_start_matches('\n');
        index += 1;
        let (path_at_commit, previous_path) = if paired {
            let Some(new_path) = fields.get(index) else {
                break;
            };
            let new_path = new_path.trim_start_matches('\n');
            index += 1;
            (new_path.to_string(), Some(first_path.to_string()))
        } else {
            (first_path.to_string(), None)
        };

        entries.push(FileHistoryEntry {
            oid: oid.to_string(),
            short_oid: short_hash(oid),
            summary: parts[4].to_string(),
            author_name: parts[1].to_string(),
            author_email: parts[2].to_string(),
            timestamp: parse_git_timestamp(parts[3]),
            status,
            path_at_commit,
            previous_path,
        });
    }
    entries
}

/// Free-function form of the command, taking an explicit repository path.
pub fn get_file_history(
    repo_path: &Path,
    file_path: &str,
    max_count: Option<usize>,
    skip: Option<usize>,
) -> Result<FileHistoryPage> {
    GitRepo::open(repo_path)?.get_file_history(file_path, max_count, skip)
}

/// Free-function form of the command, taking an explicit repository path.
pub fn get_file_diff_at_commit(repo_path: &Path, oid: &str, file_path: &str) -> Result<FileDiff> {
    GitRepo::open(repo_path)?.get_file_diff_at_commit(oid, file_path)
}

// --- GIT-98: commit signature verification ----------------------------------

/// Map git's `%G?` single-letter signature code to the wire status used by
/// both hosts and the UI. Unknown future codes stay honest instead of being
/// reported as a verified signature.
fn signature_status(code: char) -> &'static str {
    match code {
        'G' => "good",
        'B' => "bad",
        'U' => "untrusted",
        'X' => "expired_key",
        'Y' => "expired_sig",
        'R' => "revoked",
        'E' => "no_key",
        'N' => "unsigned",
        _ => "unknown",
    }
}

/// Git renders an absent `%GS`/`%GK` atom as an empty field.
fn signature_field(value: &str) -> Option<String> {
    let value = value.trim();
    (!value.is_empty()).then(|| value.to_string())
}

/// Parse `git log -1 --format=%G?%x00%GS%x00%GK` output. Git appends one
/// newline after the format; trimming it keeps empty trailing fields empty
/// instead of turning them into "\n" signer/key values.
fn parse_signature(stdout: &[u8]) -> CommitSignature {
    let text = String::from_utf8_lossy(stdout);
    let body = text.trim_end_matches(['\n', '\r']);
    let mut fields = body.split('\0');
    let code = fields
        .next()
        .unwrap_or("")
        .trim()
        .chars()
        .next()
        .unwrap_or('?');

    CommitSignature {
        status: signature_status(code).to_string(),
        signer: signature_field(fields.next().unwrap_or("")),
        key_id: signature_field(fields.next().unwrap_or("")),
    }
}

/// GIT-98: signature status/signer/key of one commit. The OID is resolved
/// before it reaches git, and `GIT_TERMINAL_PROMPT=0` (already set by the
/// shared command builder) is repeated here so a missing GPG agent/keyserver
/// can never turn this read into an interactive prompt.
pub fn get_commit_signature(repo_path: &Path, oid: &str) -> Result<CommitSignature> {
    let root = GitRepo::open(repo_path)?.root().to_path_buf();
    let oid = resolve_history_oid(&root, oid)?;
    let output = run_git_with_env(
        &root,
        ["log", "-1", "--format=%G?%x00%GS%x00%GK", oid.as_str(), "--"],
        &[("GIT_TERMINAL_PROMPT", OsString::from("0"))],
    )?;
    Ok(parse_signature(&output.stdout))
}

/// Verify a user-supplied OID without letting it become a git option or an
/// ambiguous ref/path. Only a full commit OID ever reaches `git show`.
fn resolve_history_oid(root: &Path, oid: &str) -> Result<String> {
    let trimmed = oid.trim();
    if trimmed.is_empty() || trimmed.starts_with('-') || trimmed.as_bytes().contains(&0) {
        return Err(GitError::new(
            GitErrorKind::Other,
            "Enter a commit that does not start with a dash.",
        ));
    }
    let spec = format!("{trimmed}^{{commit}}");
    let output = run_git_checked(
        root,
        ["rev-parse", "--verify", "--end-of-options", spec.as_str()],
    )?;
    if !output.status.success() {
        return Err(GitError::new(
            GitErrorKind::BranchNotFound,
            "This commit is no longer available in the repository.",
        ));
    }
    let hash = String::from_utf8_lossy(&output.stdout).trim().to_string();
    if !looks_like_hash(&hash) {
        return Err(GitError::new(
            GitErrorKind::BranchNotFound,
            "This commit is no longer available in the repository.",
        ));
    }
    Ok(hash)
}

impl GitRepo {
    /// One page of `git log --follow` for a single file, including the commits
    /// before a rename. `max_count` is the page size; `skip` offsets the walk.
    /// Fetching `limit + 1` records answers `has_more` without a second walk.
    pub fn get_file_history(
        &self,
        file_path: &str,
        max_count: Option<usize>,
        skip: Option<usize>,
    ) -> Result<FileHistoryPage> {
        let path = safe_file_path(file_path)?;
        let limit = max_count
            .unwrap_or(DEFAULT_FILE_HISTORY_LIMIT)
            .clamp(1, MAX_FILE_HISTORY_LIMIT);
        let skip = skip.unwrap_or(0);
        // An unborn HEAD has no file history at all; treat it as an empty page.
        let head = run_git_checked(self.root(), ["rev-parse", "--verify", "HEAD"])?;
        if !head.status.success() || !looks_like_hash(String::from_utf8_lossy(&head.stdout).trim()) {
            return Ok(FileHistoryPage {
                entries: Vec::new(),
                has_more: false,
            });
        }

        let fetch = (limit.saturating_add(1)).to_string();
        let skip_arg = format!("--skip={skip}");
        // `--literal-pathspecs` is a global option: it has to precede `log`.
        // The file comes after `--`, so leading dashes and glob characters in
        // intermediate directories cannot turn into options or pathspec magic.
        let args = [
            "--literal-pathspecs",
            "log",
            "--follow",
            "--name-status",
            "-z",
            &format!("--max-count={fetch}"),
            &skip_arg,
            FILE_HISTORY_FORMAT,
            "--",
            &path,
        ];
        let output = run_git(self.root(), args)?;
        let mut entries = parse_file_history(&output.stdout);
        let has_more = entries.len() > limit;
        entries.truncate(limit);
        Ok(FileHistoryPage { entries, has_more })
    }

    /// The patch for `file_path` at one historical commit. The OID is verified
    /// first and the path is validated + passed after `--` as a literal
    /// pathspec. `--root` makes a root commit's added file show up too, and
    /// `-M` follows a rename when git can pair the two paths. `-m` together
    /// with `--first-parent` yields a regular two-parent diff for merge
    /// commits, which `parse_unified_diff` can read; the fixed prefixes undo
    /// `diff.noprefix` / `diff.mnemonicPrefix` from the user's config so the
    /// shared header parser always sees `a/` and `b/` paths.
    pub fn get_file_diff_at_commit(&self, oid: &str, file_path: &str) -> Result<FileDiff> {
        let path = safe_file_path(file_path)?;
        let oid = resolve_history_oid(self.root(), oid)?;
        let args = [
            "-c",
            "core.quotePath=false",
            // Global option before `show`: a filename with `*`/`?`/`[` is literal.
            "--literal-pathspecs",
            "show",
            "--format=",
            "--patch",
            "-M",
            "--root",
            "-m",
            "--first-parent",
            "--full-index",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "--no-color",
            "--no-ext-diff",
            oid.as_str(),
            "--",
            path.as_str(),
        ];
        let output = run_git(self.root(), args)?;
        let text = String::from_utf8_lossy(&output.stdout);
        let mut files = parse_unified_diff(self, &text)?;
        let position = files.iter().position(|file| {
            file.path == path || file.old_path.as_deref() == Some(path.as_str())
        });
        match position {
            Some(position) => Ok(files.remove(position)),
            // A commit can touch the file without producing a patch (mode-only
            // on some git versions, or an empty blob). Give the UI an honest
            // empty diff instead of making the whole viewer fail.
            None => Ok(FileDiff {
                path,
                old_path: None,
                status: FileStatus::Modified,
                is_binary: false,
                old_size: None,
                new_size: None,
                hunks: Vec::new(),
                truncated: false,
                total_lines: 0,
                notice: Some("No changes to this file at this commit.".to_string()),
            }),
        }
    }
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

        // GIT-73: a hex query that resolves to a real commit is an exact lookup
        // rather than a message grep. Everything else is a literal,
        // case-insensitive message pattern; both forms are passed with `=` so a
        // value beginning with `-` can never be parsed as another git option.
        let query = clean_filter(opts.query.as_ref());
        let author = clean_filter(opts.author.as_ref());
        let path_filter = clean_filter(opts.path_filter.as_ref());

        // A path outside the repository is a normal intermediate keystroke, not
        // a git failure: report no matches instead of an error toast.
        if path_filter
            .as_deref()
            .is_some_and(|value| !path_filter_in_repo(root, value))
        {
            return Ok((Vec::new(), false, anchor, Some(head_hash)));
        }

        // Only a long enough hex prefix is an exact SHA lookup; short hex words
        // stay literal, case-insensitive message patterns.
        let mut sha_match = query
            .as_deref()
            .filter(|value| value.len() >= MIN_SHA_QUERY_LEN && looks_like_hex_rev(value))
            .and_then(|value| resolve_commit(root, value));

        // An exact hash still respects the active scope. If the resolved commit
        // is not reachable here, fall back to `--grep` so message matches for
        // the hex word are not hidden (off-branch, dangling or all-refs cases).
        if let Some(hash) = sha_match.as_deref() {
            if !sha_in_scope(root, hash, scope, anchor.as_deref())? {
                sha_match = None;
            }
        }

        // An exact hash resolves to at most one commit, so `skip` beyond the
        // first item is an empty page. Handled here because `--max-count` makes
        // some git versions ignore `--no-walk` and walk the ancestors instead.
        if sha_match.is_some() && skip > 0 {
            return Ok((Vec::new(), false, anchor, Some(head_hash)));
        }

        // `--literal-pathspecs` is a global option, so it must precede `log`.
        // All other options precede the `--` separator; the path comes after it
        // so leading dashes and glob characters stay literal.
        let mut args: Vec<String> = Vec::with_capacity(12);
        if path_filter.is_some() {
            args.push("--literal-pathspecs".to_string());
        }
        args.push("log".to_string());
        if let Some(hash) = sha_match.as_deref() {
            // With no `--max-count`, `--no-walk` emits exactly the one commit.
            args.push("--no-walk".to_string());
            args.push(hash.to_string());
        } else {
            match scope {
                HistoryScope::AllRefs => args.push("--all".to_string()),
                HistoryScope::CurrentBranch => {
                    args.push(anchor.as_deref().unwrap_or("HEAD").to_string());
                }
            }
            args.push(count_arg);
            args.push(skip_arg);
        }
        if (query.is_some() && sha_match.is_none()) || author.is_some() {
            args.push("--fixed-strings".to_string());
            args.push("--regexp-ignore-case".to_string());
        }
        if sha_match.is_none() {
            if let Some(value) = query {
                args.push(format!("--grep={value}"));
            }
        }
        if let Some(value) = author {
            args.push(format!("--author={value}"));
        }
        args.push(LOG_FORMAT.to_string());
        if let Some(value) = path_filter {
            args.push("--".to_string());
            args.push(value.to_string());
        }

        let output = run_git(root, &args)?;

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
    use crate::model::SnapshotOptions;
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

    /// Like `commit_file`, but with a custom identity for author-filter tests.
    fn commit_as(repo: &Path, file: &str, message: &str, name: &str, email: &str) -> String {
        fs::write(repo.join(file), format!("{file}\n")).expect("failed to write file");
        git_ok(repo, &["add", "--", file]);
        let output = Command::new("git")
            .arg("-C")
            .arg(repo)
            .args(["commit", "-q", "-m", message])
            .env("GIT_AUTHOR_NAME", name)
            .env("GIT_AUTHOR_EMAIL", email)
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
            "commit failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        git_ok(repo, &["rev-parse", "HEAD"])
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

    // GIT-73: message search is a literal, case-insensitive grep. Regex
    // metacharacters (e.g. `[GIT-60]`) must match themselves, and a value that
    // looks like a flag must be treated as text rather than parsed as an option.
    #[test]
    fn walk_history_page_query_grep_is_literal_and_case_insensitive() {
        let repo = init("grep");
        commit_file(&repo.path, "a.txt", "Fix [GIT-60] performance");
        let other = commit_file(&repo.path, "b.txt", "unrelated change");
        let git_repo = repo.git_repo();

        let exact = git_repo
            .walk_history_page(&HistoryOptions {
                query: Some("[GIT-60]".into()),
                ..Default::default()
            })
            .expect("literal grep");
        assert_eq!(exact.commits.len(), 1);
        assert_eq!(exact.commits[0].subject, "Fix [GIT-60] performance");

        let insensitive = git_repo
            .walk_history_page(&HistoryOptions {
                query: Some("fix [git-60]".into()),
                ..Default::default()
            })
            .expect("case-insensitive grep");
        assert_eq!(insensitive.commits.len(), 1);
        assert_eq!(insensitive.commits[0].subject, "Fix [GIT-60] performance");

        // `--grep=--all` is one argument; git cannot interpret it as `--all`.
        let injected = git_repo
            .walk_history_page(&HistoryOptions {
                query: Some("--all".into()),
                ..Default::default()
            })
            .expect("flag-shaped query must not error");
        assert!(injected.commits.is_empty());
        assert_eq!(injected.scope, HistoryScope::CurrentBranch);

        // An unresolvable hex-looking query is just a literal message pattern.
        let hex_text = git_repo
            .walk_history_page(&HistoryOptions {
                query: Some("deadbeef".into()),
                ..Default::default()
            })
            .expect("hex-like text grep");
        assert!(hex_text.commits.is_empty());
        assert_eq!(
            git_repo
                .walk_history_page(&HistoryOptions::default())
                .expect("unfiltered")
                .commits[0]
                .hash,
            other,
            "unfiltered search still returns the newest commit"
        );
    }

    #[test]
    fn walk_history_page_query_lookup_by_commit_hash() {
        let repo = init("sha-search");
        let first = commit_file(&repo.path, "a.txt", "first");
        let second = commit_file(&repo.path, "b.txt", "second");
        git_ok(&repo.path, &["checkout", "-q", "-b", "side"]);
        let side = commit_file(&repo.path, "side.txt", "side only");
        git_ok(&repo.path, &["checkout", "-q", "main"]);
        let git_repo = repo.git_repo();

        for needle in [second.as_str(), &second[..8], &second[..7]] {
            let page = git_repo
                .walk_history_page(&HistoryOptions {
                    query: Some(needle.to_string()),
                    ..Default::default()
                })
                .expect("sha lookup");
            assert_eq!(page.commits.len(), 1, "query {needle}");
            assert_eq!(page.commits[0].hash, second);
            assert!(!page.has_more);
        }

        // A commit off HEAD is invisible on the current branch, findable with
        // the all-refs scope, and the returned anchor/scope stay consistent.
        let current = git_repo
            .walk_history_page(&HistoryOptions {
                query: Some(side[..8].to_string()),
                ..Default::default()
            })
            .expect("off-branch sha on current branch");
        assert!(current.commits.is_empty());

        let all = git_repo
            .walk_history_page(&HistoryOptions {
                query: Some(side[..8].to_string()),
                scope: Some(HistoryScope::AllRefs),
                ..Default::default()
            })
            .expect("off-branch sha across refs");
        assert_eq!(all.commits.len(), 1);
        assert_eq!(all.commits[0].hash, side);
        assert_eq!(all.scope, HistoryScope::AllRefs);
        assert_eq!(all.anchor, None);

        // Skipping past the one exact match yields an empty page, not an error.
        let skipped = git_repo
            .walk_history_page(&HistoryOptions {
                query: Some(first[..8].to_string()),
                skip: Some(1),
                ..Default::default()
            })
            .expect("sha lookup with skip");
        assert!(skipped.commits.is_empty());
        assert!(!skipped.has_more);
    }

    #[test]
    fn walk_history_page_short_hex_words_stay_message_greps() {
        let repo = init("hex-words");
        commit_file(&repo.path, "a.txt", "Remove dead code");
        commit_file(&repo.path, "b.txt", "refactor the facade pattern");
        let git_repo = repo.git_repo();

        // `dead` (4) and `facade` (6) are ordinary English words that happen to
        // be valid hex. They must never be treated as commit hash lookups.
        let dead = git_repo
            .walk_history_page(&HistoryOptions {
                query: Some("dead".into()),
                ..Default::default()
            })
            .expect("short hex word grep");
        assert_eq!(dead.commits.len(), 1);
        assert_eq!(dead.commits[0].subject, "Remove dead code");

        let facade = git_repo
            .walk_history_page(&HistoryOptions {
                query: Some("facade".into()),
                ..Default::default()
            })
            .expect("six-char hex word grep");
        assert_eq!(facade.commits.len(), 1);
        assert_eq!(facade.commits[0].subject, "refactor the facade pattern");
    }

    #[test]
    fn walk_history_page_hex_query_out_of_scope_falls_back_to_grep() {
        let repo = init("hex-fallback");
        commit_file(&repo.path, "a.txt", "base");
        git_ok(&repo.path, &["checkout", "-q", "-b", "side"]);
        let side = commit_file(&repo.path, "side.txt", "side only");
        git_ok(&repo.path, &["checkout", "-q", "main"]);
        let prefix = &side[..8];
        let expected = format!("reference {prefix} in the message");
        let head = commit_file(&repo.path, "b.txt", &expected);
        let git_repo = repo.git_repo();

        // The SHA resolves, but it is off HEAD: the exact lookup is discarded
        // and the query greps messages instead of returning zero results.
        let current = git_repo
            .walk_history_page(&HistoryOptions {
                query: Some(prefix.to_string()),
                ..Default::default()
            })
            .expect("off-scope hex query");
        assert_eq!(current.commits.len(), 1);
        assert_eq!(current.commits[0].hash, head);
        assert_eq!(current.commits[0].subject, expected);

        // Across refs the commit is in scope, so the exact SHA still wins.
        let all = git_repo
            .walk_history_page(&HistoryOptions {
                query: Some(prefix.to_string()),
                scope: Some(HistoryScope::AllRefs),
                ..Default::default()
            })
            .expect("hex query across refs");
        assert!(all.commits.iter().any(|commit| commit.hash == side));
    }

    #[test]
    fn walk_history_page_outside_repo_path_filter_is_empty_not_error() {
        let repo = init("outside-path");
        commit_file(&repo.path, "a.txt", "a commit");
        let git_repo = repo.git_repo();

        // Every one of these makes `git log -- <path>` exit 128; while typing,
        // they must read as "no matches" rather than surface an error toast.
        for value in ["../outside", "/tmp/definitely-not-in-repo", "a.txt/../.."] {
            let page = git_repo
                .walk_history_page(&HistoryOptions {
                    path_filter: Some(value.into()),
                    ..Default::default()
                })
                .expect("outside path must not error");
            assert!(page.commits.is_empty(), "path {value}");
        }

        let inside = git_repo
            .walk_history_page(&HistoryOptions {
                path_filter: Some("a.txt".into()),
                ..Default::default()
            })
            .expect("in-repo path");
        assert_eq!(inside.commits.len(), 1);
    }

    #[test]
    fn walk_history_page_filters_trim_and_keep_pasted_text() {
        let repo = init("filter-clean");
        commit_file(&repo.path, "a.txt", "Fix the parser");
        let git_repo = repo.git_repo();

        // Whitespace-only input is no filter at all, so the full history shows.
        for value in ["   ", "\t\n", " \u{000b} "] {
            let page = git_repo
                .walk_history_page(&HistoryOptions {
                    query: Some(value.into()),
                    ..Default::default()
                })
                .expect("whitespace-only query");
            assert_eq!(page.commits.len(), 1, "query {value:?}");
        }

        // A pasted value ending in a newline still matches the intended word.
        let pasted = git_repo
            .walk_history_page(&HistoryOptions {
                query: Some("parser\n".into()),
                ..Default::default()
            })
            .expect("pasted query");
        assert_eq!(pasted.commits.len(), 1);
    }

    #[test]
    fn walk_history_page_author_filter_is_literal_and_case_insensitive() {
        let repo = init("author");
        commit_as(
            &repo.path,
            "a.txt",
            "from ada",
            "Ada Lovelace",
            "ada@example.com",
        );
        commit_as(
            &repo.path,
            "b.txt",
            "from grace",
            "Grace Hopper",
            "grace@example.com",
        );
        let git_repo = repo.git_repo();

        let ada = git_repo
            .walk_history_page(&HistoryOptions {
                author: Some("ADA".into()),
                ..Default::default()
            })
            .expect("author filter");
        assert_eq!(ada.commits.len(), 1);
        assert_eq!(ada.commits[0].author_name, "Ada Lovelace");

        let combined = git_repo
            .walk_history_page(&HistoryOptions {
                author: Some("grace".into()),
                query: Some("from ada".into()),
                ..Default::default()
            })
            .expect("author + query");
        assert!(combined.commits.is_empty(), "filters must be ANDed");

        let injected = git_repo
            .walk_history_page(&HistoryOptions {
                author: Some("--all".into()),
                ..Default::default()
            })
            .expect("flag-shaped author must not error");
        assert!(injected.commits.is_empty());
    }

    #[test]
    fn walk_history_page_path_filter_is_literal_and_handles_dashes_and_globs() {
        let repo = init("paths");
        fs::create_dir_all(repo.path.join("src")).expect("create src dir");
        fs::create_dir_all(repo.path.join("feature")).expect("create feature dir");
        let src = commit_file(&repo.path, "src/main.rs", "src work");
        let dashed = commit_file(&repo.path, "-leading-dash.txt", "dash work");
        let bracket = commit_file(&repo.path, "feature/[x].txt", "bracket work");
        let star = commit_file(&repo.path, "*.txt", "star work");
        let notes = commit_file(&repo.path, "notes.txt", "notes work");
        let git_repo = repo.git_repo();

        let expect_only = |opts: HistoryOptions, expected: &str| {
            let page = git_repo.walk_history_page(&opts).expect("path filter");
            assert_eq!(
                page.commits.len(),
                1,
                "expected one match for {:?}: {:?}",
                opts.path_filter,
                page.commits
            );
            assert_eq!(page.commits[0].hash, expected);
        };

        expect_only(
            HistoryOptions {
                path_filter: Some("src".into()),
                ..Default::default()
            },
            &src,
        );
        expect_only(
            HistoryOptions {
                path_filter: Some("-leading-dash.txt".into()),
                ..Default::default()
            },
            &dashed,
        );
        expect_only(
            HistoryOptions {
                path_filter: Some("feature/[x].txt".into()),
                ..Default::default()
            },
            &bracket,
        );
        expect_only(
            HistoryOptions {
                path_filter: Some("*.txt".into()),
                ..Default::default()
            },
            &star,
        );
        expect_only(
            HistoryOptions {
                path_filter: Some("notes.txt".into()),
                ..Default::default()
            },
            &notes,
        );

        // A blank/flag-shaped path is ignored rather than passed to git.
        let blank = git_repo
            .walk_history_page(&HistoryOptions {
                path_filter: Some("   ".into()),
                ..Default::default()
            })
            .expect("blank path filter");
        assert_eq!(blank.commits.len(), 5);
    }

    #[test]
    fn walk_history_page_filters_paginate_and_keep_paging_metadata() {
        let repo = init("filter-pages");
        commit_file(&repo.path, "a.txt", "ticket-42 one");
        commit_file(&repo.path, "b.txt", "other");
        commit_file(&repo.path, "c.txt", "ticket-42 two");
        commit_file(&repo.path, "d.txt", "ticket-42 three");
        let tip = commit_file(&repo.path, "e.txt", "ticket-42 four");
        let git_repo = repo.git_repo();

        let first = git_repo
            .walk_history_page(&HistoryOptions {
                query: Some("ticket-42".into()),
                limit: Some(2),
                ..Default::default()
            })
            .expect("filtered first page");
        assert_eq!(first.commits.len(), 2);
        assert_eq!(first.commits[0].subject, "ticket-42 four");
        assert_eq!(first.commits[1].subject, "ticket-42 three");
        assert!(first.has_more, "three matches remain after a two-item page");
        assert_eq!(first.scope, HistoryScope::CurrentBranch);
        assert_eq!(first.anchor.as_deref(), Some(tip.as_str()));

        let second = git_repo
            .walk_history_page(&HistoryOptions {
                query: Some("ticket-42".into()),
                limit: Some(2),
                skip: Some(2),
                ..Default::default()
            })
            .expect("filtered second page");
        assert_eq!(second.commits.len(), 2);
        assert_eq!(second.commits[0].subject, "ticket-42 two");
        assert_eq!(second.commits[1].subject, "ticket-42 one");
        assert!(!second.has_more);
        assert_eq!(second.anchor.as_deref(), Some(tip.as_str()));

        // The same filter works under the all-refs scope and the path filter
        // composes with pagination instead of resetting it.
        let all = git_repo
            .walk_history_page(&HistoryOptions {
                query: Some("ticket-42".into()),
                path_filter: Some("d.txt".into()),
                scope: Some(HistoryScope::AllRefs),
                ..Default::default()
            })
            .expect("filtered all-refs page");
        assert_eq!(all.commits.len(), 1);
        assert_eq!(all.commits[0].subject, "ticket-42 three");
        assert_eq!(all.scope, HistoryScope::AllRefs);
        assert_eq!(all.anchor, None);
    }

    #[test]
    fn snapshot_options_propagate_search_filters() {
        let repo = init("snapshot-filters");
        commit_file(&repo.path, "a.txt", "needle one");
        commit_file(&repo.path, "b.txt", "haystack");
        let repo = repo.git_repo();

        let snapshot = repo
            .snapshot_with_options(&SnapshotOptions {
                query: Some("needle".into()),
                ..Default::default()
            })
            .expect("filtered snapshot");
        assert_eq!(snapshot.commits.len(), 1);
        assert_eq!(snapshot.commits[0].subject, "needle one");
        assert!(snapshot.decorations.values().all(|decorations| !decorations.is_empty()));
    }

    // --- GIT-86: per-file history -------------------------------------------

    fn write_and_commit(repo: &Path, file: &str, content: &str, message: &str) -> String {
        fs::write(repo.join(file), content).expect("write file");
        git_ok(repo, &["add", "--", file]);
        git_ok(repo, &["commit", "-q", "-m", message]);
        git_ok(repo, &["rev-parse", "HEAD"])
    }

    #[test]
    fn file_history_follows_create_modify_rename_and_modify_again() {
        let repo = init("file-follow");
        let created = write_and_commit(
            &repo.path,
            "old.ts",
            "v1\n",
            "create old.ts",
        );
        let modified = write_and_commit(
            &repo.path,
            "old.ts",
            "v1\nv2\n",
            "modify old.ts",
        );
        git_ok(&repo.path, &["mv", "old.ts", "new.ts"]);
        git_ok(&repo.path, &["commit", "-q", "-m", "rename to new.ts"]);
        let renamed = git_ok(&repo.path, &["rev-parse", "HEAD"]);
        let last = write_and_commit(
            &repo.path,
            "new.ts",
            "v1\nv2\nv3\n",
            "modify new.ts",
        );

        let page = get_file_history(&repo.path, "new.ts", None, None).expect("file history");
        assert_eq!(page.entries.len(), 4);
        assert!(!page.has_more);

        let latest = &page.entries[0];
        assert_eq!(latest.oid, last);
        assert_eq!(latest.short_oid, short_hash(&last));
        assert_eq!(latest.summary, "modify new.ts");
        assert_eq!(latest.status, "M");
        assert_eq!(latest.path_at_commit, "new.ts");
        assert_eq!(latest.previous_path, None);
        assert_eq!(latest.author_name, "Test Author");
        assert_eq!(latest.author_email, "author@example.com");
        assert!(latest.timestamp > 0);

        let rename = &page.entries[1];
        assert_eq!(rename.oid, renamed);
        assert_eq!(rename.summary, "rename to new.ts");
        assert_eq!(rename.status, "R");
        // The path after the rename is what identifies the file at this commit;
        // the old path is exposed for the "renamed from …" badge.
        assert_eq!(rename.path_at_commit, "new.ts");
        assert_eq!(rename.previous_path.as_deref(), Some("old.ts"));

        assert_eq!(page.entries[2].oid, modified);
        assert_eq!(page.entries[2].status, "M");
        assert_eq!(page.entries[2].path_at_commit, "old.ts");
        assert_eq!(page.entries[2].previous_path, None);
        assert_eq!(page.entries[3].oid, created);
        assert_eq!(page.entries[3].status, "A");
        assert_eq!(page.entries[3].summary, "create old.ts");

        // The patch at each entry uses that entry's path, including the root
        // commit (which has no parent) and the pre-rename name.
        let root_diff =
            get_file_diff_at_commit(&repo.path, &created, &page.entries[3].path_at_commit)
                .expect("root commit file diff");
        assert_eq!(root_diff.path, "old.ts");
        assert_eq!(root_diff.status, FileStatus::Added);
        assert!(root_diff.hunks[0].lines.iter().any(|line| line.content == "v1"));
        let old_diff =
            get_file_diff_at_commit(&repo.path, &modified, &page.entries[2].path_at_commit)
                .expect("pre-rename file diff");
        assert_eq!(old_diff.path, "old.ts");
        assert_eq!(old_diff.status, FileStatus::Modified);
        let new_diff =
            get_file_diff_at_commit(&repo.path, &last, &page.entries[0].path_at_commit)
                .expect("post-rename file diff");
        assert_eq!(new_diff.path, "new.ts");
        assert!(new_diff.hunks[0].lines.iter().any(|line| line.content == "v3"));

        assert!(
            get_file_diff_at_commit(&repo.path, "--all", "new.ts").is_err(),
            "a flag-shaped OID must be rejected"
        );
    }

    #[test]
    fn file_history_paginates_with_skip_and_has_more() {
        let repo = init("file-pages");
        for index in 0..5 {
            write_and_commit(
                &repo.path,
                "tracked.txt",
                &format!("line {index}\n"),
                &format!("edit {index}"),
            );
        }

        let first = get_file_history(&repo.path, "tracked.txt", Some(2), Some(0))
            .expect("first page");
        assert_eq!(first.entries.len(), 2);
        assert!(first.has_more);
        assert_eq!(first.entries[0].summary, "edit 4");
        assert_eq!(first.entries[1].summary, "edit 3");

        let second = get_file_history(&repo.path, "tracked.txt", Some(2), Some(2))
            .expect("second page");
        assert_eq!(second.entries.len(), 2);
        assert!(second.has_more);
        assert_eq!(second.entries[0].summary, "edit 2");
        assert_eq!(second.entries[1].summary, "edit 1");

        let last = get_file_history(&repo.path, "tracked.txt", Some(2), Some(4))
            .expect("last page");
        assert_eq!(last.entries.len(), 1);
        assert_eq!(last.entries[0].summary, "edit 0");
        assert!(!last.has_more);

        let beyond = get_file_history(&repo.path, "tracked.txt", Some(2), Some(10))
            .expect("empty page past the end");
        assert!(beyond.entries.is_empty());
        assert!(!beyond.has_more);

        // An unborn HEAD is an empty page, not an error.
        let empty = init("file-empty");
        let unborn = get_file_history(&empty.path, "missing.txt", None, None).expect("unborn");
        assert!(unborn.entries.is_empty());
        assert!(!unborn.has_more);
    }

    #[test]
    fn file_history_parses_special_filenames_and_normalizes_backslashes() {
        let repo = init("file-names");
        fs::create_dir_all(repo.path.join("src")).expect("src dir");
        fs::create_dir_all(repo.path.join("dir")).expect("dir dir");
        write_and_commit(&repo.path, "with space.txt", "a\n", "spaced");
        write_and_commit(&repo.path, "src/[x].txt", "b\n", "bracket");
        write_and_commit(&repo.path, "*.txt", "c\n", "star");
        write_and_commit(&repo.path, "dir/-leading.txt", "d\n", "nested dash");
        write_and_commit(&repo.path, "src/nested.txt", "e\n", "nested");

        for (input, summary) in [
            ("with space.txt", "spaced"),
            ("src/[x].txt", "bracket"),
            ("*.txt", "star"),
            ("dir/-leading.txt", "nested dash"),
            ("src\\nested.txt", "nested"),
        ] {
            let page = get_file_history(&repo.path, input, None, None)
                .unwrap_or_else(|err| panic!("history for {input}: {err:?}"));
            assert_eq!(page.entries.len(), 1, "path {input}");
            assert_eq!(page.entries[0].summary, summary, "path {input}");
            assert!(!page.entries[0].path_at_commit.contains('\\'));
        }
    }

    #[test]
    fn file_history_rejects_paths_outside_the_repository() {
        let repo = init("file-unsafe");
        write_and_commit(&repo.path, "ok.txt", "ok\n", "ok");
        for path in [
            "../outside.txt",
            "ok/../outside.txt",
            "-dash.txt",
            "./-dash.txt",
            "/tmp/x",
            ".git/config",
            "",
            "   ",
        ] {
            assert!(
                get_file_history(&repo.path, path, None, None).is_err(),
                "path {path:?} must be rejected"
            );
        }
        let page = get_file_history(&repo.path, "ok.txt", None, None).expect("safe path");
        assert_eq!(page.entries.len(), 1);
    }

    /// A commit with no name-status block is followed directly by the next
    /// commit's header. Consuming that header as a status field used to drop
    /// the commit entirely (the `continue` ran after `index += 1`).
    #[test]
    fn file_history_parse_keeps_commit_after_missing_name_status() {
        let header = |oid: &str, subject: &str, time: &str| {
            format!(
                "\x1e{oid}\x1fTest Author\x1fauthor@example.com\x1f{time}\x1f{subject}\x1e"
            )
        };
        let skipped = header(&"a".repeat(40), "merge with no name status", "1700000000");
        let kept = header(&"b".repeat(40), "real change", "1700000001");
        let stdout = format!("{skipped}\0{kept}\0M\0tracked.txt\0");

        let entries = parse_file_history(stdout.as_bytes());
        assert_eq!(entries.len(), 1, "next commit was swallowed: {entries:?}");
        assert_eq!(entries[0].oid, "b".repeat(40));
        assert_eq!(entries[0].summary, "real change");
        assert_eq!(entries[0].status, "M");
        assert_eq!(entries[0].path_at_commit, "tracked.txt");
    }

    #[test]
    fn file_history_diff_neutralizes_user_prefix_config() {
        let repo = init("file-diff-prefix");
        let hash = write_and_commit(&repo.path, "tracked.txt", "one\n", "add tracked.txt");
        git_ok(&repo.path, &["config", "diff.noprefix", "true"]);
        git_ok(&repo.path, &["config", "diff.mnemonicPrefix", "true"]);

        let recorder = crate::util::git_call_log::Recorder::start();
        let diff = get_file_diff_at_commit(&repo.path, &hash, "tracked.txt").expect("file diff");
        let calls = recorder.calls();
        drop(recorder);

        let show = calls
            .iter()
            .find(|argv| argv.iter().any(|arg| arg == "show"))
            .expect("git show must be called");
        for flag in [
            "-m",
            "--first-parent",
            "--src-prefix=a/",
            "--dst-prefix=b/",
            "--full-index",
        ] {
            assert!(show.iter().any(|arg| arg == flag), "missing {flag}: {show:?}");
        }
        assert_eq!(diff.notice, None, "the patch must be parsed: {diff:?}");
        assert!(
            diff.hunks
                .iter()
                .any(|hunk| hunk.lines.iter().any(|line| line.content == "one")),
            "no parsed hunk: {diff:?}"
        );
    }

    #[test]
    fn file_history_diff_of_merge_commit_uses_first_parent() {
        let repo = init("file-diff-merge");
        write_and_commit(&repo.path, "base.txt", "base\n", "base");
        git_ok(&repo.path, &["checkout", "-q", "-b", "feature"]);
        write_and_commit(&repo.path, "merged.txt", "from feature\n", "feature adds file");
        git_ok(&repo.path, &["checkout", "-q", "main"]);
        write_and_commit(&repo.path, "main.txt", "main\n", "main work");
        git_ok(
            &repo.path,
            &["merge", "--no-ff", "-q", "-m", "merge feature", "feature"],
        );
        let merge = git_ok(&repo.path, &["rev-parse", "HEAD"]);

        let diff = get_file_diff_at_commit(&repo.path, &merge, "merged.txt").expect("merge diff");
        assert_eq!(diff.notice, None, "merge patch must be parsed: {diff:?}");
        assert!(
            diff.hunks
                .iter()
                .any(|hunk| hunk.lines.iter().any(|line| line.content == "from feature")),
            "merge diff missing added file: {diff:?}"
        );
    }

    // --- GIT-98: signature parsing and unsigned commits ---------------------

    #[test]
    fn parse_signature_covers_every_git_status_code() {
        for (code, status) in [
            ('G', "good"),
            ('B', "bad"),
            ('U', "untrusted"),
            ('X', "expired_key"),
            ('Y', "expired_sig"),
            ('R', "revoked"),
            ('E', "no_key"),
            ('N', "unsigned"),
        ] {
            let line = format!("{code}\0Ada Lovelace\0ABCDEF0123456789\n");
            let parsed = parse_signature(line.as_bytes());
            assert_eq!(parsed.status, status, "code {code}");
            assert_eq!(parsed.signer.as_deref(), Some("Ada Lovelace"));
            assert_eq!(parsed.key_id.as_deref(), Some("ABCDEF0123456789"));
        }
        // Unknown future codes must never be silently presented as "good".
        assert_eq!(parse_signature(b"?\0\0\n").status, "unknown");
    }

    #[test]
    fn parse_signature_treats_empty_signer_and_key_as_null() {
        let parsed = parse_signature(b"N\0\0\n");
        assert_eq!(parsed.status, "unsigned");
        assert_eq!(parsed.signer, None);
        assert_eq!(parsed.key_id, None);
    }

    #[test]
    fn unsigned_commit_returns_unsigned_signature() {
        let repo = init("signature");
        let hash = commit_file(&repo.path, "a.txt", "unsigned commit");
        let signature = get_commit_signature(&repo.path, &hash).expect("signature");
        assert_eq!(signature.status, "unsigned");
        assert_eq!(signature.signer, None);
        assert_eq!(signature.key_id, None);

        let err = get_commit_signature(&repo.path, "--all").expect_err("option injection");
        assert_eq!(err.kind, GitErrorKind::Other);
        let missing = get_commit_signature(&repo.path, "no-such-commit").expect_err("unknown oid");
        assert_eq!(missing.kind, GitErrorKind::BranchNotFound);

        // A short hash is accepted but always resolved to a full OID first.
        let short = get_commit_signature(&repo.path, &hash[..8]).expect("short oid");
        assert_eq!(short.status, "unsigned");
    }
}
