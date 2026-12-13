# Releasing Git Client

Releases are produced by GitHub Actions. Pushing a semver tag builds native
installers for macOS (Apple Silicon + Intel), Linux x86_64 and Windows x86_64,
and opens a **Draft** GitHub Release with the artifacts attached. Nothing is
published automatically — a maintainer reviews the draft and publishes it.

## Prerequisites

- Write access to `OverlyCaffeinated/git_client`.
- Local tools: `git`, Rust 1.95+ with `cargo`, Node 20+ and `npm`, `python3` (for
  the YAML validation helper below, optional).
- The version must be identical in three tracked files:
  `Cargo.toml` (`[workspace.package] version`), `src-tauri/tauri.conf.json`, and
  `ui/package.json`. Both lockfiles (`Cargo.lock`, `ui/package-lock.json`) are
  refreshed by the bump script.

## Cutting a release

```bash
./scripts/bump-version.sh 0.2.0          # or 0.2.0-rc.1 for a prerelease
git diff                                 # review all five changed files
git add Cargo.toml Cargo.lock \
        src-tauri/tauri.conf.json \
        ui/package.json ui/package-lock.json
git commit -m "Release v0.2.0"
git tag -a v0.2.0 -m "Release v0.2.0"
git push origin main --tags
```

The `Release` workflow then:

1. **verify** — checks that the tag version matches all three version files,
   installs UI/Rust dependencies, runs `npm run build --prefix ui`,
   `npm test --prefix ui`, and `cargo test --workspace`.
2. **publish-tauri** — builds four targets in parallel with
   `tauri-apps/tauri-action@v0` using the `cargo tauri` CLI:
   - `macos-latest` → `aarch64-apple-darwin` (`.dmg`, `.app`)
   - `macos-latest` → `x86_64-apple-darwin` (`.dmg`, `.app`)
   - `ubuntu-22.04` → `.deb`, `.rpm`, `.AppImage`
   - `windows-latest` → `.msi`, `*-setup.exe` (NSIS)

If the tag contains `-` (for example `v0.2.0-rc.1`), the draft is flagged as a
prerelease.

## Publishing the draft

1. Open **Releases** in the repository and find the Draft Release named
   `Git Client vX.Y.Z`.
2. Confirm all four targets uploaded installers. A missing artifact usually
   means that matrix job failed — check the Actions run before publishing.
3. Click **Generate release notes**. Categories come from `.github/release.yml`
   (Features, Bug Fixes, Maintenance, Other Changes); PRs labelled
   `ignore-for-release` and bot-authored PRs are excluded.
4. Review the notes and click **Publish release**.

## Testing the pipeline without a tag

Use **Actions → Release → Run workflow**:

- Leave `tag` empty to build the current ref.
- Tick `dry_run` to build bundles without creating or modifying a Release.
- Supply `tag` (for example `v0.2.0`) to check out and verify that tag.

This is useful for validating a workflow change or testing a build target
before cutting a version.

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
