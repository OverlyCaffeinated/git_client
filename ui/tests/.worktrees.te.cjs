"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// tests/worktrees.test.ts
var import_strict = __toESM(require("node:assert/strict"), 1);

// src/path.ts
function rootKey(value) {
  const trimmed = (value ?? "").trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const windows = /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\");
  return windows ? trimmed.toLowerCase() : trimmed;
}

// src/components/worktrees.ts
function includes(value, needle) {
  return !!value && value.toLowerCase().includes(needle);
}
function filterWorktrees(worktrees, filter) {
  const needle = filter.trim().toLowerCase();
  if (!needle) return worktrees;
  return worktrees.filter(
    (worktree2) => includes(worktree2.name, needle) || includes(worktree2.path, needle) || includes(worktree2.branch, needle)
  );
}
function defaultWorktreesExpanded(count, autoCollapseAbove) {
  return count > 1 && count <= autoCollapseAbove;
}
function isWorktreeOpen(worktree2, openPaths) {
  const key = rootKey(worktree2.path);
  return !!key && openPaths.some((path) => rootKey(path) === key);
}
function worktreeTooltip(worktree2) {
  const parts = [worktree2.path];
  if (worktree2.branch) parts.push(`branch ${worktree2.branch}`);
  else if (worktree2.isDetached) parts.push("detached HEAD");
  else if (worktree2.isBare) parts.push("bare");
  if (worktree2.headHash) parts.push(`HEAD ${worktree2.headHash.slice(0, 8)}`);
  if (worktree2.isLocked) parts.push("locked");
  if (worktree2.isPrunable) parts.push("directory missing");
  return parts.join(" \u2014 ");
}

// tests/worktrees.test.ts
function worktree(name, overrides = {}) {
  return {
    path: `/repos/project/${name}`,
    name,
    branch: `feature/${name}`,
    headHash: "abcdef1234567890abcdef1234567890abcdef12",
    isCurrent: false,
    isMain: false,
    isDetached: false,
    isBare: false,
    isLocked: false,
    isPrunable: false,
    ...overrides
  };
}
var main = worktree("project", { branch: "main", isMain: true, isCurrent: true });
var linked = worktree("auth worktree", { path: "/repos/project/auth worktree" });
var bare = worktree("bare.git", {
  branch: null,
  headHash: null,
  isBare: true,
  isDetached: false
});
import_strict.default.deepEqual(filterWorktrees([main, linked, bare], ""), [main, linked, bare]);
import_strict.default.deepEqual(filterWorktrees([main, linked, bare], "AUTH"), [linked]);
import_strict.default.deepEqual(filterWorktrees([main, linked], "feature/auth"), [linked]);
import_strict.default.deepEqual(filterWorktrees([main, linked], "/repos/project/auth"), [linked]);
import_strict.default.deepEqual(filterWorktrees([main, linked], "bare.git"), []);
import_strict.default.equal(defaultWorktreesExpanded(0, 100), false);
import_strict.default.equal(defaultWorktreesExpanded(1, 100), false);
import_strict.default.equal(defaultWorktreesExpanded(2, 100), true);
import_strict.default.equal(defaultWorktreesExpanded(101, 100), false);
import_strict.default.equal(isWorktreeOpen(linked, ["/repos/project/auth worktree/"]), true);
import_strict.default.equal(isWorktreeOpen(linked, ["/repos/project/project"]), false);
import_strict.default.equal(isWorktreeOpen(linked, []), false);
import_strict.default.equal(
  worktreeTooltip(main),
  "/repos/project/project \u2014 branch main \u2014 HEAD abcdef12"
);
var detached = worktree("detached", {
  branch: null,
  isDetached: true,
  isLocked: true,
  isPrunable: true
});
import_strict.default.equal(
  worktreeTooltip(detached),
  "/repos/project/detached \u2014 detached HEAD \u2014 HEAD abcdef12 \u2014 locked \u2014 directory missing"
);
import_strict.default.match(worktreeTooltip(bare), /bare/);
