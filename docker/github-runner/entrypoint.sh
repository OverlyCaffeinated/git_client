#!/usr/bin/env bash
# GIT-104 — register an ephemeral GitHub Actions runner on startup, run one job,
# and cleanly deregister on SIGTERM/SIGINT or after the job completes.
set -euo pipefail

RUNNER_ROOT="${RUNNER_ROOT:-/home/runner/actions-runner}"
RUNNER_WORKDIR="${RUNNER_WORKDIR:-/home/runner/_work}"
RUNNER_NAME="${RUNNER_NAME:-git-client-runner}"
RUNNER_LABELS="${RUNNER_LABELS:-self-hosted,linux}"
GITHUB_TOKEN="${GITHUB_TOKEN:-}"
REPO_URL="${REPO_URL:-}"
ORG_URL="${ORG_URL:-}"
GITHUB_API_URL="${GITHUB_API_URL:-https://api.github.com}"

log() { printf '[runner] %s\n' "$*"; }
die() { printf '[runner] ERROR: %s\n' "$*" >&2; exit 1; }

if [[ -z "$GITHUB_TOKEN" ]]; then
  die "GITHUB_TOKEN is required (fine-grained PAT or GitHub App installation token)."
fi
if [[ -n "$REPO_URL" && -n "$ORG_URL" ]]; then
  die "Set either REPO_URL or ORG_URL, not both."
fi
if [[ -z "$REPO_URL" && -z "$ORG_URL" ]]; then
  die "Set REPO_URL (repository runner) or ORG_URL (organization runner)."
fi

# REPO_URL: https://github.com/owner/repo(.git)? ; ORG_URL: https://github.com/org
TARGET_URL="${ORG_URL:-$REPO_URL}"
TARGET_URL="${TARGET_URL%/}"
TARGET_URL="${TARGET_URL%.git}"
case "$TARGET_URL" in
  https://github.com/*)
    SLUG="${TARGET_URL#https://github.com/}"
    if [[ -n "$ORG_URL" ]]; then
      API_SCOPE="orgs/$SLUG"
    else
      if [[ "$SLUG" != */* || "$SLUG" == */ ]]; then
        die "REPO_URL must be https://github.com/<owner>/<repo>."
      fi
      API_SCOPE="repos/$SLUG"
    fi
    ;;
  *) die "REPO_URL/ORG_URL must start with https://github.com/." ;;
esac

if [[ ! -x "$RUNNER_ROOT/config.sh" || ! -x "$RUNNER_ROOT/run.sh" ]]; then
  die "GitHub Actions runner scripts not found in $RUNNER_ROOT."
fi

# Registration and removal tokens are short-lived (~1 hour), so request a fresh
# one on every container start rather than baking any token into the image.
fetch_token() {
  local kind="$1" token
  token="$(curl -fsS -X POST \
    -H "Accept: application/vnd.github+json" \
    -H "Authorization: Bearer ${GITHUB_TOKEN}" \
    -H "X-GitHub-Api-Version: 2022-11-28" \
    "${GITHUB_API_URL%/}/${API_SCOPE}/actions/runners/${kind}-token" \
    | jq -r '.token // empty')"
  if [[ -z "$token" || "$token" == "null" ]]; then
    log "WARNING: could not obtain a ${kind} token from GitHub."
    return 1
  fi
  printf '%s' "$token"
}

deregister() {
  if [[ ! -f "$RUNNER_ROOT/.runner" ]]; then
    return 0
  fi
  local removal_token
  if removal_token="$(fetch_token removal)"; then
    if (cd "$RUNNER_ROOT" && ./config.sh remove --unattended --token "$removal_token"); then
      log "Runner deregistered from GitHub."
    else
      log "WARNING: config.sh remove failed; removal token expires in ~1 hour."
    fi
  else
    log "WARNING: skipping deregistration; removal token expires in ~1 hour."
  fi
}

CHILD_PID=""
cleanup() {
  trap - TERM INT
  log "Shutting down runner..."
  if [[ -n "$CHILD_PID" ]] && kill -0 "$CHILD_PID" 2>/dev/null; then
    kill -TERM "$CHILD_PID" 2>/dev/null || true
    wait "$CHILD_PID" 2>/dev/null || true
  fi
  deregister || true
}

trap cleanup TERM INT

cd "$RUNNER_ROOT"

# A stale config from an interrupted container should be removed before we
# register a fresh ephemeral session.
if [[ -f .runner ]]; then
  log "Found stale runner configuration; removing before re-registration."
  deregister
fi

REGISTRATION_TOKEN="$(fetch_token registration)" \
  || die "Registration failed. Check GITHUB_TOKEN scopes and REPO_URL/ORG_URL."

log "Registering ephemeral runner '${RUNNER_NAME}' (${API_SCOPE})..."
./config.sh \
  --unattended \
  --url "$TARGET_URL" \
  --token "$REGISTRATION_TOKEN" \
  --name "$RUNNER_NAME" \
  --labels "$RUNNER_LABELS" \
  --work "$RUNNER_WORKDIR" \
  --ephemeral \
  --replace

log "Runner registered; waiting for a job..."
./run.sh &
CHILD_PID=$!

set +e
wait "$CHILD_PID"
STATUS=$?
set -e
CHILD_PID=""

# --ephemeral removes the runner config after a job; when SIGTERM interrupts a
# running job, cleanup above deregisters it instead so no offline runner lingers.
deregister
log "Runner exited with status ${STATUS}."
exit "$STATUS"
