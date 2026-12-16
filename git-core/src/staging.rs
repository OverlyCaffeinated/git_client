//! Index staging and working-tree diffs (GIT-21).

use std::fs;
use std::io::{BufRead, BufReader, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use serde::{Deserialize, Serialize};

use crate::diff::{
    cap_total_lines, parse_unified_diff, DiffOptions, MAX_COMMIT_DIFF_LINES, MAX_DIFF_LINES,
};
use crate::error::{GitError, GitErrorKind, Result};
use crate::model::{DiffHunk, DiffLine, FileDiff, FileStatus, LineOrigin, PatchTarget};
use crate::util::{run_git, run_git_stdin};
use crate::GitRepo;

/// Only the first 8 KiB of an untracked file are examined for NUL bytes.
const BINARY_SNIFF_BYTES: usize = 8192;
/// Retained preview lines are bounded so one enormous line cannot inflate the
/// model. The remainder of the line is still streamed, never materialised.
const MAX_PREVIEW_LINE_BYTES: usize = 1024;
/// Total bytes scanned per untracked file. Without this cap a multi-GB log
/// would be read byte-by-byte to EOF on every `working_diff(false)` refresh.
const MAX_PREVIEW_SCAN_BYTES: usize = 4 * 1024 * 1024;

/// A validated untracked entry queued for deletion. Symlinks are unlinked as
/// files; only real directories may be removed recursively.
enum Removal {
    File(PathBuf),
    Symlink(PathBuf),
    Directory(PathBuf),
}

/// A removal that fails because the entry already vanished is a success: the
/// work tree has already reached the requested state. This also makes duplicate
/// paths in the input harmless.
fn remove_ignoring_not_found<F>(remove: F) -> Result<()>
where
    F: FnOnce() -> std::io::Result<()>,
{
    match remove() {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(GitError::io(err)),
    }
}

impl GitRepo {
    /// Stage exactly the given paths. `--literal-pathspecs` stops Git from
    /// interpreting `[id]`, `*`, `?` or a leading `:` as pathspec magic;
    /// `--` also keeps names beginning with a dash from becoming options.
    pub fn stage_files(&self, paths: &[String]) -> Result<()> {
        if paths.is_empty() {
            return Ok(());
        }
        let mut args: Vec<&str> = vec!["--literal-pathspecs", "add", "--"];
        args.extend(paths.iter().map(String::as_str));
        run_git(self.root(), args)?;
        Ok(())
    }

    /// Remove the given paths from the index, leaving the work tree untouched.
    pub fn unstage_files(&self, paths: &[String]) -> Result<()> {
        if paths.is_empty() {
            return Ok(());
        }
        if self.head_is_unborn() {
            // `git restore --staged` needs HEAD; an unborn repository has no
            // tree to restore from, so drop the index entries directly.
            let mut args: Vec<&str> =
                vec!["--literal-pathspecs", "rm", "--cached", "-r", "--"];
            args.extend(paths.iter().map(String::as_str));
            run_git(self.root(), args)?;
        } else {
            let mut args: Vec<&str> = vec!["--literal-pathspecs", "restore", "--staged", "--"];
            args.extend(paths.iter().map(String::as_str));
            run_git(self.root(), args)?;
        }
        Ok(())
    }

    /// Stage every change, including deletions and new files.
    pub fn stage_all(&self) -> Result<()> {
        run_git(self.root(), ["add", "-A"])?;
        Ok(())
    }

    /// Unstage every change without modifying working-tree files.
    pub fn unstage_all(&self) -> Result<()> {
        if self.head_is_unborn() {
            // With an empty index `--ignore-unmatch` makes `git rm` a no-op
            // instead of failing with "pathspec '.' did not match any files".
            run_git(
                self.root(),
                [
                    "--literal-pathspecs",
                    "rm",
                    "--cached",
                    "-r",
                    "--ignore-unmatch",
                    "--",
                    ".",
                ],
            )?;
        } else {
            run_git(
                self.root(),
                ["--literal-pathspecs", "restore", "--staged", "--", "."],
            )?;
        }
        Ok(())
    }

    /// Apply a unified patch to the index or the work tree (GIT-70).
    ///
    /// The patch is streamed to `git apply -` through a piped stdin, so no
    /// temporary file or shell is involved. `--cached` targets the index,
    /// `--reverse` turns a forward patch into an unstage/discard operation, and
    /// `--whitespace=nowarn` keeps harmless trailing whitespace from blocking
    /// an otherwise valid hunk. `--unidiff-zero` allows the 0-context hunks a
    /// partial line selection can produce without weakening normal context
    /// checks. Failures carry Git's stderr on the structured `GitError`, so the
    /// UI can show an actionable message with raw details.
    pub fn apply_patch(&self, patch: &str, target: PatchTarget, reverse: bool) -> Result<()> {
        let mut args: Vec<&str> = vec!["apply", "--whitespace=nowarn", "--unidiff-zero"];
        if target == PatchTarget::Index {
            args.push("--cached");
        }
        if reverse {
            args.push("--reverse");
        }
        args.push("-");
        run_git_stdin(self.root(), &args, patch.as_bytes())?;
        Ok(())
    }

    /// Discard unstaged work-tree changes to `tracked_paths` and delete the
    /// untracked entries named in `untracked_paths` (a collapsed `dir/` record
    /// removes the whole directory).
    ///
    /// The two lists are explicit: a path is only ever restored or deleted via
    /// the bucket the caller verified against `WorkingTreeStatus`, so a race
    /// that moves a file between buckets cannot turn a "delete untracked"
    /// request into removal of a tracked file. All validation happens before
    /// any mutation, so a rejected path never leaves a half-applied discard.
    pub fn discard_files(
        &self,
        tracked_paths: &[String],
        untracked_paths: &[String],
    ) -> Result<()> {
        let root = fs::canonicalize(self.root()).map_err(GitError::io)?;

        // Normalize and validate tracked paths too. They are literal pathspecs,
        // so names with globs/dashes are preserved exactly; a leading `./` is
        // stripped so the result matches porcelain's repo-relative form.
        let mut tracked: Vec<String> = Vec::with_capacity(tracked_paths.len());
        for path in tracked_paths {
            let (_, relative) = self.safe_discard_path(&root, path)?;
            tracked.push(relative);
        }

        // What we are about to remove, captured before touching the work tree.
        let mut removals: Vec<Removal> = Vec::with_capacity(untracked_paths.len());
        for path in untracked_paths {
            let (full, relative) = self.safe_discard_path(&root, path)?;
            // Only porcelain's `??` record authorizes a filesystem deletion.
            if !self.is_untracked(&relative)? {
                return Err(GitError::new(
                    GitErrorKind::InvalidPath,
                    format!("Refusing to discard '{path}': it is not an untracked path."),
                ));
            }
            let meta = match fs::symlink_metadata(&full) {
                Ok(meta) => meta,
                // The entry vanished since status was captured: nothing to do.
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => continue,
                Err(err) => return Err(GitError::io(err)),
            };
            if meta.file_type().is_symlink() {
                // Unlink the symlink itself. Never canonicalize or follow it:
                // its target may intentionally live outside the work tree.
                removals.push(Removal::Symlink(full));
            } else if meta.file_type().is_dir() {
                // A real directory must still resolve inside the work tree.
                // `symlink_metadata` above already ruled out a symlinked dir.
                let inside = fs::canonicalize(&full).map_err(GitError::io)?;
                if !inside.starts_with(&root) {
                    return Err(GitError::new(
                        GitErrorKind::InvalidPath,
                        format!("Refusing to discard '{path}': it resolves outside the repository."),
                    ));
                }
                removals.push(Removal::Directory(full));
            } else if meta.file_type().is_file() {
                removals.push(Removal::File(full));
            } else {
                // FIFOs, sockets and devices are never safe to bulk-remove.
                return Err(GitError::new(
                    GitErrorKind::InvalidPath,
                    format!("Refusing to discard '{path}': unsupported file type."),
                ));
            }
        }

        if !tracked.is_empty() {
            // Restore from the index, never HEAD: staged content must survive.
            let mut args: Vec<&str> = vec!["--literal-pathspecs", "restore", "--worktree", "--"];
            args.extend(tracked.iter().map(String::as_str));
            run_git(self.root(), args)?;
        }

        for removal in removals {
            match removal {
                Removal::File(path) => {
                    remove_ignoring_not_found(|| fs::remove_file(path))?;
                }
                Removal::Symlink(path) => {
                    #[cfg(windows)]
                    {
                        // On Windows a directory symlink (symlink_dir) cannot be
                        // unlinked with remove_file: it fails with PermissionDenied.
                        // remove_dir removes the link itself, never its target.
                        if fs::metadata(&path).map(|meta| meta.is_dir()).unwrap_or(false) {
                            remove_ignoring_not_found(|| fs::remove_dir(path))?;
                        } else {
                            remove_ignoring_not_found(|| fs::remove_file(path))?;
                        }
                    }
                    #[cfg(not(windows))]
                    {
                        remove_ignoring_not_found(|| fs::remove_file(path))?;
                    }
                }
                Removal::Directory(path) => {
                    remove_ignoring_not_found(|| fs::remove_dir_all(path))?;
                }
            }
        }
        Ok(())
    }

    /// Reject absolute paths, `..`, `.git` components and symlinked parent
    /// directories, then return the canonical work-tree path plus the
    /// repo-relative path Git reports in porcelain status. The final component
    /// may itself be a symlink: that is an untracked entry we unlink, not a
    /// directory we traverse.
    fn safe_discard_path(&self, root: &Path, path: &str) -> Result<(PathBuf, String)> {
        let raw = Path::new(path);
        if raw.is_absolute() {
            return Err(GitError::new(
                GitErrorKind::InvalidPath,
                format!("Refusing to discard absolute path '{path}'."),
            ));
        }

        // `relative` is used for OS filesystem operations (via `root.join`),
        // while `display_parts` is joined with '/' for Git. Git's porcelain
        // output always uses '/' even on Windows, so a platform-native
        // PathBuf-to-string conversion would fail every nested-path lookup.
        let mut relative = PathBuf::new();
        let mut display_parts: Vec<String> = Vec::new();
        for component in raw.components() {
            match component {
                Component::CurDir => {}
                Component::Normal(part) => {
                    if part.eq_ignore_ascii_case(".git") {
                        return Err(GitError::new(
                            GitErrorKind::InvalidPath,
                            format!("Refusing to discard path inside '.git': '{path}'."),
                        ));
                    }
                    relative.push(part);
                    display_parts.push(part.to_string_lossy().into_owned());
                }
                Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                    return Err(GitError::new(
                        GitErrorKind::InvalidPath,
                        format!("Refusing to discard path outside the repository: '{path}'."),
                    ));
                }
            }
        }
        if relative.as_os_str().is_empty() {
            return Err(GitError::new(
                GitErrorKind::InvalidPath,
                "Refusing to discard an empty path.",
            ));
        }

        // Check every ancestor with symlink_metadata (never follow links): a
        // symlinked directory could otherwise redirect a delete outside root.
        let mut walk = root.to_path_buf();
        let parts: Vec<_> = relative.components().collect();
        for part in &parts[..parts.len() - 1] {
            walk.push(part);
            if let Ok(meta) = fs::symlink_metadata(&walk) {
                if meta.file_type().is_symlink() {
                    return Err(GitError::new(
                        GitErrorKind::InvalidPath,
                        format!("Refusing to discard '{path}': it passes through a symlink."),
                    ));
                }
            }
        }

        // Always use forward slashes, matching Git's porcelain output on every
        // platform. Keep `relative` (a native PathBuf) for filesystem ops.
        let mut display = display_parts.join("/");
        // `--untracked-files=normal` reports a whole untracked directory as
        // `dir/`, so keep the trailing slash in the status lookup key.
        if path.ends_with('/') {
            display.push('/');
        }
        Ok((root.join(&relative), display))
    }

    /// Diff for the staging panel: `HEAD -> index` when `staged`, otherwise
    /// `index -> work tree`. Untracked files get a synthetic content preview
    /// because Git does not include them in a normal `git diff`.
    pub fn working_diff(&self, staged: bool) -> Result<Vec<FileDiff>> {
        self.working_diff_with_options(staged, &DiffOptions::default())
    }

    /// GIT-88: working-tree diff with whitespace/context knobs.
    pub fn working_diff_with_options(
        &self,
        staged: bool,
        options: &DiffOptions,
    ) -> Result<Vec<FileDiff>> {
        let mut args: Vec<String> = vec![
            // Keep paths and prefixes predictable regardless of the user's
            // diff.mnemonicPrefix / diff.noprefix / core.quotePath settings.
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
        if staged {
            args.push("--cached".into());
        }
        options.apply_to(&mut args);
        let output = run_git(self.root(), args)?;
        let text = String::from_utf8_lossy(&output.stdout);
        let mut files = parse_unified_diff(self, &text)?;
        if !staged {
            files.extend(self.untracked_previews()?);
        }
        files.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(cap_total_lines(files, MAX_COMMIT_DIFF_LINES))
    }

    /// Working-tree diff for exactly one file. Renames pass both the old and
    /// the new path as literal pathspecs so Git can still pair them; an
    /// untracked file is previewed on its own, never by scanning the whole
    /// repository for untracked files.
    pub fn working_file_diff(
        &self,
        staged: bool,
        file_path: &str,
        old_path: Option<&str>,
    ) -> Result<Option<FileDiff>> {
        self.working_file_diff_with_options(staged, file_path, old_path, &DiffOptions::default())
    }

    /// GIT-88: one file's working-tree patch with whitespace/context knobs.
    pub fn working_file_diff_with_options(
        &self,
        staged: bool,
        file_path: &str,
        old_path: Option<&str>,
        options: &DiffOptions,
    ) -> Result<Option<FileDiff>> {
        if file_path.is_empty() {
            return Ok(None);
        }
        if !staged && self.is_untracked(file_path)? {
            return Ok(self.preview_untracked(file_path));
        }

        let mut args: Vec<String> = vec![
            "-c".into(),
            "core.quotePath=false".into(),
            // A global option, so it goes before the `diff` subcommand.
            "--literal-pathspecs".into(),
            "diff".into(),
            "--no-color".into(),
            "--no-ext-diff".into(),
            "--find-renames".into(),
            "--full-index".into(),
            "--src-prefix=a/".into(),
            "--dst-prefix=b/".into(),
        ];
        if staged {
            args.push("--cached".into());
        }
        options.apply_to(&mut args);
        args.push("--".into());
        if let Some(old) = old_path {
            // `Some("")` after `--` would diff the entire repository.
            if !old.is_empty() && old != file_path {
                args.push(old.to_string());
            }
        }
        args.push(file_path.to_string());

        let output = run_git(self.root(), args)?;
        let files = parse_unified_diff(self, &String::from_utf8_lossy(&output.stdout))?;
        // Renames/copies can make both pathspecs match; pick the requested new
        // path instead of whichever entry Git happens to sort first.
        Ok(files.into_iter().find(|file| file.path == file_path))
    }

    /// Ask Git about this one path only. A collapsed untracked `dir/` record is
    /// reported as `?? dir/`, which `preview_untracked` turns into a notice
    /// rather than trying to open a directory as a file.
    fn is_untracked(&self, file_path: &str) -> Result<bool> {
        let output = run_git(
            self.root(),
            [
                "--literal-pathspecs",
                "status",
                "--porcelain=v1",
                "-z",
                "--untracked-files=normal",
                "--",
                file_path,
            ],
        )?;
        Ok(output.stdout.split(|&byte| byte == 0).any(|record| {
            record.starts_with(b"?? ") && &record[3..] == file_path.as_bytes()
        }))
    }

    fn head_is_unborn(&self) -> bool {
        self.head_info().map(|head| head.unborn).unwrap_or(false)
    }

    fn untracked_previews(&self) -> Result<Vec<FileDiff>> {
        let output = run_git(
            self.root(),
            ["status", "--porcelain=v1", "-z", "--untracked-files=normal"],
        )?;
        let mut previews = Vec::new();
        for record in output.stdout.split(|&byte| byte == 0) {
            if record.len() < 4 || record[0] != b'?' || record[1] != b'?' || record[2] != b' ' {
                continue;
            }
            let path = String::from_utf8_lossy(&record[3..]).into_owned();
            if let Some(preview) = self.preview_untracked(&path) {
                previews.push(preview);
            }
        }
        previews.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(previews)
    }

    fn preview_untracked(&self, path: &str) -> Option<FileDiff> {
        let full = self.root().join(path);
        // Never follow the link: showing its destination as content would
        // leak files outside the work tree, and broken links would vanish.
        let meta = fs::symlink_metadata(&full).ok()?;

        // `--untracked-files=normal` reports a wholly untracked directory as a
        // single `dir/` record. Never try to open it as a file: return a clear
        // notice and let the user stage the directory with a literal pathspec.
        if path.ends_with('/') || meta.file_type().is_dir() {
            return Some(FileDiff {
                path: path.to_string(),
                old_path: None,
                status: FileStatus::Untracked,
                is_binary: false,
                old_size: None,
                new_size: None,
                hunks: Vec::new(),
                truncated: false,
                total_lines: 0,
                notice: Some("Untracked directory — stage it to inspect individual files.".into()),
            });
        }

        if meta.file_type().is_symlink() {
            let target = fs::read_link(&full).ok()?;
            return Some(FileDiff {
                path: path.to_string(),
                old_path: None,
                status: FileStatus::Untracked,
                is_binary: false,
                old_size: None,
                new_size: None,
                hunks: Vec::new(),
                truncated: false,
                total_lines: 0,
                notice: Some(format!("Untracked symlink → {}", target.to_string_lossy())),
            });
        }

        // FIFOs, sockets, devices and directories are skipped rather than
        // opened: reading a FIFO without a writer would block forever.
        if !meta.file_type().is_file() {
            return None;
        }

        let size = meta.len();
        let file = fs::File::open(&full).ok()?;
        let mut reader = BufReader::new(file);
        if sniff_binary(&mut reader).ok()? {
            return Some(FileDiff {
                path: path.to_string(),
                old_path: None,
                status: FileStatus::Untracked,
                is_binary: true,
                old_size: None,
                new_size: Some(size),
                hunks: Vec::new(),
                truncated: false,
                total_lines: 0,
                notice: Some(format!("Untracked binary file ({} bytes)", size)),
            });
        }

        let scan = stream_preview_lines(&mut reader).ok()?;
        let total_lines = scan.total_lines;
        let kept = scan.lines.len();
        let lines: Vec<DiffLine> = scan
            .lines
            .into_iter()
            .enumerate()
            .map(|(i, content)| DiffLine {
                origin: LineOrigin::Addition,
                old_number: None,
                new_number: Some(i + 1),
                content,
                no_newline: false,
            })
            .collect();
        let hunk = DiffHunk {
            header: "Untracked file — content preview".to_string(),
            old_start: 0,
            old_lines: 0,
            new_start: 1,
            new_lines: kept,
            lines,
        };
        Some(FileDiff {
            path: path.to_string(),
            old_path: None,
            status: FileStatus::Untracked,
            is_binary: false,
            old_size: None,
            new_size: Some(size),
            hunks: vec![hunk],
            truncated: total_lines > MAX_DIFF_LINES || scan.truncated,
            total_lines,
            notice: None,
        })
    }
}

/// Look for a NUL byte in the first `BINARY_SNIFF_BYTES` only, then rewind so
/// the same reader can be streamed for the text preview. No whole-file read.
fn sniff_binary<R: BufRead + Seek>(reader: &mut R) -> std::io::Result<bool> {
    let mut head = vec![0u8; BINARY_SNIFF_BYTES];
    let mut filled = 0;
    while filled < head.len() {
        let read = reader.read(&mut head[filled..])?;
        if read == 0 {
            break;
        }
        filled += read;
    }
    reader.seek(SeekFrom::Start(0))?;
    Ok(head[..filled].contains(&0))
}

/// Result of scanning an untracked file for a text preview.
struct PreviewScan {
    total_lines: usize,
    lines: Vec<String>,
    /// A retained line was clipped at `MAX_PREVIEW_LINE_BYTES` or the scan
    /// stopped at `MAX_PREVIEW_SCAN_BYTES` before reaching EOF.
    truncated: bool,
}

/// Count lines of a (text) file but retain at most `MAX_DIFF_LINES` lines of
/// at most `MAX_PREVIEW_LINE_BYTES` bytes each, and stop scanning after
/// `MAX_PREVIEW_SCAN_BYTES` bytes. Both the work and peak memory are bounded,
/// so a huge untracked file cannot block every working-tree refresh.
fn stream_preview_lines<R: BufRead>(reader: &mut R) -> std::io::Result<PreviewScan> {
    let mut total_lines = 0;
    let mut kept: Vec<String> = Vec::new();
    let mut current: Vec<u8> = Vec::new();
    let mut has_content = false;
    let mut scanned = 0usize;
    let mut clipped = false;
    let mut byte_cap_hit = false;

    loop {
        let chunk = reader.fill_buf()?;
        if chunk.is_empty() {
            if has_content {
                total_lines += 1;
                if kept.len() < MAX_DIFF_LINES {
                    kept.push(preview_line(&current));
                }
            }
            break;
        }

        let mut consumed = 0;
        for &byte in chunk {
            if scanned == MAX_PREVIEW_SCAN_BYTES {
                byte_cap_hit = true;
                break;
            }
            consumed += 1;
            scanned += 1;
            if byte == b'\n' {
                total_lines += 1;
                if kept.len() < MAX_DIFF_LINES {
                    kept.push(preview_line(&current));
                }
                current.clear();
                has_content = false;
            } else {
                has_content = true;
                if kept.len() < MAX_DIFF_LINES {
                    if current.len() < MAX_PREVIEW_LINE_BYTES {
                        current.push(byte);
                    } else {
                        // The retained line is longer than the preview cap.
                        clipped = true;
                    }
                }
            }
        }
        reader.consume(consumed);
        if byte_cap_hit {
            break;
        }
    }
    Ok(PreviewScan {
        total_lines,
        lines: kept,
        truncated: clipped || byte_cap_hit,
    })
}

/// Match `str::lines()`: drop a CR before LF and replace invalid UTF-8.
fn preview_line(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes.strip_suffix(b"\r").unwrap_or(bytes)).into_owned()
}

