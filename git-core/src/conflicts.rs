//! In-app three-way conflict inspection and resolution (GIT-83).
//!
//! A conflicted path is always addressed by a validated, repo-relative path.
//! Every git invocation goes through [`crate::util::run_git`] (or its
//! non-throwing sibling for optional blob/state lookups), so argv arrays, the C
//! message locale and `GIT_TERMINAL_PROMPT=0` are shared with the rest of the
//! crate — no shell is ever involved.

use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::error::{GitError, GitErrorKind, Result};
use crate::util::{run_git, run_git_checked};
use crate::GitRepo;

/// Working-tree files larger than this are never read into the UI inline.
pub const MAX_WORKING_TREE_BYTES: usize = 2 * 1024 * 1024;

/// Wire values are snake_case (`add_add`, `modify_delete`, ...) as documented
/// in `docs/CONTRACT.md`.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ConflictKind {
    Content,
    AddAdd,
    ModifyDelete,
    DeleteModify,
    Binary,
}

/// One conflicted file, with each side decoded as text where possible.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConflictFileContent {
    pub path: String,
    pub conflict_kind: ConflictKind,
    pub is_binary: bool,
    /// Stage 1 (common ancestor); absent for add/add conflicts.
    pub base: Option<String>,
    /// Stage 2 (our side); absent when we deleted the file.
    pub ours: Option<String>,
    /// Stage 3 (their side); absent when they deleted the file.
    pub theirs: Option<String>,
    /// Whether each index stage exists, independent of whether its text can be
    /// decoded. A binary or oversized side has `None` text but is still present,
    /// so "Keep Ours" / "Keep Theirs" must use these flags, not the text fields.
    pub has_base: bool,
    pub has_ours: bool,
    pub has_theirs: bool,
    /// Current work-tree bytes with conflict markers, when safely readable.
    pub working_tree: Option<String>,
    pub ours_label: String,
    pub theirs_label: String,
    /// True when the work-tree file exceeded [`MAX_WORKING_TREE_BYTES`].
    pub truncated: bool,
}

/// Internally tagged resolution: `{ "mode": "content", "content": "..." }`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum ConflictResolution {
    Ours,
    Theirs,
    Content { content: String },
    Delete,
}

/// Free-function form of the command, taking an explicit repository path.
pub fn get_conflict_file(repo_path: &Path, file_path: &str) -> Result<ConflictFileContent> {
    GitRepo::open(repo_path)?.get_conflict_file(file_path)
}

/// Free-function form of the command, taking an explicit repository path.
pub fn resolve_conflict_file(
    repo_path: &Path,
    file_path: &str,
    resolution: ConflictResolution,
) -> Result<()> {
    GitRepo::open(repo_path)?.resolve_conflict_file(file_path, resolution)
}

#[derive(Debug, Clone, Copy)]
struct Stage {
    number: u8,
}

