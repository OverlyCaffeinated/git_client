//! Git submodule status and update actions (GIT-95).
//!
//! The common case is a repository with no submodules at all. `.gitmodules` is
//! a tiny, always-present-on-disk marker for those repositories, so
//! [`list_submodules`] returns an empty vector *before spawning any git
//! process*. Only repositories that actually declare submodules pay for a
//! `git submodule status --recursive` call (plus `git config --file` reads
//! used to map paths to submodule names and recover each declared URL).
//!
//! `git submodule status` prints one line per submodule:
//!
//! ```text
//! [ -+U]<sha1> <path> [(<describe>)]
//! ```
//!
//! The leading byte is the status: a space means the checked-out commit matches
//! the superproject index, `-` is an uninitialized submodule, `+` means its
//! HEAD moved, and `U` marks a merge conflict. The optional parenthesised
//! suffix is Git's `describe` output (`v1.2-3-gabc1234`, a branch name, ...).
//!
//! All git invocations go through [`crate::util`], which supplies `-C <repo>`,
//! null stdin, the C locale and `GIT_TERMINAL_PROMPT=0`. No shell is involved.

use std::collections::HashMap;
use std::fs;
use std::path::{Component, Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{GitError, GitErrorKind, Result};
use crate::util::{run_git, run_git_checked, run_git_text};

/// One entry from `git submodule status --recursive` (GIT-95).
///
/// Mirrored field-for-field in `ui/src/types.ts`; both hosts receive it from
/// the `list_submodules` command.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SubmoduleInfo {
    /// Repository-relative POSIX path, as Git prints it in `status`.
    pub path: String,
    /// Resolved absolute path so the UI can open it in a new tab.
    pub abs_path: String,
    /// Full pinned commit OID recorded by the superproject.
    pub oid: String,
    /// Short (seven-character) form of `oid` for compact display.
    pub short_oid: String,
    /// Git's `describe` suffix when present.
    pub describe: Option<String>,
    /// `clean`, `uninitialized`, `modified` or `conflicted`.
    pub status: String,
    /// URL from `.gitmodules`, when the submodule declares one.
    pub url: Option<String>,
}

/// List every submodule declared by the repository.
///
/// Fast path: when `<repo_path>/.gitmodules` is absent, return an empty list
/// with **zero** git spawns — normal repositories pay nothing for this feature.
pub fn list_submodules(repo_path: &Path) -> Result<Vec<SubmoduleInfo>> {
    if !repo_path.join(".gitmodules").is_file() {
        return Ok(Vec::new());
    }

    // run_git_text uses the shared command builder, which already sets
    // GIT_TERMINAL_PROMPT=0 so an auth-requiring submodule fails fast.
    let raw = run_git_text(
        repo_path,
        ["submodule", "status", "--recursive"],
    )?;

    // Git's status output carries the path, not the .gitmodules subsection
    // name, so read the `path` keys once to build path -> name. URLs are then
    // read with `git config --file .gitmodules --get submodule.<name>.url`.
    let names_by_path = gitmodules_values(repo_path, "path");

    Ok(raw
        .lines()
        .filter_map(|line| parse_status_line(line, repo_path, &names_by_path))
        .collect())
}

