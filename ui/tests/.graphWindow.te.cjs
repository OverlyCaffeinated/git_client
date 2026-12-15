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

// tests/graphWindow.test.ts
var import_strict = __toESM(require("node:assert/strict"), 1);

// src/components/graphWindow.ts
function computeWindowBounds(total, scrollTop, viewportHeight, overscan, rowHeight) {
  if (total <= 0 || rowHeight <= 0) return { start: 0, end: 0 };
  const start = Math.min(total, Math.max(0, Math.floor(scrollTop / rowHeight) - overscan));
  const end = Math.min(total, Math.ceil((scrollTop + viewportHeight) / rowHeight) + overscan);
  return { start, end: Math.max(start, end) };
}
function windowRowTop(index2, start, rowHeight) {
  return (index2 - start) * rowHeight;
}
function rowCenterY(index2, start, rowHeight) {
  return windowRowTop(index2, start, rowHeight) + rowHeight / 2;
}
function edgeTargetY(targetIndex, start, rowHeight, missingParentY) {
  if (targetIndex === void 0) return missingParentY;
  return rowCenterY(targetIndex, start, rowHeight);
}
function edgeIntersectsWindow(sourceIndex, targetIndex, start, end) {
  if (targetIndex === void 0) return sourceIndex >= start && sourceIndex < end;
  return sourceIndex < end && targetIndex >= start;
}
function indexRowsByHash(allRows) {
  const index2 = /* @__PURE__ */ new Map();
  allRows.forEach((row2, position) => index2.set(row2.hash, position));
  return index2;
}
function visibleEdges(allRows, start, end, rowIndexByHash = indexRowsByHash(allRows)) {
  const edges = [];
  for (let sourceIndex = 0; sourceIndex < allRows.length && sourceIndex < end; sourceIndex += 1) {
    const row2 = allRows[sourceIndex];
    if (!row2) continue;
    (row2.connections ?? []).forEach((connection, edgeIndex) => {
      const targetIndex = rowIndexByHash.get(connection.toHash);
      if (!edgeIntersectsWindow(sourceIndex, targetIndex, start, end)) return;
      edges.push({
        sourceIndex,
        edgeIndex,
        toHash: connection.toHash,
        toLane: connection.toLane,
        kind: connection.kind,
        targetIndex
      });
    });
  }
  return edges;
}
function fitPillLabel(label, maxWidth, charWidth = 5.6, padding = 12) {
  const capacity = Math.max(1, Math.floor((maxWidth - padding) / charWidth));
  const fitted2 = label.length <= capacity ? label : capacity > 1 ? `${label.slice(0, capacity - 1)}\u2026` : "\u2026";
  return {
    label: fitted2,
    width: Math.max(34, Math.min(maxWidth, fitted2.length * charWidth + padding))
  };
}