/// Reject absolute paths, `..`, NUL, leading dashes, `.git` components and
/// symlinked parent directories; then canonicalize the deepest existing part
/// and require it to stay inside the repository root. The final component may
/// itself be missing (modify/delete) or a symlink (which canonicalization
/// resolves and rejects when it points outside).
fn safe_conflict_path(root: &Path, path: &str) -> Result<(PathBuf, String)> {
    let invalid = |message: String| GitError::new(GitErrorKind::InvalidPath, message);
    if path.is_empty() {
        return Err(invalid("Refusing to resolve an empty path.".to_string()));
    }
    if path.as_bytes().contains(&0) {
        return Err(invalid("Refusing a path containing a NUL byte.".to_string()));
    }
    if path.starts_with('-') {
        return Err(invalid(format!(
            "Refusing to resolve path '{path}': it starts with '-'."
        )));
    }
    let raw = Path::new(path);
    if raw.is_absolute() {
        return Err(invalid(format!(
            "Refusing to resolve absolute path '{path}'."
        )));
    }

    let mut relative = PathBuf::new();
    let mut display_parts: Vec<String> = Vec::new();
    for component in raw.components() {
        match component {
            Component::CurDir => {}
            Component::Normal(part) => {
                if part.eq_ignore_ascii_case(".git") {
                    return Err(invalid(format!(
                        "Refusing to resolve a path inside '.git': '{path}'."
                    )));
                }
                relative.push(part);
                display_parts.push(part.to_string_lossy().into_owned());
            }
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(invalid(format!(
                    "Refusing to resolve a path outside the repository: '{path}'."
                )));
            }
        }
    }
    if relative.as_os_str().is_empty() {
        return Err(invalid("Refusing to resolve an empty path.".to_string()));
    }

    // Git's porcelain output always uses '/', on every platform.
    let display = display_parts.join("/");
    // `./-name` normalizes to `-name`, which git would otherwise read as an
    // option even though the raw input did not start with a dash.
    if display.starts_with('-') {
        return Err(invalid(format!(
            "Refusing to resolve path '{path}': it starts with '-'."
        )));
    }

    // Never follow a symlinked directory on the way to the file.
    let mut walk = root.to_path_buf();
    let parts: Vec<_> = relative.components().collect();
    for part in &parts[..parts.len() - 1] {
        walk.push(part);
        if let Ok(meta) = fs::symlink_metadata(&walk) {
            if meta.file_type().is_symlink() {
                return Err(invalid(format!(
                    "Refusing to resolve '{path}': it passes through a symlink."
                )));
            }
        }
    }

    let canonical_root = fs::canonicalize(root).map_err(GitError::io)?;
    let full = root.join(&relative);
    let mut existing = full.as_path();
    while !existing.exists() {
        match existing.parent() {
            Some(parent) => existing = parent,
            None => break,
        }
    }
    let resolved = fs::canonicalize(existing).map_err(GitError::io)?;
    if !resolved.starts_with(&canonical_root) {
        return Err(invalid(format!(
            "Refusing to resolve '{path}': it resolves outside the repository."
        )));
    }

    Ok((full, display))
}

/// Parse `git ls-files --unmerged -z` records into their index stages.
fn unmerged_stages(root: &Path, display: &str) -> Result<Vec<Stage>> {
    let output = run_git(
        root,
        [
            "--literal-pathspecs",
            "ls-files",
            "--unmerged",
            "-z",
            "--",
            display,
        ],
    )?;
    let mut stages = Vec::new();
    for record in output.stdout.split(|byte| *byte == 0) {
        if record.is_empty() {
            continue;
        }
        let text = String::from_utf8_lossy(record);
        let Some((meta, record_path)) = text.split_once('\t') else {
            continue;
        };
        // A directory pathspec matches every conflicted file below it, but
        // resolving a directory must never stand in for resolving one file.
        if record_path != display {
            continue;
        }
        let mut fields = meta.split_whitespace();
        // `<mode> <oid> <stage>` — the oid is not needed for side selection.
        let number = fields
            .next()
            .and_then(|_| fields.next())
            .and_then(|_| fields.next())
            .and_then(|stage| stage.parse::<u8>().ok())
            .unwrap_or(0);
        if (1..=3).contains(&number) {
            stages.push(Stage { number });
        }
    }
    Ok(stages)
}

/// Best-effort optional git lookup, used for stage blobs and state files.
fn git_bytes_checked(root: &Path, args: &[&str]) -> Option<Vec<u8>> {
    run_git_checked(root, args)
        .ok()
        .filter(|out| out.status.success())
        .map(|out| out.stdout)
}

fn git_text_checked(root: &Path, args: &[&str]) -> Option<String> {
    git_bytes_checked(root, args)
        .map(|bytes| String::from_utf8_lossy(&bytes).trim().to_string())
        .filter(|text| !text.is_empty())
}

/// Read one stage blob, checking its size first so an oversized blob is never
/// materialized (or serialized to the webview) at all. Returns `(bytes, truncated)`.
fn stage_blob(root: &Path, stage: u8, display: &str) -> (Option<Vec<u8>>, bool) {
    let spec = format!(":{stage}:{display}");
    let oversized = git_text_checked(root, &["cat-file", "-s", &spec])
        .and_then(|size| size.parse::<usize>().ok())
        .map_or(false, |size| size > MAX_WORKING_TREE_BYTES);
    if oversized {
        return (None, true);
    }
    (git_bytes_checked(root, &["cat-file", "-p", &spec]), false)
}