/// Outcome of an "Add to .gitignore" request (GIT-97). `added` is false and
/// `alreadyPresent` true when the exact rule was already in the file, so the UI
/// can show a distinct, non-duplicating toast. `pattern` is the trimmed,
/// slash-normalised rule that was checked/appended.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AddGitignoreResult {
    pub added: bool,
    pub already_present: bool,
    pub pattern: String,
}

/// Distinguish concurrent temp files created by parallel "ignore" requests.
static GITIGNORE_TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Validate a single `.gitignore` rule supplied by the UI (GIT-97).
///
/// The rule is trimmed, must be non-empty and single-line (no CR/LF/NUL), and
/// Windows backslashes are normalised to `/` for Git's ignore syntax.
fn normalize_ignore_pattern(pattern: &str) -> Result<String> {
    // Check the raw input: `trim()` would otherwise hide a trailing newline and
    // let one command inject several ignore rules.
    if pattern.contains(['\r', '\n', '\0']) {
        return Err(GitError::new(
            GitErrorKind::InvalidPath,
            "An ignore pattern must be a single line (no newlines or NUL bytes).",
        ));
    }
    let trimmed = pattern.trim();
    if trimmed.is_empty() {
        return Err(GitError::new(
            GitErrorKind::InvalidPath,
            "An ignore pattern must not be empty.",
        ));
    }
    Ok(trimmed.replace('\\', "/"))
}

