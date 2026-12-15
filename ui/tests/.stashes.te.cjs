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

// tests/stashes.test.ts
var import_strict = __toESM(require("node:assert/strict"), 1);

// src/components/stashes.ts
function includes(value, needle) {
  return !!value && value.toLowerCase().includes(needle);
}
function filterStashes(stashes, filter) {
  const needle = filter.trim().toLowerCase();
  if (!needle) return stashes;
  return stashes.filter(
    (stash2) => includes(stash2.reference, needle) || includes(stash2.message, needle) || includes(stash2.branch, needle) || includes(stash2.shortHash, needle)
  );
}
function defaultStashesExpanded(count, autoCollapseAbove) {
  return count <= autoCollapseAbove;
}
function stashMessage(stash2) {
  const subject = stash2.message.trim();
  const message = subject.replace(/^(?:WIP on|On|index on)\s+[^:]+:\s*/, "").trim();
  return message || subject || "(no message)";
}
function relativeTime(timestamp, now2 = Date.now()) {
  if (!Number.isFinite(timestamp) || timestamp <= 0 || !Number.isFinite(now2)) return "unknown time";
  const seconds = Math.max(0, Math.floor((now2 - timestamp) / 1e3));
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} day${days === 1 ? "" : "s"} ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months} month${months === 1 ? "" : "s"} ago`;
  const years = Math.floor(days / 365);
  return `${years} year${years === 1 ? "" : "s"} ago`;
}
function stashTooltip(stash2, now2 = Date.now()) {
  const parts = [stash2.reference, stash2.message.trim() || "(no message)"];
  if (stash2.branch) parts.push(`on ${stash2.branch}`);
  parts.push(relativeTime(stash2.timestamp, now2));
  return parts.join(" \u2014 ");
}

// tests/stashes.test.ts
function stash(index, overrides = {}) {
  return {
    index,
    reference: `stash@{${index}}`,
    hash: "3774aca92ef3d14648e3f7fbd256a1c8cc307dbe",
    shortHash: "3774aca",
    message: `On main: named stash ${index}`,
    branch: "main",
    timestamp: 17e11,
    ...overrides
  };
}
var newest = stash(0, { message: "WIP on feature/auth: abc1234 work in progress", branch: "feature/auth" });
var older = stash(1);
var unnamed = stash(2, { message: "", branch: null });
import_strict.default.deepEqual(filterStashes([newest, older, unnamed], ""), [newest, older, unnamed]);
import_strict.default.deepEqual(filterStashes([newest, older], "STASH@{1}"), [older]);
import_strict.default.deepEqual(filterStashes([newest, older], "WORK IN"), [newest]);
import_strict.default.deepEqual(filterStashes([newest, older], "FEATURE/AUTH"), [newest]);
import_strict.default.deepEqual(filterStashes([newest, older], "3774ACA"), [newest, older]);
import_strict.default.deepEqual(filterStashes([newest, older], "nothing matches"), []);
import_strict.default.equal(defaultStashesExpanded(0, 100), true);
import_strict.default.equal(defaultStashesExpanded(1, 100), true);
import_strict.default.equal(defaultStashesExpanded(100, 100), true);
import_strict.default.equal(defaultStashesExpanded(101, 100), false);
import_strict.default.equal(stashMessage(older), "named stash 1");
import_strict.default.equal(stashMessage(newest), "abc1234 work in progress");
import_strict.default.equal(stashMessage(unnamed), "(no message)");
var now = 170000012e4;
import_strict.default.equal(relativeTime(now - 3e4, now), "just now");
import_strict.default.equal(relativeTime(now - 12e4, now), "2 minutes ago");
import_strict.default.equal(relativeTime(now - 36e5, now), "1 hour ago");
import_strict.default.equal(relativeTime(now - 1728e5, now), "2 days ago");
import_strict.default.equal(relativeTime(0, now), "unknown time");
import_strict.default.equal(
  stashTooltip(newest, now),
  "stash@{0} \u2014 WIP on feature/auth: abc1234 work in progress \u2014 on feature/auth \u2014 2 minutes ago"
);
