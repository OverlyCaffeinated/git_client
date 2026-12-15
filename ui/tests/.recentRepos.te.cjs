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

// tests/recentRepos.test.ts
var import_strict = __toESM(require("node:assert/strict"), 1);

// src/path.ts
function rootKey(value) {
  const trimmed = (value ?? "").trim().replace(/[\\/]+$/, "");
  if (!trimmed) return "";
  const windows = /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\");
  return windows ? trimmed.toLowerCase() : trimmed;
}

// src/components/recentRepos.ts
var MAX_RECENT_REPOS = 12;
function baseName(path) {
  const trimmed = path.trim().replace(/[\\/]+$/, "");
  return trimmed.split(/[\\/]/).pop()?.trim() || trimmed || path;
}
function readEntry(value) {
  if (typeof value === "string") {
    const path2 = value.trim();
    return path2 ? { path: path2, name: baseName(path2), lastOpenedAt: 0 } : null;
  }
  if (!value || typeof value !== "object") return null;
  const raw = value;
  if (typeof raw.path !== "string" || !raw.path.trim()) return null;
  const path = raw.path.trim();
  const name = typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : baseName(path);
  const lastOpenedAt = typeof raw.lastOpenedAt === "number" && Number.isFinite(raw.lastOpenedAt) ? raw.lastOpenedAt : 0;
  return { path, name, lastOpenedAt };
}
function normalize(list2) {
  const seen = /* @__PURE__ */ new Set();
  const result = [];
  for (const item of list2) {
    const key = rootKey(item.path);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(item);
  }
  return result.slice(0, MAX_RECENT_REPOS);
}
function parseRecentRepos(raw) {
  if (!raw) return [];
  let value;
  try {
    value = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  const entries = [];
  for (const item of value) {
    const entry = readEntry(item);
    if (entry) entries.push(entry);
  }
  return normalize(entries);
}
function addRecentRepo(list2, path, name, now = Date.now()) {
  const trimmed = path.trim();
  const key = rootKey(trimmed);
  if (!key) return normalize(list2);
  const entry = {
    path: trimmed,
    name: name.trim() || baseName(trimmed),
    lastOpenedAt: now
  };
  return normalize([entry, ...list2]);
}
function removeRecentRepo(list2, path) {
  const key = rootKey(path);
  if (!key) return list2;
  return list2.filter((item) => rootKey(item.path) !== key);
}
function serializeRecentRepos(list2) {
  return JSON.stringify(normalize(list2));
}

// tests/recentRepos.test.ts
function repo(path, name, lastOpenedAt) {
  return { path, name, lastOpenedAt };
}
var list = addRecentRepo([], "/repos/alpha", "alpha", 100);
list = addRecentRepo(list, "/repos/beta", "beta", 200);
list = addRecentRepo(list, "/repos/gamma", "gamma", 300);
import_strict.default.deepEqual(
  list.map((item) => item.name),
  ["gamma", "beta", "alpha"]
);
list = addRecentRepo(list, "/repos/alpha", "alpha renamed", 400);
import_strict.default.deepEqual(
  list.map((item) => item.name),
  ["alpha renamed", "gamma", "beta"]
);
import_strict.default.equal(list[0].lastOpenedAt, 400);
import_strict.default.equal(list.length, 3);
var deduped = addRecentRepo([repo("/repos/beta/", "beta", 200)], "/repos/beta", "Beta", 300);
import_strict.default.equal(deduped.length, 1);
import_strict.default.equal(deduped[0].name, "Beta");
import_strict.default.equal(deduped[0].lastOpenedAt, 300);
deduped = addRecentRepo(
  [repo("C:\\Repos\\App", "app", 200)],
  "c:\\repos\\app\\",
  "App",
  300
);
import_strict.default.equal(deduped.length, 1);
import_strict.default.equal(deduped[0].path, "c:\\repos\\app\\");
var capped = [];
for (let index = 0; index < MAX_RECENT_REPOS + 4; index += 1) {
  capped = addRecentRepo(capped, `/repos/repo-${index}`, `repo-${index}`, index);
}
import_strict.default.equal(capped.length, MAX_RECENT_REPOS);
import_strict.default.equal(capped[0].name, `repo-${MAX_RECENT_REPOS + 3}`);
import_strict.default.equal(capped[capped.length - 1].name, "repo-4");
import_strict.default.equal(capped.some((item) => item.name === "repo-3"), false);
var remaining = removeRecentRepo(list, "/repos/beta/");
import_strict.default.deepEqual(
  remaining.map((item) => item.name),
  ["alpha renamed", "gamma"]
);
import_strict.default.deepEqual(removeRecentRepo(list, "/repos/not-open"), list);
import_strict.default.deepEqual(removeRecentRepo(list, ""), list);
var serialized = serializeRecentRepos(list);
import_strict.default.deepEqual(parseRecentRepos(serialized), list);
import_strict.default.deepEqual(parseRecentRepos(null), []);
import_strict.default.deepEqual(parseRecentRepos(""), []);
import_strict.default.deepEqual(parseRecentRepos("{not json"), []);
import_strict.default.deepEqual(parseRecentRepos("null"), []);
import_strict.default.deepEqual(parseRecentRepos("{}"), []);
import_strict.default.deepEqual(parseRecentRepos('"a string"'), []);
import_strict.default.deepEqual(parseRecentRepos('[1, null, {}, {"path": ""}]'), []);
import_strict.default.deepEqual(parseRecentRepos(JSON.stringify(["/repos/legacy/", 42, null])), [
  repo("/repos/legacy/", "legacy", 0)
]);
import_strict.default.deepEqual(parseRecentRepos(JSON.stringify([{ path: "/repos/old", name: "Old" }])), [
  repo("/repos/old", "Old", 0)
]);
import_strict.default.deepEqual(
  parseRecentRepos(
    JSON.stringify([
      repo("/repos/a/", "a", 20),
      repo("/repos/a", "a again", 10),
      repo("/repos/b", "b", 5)
    ])
  ),
  [repo("/repos/a/", "a", 20), repo("/repos/b", "b", 5)]
);
console.log("recentRepos: ok");
