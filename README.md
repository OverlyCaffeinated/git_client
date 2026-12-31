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
├── git-rpc/                 stdio JSON-RPC helper around GitRepo (VS Code backend)
├── src-tauri/               Tauri v2 shell: commands.rs mirrors GitRepo methods
│   └── tauri.conf.json      bundler config for macOS / Linux / Windows
├── ui/                      React + TypeScript app (Vite), embedded by both hosts
│   └── src/                 api.ts, types.ts, store.ts, components, host bridge
├── vscode-ext/              VS Code extension host + packaged webview assets
└── docs/
    ├── CONTRACT.md          authoritative cross-worker interface
    └── adr/0001-tech-stack.md
```

Data flow (desktop): UI → `invoke('command', args)` → Tauri command → `GitRepo`
method → installed `git` CLI → view models (`RepoSnapshot`, `FileDiff`, …) back
to React. Data flow (VS Code): the same UI runs in a webview, calls the shared
`HostBridge`, and reaches `GitRepo` through `git-rpc` over newline-delimited
JSON on stdio. One `RepoSnapshot` per refresh keeps the UI consistent; the graph
is a pure function of `commits` + `decorations`, and both commit and working-tree
diffs go through the same `diff_between` parser.

The backend deliberately uses the `git` executable instead of `git2`/`gix`:
there is no `cmake`/`pkg-config` here to build vendored libgit2, and using the
user's own Git means hooks, credential helpers, SSH/HTTPS auth, and all ref
formats behave exactly as expected. `GitRepo` is the seam for a future backend
swap. See the ADR for details.

### App icon

`vscode-ext/icon.png` is the canonical logo shared by the VS Code extension and
the Tauri desktop app. The desktop icon set in `src-tauri/icons/` (PNG, ICO and
ICNS, also used for the Linux hicolor icons in `flake.nix`) is generated from
it with `node scripts/sync-app-icon.mjs`; `./scripts/verify.sh` verifies that the
two stay in sync.

## Prerequisites

- **Rust 1.95+** (stable toolchain, `rustfmt`, `clippy` optional)
- **Node.js 20+** and npm (for the `ui/` React app and `vscode-ext/`)
- **VS Code 1.90+** (only for the extension host; F5 debugging uses `.vscode/launch.json`)
- **`git` CLI** on `PATH` (this is the Git backend, both at runtime and in tests)
- **macOS only:** Xcode Command Line Tools (`xcode-select --install`) plus the
  standard Tauri prerequisites; Linux needs WebKitGTK/GLib dev packages, Windows
  needs the WebView2 runtime/MSVC build tools (Tauri docs list each platform's
  exact packages).

## Build, test, and run

The full local verification of both hosts is one script:

```bash
./scripts/verify.sh
```

It runs `cargo test --workspace`, builds `git-rpc`, type-checks and builds the
UI in both flavours, and builds/tests `vscode-ext`.

### Desktop (Tauri)

```bash
# Rust unit + integration tests (no UI build required)
cargo test -p git-core
cargo test -p git-core --test integration   # just the end-to-end fixtures
cargo test --workspace                      # git-core, git-rpc and src-tauri

# UI: install deps, type-check/build static assets
cd ui && npm install && npm run build

# Dev app — needs the Tauri CLI installed (see below)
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

In the desktop app, type an absolute path to any local Git repository into the
top bar and press **Open** (or `Cmd/Ctrl+O`). A browser-only `npm run dev` will
not work: the UI calls host commands, so it must run inside a host window.

`cargo tauri` comes from the Tauri v2 CLI (`cargo install tauri-cli --version '^2' --locked`
or the `taurify` initializer). The UI build output must be the `frontendDist`
configured in `src-tauri/tauri.conf.json`.

### VS Code extension

Both hosts share the same Rust core and React UI; the extension talks to
`git-rpc` over stdio instead of Tauri commands. Build the backend once, then the
VS Code-flavoured UI and the extension host:

```bash
cargo build -p git-rpc
npm --prefix ui run build:vscode
npm --prefix vscode-ext run build
```

The RPC client looks for `target/debug/git-rpc` during development and for
`vscode-ext/bin/git-rpc` in a packaged extension; the extension build copies
`ui/dist-vscode/` into `vscode-ext/media/` for the webview.

Press **F5** in VS Code to launch the **Run Git Client Extension** configuration
in `.vscode/launch.json` (its `preLaunchTask` rebuilds the UI and extension).
Run `cargo build -p git-rpc` first if you have not built the helper yet.

To produce an installable, platform-specific VSIX, build the native backend
**first** — the packaged extension loads `vscode-ext/bin/git-rpc`, which the
extension build does not create:

