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

// tests/compare.test.ts
var import_strict = __toESM(require("node:assert/strict"), 1);

// src/compare.ts
function withThreeDot(request2, threeDot) {
  return { ...request2, threeDot };
}
function swapCompare(request2) {
  return {
    ...request2,
    base: request2.target,
    target: request2.base,
    baseLabel: request2.targetLabel,
    targetLabel: request2.baseLabel
  };
}

// tests/compare.test.ts
var request = {
  base: "base-oid",
  target: "target-oid",
  baseLabel: "main",
  targetLabel: "feature",
  threeDot: true
};
import_strict.default.deepEqual(withThreeDot(request, false), { ...request, threeDot: false });
import_strict.default.deepEqual(withThreeDot(request, true), request);
import_strict.default.equal(request.threeDot, true);
var swapped = swapCompare(request);
import_strict.default.equal(swapped.base, "target-oid");
import_strict.default.equal(swapped.target, "base-oid");
import_strict.default.equal(swapped.baseLabel, "feature");
import_strict.default.equal(swapped.targetLabel, "main");
import_strict.default.equal(swapped.threeDot, true, "swapping keeps the selected dot mode");
import_strict.default.equal(swapCompare(swapped).base, request.base, "swapping twice is a no-op");
import_strict.default.deepEqual(swapCompare(swapCompare(request)), request);
