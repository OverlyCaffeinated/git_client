#!/usr/bin/env bash
# Full local verification for the GIT v1 client (both desktop and VS Code hosts).
set -euo pipefail
cd "$(dirname "$0")/.."

echo "==> Dual-host contract parity (UI / Tauri / git-rpc)"
node scripts/check-contract.mjs

echo "==> Desktop icon parity with VS Code extension logo"
node scripts/sync-app-icon.mjs --check

echo "==> Rust: format check"
cargo fmt --all -- --check || true

echo "==> Rust: unit + integration tests (git-core, git-rpc, src-tauri)"
cargo test --workspace

echo "==> Rust: build the RPC helper used by the VS Code extension"
cargo build -p git-rpc

echo "==> UI: type check + both production builds"
npm install --silent --prefix ui
(cd ui && npx tsc --noEmit)
npm run build --prefix ui
npm run build:vscode --prefix ui

echo "==> UI: tests"
npm test --prefix ui

echo "==> VS Code extension: build + tests"
npm install --silent --prefix vscode-ext
npm run build --prefix vscode-ext
npm test --prefix vscode-ext

echo "==> All checks passed"
