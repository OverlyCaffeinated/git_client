//! Unified diff inspection (GIT-14).
//!
//! Everything in this module is built on `git diff`. The same parser serves
//! commit diffs and working-tree diffs so the UI sees one consistent model.

use std::fs;
use std::path::{Component, Path};

use serde::{Deserialize, Serialize};

use crate::error::{GitError, GitErrorKind, Result};
use crate::model::{DiffHunk, DiffLine, FileDiff, FileDiffSummary, FileStatus, LineOrigin};
use crate::util::{run_git, run_git_checked, run_git_text};
use crate::GitRepo;

/// Largest blob returned inline by `get_file_content_at_rev`. Larger files are
/// reported with `truncated: true` instead of flooding the IPC bridge.
const MAX_FILE_BLOB_BYTES: usize = 2 * 1024 * 1024;

/// Optional knobs for diff generation (GIT-88). Every field is optional, so
/// existing callers that pass `DiffOptions::default()` keep the historical
/// `git diff` behaviour and need no changes.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiffOptions {
    /// Map to `-w` / `--ignore-all-space` when true.
    pub ignore_whitespace: Option<bool>,
    /// Map to `-U<n>`; clamped to `0..=10000` before reaching the argv.
    pub context_lines: Option<u32>,
}

impl DiffOptions {
    /// Append the option flags to a `git diff` argv. Callers must invoke this
    /// before the `--` that terminates the revision/path list.
    pub(crate) fn apply_to(&self, args: &mut Vec<String>) {
        if self.ignore_whitespace == Some(true) {
            args.push("-w".into());
        }
        if let Some(lines) = self.context_lines {
            // Never pass an unbounded value into `-U`: a hostile or accidental
            // u32 would otherwise ask Git to buffer an absurd hunk context.
            args.push(format!("-U{}", lines.min(10_000)));
        }
    }
}

/// Whole-file content at a revision, for the "View Full File" toggle (GIT-88).
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FileBlobContent {
    /// Repository-relative path requested by the caller.
    pub path: String,
    /// Revision requested by the caller (trimmed, never a leading dash).
    pub rev: String,
    /// UTF-8 text, or `null` for binary / oversized blobs.
    pub content: Option<String>,
    pub is_binary: bool,
    pub truncated: bool,
    pub size_bytes: u64,
}

/// Diffs larger than this are cut short; the UI offers to load the full text.
pub(crate) const MAX_DIFF_LINES: usize = 5000;
/// Safety net for the full ("load all") diff endpoints: a commit touching
/// hundreds of files must not flood the RPC bridge even though the per-file
/// cap above is respected. The lazy single-file endpoints are unaffected.
pub(crate) const MAX_COMMIT_DIFF_LINES: usize = 10_000;

impl GitRepo {
    /// Unified diffs for every changed file of a commit. Root commits are
    /// compared against the empty tree; merge commits against their first
    /// parent. The same parser used for working-tree diffs is reused here.
    pub fn commit_diff(&self, hash: &str) -> Result<Vec<FileDiff>> {
        self.commit_diff_with_options(hash, &DiffOptions::default())
    }

    /// GIT-88: same as [`GitRepo::commit_diff`], with whitespace/context knobs.
    pub fn commit_diff_with_options(
        &self,
        hash: &str,
        options: &DiffOptions,
    ) -> Result<Vec<FileDiff>> {
        let (base, hash) = commit_base_and_hash(self, hash)?;
        let mut files = self.diff_between_resolved(&base, &hash, options)?;
        // A stash created with `--include-untracked` keeps those files in a
        // third parent. Inspecting the stash hash must show them too, in both
        // the Inspector and the full-diff modal.
        if let Some(third) = self.stash_untracked_parent(&hash) {
            files.extend(self.commit_diff_with_options(&third, options)?);
        }
        Ok(cap_total_lines(files, MAX_COMMIT_DIFF_LINES))
    }

    /// Lightweight changed-file metadata for a commit: exact `+`/`-` counts and
    /// status from `git diff --raw --numstat -z`, without generating any hunk.
    /// Root commits and merges use the same base as `commit_diff`. Stash
    /// commits additionally include files from their untracked third parent.
    pub fn commit_files(&self, hash: &str) -> Result<Vec<FileDiffSummary>> {
        let (base, hash) = commit_base_and_hash(self, hash)?;
        let mut files = self.commit_files_between(&base, &hash)?;
        if let Some(third) = self.stash_untracked_parent(&hash) {
            let (third_base, third) = commit_base_and_hash(self, &third)?;
            for untracked in self.commit_files_between(&third_base, &third)? {
                if !files.iter().any(|file| file.path == untracked.path) {
                    files.push(untracked);
                }
            }
            files.sort_by(|left, right| left.path.cmp(&right.path));
        }
        Ok(files)
    }

    fn commit_files_between(&self, base: &str, hash: &str) -> Result<Vec<FileDiffSummary>> {
        let args: Vec<String> = vec![
            "-c".into(),
            "core.quotePath=false".into(),
            "diff".into(),
            "--raw".into(),
            "--numstat".into(),
            "-z".into(),
            "--find-renames".into(),
            base.to_string(),
            hash.to_string(),
            "--".into(),
        ];
        let output = run_git(self.root(), args)?;
        parse_file_summaries(&output.stdout)
    }

    /// Unified diff for exactly one file of a commit. Both the old and the new
    /// path are passed for renames, and `--literal-pathspecs` keeps names with
    /// globs, colons, spaces or leading dashes from being reinterpreted. A
    /// stashed untracked file falls back to the third parent's snapshot.
    pub fn commit_file_diff(
        &self,
        hash: &str,
        file_path: &str,
        old_path: Option<&str>,
    ) -> Result<Option<FileDiff>> {
        self.commit_file_diff_with_options(hash, file_path, old_path, &DiffOptions::default())
    }

    /// GIT-88: one file's patch from a commit with whitespace/context knobs.
    pub fn commit_file_diff_with_options(
        &self,
        hash: &str,
        file_path: &str,
        old_path: Option<&str>,
        options: &DiffOptions,
    ) -> Result<Option<FileDiff>> {
        let (base, hash) = commit_base_and_hash(self, hash)?;
        let diff = self.diff_one_path(&base, &hash, file_path, old_path, options)?;
        if diff.is_some() {
            return Ok(diff);
        }
        match self.stash_untracked_parent(&hash) {
            Some(third) => {
                let (third_base, third) = commit_base_and_hash(self, &third)?;
                self.diff_one_path(&third_base, &third, file_path, old_path, options)
            }
            None => Ok(None),
        }
    }

    // --- GIT-75: compare any two commits or branches -------------------------
    //
    // The three methods below mirror the GIT-64 lazy commit-diff endpoints:
    // lightweight summaries first, single-file patches on demand, and a capped
    // "All files" diff. Both revisions go through `resolve_commit`, so no raw
    // user string ever reaches `git diff`.

    /// Changed-file summaries between two commits/branches (no hunks yet).
    /// `three_dot = true` diffs `merge-base(base, target)..target` (PR style);
    /// `false` diffs the two trees directly (`base..target`).
    pub fn get_compare_files(
        &self,
        base: &str,
        target: &str,
        three_dot: bool,
    ) -> Result<Vec<FileDiffSummary>> {
        let (from, to) = compare_revisions(self, base, target, three_dot)?;
        let args: Vec<String> = vec![
            "-c".into(),
            "core.quotePath=false".into(),
            "diff".into(),
            "--raw".into(),
            "--numstat".into(),
            "-z".into(),
            "--find-renames".into(),
            from,
            to,
            "--".into(),
        ];
        let output = run_git(self.root(), args)?;
        parse_file_summaries(&output.stdout)
    }

    /// One file's patch from a comparison; `oldPath` is supplied for renames.
    /// Reuses `diff_one_path` so paths with globs/spaces/leading dashes stay
    /// literal and only the exact requested file is returned.
    pub fn get_compare_file_diff(
        &self,
        base: &str,
        target: &str,
        three_dot: bool,
        file_path: &str,
        old_path: Option<&str>,
    ) -> Result<Option<FileDiff>> {
        self.get_compare_file_diff_with_options(
            base, target, three_dot, file_path, old_path, &DiffOptions::default(),
        )
    }

    /// GIT-88: one file's patch from a comparison with diff options.
    pub fn get_compare_file_diff_with_options(
        &self,
        base: &str,
        target: &str,
        three_dot: bool,
        file_path: &str,
        old_path: Option<&str>,
        options: &DiffOptions,
    ) -> Result<Option<FileDiff>> {
        let (from, to) = compare_revisions(self, base, target, three_dot)?;
        // Identical endpoints have no patch. Without revisions `git diff`
        // would silently compare the index to the work tree instead.
        if from == to {
            return Ok(None);
        }
        self.diff_one_path(&from, &to, file_path, old_path, options)
    }

    /// Unified diffs for every changed file of a comparison ("All files").
    /// Capped at `MAX_COMMIT_DIFF_LINES` like `commit_diff`.
    pub fn get_compare_diff(
        &self,
        base: &str,
        target: &str,
        three_dot: bool,
    ) -> Result<Vec<FileDiff>> {
        self.get_compare_diff_with_options(base, target, three_dot, &DiffOptions::default())
    }

    /// GIT-88: capped full comparison diff with whitespace/context knobs.
    pub fn get_compare_diff_with_options(
        &self,
        base: &str,
        target: &str,
        three_dot: bool,
        options: &DiffOptions,
    ) -> Result<Vec<FileDiff>> {
        let (from, to) = compare_revisions(self, base, target, three_dot)?;
        let files = self.diff_between_resolved(&from, &to, options)?;
        Ok(cap_total_lines(files, MAX_COMMIT_DIFF_LINES))
    }

    /// Diff one path between two already-resolved tokens (commit OIDs or the
    /// empty tree of a root commit). Shared by commit single-file diffs.
    fn diff_one_path(
        &self,
        from: &str,
        to: &str,
        file_path: &str,
        old_path: Option<&str>,
        options: &DiffOptions,
    ) -> Result<Option<FileDiff>> {
        // An empty pathspec after `--` means "the whole repository"; never let
        // a bad caller turn a single-file request into a full diff.
        if file_path.is_empty() {
            return Ok(None);
        }
        let mut args: Vec<String> = vec![
            "-c".into(),
            "core.quotePath=false".into(),
            // Global option: it has to precede the subcommand (as in
            // `stage_files`) to disable all pathspec magic.
            "--literal-pathspecs".into(),
            "diff".into(),
            "--no-color".into(),
            "--no-ext-diff".into(),
            "--find-renames".into(),
            "--full-index".into(),
            "--src-prefix=a/".into(),
            "--dst-prefix=b/".into(),
        ];
        options.apply_to(&mut args);
        args.extend(diff_revisions(from, to)?);
        args.push("--".into());
        if let Some(old) = old_path {
            if !old.is_empty() && old != file_path {
                args.push(old.to_string());
            }
        }
        args.push(file_path.to_string());

        let output = run_git(self.root(), args)?;
        let files = parse_unified_diff(self, &String::from_utf8_lossy(&output.stdout))?;
        // Both pathspecs can match (e.g. a copy's source was also modified).
        // Git returns entries sorted by path, so `.next()` could be the old
        // path rather than the file the caller actually selected.
        Ok(files.into_iter().find(|file| file.path == file_path))
    }