/// Update submodules with `git submodule update [--init] [--recursive]`.
///
/// When `submodule_path` is supplied it must be a safe repo-relative path that
/// actually appears in `.gitmodules`; it is passed after `--` so it can never
/// be interpreted as an option. The returned string is git's stdout.
pub fn update_submodules(
    repo_path: &Path,
    submodule_path: Option<String>,
    init: bool,
    recursive: bool,
) -> Result<String> {
    let mut args: Vec<String> = vec!["submodule".into(), "update".into()];
    if init {
        args.push("--init".into());
    }
    if recursive {
        args.push("--recursive".into());
    }

    if let Some(path) = submodule_path {
        validate_submodule_path(&path)?;

        // A path that is not declared in .gitmodules is rejected before any git
        // process runs. This also stops an attacker from using a valid-looking
        // path to reach an unrelated directory inside the work tree.
        if !gitmodules_values(repo_path, "path").contains_key(&path) {
            return Err(GitError::new(
                GitErrorKind::InvalidPath,
                "This path is not a submodule of the current repository.",
            ));
        }

        args.push("--".into());
        args.push(path);
    }

    // run_git uses the shared command builder: no shell, -C <repo> and
    // GIT_TERMINAL_PROMPT=0 are always present.
    let output = run_git(repo_path, &args)?;
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

/// Read `submodule.<name>.url` for one declared submodule.
///
/// Kept as a dedicated helper so the exact, fixed argv is easy to audit. A
/// missing key (or a failed command) simply yields `None` — a submodule without
/// a URL is still perfectly displayable.
fn read_submodule_url(repo_path: &Path, name: &str) -> Option<String> {
    let key = format!("submodule.{name}.url");
    let outcome = run_git_checked(
        repo_path,
        ["config", "--file", ".gitmodules", "--get", key.as_str()],
    )
    .ok()?;
    if !outcome.status.success() {
        return None;
    }
    let value = String::from_utf8_lossy(&outcome.stdout).trim().to_string();
    (!value.is_empty()).then_some(value)
}

/// Read all `submodule.<name>.<field>` values from `.gitmodules` as a
/// `value -> name` map (e.g. `vendor/lib -> vendor/lib` for the `path` field).
/// Git lowercases the variable name but preserves the subsection, so
/// stripping `submodule.` and `.<field>` recovers the original submodule name.
fn gitmodules_values(repo_path: &Path, field: &str) -> HashMap<String, String> {
    let pattern = format!(r"^submodule\..*\.{field}$");
    let mut values = HashMap::new();
    let raw = match run_git_text(
        repo_path,
        ["config", "--file", ".gitmodules", "--get-regexp", pattern.as_str()],
    ) {
        Ok(raw) => raw,
        // A .gitmodules file with no entries makes git exit 1; treat it as
        // "nothing declared" instead of failing the whole listing.
        Err(_) => return values,
    };
    let suffix = format!(".{field}");
    for line in raw.lines() {
        let Some((key, value)) = line.split_once(' ') else {
            continue;
        };
        let Some(name) = key
            .strip_prefix("submodule.")
            .and_then(|rest| rest.strip_suffix(&suffix))
        else {
            continue;
        };
        let value = value.trim();
        if !name.is_empty() && !value.is_empty() {
            values.insert(value.to_string(), name.to_string());
        }
    }
    values
}

/// Reject absolute paths, `..` traversal and option-looking components before
/// the value is placed after `--` in git's argv.
fn validate_submodule_path(path: &str) -> Result<()> {
    let candidate = Path::new(path);
    if path.trim().is_empty() || candidate.is_absolute() || path.starts_with('-') {
        return Err(GitError::new(
            GitErrorKind::InvalidPath,
            "Enter a repository-relative submodule path that does not start with a dash.",
        ));
    }
    for component in candidate.components() {
        match component {
            Component::Normal(part) => {
                if part.to_string_lossy().starts_with('-') {
                    return Err(GitError::new(
                        GitErrorKind::InvalidPath,
                        "Submodule paths cannot contain an option-like component.",
                    ));
                }
            }
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(GitError::new(
                    GitErrorKind::InvalidPath,
                    "Submodule paths cannot contain '..' or leave the repository.",
                ));
            }
            Component::CurDir => {}
        }
    }
    Ok(())
}

