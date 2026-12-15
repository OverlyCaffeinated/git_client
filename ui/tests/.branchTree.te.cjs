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

// tests/branchTree.test.ts
var import_strict = __toESM(require("node:assert/strict"), 1);

// src/components/branchTree.ts
function sanitizeSegments(segments) {
  return segments.filter((segment) => segment.length > 0);
}
function buildTree(section, items) {
  const roots = [];
  const folders = /* @__PURE__ */ new Map();
  for (const item of items) {
    const segments = sanitizeSegments(item.segments);
    if (segments.length === 0) continue;
    const pathParts = [];
    let siblings = roots;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const segment = segments[i];
      pathParts.push(segment);
      const path = pathParts.join("/");
      const key = `${section}:${path}`;
      let folder2 = folders.get(key);
      if (!folder2) {
        folder2 = {
          kind: "folder",
          key,
          name: segment,
          path,
          depth: i,
          children: [],
          count: 0,
          hasActiveDescendant: false
        };
        folders.set(key, folder2);
        siblings.push(folder2);
      }
      siblings = folder2.children;
    }
    const leafName = segments[segments.length - 1];
    const fullPath = [...pathParts, leafName].join("/");
    const leaf2 = {
      kind: "leaf",
      key: `${section}:leaf:${fullPath}`,
      name: leafName,
      fullName: item.fullName,
      path: fullPath,
      depth: segments.length - 1,
      isActive: item.isActive,
      branch: item.branch
    };
    siblings.push(leaf2);
  }
  sortNodes(roots);
  summarize(roots);
  return roots;
}
function sortNodes(nodes) {
  nodes.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
    if (a.kind === "folder" && b.kind === "folder") {
      const an = a.name.toLowerCase();
      const bn = b.name.toLowerCase();
      if (an < bn) return -1;
      if (an > bn) return 1;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    }
    return 0;
  });
  for (const node of nodes) {
    if (node.kind === "folder") sortNodes(node.children);
  }
}
function summarize(nodes) {
  let count = 0;
  let hasActive = false;
  for (const node of nodes) {
    if (node.kind === "leaf") {
      count += 1;
      if (node.isActive) hasActive = true;
    } else {
      const child = summarize(node.children);
      node.count = child.count;
      node.hasActiveDescendant = child.hasActive;
      count += child.count;
      hasActive = hasActive || child.hasActive;
    }
  }
  return { count, hasActive };
}
function buildLocalBranchTree(branches) {
  return buildTree(
    "local",
    branches.map((branch2) => ({
      branch: branch2,
      segments: branch2.name.split("/"),
      fullName: branch2.name,
      isActive: branch2.isActive
    }))
  );
}
function buildRemoteBranchTree(branches) {
  return buildTree(
    "remote",
    branches.map((branch2) => ({
      branch: branch2,
      // `remote` stays a single segment even if its name contains `/`.
      segments: [branch2.remote, ...branch2.name.split("/")],
      fullName: branch2.fullName,
      isActive: false
    }))
  );
}
function collectActiveAncestors(nodes) {
  const keys = /* @__PURE__ */ new Set();
  const walk = (list) => {
    for (const node of list) {
      if (node.kind === "folder" && node.hasActiveDescendant) {
        keys.add(node.key);
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return keys;
}
function collectAllFolderKeys(nodes) {
  const keys = /* @__PURE__ */ new Set();
  const walk = (list) => {
    for (const node of list) {
      if (node.kind === "folder") {
        keys.add(node.key);
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return keys;
}
function flattenTree(nodes, expanded, options = {}) {
  const rows = [];
  const walk = (list, depth) => {
    for (const node of list) {
      rows.push({ node, depth });
      if (node.kind === "folder" && (options.expandAll || expanded.has(node.key))) {
        walk(node.children, depth + 1);
      }
    }
  };
  walk(nodes, 0);
  return rows;
}

// tests/branchTree.test.ts
function branch(name, isActive = false) {
  return {
    name,
    isActive,
    tipHash: `hash-${name}`,
    upstream: null,
    ahead: 0,
    behind: 0,
    isMerged: false,
    unmergedCount: 0
  };
}
function remoteBranch(remote, name) {
  return { remote, name, fullName: `${remote}/${name}`, tipHash: `hash-${remote}/${name}` };
}
function folder(nodes, name) {
  const found = nodes.find((node) => node.kind === "folder" && node.name === name);
  import_strict.default.ok(found && found.kind === "folder", `missing folder ${name}`);
  return found;
}
function leaf(nodes, name) {
  const found = nodes.find((node) => node.kind === "leaf" && node.name === name);
  import_strict.default.ok(found && found.kind === "leaf", `missing leaf ${name}`);
  return found;
}
function main() {
  const nested = buildLocalBranchTree([branch("dev/name/ticket-id/001-something")]);
  import_strict.default.equal(nested.length, 1);
  const dev = folder(nested, "dev");
  import_strict.default.equal(dev.key, "local:dev");
  import_strict.default.equal(dev.path, "dev");
  import_strict.default.equal(dev.count, 1);
  import_strict.default.equal(dev.hasActiveDescendant, false);
  const name = folder(dev.children, "name");
  import_strict.default.equal(name.key, "local:dev/name");
  import_strict.default.equal(name.path, "dev/name");
  const ticket = folder(name.children, "ticket-id");
  import_strict.default.equal(ticket.key, "local:dev/name/ticket-id");
  const tip = leaf(ticket.children, "001-something");
  import_strict.default.equal(tip.fullName, "dev/name/ticket-id/001-something");
  import_strict.default.equal(tip.path, "dev/name/ticket-id/001-something");
  import_strict.default.equal(tip.depth, 3);
  import_strict.default.notEqual(tip.key, ticket.key);
  const counted = buildLocalBranchTree([
    branch("dev/name/ticket-id/001"),
    branch("dev/name/ticket-id/002"),
    branch("dev/other/003")
  ]);
  import_strict.default.equal(folder(counted, "dev").count, 3);
  import_strict.default.equal(folder(folder(counted, "dev").children, "name").count, 2);
  const flat = buildLocalBranchTree([branch("main"), branch("develop")]);
  import_strict.default.deepEqual(flat.map((node) => node.kind), ["leaf", "leaf"]);
  import_strict.default.equal(leaf(flat, "main").fullName, "main");
  import_strict.default.equal(leaf(flat, "main").depth, 0);
  const remotes = buildRemoteBranchTree([
    remoteBranch("origin", "dev/name/ticket-id/001-something"),
    remoteBranch("upstream", "main")
  ]);
  import_strict.default.deepEqual(remotes.map((node) => node.name), ["origin", "upstream"]);
  const origin = folder(remotes, "origin");
  import_strict.default.equal(origin.key, "remote:origin");
  import_strict.default.equal(origin.path, "origin");
  const deepLeaf = leaf(
    folder(folder(folder(origin.children, "dev").children, "name").children, "ticket-id").children,
    "001-something"
  );
  import_strict.default.equal(deepLeaf.fullName, "origin/dev/name/ticket-id/001-something");
  const upstreamLeaf = leaf(folder(remotes, "upstream").children, "main");
  import_strict.default.equal(upstreamLeaf.fullName, "upstream/main");
  const oddRemote = buildRemoteBranchTree([remoteBranch("my/remote", "feature/x")]);
  import_strict.default.equal(oddRemote[0].kind, "folder");
  import_strict.default.equal(oddRemote[0].name, "my/remote");
  import_strict.default.equal(oddRemote[0].key, "remote:my/remote");
  import_strict.default.ok(collectAllFolderKeys(oddRemote).has("remote:my/remote"));
  const sorted = buildLocalBranchTree([
    branch("zeta"),
    branch("Beta/leaf"),
    branch("alpha/leaf"),
    branch("main"),
    branch("dev/leaf")
  ]);
  import_strict.default.deepEqual(sorted.map((node) => node.name), ["alpha", "Beta", "dev", "zeta", "main"]);
  import_strict.default.deepEqual(sorted.map((node) => node.kind), ["folder", "folder", "folder", "leaf", "leaf"]);
  const activeTree = buildLocalBranchTree([
    branch("dev/name/ticket/001", true),
    branch("dev/name/other/002"),
    branch("main")
  ]);
  import_strict.default.deepEqual(
    [...collectActiveAncestors(activeTree)].sort(),
    ["local:dev", "local:dev/name", "local:dev/name/ticket"]
  );
  const activeDev = folder(activeTree, "dev");
  import_strict.default.equal(activeDev.hasActiveDescendant, true);
  import_strict.default.equal(folder(folder(activeDev.children, "name").children, "other").hasActiveDescendant, false);
  import_strict.default.equal(folder(folder(activeDev.children, "name").children, "ticket").hasActiveDescendant, true);
  import_strict.default.deepEqual(
    [...collectActiveAncestors(buildLocalBranchTree([branch("main", true)]))],
    []
  );
  import_strict.default.deepEqual(sanitizeSegments(["", "a", "", "b", ""]), ["a", "b"]);
  const malformed = buildLocalBranchTree([
    branch("/leading/"),
    branch("a//b"),
    branch("trailing/"),
    branch("///")
  ]);
  import_strict.default.equal(malformed.length, 3);
  const walk = (nodes) => {
    for (const node of nodes) {
      import_strict.default.ok(node.name.length > 0, "no empty segment rows");
      if (node.kind === "folder") walk(node.children);
    }
  };
  walk(malformed);
  import_strict.default.deepEqual(malformed.map((node) => node.name), ["a", "leading", "trailing"]);
  import_strict.default.equal(leaf(folder(malformed, "a").children, "b").fullName, "a//b");
  const flatRowsTree = buildLocalBranchTree([
    branch("dev/name/one"),
    branch("dev/name/two"),
    branch("dev/other/three"),
    branch("main")
  ]);
  const collapsed = flattenTree(flatRowsTree, /* @__PURE__ */ new Set());
  import_strict.default.deepEqual(collapsed.map(({ node, depth }) => [node.name, depth]), [
    ["dev", 0],
    ["main", 0]
  ]);
  const devOpen = flattenTree(flatRowsTree, /* @__PURE__ */ new Set(["local:dev"]));
  import_strict.default.deepEqual(devOpen.map(({ node, depth }) => [node.name, depth]), [
    ["dev", 0],
    ["name", 1],
    ["other", 1],
    ["main", 0]
  ]);
  const nestedOpen = flattenTree(flatRowsTree, /* @__PURE__ */ new Set(["local:dev", "local:dev/name"]));
  import_strict.default.deepEqual(nestedOpen.map(({ node, depth }) => [node.name, depth]), [
    ["dev", 0],
    ["name", 1],
    ["one", 2],
    ["two", 2],
    ["other", 1],
    ["main", 0]
  ]);
  const saved = /* @__PURE__ */ new Set();
  const filteredRows = flattenTree(flatRowsTree, saved, { expandAll: true });
  import_strict.default.equal(saved.size, 0);
  import_strict.default.deepEqual(filteredRows.map(({ node }) => node.name), [
    "dev",
    "name",
    "one",
    "two",
    "other",
    "three",
    "main"
  ]);
  import_strict.default.deepEqual(
    [...collectAllFolderKeys(flatRowsTree)].sort(),
    ["local:dev", "local:dev/name", "local:dev/other"]
  );
  console.log("branch tree tests passed");
}
main();
