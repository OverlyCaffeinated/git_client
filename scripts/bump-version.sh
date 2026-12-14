#!/usr/bin/env bash
# Set the release version in every file that carries it, refresh lockfiles,
# and print the exact commands to review, commit, tag and push.
#
# Usage: ./scripts/bump-version.sh 0.2.0 [or 0.2.0-rc.1]
set -euo pipefail

cd "$(dirname "$0")/.."

version="${1:-}"
if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
  echo "Usage: $0 X.Y.Z  (optionally X.Y.Z-prerelease)" >&2
  echo "Examples: 0.2.0, 0.2.0-rc.1, 1.0.0-beta.2+build.1 is not supported." >&2
  exit 1
fi

echo "Bumping version to $version"

# 1. Cargo workspace version — only the [workspace.package] section.
tmp="$(mktemp)"
awk -v version="$version" '
  /^\[workspace\.package\]/ { in_section = 1; print; next }
  /^\[/ { in_section = 0 }
  in_section && /^version[[:space:]]*=/ { print "version = \"" version "\""; next }
  { print }
' Cargo.toml > "$tmp"
mv "$tmp" Cargo.toml

# 2, 3 & 4. Tauri config and the two npm package manifests (preserve key order).
node -e '
  const fs = require("fs");
  const [file, version] = process.argv.slice(1);
  const json = JSON.parse(fs.readFileSync(file, "utf8"));
  json.version = version;
  fs.writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
' src-tauri/tauri.conf.json "$version"

node -e '
  const fs = require("fs");
  const [file, version] = process.argv.slice(1);
  const json = JSON.parse(fs.readFileSync(file, "utf8"));
  json.version = version;
  fs.writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
' ui/package.json "$version"

node -e '
  const fs = require("fs");
  const [file, version] = process.argv.slice(1);
  const json = JSON.parse(fs.readFileSync(file, "utf8"));
  json.version = version;
  fs.writeFileSync(file, JSON.stringify(json, null, 2) + "\n");
' vscode-ext/package.json "$version"

# Keep lockfiles in sync with the manifests.
echo "Refreshing lockfiles..."
cargo check --workspace >/dev/null
npm install --package-lock-only --prefix ui >/dev/null
npm install --package-lock-only --prefix vscode-ext >/dev/null

echo
echo "Version updated in:"
echo "  Cargo.toml"
echo "  src-tauri/tauri.conf.json"
echo "  ui/package.json"
echo "  vscode-ext/package.json"
echo "  Cargo.lock / ui/package-lock.json / vscode-ext/package-lock.json"
echo
echo "Review the diff, then run:"
echo "  git add Cargo.toml Cargo.lock src-tauri/tauri.conf.json ui/package.json ui/package-lock.json vscode-ext/package.json vscode-ext/package-lock.json"
echo "  git commit -m \"Release v$version\""
echo "  git tag -a v$version -m \"Release v$version\""
echo "  git push origin main --tags"
echo
echo "The Release workflow will build all targets and open a Draft Release."