/// Parse one `git submodule status` line. Malformed lines are skipped so a
/// future Git format tweak cannot take down the whole sidebar.
fn parse_status_line(
    line: &str,
    repo_path: &Path,
    names_by_path: &HashMap<String, String>,
) -> Option<SubmoduleInfo> {
    let status = match line.chars().next()? {
        ' ' => "clean",
        '-' => "uninitialized",
        '+' => "modified",
        'U' => "conflicted",
        _ => return None,
    };
    let rest = line.get(1..)?.trim_start();
    let (oid, tail) = rest.split_once(char::is_whitespace)?;
    if oid.len() < 7 || !oid.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let (path, describe) = split_describe(tail.trim());
    if path.is_empty() {
        return None;
    }

    let url = names_by_path
        .get(&path)
        .and_then(|name| read_submodule_url(repo_path, name));

    Some(SubmoduleInfo {
        path: path.clone(),
        abs_path: absolute_path(repo_path, &path),
        oid: oid.to_string(),
        short_oid: oid.chars().take(7).collect(),
        describe,
        status: status.to_string(),
        url,
    })
}

/// Split Git's trailing ` (<describe>)` suffix from the submodule path. Paths
/// containing spaces stay intact because only the final parenthesised group is
/// considered.
fn split_describe(tail: &str) -> (String, Option<String>) {
    if tail.ends_with(')') {
        if let Some(index) = tail.rfind(" (") {
            let path = &tail[..index];
            let describe = &tail[index + 2..tail.len() - 1];
            if !path.is_empty() {
                return (
                    path.to_string(),
                    (!describe.is_empty()).then(|| describe.to_string()),
                );
            }
        }
    }
    (tail.to_string(), None)
}

/// Resolve a repo-relative submodule path to an absolute path the UI can open
/// in a new tab. Existing directories are canonicalized so `/var` vs
/// `/private/var` matches; missing (uninitialized) directories fall back to a
/// lexical normalization that still produces a stable absolute path.
fn absolute_path(repo_path: &Path, path: &str) -> String {
    let requested = Path::new(path);
    let joined = if requested.is_absolute() {
        requested.to_path_buf()
    } else {
        repo_path.join(requested)
    };
    let resolved = fs::canonicalize(&joined).unwrap_or_else(|_| normalize(&joined));
    resolved.to_string_lossy().into_owned()
}

