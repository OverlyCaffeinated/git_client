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

// tests/patchBuilder.test.ts
var import_strict = __toESM(require("node:assert/strict"), 1);

// src/components/patchBuilder.ts
var NO_NEWLINE = "\\ No newline at end of file";
function kindOf(line2) {
  const origin = String(line2.origin ?? "").toLowerCase();
  if (origin === "+" || origin.indexOf("add") !== -1) return "add";
  if (origin === "-" || origin.indexOf("del") !== -1 || origin.indexOf("remov") !== -1) {
    return "del";
  }
  return "ctx";
}
function prefix(kind) {
  return kind === "add" ? "+" : kind === "del" ? "-" : " ";
}
function status(file2) {
  return String(file2.status ?? "").toLowerCase();
}
function isAdded(file2) {
  const value = status(file2);
  return value === "added" || value === "a" || value === "untracked" || value === "u";
}
function isDeleted(file2) {
  const value = status(file2);
  return value === "deleted" || value === "d";
}
function oldPath(file2) {
  return file2.oldPath || file2.path;
}
function quotePath(path) {
  if (!/["\\\t\n\r]/.test(path) && !path.startsWith(" ") && !path.endsWith(" ")) {
    return path;
  }
  return `"${path.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\t/g, "\\t").replace(/\n/g, "\\n").replace(/\r/g, "\\r")}"`;
}
function headerPath(prefixValue, path) {
  return quotePath(`${prefixValue}${path}`);
}
function emitLines(hunk2, selected, reverse, wholeHunk) {
  const out = [];
  let oldCursor = hunk2.oldStart || 1;
  let newCursor = hunk2.newStart || 1;
  hunk2.lines.forEach((line2, index) => {
    const kind = kindOf(line2);
    const isChange = kind !== "ctx";
    const picked = wholeHunk || isChange && selected.has(index);
    let output = kind;
    if (!wholeHunk && isChange && !picked) {
      output = reverse && kind === "add" ? "ctx" : !reverse && kind === "del" ? "ctx" : "drop";
    }
    if (output === "drop") {
      return;
    }
    const converted = output === "ctx" && kind !== "ctx";
    const oldNumber = kind === "add" ? output === "ctx" ? oldCursor : null : oldCursor;
    const newNumber = kind === "del" ? output === "ctx" ? newCursor : null : newCursor;
    out.push({
      text: `${prefix(output)}${line2.content}`,
      oldNumber,
      newNumber,
      // A change converted to context cannot carry the end-of-file marker in
      // the middle of a hunk; `\ No newline...` is only valid for the final
      // line on a side, which `assemble` decides.
      noNewline: Boolean(line2.noNewline) && !converted
    });
    if (kind === "ctx") {
      oldCursor += 1;
      newCursor += 1;
    } else if (kind === "del") {
      oldCursor += 1;
      if (output === "ctx") newCursor += 1;
    } else {
      newCursor += 1;
      if (output === "ctx") oldCursor += 1;
    }
  });
  return out;
}
function assemble(file2, hunk2, lines) {
  let oldCount = 0;
  let newCount = 0;
  let oldStart = hunk2.oldStart;
  let newStart = hunk2.newStart;
  let foundOld = false;
  let foundNew = false;
  for (const line2 of lines) {
    const marker2 = line2.text.charAt(0);
    if (marker2 === "-" || marker2 === " ") oldCount += 1;
    if (marker2 === "+" || marker2 === " ") newCount += 1;
    if (!foundOld && line2.oldNumber !== null) {
      oldStart = line2.oldNumber;
      foundOld = true;
    }
    if (!foundNew && line2.newNumber !== null) {
      newStart = line2.newNumber;
      foundNew = true;
    }
  }
  if (!foundOld && oldCount === 0 && hunk2.oldLines > 0) {
    oldStart = Math.max(0, hunk2.oldStart - 1);
  }
  if (!foundNew && newCount === 0 && hunk2.newLines > 0) {
    newStart = Math.max(0, hunk2.newStart - 1);
  }
  const marker = hunk2.header?.lastIndexOf("@@") ?? -1;
  const section = marker >= 0 && hunk2.header ? hunk2.header.slice(marker + 2) : "";
  const newFile = isAdded(file2) && oldCount === 0;
  const deletedFile = isDeleted(file2) && newCount === 0;
  const from = oldPath(file2) || file2.path || "";
  const to = file2.path || from;
  const header = [
    `diff --git ${headerPath("a/", from)} ${headerPath("b/", to)}`,
    ...newFile ? ["new file mode 100644"] : [],
    ...deletedFile ? ["deleted file mode 100644"] : [],
    `--- ${newFile ? "/dev/null" : headerPath("a/", from)}`,
    `+++ ${deletedFile ? "/dev/null" : headerPath("b/", to)}`,
    `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@${section}`
  ];
  let lastOld = -1;
  let lastNew = -1;
  lines.forEach((line2, index) => {
    const marker2 = line2.text.charAt(0);
    if (marker2 === "-" || marker2 === " ") lastOld = index;
    if (marker2 === "+" || marker2 === " ") lastNew = index;
  });
  const body = [];
  lines.forEach((line2, index) => {
    body.push(line2.text);
    if (line2.noNewline && (index === lastOld || index === lastNew)) body.push(NO_NEWLINE);
  });
  return [...header, ...body].join("\n") + "\n";
}
function buildHunkPatch(file2, hunk2) {
  return assemble(file2, hunk2, emitLines(hunk2, /* @__PURE__ */ new Set(), false, true));
}
function buildLineSelectionPatch(file2, hunk2, selectedLineIndices, reverse) {
  return assemble(file2, hunk2, emitLines(hunk2, selectedLineIndices, reverse, false));
}
function patchRequest(action, file2, hunk2, selectedLineIndices, description) {
  const reverse = action !== "stage";
  const patch = selectedLineIndices ? buildLineSelectionPatch(file2, hunk2, selectedLineIndices, reverse) : buildHunkPatch(file2, hunk2);
  return {
    action,
    patch,
    target: action === "discard" ? "worktree" : "index",
    reverse,
    description
  };
}

// tests/patchBuilder.test.ts
function line(origin, content, oldNumber = null, newNumber = null, noNewline = false) {
  return { origin, content, oldNumber, newNumber, noNewline };
}
function hunk(header, lines) {
  const numbers = header.match(/^@@ -(\d+),?(\d*) \+(\d+),?(\d*) @@/);
  if (!numbers) throw new Error(`bad test header: ${header}`);
  return {
    header,
    oldStart: Number(numbers[1]),
    oldLines: numbers[2] ? Number(numbers[2]) : 1,
    newStart: Number(numbers[3]),
    newLines: numbers[4] ? Number(numbers[4]) : 1,
    lines
  };
}
function file(path, status2, hunks, oldPath2 = null) {
  return {
    path,
    oldPath: oldPath2,
    status: status2,
    isBinary: false,
    oldSize: null,
    newSize: null,
    hunks,
    truncated: false,
    totalLines: hunks.reduce((sum, item) => sum + item.lines.length, 0),
    notice: null
  };
}
var patchText = (lines) => `${lines.join("\n")}
`;
var NO_NEWLINE2 = "\\ No newline at end of file";
{
  const f = file("a.txt", "modified", [
    hunk("@@ -1,1 +1,3 @@", [
      line("context", "one", 1, 1),
      line("addition", "two", null, 2),
      line("addition", "three", null, 3)
    ])
  ]);
  import_strict.default.equal(
    buildHunkPatch(f, f.hunks[0]),
    patchText([
      "diff --git a/a.txt b/a.txt",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,1 +1,3 @@",
      " one",
      "+two",
      "+three"
    ])
  );
}
{
  const f = file("gone.txt", "deleted", [
    hunk("@@ -1,2 +0,0 @@", [
      line("deletion", "one", 1),
      line("deletion", "two", 2)
    ])
  ]);
  import_strict.default.equal(
    buildHunkPatch(f, f.hunks[0]),
    patchText([
      "diff --git a/gone.txt b/gone.txt",
      "deleted file mode 100644",
      "--- a/gone.txt",
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-one",
      "-two"
    ])
  );
}
{
  const f = file("new.txt", "added", [
    hunk("@@ -0,0 +1,2 @@", [
      line("addition", "hello", null, 1),
      line("addition", "world", null, 2)
    ])
  ]);
  import_strict.default.equal(
    buildHunkPatch(f, f.hunks[0]),
    patchText([
      "diff --git a/new.txt b/new.txt",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/new.txt",
      "@@ -0,0 +1,2 @@",
      "+hello",
      "+world"
    ])
  );
}
{
  const f = file("with space.txt", "modified", [
    hunk("@@ -1,1 +1,2 @@ function greet()", [
      line("context", "greet", 1, 1),
      line("addition", "world", null, 2)
    ])
  ]);
  import_strict.default.equal(
    buildHunkPatch(f, f.hunks[0]),
    patchText([
      "diff --git a/with space.txt b/with space.txt",
      "--- a/with space.txt",
      "+++ b/with space.txt",
      "@@ -1,1 +1,2 @@ function greet()",
      " greet",
      "+world"
    ])
  );
}
{
  const f = file("a.txt", "modified", [
    hunk("@@ -1,1 +1,3 @@", [
      line("context", "one", 1, 1),
      line("addition", "two", null, 2),
      line("addition", "three", null, 3)
    ])
  ]);
  import_strict.default.equal(
    buildLineSelectionPatch(f, f.hunks[0], /* @__PURE__ */ new Set([1]), false),
    patchText([
      "diff --git a/a.txt b/a.txt",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,1 +1,2 @@",
      " one",
      "+two"
    ])
  );
  import_strict.default.equal(
    buildLineSelectionPatch(f, f.hunks[0], /* @__PURE__ */ new Set([1, 2]), false),
    buildHunkPatch(f, f.hunks[0])
  );
}
{
  const f = file("mixed.txt", "modified", [
    hunk("@@ -2,4 +2,4 @@", [
      line("context", "ctx", 2, 2),
      line("deletion", "oldA", 3),
      line("addition", "newA", null, 3),
      line("deletion", "oldB", 4),
      line("addition", "newB", null, 4),
      line("context", "tail", 5, 5)
    ])
  ]);
  import_strict.default.equal(
    buildLineSelectionPatch(f, f.hunks[0], /* @__PURE__ */ new Set([2]), false),
    patchText([
      "diff --git a/mixed.txt b/mixed.txt",
      "--- a/mixed.txt",
      "+++ b/mixed.txt",
      "@@ -2,4 +2,5 @@",
      " ctx",
      " oldA",
      "+newA",
      " oldB",
      " tail"
    ])
  );
  import_strict.default.equal(
    buildLineSelectionPatch(f, f.hunks[0], /* @__PURE__ */ new Set([1]), true),
    patchText([
      "diff --git a/mixed.txt b/mixed.txt",
      "--- a/mixed.txt",
      "+++ b/mixed.txt",
      "@@ -2,5 +2,4 @@",
      " ctx",
      "-oldA",
      " newA",
      " newB",
      " tail"
    ])
  );
}
{
  const f = file("del.txt", "modified", [
    hunk("@@ -1,3 +1,1 @@", [
      line("context", "ctx", 1, 1),
      line("deletion", "one", 2),
      line("deletion", "two", 3)
    ])
  ]);
  import_strict.default.equal(
    buildLineSelectionPatch(f, f.hunks[0], /* @__PURE__ */ new Set([2]), false),
    patchText([
      "diff --git a/del.txt b/del.txt",
      "--- a/del.txt",
      "+++ b/del.txt",
      "@@ -1,3 +1,2 @@",
      " ctx",
      " one",
      "-two"
    ])
  );
  import_strict.default.equal(
    buildLineSelectionPatch(f, f.hunks[0], /* @__PURE__ */ new Set([2]), true),
    patchText([
      "diff --git a/del.txt b/del.txt",
      "--- a/del.txt",
      "+++ b/del.txt",
      "@@ -1,2 +1,1 @@",
      " ctx",
      "-two"
    ])
  );
}
{
  const added = file("new.txt", "added", [
    hunk("@@ -0,0 +1,2 @@", [
      line("addition", "hello", null, 1),
      line("addition", "world", null, 2)
    ])
  ]);
  import_strict.default.equal(
    buildLineSelectionPatch(added, added.hunks[0], /* @__PURE__ */ new Set([1]), false),
    patchText([
      "diff --git a/new.txt b/new.txt",
      "new file mode 100644",
      "--- /dev/null",
      "+++ b/new.txt",
      "@@ -0,0 +1,1 @@",
      "+world"
    ])
  );
  const deleted = file("gone.txt", "deleted", [
    hunk("@@ -1,2 +0,0 @@", [
      line("deletion", "one", 1),
      line("deletion", "two", 2)
    ])
  ]);
  import_strict.default.equal(
    buildLineSelectionPatch(deleted, deleted.hunks[0], /* @__PURE__ */ new Set([0]), true),
    patchText([
      "diff --git a/gone.txt b/gone.txt",
      "deleted file mode 100644",
      "--- a/gone.txt",
      "+++ /dev/null",
      "@@ -1,1 +0,0 @@",
      "-one"
    ])
  );
}
{
  const f = file("tail.txt", "modified", [
    hunk("@@ -1,1 +1,1 @@", [
      line("deletion", "old", 1, null, true),
      line("addition", "new", null, 1, true)
    ])
  ]);
  import_strict.default.equal(
    buildHunkPatch(f, f.hunks[0]),
    patchText([
      "diff --git a/tail.txt b/tail.txt",
      "--- a/tail.txt",
      "+++ b/tail.txt",
      "@@ -1,1 +1,1 @@",
      "-old",
      NO_NEWLINE2,
      "+new",
      NO_NEWLINE2
    ])
  );
  import_strict.default.equal(
    buildLineSelectionPatch(f, f.hunks[0], /* @__PURE__ */ new Set([0]), false),
    patchText([
      "diff --git a/tail.txt b/tail.txt",
      "--- a/tail.txt",
      "+++ b/tail.txt",
      "@@ -1,1 +0,0 @@",
      "-old",
      NO_NEWLINE2
    ])
  );
}
{
  const f = file("emptied.txt", "modified", [
    hunk("@@ -1,2 +0,0 @@", [
      line("deletion", "one", 1),
      line("deletion", "two", 2)
    ])
  ]);
  import_strict.default.equal(
    buildHunkPatch(f, f.hunks[0]),
    patchText([
      "diff --git a/emptied.txt b/emptied.txt",
      "--- a/emptied.txt",
      "+++ b/emptied.txt",
      "@@ -1,2 +0,0 @@",
      "-one",
      "-two"
    ])
  );
}
{
  const added = file("new.txt", "added", [
    hunk("@@ -0,0 +1,2 @@", [
      line("addition", "hello", null, 1),
      line("addition", "world", null, 2)
    ])
  ]);
  import_strict.default.equal(
    buildLineSelectionPatch(added, added.hunks[0], /* @__PURE__ */ new Set([1]), true),
    patchText([
      "diff --git a/new.txt b/new.txt",
      "--- a/new.txt",
      "+++ b/new.txt",
      "@@ -1,1 +1,2 @@",
      " hello",
      "+world"
    ])
  );
}
{
  const deleted = file("gone.txt", "deleted", [
    hunk("@@ -1,2 +0,0 @@", [
      line("deletion", "one", 1),
      line("deletion", "two", 2)
    ])
  ]);
  import_strict.default.equal(
    buildLineSelectionPatch(deleted, deleted.hunks[0], /* @__PURE__ */ new Set([0]), false),
    patchText([
      "diff --git a/gone.txt b/gone.txt",
      "--- a/gone.txt",
      "+++ b/gone.txt",
      "@@ -1,2 +1,1 @@",
      "-one",
      " two"
    ])
  );
}
{
  const f = file("a.txt", "modified", [
    hunk("@@ -1,1 +1,3 @@", [
      line("addition", "a", null, 1),
      line("addition", "b", null, 2),
      line("context", "tail", 1, 3)
    ])
  ]);
  import_strict.default.equal(
    buildLineSelectionPatch(f, f.hunks[0], /* @__PURE__ */ new Set([1]), false),
    patchText([
      "diff --git a/a.txt b/a.txt",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,1 +1,2 @@",
      "+b",
      " tail"
    ])
  );
}
{
  const f = file("tail.txt", "modified", [
    hunk("@@ -1,1 +1,3 @@", [
      line("deletion", "old", 1, null, true),
      line("addition", "old2", null, 1),
      line("addition", "new", null, 2)
    ])
  ]);
  import_strict.default.equal(
    buildLineSelectionPatch(f, f.hunks[0], /* @__PURE__ */ new Set([2]), false),
    patchText([
      "diff --git a/tail.txt b/tail.txt",
      "--- a/tail.txt",
      "+++ b/tail.txt",
      "@@ -1,1 +1,2 @@",
      " old",
      "+new"
    ])
  );
}
{
  const f = file('quo"te.txt', "modified", [
    hunk("@@ -1,1 +1,2 @@", [
      line("context", "x", 1, 1),
      line("addition", "y", null, 2)
    ])
  ]);
  import_strict.default.equal(
    buildHunkPatch(f, f.hunks[0]),
    patchText([
      'diff --git "a/quo\\"te.txt" "b/quo\\"te.txt"',
      '--- "a/quo\\"te.txt"',
      '+++ "b/quo\\"te.txt"',
      "@@ -1,1 +1,2 @@",
      " x",
      "+y"
    ])
  );
}
{
  const f = file("a.txt", "modified", [
    hunk("@@ -1,1 +1,2 @@", [
      line("context", "one", 1, 1),
      line("addition", "two", null, 2)
    ])
  ]);
  const stage = patchRequest("stage", f, f.hunks[0], null, "Stage hunk");
  import_strict.default.equal(stage.target, "index");
  import_strict.default.equal(stage.reverse, false);
  import_strict.default.equal(stage.patch, buildHunkPatch(f, f.hunks[0]));
  const unstage = patchRequest("unstage", f, f.hunks[0], /* @__PURE__ */ new Set([1]), "Unstage 1 line");
  import_strict.default.equal(unstage.target, "index");
  import_strict.default.equal(unstage.reverse, true);
  import_strict.default.equal(unstage.patch, buildLineSelectionPatch(f, f.hunks[0], /* @__PURE__ */ new Set([1]), true));
  const discard = patchRequest("discard", f, f.hunks[0], null, "Discard hunk");
  import_strict.default.equal(discard.target, "worktree");
  import_strict.default.equal(discard.reverse, true);
}
console.log("patchBuilder tests passed");
