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

// tests/operation.test.ts
var import_strict = __toESM(require("node:assert/strict"), 1);

// src/operation.ts
function operationLabel(operation) {
  switch (operation) {
    case "merge":
      return "Merge";
    case "rebase":
      return "Rebase";
    case "cherryPick":
      return "Cherry-pick";
    case "revert":
      return "Revert";
  }
}
function conflictCount(status2) {
  if (!status2) return 0;
  return new Set(
    [...status2.staged, ...status2.unstaged, ...status2.untracked].filter((file) => file.status === "conflict").map((file) => file.path)
  ).size;
}

// tests/operation.test.ts
var status = (partial) => ({
  staged: [],
  unstaged: [],
  untracked: [],
  hasConflicts: false,
  ...partial
});
import_strict.default.equal(operationLabel("merge"), "Merge");
import_strict.default.equal(operationLabel("rebase"), "Rebase");
import_strict.default.equal(operationLabel("cherryPick"), "Cherry-pick");
import_strict.default.equal(operationLabel("revert"), "Revert");
import_strict.default.equal(conflictCount(null), 0);
import_strict.default.equal(
  conflictCount(
    status({
      staged: [{ path: "a", oldPath: null, status: "conflict" }],
      unstaged: [{ path: "b", oldPath: null, status: "conflict" }],
      hasConflicts: true
    })
  ),
  2
);
import_strict.default.equal(
  conflictCount(
    status({
      staged: [{ path: "dup", oldPath: null, status: "conflict" }],
      unstaged: [{ path: "dup", oldPath: null, status: "conflict" }],
      hasConflicts: true
    })
  ),
  1
);
import_strict.default.equal(
  conflictCount(
    status({
      staged: [{ path: "c", oldPath: null, status: "modified" }],
      hasConflicts: false
    })
  ),
  0
);
