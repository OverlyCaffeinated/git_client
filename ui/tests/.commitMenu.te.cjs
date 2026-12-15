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

// tests/commitMenu.test.ts
var import_strict = __toESM(require("node:assert/strict"), 1);

// src/components/commitMenu.ts
var COMMIT_MENU_WIDTH = 230;
var COMMIT_MENU_HEIGHT = 360;
function clampCommitMenuPosition(x, y, viewportWidth, viewportHeight, width = COMMIT_MENU_WIDTH, height = COMMIT_MENU_HEIGHT) {
  return {
    left: Math.max(0, Math.min(x, Math.max(0, viewportWidth - width))),
    top: Math.max(0, Math.min(y, Math.max(0, viewportHeight - height)))
  };
}

// tests/commitMenu.test.ts
import_strict.default.equal(COMMIT_MENU_WIDTH, 230);
import_strict.default.equal(COMMIT_MENU_HEIGHT, 360);
import_strict.default.deepEqual(clampCommitMenuPosition(100, 120, 1280, 800), { left: 100, top: 120 });
import_strict.default.deepEqual(clampCommitMenuPosition(-20, -10, 1280, 800), { left: 0, top: 0 });
import_strict.default.deepEqual(clampCommitMenuPosition(1279, 799, 1280, 800), {
  left: 1280 - COMMIT_MENU_WIDTH,
  top: 800 - COMMIT_MENU_HEIGHT
});
import_strict.default.deepEqual(clampCommitMenuPosition(400, 300, 200, 150), { left: 0, top: 0 });
