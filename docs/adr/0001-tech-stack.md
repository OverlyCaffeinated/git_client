# ADR 0001: Tech stack — Tauri v2 with the `git` CLI backend

- **Status:** Accepted
- **Date:** 2026-12-12
- **Deciders:** Project maintainers
- **Related:** GIT-6, GIT-27, `docs/CONTRACT.md`

## Context

We are building a cross-platform desktop Git client for macOS (Apple Silicon and
Intel), Linux, and Windows. The first release must feel like a native app, open
and inspect real local repositories, and support the everyday local workflow:
history and branch graph, diffs, staging, committing, and branch/tag operations.

Two constraints shape the decision:

1. **Scope discipline.** v1 is deliberately narrow: local repositories only. No
   rebase, conflict resolver, stash, bisect, or cloud/remote-host features
   (pull requests, issues, sync). Anything outside that list is a non-goal, not
   a stretch goal.
2. **Build environment.** This environment has no `cmake` and no `pkg-config`.
   A vendored `libgit2` build (`git2`) therefore cannot be compiled here, and a
   system `libgit2` cannot be discovered. Any stack that requires native Git
   libraries is not currently buildable or testable by the team.

We also need the UI to be productive to build and iterate on, and we need the
packaged app to install cleanly on all three target platforms without a custom
installer pipeline.

## Decision

We will build the desktop shell with **Tauri v2**: a Rust backend
(`git-core` + `src-tauri`) serving commands to a **React + TypeScript** UI
running in the platform WebView. The Git backend is the **installed `git`
command-line executable**, wrapped in a clean Rust abstraction (`GitRepo`).
Every operation is an `impl GitRepo` method in a focused module
(`history`, `graph`, `diff`, `status`, `staging`, `commit`, `branches`,
`watcher`), returning one unified `GitError` type. The Tauri command layer is a
thin translation from these methods to the UI; `RepoSnapshot` is the single
point-in-time payload the UI renders.

### Why the `git` CLI (and not `git2` / `gix`)

- **It is buildable here.** No `cmake`/`pkg-config` means vendored `libgit2`
  (`git2`) cannot be compiled, and there is no system library to link against.
  The `git` binary is present and is the reference implementation.
- **Correctness by delegation.** Credential helpers, commit hooks, `.mailmap`,
  attributes, ignore rules, SSH/HTTPS authentication, signed commits, worktrees,
  and every ref format work exactly as users expect because the user's own `git`
  does the work. We do not reimplement credential or hook semantics.
- **Testability.** End-to-end tests generate real repositories with `git init`
  and exercise exactly the commands the app will run, with hermetic environment
  variables so no developer identity or global config leaks into results.
- **Replaceable.** All Git access goes through `GitRepo` methods that return
  shared view models (`CommitSummary`, `FileDiff`, `RepoSnapshot`, …). Swapping
  the backend to `git2` or `gix` later is a change behind that boundary — UI and
  command layers do not see the difference. When the build environment gains
  native toolchains (or `gix` reaches sufficient parity), we can migrate one
  module at a time and compare outputs against the existing test suite.

### Rendering approach

**Branch graph.** The backend produces an ordered commit list
(`walk_history`, topological + date order, child before parents) and a ref index
(`build_ref_index`). `graph::layout_graph` is a pure function that assigns
deterministic lanes: first-parent continuation keeps its lane, forks and merges
take the lowest free lane, `color_index = lane % 8`. The UI renders the graph as
**SVG lanes aligned row-for-row with a virtualized commit list**: each commit
row has a fixed height, the SVG overlays the list using the same row offsets, and
only visible rows are mounted. Connections are drawn from `GraphRow.connections`
(`to_hash`/`to_lane`, `Direct` vs `Merge`) to edges between adjacent rows, with
lanes curving into merges. This keeps thousands of commits smooth without a
canvas/WebGL dependency and keeps text selection, keyboard navigation, and
accessibility in the DOM.

**Diffs.** `commit_diff` and `working_diff(staged)` both run through one
`diff_between` parser over `git diff --no-color --find-renames --full-index`, so
commit, staged, and unstaged diffs render identically in the reusable `DiffView`.
Standard unified hunks (`@@ -a,b +c,d @@`) are parsed into `DiffHunk` /
`DiffLine` with old/new line numbers and origin; the UI colors additions,
deletions, and context and shows hunk headers. Binary files, pure renames, and
mode-only changes are represented with notices instead of bogus text; diffs over
5000 lines are truncated with `truncated=true` and a `total_lines` count so the
UI can offer "load full diff".

