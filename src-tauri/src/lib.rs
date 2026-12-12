//! Tauri desktop shell. All business logic lives in the UI-agnostic `git-core`
//! crate; these commands are thin serialising adapters over it.

mod commands;

/// Apps launched from Finder/Dock inherit launchd's minimal `PATH`, not the
/// login shell's. Homebrew-installed `git` (plus git-lfs, GPG, credential
/// helpers and hook tools) would otherwise be invisible to the child processes
/// spawned by `git-core`. Prepend the usual login-shell locations so the
/// bundled app behaves like a terminal session.
#[cfg(target_os = "macos")]
fn augment_macos_path() {
    use std::env;
    use std::path::PathBuf;

    let additions = [
        "/opt/homebrew/bin", // Apple Silicon Homebrew
        "/opt/homebrew/sbin",
        "/usr/local/bin", // Intel Homebrew
        "/usr/local/sbin",
        "/usr/bin",
        "/bin",
        "/usr/sbin",
        "/sbin",
    ];

    let mut dirs: Vec<PathBuf> = additions
        .iter()
        .map(PathBuf::from)
        .filter(|dir| dir.is_dir())
        .collect();

    if let Some(existing) = env::var_os("PATH") {
        for dir in env::split_paths(&existing) {
            if !dirs.contains(&dir) {
                dirs.push(dir);
            }
        }
    }

    if let Ok(joined) = env::join_paths(dirs) {
        env::set_var("PATH", joined);
    }
}

pub fn run() {
    #[cfg(target_os = "macos")]
    augment_macos_path();

    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            commands::open_repository,
            commands::validate_path,
            commands::get_snapshot,
            commands::check_external_changes,
            commands::get_commit_diff,
            commands::get_working_diff,
            commands::checkout_branch,
            commands::create_branch,
            commands::delete_branch,
            commands::stage_files,
            commands::unstage_files,
            commands::stage_all,
            commands::unstage_all,
            commands::commit,
            commands::head_label,
        ])
        .run(tauri::generate_context!())
        .expect("error while running the Git client application");
}
