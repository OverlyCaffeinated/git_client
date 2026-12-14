# Verifying the dual-host release (GIT-59)

Both hosts ship the same React UI and the same `git-core` backend. Automated
tests cover the shared logic; the checklists below cover the parts that can
only be judged by driving a real desktop app and a real VS Code window. Run
them before publishing a draft release (see [`RELEASING.md`](RELEASING.md)).

Record the date, version, OS, and commit you tested in the template at the
bottom. Everything in **Automated checks** must pass first.

## Automated checks

From the repository root:

```bash
node scripts/check-contract.mjs                       # fast, source-only parity check
bash scripts/verify.sh                               # everything below, in one shot
```

`scripts/verify.sh` runs, in order:

1. `node scripts/check-contract.mjs` — all commands in `ui/src/api.ts`,
   `#[tauri::command]` functions in `src-tauri/src/commands.rs`, dispatch arms in
   `git-rpc/src/main.rs`, Tauri `generate_handler!` registrations, the
   `docs/CONTRACT.md` registry, and camelCase parameter keys
   (`deleteRemote`, nested `opts.startPoint`) must agree.
2. `cargo fmt --all -- --check` (advisory) and `cargo test --workspace`
   (`git-core`, including the `large_repo.rs` synthetic 2,000-commit / 200-branch
   pagination test, `git-rpc` stdio tests, `src-tauri`).
3. `cargo build -p git-rpc` — the binary the VS Code host talks to.
4. UI type check plus both production builds (`npm run build` and
   `npm run build:vscode` in `ui/`), followed by `npm test --prefix ui`
   (`host-vscode`, `graphWindow`, shortcut policy).
5. `npm --prefix vscode-ext run build` and `npm --prefix vscode-ext test`
   (`RpcClient` correlation, concurrent calls, `GitError` fidelity, crash /
   restart, disposal, and `resolveRepoFile` path containment).

The same checks run in `.github/workflows/ci.yml` on every PR and push to
`main`, and in the `verify` job of `.github/workflows/release.yml` before any
installer or `.vsix` is built.

## Tauri desktop smoke checklist

Build with `npm --prefix ui run build` and launch with `cargo tauri dev` (or
install the locally built installer). On macOS, unsigned builds may need
**System Settings → Privacy & Security → Open Anyway** on first launch.

- [ ] **Open via native dialog** — **Open repository** shows the native folder
      picker; choosing a Git repo loads its snapshot. Cancelling leaves the
      current view untouched. Picking a non-repo shows the friendly validation
      error, not a stack trace.
- [ ] **Tabs / multi-repo** — opening a second and third repo adds a tab;
      switching tabs restores each repo's selected commit and scroll/pane
      positions. Closing a tab returns to a valid tab, and the empty state
      appears when none remain.
- [ ] **Timeline and graph** — commits render in topological order with
      decorations (HEAD, local/remote branches, tags); lane rails and merge
      edges connect to the correct rows; scrolling a long history stays smooth
      and does not duplicate rows.
- [ ] **Inspector + full diff** — selecting a commit shows its metadata and
      changed files; **Load full diff** opens the modal with complete hunks,
      including binary/rename/mode notices. Closing the modal (button, backdrop
      and Escape) returns focus to the timeline.
- [ ] **Staging and commit** — stage/unstage individual files and stage/unstage
      all; the working-tree diff updates immediately; committing with a
      summary (and optional description) creates a commit, clears staged
      changes, and refreshes the timeline.
- [ ] **Branch actions** — create a branch (including from another start point,
      with and without checkout), checkout another branch, and delete a merged
      branch. Deleting the active branch and deleting an unmerged branch without
      force show the expected friendly errors.
- [ ] **Fetch / Pull / Push** — each action returns a fresh snapshot; no remote,
      no upstream, auth failure and non-fast-forward rejection surface as
      readable toasts. No credential prompt hangs the app.
- [ ] **Resizable panes** — drag both sidebar dividers; widths persist across
      tab switches and app restarts, and content reflows without clipping.