### Packaging and distribution

Tauri's bundler produces the platform artifacts from one configuration:

- **macOS:** `.app` bundle and `.dmg` for both `aarch64-apple-darwin` (Apple
  Silicon) and `x86_64-apple-darwin` (Intel), universal packaging optional;
  signing/notarization with the standard Apple toolchain when releasing.
- **Linux:** `.deb` and AppImage, with WebKitGTK/GLib as runtime dependencies of
  the Tauri shell.
- **Windows:** MSI and NSIS installers using the WebView2 runtime.

The WebView means the UI ships as static assets embedded by Tauri; there is no
Node runtime in the installed app. Development uses `cargo tauri dev`, release
uses `cargo tauri build`.

### CLI vs. native library, by operation

| Area | v1 implementation | Future native candidate |
| --- | --- | --- |
| Repo discovery/validation, HEAD state, snapshots | `git rev-parse`, `status`, `config` via CLI | `gix` discovery |
| History, ref index, ahead/behind | `git log --all --topo-order`, `for-each-ref`, `rev-list` | `gix` revision walk |
| Diffs (commit, staged, unstaged, binary, rename) | `git diff --find-renames --full-index`, `cat-file -s` | `gix` diff |
| Status / staging | `git status --porcelain=v1 -z`, `add`, `restore --staged` | `gix` index/status |
| Commit (with hooks and identity) | plain `git commit -m …` | native commit (hooks still delegated) |
| Branches/tags/checkout/delete | `git branch`, `checkout`, `merge-base`, `tag` | `gix` refs + worktree |
| External-change detection | poll `.git/HEAD`, `.git/index`, refs (`RepoWatcher`) | native filewatch |
| Auth, hooks, credential helpers, remote deletion | always the CLI (or `git push`) | keep delegated |

Graph layout, model translation, error classification, and rendering are
native Rust/TypeScript code today and remain so regardless of backend.

## Rejected alternatives

- **Pure Rust native UI (iced / egui / GPUI).** Excellent performance and no
  WebView, but we would need to build every widget (virtualized list, text
  selection, rich diff view, accessible controls) from primitives, slowing v1
  dramatically. Combined with `git2`/`gix` backend risk, this is too much
  greenfield work for the scoped release.
- **Electron + TypeScript.** Familiar web tooling, but ships a Chromium runtime
  per app (hundreds of MB), needs a separate native/Node bridge for Git, and
  has heavier memory use. Tauri gives the same web UI skills with a much
  smaller, faster native shell.
- **`git2` (libgit2 bindings).** Vendored builds require `cmake`/`pkg-config`
  that this environment lacks; system linking is equally unavailable. Even if
  buildable, it would duplicate Git's credential and hook behavior and drift
  from what the user's `git` does.
- **`gix` (pure Rust Git).** A promising longer-term backend with no native
  build step, but v1 needs exact CLI semantics (hooks, credential helpers,
  auth) and broad ref-format coverage. We keep `GitRepo` backend-neutral so
  `gix` can be adopted incrementally once parity is proven.

## v1 non-goals

Local repositories only: no rebase, interactive rebase, conflict resolver/merge
editor, stash, bisect, submodules, worktree management, or cloud/hosting
features (PRs, issues, sync). No remote creation or pushing except the explicit
opt-in remote-branch deletion path. No plugin system, theming editor, or
customizable keybinding UI (a fixed shortcut overlay is enough).

## Consequences

**Positive**

- Builds and tests in this environment today with no native Git dependency.
- Git behavior matches the user's CLI exactly: hooks, auth, credentials, ref
  formats, and config all "just work".
- One Rust abstraction (`GitRepo`) plus shared models means UI, commands, and
  tests are backend-agnostic; a later migration is contained and testable.
- Tauri gives small installers, a native window/menu system, and one bundler
  configuration for macOS, Linux, and Windows.
- Deterministic SVG graph + virtualized rows and a single diff renderer keep
  the UI smooth and consistent.

**Negative / accepted costs**

- Process-spawn overhead per Git command; mitigated by one snapshot call per
  refresh, cheap fingerprint polling, and virtualized rendering.
- We inherit the `git` CLI's output formats and must parse them defensively
  (NUL/record separators, lossy UTF-8, malformed-record skipping).
- Requires `git` installed at runtime; installers will document this, and
  errors from a missing binary are translated to an actionable message.
- Windows path/quoting and shell differences need care; all invocations use
  argument arrays (`Command::args`) and `--` before paths.
- Backend swap remains a future cost: module-by-module migration plus
  differential testing against the same integration suite.