    /// Diff between two tree-ish expressions. The special tokens `INDEX` and
    /// `WORKTREE` are accepted so callers can describe the three-way state
    /// without needing plumbing commands.
    pub fn diff_between(&self, from: &str, to: &str) -> Result<Vec<FileDiff>> {
        self.diff_between_with_options(from, to, &DiffOptions::default())
    }

    /// GIT-88: tree-ish diff with whitespace/context knobs.
    pub fn diff_between_with_options(
        &self,
        from: &str,
        to: &str,
        options: &DiffOptions,
    ) -> Result<Vec<FileDiff>> {
        let from = resolve_revision(self, from)?;
        let to = resolve_revision(self, to)?;
        self.diff_between_resolved(&from, &to, options)
    }

    /// Run a diff between already-verified tokens. A root commit's base is the
    /// empty *tree*, not a commit, so this path must not peel it with
    /// `^{commit}` again.
    fn diff_between_resolved(
        &self,
        from: &str,
        to: &str,
        options: &DiffOptions,
    ) -> Result<Vec<FileDiff>> {
        // Identical states produce no diff. Short-circuit before running
        // `git diff` — with no revisions that command would compare the index
        // to the worktree instead.
        if from == to || (is_special_token(&from) && from.eq_ignore_ascii_case(&to)) {
            return Ok(Vec::new());
        }

        let mut args: Vec<String> = vec![
            // Neutralise user config that would change the prefixes or the
            // quoting of paths and break the shared parser.
            "-c".into(),
            "core.quotePath=false".into(),
            "diff".into(),
            "--no-color".into(),
            "--no-ext-diff".into(),
            "--find-renames".into(),
            "--full-index".into(),
            "--src-prefix=a/".into(),
            "--dst-prefix=b/".into(),
        ];
        options.apply_to(&mut args);
        args.extend(diff_revisions(&from, &to)?);
        // Terminate the revision list so no value can be read as an option or
        // as a pathspec that happens to look like a revision.
        args.push("--".into());

        let output = run_git(self.root(), &args)?;
        // Lossy conversion guarantees no invalid UTF-8 ever reaches the UI.
        let text = String::from_utf8_lossy(&output.stdout);
        parse_unified_diff(self, &text)
    }

    /// Full text of one file at a revision (GIT-88 "View Full File"). The rev
    /// goes through `rev-parse --verify --end-of-options` and the path is
    /// validated lexically before it is embedded in `<oid>:<path>`.
    pub fn get_file_content_at_rev(&self, rev: &str, file_path: &str) -> Result<FileBlobContent> {
        let rev = rev.trim();
        if rev.is_empty() || rev.starts_with('-') || rev.as_bytes().contains(&0) {
            return Err(GitError::new(
                GitErrorKind::InvalidPath,
                "Enter a revision that does not start with a dash.",
            ));
        }
        let path = safe_blob_path(file_path)?;
        // Resolve to a full OID so neither the rev nor the path can be read as
        // a Git option or an ambiguous ref/path name.
        let oid = resolve_commit(self, rev)?;
        let spec = format!("{oid}:{path}");

        let size = run_git_text(self.root(), ["cat-file", "-s", spec.as_str()])?
            .trim()
            .parse::<u64>()
            .map_err(|_| {
                GitError::new(
                    GitErrorKind::Other,
                    "Could not determine the size of the file at this revision.",
                )
            })?;

        // Never stream an oversized blob: `cat-file blob` would buffer the
        // whole object before we could discard it, so an accidental 1 GB file
        // could exhaust memory. Report its true size with no text instead.
        if size > MAX_FILE_BLOB_BYTES as u64 {
            return Ok(FileBlobContent {
                path,
                rev: rev.to_string(),
                content: None,
                is_binary: false,
                truncated: true,
                size_bytes: size,
            });
        }

        let output = run_git(self.root(), ["cat-file", "blob", spec.as_str()])?;
        let bytes = &output.stdout;
        let shown = if bytes.len() > MAX_FILE_BLOB_BYTES {
            &bytes[..MAX_FILE_BLOB_BYTES]
        } else {
            bytes
        };
        let is_binary = shown.contains(&0);
        let truncated = size > MAX_FILE_BLOB_BYTES as u64 || bytes.len() > MAX_FILE_BLOB_BYTES;
        let content = if is_binary {
            None
        } else {
            Some(String::from_utf8_lossy(shown).into_owned())
        };

        Ok(FileBlobContent {
            path,
            rev: rev.to_string(),
            content,
            is_binary,
            truncated,
            size_bytes: size,
        })
    }
}

/// Free-function form of the command, taking an explicit repository path.
pub fn get_file_content_at_rev(
    repo_path: &Path,
    rev: &str,
    file_path: &str,
) -> Result<FileBlobContent> {
    GitRepo::open(repo_path)?.get_file_content_at_rev(rev, file_path)
}

/// Accept only safe repo-relative paths. Unlike a work-tree read there is no
/// filesystem canonicalization here (the file may have been deleted at HEAD),
/// so the checks are deliberately lexical: no absolute path, `..`, NUL, `.git`
/// component or leading dash can reach the `<oid>:<path>` object expression.
fn safe_blob_path(path: &str) -> Result<String> {
    let invalid = |message: &str| GitError::new(GitErrorKind::InvalidPath, message.to_string());
    if path.is_empty() {
        return Err(invalid("Refusing to load an empty file path."));
    }
    if path.as_bytes().contains(&0) {
        return Err(invalid("Refusing a path containing a NUL byte."));
    }
    // Git's object expression uses forward slashes on every platform. Treat a
    // backslash as a separator too, so a Windows-style path validates the same
    // way here as it does on Windows (Unix would see it as a literal filename).
    let normalized = path.replace('\\', "/");
    let raw = Path::new(&normalized);
    if raw.is_absolute() || normalized.starts_with('-') {
        return Err(invalid("Refusing an absolute path or one starting with '-'."));
    }
    let mut parts: Vec<String> = Vec::new();
    for component in raw.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(part) => {
                if part.eq_ignore_ascii_case(".git") {
                    return Err(invalid("Refusing to read a path inside '.git'."));
                }
                parts.push(part.to_string_lossy().into_owned());
            }
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(invalid("Refusing a path outside the repository."));
            }
        }
    }
    if parts.is_empty() || parts[0].starts_with('-') {
        return Err(invalid("Refusing an empty path or one starting with '-'."));
    }
    // Git's object expression uses forward slashes on every platform.
    Ok(parts.join("/"))
}

fn is_special_token(value: &str) -> bool {
    value.eq_ignore_ascii_case("index") || value.eq_ignore_ascii_case("worktree")
}

/// Resolve a commit to the `(base, commit)` pair used by commit diffs: root
/// commits compare against the empty tree, merges against their first parent.
/// Both values are full OIDs so they can never be read as options or ambiguous
/// ref/path names by `git diff`.
fn commit_base_and_hash(repo: &GitRepo, hash: &str) -> Result<(String, String)> {
    let hash = resolve_commit(repo, hash)?;
    // "<commit> [<parent> ...]" — a root commit prints only its own hash.
    let parents_line = run_git_text(
        repo.root(),
        ["rev-list", "--parents", "-n", "1", hash.as_str()],
    )?;
    let mut fields = parents_line.split_whitespace();
    let _commit = fields.next();
    let base = match fields.next() {
        Some(parent) => parent.to_string(),
        None => {
            // With stdin at EOF `hash-object` hashes an empty tree. Computing
            // it (instead of hard-coding the SHA-1 value) also works for
            // repositories using SHA-256 object ids.
            run_git_text(repo.root(), ["hash-object", "-t", "tree", "--stdin"])?
        }
    };
    Ok((base, hash))
}

/// Parse the NUL-delimited `--raw` + `--numstat` block into lightweight file
/// summaries. Git emits the raw records first (with status, modes and paths)
/// and the numstat records second (with counts); each `R`/`C` raw record owns
/// two paths (old then new) and its numstat record has an empty path field
/// followed by those same two paths.
fn parse_file_summaries(bytes: &[u8]) -> Result<Vec<FileDiffSummary>> {
    let fields: Vec<&[u8]> = bytes.split(|&byte| byte == 0).filter(|f| !f.is_empty()).collect();
    let mut raws: Vec<(String, Option<String>, FileStatus)> = Vec::new();
    let mut stats: Vec<(usize, usize, bool)> = Vec::new();
    let mut index = 0;

    while index < fields.len() {
        if fields[index].first() == Some(&b':') {
            let header = String::from_utf8_lossy(fields[index]);
            let mut parts = header[1..].split_whitespace();
            let old_mode = parts.next().unwrap_or("");
            let new_mode = parts.next().unwrap_or("").to_string();
            let _old_hash = parts.next();
            let _new_hash = parts.next();
            let code = parts.next().unwrap_or("M").chars().next().unwrap_or('M');
            index += 1;

            let paired = matches!(code, 'R' | 'C');
            let mut paths: Vec<String> = Vec::with_capacity(if paired { 2 } else { 1 });
            for _ in 0..if paired { 2 } else { 1 } {
                if index < fields.len() {
                    paths.push(String::from_utf8_lossy(fields[index]).into_owned());
                    index += 1;
                }
            }
            let old_path = if paired { paths.first().cloned() } else { None };
            let path = if paired {
                paths.get(1).cloned().unwrap_or_else(|| paths.first().cloned().unwrap_or_default())
            } else {
                paths.first().cloned().unwrap_or_default()
            };
            let status = match code {
                'A' => FileStatus::Added,
                'D' => FileStatus::Deleted,
                'R' => FileStatus::Renamed,
                'C' => FileStatus::Copied,
                'T' => FileStatus::TypeChanged,
                'U' => FileStatus::Conflict,
                // A mode-only change still arrives as `M`; report it like the
                // unified parser does so both endpoints agree.
                'M' if mode_type(old_mode) != mode_type(&new_mode) => FileStatus::TypeChanged,
                _ => FileStatus::Modified,
            };
            raws.push((path, old_path, status));
        } else {
            let record = String::from_utf8_lossy(fields[index]);
            // `splitn(3, ..)` keeps tabs that are part of the path itself; only
            // the two count columns are separators.
            let mut columns = record.splitn(3, '\t');
            let added = columns.next().unwrap_or("");
            let deleted = columns.next().unwrap_or("");
            let path = columns.next().unwrap_or("");
            let binary = added == "-" || deleted == "-";
            let additions = added.parse().unwrap_or(0);
            let deletions = deleted.parse().unwrap_or(0);
            index += if path.is_empty() {
                // Rename/copy: two more NUL fields carry the two paths. They
                // were already read from the matching raw record above.
                3
            } else {
                1
            };
            stats.push((additions, deletions, binary));
        }
    }

    Ok(raws
        .into_iter()
        .enumerate()
        .map(|(position, (path, old_path, status))| {
            let (additions, deletions, is_binary) =
                stats.get(position).copied().unwrap_or((0, 0, false));
            FileDiffSummary {
                path,
                old_path,
                status,
                additions,
                deletions,
                is_binary,
            }
        })
        .collect())
}