/// Git's own binary heuristic: a NUL in the first 8 KiB.
fn looks_binary(bytes: &[u8]) -> bool {
    let head = &bytes[..bytes.len().min(8000)];
    head.contains(&0)
}

/// Decode one side; binary blobs are reported via `is_binary`, not as text.
fn decode_side(bytes: Option<Vec<u8>>) -> (Option<String>, bool) {
    match bytes {
        None => (None, false),
        Some(bytes) if looks_binary(&bytes) => (None, true),
        Some(bytes) => (Some(String::from_utf8_lossy(&bytes).into_owned()), false),
    }
}

struct WorkingTree {
    text: Option<String>,
    binary: bool,
    crlf: bool,
    truncated: bool,
}

/// Read at most `MAX_WORKING_TREE_BYTES + 1` bytes so an oversized file is
/// detected without ever allocating an unbounded buffer.
fn read_working_tree(full: &Path) -> Result<WorkingTree> {
    let mut file = match File::open(full) {
        Ok(file) => file,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            return Ok(WorkingTree {
                text: None,
                binary: false,
                crlf: false,
                truncated: false,
            })
        }
        Err(err) => return Err(GitError::io(err)),
    };
    let mut bytes = Vec::new();
    std::io::Read::by_ref(&mut file)
        .take(MAX_WORKING_TREE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(GitError::io)?;
    let truncated = bytes.len() > MAX_WORKING_TREE_BYTES;
    if truncated {
        bytes.truncate(MAX_WORKING_TREE_BYTES);
    }
    let crlf = bytes.windows(2).any(|window| window == b"\r\n");
    let binary = looks_binary(&bytes);
    let text = if binary || truncated {
        None
    } else {
        Some(String::from_utf8_lossy(&bytes).into_owned())
    };
    Ok(WorkingTree {
        text,
        binary,
        crlf,
        truncated,
    })
}

/// Convert any line-ending style to the one the file was already using.
fn normalized_eol(content: &str, crlf: bool) -> String {
    let unified = content.replace("\r\n", "\n").replace('\r', "\n");
    if crlf {
        unified.replace('\n', "\r\n")
    } else {
        unified
    }
}

/// "HEAD" (or a branch/hash) for our side and the incoming branch/hash for
/// theirs. All lookups are best-effort; a missing reflog never fails the load.
fn conflict_labels(root: &Path) -> (String, String) {
    let ours = git_text_checked(root, &["symbolic-ref", "--quiet", "--short", "HEAD"])
        .or_else(|| git_text_checked(root, &["rev-parse", "--short", "HEAD"]))
        .unwrap_or_else(|| "HEAD".to_string());
    let theirs = merge_source_label(root)
        .or_else(|| git_text_checked(root, &["rev-parse", "--short", "MERGE_HEAD"]))
        .or_else(|| git_text_checked(root, &["rev-parse", "--short", "REBASE_HEAD"]))
        .or_else(|| git_text_checked(root, &["rev-parse", "--short", "CHERRY_PICK_HEAD"]))
        .or_else(|| git_text_checked(root, &["rev-parse", "--short", "REVERT_HEAD"]))
        .unwrap_or_else(|| "incoming change".to_string());
    (ours, theirs)
}

fn merge_source_label(root: &Path) -> Option<String> {
    let git_dir = git_text_checked(root, &["rev-parse", "--git-dir"])?;
    let git_dir = Path::new(&git_dir);
    let git_dir = if git_dir.is_absolute() {
        git_dir.to_path_buf()
    } else {
        root.join(git_dir)
    };
    let message = fs::read_to_string(git_dir.join("MERGE_MSG")).ok()?;
    for line in message.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        for prefix in ["Merge remote-tracking branch '", "Merge branch '"] {
            if let Some(rest) = line.strip_prefix(prefix) {
                if let Some(end) = rest.find('\'') {
                    return Some(rest[..end].to_string());
                }
            }
        }
        break;
    }
    None
}

fn stage_path(root: &Path, display: &str) -> Result<()> {
    run_git(root, ["--literal-pathspecs", "add", "--", display])?;
    Ok(())
}

