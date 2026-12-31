//! Tauri desktop shell. All business logic lives in the UI-agnostic `git-core`
//! crate; these commands are thin serialising adapters over it.

mod commands;

/// Apps launched from Finder/Dock inherit launchd's minimal `PATH`, not the
/// login shell's. Homebrew-installed `git` (plus git-lfs, GPG, credential
/// helpers and hook tools) would otherwise be invisible to the child processes
/// spawned by `git-core`.
///
/// The user's own entries (Nix, MacPorts, `~/.local/bin`, `~/.cargo/bin`,
/// version managers, ...) keep their original precedence. Installed Homebrew
/// directories are inserted ahead of the system directories, and Apple's
/// `/usr/bin`, `/bin`, `/usr/sbin` and `/sbin` are appended only as fallbacks,
/// so they can never shadow a tool the user deliberately put first.
#[cfg(target_os = "macos")]
fn augmented_path(existing: Option<&std::ffi::OsStr>) -> Option<std::ffi::OsString> {
    use std::path::PathBuf;

    const HOMEBREW: [&str; 4] = [
        "/opt/homebrew/bin", // Apple Silicon Homebrew
        "/opt/homebrew/sbin",
        "/usr/local/bin", // Intel Homebrew
        "/usr/local/sbin",
    ];
    const SYSTEM: [&str; 4] = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];

    let is_system = |dir: &PathBuf| SYSTEM.iter().any(|sys| PathBuf::from(sys) == *dir);
    let mut dirs: Vec<PathBuf> = Vec::new();

    // 1. Preserve existing non-system entries first, in their original order.
    if let Some(existing) = existing {
        for dir in std::env::split_paths(existing) {
            if !is_system(&dir) && !dirs.contains(&dir) {
                dirs.push(dir);
            }
        }
    }

    // 2. Insert installed Homebrew dirs ahead of the system fallbacks.
    for brew in HOMEBREW {
        let dir = PathBuf::from(brew);
        if dir.is_dir() && !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }

    // 3. Append system dirs as fallbacks only when they are not present yet.
    for sys in SYSTEM {
        let dir = PathBuf::from(sys);
        if !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }

    std::env::join_paths(dirs).ok()
}

#[cfg(target_os = "macos")]
fn augment_macos_path() {
    use std::env;
    if let Some(path) = augmented_path(env::var_os("PATH").as_deref()) {
        env::set_var("PATH", path);
    }
}

pub fn run() {
    #[cfg(target_os = "macos")]
    augment_macos_path();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(git_core::WatcherState::new())
        .invoke_handler(tauri::generate_handler![
            commands::open_repository,
            commands::validate_path,
            // GIT-96: clone/init create new repositories; no watcher baseline.
            commands::clone_repository,
            commands::init_repository,
            commands::get_snapshot,
            commands::get_status,
            commands::get_history_page,
            commands::get_commit_detail,
            commands::get_reflog,
            commands::get_branch_delete_info,
            commands::check_external_changes,
            commands::get_commit_diff,
            commands::get_file_blame,
            commands::get_file_content_at_rev,
            commands::get_commit_files,
            commands::get_commit_file_diff,
            commands::get_file_history,
            commands::get_file_diff_at_commit,
            commands::get_compare_files,
            commands::get_compare_file_diff,
            commands::get_compare_diff,
            commands::get_working_diff,
            commands::get_working_file_diff,
            commands::checkout_branch,
            commands::checkout_commit,
            commands::create_branch,
            commands::create_tag,
            commands::delete_tag,
            commands::get_tag_details,
            commands::delete_branch,
            commands::merge_branch,
            commands::rebase_branch,
            commands::get_rebase_todo,
            commands::run_interactive_rebase,
            commands::rename_branch,
            commands::continue_operation,
            commands::abort_operation,
            commands::get_conflict_file,
            commands::resolve_conflict_file,
            commands::cherry_pick,
            commands::revert_commit,
            commands::reset_branch,
            commands::squash_commits,
            commands::create_fixup_commit,
            commands::fetch_repo,
            commands::pull_remote,
            commands::push_remote,
            commands::push_tag,
            commands::delete_remote_tag,
            commands::list_remotes,
            commands::add_remote,
            commands::set_remote_url,
            commands::remove_remote,
            commands::set_branch_upstream,
            commands::stage_files,
            commands::unstage_files,
            commands::add_to_gitignore,
            commands::discard_files,
            commands::apply_working_patch,
            commands::stage_all,
            commands::unstage_all,
            commands::commit,
            commands::stash_push,
            commands::stash_apply,
            commands::stash_pop,
            commands::stash_drop,
            commands::head_label,
            commands::create_worktree,
            commands::remove_worktree,
            commands::lock_worktree,
            commands::unlock_worktree,
            commands::prune_worktrees,
            commands::list_submodules,
            commands::update_submodules,
            commands::get_command_log,
            commands::clear_command_log,
            commands::get_repo_commit_config,
            commands::set_repo_identity,
            commands::get_commit_signature,
        ])
        .run(tauri::generate_context!())
        .expect("error while running the Git client application");
}
