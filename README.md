# Overly Caffeinated Git

A cross-platform desktop Git client for local repositories: fast history and
branch graph, readable diffs, and a careful staging/commit workflow. macOS
(Apple Silicon + Intel), Linux, and Windows are first-class targets.

> **Status:** v1 implemented. The Rust core, Tauri shell and React UI are built
> and tested; all 27 GIT issues are Done. See
> [`docs/CONTRACT.md`](docs/CONTRACT.md) for the shared interface and
> [`docs/adr/0001-tech-stack.md`](docs/adr/0001-tech-stack.md) for the
> architectural decisions.

## Architecture

```
git/                         workspace root
├── git-core/                UI-agnostic Rust library (the Git backend)
│   ├── src/
│   │   ├── lib.rs           GitRepo handle + module exports
│   │   ├── model.rs         serde (camelCase) view models shared with the UI
│   │   ├── error.rs         GitError / GitErrorKind / Result
│   │   ├── repository.rs    open, validate, head_info, snapshot, refresh
│   │   ├── history.rs       walk_history, build_ref_index, commit_detail
│   │   ├── graph.rs         layout_graph, is_topological (pure functions)
│   │   ├── diff.rs          commit_diff, diff_between
│   │   ├── status.rs        worktree_status
│   │   ├── staging.rs       stage/unstage, working_diff
│   │   ├── commit.rs        validated commit creation
│   │   ├── branches.rs      branch/tag listing, checkout, create, delete
│   │   ├── watcher.rs       polling external-change detector
│   │   └── util.rs          git CLI invocation + parsing helpers
│   └── tests/               integration suite + `common` fixture helpers
├── src-tauri/               Tauri v2 shell: commands.rs mirrors GitRepo methods
│   └── tauri.conf.json      bundler config for macOS / Linux / Windows
├── ui/                      React + TypeScript app (Vite), embedded by Tauri
│   └── src/                 api.ts, types.ts, store.ts, components
└── docs/
    ├── CONTRACT.md          authoritative cross-worker interface
    └── adr/0001-tech-stack.md
```

Data flow: UI → `invoke('command', args)` → Tauri command → `GitRepo` method →
installed `git` CLI → view models (`RepoSnapshot`, `FileDiff`, …) back to React.
One `RepoSnapshot` per refresh keeps the UI consistent; the graph is a pure
function of `commits` + `decorations`, and both commit and working-tree diffs go
through the same `diff_between` parser.

The backend deliberately uses the `git` executable instead of `git2`/`gix`:
there is no `cmake`/`pkg-config` here to build vendored libgit2, and using the
user's own Git means hooks, credential helpers, SSH/HTTPS auth, and all ref
formats behave exactly as expected. `GitRepo` is the seam for a future backend
swap. See the ADR for details.

## Prerequisites

- **Rust 1.95+** (stable toolchain, `rustfmt`, `clippy` optional)
- **Node.js 20+** and npm (for the `ui/` React app)
- **`git` CLI** on `PATH` (this is the Git backend, both at runtime and in tests)
- **macOS only:** Xcode Command Line Tools (`xcode-select --install`) plus the
  standard Tauri prerequisites; Linux needs WebKitGTK/GLib dev packages, Windows
  needs the WebView2 runtime/MSVC build tools (Tauri docs list each platform's
  exact packages).

## Build, test, and run

```bash
# Rust unit + integration tests (no UI build required)
cargo test -p git-core

# Just the end-to-end fixture suite
cargo test -p git-core --test integration

# UI: install deps, type-check/build static assets
cd ui && npm install && npm run build

# Dev app — needs the Tauri CLI installed (see below), or use the two-terminal
# alternative immediately beneath this block
cd src-tauri && cargo tauri dev

# Release bundles (.app/.dmg, .deb/AppImage, .msi/NSIS)
cd src-tauri && cargo tauri build
```

Without the Tauri CLI you can still run the desktop app in two terminals:

```bash
# Terminal 1 — Vite dev server (http://127.0.0.1:1420)
cd ui && npm install && npm run dev

# Terminal 2 — Tauri window (debug build loads the devUrl above)
cd /path/to/git && cargo run -p git-app
```

In the app, type an absolute path to any local Git repository into the top bar
and press **Open** (or `Cmd/Ctrl+O`). A browser-only `npm run dev` will not work:
the UI calls native Tauri commands, so it must run inside the desktop window.

`cargo tauri` comes from the Tauri v2 CLI (`cargo install tauri-cli --version '^2' --locked`
or the `taurify` initializer). The UI build output must be the `frontendDist`
configured in `src-tauri/tauri.conf.json`.

The root `package.json` is intentionally dependency-free: it only delegates
`npm run dev/build/test` to `ui/`, so Tauri's hook commands work whether
`cargo tauri` is launched from the repository root or from `src-tauri/`.

## Releases

Pushing a version tag (`vX.Y.Z`) runs the `Release` GitHub Actions workflow,
which verifies the version, tests the workspace, builds macOS (arm64 + x64),
Linux and Windows installers, and opens a Draft Release for review. See
[`docs/RELEASING.md`](docs/RELEASING.md) for the full maintainer guide,
including `scripts/bump-version.sh` and how to run the workflow manually.

## Features by phase

| Phase | Features | Backend modules |
| --- | --- | --- |
| GIT-8/9 | Open/validate repos, HEAD state, snapshots, external-change polling | `repository`, `watcher` |
| GIT-10/11 | Full history across refs, ref decorations, deterministic branch graph | `history`, `graph` |
| GIT-14 | Commit, staged, and unstaged diffs (text, rename, binary, truncation) | `diff`, `staging` |
| GIT-15–18 | Branch/tag listing, ahead/behind, checkout, create, delete, remotes | `branches` |
| GIT-19/21/22 | Working-tree status, per-file stage/unstage, Stage All / Unstage All, validated commits | `status`, `staging`, `commit` |
| GIT-25 | Human-readable error toasts with hints and expandable details | `error` (all modules) |
| GIT-27 | Hermetic end-to-end fixtures covering the six core workflows | `tests/integration.rs` |
| UI (D/E/F) | Top bar, sidebar, virtualized timeline + SVG graph, inspector, diff view, staging panel, commit composer, shortcuts | `ui/src` |
| GIT-28/29 | Draggable, persisted left/right sidebar widths; native OS folder picker for opening repositories | `ui/src/App.tsx`, `ui/src/components/TopBar.tsx`, `src-tauri` |

**v1 non-goals:** remote-host features (PRs/issues/sync), rebase, conflict
resolver, stash, bisect, submodules, worktree management, and cloud storage.
Local repositories only.

## Hermetic tests

The integration suite generates real repositories under unique directories in
`std::env::temp_dir()` and removes them on drop. Every `git` invocation runs
with a hermetic environment:

- `HOME` and `GIT_CONFIG_GLOBAL`/`GIT_CONFIG_SYSTEM` point to an empty temporary
  config (and `GIT_CONFIG_NOSYSTEM=1`), so global/system developer config never
  affects results.
- `GIT_AUTHOR_NAME`/`EMAIL` and `GIT_COMMITTER_NAME`/`EMAIL` are fixed test
  values; the suite never depends on the user's configured identity.
- `GIT_DEFAULT_BRANCH=main`, `LC_ALL=C`, `GIT_TERMINAL_PROMPT=0`, and a no-op
  editor keep branch names, messages, and prompts deterministic.
- Local repo config is set explicitly (`user.name`, `user.email`,
  `commit.gpgsign=false`) so commit validation is exercised without signing.

No network, credentials, or user config are needed, and tests do not rely on
execution order. If `git` is missing from `PATH`, tests fail with an actionable
error rather than silently passing.