fn remove_path(root: &Path, display: &str) -> Result<()> {
    // `-f` also removes an unmerged entry whose work-tree file was deleted.
    run_git(root, ["--literal-pathspecs", "rm", "-f", "--", display])?;
    Ok(())
}

/// Write to a sibling temp file and rename it over the target, so a crash can
/// never leave a half-written conflict resolution on disk.
fn atomic_write(path: &Path, bytes: &[u8]) -> Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(GitError::io)?;
    }
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let mut temp = path.with_file_name(format!("{name}.git-resolver-{nanos}.tmp"));
    let mut counter = 0u32;
    while temp.exists() {
        counter += 1;
        temp = path.with_file_name(format!("{name}.git-resolver-{nanos}-{counter}.tmp"));
    }
    // Preserve the original file's mode (notably the Unix executable bit) so
    // resolving a conflict cannot silently turn a script into a plain file.
    let permissions = fs::metadata(path).ok().map(|meta| meta.permissions());
    let result = (|| -> Result<()> {
        let mut file = File::create(&temp).map_err(GitError::io)?;
        file.write_all(bytes).map_err(GitError::io)?;
        file.sync_all().map_err(GitError::io)?;
        if let Some(permissions) = permissions {
            fs::set_permissions(&temp, permissions).map_err(GitError::io)?;
        }
        fs::rename(&temp, path).map_err(GitError::io)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    result
}

impl GitRepo {
    /// Read one conflicted file from the index stages and the working tree.
    pub fn get_conflict_file(&self, file_path: &str) -> Result<ConflictFileContent> {
        let root = fs::canonicalize(self.root()).map_err(GitError::io)?;
        let (full, display) = safe_conflict_path(&root, file_path)?;
        let stages = unmerged_stages(&root, &display)?;
        if stages.is_empty() {
            return Err(GitError::new(
                GitErrorKind::Unmerged,
                format!("'{file_path}' is not a conflicted file."),
            ));
        }
        let has = |number: u8| stages.iter().any(|stage| stage.number == number);
        let (base_bytes, base_truncated) = if has(1) {
            stage_blob(&root, 1, &display)
        } else {
            (None, false)
        };
        let (ours_bytes, ours_truncated) = if has(2) {
            stage_blob(&root, 2, &display)
        } else {
            (None, false)
        };
        let (theirs_bytes, theirs_truncated) = if has(3) {
            stage_blob(&root, 3, &display)
        } else {
            (None, false)
        };
        let base = decode_side(base_bytes);
        let ours = decode_side(ours_bytes);
        let theirs = decode_side(theirs_bytes);
        let working = read_working_tree(&full)?;
        let (ours_label, theirs_label) = conflict_labels(&root);
        let is_binary = base.1 || ours.1 || theirs.1 || working.binary;
        let stage_truncated = base_truncated || ours_truncated || theirs_truncated;
        let conflict_kind = if is_binary {
            ConflictKind::Binary
        } else if has(2) && has(3) {
            if has(1) {
                ConflictKind::Content
            } else {
                ConflictKind::AddAdd
            }
        } else if has(2) {
            // Stage 3 absent: they deleted the file.
            ConflictKind::ModifyDelete
        } else if has(3) {
            // Stage 2 absent: we deleted the file.
            ConflictKind::DeleteModify
        } else {
            ConflictKind::Content
        };
        Ok(ConflictFileContent {
            path: display,
            conflict_kind,
            is_binary,
            base: base.0,
            ours: ours.0,
            theirs: theirs.0,
            has_base: has(1),
            has_ours: has(2),
            has_theirs: has(3),
            working_tree: working.text,
            ours_label,
            theirs_label,
            truncated: working.truncated || stage_truncated,
        })
    }

    /// Resolve one conflicted path. Only paths with unmerged index entries are
    /// accepted, so `Content` can never be used to overwrite an arbitrary file.
    pub fn resolve_conflict_file(
        &self,
        file_path: &str,
        resolution: ConflictResolution,
    ) -> Result<()> {
        let root = fs::canonicalize(self.root()).map_err(GitError::io)?;
        let (full, display) = safe_conflict_path(&root, file_path)?;
        let stages = unmerged_stages(&root, &display)?;
        if stages.is_empty() {
            return Err(GitError::new(
                GitErrorKind::Unmerged,
                format!("'{file_path}' is not a conflicted file."),
            ));
        }
        let has = |number: u8| stages.iter().any(|stage| stage.number == number);
        match resolution {
            ConflictResolution::Ours => {
                if has(2) {
                    run_git(
                        &root,
                        [
                            "--literal-pathspecs",
                            "checkout",
                            "--ours",
                            "--",
                            display.as_str(),
                        ],
                    )?;
                    stage_path(&root, &display)?;
                } else {
                    remove_path(&root, &display)?;
                }
            }
            ConflictResolution::Theirs => {
                if has(3) {
                    run_git(
                        &root,
                        [
                            "--literal-pathspecs",
                            "checkout",
                            "--theirs",
                            "--",
                            display.as_str(),
                        ],
                    )?;
                    stage_path(&root, &display)?;
                } else {
                    remove_path(&root, &display)?;
                }
            }
            ConflictResolution::Content { content } => {
                let crlf = if read_working_tree(&full)
                    .map(|working| working.crlf)
                    .unwrap_or(false)
                {
                    true
                } else if has(2) {
                    let (bytes, truncated) = stage_blob(&root, 2, &display);
                    !truncated
                        && bytes
                            .map(|bytes| bytes.windows(2).any(|w| w == b"\r\n"))
                            .unwrap_or(false)
                } else {
                    false
                };
                atomic_write(&full, normalized_eol(&content, crlf).as_bytes())?;
                stage_path(&root, &display)?;
            }
            ConflictResolution::Delete => remove_path(&root, &display)?,
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn binary_detection_uses_the_git_nul_heuristic() {
        assert!(looks_binary(b"png\x00bytes"));
        let nul_beyond_window = format!("{}\x00", "x".repeat(8000));
        assert!(!looks_binary(nul_beyond_window.as_bytes()));
        assert!(!looks_binary("plain utf8 ✓\n".as_bytes()));
    }

    #[test]
    fn normalized_eol_preserves_the_files_existing_style() {
        assert_eq!(normalized_eol("a\r\nb\n", false), "a\nb\n");
        assert_eq!(normalized_eol("a\r\nb\n", true), "a\r\nb\r\n");
        assert_eq!(normalized_eol("a\rb", true), "a\r\nb");
        // No trailing newline is added: "no newline at end of file" survives.
        assert_eq!(normalized_eol("last line", false), "last line");
    }

    #[test]
    fn resolution_wire_shape_is_internally_tagged() {
        let ours: ConflictResolution = serde_json::from_str(r#"{"mode":"ours"}"#).unwrap();
        assert_eq!(ours, ConflictResolution::Ours);
        let theirs: ConflictResolution = serde_json::from_str(r#"{"mode":"theirs"}"#).unwrap();
        assert_eq!(theirs, ConflictResolution::Theirs);
        let delete: ConflictResolution = serde_json::from_str(r#"{"mode":"delete"}"#).unwrap();
        assert_eq!(delete, ConflictResolution::Delete);
        let content: ConflictResolution =
            serde_json::from_str(r#"{"mode":"content","content":"fixed\n"}"#).unwrap();
        assert_eq!(content, ConflictResolution::Content { content: "fixed\n".into() });
        assert_eq!(
            serde_json::to_value(ConflictResolution::Content { content: "x".into() }).unwrap(),
            serde_json::json!({ "mode": "content", "content": "x" })
        );
    }

    #[test]
    fn conflict_kind_wire_values_are_snake_case() {
        assert_eq!(
            serde_json::to_value(ConflictKind::AddAdd).unwrap(),
            serde_json::json!("add_add")
        );
        assert_eq!(
            serde_json::to_value(ConflictKind::ModifyDelete).unwrap(),
            serde_json::json!("modify_delete")
        );
        assert_eq!(
            serde_json::to_value(ConflictKind::DeleteModify).unwrap(),
            serde_json::json!("delete_modify")
        );
        assert_eq!(
            serde_json::to_value(ConflictKind::Binary).unwrap(),
            serde_json::json!("binary")
        );
    }
}