/// Bound the total number of hunk lines returned by a full diff endpoint.
/// Files past the cap are still reported, with empty hunks and `truncated`
/// set, so a 500-file commit stays cheap to serialize.
pub(crate) fn cap_total_lines(mut files: Vec<FileDiff>, limit: usize) -> Vec<FileDiff> {
    let total: usize = files.iter().map(|file| file.total_lines).sum();
    if total <= limit {
        return files;
    }
    let mut remaining = limit;
    for file in &mut files {
        if remaining == 0 {
            // Binary/mode-only/pure-rename files have no hunks; flagging them
            // would render "Diff truncated — showing the first 0 of 0 lines".
            if !file.hunks.is_empty() {
                file.truncated = true;
            }
            file.hunks.clear();
            continue;
        }
        let kept: usize = file.hunks.iter().map(|hunk| hunk.lines.len()).sum();
        if kept > remaining {
            file.hunks = truncate_hunks(std::mem::take(&mut file.hunks), remaining);
            file.truncated = true;
            remaining = 0;
        } else {
            remaining -= kept;
        }
    }
    files
}

/// Peel a user-supplied revision to a full commit OID. Leading dashes are
/// rejected and `--end-of-options` keeps the value from being parsed as a git
/// option; resolving the OID also avoids ref/path ambiguity in `git diff`.
fn resolve_commit(repo: &GitRepo, revision: &str) -> Result<String> {
    let revision = revision.trim();
    if revision.is_empty() || revision.starts_with('-') {
        return Err(GitError::new(
            GitErrorKind::Other,
            "Enter a revision that does not start with a dash.",
        ));
    }
    let spec = format!("{revision}^{{commit}}");
    let output = run_git_checked(
        repo.root(),
        ["rev-parse", "--verify", "--end-of-options", spec.as_str()],
    )?;
    if !output.status.success() {
        return Err(GitError::with_details(
            GitErrorKind::BranchNotFound,
            "The branch, tag or commit could not be found. It may have been deleted or renamed.",
            String::from_utf8_lossy(&output.stderr).trim().to_string(),
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// Resolve both sides of a comparison (GIT-75) and pick the tree to diff from.
///
/// Both values are full commit OIDs, so `git diff` can never reinterpret a ref
/// as an option or an ambiguous path. Three-dot mode uses the merge base of the
/// two commits; when histories are unrelated `git merge-base` fails and we fall
/// back to `base` so the command still yields a plain tree-to-tree diff.
fn compare_revisions(
    repo: &GitRepo,
    base: &str,
    target: &str,
    three_dot: bool,
) -> Result<(String, String)> {
    let base = resolve_commit(repo, base)?;
    let target = resolve_commit(repo, target)?;
    if !three_dot {
        return Ok((base, target));
    }
    let output = run_git_checked(
        repo.root(),
        ["merge-base", base.as_str(), target.as_str()],
    )?;
    let from = if output.status.success() {
        let merge_base = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if merge_base.is_empty() {
            base
        } else {
            merge_base
        }
    } else {
        base
    };
    Ok((from, target))
}

/// Resolve one side of a diff: special tokens pass through, everything else
/// becomes a verified commit OID.
fn resolve_revision(repo: &GitRepo, token: &str) -> Result<String> {
    if is_special_token(token) {
        Ok(token.to_string())
    } else {
        resolve_commit(repo, token)
    }
}

/// Translate the resolved `from`/`to` tokens into `git diff` arguments.
fn diff_revisions(from: &str, to: &str) -> Result<Vec<String>> {
    let is_worktree = |s: &str| s.eq_ignore_ascii_case("worktree");
    let is_index = |s: &str| s.eq_ignore_ascii_case("index");

    if from == to || (is_special_token(from) && from.eq_ignore_ascii_case(to)) {
        return Ok(Vec::new());
    }

    let mut args = Vec::new();
    if is_worktree(to) {
        if is_index(from) {
            // index -> worktree: plain `git diff` needs no revisions.
        } else {
            // commit -> worktree.
            args.push(from.to_string());
        }
    } else if is_index(to) {
        if is_worktree(from) {
            // worktree -> index: reverse the plain comparison.
            args.push("-R".into());
        } else {
            // commit -> index: compare the index against the commit.
            args.push("--cached".into());
            args.push(from.to_string());
        }
    } else if is_worktree(from) {
        // worktree -> commit: reverse the ordinary commit/worktree comparison.
        args.push("-R".into());
        args.push(to.to_string());
    } else if is_index(from) {
        // index -> commit: reverse the cached comparison.
        args.push("-R".into());
        args.push("--cached".into());
        args.push(to.to_string());
    } else {
        args.push(from.to_string());
        args.push(to.to_string());
    }
    Ok(args)
}

/// Builder for one hunk while its lines are being read.
#[derive(Default)]
struct HunkBuilder {
    header: String,
    old_start: usize,
    old_lines: usize,
    new_start: usize,
    new_lines: usize,
    /// Body lines still expected by the hunk header. While either is non-zero
    /// a `--- `/`+++ ` line is hunk content, not a file header.
    old_remaining: usize,
    new_remaining: usize,
    lines: Vec<DiffLine>,
    old_cursor: usize,
    new_cursor: usize,
}

/// Builder for one `diff --git` section.
#[derive(Default)]
struct FileBuilder {
    path: String,
    old_path: Option<String>,
    status: Option<FileStatus>,
    is_binary: bool,
    old_hash: Option<String>,
    new_hash: Option<String>,
    similarity: Option<u32>,
    old_mode: Option<String>,
    new_mode: Option<String>,
    hunks: Vec<DiffHunk>,
    current_hunk: Option<HunkBuilder>,
}

impl FileBuilder {
    fn flush_hunk(&mut self) {
        if let Some(hunk) = self.current_hunk.take() {
            if !hunk.lines.is_empty() {
                self.hunks.push(DiffHunk {
                    header: hunk.header,
                    old_start: hunk.old_start,
                    old_lines: hunk.old_lines,
                    new_start: hunk.new_start,
                    new_lines: hunk.new_lines,
                    lines: hunk.lines,
                });
            }
        }
    }

    fn append_line(&mut self, line: &str) {
        let Some(hunk) = self.current_hunk.as_mut() else {
            return;
        };
        let (origin, content) = if let Some(rest) = line.strip_prefix(' ') {
            (LineOrigin::Context, rest)
        } else if let Some(rest) = line.strip_prefix('-') {
            (LineOrigin::Deletion, rest)
        } else if let Some(rest) = line.strip_prefix('+') {
            (LineOrigin::Addition, rest)
        } else {
            // "\ No newline at end of file" and similar markers carry no
            // diff line numbers and are not content.
            return;
        };

        match origin {
            LineOrigin::Context => {
                hunk.lines.push(DiffLine {
                    origin,
                    old_number: Some(hunk.old_cursor),
                    new_number: Some(hunk.new_cursor),
                    content: content.to_string(),
                    no_newline: false,
                });
                hunk.old_cursor += 1;
                hunk.new_cursor += 1;
                hunk.old_remaining = hunk.old_remaining.saturating_sub(1);
                hunk.new_remaining = hunk.new_remaining.saturating_sub(1);
            }
            LineOrigin::Deletion => {
                hunk.lines.push(DiffLine {
                    origin,
                    old_number: Some(hunk.old_cursor),
                    new_number: None,
                    content: content.to_string(),
                    no_newline: false,
                });
                hunk.old_cursor += 1;
                hunk.old_remaining = hunk.old_remaining.saturating_sub(1);
            }
            LineOrigin::Addition => {
                hunk.lines.push(DiffLine {
                    origin,
                    old_number: None,
                    new_number: Some(hunk.new_cursor),
                    content: content.to_string(),
                    no_newline: false,
                });
                hunk.new_cursor += 1;
                hunk.new_remaining = hunk.new_remaining.saturating_sub(1);
            }
        }
    }

    /// `\ No newline at end of file` belongs to the line just before it. Keep
    /// that bit so the UI can rebuild an applicable patch (GIT-70).
    fn mark_no_newline(&mut self) {
        if let Some(hunk) = self.current_hunk.as_mut() {
            if let Some(line) = hunk.lines.last_mut() {
                line.no_newline = true;
            }
        }
    }

    fn set_new_path(&mut self, value: &str) {
        if let Some(path) = path_from_marker(value, "b/") {
            self.path = path;
        }
    }

    fn set_old_path(&mut self, value: &str) {
        self.old_path = path_from_marker(value, "a/");
    }

    fn finish(mut self, repo: &GitRepo) -> FileDiff {
        self.flush_hunk();

        let total_lines: usize = self.hunks.iter().map(|h| h.lines.len()).sum();
        let truncated = total_lines > MAX_DIFF_LINES;
        let hunks = if truncated {
            truncate_hunks(self.hunks, MAX_DIFF_LINES)
        } else {
            self.hunks
        };

        let mut status = self.status;
        if status.is_none() {
            if let (Some(old), Some(new)) = (&self.old_mode, &self.new_mode) {
                if mode_type(old) != mode_type(new) {
                    status = Some(FileStatus::TypeChanged);
                }
            }
        }
        let status = status.unwrap_or(FileStatus::Modified);

        let old_size = if self.is_binary {
            blob_size(repo, self.old_hash.as_deref())
        } else {
            None
        };
        let mut new_size = if self.is_binary {
            blob_size(repo, self.new_hash.as_deref())
        } else {
            None
        };
        if self.is_binary && status != FileStatus::Deleted && new_size.is_none() {
            // Working-tree blobs are not in the object database; fall back to
            // the file on disk for a useful size in the notice. A deleted file
            // has no new side — reading a file that happens to exist at that
            // path now would report a bogus size.
            new_size = worktree_size(repo, &self.path);
        }

        let path = if self.path.is_empty() {
            self.old_path.clone().unwrap_or_default()
        } else {
            self.path
        };

        let notice = if status == FileStatus::Renamed {
            Some(format!(
                "File renamed with {}% similarity",
                self.similarity.unwrap_or(100)
            ))
        } else if self.is_binary {
            Some(format!(
                "Binary file changed ({} → {} bytes)",
                old_size.unwrap_or(0),
                new_size.unwrap_or(0)
            ))
        } else if self.old_mode.is_some()
            && self.new_mode.is_some()
            && self.similarity.is_none()
            && !hunks.iter().any(|h| !h.lines.is_empty())
        {
            Some("File mode changed".to_string())
        } else {
            None
        };

        FileDiff {
            path,
            old_path: self.old_path,
            status,
            is_binary: self.is_binary,
            old_size,
            new_size,
            hunks,
            truncated,
            total_lines,
            notice,
        }
    }
}

fn truncate_hunks(hunks: Vec<DiffHunk>, limit: usize) -> Vec<DiffHunk> {
    let mut kept = Vec::new();
    let mut remaining = limit;
    for mut hunk in hunks {
        if remaining == 0 {
            break;
        }
        if hunk.lines.len() > remaining {
            hunk.lines.truncate(remaining);
        }
        remaining -= hunk.lines.len();
        if !hunk.lines.is_empty() {
            kept.push(hunk);
        }
    }
    kept
}

/// Parse a `git diff` unified patch into view models. Shared by commit diffs
/// and working-tree diffs so both go through identical hunk/line numbering.
pub(crate) fn parse_unified_diff(repo: &GitRepo, text: &str) -> Result<Vec<FileDiff>> {
    let mut files = Vec::new();
    let mut current: Option<FileBuilder> = None;

    for raw in text.lines() {
        let line = raw.trim_end_matches('\r');

        if let Some(rest) = line.strip_prefix("diff --git ") {
            if let Some(previous) = current.take() {
                files.push(previous.finish(repo));
            }
            let mut builder = FileBuilder::default();
            if let Some((old, new)) = diff_git_paths(rest) {
                builder.old_path = Some(old);
                builder.path = new;
            }
            current = Some(builder);
            continue;
        }

        let Some(builder) = current.as_mut() else {
            continue;
        };

        if line.starts_with("@@") {
            builder.flush_hunk();
            builder.current_hunk = parse_hunk_header(line);
            continue;
        }

        // The hunk header says how many old/new body lines follow. Until both
        // counts are exhausted, a line beginning with `--- ` or `+++ ` is a
        // deletion/addition whose content itself starts with `--`/`++` — not
        // a new file header. This also keeps the line numbers in sync.
        let in_hunk = builder
            .current_hunk
            .as_ref()
            .is_some_and(|h| h.old_remaining > 0 || h.new_remaining > 0);
        if in_hunk {
            if line.starts_with('\\') {
                // "\ No newline at end of file": metadata, not a diff line,
                // but the patch builder needs to know which line it belongs to.
                builder.mark_no_newline();
                continue;
            }
            if line.starts_with(' ') || line.starts_with('-') || line.starts_with('+') {
                builder.append_line(line);
                continue;
            }
        }

        if let Some(value) = line.strip_prefix("--- ") {
            builder.set_old_path(value);
        } else if let Some(value) = line.strip_prefix("+++ ") {
            builder.set_new_path(value);
        } else if let Some(value) = line.strip_prefix("rename from ") {
            builder.old_path = Some(unquote_path(value));
            builder.status = Some(FileStatus::Renamed);
        } else if let Some(value) = line.strip_prefix("rename to ") {
            builder.path = unquote_path(value);
            builder.status = Some(FileStatus::Renamed);
        } else if let Some(value) = line.strip_prefix("copy from ") {
            builder.old_path = Some(unquote_path(value));
            builder.status = Some(FileStatus::Copied);
        } else if let Some(value) = line.strip_prefix("copy to ") {
            builder.path = unquote_path(value);
            builder.status = Some(FileStatus::Copied);
        } else if let Some(value) = line.strip_prefix("similarity index ") {
            builder.similarity = parse_percent(value);
        } else if line.starts_with("new file mode ") {
            builder.status = Some(FileStatus::Added);
        } else if line.starts_with("deleted file mode ") {
            builder.status = Some(FileStatus::Deleted);
        } else if let Some(value) = line.strip_prefix("old mode ") {
            builder.old_mode = Some(value.trim().to_string());
        } else if let Some(value) = line.strip_prefix("new mode ") {
            builder.new_mode = Some(value.trim().to_string());
        } else if let Some(value) = line.strip_prefix("index ") {
            if let Some((old, new)) = parse_index_line(value) {
                builder.old_hash = Some(old);
                builder.new_hash = Some(new);
            }
        } else if line.starts_with("Binary files ") || line.starts_with("GIT binary patch") {
            builder.is_binary = true;
        } else if line.starts_with('\\') {
            builder.mark_no_newline();
        } else {
            builder.append_line(line);
        }
    }

    if let Some(last) = current {
        files.push(last.finish(repo));
    }
    Ok(files)
}

fn parse_hunk_header(line: &str) -> Option<HunkBuilder> {
    let after = line.strip_prefix("@@ -")?;
    let (old_spec, rest) = after.split_once(' ')?;
    let new_spec = rest.strip_prefix('+')?.split_whitespace().next()?;
    let (old_start, old_lines) = parse_range(old_spec)?;
    let (new_start, new_lines) = parse_range(new_spec)?;
    Some(HunkBuilder {
        header: line.to_string(),
        old_start,
        old_lines,
        new_start,
        new_lines,
        old_remaining: old_lines,
        new_remaining: new_lines,
        lines: Vec::new(),
        old_cursor: old_start,
        new_cursor: new_start,
    })
}

fn parse_range(spec: &str) -> Option<(usize, usize)> {
    let mut parts = spec.split(',');
    let start = parts.next()?.parse::<usize>().ok()?;
    let count = match parts.next() {
        Some(value) => value.parse::<usize>().ok()?,
        None => 1,
    };
    Some((start, count))
}

fn parse_percent(value: &str) -> Option<u32> {
    let value = value.trim().strip_suffix('%')?;
    value.trim().parse::<u32>().ok()
}

fn parse_index_line(value: &str) -> Option<(String, String)> {
    let hashes = value.split_whitespace().next()?;
    let (old, new) = hashes.split_once("..")?;
    if old.is_empty() || new.is_empty() {
        return None;
    }
    Some((old.to_string(), new.to_string()))
}

/// Size of a blob that exists in the object database. All-zero hashes (the
/// "missing" side of an add/delete) have no object and yield `None`.
fn blob_size(repo: &GitRepo, hash: Option<&str>) -> Option<u64> {
    let hash = hash?;
    if hash.is_empty() || hash.chars().all(|c| c == '0') {
        return None;
    }
    run_git_text(repo.root(), ["cat-file", "-s", hash])
        .ok()?
        .trim()
        .parse::<u64>()
        .ok()
}

fn worktree_size(repo: &GitRepo, path: &str) -> Option<u64> {
    if path.is_empty() {
        return None;
    }
    fs::metadata(repo.root().join(path)).ok().map(|m| m.len())
}

/// The file-type bits of a git mode (regular file / symlink / gitlink / tree).
/// Git writes modes in octal, so decimal parsing would mask the wrong bits.
fn mode_type(mode: &str) -> u32 {
    u32::from_str_radix(mode, 8).unwrap_or(0) & 0o170_000
}

/// Strip the prefix git puts in front of diff header paths. Normally `a/` and
/// `b/`, but mnemonic (`i/`, `w/`, `c/`) and no-prefix configurations are also
/// accepted so raw patches from any configuration remain parseable.
fn strip_diff_prefix<'a>(path: &'a str, preferred: &str) -> &'a str {
    if let Some(rest) = path.strip_prefix(preferred) {
        return rest;
    }
    for prefix in ["a/", "b/", "i/", "w/", "c/"] {
        if let Some(rest) = path.strip_prefix(prefix) {
            return rest;
        }
    }
    path
}

/// Parse the two paths in a `diff --git a/... b/...` header. The fallback is
/// only used when a section lacks `---`/`+++` or rename/copy headers.
fn diff_git_paths(rest: &str) -> Option<(String, String)> {
    let rest = rest.trim();
    let (old, new) = if rest.starts_with('"') {
        // A C-quoted first token may itself contain spaces; read it whole.
        let (old, remainder) = take_quoted_token(rest)?;
        let remainder = remainder.trim_start();
        let new = if remainder.starts_with('"') {
            take_quoted_token(remainder)?.0
        } else {
            remainder
        };
        (old, new)
    } else {
        // The old path is unquoted and may contain spaces, so split at the
        // last marker that starts the new token (quoted or bare).
        let split = rest
            .rfind(" \"b/")
            .or_else(|| rest.rfind(" b/"))?;
        (&rest[..split], &rest[split + 1..])
    };
    Some((
        strip_diff_prefix(&unquote_path(old), "a/").to_string(),
        strip_diff_prefix(&unquote_path(new), "b/").to_string(),
    ))
}

/// Extract one C-quoted token, including its surrounding quotes, and the
/// unconsumed remainder. Escaped quotes do not terminate the token.
fn take_quoted_token(input: &str) -> Option<(&str, &str)> {
    if !input.starts_with('"') {
        return None;
    }
    let bytes = input.as_bytes();
    let mut i = 1;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => i += 2,
            b'"' => return Some((&input[..=i], &input[i + 1..])),
            _ => i += 1,
        }
    }
    None
}

