//! Tauri desktop shell. All business logic lives in the UI-agnostic `git-core`
//! crate; these commands are thin serialising adapters over it.

mod commands;

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(commands::WatcherState::new())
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