```bash
# From the repository root (use --target for cross-compiling if needed):
cargo build --release -p git-rpc
mkdir -p vscode-ext/bin
cp target/release/git-rpc vscode-ext/bin/git-rpc       # git-rpc.exe on Windows

# Then build the webview UI and the extension host:
npm --prefix ui run build:vscode
npm --prefix vscode-ext run build

cd vscode-ext
npx --yes @vscode/vsce package --target darwin-arm64 \
  --out git-client-v0.1.2-darwin-arm64.vsix
code --install-extension git-client-v0.1.2-darwin-arm64.vsix
```

Without the `vscode-ext/bin/git-rpc` copy, the installed VSIX fails at runtime
with "git-rpc binary not found".

Supported targets: `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`,
`win32-x64`. Packaging does not need a token; the Release workflow publishes
these targets to the VS Code Marketplace with GitHub Actions Trusted Publishing
(OIDC) — see [`docs/RELEASING.md`](docs/RELEASING.md).

The root `package.json` is intentionally dependency-free: it only delegates
`npm run dev/build/test` to `ui/`, so Tauri's hook commands work whether
`cargo tauri` is launched from the repository root or from `src-tauri/`.

## Nix / NixOS

A root `flake.nix` provides declarative packages, an app, an overlay, and a
development shell. Full desktop packages target `x86_64-linux` and
`aarch64-linux`; `git-rpc` and `devShells.default` are also available on
darwin.

Quick run without installing anything:

```bash
nix run github:OverlyCaffeinated/git_client
```

Other outputs:

```bash
nix build github:OverlyCaffeinated/git_client          # desktop app (git-app)
nix build github:OverlyCaffeinated/git_client#git-rpc   # headless RPC helper
```

### NixOS

```nix
# /etc/nixos/flake.nix
{
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    git-client.url = "github:OverlyCaffeinated/git_client";
  };

  outputs = { self, nixpkgs, git-client }: {
    nixosConfigurations.my-machine = nixpkgs.lib.nixosSystem {
      system = "x86_64-linux";
      specialArgs = { inherit git-client; };
      modules = [
        ({ pkgs, git-client, ... }: {
          nixpkgs.overlays = [ git-client.overlays.default ];
          environment.systemPackages = with pkgs; [
            overly-caffeinated-git   # also available as `git-client`
            git-rpc                  # only needed for the VS Code extension
          ];
        })
      ];
    };
  };
}
```

### Home Manager

```nix
# In your Home Manager flake inputs:
git-client.url = "github:OverlyCaffeinated/git_client";
git-client.inputs.nixpkgs.follows = "nixpkgs";

# Expose `git-client.overlays.default` to the `pkgs` used by Home Manager,
# then add the package:
home.packages = with pkgs; [ overly-caffeinated-git ];
```

The desktop package installs a `Git Client` desktop entry
(`com.overlycaffeinated.git`), hicolor icons, and appends Nix's `git` to
`PATH` as a fallback so your own `git` (with its credential helpers and
wrappers) keeps precedence.

### Development shell

```bash
nix develop                          # Rust, Node.js 22, git, GTK/WebKitGTK, OpenSSL
nix develop --command ./scripts/verify.sh
```

### Wayland / NVIDIA WebKitGTK note

On some Wayland or NVIDIA GPU driver combinations WebKitGTK's DMA-BUF
renderer can render a blank or crashing webview. If that happens, launch with:

```bash
WEBKIT_DISABLE_DMABUF_RENDERER=1 nix run github:OverlyCaffeinated/git_client
```

## Local self-hosted CI runner

To run PR checks on local Linux hardware instead of GitHub-hosted runners, see
[`docs/SELF_HOSTED_RUNNER.md`](docs/SELF_HOSTED_RUNNER.md). It provides an
ephemeral, non-root Dockerized `actions/runner` with the Rust, Node, and
WebKitGTK toolchains preinstalled, plus a `vars.CI_RUNNER` switch in `ci.yml`
that defaults to `ubuntu-latest`.

## Releases

Pushing a version tag (`vX.Y.Z`) runs the `Release` GitHub Actions workflow,
which verifies the version in all four manifests, tests the workspace, builds
macOS (arm64 + x64), Linux and Windows **Tauri installers** plus platform-specific
**`.vsix` extensions**, attaches all of them to a Draft Release for review, and
publishes the VSIXs to the VS Code Marketplace on non-prerelease tags.
Every PR and push to `main` is checked by the `CI` workflow. See
[`docs/RELEASING.md`](docs/RELEASING.md) for the full maintainer guide,
including `scripts/bump-version.sh`, VSIX installation, optional Marketplace
publishing, and how to run the release workflow manually.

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
