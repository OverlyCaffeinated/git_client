/** Pure-Node tests for GIT-67 slash-delimited branch folder grouping. */
import assert from 'node:assert/strict';

import {
  buildLocalBranchTree,
  buildRemoteBranchTree,
  collectActiveAncestors,
  collectAllFolderKeys,
  flattenTree,
  sanitizeSegments,
  type FolderNode,
  type LeafNode,
  type RefNode,
} from '../src/components/branchTree';
import type { BranchInfo, RemoteBranchInfo } from '../src/types';

function branch(name: string, isActive = false): BranchInfo {
  return {
    name,
    isActive,
    tipHash: `hash-${name}`,
    upstream: null,
    ahead: 0,
    behind: 0,
    isMerged: false,
    unmergedCount: 0,
  };
}

function remoteBranch(remote: string, name: string): RemoteBranchInfo {
  return { remote, name, fullName: `${remote}/${name}`, tipHash: `hash-${remote}/${name}` };
}

function folder(nodes: RefNode<unknown>[], name: string): FolderNode<unknown> {
  const found = nodes.find((node) => node.kind === 'folder' && node.name === name);
  assert.ok(found && found.kind === 'folder', `missing folder ${name}`);
  return found;
}

function leaf(nodes: RefNode<unknown>[], name: string): LeafNode<unknown> {
  const found = nodes.find((node) => node.kind === 'leaf' && node.name === name);
  assert.ok(found && found.kind === 'leaf', `missing leaf ${name}`);
  return found;
}