/// Write `contents` to `target` via a fresh temp file in the repository root
/// and an atomic rename, so a crash mid-write can never leave a truncated
/// `.gitignore`. The temp file lives beside the target (never in a temp dir)
/// to keep the rename on one filesystem and out of symlinked directories.
fn write_atomic_in_root(root: &Path, target: &Path, contents: &[u8]) -> Result<()> {
    let seq = GITIGNORE_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let temp = root.join(format!(
        ".gitignore.tmp-{}-{}",
        std::process::id(),
        seq
    ));

    let write = (|| -> std::io::Result<()> {
        let mut file = fs::OpenOptions::new().write(true).create_new(true).open(&temp)?;
        file.write_all(contents)?;
        file.sync_all()?;
        drop(file);
        // `fs::rename` replaces an existing target on every platform (Windows
        // uses MOVEFILE_REPLACE_EXISTING). Never delete the old `.gitignore`
        // first: that would leave a window where a failed rename loses it.
        fs::rename(&temp, target)
    })();

    if write.is_err() {
        // Best effort: never leave the temp file behind on a failed write.
        let _ = fs::remove_file(&temp);
    }
    write.map_err(GitError::io)
}

/// Append one rule to `<repo_path>/.gitignore` (GIT-97).
///
/// Safety: the repository root is canonicalised; if `.gitignore` resolves
/// through a symlink, the resolved file must still sit directly in that root.
/// A rule that is already present (ignoring trailing whitespace) is not
/// duplicated. Existing line-ending style is preserved and a missing trailing
/// newline is inserted before appending, so the last existing rule is never
/// corrupted. Both hosts wrap this in `WatcherState::blocking_with_clean`.
pub fn add_to_gitignore(repo_path: &Path, pattern: &str) -> Result<AddGitignoreResult> {
    let normalized = normalize_ignore_pattern(pattern)?;
    let root = fs::canonicalize(repo_path).map_err(GitError::io)?;
    let gitignore = root.join(".gitignore");

    // Resolve symlinks, then require the file to live directly in the repo
    // root. A `.gitignore` pointing outside the repository is rejected.
    let invalid_target = || {
        GitError::new(
            GitErrorKind::InvalidPath,
            ".gitignore must resolve inside the repository root.",
        )
    };
    let target = if fs::symlink_metadata(&gitignore)
        .map(|meta| meta.file_type().is_symlink())
        .unwrap_or(false)
    {
        // A dangling symlink canonicalizes to NotFound. Falling back to the
        // symlink path would replace the link itself, so a symlink must always
        // resolve successfully to a file directly inside the repository root.
        fs::canonicalize(&gitignore).map_err(|_| invalid_target())?
    } else {
        match fs::canonicalize(&gitignore) {
            Ok(resolved) => resolved,
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => gitignore.clone(),
            Err(err) => return Err(GitError::io(err)),
        }
    };
    if target.parent() != Some(root.as_path()) {
        return Err(invalid_target());
    }

    let existing: Option<Vec<u8>> = match fs::read(&target) {
        Ok(bytes) => Some(bytes),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
        Err(err) => return Err(GitError::io(err)),
    };

    // An existing CRLF file keeps CRLF; new files default to LF.
    let eol = if existing
        .as_deref()
        .is_some_and(|bytes| bytes.windows(2).any(|pair| pair == b"\r\n"))
    {
        "\r\n"
    } else {
        "\n"
    };

    if let Some(bytes) = &existing {
        let already_present = String::from_utf8_lossy(bytes)
            .lines()
            .any(|line| line.trim_end().replace('\\', "/") == normalized);
        if already_present {
            return Ok(AddGitignoreResult {
                added: false,
                already_present: true,
                pattern: normalized,
            });
        }
    }

    let mut contents = existing.unwrap_or_default();
    if !contents.is_empty() && !contents.ends_with(b"\n") {
        contents.extend_from_slice(eol.as_bytes());
    }
    contents.extend_from_slice(normalized.as_bytes());
    contents.extend_from_slice(eol.as_bytes());

    write_atomic_in_root(&root, &target, &contents)?;
    Ok(AddGitignoreResult {
        added: true,
        already_present: false,
        pattern: normalized,
    })
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;
    use crate::GitRepo;

    static NEXT: AtomicUsize = AtomicUsize::new(0);

    struct TestRepo {
        dir: PathBuf,
        repo: GitRepo,
        /// Empty config file outside the work tree; keeps tests independent of
        /// global/system Git configuration.
        config_file: PathBuf,
    }

    impl TestRepo {
        fn new() -> Self {
            let unique = format!(
                "gitcore-staging-{}-{}-{}",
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

        fn write(&self, rel: &str, content: &[u8]) {
            let target = self.dir.join(rel);
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent).expect("create parent");
            }
            fs::write(target, content).expect("write");
        }
    }

    impl Drop for TestRepo {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.dir);
            let _ = fs::remove_file(&self.config_file);
        }
    }

    fn paths(values: &[&str]) -> Vec<String> {
        values.iter().map(|s| s.to_string()).collect()
    }

    /// Unique scratch path for files that live outside a TestRepo. Tests run in
    /// parallel in one process, so a PID alone is not enough.
    fn scratch_name(prefix: &str) -> String {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        format!(
            "git69-{prefix}-{}-{}-{}",
            std::process::id(),
            nanos,
            NEXT.fetch_add(1, Ordering::Relaxed)
        )
    }

    #[test]
    fn stage_and_unstage_selected_files() {
        let t = TestRepo::new();
        t.write("a.txt", b"a\n");
        t.write("b.txt", b"b\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        t.write("a.txt", b"a changed\n");
        t.write("b.txt", b"b changed\n");
        t.repo.stage_files(&paths(&["a.txt"])).expect("stage");

        let status = t.repo.worktree_status().expect("status");
        assert_eq!(status.staged.len(), 1);
        assert_eq!(status.staged[0].path, "a.txt");
        assert_eq!(status.unstaged.len(), 1);
        assert_eq!(status.unstaged[0].path, "b.txt");

        t.repo.unstage_files(&paths(&["a.txt"])).expect("unstage");
        let status = t.repo.worktree_status().expect("status");
        assert!(status.staged.is_empty());
        assert_eq!(status.unstaged.len(), 2);
    }

    #[test]
    fn empty_path_lists_are_noops() {
        let t = TestRepo::new();
        t.repo.stage_files(&[]).expect("stage empty");
        t.repo.unstage_files(&[]).expect("unstage empty");
        // Also works before the first commit.
        assert!(t.repo.head_info().expect("head").unborn);
    }

    #[test]
    fn stage_files_stages_collapsed_untracked_directory_literally() {
        let t = TestRepo::new();
        t.write("tracked.txt", b"base\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        // --untracked-files=normal reports `newdir/` as one entry. Staging that
        // exact literal pathspec must pick up every file inside the directory.
        t.write("newdir/one.txt", b"one\n");
        t.write("newdir/nested/two.txt", b"two\n");
        t.write("keep-untracked.txt", b"keep\n");

        let status = t.repo.worktree_status().expect("status");
        assert!(
            status.untracked.iter().any(|c| c.path == "newdir/"),
            "expected collapsed directory entry, got {:?}",
            status.untracked
        );

        t.repo
            .stage_files(&paths(&["newdir/"]))
            .expect("stage directory by literal pathspec");

        let status = t.repo.worktree_status().expect("status after stage");
        let staged: Vec<_> = status.staged.iter().map(|c| c.path.as_str()).collect();
        assert_eq!(staged, vec!["newdir/nested/two.txt", "newdir/one.txt"]);
        assert!(!status
            .untracked
            .iter()
            .any(|c| c.path.starts_with("newdir")));
        assert!(status
            .untracked
            .iter()
            .any(|c| c.path == "keep-untracked.txt"));
    }

    #[test]
    fn working_diff_notices_collapsed_untracked_directories() {
        let t = TestRepo::new();
        t.write("newdir/one.txt", b"one\n");
        t.write("newdir/two.txt", b"two\n");
        t.write("note.txt", b"note\n");

        let diff = t.repo.working_diff(false).expect("working diff");
        let dir = diff
            .iter()
            .find(|f| f.path == "newdir/")
            .expect("directory preview");
        assert_eq!(dir.status, FileStatus::Untracked);
        assert!(dir.hunks.is_empty(), "a directory has no content hunks");
        assert_eq!(
            dir.notice.as_deref(),
            Some("Untracked directory — stage it to inspect individual files.")
        );
        assert!(
            diff.iter().all(|f| f.path != "newdir/one.txt"),
            "normal mode must not enumerate files inside the untracked directory"
        );
        assert!(diff.iter().any(|f| f.path == "note.txt"));
    }

    #[test]
    fn stage_all_and_unstage_all_including_unborn() {
        let t = TestRepo::new();
        t.write("tracked.txt", b"one\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        t.write("tracked.txt", b"two\n");
        t.write("new.txt", b"new\n");
        t.write("untracked.txt", b"raw\n");
        t.repo.stage_all().expect("stage all");
        // The tracked modification plus both new files are staged.
        assert_eq!(t.repo.worktree_status().expect("status").staged.len(), 3);

        t.repo.unstage_all().expect("unstage all");
        let status = t.repo.worktree_status().expect("status");
        assert!(status.staged.is_empty());
        assert_eq!(status.untracked.len(), 2);

        // Unborn HEAD: restore cannot resolve HEAD, so the fallback must work.
        let u = TestRepo::new();
        u.write("fresh.txt", b"fresh\n");
        u.repo.stage_all().expect("stage all on unborn");
        assert_eq!(u.repo.worktree_status().expect("status").staged.len(), 1);
        u.repo.unstage_all().expect("unstage all on unborn");
        let status = u.repo.worktree_status().expect("status");
        assert!(status.staged.is_empty());
        assert_eq!(status.untracked.len(), 1);
    }

    #[test]
    fn working_diff_distinguishes_staged_from_unstaged() {
        let t = TestRepo::new();
        t.write("file.txt", b"base\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        t.write("file.txt", b"staged version\n");
        t.repo.stage_files(&paths(&["file.txt"])).expect("stage");
        t.write("file.txt", b"working version\n");

        let staged = t.repo.working_diff(true).expect("staged diff");
        assert_eq!(staged.len(), 1);
        assert_eq!(staged[0].path, "file.txt");
        let staged_text: String = staged[0]
            .hunks
            .iter()
            .flat_map(|h| h.lines.iter())
            .map(|l| format!("{}", l.content))
            .collect::<Vec<_>>()
            .join("\n");
        assert!(staged_text.contains("staged version"));
        assert!(!staged_text.contains("working version"));

        let unstaged = t.repo.working_diff(false).expect("unstaged diff");
        assert_eq!(unstaged.len(), 1);
        assert_eq!(unstaged[0].path, "file.txt");
        let unstaged_text: String = unstaged[0]
            .hunks
            .iter()
            .flat_map(|h| h.lines.iter())
            .map(|l| l.content.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        assert!(unstaged_text.contains("working version"));
        assert!(unstaged_text.contains("staged version"));
    }

    #[test]
    fn working_diff_previews_untracked_text_and_skips_binary() {
        let t = TestRepo::new();
        t.write("note.txt", b"first\nsecond\nthird\n");
        t.write("picture.bin", b"\x00\x01\x02\xff\xfe");

        let diff = t.repo.working_diff(false).expect("working diff");
        assert_eq!(diff.len(), 2);

        let note = diff.iter().find(|f| f.path == "note.txt").expect("note");
        assert_eq!(note.status, FileStatus::Untracked);
        assert_eq!(note.hunks.len(), 1);
        assert_eq!(note.hunks[0].header, "Untracked file — content preview");
        assert_eq!(note.hunks[0].lines.len(), 3);
        assert!(note
            .hunks
            .iter()
            .flat_map(|h| &h.lines)
            .all(|l| l.origin == LineOrigin::Addition && l.new_number.is_some()));

        let binary = diff
            .iter()
            .find(|f| f.path == "picture.bin")
            .expect("binary");
        assert!(binary.is_binary);
        assert!(binary.hunks.is_empty());
        assert_eq!(binary.new_size, Some(5));
    }

    #[test]
    fn working_diff_truncates_large_untracked_preview() {
        let t = TestRepo::new();
        let content: String = (0..6000).map(|i| format!("{}\n", i)).collect();
        t.write("big.txt", content.as_bytes());

        let diff = t.repo.working_diff(false).expect("working diff");
        assert_eq!(diff.len(), 1);
        assert!(diff[0].truncated);
        assert_eq!(diff[0].total_lines, 6000);
        assert_eq!(diff[0].hunks[0].lines.len(), MAX_DIFF_LINES);
        assert_eq!(diff[0].hunks[0].lines[0].new_number, Some(1));
        assert_eq!(diff[0].hunks[0].lines[4999].new_number, Some(5000));
    }

    #[test]
    fn stage_files_uses_pathspec_separator_for_odd_names() {
        let t = TestRepo::new();
        t.write("-dash.txt", b"dash\n");
        t.write("normal.txt", b"normal\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        t.write("-dash.txt", b"dash changed\n");
        t.repo.stage_files(&paths(&["./-dash.txt"])).expect("stage");
        let status = t.repo.worktree_status().expect("status");
        assert_eq!(status.staged.len(), 1);
        assert_eq!(status.staged[0].path, "-dash.txt");
    }

    #[test]
    fn literal_pathspecs_treat_glob_and_colon_names_exactly() {
        // `[id]` is a legal filename on every platform, so the core
        // regression is exercised everywhere. `*`, `?` and a leading `:` are
        // invalid NTFS filename characters and would fail on Windows.
        #[cfg(unix)]
        let odd = vec![
            "app/users/[id]/page.tsx",
            "a*b.txt",
            "q?.txt",
            ":leading.txt",
        ];
        #[cfg(not(unix))]
        let odd = vec!["app/users/[id]/page.tsx"];

        let t = TestRepo::new();
        for &path in &odd {
            t.write(path, b"base\n");
        }
        t.write("plain.txt", b"base\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        for &path in &odd {
            t.write(path, b"changed\n");
        }
        t.write("plain.txt", b"changed\n");

        t.repo
            .stage_files(&paths(&odd))
            .expect("stage literal pathspecs");
        let status = t.repo.worktree_status().expect("status");
        let mut staged: Vec<&str> = status.staged.iter().map(|f| f.path.as_str()).collect();
        staged.sort_unstable();
        let mut expected: Vec<&str> = odd.to_vec();
        expected.sort_unstable();
        assert_eq!(staged, expected);
        assert!(status.unstaged.iter().any(|f| f.path == "plain.txt"));

        t.repo
            .unstage_files(&paths(&odd))
            .expect("unstage literal pathspecs");
        let status = t.repo.worktree_status().expect("status");
        assert!(status.staged.is_empty(), "staged: {:?}", status.staged);
        assert_eq!(status.unstaged.len(), odd.len() + 1);

        // The unborn-head fallback uses `git rm --cached` and needs the same
        // literal treatment for these names.
        let u = TestRepo::new();
        for &path in &odd {
            u.write(path, b"fresh\n");
        }
        u.repo
            .stage_files(&paths(&odd))
            .expect("stage literal pathspecs on unborn HEAD");
        assert_eq!(
            u.repo.worktree_status().expect("status").staged.len(),
            odd.len()
        );
        u.repo
            .unstage_files(&paths(&odd))
            .expect("unstage literal pathspecs on unborn HEAD");
        let status = u.repo.worktree_status().expect("status");
        assert!(status.staged.is_empty());
        assert_eq!(status.untracked.len(), odd.len());
    }

    #[cfg(unix)]
    #[test]
    fn untracked_preview_renders_symlinks_and_skips_special_files() {
        use std::os::unix::fs::symlink;

        let t = TestRepo::new();
        t.write("target.txt", b"secret target content\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        symlink("target.txt", t.dir.join("link.txt")).expect("symlink");
        symlink("missing.txt", t.dir.join("broken.txt")).expect("broken symlink");

        let outside = std::env::temp_dir().join(format!("git35-outside-{}", std::process::id()));
        fs::write(&outside, b"outside secret content\n").expect("outside file");
        symlink(&outside, t.dir.join("outside-link.txt")).expect("outside symlink");

        let fifo = t.dir.join("pipe");
        assert!(Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .expect("mkfifo")
            .success());

        // A FIFO must not be opened at all: fs::read on it would block.
        assert!(t.repo.preview_untracked("pipe").is_none());

        let diff = t.repo.working_diff(false).expect("working diff");
        assert!(!diff.iter().any(|f| f.path == "pipe"));

        let link = diff
            .iter()
            .find(|f| f.path == "link.txt")
            .expect("symlink preview");
        assert_eq!(link.status, FileStatus::Untracked);
        assert!(link.hunks.is_empty());
        assert_eq!(
            link.notice.as_deref(),
            Some("Untracked symlink → target.txt")
        );

        let broken = diff
            .iter()
            .find(|f| f.path == "broken.txt")
            .expect("broken symlink preview");
        assert_eq!(
            broken.notice.as_deref(),
            Some("Untracked symlink → missing.txt")
        );

        let outside_link = diff
            .iter()
            .find(|f| f.path == "outside-link.txt")
            .expect("outside symlink preview");
        assert!(outside_link
            .notice
            .as_deref()
            .is_some_and(|n| n.contains(outside.to_string_lossy().as_ref())));

        // No preview may contain the contents of a symlink's target.
        for file in &diff {
            for hunk in &file.hunks {
                for line in &hunk.lines {
                    assert!(!line.content.contains("secret target content"));
                    assert!(!line.content.contains("outside secret content"));
                }
            }
        }
        let _ = fs::remove_file(&outside);
    }

    #[test]
    fn unstage_all_is_noop_on_empty_unborn_head() {
        let t = TestRepo::new();
        assert!(t.repo.head_info().expect("head").unborn);
        t.repo.unstage_all().expect("empty unborn unstage");
        assert!(t.repo.worktree_status().expect("status").staged.is_empty());

        // Still works when the first commit exists but nothing is staged.
        t.write("file.txt", b"one\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);
        t.repo.unstage_all().expect("nothing staged");
        assert!(t.repo.worktree_status().expect("status").staged.is_empty());
    }

    #[test]
    fn untracked_preview_sniffs_only_first_8kib_and_bounds_line_length() {
        let t = TestRepo::new();
        // A NUL past the 8 KiB sniff window must not mark the file as binary.
        let mut content = vec![b'a'; 9000];
        content.extend_from_slice(b"\x00\n");
        t.write("late-nul.txt", &content);
        // A single enormous line must not be materialised in the model.
        t.write("long-line.txt", &[vec![b'x'; 200_000], vec![b'\n']].concat());

        let diff = t.repo.working_diff(false).expect("working diff");
        assert_eq!(diff.len(), 2);
        let late = diff.iter().find(|f| f.path == "late-nul.txt").expect("late");
        assert!(!late.is_binary);
        assert_eq!(late.hunks[0].lines.len(), 1);
        assert_eq!(late.hunks[0].lines[0].content.len(), MAX_PREVIEW_LINE_BYTES);
        assert!(late.truncated, "clipped lines must set truncated");

        let long = diff
            .iter()
            .find(|f| f.path == "long-line.txt")
            .expect("long");
        assert!(!long.is_binary);
        assert_eq!(long.total_lines, 1);
        assert_eq!(long.hunks[0].lines.len(), 1);
        assert_eq!(long.hunks[0].lines[0].content.len(), MAX_PREVIEW_LINE_BYTES);
        assert!(long.truncated, "clipped lines must set truncated");
    }

    #[test]
    fn untracked_preview_stops_at_total_scan_byte_cap() {
        let t = TestRepo::new();
        // Each line fits the per-line cap, and the file has fewer than
        // MAX_DIFF_LINES lines, so only the total byte cap can mark it
        // truncated. The scan must stop before reading all of it.
        let line_bytes = 1000;
        let line = format!("{}\n", "x".repeat(line_bytes));
        let lines = MAX_PREVIEW_SCAN_BYTES / line.len() + 10;
        t.write("huge.txt", line.repeat(lines).as_bytes());

        let diff = t.repo.working_diff(false).expect("working diff");
        assert_eq!(diff.len(), 1);
        let huge = &diff[0];
        assert!(huge.truncated, "byte cap must set truncated");
        assert!(huge.total_lines > 0);
        assert!(
            huge.total_lines < lines,
            "scan stopped at the byte cap, not EOF"
        );
        assert!(huge.total_lines < MAX_DIFF_LINES);
        assert_eq!(huge.hunks[0].lines.len(), huge.total_lines);
        assert!(huge.hunks[0]
            .lines
            .iter()
            .all(|l| l.content.len() == line_bytes));
    }

    #[test]
    fn working_diff_ignores_user_prefix_and_quoting_config() {
        let t = TestRepo::new();
        t.git(&["config", "diff.mnemonicPrefix", "true"]);
        t.git(&["config", "diff.noprefix", "true"]);
        t.git(&["config", "core.quotePath", "true"]);
        t.write("file.txt", b"base\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        t.write("file.txt", b"working\n");
        let diff = t.repo.working_diff(false).expect("working diff");
        assert_eq!(diff.len(), 1);
        assert_eq!(diff[0].path, "file.txt");
        let text: String = diff[0]
            .hunks
            .iter()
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
            .join("\n");
        assert!(text.contains("+working"), "{text}");
        assert!(text.contains("-base"), "{text}");
    }

    fn patch_text(file: &FileDiff) -> String {
        file.hunks
            .iter()
            .flat_map(|hunk| hunk.lines.iter())
            .map(|line| {
                let marker = match line.origin {
                    LineOrigin::Context => ' ',
                    LineOrigin::Deletion => '-',
                    LineOrigin::Addition => '+',
                };
                format!("{marker}{}", line.content)
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn working_file_diff_distinguishes_staged_from_unstaged() {
        let t = TestRepo::new();
        t.write("file.txt", b"base\n");
        t.write("other.txt", b"base\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        t.write("file.txt", b"staged version\n");
        t.write("other.txt", b"other changed\n");
        t.repo.stage_files(&paths(&["file.txt"])).expect("stage");
        t.write("file.txt", b"working version\n");

        let staged = t
            .repo
            .working_file_diff(true, "file.txt", None)
            .expect("staged diff")
            .expect("staged file");
        assert_eq!(staged.path, "file.txt");
        assert!(patch_text(&staged).contains("+staged version"));
        assert!(!patch_text(&staged).contains("working version"));
        assert!(!patch_text(&staged).contains("other changed"));

        let unstaged = t
            .repo
            .working_file_diff(false, "file.txt", None)
            .expect("unstaged diff")
            .expect("unstaged file");
        assert_eq!(unstaged.path, "file.txt");
        assert!(patch_text(&unstaged).contains("-staged version"));
        assert!(patch_text(&unstaged).contains("+working version"));
        assert!(!patch_text(&unstaged).contains("other changed"));
    }

    #[test]
    fn working_file_diff_previews_only_requested_untracked_file() {
        let t = TestRepo::new();
        t.write("note.txt", b"first\nsecond\n");
        // A second, much larger untracked file must never be scanned.
        t.write("huge.txt", vec![b'x'; 4 * 1024 * 1024 + 16].as_slice());

        let one = t
            .repo
            .working_file_diff(false, "note.txt", None)
            .expect("untracked diff")
            .expect("untracked file");
        assert_eq!(one.path, "note.txt");
        assert_eq!(one.status, FileStatus::Untracked);
        assert_eq!(one.hunks[0].lines.len(), 2);
        assert!(patch_text(&one).contains("+first"));
        assert!(!patch_text(&one).contains("xxxx"));
        assert!(t
            .repo
            .working_file_diff(true, "note.txt", None)
            .expect("staged lookup")
            .is_none());
    }

    #[test]
    fn working_file_diff_notices_collapsed_untracked_directory() {
        let t = TestRepo::new();
        t.write("newdir/one.txt", b"one\n");
        t.write("newdir/two.txt", b"two\n");

        let dir = t
            .repo
            .working_file_diff(false, "newdir/", None)
            .expect("directory diff")
            .expect("directory preview");
        assert_eq!(dir.path, "newdir/");
        assert_eq!(dir.status, FileStatus::Untracked);
        assert!(dir.hunks.is_empty());
        assert_eq!(
            dir.notice.as_deref(),
            Some("Untracked directory — stage it to inspect individual files.")
        );
    }

    #[test]
    fn working_file_diff_detects_staged_rename_with_both_paths() {
        let t = TestRepo::new();
        t.write("old.txt", b"same content\n");
        t.write("stay.txt", b"stay\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        fs::rename(t.dir.join("old.txt"), t.dir.join("new.txt")).expect("rename");
        t.repo.stage_files(&paths(&["old.txt", "new.txt"])).expect("stage rename");

        let diff = t
            .repo
            .working_file_diff(true, "new.txt", Some("old.txt"))
            .expect("staged rename")
            .expect("rename found");
        assert_eq!(diff.status, FileStatus::Renamed);
        assert_eq!(diff.path, "new.txt");
        assert_eq!(diff.old_path.as_deref(), Some("old.txt"));
    }

    #[test]
    fn working_file_diff_uses_literal_pathspecs_for_odd_names() {
        let odd: Vec<&str> = vec![
            "app/users/[id]/page.tsx",
            "a*b.txt",
            "q?.txt",
            ":leading.txt",
            "with space.txt",
            "-dash.txt",
        ];
        let t = TestRepo::new();
        for &path in &odd {
            t.write(path, b"base\n");
        }
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        for &path in &odd {
            t.write(path, b"changed\n");
        }
        for &path in &odd {
            let diff = t
                .repo
                .working_file_diff(false, path, None)
                .unwrap_or_else(|err| panic!("literal pathspec {path:?}: {err}"))
                .unwrap_or_else(|| panic!("no diff for {path:?}"));
            assert_eq!(diff.path, path, "odd path {path:?}");
            assert!(patch_text(&diff).contains("+changed"), "{path:?}");
        }
    }

    #[test]
    fn working_file_diff_rejects_empty_paths_and_keeps_requested_file() {
        let t = TestRepo::new();
        t.write("a.txt", b"original a\n");
        t.write("source.txt", b"alpha\nbeta\ngamma\ndelta\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        assert!(t
            .repo
            .working_file_diff(false, "", None)
            .expect("empty file path")
            .is_none());
        assert!(t
            .repo
            .working_file_diff(false, "a.txt", Some(""))
            .expect("unchanged file")
            .is_none());

        // The old path is replaced while another file is renamed to z.txt;
        // both pathspecs match and the modified a.txt sorts first.
        t.write("a.txt", b"brand new content\n");
        fs::rename(t.dir.join("source.txt"), t.dir.join("z.txt")).expect("rename");
        t.write("z.txt", b"alpha\nbeta\ngamma\nDELTA\n");
        t.repo
            .stage_files(&paths(&["a.txt", "source.txt", "z.txt"]))
            .expect("stage changes");

        // Git sorts the modified a.txt first, but z.txt was requested.
        let selected = t
            .repo
            .working_file_diff(true, "z.txt", Some("a.txt"))
            .expect("selected diff")
            .expect("z.txt changed");
        assert_eq!(selected.path, "z.txt");
        let text = patch_text(&selected);
        assert!(text.contains("+DELTA"), "{text}");
        assert!(!text.contains("brand new content"), "{text}");

        // An empty old path must not diff the whole repository.
        let only = t
            .repo
            .working_file_diff(true, "z.txt", Some(""))
            .expect("empty old path")
            .expect("z.txt changed");
        assert_eq!(only.path, "z.txt");
        assert!(!patch_text(&only).contains("brand new content"));
    }

    #[test]
    fn discard_files_restores_tracked_edits_and_deletions_and_removes_untracked() {
        let t = TestRepo::new();
        t.write("modified.txt", b"base\n");
        t.write("deleted.txt", b"gone\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        t.write("modified.txt", b"throwaway edit\n");
        fs::remove_file(t.dir.join("deleted.txt")).expect("delete tracked file");
        t.write("scratch.txt", b"scratch\n");
        t.write("scratch-dir/inner.txt", b"inner\n");

        t.repo
            .discard_files(
                &paths(&["modified.txt", "deleted.txt"]),
                &paths(&["scratch.txt", "scratch-dir/"]),
            )
            .expect("discard files");

        assert_eq!(
            fs::read_to_string(t.dir.join("modified.txt")).expect("restored file"),
            "base\n"
        );
        assert_eq!(
            fs::read_to_string(t.dir.join("deleted.txt")).expect("restored deletion"),
            "gone\n"
        );
        assert!(!t.dir.join("scratch.txt").exists());
        assert!(!t.dir.join("scratch-dir").exists());
        let status = t.repo.worktree_status().expect("status");
        assert!(status.staged.is_empty());
        assert!(status.unstaged.is_empty());
        assert!(status.untracked.is_empty());
    }

    #[test]
    fn discard_files_restores_worktree_only_and_keeps_staged_content() {
        let t = TestRepo::new();
        t.write("file.txt", b"base\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        t.write("file.txt", b"staged version\n");
        t.repo.stage_files(&paths(&["file.txt"])).expect("stage");
        t.write("file.txt", b"working version\n");

        t.repo
            .discard_files(&paths(&["file.txt"]), &[])
            .expect("discard worktree change");

        assert_eq!(
            fs::read_to_string(t.dir.join("file.txt")).expect("file"),
            "staged version\n"
        );
        let status = t.repo.worktree_status().expect("status");
        assert_eq!(status.staged.len(), 1);
        assert_eq!(status.staged[0].path, "file.txt");
        assert!(status.unstaged.is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn discard_files_unlinks_symlinks_without_following_their_targets() {
        use std::os::unix::fs::symlink;

        let t = TestRepo::new();
        t.write("target.txt", b"secret target content\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        let outside = std::env::temp_dir().join(scratch_name("outside"));
        let escape_dir = std::env::temp_dir().join(scratch_name("escape-dir"));
        fs::write(&outside, b"outside secret content\n").expect("outside file");
        fs::create_dir_all(&escape_dir).expect("escape dir");
        fs::write(escape_dir.join("precious.txt"), b"precious\n").expect("precious file");

        symlink("target.txt", t.dir.join("inside-link")).expect("inside symlink");
        symlink(&outside, t.dir.join("outside-link")).expect("outside symlink");
        // A symlinked parent directory must never be traversed, even if the
        // leaf name looks like a plain untracked file.
        symlink(&escape_dir, t.dir.join("linkdir")).expect("directory symlink");

        t.repo
            .discard_files(&[], &paths(&["inside-link", "outside-link"]))
            .expect("unlink symlinks");

        assert!(fs::symlink_metadata(t.dir.join("inside-link")).is_err());
        assert!(fs::symlink_metadata(t.dir.join("outside-link")).is_err());
        assert_eq!(
            fs::read_to_string(&outside).expect("outside target survives"),
            "outside secret content\n"
        );
        assert_eq!(
            fs::read_to_string(t.dir.join("target.txt")).expect("tracked target survives"),
            "secret target content\n"
        );

        let err = t
            .repo
            .discard_files(&[], &paths(&["linkdir/precious.txt"]))
            .expect_err("symlinked parent must be rejected");
        assert_eq!(err.kind, GitErrorKind::InvalidPath);
        assert_eq!(
            fs::read_to_string(escape_dir.join("precious.txt")).expect("precious survives"),
            "precious\n"
        );

        let _ = fs::remove_file(&outside);
        let _ = fs::remove_dir_all(&escape_dir);
    }

    #[test]
    fn discard_files_handles_odd_filenames_literally() {
        #[cfg(unix)]
        let odd = vec![
            "with space.txt",
            "a*b.txt",
            "q?.txt",
            "app/users/[id]/page.tsx",
            "-dash.txt",
        ];
        #[cfg(not(unix))]
        let odd = vec!["with space.txt", "app/users/[id]/page.tsx", "-dash.txt"];

        let t = TestRepo::new();
        for &path in &odd {
            t.write(path, b"base\n");
        }
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        let untracked: Vec<String> = odd
            .iter()
            .map(|path| {
                let name = format!("new {path}");
                t.write(&name, b"untracked\n");
                name
            })
            .collect();
        for &path in &odd {
            t.write(path, b"changed\n");
        }

        t.repo
            .discard_files(&paths(&odd), &untracked)
            .expect("literal pathspec discard");

        for &path in &odd {
            assert_eq!(
                fs::read_to_string(t.dir.join(path)).unwrap_or_else(|err| panic!("{path}: {err}")),
                "base\n",
                "tracked path {path:?}"
            );
        }
        for path in &untracked {
            assert!(!t.dir.join(path).exists(), "untracked path {path:?} survives");
        }
        let status = t.repo.worktree_status().expect("status");
        assert!(status.staged.is_empty());
        assert!(status.unstaged.is_empty());
        assert!(status.untracked.is_empty());
    }

    #[test]
    fn discard_files_rejects_traversal_absolute_git_and_tracked_paths() {
        let t = TestRepo::new();
        t.write("tracked.txt", b"keep\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        let outside = std::env::temp_dir().join(scratch_name("outside"));
        fs::write(&outside, b"do not delete\n").expect("outside file");
        let outside_path = outside.to_string_lossy().into_owned();

        for bad in [
            outside_path.as_str(),
            "../escape.txt",
            "dir/../tracked.txt",
            ".git/config",
            "nested/.git/config",
        ] {
            let err = t
                .repo
                .discard_files(&[], &paths(&[bad]))
                .err()
                .unwrap_or_else(|| panic!("path {bad:?} must be rejected"));
            assert_eq!(err.kind, GitErrorKind::InvalidPath, "path {bad:?}");
        }

        // A tracked file listed as untracked is refused rather than removed.
        let err = t
            .repo
            .discard_files(&[], &paths(&["tracked.txt"]))
            .expect_err("tracked path must not be deleted as untracked");
        assert_eq!(err.kind, GitErrorKind::InvalidPath);
        // Traversal is rejected for the tracked list as well.
        let err = t
            .repo
            .discard_files(&paths(&["../tracked.txt"]), &[])
            .expect_err("traversal in tracked list");
        assert_eq!(err.kind, GitErrorKind::InvalidPath);

        assert_eq!(
            fs::read_to_string(&outside).expect("outside file survives"),
            "do not delete\n"
        );
        assert_eq!(
            fs::read_to_string(t.dir.join("tracked.txt")).expect("tracked file survives"),
            "keep\n"
        );
        let _ = fs::remove_file(&outside);
    }

    /// A patch in the same shape the UI's patchBuilder emits (context included,
    /// no `index` line needed by `git apply`).
    fn one_change_patch() -> &'static str {
        concat!(
            "diff --git a/file.txt b/file.txt\n",
            "--- a/file.txt\n",
            "+++ b/file.txt\n",
            "@@ -1,3 +1,3 @@\n",
            " a\n",
            "-b\n",
            "+B\n",
            " c\n",
        )
    }

    #[test]
    fn apply_patch_stages_unstages_and_discards_a_hunk() {
        let t = TestRepo::new();
        t.write("file.txt", b"a\nb\nc\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        t.write("file.txt", b"a\nB\nc\n");
        // Stage: patch from the unstaged diff goes to the index.
        t.repo
            .apply_patch(one_change_patch(), PatchTarget::Index, false)
            .expect("stage hunk");
        let status = t.repo.worktree_status().expect("status after stage");
        assert_eq!(status.staged.len(), 1);
        assert_eq!(status.staged[0].path, "file.txt");
        assert!(status.unstaged.is_empty());

        // Unstage: the same patch applied in reverse removes it from the index.
        t.repo
            .apply_patch(one_change_patch(), PatchTarget::Index, true)
            .expect("unstage hunk");
        let status = t.repo.worktree_status().expect("status after unstage");
        assert!(status.staged.is_empty());
        assert_eq!(status.unstaged.len(), 1);

        // Discard: reverse-apply to the work tree, leaving the index intact.
        t.repo
            .apply_patch(one_change_patch(), PatchTarget::Worktree, true)
            .expect("discard hunk");
        assert_eq!(
            fs::read_to_string(t.dir.join("file.txt")).expect("restored file"),
            "a\nb\nc\n"
        );
        let status = t.repo.worktree_status().expect("status after discard");
        assert!(status.staged.is_empty());
        assert!(status.unstaged.is_empty());
    }

    #[test]
    fn apply_patch_supports_partial_hunks_and_no_newline_markers() {
        let t = TestRepo::new();
        t.write("file.txt", b"a\nb\nc\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        // Only the first of two changes: the unselected deletion becomes a
        // context line so the resulting index keeps `b` (not `B`).
        t.write("file.txt", b"A\nB\nc\n");
        let partial = concat!(
            "diff --git a/file.txt b/file.txt\n",
            "--- a/file.txt\n",
            "+++ b/file.txt\n",
            "@@ -1,3 +1,3 @@\n",
            "-a\n",
            "+A\n",
            " b\n",
            " c\n",
        );
        t.repo
            .apply_patch(partial, PatchTarget::Index, false)
            .expect("stage selected line");
        let staged = t
            .repo
            .working_file_diff(true, "file.txt", None)
            .expect("staged diff")
            .expect("staged file");
        let staged_text: String = staged.hunks[0]
            .lines
            .iter()
            .map(|line| {
                let marker = match line.origin {
                    LineOrigin::Context => ' ',
                    LineOrigin::Deletion => '-',
                    LineOrigin::Addition => '+',
                };
                format!("{marker}{}", line.content)
            })
            .collect();
        assert!(staged_text.contains("+A"), "{staged_text}");
        assert!(!staged_text.contains("+B"), "{staged_text}");

        // A file without a trailing newline needs the marker on both sides.
        let u = TestRepo::new();
        u.write("tail.txt", b"one");
        u.git(&["add", "-A"]);
        u.git(&["commit", "-q", "-m", "base"]);
        u.write("tail.txt", b"two");
        let no_newline = concat!(
            "diff --git a/tail.txt b/tail.txt\n",
            "--- a/tail.txt\n",
            "+++ b/tail.txt\n",
            "@@ -1 +1 @@\n",
            "-one\n",
            "\\ No newline at end of file\n",
            "+two\n",
            "\\ No newline at end of file\n",
        );
        u.repo
            .apply_patch(no_newline, PatchTarget::Index, false)
            .expect("stage no-newline hunk");
        let staged = u
            .repo
            .working_file_diff(true, "tail.txt", None)
            .expect("staged diff")
            .expect("staged file");
        assert!(staged.hunks[0]
            .lines
            .iter()
            .any(|line| line.content == "two" && line.no_newline));
    }

    #[test]
    fn apply_patch_reports_stale_patches_as_structured_errors() {
        let t = TestRepo::new();
        t.write("file.txt", b"a\nb\nc\n");
        t.git(&["add", "-A"]);
        t.git(&["commit", "-q", "-m", "base"]);

        // The work tree no longer matches the patch's preimage.
        let err = t
            .repo
            .apply_patch(one_change_patch(), PatchTarget::Worktree, true)
            .expect_err("stale patch must fail");
        assert_eq!(err.kind, GitErrorKind::GitCommand);
        assert!(
            err.details
                .as_deref()
                .is_some_and(|details| details.contains("git apply") && details.contains("patch failed")),
            "details should carry git's stderr: {:?}",
            err.details
        );
        assert_eq!(
            fs::read_to_string(t.dir.join("file.txt")).expect("file unchanged"),
            "a\nb\nc\n"
        );
    }

    // --- GIT-97: Add to .gitignore ---------------------------------------

    #[test]
    fn add_to_gitignore_creates_file_with_trailing_newline() {
        let t = TestRepo::new();
        // Surrounding whitespace is trimmed; the rule itself is preserved.
        let result = add_to_gitignore(&t.dir, "  *.log  ").expect("add rule");
        assert_eq!(
            result,
            AddGitignoreResult {
                added: true,
                already_present: false,
                pattern: "*.log".to_string(),
            }
        );
        assert_eq!(
            fs::read_to_string(t.dir.join(".gitignore")).expect("gitignore"),
            "*.log\n"
        );
    }

    #[test]
    fn add_to_gitignore_appends_cleanly_without_trailing_newline() {
        let t = TestRepo::new();
        t.write(".gitignore", b"node_modules/");
        let result = add_to_gitignore(&t.dir, "dist/").expect("append rule");
        assert!(result.added && !result.already_present);
        assert_eq!(
            fs::read_to_string(t.dir.join(".gitignore")).expect("gitignore"),
            "node_modules/\ndist/\n"
        );
    }

    #[test]
    fn add_to_gitignore_normalizes_backslashes_and_preserves_crlf() {
        let t = TestRepo::new();
        t.write(".gitignore", b"node_modules/\r\n");
        let result = add_to_gitignore(&t.dir, "logs\\*.log").expect("append rule");
        assert_eq!(result.pattern, "logs/*.log");
        assert_eq!(
            fs::read_to_string(t.dir.join(".gitignore")).expect("gitignore"),
            "node_modules/\r\nlogs/*.log\r\n"
        );
    }

    #[test]
    fn add_to_gitignore_dedups_existing_pattern_ignoring_trailing_whitespace() {
        let t = TestRepo::new();
        t.write(".gitignore", b"*.log   \nnode_modules/\n");
        let result = add_to_gitignore(&t.dir, "*.log").expect("dedup");
        assert_eq!(
            result,
            AddGitignoreResult {
                added: false,
                already_present: true,
                pattern: "*.log".to_string(),
            }
        );
        assert_eq!(
            fs::read_to_string(t.dir.join(".gitignore")).expect("gitignore unchanged"),
            "*.log   \nnode_modules/\n"
        );
    }

    #[test]
    fn add_to_gitignore_rejects_multiline_nul_and_empty_patterns() {
        let t = TestRepo::new();
        for bad in ["*.log\nsecret", "*.log\rsecret", "*.log\0secret", "   "] {
            let err = add_to_gitignore(&t.dir, bad).expect_err("pattern must be rejected");
            assert_eq!(err.kind, GitErrorKind::InvalidPath, "pattern {bad:?}");
        }
        assert!(!t.dir.join(".gitignore").exists(), "no file created");
    }

    #[cfg(unix)]
    #[test]
    fn add_to_gitignore_rejects_symlink_escape() {
        use std::os::unix::fs::symlink;

        let t = TestRepo::new();
        let outside = std::env::temp_dir().join(scratch_name("gitignore-outside"));
        fs::write(&outside, b"outside secret\n").expect("outside file");
        symlink(&outside, t.dir.join(".gitignore")).expect("symlink");

        let err = add_to_gitignore(&t.dir, "*.log").expect_err("symlink escape must be rejected");
        assert_eq!(err.kind, GitErrorKind::InvalidPath);
        assert_eq!(
            fs::read_to_string(&outside).expect("outside target intact"),
            "outside secret\n"
        );
        let _ = fs::remove_file(&outside);
    }

    #[cfg(unix)]
    #[test]
    fn add_to_gitignore_rejects_dangling_symlink_outside_repo() {
        use std::os::unix::fs::symlink;

        let t = TestRepo::new();
        // The link points outside the work tree and its target does not exist,
        // so canonicalize fails with NotFound. The caller used to treat that as
        // "no .gitignore yet" and replace the symlink itself.
        let outside = std::env::temp_dir().join(scratch_name("gitignore-dangling"));
        assert!(!outside.exists());
        symlink(&outside, t.dir.join(".gitignore")).expect("dangling symlink");

        let err = add_to_gitignore(&t.dir, "*.log")
            .expect_err("dangling symlink escape must be rejected");
        assert_eq!(err.kind, GitErrorKind::InvalidPath);
        // Neither the symlink nor its intended target may have been created.
        assert!(
            fs::symlink_metadata(t.dir.join(".gitignore"))
                .map(|meta| meta.file_type().is_symlink())
                .unwrap_or(false),
            "the symlink must be left in place"
        );
        assert!(!outside.exists(), "no file created outside the repo");
    }
}
