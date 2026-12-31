# Overly Caffeinated Git

A full-featured local Git client inside VS Code: fast commit history and branch
graph, readable diffs, careful staging and committing, and branch/remote
management — powered by the same Rust `git-core` and React UI as the
[Overly Caffeinated Git desktop app](https://github.com/OverlyCaffeinated/git_client/blob/main/README.md).

## Features

- **History & branch graph** — browse commits across the current branch or all
  refs with local/remote branch and tag decorations, virtualized scrolling, and
  paged loading for large repositories.
- **Diffs** — inspect commit diffs, staged and unstaged changes, and individual
  files, including rename, binary, and mode-change notices; open a changed file
  directly in the VS Code editor at the right line.
- **Staging & commit** — stage or unstage individual files or everything at
  once, write a commit summary and description, and sign commits with your Git
  identity.
- **Branches, tags & remotes** — create, check out, and delete branches; create
  and inspect tags; fetch (with prune), pull with a selectable strategy, push,
  and force-with-lease.
- **Extra tools** — clone and initialize repositories, manage submodules and
  `.gitignore`, view file history and blame, inspect the reflog, resolve merge
  conflicts, quick squash/fixup, interactive rebase, and review the Git command
  log.
- **Stays in sync** — polls for external Git changes made in the integrated
  terminal or elsewhere, and adapts to Dark+, Light+, and High Contrast themes.

## Requirements

- **VS Code 1.90 or newer**
- **`git` on `PATH`** — the extension uses your installed Git CLI, so your
  hooks, credential helpers, SSH/HTTPS authentication, and Git config work as
  they do in the terminal.
- The extension bundles a native `git-rpc` helper for its platform; no separate
  Rust toolchain is needed to use it.

## Getting started

1. Open a folder containing a Git repository (or a multi-root workspace).
2. The **Overly Caffeinated Git** icon in the **Activity Bar** shows your
   workspace repositories, current branch, and working-tree counts in the
   sidebar. Select a repository or click **Open Full View** to launch the full
   Git Client UI.
3. You can also run **Overly Caffeinated Git: Open** from the Command Palette,
   or click the Git branch icon in the **Source Control** title bar.
4. Use **Open repository** to add another local repository as a tab.

Every Git operation runs locally through the bundled `git-rpc` helper and your
`git` executable. No telemetry is collected.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `overlyCaffeinatedGit.pageSize` | `1000` | Commits loaded per history page (100–5000). |
| `overlyCaffeinatedGit.pollIntervalSeconds` | `5` | External-change poll interval in seconds (0 disables auto-refresh). |
| `overlyCaffeinatedGit.defaultHistoryScope` | `currentBranch` | Initial history scope: `currentBranch` or `allBranches`. |
| `gitClient.defaultPullStrategy` | `default` | Pull strategy: `default`, `merge`, `rebase`, or `ff-only`. |

## Supported platforms

Platform-specific packages are published for `darwin-arm64`, `darwin-x64`,
`linux-x64`, `linux-arm64` (Remote SSH / Dev Containers), and `win32-x64`.
VS Code selects the matching package automatically.

## Links

- [Source repository](https://github.com/OverlyCaffeinated/git_client)
- [Release notes](https://github.com/OverlyCaffeinated/git_client/blob/main/docs/RELEASING.md)
- [Report an issue](https://github.com/OverlyCaffeinated/git_client/issues)

## License

MIT — see [LICENSE](https://github.com/OverlyCaffeinated/git_client/blob/main/vscode-ext/LICENSE).