/// Lexically resolve `.`/`..` without touching the filesystem.
fn normalize(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::path::PathBuf;
    use std::process::Command;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    static NEXT_DIR: AtomicUsize = AtomicUsize::new(0);

    fn temp_dir(name: &str) -> PathBuf {
        let seq = NEXT_DIR.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "gitcore-submodules-{name}-{}-{seq}",
            std::process::id()
        ));
        fs::create_dir_all(&path).expect("create temp dir");
        path
    }

    fn git(dir: &Path, args: &[&str]) {
        let output = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .expect("spawn git");
        assert!(
            output.status.success(),
            "git {args:?} failed: {}",
            String::from_utf8_lossy(&output.stderr)
        );
    }

    fn init_repo(dir: &Path) {
        fs::create_dir_all(dir).expect("create repo dir");
        git(dir, &["init", "-q"]);
        git(dir, &["config", "user.name", "Test User"]);
        git(dir, &["config", "user.email", "test@example.com"]);
    }

    fn commit_file(dir: &Path, name: &str, content: &str) {
        fs::write(dir.join(name), content).expect("write file");
        git(dir, &["add", name]);
        git(dir, &["commit", "-q", "-m", "test commit"]);
    }

    #[test]
    fn repo_without_gitmodules_returns_empty() {
        let root = temp_dir("empty");
        init_repo(&root);
        assert!(!root.join(".gitmodules").exists());

        // The fast path returns before any git subprocess is spawned.
        assert_eq!(list_submodules(&root).expect("list_submodules"), Vec::new());

        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn submodule_lifecycle_and_path_validation() {
        let base = temp_dir("lifecycle");
        let lib = base.join("lib.git");
        let super_repo = base.join("super");
        init_repo(&lib);
        commit_file(&lib, "lib.txt", "v1\n");
        init_repo(&super_repo);
        commit_file(&super_repo, "README.md", "super\n");

        // File-protocol clones are disabled by default; a repo-local config in
        // the superproject covers `git submodule add` and every later update.
        git(
            &super_repo,
            &["config", "protocol.file.allow", "always"],
        );
        let lib_url = lib.to_string_lossy().into_owned();
        git(
            &super_repo,
            &[
                "-c",
                "protocol.file.allow=always",
                "submodule",
                "add",
                &lib_url,
                "vendor/lib",
            ],
        );
        git(&super_repo, &["commit", "-q", "-m", "add submodule"]);

        // Uninitialized before `update --init`.
        git(&super_repo, &["submodule", "deinit", "-f", "--", "vendor/lib"]);
        let listed = list_submodules(&super_repo).expect("list uninitialized");
        assert_eq!(listed.len(), 1, "expected one submodule: {listed:?}");
        assert_eq!(listed[0].path, "vendor/lib");
        assert_eq!(listed[0].status, "uninitialized");
        assert_eq!(listed[0].url.as_deref(), Some(lib_url.as_str()));
        assert!(listed[0].abs_path.ends_with("vendor/lib"));
        assert_eq!(listed[0].oid.len(), 40);
        assert_eq!(listed[0].short_oid.len(), 7);

        // one-click Update (init + recursive) makes it clean.
        let output = update_submodules(
            &super_repo,
            Some("vendor/lib".to_string()),
            true,
            true,
        )
        .expect("update submodule");
        let _ = output;
        let listed = list_submodules(&super_repo).expect("list clean");
        assert_eq!(listed[0].status, "clean", "update should initialize: {listed:?}");

        // Advancing the submodule HEAD diverges from the superproject index.
        let checkout = super_repo.join("vendor/lib");
        commit_file(&checkout, "lib.txt", "v2\n");
        let listed = list_submodules(&super_repo).expect("list modified");
        assert_eq!(listed[0].status, "modified", "advanced HEAD: {listed:?}");

        // Hostile / unknown paths never reach git.
        for bad in ["../evil", "-x", " vendor/../lib", "not-a-submodule"] {
            assert!(
                update_submodules(&super_repo, Some(bad.to_string()), true, true).is_err(),
                "path {bad:?} must be rejected"
            );
        }

        // Update All (no path) is also valid and returns a string.
        let _ = update_submodules(&super_repo, None, true, true).expect("update all");

        fs::remove_dir_all(&base).ok();
    }

    #[test]
    fn parses_all_status_flags_and_describe() {
        let oid = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        let names = HashMap::new();
        let root = Path::new("/repo");
        let line = |flag: char, path: &str, describe: &str| {
            format!("{flag}{oid} {path}{describe}")
        };

        let clean = parse_status_line(&line(' ', "vendor/a", " (v1.0-2-gabc1234)"), root, &names)
            .expect("clean");
        assert_eq!(clean.status, "clean");
        assert_eq!(clean.describe.as_deref(), Some("v1.0-2-gabc1234"));
        assert_eq!(clean.short_oid, "aaaaaaa");

        let uninitialized = parse_status_line(&line('-', "vendor/b", ""), root, &names).expect("dash");
        assert_eq!(uninitialized.status, "uninitialized");
        assert_eq!(uninitialized.describe, None);

        let modified =
            parse_status_line(&line('+', "vendor/c", " (heads/main)"), root, &names).expect("plus");
        assert_eq!(modified.status, "modified");

        let conflicted = parse_status_line(&line('U', "vendor/d", ""), root, &names)
            .expect("conflict");
        assert_eq!(conflicted.status, "conflicted");

        assert!(parse_status_line("garbage", root, &names).is_none());
    }

    #[test]
    fn validates_repo_relative_paths() {
        assert!(validate_submodule_path("vendor/lib").is_ok());
        assert!(validate_submodule_path("a/b c").is_ok());
        assert!(validate_submodule_path("../lib").is_err());
        assert!(validate_submodule_path("/absolute").is_err());
        assert!(validate_submodule_path("-x").is_err());
        assert!(validate_submodule_path("a/-x").is_err());
        assert!(validate_submodule_path("").is_err());
    }
}