/// Decode a path used in a diff header. Git quotes paths containing spaces or
/// control characters and appends a tab as a terminator in `---`/`+++` lines.
fn unquote_path(value: &str) -> String {
    let value = value.trim_end_matches('\t');
    if value.len() >= 2 && value.starts_with('"') && value.ends_with('"') {
        decode_c_quotes(&value[1..value.len() - 1])
    } else {
        value.to_string()
    }
}

fn decode_c_quotes(inner: &str) -> String {
    let bytes = inner.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() {
            i += 1;
            match bytes[i] {
                b'n' => out.push(b'\n'),
                b't' => out.push(b'\t'),
                b'r' => out.push(b'\r'),
                b'a' => out.push(7),
                b'b' => out.push(8),
                b'f' => out.push(12),
                b'v' => out.push(11),
                b'\\' => out.push(b'\\'),
                b'"' => out.push(b'"'),
                digit @ b'0'..=b'7' => {
                    let mut value = (digit - b'0') as u32;
                    let mut copied = 1;
                    while copied < 3 && i + 1 < bytes.len() && (b'0'..=b'7').contains(&bytes[i + 1])
                    {
                        i += 1;
                        value = value * 8 + (bytes[i] - b'0') as u32;
                        copied += 1;
                    }
                    out.push(value as u8);
                }
                other => out.push(other),
            }
        } else {
            out.push(bytes[i]);
        }
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn path_from_marker(value: &str, prefix: &str) -> Option<String> {
    let decoded = unquote_path(value);
    if decoded == "/dev/null" || decoded.is_empty() {
        return None;
    }
    Some(strip_diff_prefix(&decoded, prefix).to_string())
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::model::CommitSummary;
    use crate::GitRepo;

    static NEXT: AtomicUsize = AtomicUsize::new(0);

    /// All diff content as one string, for asserting which side changed.
    fn patch_text(files: &[FileDiff]) -> String {
        files
            .iter()
            .flat_map(|f| f.hunks.iter())
            .flat_map(|h| h.lines.iter())
            .map(|l| {
                let marker = match l.origin {
                    LineOrigin::Context => ' ',
                    LineOrigin::Deletion => '-',
                    LineOrigin::Addition => '+',
                };
                format!("{marker}{}", l.content)
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    struct TestRepo {
        dir: PathBuf,
        repo: GitRepo,
        /// Empty config file kept outside the work tree: Suppresses the
        /// machine's global/system Git config without polluting status.
        config_file: PathBuf,
    }

    impl TestRepo {
        fn new() -> Self {
            let unique = format!(
                "gitcore-diff-{}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0),
                NEXT.fetch_add(1, Ordering::Relaxed)
            );
            let dir = std::env::temp_dir().join(&unique);
            fs::create_dir_all(&dir).expect("create temp dir");
            let config_file = std::env::temp_dir().join(format!("{}-gitconfig", unique));
            fs::write(&config_file, b"").expect("create empty git config");
            let test = Self {
                dir: dir.clone(),
                repo: GitRepo { path: dir },
                config_file,
            };
            test.git(&["init", "-q"]);
            test.git(&["config", "user.name", "Test User"]);
            test.git(&["config", "user.email", "test@example.com"]);
            test
        }

        fn git(&self, args: &[&str]) -> String {
            let output = Command::new("git")
                .arg("-C")
                .arg(&self.dir)
                .env("GIT_AUTHOR_NAME", "Test User")
                .env("GIT_AUTHOR_EMAIL", "test@example.com")
                .env("GIT_COMMITTER_NAME", "Test User")
                .env("GIT_COMMITTER_EMAIL", "test@example.com")
                .env("GIT_CONFIG_GLOBAL", &self.config_file)
                .env("GIT_CONFIG_SYSTEM", &self.config_file)
                .args(args)
                .output()
                .expect("run git");
            assert!(
                output.status.success(),
                "git {:?} failed: {}",
                args,
                String::from_utf8_lossy(&output.stderr)
            );
            String::from_utf8_lossy(&output.stdout).trim().to_string()
        }

        /// The environment's default branch may be `main`, not `master`.
        fn default_branch(&self) -> String {
            self.git(&["symbolic-ref", "--short", "HEAD"])
        }

        fn write(&self, rel: &str, content: &[u8]) {
            let target = self.dir.join(rel);
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).expect("create parent dir");
            }
            fs::write(target, content).expect("write file");
        }

        fn commit(&self, message: &str) -> CommitSummary {
            self.git(&["add", "-A"]);
            self.git(&["commit", "-q", "-m", message]);
            let hash = self.git(&["rev-parse", "HEAD"]);
            self.repo
                .commit_detail(&hash)
                .expect("commit_detail")
                .expect("commit exists")
        }
    }

    impl Drop for TestRepo {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
            let _ = fs::remove_file(&self.config_file);
        }
    }

    #[test]
    fn commit_diff_reports_add_modify_delete_and_hunk_numbers() {
        let t = TestRepo::new();
        t.write("added.txt", b"one\n");
        t.write("modified.txt", b"a\nb\nc\n");
        t.write("deleted.txt", b"gone\n");
        let first = t.commit("base");

        t.write("modified.txt", b"a\nB\nc\nd\n");
        t.write("new.txt", b"brand new\n");
        fs::remove_file(t.dir.join("deleted.txt")).expect("delete file");
        let second = t.commit("changes");

        let diff = t.repo.commit_diff(&second.hash).expect("commit_diff");
        // `added.txt` is unchanged in the second commit, so only three files
        // (one modified, one added, one deleted) should appear.
        assert_eq!(diff.len(), 3);
        let by_path: std::collections::HashMap<_, _> =
            diff.iter().map(|f| (f.path.as_str(), f)).collect();

        assert_eq!(by_path["new.txt"].status, FileStatus::Added);
        assert_eq!(by_path["deleted.txt"].status, FileStatus::Deleted);
        assert_eq!(by_path["modified.txt"].status, FileStatus::Modified);

        let hunk = &by_path["modified.txt"].hunks[0];
        assert_eq!((hunk.old_start, hunk.old_lines), (1, 3));
        assert_eq!((hunk.new_start, hunk.new_lines), (1, 4));
        let numbered: Vec<_> = hunk
            .lines
            .iter()
            .map(|l| (l.origin, l.old_number, l.new_number))
            .collect();
        assert_eq!(
            numbered,
            vec![
                (LineOrigin::Context, Some(1), Some(1)),
                (LineOrigin::Deletion, Some(2), None),
                (LineOrigin::Addition, None, Some(2)),
                (LineOrigin::Context, Some(3), Some(3)),
                (LineOrigin::Addition, None, Some(4)),
            ]
        );

        // A root commit diffed against the empty tree reports everything added.
        let root = t.repo.commit_diff(&first.hash).expect("root diff");
        assert_eq!(root.len(), 3);
        assert!(root.iter().all(|f| f.status == FileStatus::Added));
    }

    #[test]
    fn commit_diff_detects_rename_with_similarity_notice() {
        let t = TestRepo::new();
        t.write("old.txt", b"same content\n");
        t.commit("base");
        fs::rename(t.dir.join("old.txt"), t.dir.join("new.txt")).expect("rename");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "rename"]);
        let hash = t.git(&["rev-parse", "HEAD"]);

        let diff = t.repo.commit_diff(&hash).expect("commit_diff");
        assert_eq!(diff.len(), 1);
        assert_eq!(diff[0].status, FileStatus::Renamed);
        assert_eq!(diff[0].path, "new.txt");
        assert_eq!(diff[0].old_path.as_deref(), Some("old.txt"));
        assert!(diff[0]
            .notice
            .as_deref()
            .is_some_and(|n| n.starts_with("File renamed with ") && n.ends_with("% similarity")));
    }

    #[test]
    fn commit_diff_handles_binary_files_with_sizes() {
        let t = TestRepo::new();
        t.write("image.bin", b"\x00\x01\x02\xff");
        t.commit("base");
        t.write("image.bin", b"\x00\x01\x02\xff\x10\x20\x30");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "binary edit"]);
        let hash = t.git(&["rev-parse", "HEAD"]);

        let diff = t.repo.commit_diff(&hash).expect("commit_diff");
        assert_eq!(diff.len(), 1);
        assert!(diff[0].is_binary);
        assert_eq!(diff[0].old_size, Some(4));
        assert_eq!(diff[0].new_size, Some(7));
        assert!(diff[0]
            .notice
            .as_deref()
            .is_some_and(|n| n.contains("Binary file changed (4 → 7 bytes)")));
        assert!(diff[0].hunks.is_empty());
    }

    #[test]
    fn commit_diff_truncates_large_diffs() {
        let t = TestRepo::new();
        let original: String = (0..6000).map(|i| format!("line {}\n", i)).collect();
        t.write("large.txt", original.as_bytes());
        t.commit("base");

        let changed: String = (0..6000).map(|i| format!("changed line {}\n", i)).collect();
        t.write("large.txt", changed.as_bytes());
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "large change"]);
        let hash = t.git(&["rev-parse", "HEAD"]);

        let diff = t.repo.commit_diff(&hash).expect("commit_diff");
        assert_eq!(diff.len(), 1);
        assert!(diff[0].truncated);
        assert_eq!(diff[0].total_lines, 12000);
        let kept: usize = diff[0].hunks.iter().map(|h| h.lines.len()).sum();
        assert_eq!(kept, MAX_DIFF_LINES);
    }

    #[test]
    fn commit_diff_notices_mode_only_changes() {
        let t = TestRepo::new();
        t.write("script.sh", b"#!/bin/sh\necho hi\n");
        t.commit("base");
        t.git(&["update-index", "--chmod=+x", "script.sh"]);
        t.git(&["commit", "-q", "-m", "make executable"]);
        let hash = t.git(&["rev-parse", "HEAD"]);

        let diff = t.repo.commit_diff(&hash).expect("commit_diff");
        assert_eq!(diff.len(), 1);
        assert_eq!(diff[0].notice.as_deref(), Some("File mode changed"));
    }

    #[test]
    fn diff_between_merges_use_first_parent() {
        let t = TestRepo::new();
        t.write("file.txt", b"base\n");
        t.commit("base");
        let first_branch = t.default_branch();
        t.git(&["checkout", "-q", "-b", "side"]);
        t.write("side.txt", b"side\n");
        t.commit("side work");
        t.git(&["checkout", "-q", &first_branch]);
        t.write("main.txt", b"main\n");
        t.commit("main work");
        t.git(&["merge", "-q", "--no-ff", "side", "-m", "merge side"]);
        let hash = t.git(&["rev-parse", "HEAD"]);

        let diff = t.repo.commit_diff(&hash).expect("commit_diff");
        // Diffed against the first parent: only the side branch's file appears.
        assert_eq!(diff.len(), 1);
        assert_eq!(diff[0].path, "side.txt");
    }

    #[test]
    fn parse_unified_diff_handles_paths_with_spaces() {
        let t = TestRepo::new();
        t.write("with space.txt", b"hello\n");
        t.commit("base");
        t.write("with space.txt", b"hello world\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "edit"]);
        let hash = t.git(&["rev-parse", "HEAD"]);

        let diff = t.repo.commit_diff(&hash).expect("commit_diff");
        assert_eq!(diff.len(), 1);
        assert_eq!(diff[0].path, "with space.txt");
        assert_eq!(diff[0].hunks[0].lines.len(), 2);
    }

    #[test]
    fn parse_unified_diff_from_raw_text() {
        let t = TestRepo::new();
        // `concat!` keeps the leading space on context lines intact; a `\`
        // line continuation would strip it and turn `ctx` into a non-diff line.
        let text = concat!(
            "diff --git a/f.txt b/f.txt\n",
            "index 1111111..2222222 100644\n",
            "--- a/f.txt\n",
            "+++ b/f.txt\n",
            "@@ -2,2 +2,3 @@ heading\n",
            " ctx\n",
            "-old\n",
            "+new\n",
            "+extra\n",
        );
        let files = parse_unified_diff(&t.repo, text).expect("parse");
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, "f.txt");
        assert_eq!(files[0].hunks[0].header, "@@ -2,2 +2,3 @@ heading");
        assert_eq!(files[0].hunks[0].lines.len(), 4);
        assert_eq!(files[0].hunks[0].lines[1].content, "old");
    }

    #[test]
    fn path_helpers_decode_quotes() {
        assert_eq!(unquote_path("\"a/my\\tfile\""), "a/my\tfile");
        assert_eq!(
            path_from_marker("b/my file.txt\t", "b/"),
            Some("my file.txt".into())
        );
        assert_eq!(path_from_marker("/dev/null", "a/"), None);
        assert_eq!(parse_percent("95%"), Some(95));
        // Prefix config must not leak into parsed paths.
        assert_eq!(path_from_marker("i/file.txt", "a/"), Some("file.txt".into()));
        assert_eq!(path_from_marker("w/file.txt", "b/"), Some("file.txt".into()));
        assert_eq!(path_from_marker("file.txt", "a/"), Some("file.txt".into()));
    }

    #[test]
    fn diff_revisions_maps_every_three_way_combination() {
        assert_eq!(
            diff_revisions("HEAD", "INDEX").unwrap(),
            vec!["--cached", "HEAD"]
        );
        assert_eq!(diff_revisions("WORKTREE", "INDEX").unwrap(), vec!["-R"]);
        assert_eq!(diff_revisions("INDEX", "WORKTREE").unwrap(), Vec::<String>::new());
        assert_eq!(diff_revisions("HEAD", "WORKTREE").unwrap(), vec!["HEAD"]);
        assert_eq!(
            diff_revisions("WORKTREE", "HEAD").unwrap(),
            vec!["-R", "HEAD"]
        );
        assert_eq!(
            diff_revisions("INDEX", "HEAD").unwrap(),
            vec!["-R", "--cached", "HEAD"]
        );
        assert_eq!(diff_revisions("A", "B").unwrap(), vec!["A", "B"]);
        // Identical states never produce revisions (nor a bogus pathspec).
        assert_eq!(diff_revisions("WORKTREE", "WORKTREE").unwrap(), Vec::<String>::new());
        assert_eq!(diff_revisions("index", "INDEX").unwrap(), Vec::<String>::new());
        assert_eq!(diff_revisions("HEAD", "HEAD").unwrap(), Vec::<String>::new());
    }

    #[test]
    fn diff_between_special_tokens_compare_the_requested_sides() {
        let t = TestRepo::new();
        t.write("f.txt", b"base\n");
        let head = t.commit("base").hash;
        t.write("f.txt", b"staged\n");
        t.repo.stage_files(&["f.txt".to_string()]).expect("stage");
        t.write("f.txt", b"working\n");

        // HEAD -> INDEX: only the staged version appears as an addition.
        let committed_to_index = t.repo.diff_between(&head, "INDEX").expect("HEAD->INDEX");
        assert_eq!(committed_to_index.len(), 1);
        let text = patch_text(&committed_to_index);
        assert!(text.contains("+staged"), "{text}");
        assert!(!text.contains("working"), "{text}");

        // INDEX -> WORKTREE: the worktree version is the addition.
        let index_to_worktree = t
            .repo
            .diff_between("INDEX", "WORKTREE")
            .expect("INDEX->WORKTREE");
        let text = patch_text(&index_to_worktree);
        assert!(text.contains("-staged"), "{text}");
        assert!(text.contains("+working"), "{text}");

        // WORKTREE -> INDEX: the same comparison, reversed.
        let worktree_to_index = t
            .repo
            .diff_between("WORKTREE", "INDEX")
            .expect("WORKTREE->INDEX");
        let text = patch_text(&worktree_to_index);
        assert!(text.contains("-working"), "{text}");
        assert!(text.contains("+staged"), "{text}");

        // Commit/worktree sides, in both directions.
        let to_worktree = t.repo.diff_between(&head, "WORKTREE").expect("HEAD->WORKTREE");
        let text = patch_text(&to_worktree);
        assert!(text.contains("-base"), "{text}");
        assert!(text.contains("+working"), "{text}");

        let from_worktree = t.repo.diff_between("WORKTREE", &head).expect("WORKTREE->HEAD");
        let text = patch_text(&from_worktree);
        assert!(text.contains("-working"), "{text}");
        assert!(text.contains("+base"), "{text}");

        let index_to_commit = t.repo.diff_between("INDEX", &head).expect("INDEX->HEAD");
        let text = patch_text(&index_to_commit);
        assert!(text.contains("-staged"), "{text}");
        assert!(text.contains("+base"), "{text}");
    }

    #[test]
    fn diff_between_identical_states_is_empty() {
        let t = TestRepo::new();
        t.write("f.txt", b"base\n");
        let head = t.commit("base").hash;
        assert!(t
            .repo
            .diff_between("WORKTREE", "WORKTREE")
            .expect("worktree/worktree")
            .is_empty());
        assert!(t
            .repo
            .diff_between("INDEX", "index")
            .expect("index/index")
            .is_empty());
        assert!(t.repo.diff_between(&head, &head).expect("head/head").is_empty());
        assert!(t
            .repo
            .diff_between(&head, "HEAD")
            .expect("resolved head/HEAD")
            .is_empty());
    }

    #[test]
    fn revisions_cannot_inject_git_options() {
        let t = TestRepo::new();
        t.write("f.txt", b"base\n");
        t.commit("base");
        let marker = t.dir.join("injected-output");
        let output_arg = format!("--output={}", marker.display());

        assert!(t.repo.commit_diff(&output_arg).is_err());
        assert!(t.repo.diff_between(&output_arg, "HEAD").is_err());
        assert!(t.repo.diff_between("HEAD", &output_arg).is_err());
        assert!(t.repo.commit_diff("--all").is_err());
        assert!(t.repo.diff_between("--all", "HEAD").is_err());
        assert!(t.repo.commit_diff("no-such-revision").is_err());
        assert!(!marker.exists(), "git must never see an injected --output");
    }

    #[test]
    fn commit_ref_matching_a_worktree_path_is_unambiguous() {
        let t = TestRepo::new();
        t.write("seed.txt", b"seed\n");
        t.commit("seed");
        t.write("dir/f.txt", b"base\n");
        t.commit("add dir file");
        // A branch whose name is also a directory in the work tree: an OID
        // must be passed to `git diff`, never the ambiguous raw name.
        t.git(&["branch", "dir"]);
        t.write("dir/f.txt", b"changed\n");
        t.commit("change");
        let at_branch = t.git(&["rev-parse", "dir"]);

        let by_name = t.repo.commit_diff("dir").expect("branch by name");
        let by_hash = t.repo.commit_diff(&at_branch).expect("branch by hash");
        assert_eq!(by_name.len(), by_hash.len());
        assert_eq!(by_name[0].path, "dir/f.txt");
        assert_eq!(by_name[0].hunks[0].lines.len(), by_hash[0].hunks[0].lines.len());
        assert!(patch_text(&by_name).contains("+base"));
    }

    #[test]
    fn hunk_lines_beginning_with_double_markers_are_content() {
        let t = TestRepo::new();
        let text = concat!(
            "diff --git a/sql.sql b/sql.sql\n",
            "index 1111111..2222222 100644\n",
            "--- a/sql.sql\n",
            "+++ b/sql.sql\n",
            "@@ -1,3 +1,3 @@\n",
            " ctx\n",
            "--- old comment\n",
            "+++ new comment\n",
            " tail\n",
        );
        let files = parse_unified_diff(&t.repo, text).expect("parse");
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path, "sql.sql");
        assert_eq!(files[0].old_path.as_deref(), Some("sql.sql"));
        let lines = &files[0].hunks[0].lines;
        assert_eq!(lines.len(), 4);
        assert_eq!(
            (lines[0].origin, lines[0].old_number, lines[0].new_number),
            (LineOrigin::Context, Some(1), Some(1))
        );
        assert_eq!(lines[1].origin, LineOrigin::Deletion);
        assert_eq!(lines[1].content, "-- old comment");
        assert_eq!(lines[1].old_number, Some(2));
        assert_eq!(lines[2].origin, LineOrigin::Addition);
        assert_eq!(lines[2].content, "++ new comment");
        assert_eq!(lines[2].new_number, Some(2));
        assert_eq!(
            (lines[3].origin, lines[3].old_number, lines[3].new_number),
            (LineOrigin::Context, Some(3), Some(3))
        );
    }

    #[test]
    fn real_commit_with_double_marker_lines_keeps_paths_and_numbers() {
        let t = TestRepo::new();
        t.write("lua.lua", b"ctx\n-- old comment\ntail\n");
        t.commit("base");
        t.write("lua.lua", b"ctx\n++ new comment\ntail\n");
        let head = t.commit("change").hash;

        let diff = t.repo.commit_diff(&head).expect("commit diff");
        assert_eq!(diff.len(), 1);
        assert_eq!(diff[0].path, "lua.lua");
        assert_eq!(diff[0].old_path.as_deref(), Some("lua.lua"));
        let text = patch_text(&diff);
        assert!(text.contains("-- old comment"), "{text}");
        assert!(text.contains("++ new comment"), "{text}");
        let lines = &diff[0].hunks[0].lines;
        assert_eq!(lines[1].old_number, Some(2));
        assert_eq!(lines[2].new_number, Some(2));
        assert_eq!(lines[3].old_number, Some(3));
        assert_eq!(lines[3].new_number, Some(3));
    }

    #[test]
    fn diff_git_paths_decodes_quoted_and_mixed_tokens() {
        let t = TestRepo::new();
        let text = concat!(
            "diff --git \"a/tab\\there.txt\" b/plain.txt\n",
            "index 111..222 100644\n",
            "--- \"a/tab\\there.txt\"\n",
            "+++ b/plain.txt\n",
            "@@ -1 +1 @@\n",
            "-old\n",
            "+new\n",
            "diff --git a/plain2.txt \"b/caf\\303\\251.txt\"\n",
            "index 333..444 100644\n",
            "--- a/plain2.txt\n",
            "+++ \"b/caf\\303\\251.txt\"\n",
            "@@ -1 +1 @@\n",
            "-x\n",
            "+y\n",
        );
        let files = parse_unified_diff(&t.repo, text).expect("parse");
        assert_eq!(files.len(), 2);
        assert_eq!(files[0].old_path.as_deref(), Some("tab\there.txt"));
        assert_eq!(files[0].path, "plain.txt");
        assert_eq!(files[1].old_path.as_deref(), Some("plain2.txt"));
        assert_eq!(files[1].path, "café.txt");
        assert_eq!(
            diff_git_paths("\"a/caf\\303\\251.txt\" \"b/caf\\303\\251.txt\""),
            Some(("café.txt".into(), "café.txt".into()))
        );
        assert_eq!(
            diff_git_paths("a/with space.txt b/with space.txt"),
            Some(("with space.txt".into(), "with space.txt".into()))
        );
    }

    #[test]
    fn user_prefix_config_does_not_break_parsing() {
        let t = TestRepo::new();
        t.git(&["config", "diff.mnemonicPrefix", "true"]);
        t.git(&["config", "diff.noprefix", "true"]);
        t.write("f.txt", b"base\n");
        t.commit("base");
        t.write("f.txt", b"changed\n");
        let head = t.commit("change").hash;

        let committed = t.repo.commit_diff(&head).expect("commit diff");
        assert_eq!(committed.len(), 1);
        assert_eq!(committed[0].path, "f.txt");
        assert!(patch_text(&committed).contains("+changed"));

        t.write("f.txt", b"working\n");
        let unstaged = t.repo.working_diff(false).expect("working diff");
        let tracked = unstaged.iter().find(|f| f.path == "f.txt").expect("tracked");
        assert!(patch_text(std::slice::from_ref(tracked)).contains("+working"));
    }

    #[test]
    fn deleted_binary_files_do_not_use_worktree_size() {
        let t = TestRepo::new();
        // A file now exists at the deleted path; its size must not be reported
        // as the size of the deleted blob's new side.
        t.write("gone.bin", b"present on disk now\n");
        let text = concat!(
            "diff --git a/gone.bin b/gone.bin\n",
            "deleted file mode 100644\n",
            "index 1234567..0000000\n",
            "Binary files a/gone.bin and b/gone.bin differ\n",
        );
        let files = parse_unified_diff(&t.repo, text).expect("parse");
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].status, FileStatus::Deleted);
        assert!(files[0].is_binary);
        assert_eq!(files[0].new_size, None);
    }

    #[test]
    fn file_modes_are_parsed_as_octal() {
        assert_eq!(mode_type("100644"), 0o100_000);
        assert_eq!(mode_type("120000"), 0o120_000);
        assert_eq!(mode_type("160000"), 0o160_000);

        let t = TestRepo::new();
        let text = concat!(
            "diff --git a/link b/link\n",
            "old mode 160000\n",
            "new mode 100644\n",
        );
        let files = parse_unified_diff(&t.repo, text).expect("parse");
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].status, FileStatus::TypeChanged);
    }

    #[test]
    fn commit_files_reports_counts_status_binary_and_renames() {
        let t = TestRepo::new();
        t.write("a.txt", b"one\n");
        t.write("gone.txt", b"gone\n");
        t.write("old.txt", b"same\n");
        t.write("image.bin", b"\x00\x01");
        let root = t.commit("base");

        t.write("a.txt", b"one\ntwo\nthree\n");
        fs::remove_file(t.dir.join("gone.txt")).expect("delete");
        fs::rename(t.dir.join("old.txt"), t.dir.join("new.txt")).expect("rename");
        t.write("image.bin", b"\x00\x01\x02\x03");
        let second = t.commit("changes");

        let files = t.repo.commit_files(&second.hash).expect("commit_files");
        assert_eq!(files.len(), 4);
        let by_path: std::collections::HashMap<_, _> =
            files.iter().map(|file| (file.path.as_str(), file)).collect();

        let modified = by_path["a.txt"];
        assert_eq!(modified.status, FileStatus::Modified);
        assert_eq!((modified.additions, modified.deletions), (2, 0));
        assert!(!modified.is_binary);

        assert_eq!(by_path["gone.txt"].status, FileStatus::Deleted);
        let renamed = by_path["new.txt"];
        assert_eq!(renamed.status, FileStatus::Renamed);
        assert_eq!(renamed.old_path.as_deref(), Some("old.txt"));

        let binary = by_path["image.bin"];
        assert!(binary.is_binary);
        assert_eq!((binary.additions, binary.deletions), (0, 0));

        // A root commit is compared against the empty tree: all files added.
        let root_files = t.repo.commit_files(&root.hash).expect("root files");
        assert_eq!(root_files.len(), 4);
        assert!(root_files.iter().all(|file| file.status == FileStatus::Added));
        assert!(root_files
            .iter()
            .filter(|file| !file.is_binary)
            .all(|file| file.additions == 1 && file.deletions == 0));
    }

    #[test]
    fn commit_file_diff_loads_only_the_requested_file() {
        let t = TestRepo::new();
        t.write("a.txt", b"base\n");
        t.write("b.txt", b"base\n");
        t.commit("base");
        t.write("a.txt", b"a only\n");
        t.write("b.txt", b"b only\n");
        let hash = t.commit("change").hash;

        let one = t
            .repo
            .commit_file_diff(&hash, "a.txt", None)
            .expect("one file")
            .expect("a.txt changed");
        assert_eq!(one.path, "a.txt");
        let text = patch_text(std::slice::from_ref(&one));
        assert!(text.contains("+a only"), "{text}");
        assert!(!text.contains("b only"), "{text}");

        assert!(t
            .repo
            .commit_file_diff(&hash, "missing.txt", None)
            .expect("missing path")
            .is_none());
    }

    #[test]
    fn commit_file_diff_handles_renames_and_root_commits() {
        let t = TestRepo::new();
        t.write("old.txt", b"same content\n");
        t.write("stable.txt", b"stable\n");
        let root = t.commit("base");

        fs::rename(t.dir.join("old.txt"), t.dir.join("new.txt")).expect("rename");
        let renamed = t.commit("rename").hash;

        let diff = t
            .repo
            .commit_file_diff(&renamed, "new.txt", Some("old.txt"))
            .expect("rename diff")
            .expect("rename exists");
        assert_eq!(diff.status, FileStatus::Renamed);
        assert_eq!(diff.path, "new.txt");
        assert_eq!(diff.old_path.as_deref(), Some("old.txt"));
        assert!(diff.notice.as_deref().is_some_and(|n| n.contains("similarity")));

        // Root commits use the empty tree as their base.
        let root_diff = t
            .repo
            .commit_file_diff(&root.hash, "stable.txt", None)
            .expect("root diff")
            .expect("root file");
        assert_eq!(root_diff.status, FileStatus::Added);
        assert!(patch_text(std::slice::from_ref(&root_diff)).contains("+stable"));
    }

    #[test]
    fn commit_file_diff_uses_literal_pathspecs_for_odd_names() {
        let odd: Vec<&str> = vec![
            "app/users/[id]/page.tsx",
            "a*b.txt",
            "q?.txt",
            ":leading.txt",
            "with space.txt",
        ];
        let t = TestRepo::new();
        for &path in &odd {
            t.write(path, b"base\n");
        }
        t.commit("base");
        for &path in &odd {
            t.write(path, b"changed\n");
        }
        let hash = t.commit("change").hash;

        for &path in &odd {
            let diff = t
                .repo
                .commit_file_diff(&hash, path, None)
                .unwrap_or_else(|err| panic!("literal pathspec {path:?}: {err}"))
                .unwrap_or_else(|| panic!("no diff for {path:?}"));
            assert_eq!(diff.path, path, "odd path {path:?}");
            let text = patch_text(std::slice::from_ref(&diff));
            assert!(text.contains("+changed"), "{path:?}: {text}");
        }

        // A leading dash is harmless because `--` terminates the pathspecs.
        t.write("-dash.txt", b"base\n");
        let first = t.commit("dash base").hash;
        t.write("-dash.txt", b"dash changed\n");
        let second = t.commit("dash change").hash;
        let dash = t
            .repo
            .commit_file_diff(&second, "-dash.txt", None)
            .expect("dash diff")
            .expect("dash file");
        assert_eq!(dash.path, "-dash.txt");
        assert!(patch_text(std::slice::from_ref(&dash)).contains("+dash changed"));
        assert!(t
            .repo
            .commit_file_diff(&first, "-dash.txt", None)
            .expect("first dash diff")
            .is_some());
    }

    #[test]
    fn commit_diff_caps_total_lines_across_files() {
        let t = TestRepo::new();
        let content: String = (0..2600).map(|i| format!("line {}\n", i)).collect();
        for name in ["a.txt", "b.txt", "c.txt", "d.txt"] {
            t.write(name, content.as_bytes());
        }
        let hash = t.commit("four large files").hash;

        let files = t.repo.commit_diff(&hash).expect("capped commit_diff");
        assert_eq!(files.len(), 4);
        let kept: usize = files.iter().map(|f| f.hunks.iter().map(|h| h.lines.len()).sum::<usize>()).sum();
        assert_eq!(kept, MAX_COMMIT_DIFF_LINES);
        assert!(files.iter().all(|file| file.total_lines == 2600));
        assert!(files[3].truncated);
    }

    #[test]
    fn commit_file_diff_rejects_empty_paths_and_keeps_requested_file() {
        let t = TestRepo::new();
        t.write("a.txt", b"original a\n");
        t.write("source.txt", b"alpha\nbeta\ngamma\ndelta\n");
        t.commit("base");

        // The old path is replaced with different content while another file
        // is renamed to z.txt. Both pathspecs therefore match, and Git sorts
        // the modified a.txt before the renamed z.txt.
        t.write("a.txt", b"brand new content\n");
        fs::rename(t.dir.join("source.txt"), t.dir.join("z.txt")).expect("rename");
        t.write("z.txt", b"alpha\nbeta\ngamma\nDELTA\n");
        let hash = t.commit("replace and rename").hash;

        assert!(t
            .repo
            .commit_file_diff(&hash, "", None)
            .expect("empty file path")
            .is_none());
        assert!(t
            .repo
            .commit_file_diff(&hash, "a.txt", Some(""))
            .expect("empty old pathspec")
            .expect("a.txt changed")
            .path
            == "a.txt");

        // An empty old path must not become a whole-repository pathspec.
        let only = t
            .repo
            .commit_file_diff(&hash, "z.txt", Some(""))
            .expect("empty old pathspec")
            .expect("z.txt changed");
        assert_eq!(only.path, "z.txt");
        assert!(!patch_text(std::slice::from_ref(&only)).contains("brand new content"));

        // Both pathspecs match: Git sorts the modified a.txt first, but the
        // caller asked for z.txt. (Rename detection is pathspec-limited, so
        // z.txt is reported as added here; the path is what matters.)
        let selected = t
            .repo
            .commit_file_diff(&hash, "z.txt", Some("a.txt"))
            .expect("selected diff")
            .expect("z.txt changed");
        assert_eq!(selected.path, "z.txt");
        let text = patch_text(std::slice::from_ref(&selected));
        assert!(text.contains("+DELTA"), "{text}");
        assert!(!text.contains("brand new content"), "{text}");
    }

    #[test]
    fn cap_total_lines_does_not_flag_files_without_hunks() {
        let line = DiffLine {
            origin: LineOrigin::Addition,
            old_number: None,
            new_number: Some(1),
            content: "x".to_string(),
            no_newline: false,
        };
        let big = FileDiff {
            path: "big.txt".to_string(),
            old_path: None,
            status: FileStatus::Added,
            is_binary: false,
            old_size: None,
            new_size: None,
            hunks: vec![DiffHunk {
                header: "@@ -0,0 +1,2 @@".to_string(),
                old_start: 0,
                old_lines: 0,
                new_start: 1,
                new_lines: 2,
                lines: vec![line.clone(), line],
            }],
            truncated: false,
            total_lines: 2,
            notice: None,
        };
        let binary = FileDiff {
            path: "binary.bin".to_string(),
            old_path: None,
            status: FileStatus::Modified,
            is_binary: true,
            old_size: Some(1),
            new_size: Some(2),
            hunks: Vec::new(),
            truncated: false,
            total_lines: 0,
            notice: None,
        };

        let capped = cap_total_lines(vec![big, binary], 1);
        assert!(capped[0].truncated);
        assert_eq!(
            capped[0].hunks.iter().map(|h| h.lines.len()).sum::<usize>(),
            1
        );
        assert!(!capped[1].truncated, "a file with no hunks is not truncated");
        assert!(capped[1].hunks.is_empty());
    }

    #[test]
    fn compare_two_dot_and_three_dot_diff_the_requested_trees() {
        let t = TestRepo::new();
        t.write("shared.txt", b"base\n");
        t.write("keep.txt", b"stable\n");
        t.commit("base");
        let main_branch = t.default_branch();

        t.git(&["checkout", "-q", "-b", "feature"]);
        t.write("feature.txt", b"feature only\n");
        t.write("shared.txt", b"feature edit\n");
        let feature = t.commit("feature work").hash;

        t.git(&["checkout", "-q", &main_branch]);
        t.write("main.txt", b"main only\n");
        t.write("shared.txt", b"main edit\n");
        let main = t.commit("main work").hash;

        // Two-dot compares the two tips: both sides' unique files appear.
        let two = t
            .repo
            .get_compare_files(&main, &feature, false)
            .expect("two-dot files");
        assert_eq!(two.len(), 3);
        let two_paths: std::collections::HashSet<_> = two.iter().map(|f| f.path.as_str()).collect();
        assert!(two_paths.contains("feature.txt"));
        assert!(two_paths.contains("main.txt"));
        assert!(two_paths.contains("shared.txt"));
        let two_diff = t
            .repo
            .get_compare_diff(&main, &feature, false)
            .expect("two-dot diff");
        let two_text = patch_text(&two_diff);
        // main.txt exists only on the base side, so it is removed in the diff.
        assert!(two_text.contains("-main only"), "{two_text}");

        // Three-dot starts at merge-base(main, feature): only the changes
        // introduced on the target branch are reported.
        let three = t
            .repo
            .get_compare_files(&main, &feature, true)
            .expect("three-dot files");
        assert_eq!(three.len(), 2);
        let three_paths: std::collections::HashSet<_> =
            three.iter().map(|f| f.path.as_str()).collect();
        assert!(three_paths.contains("feature.txt"));
        assert!(three_paths.contains("shared.txt"));
        assert!(!three_paths.contains("main.txt"));
        let three_diff = t
            .repo
            .get_compare_diff(&main, &feature, true)
            .expect("three-dot diff");
        let three_text = patch_text(&three_diff);
        assert!(three_text.contains("+feature only"), "{three_text}");
        assert!(three_text.contains("+feature edit"), "{three_text}");
        assert!(!three_text.contains("main only"), "{three_text}");

        // Single-file patches follow the selected comparison, too.
        let patch = t
            .repo
            .get_compare_file_diff(&main, &feature, true, "feature.txt", None)
            .expect("feature patch")
            .expect("feature changed");
        assert!(patch_text(std::slice::from_ref(&patch)).contains("+feature only"));
        assert!(t
            .repo
            .get_compare_file_diff(&main, &feature, true, "main.txt", None)
            .expect("main-only patch")
            .is_none());
    }

    #[test]
    fn compare_renames_and_literal_paths() {
        let odd = ["app/[id]/page.txt", "a*b.txt", ":odd.txt", "with space.txt"];
        let t = TestRepo::new();
        for &path in &odd {
            t.write(path, b"base\n");
        }
        let base = t.commit("base").hash;

        fs::rename(t.dir.join("with space.txt"), t.dir.join("renamed space.txt"))
            .expect("rename");
        for &path in &["app/[id]/page.txt", "a*b.txt", ":odd.txt"] {
            t.write(path, b"changed\n");
        }
        let target = t.commit("change").hash;

        let files = t
            .repo
            .get_compare_files(&base, &target, false)
            .expect("compare files");
        let renamed = files
            .iter()
            .find(|file| file.path == "renamed space.txt")
            .expect("renamed summary");
        assert_eq!(renamed.status, FileStatus::Renamed);
        assert_eq!(renamed.old_path.as_deref(), Some("with space.txt"));

        for &path in &["app/[id]/page.txt", "a*b.txt", ":odd.txt"] {
            let one = t
                .repo
                .get_compare_file_diff(&base, &target, true, path, None)
                .unwrap_or_else(|err| panic!("literal path {path:?}: {err}"))
                .unwrap_or_else(|| panic!("no patch for {path:?}"));
            assert_eq!(one.path, path, "literal path {path:?}");
            assert!(patch_text(std::slice::from_ref(&one)).contains("+changed"));
        }
        let renamed_patch = t
            .repo
            .get_compare_file_diff(&base, &target, false, "renamed space.txt", Some("with space.txt"))
            .expect("rename patch")
            .expect("renamed file");
        assert_eq!(renamed_patch.status, FileStatus::Renamed);
        assert_eq!(renamed_patch.old_path.as_deref(), Some("with space.txt"));
    }

    #[test]
    fn compare_three_dot_falls_back_to_base_for_unrelated_histories() {
        let t = TestRepo::new();
        t.write("a.txt", b"base\n");
        let base = t.commit("base").hash;

        t.git(&["checkout", "-q", "--orphan", "other"]);
        t.git(&["rm", "-q", "-f", "a.txt"]);
        t.write("other.txt", b"other\n");
        let target = t.commit("unrelated").hash;

        // `git merge-base` fails for unrelated histories; the comparison must
        // still produce the plain base..target tree diff.
        let files = t
            .repo
            .get_compare_files(&base, &target, true)
            .expect("unrelated histories");
        assert!(files
            .iter()
            .any(|f| f.path == "a.txt" && f.status == FileStatus::Deleted));
        assert!(files
            .iter()
            .any(|f| f.path == "other.txt" && f.status == FileStatus::Added));
        assert_eq!(
            t.repo
                .get_compare_diff(&base, &target, true)
                .expect("unrelated full diff")
                .len(),
            2
        );
    }

    #[test]
    fn compare_rejects_invalid_and_injected_revisions() {
        let t = TestRepo::new();
        t.write("a.txt", b"base\n");
        t.commit("base");
        let marker = t.dir.join("injected-output");
        let output_arg = format!("--output={}", marker.display());

        for revision in ["--all", output_arg.as_str(), "no-such-revision"] {
            assert!(t.repo.get_compare_files(revision, "HEAD", false).is_err());
            assert!(t.repo.get_compare_files("HEAD", revision, true).is_err());
            assert!(t
                .repo
                .get_compare_file_diff(revision, "HEAD", false, "a.txt", None)
                .is_err());
            assert!(t.repo.get_compare_diff("HEAD", revision, true).is_err());
        }
        assert!(!marker.exists(), "git must never see an injected --output");
    }

    #[test]
    fn compare_identical_revisions_yield_no_patch() {
        let t = TestRepo::new();
        t.write("a.txt", b"base\n");
        let head = t.commit("base").hash;

        assert!(t
            .repo
            .get_compare_files(&head, &head, false)
            .expect("same file list")
            .is_empty());
        assert!(t
            .repo
            .get_compare_diff(&head, "HEAD", true)
            .expect("same full diff")
            .is_empty());
        assert!(t
            .repo
            .get_compare_file_diff(&head, &head, false, "a.txt", None)
            .expect("same single patch")
            .is_none());
    }

    #[test]
    fn compare_diff_caps_total_lines_across_files() {
        let t = TestRepo::new();
        let content: String = (0..2600).map(|i| format!("line {i}\n")).collect();
        for name in ["a.txt", "b.txt", "c.txt", "d.txt"] {
            t.write(name, content.as_bytes());
        }
        let base = t.commit("base").hash;

        let changed: String = (0..2600).map(|i| format!("changed {i}\n")).collect();
        for name in ["a.txt", "b.txt", "c.txt", "d.txt"] {
            t.write(name, changed.as_bytes());
        }
        let target = t.commit("change").hash;

        let files = t
            .repo
            .get_compare_diff(&base, &target, false)
            .expect("capped compare diff");
        let kept: usize = files
            .iter()
            .map(|f| f.hunks.iter().map(|h| h.lines.len()).sum::<usize>())
            .sum();
        assert_eq!(kept, MAX_COMMIT_DIFF_LINES);
        assert!(files[3].truncated);
        assert!(files[3].hunks.is_empty());
    }

    // --- GIT-88: diff options and full-file view ----------------------------

    #[test]
    fn diff_options_clamp_context_and_pass_flags() {
        let mut args = vec!["diff".to_string()];
        DiffOptions {
            ignore_whitespace: Some(true),
            context_lines: Some(50_000),
        }
        .apply_to(&mut args);
        assert_eq!(args, vec!["diff", "-w", "-U10000"]);

        let mut args = Vec::new();
        DiffOptions::default().apply_to(&mut args);
        assert!(args.is_empty());
    }

    #[test]
    fn ignore_whitespace_hides_a_whitespace_only_edit() {
        let t = TestRepo::new();
        t.write("text.txt", b"alpha\nbeta\ngamma\n");
        t.commit("base");
        // Trailing whitespace on one line: a real diff, but `-w` hides it.
        t.write("text.txt", b"alpha\nbeta   \ngamma\n");
        let change = t.commit("whitespace edit").hash;

        let shown = t.repo.commit_diff(&change).expect("default diff");
        assert_eq!(shown.len(), 1);
        assert!(!patch_text(&shown).is_empty());

        let with_ws = DiffOptions {
            ignore_whitespace: Some(true),
            ..DiffOptions::default()
        };
        let hidden = t
            .repo
            .commit_diff_with_options(&change, &with_ws)
            .expect("ignore whitespace");
        assert!(hidden.is_empty(), "a whitespace-only edit must disappear");

        let still_shown = t
            .repo
            .commit_diff_with_options(&change, &DiffOptions::default())
            .expect("default via with_options");
        assert_eq!(still_shown.len(), 1);

        // The same option applies to the working-tree diff.
        t.write("text.txt", b"alpha\nbeta\t\ngamma\n");
        let worktree = t.repo.working_diff(false).expect("working diff");
        assert!(worktree.iter().any(|f| f.path == "text.txt"));
        let hidden_worktree = t
            .repo
            .working_diff_with_options(false, &with_ws)
            .expect("working diff -w");
        assert!(!hidden_worktree.iter().any(|f| f.path == "text.txt"));
    }

    #[test]
    fn context_lines_change_the_hunk_size() {
        let t = TestRepo::new();
        let original: String = (0..40).map(|i| format!("line {i}\n")).collect();
        t.write("many.txt", original.as_bytes());
        t.commit("base");
        let mut changed: String = (0..40).map(|i| format!("line {i}\n")).collect();
        changed.push_str("appended line\n");
        t.write("many.txt", changed.as_bytes());
        let head = t.commit("append").hash;

        let one = t
            .repo
            .commit_diff_with_options(
                &head,
                &DiffOptions {
                    context_lines: Some(1),
                    ..DiffOptions::default()
                },
            )
            .expect("context 1");
        let ten = t
            .repo
            .commit_diff_with_options(
                &head,
                &DiffOptions {
                    context_lines: Some(10),
                    ..DiffOptions::default()
                },
            )
            .expect("context 10");

        let count = |files: &[FileDiff]| -> usize {
            files.iter().map(|f| f.hunks.iter().map(|h| h.lines.len()).sum::<usize>()).sum()
        };
        let small = count(&one);
        let large = count(&ten);
        assert!(small > 0 && large > small, "context 1={small}, context 10={large}");
        assert!(small <= 3, "one line of context: {small}");
        assert!(large >= 10, "ten lines of context: {large}");
    }

    #[test]
    fn file_content_at_rev_returns_exact_text_and_flags_binary() {
        let t = TestRepo::new();
        t.write("note.txt", b"first\nsecond\nthird\n");
        t.write("image.bin", b"\x00\x01\x02");
        let old = t.commit("base").hash;
        t.write("note.txt", b"changed at HEAD\n");
        t.commit("edit");

        let blob = t
            .repo
            .get_file_content_at_rev(&old, "note.txt")
            .expect("note at old rev");
        assert_eq!(blob.path, "note.txt");
        assert_eq!(blob.rev, old);
        assert_eq!(blob.content.as_deref(), Some("first\nsecond\nthird\n"));
        assert!(!blob.is_binary);
        assert!(!blob.truncated);
        assert_eq!(blob.size_bytes, 19);

        let binary = t
            .repo
            .get_file_content_at_rev(&old, "image.bin")
            .expect("binary at old rev");
        assert!(binary.is_binary);
        assert!(binary.content.is_none());
        assert_eq!(binary.size_bytes, 3);

        // Strict validation: no traversal, absolute paths, leading dashes or
        // option-looking revisions reach git.
        for bad in ["../note.txt", "/etc/passwd", "--help", "a/../note.txt", ""] {
            assert!(t.repo.get_file_content_at_rev(&old, bad).is_err(), "{bad}");
        }
        assert!(t.repo.get_file_content_at_rev("--all", "note.txt").is_err());
        assert!(t.repo.get_file_content_at_rev(&old, "missing.txt").is_err());

        // The free-function form used by hosts agrees with the method.
        let via_free = get_file_content_at_rev(&t.dir, &old, "note.txt").expect("free function");
        assert_eq!(via_free, blob);
    }

    #[test]
    fn file_content_at_rev_does_not_buffer_oversized_blob() {
        let t = TestRepo::new();
        let size = MAX_FILE_BLOB_BYTES + 4096;
        t.write("big.txt", &vec![b'x'; size]);
        let head = t.commit("big").hash;

        let blob = t
            .repo
            .get_file_content_at_rev(&head, "big.txt")
            .expect("oversized blob");
        assert!(blob.truncated, "oversized blob must be marked truncated");
        assert!(blob.content.is_none(), "oversized blob must not be buffered");
        assert!(!blob.is_binary);
        assert_eq!(blob.size_bytes, size as u64);
        assert_eq!(blob.path, "big.txt");
        assert_eq!(blob.rev, head);
    }

    #[test]
    fn file_content_at_rev_normalizes_backslash_paths() {
        let t = TestRepo::new();
        t.write("dir/note.txt", b"hello\n");
        let head = t.commit("base").hash;

        let blob = t
            .repo
            .get_file_content_at_rev(&head, "dir\\note.txt")
            .expect("Windows-style path");
        assert_eq!(blob.path, "dir/note.txt");
        assert_eq!(blob.content.as_deref(), Some("hello\n"));
    }
}
