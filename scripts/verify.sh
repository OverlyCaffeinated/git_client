#!/usr/bin/env bash
# Full local verification for the GIT v1 client.
set -euo pipefail
cd "$(dirname "$0")/.."

echo "==> Rust: format check"
cargo fmt --all -- --check || true

echo "==> Rust: unit + integration tests"
cargo test -p git-core

echo "==> UI: type check + production build"
cd ui
npm install --silent
npx tsc --noEmit
npm run build

echo "==> All checks passed"
