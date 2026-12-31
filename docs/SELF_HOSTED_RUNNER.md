# Local self-hosted GitHub Actions runner (GIT-104)

`docker/github-runner/` runs an **ephemeral, non-root** `actions/runner` container
on local Linux hardware (workstation, homelab, or NixOS host). It can run all
four `.github/workflows/ci.yml` jobs (`contract`, `rust`, `ui`, `vscode-ext`)
and report check statuses back to GitHub without consuming GitHub-hosted
minutes.

The image preinstalls the Rust stable toolchain, Node.js 22, `git`, and the
WebKitGTK/GLib stack required to compile `src-tauri`, so CI jobs do not need to
`apt-get` packages on every run. It supports both `linux/amd64` and
`linux/arm64`.

> **Public repository warning:** This repository is public. Follow GitHub's
> [security guidance for self-hosted runners](https://docs.github.com/en/actions/hosting-your-own-runners/managing-self-hosted-runners/about-self-hosted-runners#self-hosted-runner-security-with-public-repositories):
> require maintainer approval for first-time contributors and fork PRs in
> **Settings → Actions → General**, never expose the host Docker socket to the
> runner, and keep the runner ephemeral and non-root (both enforced here).

## 1. Create a token

Create a **fine-grained personal access token** with minimal scopes:

- **Repository runner:** Settings → Developer settings → Personal access tokens
  → Fine-grained tokens → **Administration: Read & write** for
  `OverlyCaffeinated/git_client`.
- **Organization runner:** **Self-hosted runners: Read & write** organization
  permission (or a GitHub App installation token with the same permission).

The token is used only to obtain short-lived (~1 hour) runner registration and
removal tokens; it is passed as an environment variable at container start and
is never baked into the image or committed. The entrypoint moves it to an
unexported shell variable and unsets `GITHUB_TOKEN` immediately, so workflow
jobs never inherit the admin-scoped token. Treat it like a password and rotate
it periodically.

## 2. Configure `.env`

```bash
cd docker/github-runner
cp .env.example .env
```

Edit `.env` (gitignored) and set `GITHUB_TOKEN` plus **exactly one** of:

- `REPO_URL=https://github.com/OverlyCaffeinated/git_client` — runner registered
  on the repository, or
- `ORG_URL=https://github.com/OverlyCaffeinated` — runner registered on the org.

Optional settings: `RUNNER_NAME` (a prefix; the entrypoint appends the short
container hostname so sibling containers never evict each other via
`--replace`), `RUNNER_LABELS` (additive; the runner always carries
`self-hosted`, `linux`, and `x64`/`arm64`), and `GITHUB_API_URL` for GitHub
Enterprise Server (auto-derived as `https://<host>/api/v3` from `REPO_URL` or
`ORG_URL` when omitted).

This compose stack is designed for a **single runner replica**: the named cache
volumes (`cargo-target`, `runner-work/_tool`, etc.) are shared by the service.
For multiple concurrent runners, use separate compose projects (or distinct
volume names) so builds and tool caches do not contend.

## 3. Start the runner

From the repository root:

```bash
docker compose -f docker/github-runner/docker-compose.yml up -d --build
```

The entrypoint requests a fresh registration token on every start, configures
`--ephemeral --replace --unattended`, and runs one job per container lifetime.
`restart: unless-stopped` immediately starts a new container (and re-registers)
after each ephemeral job finishes. On each start, the entrypoint removes
leftover job workspaces from `$RUNNER_WORKDIR` while preserving `_tool`, so
ephemeral jobs stay clean.

Named volumes persist `~/.cargo/registry`, `~/.cargo/git`, `CARGO_TARGET_DIR`,
`~/.npm`, and the runner tool cache (`_work/_tool`) across jobs so subsequent
CI runs are fast. To clear caches:
`docker compose -f docker/github-runner/docker-compose.yml down -v`.

## 4. Route CI to the runner

Setting a single repository variable sends all four `ci.yml` jobs to the local
runner; deleting it restores `ubuntu-latest` with no code changes:

```bash
gh variable set CI_RUNNER --repo OverlyCaffeinated/git_client --body self-hosted
# to switch back:
gh variable delete CI_RUNNER --repo OverlyCaffeinated/git_client
```

`vars.CI_RUNNER` is a **single label string** (not a JSON array), so `self-hosted`
matches the runner's `self-hosted` and `linux` labels. The `rust` job's
`sudo apt-get` step is skipped when `runner.environment != 'github-hosted'`
because those libraries are already in the image.

`release.yml` macOS and Windows jobs still require their native OS runners;
this container only serves Linux CI.

## 5. Verify

1. GitHub → **Settings → Actions → Runners** (or org-level Runners) shows
   `<RUNNER_NAME>-<container-id>` as **Idle** with labels `self-hosted`,
   `linux`, `x64`/`arm64`.
2. Open or push to a PR: `contract`, `rust`, `ui`, and `vscode-ext` all run on
   the local runner and report green check statuses back to GitHub.
3. `docker compose -f docker/github-runner/docker-compose.yml logs -f` shows
   registration, job execution, and deregistration.

## 6. Stop and deregister

```bash
docker compose -f docker/github-runner/docker-compose.yml down
```

`down` sends `SIGTERM`, which triggers the entrypoint's cleanup trap to request
a removal token and call `config.sh remove`, so no stale offline runners
accumulate in GitHub Settings. If the token was revoked, GitHub expires any
unused removal token after ~1 hour, so you can also delete a leftover runner
manually in Settings → Actions → Runners.

## Optional: `act` for ad-hoc local runs

[`nektos/act`](https://github.com/nektos/act) (`act pull_request`) can execute
workflow jobs directly on your host with no runner registration or GitHub
token scopes. It is handy for quick local debugging, but it does **not** report
check statuses back to GitHub PRs and requires its own container image with the
same GTK/Rust/Node toolchain.

## Troubleshooting

- **Runner never appears as Idle:** check `docker compose logs` for token scope
  errors (`403` usually means missing Administration / Self-hosted runners
  permission), and confirm only one of `REPO_URL`/`ORG_URL` is set.
- **Job fails on missing shared library:** confirm the image was rebuilt after
  dependency changes (`docker compose build --no-cache`) and the required dev
  package is listed in `docker/github-runner/Dockerfile`.
- **Stale Offline runner:** remove it in GitHub Settings; the entrypoint also
  removes any leftover `.runner` configuration before re-registering.
- **ARM host:** BuildKit selects the matching `actions-runner-linux-arm64`
  tarball and verifies its SHA-256 checksum automatically.
