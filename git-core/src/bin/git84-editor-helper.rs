//! Dedicated non-interactive editor helper for `git rebase -i` (GIT-84).
//!
//! Both production hosts invoke *themselves* as the sequence/commit-message
//! editor (see `git_core::editor_helper`). A Rust integration test cannot hook
//! the libtest `main`, so Cargo builds this tiny binary alongside the library
//! and tests point `GIT84_EDITOR_BIN` at `CARGO_BIN_EXE_git84-editor-helper`.
//! The production code path is unchanged; no shell script is involved.

fn main() {
    git_core::run_editor_helper();
}