// tests/graphWindow.test.ts
function row(hash, lane, parents) {
  return {
    hash,
    lane,
    colorIndex: lane,
    connections: parents.map(([toHash, toLane], index2) => ({
      toHash,
      toLane,
      kind: index2 === 0 ? "direct" : "merge"
    }))
  };
}
import_strict.default.deepEqual(computeWindowBounds(100, 28 * 10, 56, 2, 28), { start: 8, end: 14 });
import_strict.default.deepEqual(computeWindowBounds(3, 0, 1e3, 8, 28), { start: 0, end: 3 });
import_strict.default.deepEqual(computeWindowBounds(0, 0, 600, 8, 28), { start: 0, end: 0 });
import_strict.default.deepEqual(computeWindowBounds(3, 14e3, 600, 8, 28), { start: 3, end: 3 });
import_strict.default.equal(windowRowTop(0, 0, 28), 0);
import_strict.default.equal(windowRowTop(5, 3, 28), 2 * 28);
import_strict.default.equal(rowCenterY(5, 3, 28), 2 * 28 + 14);
import_strict.default.equal(rowCenterY(1, 3, 28), -2 * 28 + 14);
import_strict.default.equal(rowCenterY(0, 0, 28), 14);
import_strict.default.equal(edgeTargetY(3, 0, 28, 42), 3 * 28 + 14);
import_strict.default.equal(edgeTargetY(6, 2, 28, 42), 4 * 28 + 14);
import_strict.default.equal(edgeTargetY(0, 2, 28, 42), -2 * 28 + 14);
import_strict.default.equal(edgeTargetY(void 0, 0, 28, 42), 42);
import_strict.default.equal(edgeIntersectsWindow(1, 9, 4, 7), true);
import_strict.default.equal(edgeIntersectsWindow(1, 5, 4, 7), true);
import_strict.default.equal(edgeIntersectsWindow(5, 6, 4, 7), true);
import_strict.default.equal(edgeIntersectsWindow(1, 2, 4, 7), false);
import_strict.default.equal(edgeIntersectsWindow(8, 9, 4, 7), false);
import_strict.default.equal(edgeIntersectsWindow(5, void 0, 4, 7), true);
import_strict.default.equal(edgeIntersectsWindow(1, void 0, 4, 7), false);
import_strict.default.equal(edgeIntersectsWindow(8, void 0, 4, 7), false);
var rows = [
  row("c0", 0, [["c3", 0]]),
  // pass-through into the window
  row("c1", 1, [["c4", 1]]),
  // rail entering from above
  row("c2", 0, [["c3", 0]]),
  // in-window edge
  row("c3", 0, [["c7", 0]]),
  // pass-through below the window
  row("c4", 1, [["c6", 2], ["missing", 2]]),
  // cross-lane + missing parent
  row("c5", 2, [["c9", 2]]),
  row("c6", 2, []),
  row("c7", 0, []),
  row("c8", 0, [["c9", 0]]),
  // entirely below the window
  row("c9", 0, [])
];
var index = indexRowsByHash(rows);
import_strict.default.equal(index.get("c3"), 3);
import_strict.default.equal(index.has("missing"), false);
var visible = visibleEdges(rows, 2, 6, index);
import_strict.default.deepEqual(
  visible.map((edge) => [edge.sourceIndex, edge.targetIndex]),
  [
    [0, 3],
    // pass-through
    [1, 4],
    // incoming rail from above (not a 14px stub)
    [2, 3],
    // in-window
    [3, 7],
    // pass-through below
    [4, 6],
    // in-window cross-lane
    [4, void 0],
    // missing parent inside the window
    [5, 9]
    // target below the window
  ]
);
var incoming = visible[1];
import_strict.default.equal(incoming.toHash, "c4");
import_strict.default.equal(incoming.toLane, 1);
import_strict.default.equal(incoming.kind, "direct");
var missingParent = visible[5];
import_strict.default.equal(missingParent.toHash, "missing");
import_strict.default.equal(missingParent.kind, "merge");
import_strict.default.equal(missingParent.toLane, 2);
import_strict.default.equal(
  rowCenterY(incoming.sourceIndex, 2, 28),
  -28 + 14
  // incoming rail starts above the window at its source row
);
import_strict.default.equal(
  rowCenterY(visible[0].sourceIndex, 2, 28),
  -2 * 28 + 14
  // pass-through rail starts two rows above the window
);
import_strict.default.equal(
  edgeTargetY(visible[3].targetIndex, 2, 28, 0),
  5 * 28 + 14
  // pass-through target below the window is not clamped
);
import_strict.default.equal(visibleEdges(rows, 0, rows.length, index).length, 8);
import_strict.default.deepEqual(visibleEdges([], 0, 0), []);
var longLabel = "feature/a-really-long-branch-name";
var fitted = fitPillLabel(longLabel, 150);
import_strict.default.ok(fitted.label.endsWith("\u2026"));
import_strict.default.ok(fitted.label.length < longLabel.length);
import_strict.default.ok(fitted.width <= 150);
var short = fitPillLabel("main", 150);
import_strict.default.equal(short.label, "main");
import_strict.default.ok(short.width <= 150);
console.log("graphWindow logic tests passed");
