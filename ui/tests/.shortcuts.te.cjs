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

// tests/shortcuts.test.ts
var import_strict = __toESM(require("node:assert/strict"), 1);

// src/hooks/shortcutPolicy.ts
var SHORTCUT_IDS = [
  "open",
  "refresh",
  "newTab",
  "closeTab",
  "newBranch",
  "jumpHead",
  "commit",
  "navigateUp",
  "navigateDown",
  "search",
  "toggleShortcuts",
  "escape"
];
var VSCODE_DISABLED = /* @__PURE__ */ new Set([
  "open",
  "refresh",
  "newTab",
  "closeTab",
  "newBranch",
  "jumpHead"
]);
function isShortcutEnabled(hostKind, id) {
  return hostKind !== "vscode" || !VSCODE_DISABLED.has(id);
}

// tests/shortcuts.test.ts
function main() {
  for (const id of SHORTCUT_IDS) {
    import_strict.default.equal(isShortcutEnabled("tauri", id), true, `tauri should keep ${id}`);
  }
  for (const id of ["open", "refresh", "newTab", "closeTab", "newBranch", "jumpHead"]) {
    import_strict.default.equal(isShortcutEnabled("vscode", id), false, `vscode must not hijack ${id}`);
  }
  for (const id of ["commit", "navigateUp", "navigateDown", "search", "toggleShortcuts", "escape"]) {
    import_strict.default.equal(isShortcutEnabled("vscode", id), true, `vscode should keep ${id}`);
  }
  import_strict.default.equal(new Set(SHORTCUT_IDS).size, SHORTCUT_IDS.length);
  console.log("shortcut policy tests passed");
}
main();
