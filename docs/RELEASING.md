# Releasing Git Client

Releases are produced by GitHub Actions. Pushing a semver tag builds native
Tauri installers for macOS (Apple Silicon + Intel), Linux x86_64 and Windows
x86_64, plus platform-specific VS Code `.vsix` packages for those platforms
(and Linux ARM64), and opens a **Draft** GitHub Release with all artifacts
attached. Nothing is published automatically — a maintainer reviews the draft
and publishes it.

## Prerequisites

- Write access to `OverlyCaffeinated/git_client`.
- Local tools: `git`, Rust 1.95+ with `cargo`, Node 20+ and `npm`, `python3` (for
  the YAML validation helper below, optional).
- The version must be identical in four tracked manifests:
  `Cargo.toml` (`[workspace.package] version`), `src-tauri/tauri.conf.json`,
  `ui/package.json`, and `vscode-ext/package.json`. The three lockfiles
  (`Cargo.lock`, `ui/package-lock.json`, `vscode-ext/package-lock.json`) are
  refreshed by the bump script.
- For local VSIX packaging: `npx` (ships with Node) fetches `@vscode/vsce`.
  Publishing to the Marketplace uses GitHub Actions Trusted Publishing (OIDC),
  not a stored token; see [Publishing to the Marketplace](#publishing-to-the-marketplace).

## Cutting a release

```bash
./scripts/bump-version.sh 0.2.0          # or 0.2.0-rc.1 for a prerelease
git diff                                 # review all seven changed files
git add Cargo.toml Cargo.lock \
        src-tauri/tauri.conf.json \
        ui/package.json ui/package-lock.json \
        vscode-ext/package.json vscode-ext/package-lock.json
git commit -m "Release v0.2.0"
git tag -a v0.2.0 -m "Release v0.2.0"
git push origin main --tags
```

The `Release` workflow then:

1. **verify** — checks that the tag version matches all four version files,
   installs UI/extension dependencies, runs both UI builds
   (`npm run build --prefix ui` and `npm run build:vscode --prefix ui`), the UI
   and VS Code extension tests, and `cargo test --workspace`. Broken VS Code
   builds therefore fail before the release matrix is started.
2. **publish-tauri** — builds four targets in parallel with
   `tauri-apps/tauri-action@v0` using the `cargo tauri` CLI:
   - `macos-latest` → `aarch64-apple-darwin` (`.dmg`, `.app`)
   - `macos-latest` → `x86_64-apple-darwin` (`.dmg`, `.app`)
   - `ubuntu-22.04` → `.deb`, `.rpm`, `.AppImage`
   - `windows-latest` → `.msi`, `*-setup.exe` (NSIS)
3. **publish-vscode** — builds five `.vsix` targets in parallel (`fail-fast:
   false`). Each leg compiles a release `git-rpc` for its Rust target, builds
   `ui/dist-vscode` and `vscode-ext`, copies the binary into `vscode-ext/bin/`,
   packages with `npx @vscode/vsce package --target <target>`, and uploads the
   `.vsix` as a CI artifact:
   - `darwin-arm64` (Rust `aarch64-apple-darwin`)
   - `darwin-x64` (Rust `x86_64-apple-darwin`)
   - `linux-x64` (Rust `x86_64-unknown-linux-gnu`)
   - `win32-x64` (Rust `x86_64-pc-windows-msvc`)
   - `linux-arm64` (Rust `aarch64-unknown-linux-gnu`, cross-linked with
     `gcc-aarch64-linux-gnu`; useful for Remote SSH / Dev Containers)

4. **attach-vsix** — waits for both publish jobs, downloads the five `.vsix`
   artifacts and calls `softprops/action-gh-release` **once** to attach them to
   the single Draft Release created by `publish-tauri`. Keeping this in one job
   avoids the draft race (and preserves the Tauri `releaseBody` warning).
5. **publish-marketplace** — runs **only when the Draft Release is published**
   (`release: types: [released]`) as the **latest** public, non-prerelease
   GitHub Release. It downloads the attached `.vsix` assets directly from that
   GitHub Release and publishes all platform-specific packages to the Visual
   Studio Marketplace in one `vsce publish --packagePath` call, authenticated
   with Trusted Publishing (OIDC). Pushing a tag never publishes to the
   Marketplace on its own.

All release-creation/upload steps are skipped when `dry_run` is enabled.

Separately, **CI** runs on every PR and push to `main`: the dual-host command
contract check, Rust tests and checks for the whole workspace, both UI builds
and tests, and the `vscode-ext` build and tests. The release `verify` job runs
the contract check too before building any artifacts.

## Smoke verification before publishing

Complete the repeatable dual-host checklist in [`VERIFYING.md`](VERIFYING.md)
for both the Tauri desktop app and a locally packaged `.vsix`, and attach the
signed-off results to the release review. Automated checks cover the shared
logic; the smoke checklist covers native dialogs, themes, rendering, external
change polling and orphan-process cleanup.

If the tag contains `-` (for example `v0.2.0-rc.1`), the draft is flagged as a
prerelease.

## Publishing the draft

1. Open **Releases** in the repository and find the Draft Release named
   `Git Client vX.Y.Z`.
2. Confirm all four Tauri installers **and** five `git-client-vX.Y.Z-<target>.vsix`
   assets are attached. A missing artifact usually means that matrix job failed —
   check the Actions run before publishing.
3. Click **Generate release notes**. Categories come from `.github/release.yml`
   (Features, Bug Fixes, Maintenance, Other Changes); PRs labelled
   `ignore-for-release` and bot-authored PRs are excluded.
4. Review the notes, leave **Set as the latest release** checked for a stable
   release, and click **Publish release**. Publishing a stable release as latest
   automatically triggers the `publish-marketplace` job in `release.yml` to
   download the release's `.vsix` assets and publish them to the Visual Studio
   Marketplace.

## Installing a VSIX

The `.vsix` files on the release are self-contained: each bundles the React UI
and a native `git-rpc` for its target. Pick the one matching your OS/CPU and
install it from the command line:

```bash
code --install-extension git-client-v0.2.0-darwin-arm64.vsix
# or download first, then point at the local file:
code --install-extension ~/Downloads/git-client-v0.2.0-win32-x64.vsix
```

Reload the VS Code window, then run **Overly Caffeinated Git: Open** from the
Command Palette or the SCM title bar. `linux-arm64` is intended for ARM Remote
SSH / Dev Containers hosts. To build a VSIX yourself, see the VS Code section of
[`README.md`](../README.md); no token is required for local packaging or
file-based installation.

## Publishing to the Marketplace

The `publish-marketplace` job publishes the five platform-specific `.vsix`
artifacts attached to a GitHub Release to the Visual Studio Marketplace **only
after a maintainer publishes the Draft Release** as the **latest** public,
non-prerelease release (`release: types: [released]`). Drafts, prereleases, and
older non-latest releases are skipped automatically.
It uses [Trusted Publishing](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#publish-with-github-actions-and-trusted-publishing)
(OIDC) rather than a Personal Access Token, because Azure DevOps global PATs
are being retired.

### One-time setup

1. Create the publisher `OverlyCaffeinatedLLC` (or claim it) on the
   [Marketplace publisher management page](https://marketplace.visualstudio.com/manage)
   and verify that `overly-caffeinated-git` / `Overly Caffeinated Git` are
   available. The publisher ID is immutable.
2. On that publisher, open **Trusted Publishing** and create a policy with:
   - **Repository owner:** `OverlyCaffeinated`
   - **Repository:** `git_client`
   - **Workflow:** `release.yml`
   - **Environment:** leave empty
3. The `publish-marketplace` job requests an OIDC token (`id-token: write`) and
   runs `npx @vscode/vsce@4 publish --packagePath vsix-artifacts/*.vsix
   --skip-duplicate --oidc` on Node 22. `@vscode/vsce` 4+ reads `TargetPlatform`
   from each VSIX, so a single call publishes all five targets for the version.

Prerelease tags (`vX.Y.Z-rc.1`) only produce a Draft Release: the Marketplace
accepts `major.minor.patch` versions only and rejects semver prerelease strings,
so `publish-marketplace` is skipped for those tags. To publish a pre-release
later, package a plain `major.minor.patch` version with `vsce package
--pre-release` and publish it with `--pre-release`.

`vscode-ext/package.json` carries the `icon`, `README.md`, `CHANGELOG.md`,
`LICENSE`, `repository`, `keywords`, and `galleryBanner` used for the listing.
`vsce publish --packagePath` uploads the prebuilt VSIXs as-is, so there is no
need to stage `bin/git-rpc` again. If you publish a single VSIX manually, use
the same form against the artifact:

```bash
npx --yes @vscode/vsce@4 publish --packagePath git-client-v0.2.0-linux-x64.vsix --oidc
```

For a manual publish outside GitHub Actions, a short-lived Marketplace PAT can
still be passed with `--pat` via `VSCE_PAT`, but Trusted Publishing is preferred.

## Testing the pipeline without a tag

Use **Actions → Release → Run workflow**:

- Leave `tag` empty to build the current ref.
- Tick `dry_run` to build both Tauri installers and `.vsix` files without
  creating or modifying a Release (artifact upload and `attach-vsix` are
  skipped).
- Supply `tag` (for example `v0.2.0`) to check out and verify that tag.

This is useful for validating a workflow change or testing a build target
before cutting a version.

## Desktop auto-updates (Tauri updater)

The Tauri desktop application checks for updates against the latest published
GitHub Release via `tauri-plugin-updater`:

```text
https://github.com/OverlyCaffeinated/git_client/releases/latest/download/latest.json
```

GitHub's `/releases/latest/download/latest.json` resolves only to the latest
**published, non-prerelease** release, so Draft Releases and `-rc` prereleases
never trigger updates until a stable release is published.

### One-time signing key setup

Tauri requires every updater bundle to be signed with a Minisign keypair
(separate from Apple Developer ID / Windows Authenticode signing):

1. Generate a keypair locally (never commit the private key):

   ```bash
   cargo tauri signer generate -w ~/.tauri/git-client.key
   ```

2. Paste the contents of `~/.tauri/git-client.key.pub` into
   `plugins.updater.pubkey` in `src-tauri/tauri.conf.json` and commit it.
3. Add repository secrets under **Settings → Secrets and variables → Actions**:

   | Secret | Purpose |
   | --- | --- |
   | `TAURI_SIGNING_PRIVATE_KEY` | Contents of `~/.tauri/git-client.key` |
   | `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | Password set during key generation (optional if blank) |

When `TAURI_SIGNING_PRIVATE_KEY` is configured, `tauri-apps/tauri-action` signs
all updater archives (`.app.tar.gz`, `.AppImage`, NSIS/MSI updater bundles, and
`.sig` files) and merges them into a single `latest.json` attached to the Draft
Release. If the secret is not yet set (for example during a dry run on a fork),
the workflow logs a warning and skips updater artifacts while still building the
standard installers.

## Unsigned builds and future signing

Today the bundles are **ad-hoc signed, not notarized**:

- **macOS**: `bundle.macOS.signingIdentity` is `"-"`, so Tauri signs the whole
  `.app` (including `_CodeSignature/CodeResources`) before making the DMG. This
  avoids macOS reporting the app as *damaged*. Gatekeeper still does not
  recognize an ad-hoc signature as a Developer ID, so on first launch choose
  **System Settings → Privacy & Security → Open Anyway**, or remove quarantine
  with `xattr -d com.apple.quarantine <app>`.
- **Windows**: SmartScreen will warn until the installer gains reputation.
- **Linux**: install with the distribution package manager; AppImage may need
  the FUSE runtime.

To sign/notarize later, add repository secrets and extend the workflow:

| Secret | Purpose |
| --- | --- |
| `APPLE_CERTIFICATE`, `APPLE_CERTIFICATE_PASSWORD` | Developer ID signing identity |
| `APPLE_SIGNING_IDENTITY`, `APPLE_TEAM_ID`, `APPLE_ID`, `APPLE_PASSWORD` | Notarization |
| `WINDOWS_CERTIFICATE`, `WINDOWS_CERTIFICATE_PASSWORD` | Authenticode signing |

`tauri-action` picks up the Apple and Windows signing environment variables
automatically when they are set.

## Troubleshooting

- **`tag does not match version files`** — run `./scripts/bump-version.sh`
  with the tag version and commit before tagging.
- **UI build hook fails in CI** — Tauri runs `beforeBuildCommand` from the
  frontend directory (`ui/`), which is why the configured command is plain
  `npm run build`; check that `ui/package-lock.json` is committed.
- **macOS Intel build fails** — it cross-compiles on `macos-latest`; confirm
  the `x86_64-apple-darwin` target was installed by the toolchain step.
- **VSIX is missing from the draft** — check the `VSIX <label>` matrix leg and
  then the `attach-vsix` job; a failed `git-rpc` cross-compile (especially
  `linux-arm64`), a `vsce` packaging error or a failed artifact download leaves
  no asset. `dry_run: true` intentionally skips all uploads.
- **Extension cannot find git-rpc** — the packaged VSIX carries `bin/git-rpc`;
  during F5 debugging the client falls back to `target/debug/git-rpc`, so run
  `cargo build -p git-rpc` first.
