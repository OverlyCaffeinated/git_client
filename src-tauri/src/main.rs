#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // GIT-84: `git rebase -i` runs this executable as its non-interactive
    // sequence/commit-message editor when the private helper flag is present.
    if git_core::maybe_run_editor_helper() {
        return;
    }
    git_app_lib::run();
}
