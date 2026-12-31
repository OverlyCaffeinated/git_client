#!/usr/bin/env bash
# GIT-104 — register an ephemeral GitHub Actions runner on startup, run one job,
# and cleanly deregister on SIGTERM/SIGINT or after the job completes.
set -euo pipefail

RUNNER_ROOT="${RUNNER_ROOT:-/home/runner/actions-runner}"
RUNNER_WORKDIR="${RUNNER_WORKDIR:-/home/runner/_work}"
RUNNER_NAME="${RUNNER_NAME:-git-client-runner}"
RUNNER_LABELS="${RUNNER_LABELS:-self-hosted,linux}"
# Move the admin-scoped PAT out of the exported environment immediately so no
# workflow step launched by ./run.sh can inherit it (GIT-104 review).
RUNNER_AUTH_TOKEN="${GITHUB_TOKEN:-}"
unset GITHUB_TOKEN
REPO_URL="${REPO_URL:-}"
ORG_URL="${ORG_URL:-}"
GITHUB_API_URL="${GITHUB_API_URL:-https://api.github.com}"

log() { printf '[runner] %s\n' "$*"; }
die() { printf '[runner] ERROR: %s\n' "$*" >&2; exit 1; }

if [[ -z "$RUNNER_AUTH_TOKEN" ]]; then
  die "GITHUB_TOKEN is required (fine-grained PAT or GitHub App installation token)."
fi
if [[ -n "$REPO_URL" && -n "$ORG_URL" ]]; then
  die "Set either REPO_URL or ORG_URL, not both."
fi
if [[ -z "$REPO_URL" && -z "$ORG_URL" ]]; then
  die "Set REPO_URL (repository runner) or ORG_URL (organization runner)."
fi

# REPO_URL: https://<host>/<owner>/<repo>(.git)? ; ORG_URL: https://<host>/<org>
# Works with github.com and GitHub Enterprise Server hosts alike.
TARGET_URL="${ORG_URL:-$REPO_URL}"
TARGET_URL="${TARGET_URL%/}"
TARGET_URL="${TARGET_URL%.git}"
case "$TARGET_URL" in
  https://*)
    HOST_AND_PATH="${TARGET_URL#https://}"
    HOST="${HOST_AND_PATH%%/*}"
    SLUG="${HOST_AND_PATH#*/}"
    if [[ -z "$HOST" || "$SLUG" == "$HOST_AND_PATH" || "$SLUG" == */ ]]; then
      die "REPO_URL/ORG_URL must be https://<host>/<owner>/<repo> or https://<host>/<org>."
    fi
    if [[ -n "$ORG_URL" ]]; then
      if [[ "$SLUG" == */* ]]; then
        die "ORG_URL must be https://<host>/<org>."
      fi
      API_SCOPE="orgs/$SLUG"
    else
      if [[ "$SLUG" != */* ]]; then
        die "REPO_URL must be https://<host>/<owner>/<repo>."
      fi
      API_SCOPE="repos/$SLUG"
    fi
    # GHES API lives at https://<host>/api/v3 unless overridden explicitly.
    if [[ "$HOST" != "github.com" && "$GITHUB_API_URL" == "https://api.github.com" ]]; then
      GITHUB_API_URL="https://${HOST}/api/v3"
    fi
    ;;
  *) die "REPO_URL/ORG_URL must be an https:// GitHub URL." ;;
esac

# Distinct default names avoid --replace evicting sibling containers if someone
# scales the compose service; RUNNER_NAME remains the human-readable prefix.
EFFECTIVE_RUNNER_NAME="${RUNNER_NAME}-${HOSTNAME:0:12}"

if [[ ! -x "$RUNNER_ROOT/config.sh" || ! -x "$RUNNER_ROOT/run.sh" ]]; then
  die "GitHub Actions runner scripts not found in $RUNNER_ROOT."
fi

# Registration and removal tokens are short-lived (~1 hour), so request a fresh
# one on every container start rather than baking any token into the image.
fetch_token() {
  local kind="$1" token
  token="$(curl -fsS -X POST \
    -H "Accept: application/vnd.github+json" \
    -H "Authorization: Bearer ${RUNNER_AUTH_TOKEN}" \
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
CLEANED_UP=0
cleanup() {
  trap - TERM INT
  CLEANED_UP=1
  log "Shutting down runner..."
  if [[ -n "$CHILD_PID" ]] && kill -0 "$CHILD_PID" 2>/dev/null; then
    kill -TERM "$CHILD_PID" 2>/dev/null || true
    wait "$CHILD_PID" 2>/dev/null || true
  fi
  deregister || true
}

trap cleanup TERM INT

cd "$RUNNER_ROOT"

# Clear leftover job workspaces from the previous ephemeral run while keeping
# _tool (actions/setup-node and rust tool caches) for fast subsequent jobs.
if [[ -d "$RUNNER_WORKDIR" ]]; then
  find "$RUNNER_WORKDIR" -mindepth 1 -maxdepth 1 ! -name '_tool' -exec rm -rf -- {} +
fi

# A stale config from an interrupted container should be removed before we
# register a fresh ephemeral session.
if [[ -f .runner ]]; then
  log "Found stale runner configuration; removing before re-registration."
  deregister
fi

REGISTRATION_TOKEN="$(fetch_token registration)" \
  || die "Registration failed. Check GITHUB_TOKEN scopes and REPO_URL/ORG_URL."

log "Registering ephemeral runner '${EFFECTIVE_RUNNER_NAME}' (${API_SCOPE})..."
./config.sh \
  --unattended \
  --url "$TARGET_URL" \
  --token "$REGISTRATION_TOKEN" \
  --name "$EFFECTIVE_RUNNER_NAME" \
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
if (( CLEANED_UP == 0 )); then
  deregister
fi
log "Runner exited with status ${STATUS}."
exit "$STATUS"