- [ ] **External changes** — commit or stage from the terminal while the app is
      idle; the next poll surfaces a refresh prompt / updated snapshot.
- [ ] **Themes and shortcuts** — the desktop app keeps its fixed dark theme;
      system light/dark adaptation applies to the VS Code webview only. The
      shortcut overlay opens and its bindings work.

## VS Code extension smoke checklist

Build the webview and extension, then either press **F5** (`cargo build -p
git-rpc` first so the debug host finds `target/debug/git-rpc`) or install a
locally packaged VSIX. A VSIX is self-contained only if a release `git-rpc` is
staged into `vscode-ext/bin/` **before** packaging — the extension build does
not create that binary, and an installed VSIX without it fails at runtime with
"git-rpc binary not found". The snippets below use version `0.1.2` and one
example target; substitute the current version and your OS/CPU target
(`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `win32-x64`).
Run them from the repository root.

macOS / Linux (bash or zsh):

```bash
cargo build --release -p git-rpc
mkdir -p vscode-ext/bin
cp target/release/git-rpc vscode-ext/bin/git-rpc
chmod +x vscode-ext/bin/git-rpc
npm --prefix ui run build:vscode
npm --prefix vscode-ext run build
cd vscode-ext
npx --yes @vscode/vsce package --target darwin-arm64 --out git-client-v0.1.2-darwin-arm64.vsix
code --install-extension git-client-v0.1.2-darwin-arm64.vsix
```

Windows (PowerShell):

```powershell
cargo build --release -p git-rpc
New-Item -ItemType Directory -Force vscode-ext/bin | Out-Null
Copy-Item target\release\git-rpc.exe vscode-ext\bin\git-rpc.exe
npm --prefix ui run build:vscode
npm --prefix vscode-ext run build
Set-Location vscode-ext
npx --yes @vscode/vsce package --target win32-x64 --out git-client-v0.1.2-win32-x64.vsix
code --install-extension git-client-v0.1.2-win32-x64.vsix
```

`--out` names the VSIX like the release assets (`git-client-vX.Y.Z-<target>.vsix`),
so the install command points at the exact file just built. Without `--out`,
`vsce` writes `overly-caffeinated-git-<version>-<target>.vsix`; install that
name instead (a `*.vsix` glob works in bash/zsh but not in PowerShell).

- [ ] **F5 launch auto-open** — starting the extension host opens one tab for
      every Git repository in the current multi-root workspace. Re-running the
      command does not duplicate tabs.
- [ ] **Folder picker adds a tab** — **Overly Caffeinated Git: Open** opens the
      native folder picker; choosing another repo adds a tab cleanly while
      keeping the existing ones. Cancelling is a no-op.
- [ ] **Graph / Inspector / Full Diff** — history graph and decorations match
      the desktop app. **Open file** in the full-diff modal opens the correct
      file in the VS Code editor at the right line and stays inside the chosen
      repository (paths outside it are refused).
- [ ] **Staging and commit** — stage/unstage individual files and all files;
      commit creates a new commit and updates history and status.
- [ ] **Branch actions** — create (with/without checkout and from a specific
      start point), checkout, and delete branches; error toasts match desktop.
- [ ] **Fetch / Pull / Push** — snapshots refresh after each action and remote
      errors are rendered with the same friendly messages as desktop.
- [ ] **External git changes** — run `git` commands in VS Code's integrated
      terminal; the webview picks up the change via `WatcherState` polling
      without a manual reload.
- [ ] **Themes** — **Dark+**, **Light+** and **High Contrast** all render the
      graph, diff syntax colours, buttons and focus outlines with clear
      contrast; no white-on-white text or invisible borders.
- [ ] **No orphan processes** — close the panel, then close VS Code. Confirm no
      `git-rpc` process remains:
      - macOS / Linux: `pgrep -fl git-rpc` (expect no output)
      - Windows PowerShell: `Get-Process git-rpc -ErrorAction SilentlyContinue`
      Reopening the panel starts exactly one new process.
- [ ] **Untrusted repo message** — the untrusted / non-repository message is the
      same friendly `GitError` shown on desktop, not a raw JSON-RPC envelope.

## Large repository & Remote SSH smoke checklist

These steps target the scale/latency hardening in GIT-66: multi-megabyte history
and ref payloads, a slow filesystem over Remote SSH, and a webview that is
hidden while background polling continues. Use a repository with at least
2,000 commits and 200+ branches (the generator in
`git-core/tests/large_repo.rs` builds one in under a second) and drive it once
in a local window, then again through **Remote - SSH** with the folder opened on
the remote host so the extension host and `git-rpc` run alongside the repo.
A few hundred ms per round trip over SSH is expected; the UI must never appear
frozen while an RPC is in flight.

- [ ] **Initial open responsiveness** — opening the repo paints the graph and
      tab promptly with only the first 1,000 commits. It must not wait for a
      full walk of all 2,000+ commits or a scan of every ref; over SSH the extra
      latency is only the file-system round trip, not a UI stall.
- [ ] **"Load more commits"** — scrolling to the bottom and clicking
      **Load more commits** appends the next disjoint 1,000 commits ("(current
      branch)" / "(all branches)" in the footer) with no duplicate rows, keeps
      the scroll position, and hides the control at the end of history.
- [ ] **Current branch / All branches toggle** — clicking **All branches** in
      the top bar surfaces commits that exist only on other branches (including
      the 200+ topic tips) without re-fetching the first page; clicking
      **Current branch** restores the checked-out branch's history. Decorations
      stay attached to the correct rows in both scopes.
- [ ] **Sidebar filter with thousands of refs** — typing in the sidebar filter
      narrows hundreds/thousands of branch, remote and tag entries as you type
      (a "matched / total" count replaces the section total); clearing it
      restores the full list. Rapid keystrokes stay responsive and do not queue
      a burst of RPCs or freeze the webview.
- [ ] **Async "Changes" badge** — on open, the **Changes** tab and its badge
      populate asynchronously *after* the graph paints; staging/unstaging
      updates the badge immediately even while a large diff is loading, and a
      slow status call never blocks the timeline.
- [ ] **Single-file diff loading** — clicking one changed file loads only that
      file's diff (not the whole commit/working diff); a multi-megabyte file
      renders complete, uncorrupted hunks without blocking the next click.
      Rename, binary and mode-change notices still render, and **All files** is
      only fetched when explicitly requested.
- [ ] **Polling pauses when hidden** — switching to another tab or minimizing
      the window stops `check_external_changes` polling (`document.hidden`);
      returning to the webview resumes it and surfaces commits/branches made
      externally while hidden. Confirm in the Output Channel / a process trace
      that no polls fire while hidden.
- [ ] **Remote SSH process hygiene** — `git-rpc` runs on the remote host next to
      the repository; stdout stays protocol-clean (no interleaved JSON lines)
      under a burst of concurrent opens/polls, and closing the panel/window
      leaves no orphan `git-rpc` process remotely or locally.

## Results template

```text
Version:            vX.Y.Z
Commit:             <sha>
Date:               YYYY-MM-DD
Tester:             <name>
OS / architecture:  <e.g. macOS 15 arm64, Windows 11 x64, Ubuntu 24.04>
Hosts:              [ ] Tauri desktop  [ ] VS Code (F5)  [ ] VS Code (.vsix)
Automated checks:   [ ] scripts/check-contract.mjs  [ ] scripts/verify.sh
Tauri smoke:        [ ] pass  [ ] fail — notes:
VS Code smoke:      [ ] pass  [ ] fail — notes:
Large repo / SSH:   [ ] pass  [ ] fail — notes:
Orphan git-rpc:     [ ] none found after panel close and window close
Sign-off:           <name / date>
```

Any failed item should be filed against GIT-52 with the host, version, OS and a
screenshot or Output Channel log attached.