function main(): void {
  // --- Nested local paths: folder chain, scoped keys, counts, full names. ---
  const nested = buildLocalBranchTree([branch('dev/name/ticket-id/001-something')]);
  assert.equal(nested.length, 1);
  const dev = folder(nested, 'dev');
  assert.equal(dev.key, 'local:dev');
  assert.equal(dev.path, 'dev');
  assert.equal(dev.count, 1);
  assert.equal(dev.hasActiveDescendant, false);
  const name = folder(dev.children, 'name');
  assert.equal(name.key, 'local:dev/name');
  assert.equal(name.path, 'dev/name');
  const ticket = folder(name.children, 'ticket-id');
  assert.equal(ticket.key, 'local:dev/name/ticket-id');
  const tip = leaf(ticket.children, '001-something');
  assert.equal(tip.fullName, 'dev/name/ticket-id/001-something');
  assert.equal(tip.path, 'dev/name/ticket-id/001-something');
  assert.equal(tip.depth, 3);
  assert.notEqual(tip.key, ticket.key); // leaf/folder keys cannot collide

  // Counts aggregate every descendant branch, not just immediate children.
  const counted = buildLocalBranchTree([
    branch('dev/name/ticket-id/001'),
    branch('dev/name/ticket-id/002'),
    branch('dev/other/003'),
  ]);
  assert.equal(folder(counted, 'dev').count, 3);
  assert.equal(folder(folder(counted, 'dev').children, 'name').count, 2);

  // --- Flat branches stay top-level leaves. ---
  const flat = buildLocalBranchTree([branch('main'), branch('develop')]);
  assert.deepEqual(flat.map((node) => node.kind), ['leaf', 'leaf']);
  assert.equal(leaf(flat, 'main').fullName, 'main');
  assert.equal(leaf(flat, 'main').depth, 0);

  // --- Remote branches group by remote first, then slash segments. ---
  const remotes = buildRemoteBranchTree([
    remoteBranch('origin', 'dev/name/ticket-id/001-something'),
    remoteBranch('upstream', 'main'),
  ]);
  assert.deepEqual(remotes.map((node) => node.name), ['origin', 'upstream']);
  const origin = folder(remotes, 'origin');
  assert.equal(origin.key, 'remote:origin');
  assert.equal(origin.path, 'origin');
  const deepLeaf = leaf(
    folder(folder(folder(origin.children, 'dev').children, 'name').children, 'ticket-id').children,
    '001-something',
  );
  assert.equal(deepLeaf.fullName, 'origin/dev/name/ticket-id/001-something');
  const upstreamLeaf = leaf(folder(remotes, 'upstream').children, 'main');
  assert.equal(upstreamLeaf.fullName, 'upstream/main');

  // A remote whose name contains '/' stays a single first-level segment.
  const oddRemote = buildRemoteBranchTree([remoteBranch('my/remote', 'feature/x')]);
  assert.equal(oddRemote[0].kind, 'folder');
  assert.equal((oddRemote[0] as FolderNode<unknown>).name, 'my/remote');
  assert.equal((oddRemote[0] as FolderNode<unknown>).key, 'remote:my/remote');
  assert.ok(collectAllFolderKeys(oddRemote).has('remote:my/remote'));

  // --- Deterministic sorting: folders first (case-insensitive), then leaves. ---
  const sorted = buildLocalBranchTree([
    branch('zeta'),
    branch('Beta/leaf'),
    branch('alpha/leaf'),
    branch('main'),
    branch('dev/leaf'),
  ]);
  assert.deepEqual(sorted.map((node) => node.name), ['alpha', 'Beta', 'dev', 'zeta', 'main']);
  assert.deepEqual(sorted.map((node) => node.kind), ['folder', 'folder', 'folder', 'leaf', 'leaf']);

  // --- Active branch ancestors auto-expand; siblings stay collapsed. ---
  const activeTree = buildLocalBranchTree([
    branch('dev/name/ticket/001', true),
    branch('dev/name/other/002'),
    branch('main'),
  ]);
  assert.deepEqual(
    [...collectActiveAncestors(activeTree)].sort(),
    ['local:dev', 'local:dev/name', 'local:dev/name/ticket'],
  );
  const activeDev = folder(activeTree, 'dev');
  assert.equal(activeDev.hasActiveDescendant, true);
  assert.equal(folder(folder(activeDev.children, 'name').children, 'other').hasActiveDescendant, false);
  assert.equal(folder(folder(activeDev.children, 'name').children, 'ticket').hasActiveDescendant, true);
  // A flat active branch has no folder ancestors to open.
  assert.deepEqual(
    [...collectActiveAncestors(buildLocalBranchTree([branch('main', true)]))],
    [],
  );

  // --- Malformed slashes never produce empty folder rows. ---
  assert.deepEqual(sanitizeSegments(['', 'a', '', 'b', '']), ['a', 'b']);
  const malformed = buildLocalBranchTree([
    branch('/leading/'),
    branch('a//b'),
    branch('trailing/'),
    branch('///'),
  ]);
  assert.equal(malformed.length, 3); // '///' is skipped entirely
  const walk = (nodes: RefNode<unknown>[]): void => {
    for (const node of nodes) {
      assert.ok(node.name.length > 0, 'no empty segment rows');
      if (node.kind === 'folder') walk(node.children);
    }
  };
  walk(malformed);
  assert.deepEqual(malformed.map((node) => node.name), ['a', 'leading', 'trailing']);
  assert.equal(leaf(folder(malformed, 'a').children, 'b').fullName, 'a//b');

  // --- Flattening respects collapsed folders and reports depth. ---
  const flatRowsTree = buildLocalBranchTree([
    branch('dev/name/one'),
    branch('dev/name/two'),
    branch('dev/other/three'),
    branch('main'),
  ]);
  const collapsed = flattenTree(flatRowsTree, new Set());
  assert.deepEqual(collapsed.map(({ node, depth }) => [node.name, depth]), [
    ['dev', 0],
    ['main', 0],
  ]);
  const devOpen = flattenTree(flatRowsTree, new Set(['local:dev']));
  assert.deepEqual(devOpen.map(({ node, depth }) => [node.name, depth]), [
    ['dev', 0],
    ['name', 1],
    ['other', 1],
    ['main', 0],
  ]);
  const nestedOpen = flattenTree(flatRowsTree, new Set(['local:dev', 'local:dev/name']));
  assert.deepEqual(nestedOpen.map(({ node, depth }) => [node.name, depth]), [
    ['dev', 0],
    ['name', 1],
    ['one', 2],
    ['two', 2],
    ['other', 1],
    ['main', 0],
  ]);
  // Filtering opens every folder with matches via derived state, without
  // mutating the caller's saved expansion set.
  const saved = new Set<string>();
  const filteredRows = flattenTree(flatRowsTree, saved, { expandAll: true });
  assert.equal(saved.size, 0);
  assert.deepEqual(filteredRows.map(({ node }) => node.name), [
    'dev', 'name', 'one', 'two', 'other', 'three', 'main',
  ]);
  assert.deepEqual(
    [...collectAllFolderKeys(flatRowsTree)].sort(),
    ['local:dev', 'local:dev/name', 'local:dev/other'],
  );

  console.log('branch tree tests passed');
}

main();
