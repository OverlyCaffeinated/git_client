/**
 * Pure, DOM-free helpers for grouping slash-delimited refs into a Finder-like
 * tree (GIT-67). Kept separate from Sidebar so the tree, sorting and flattening
 * rules can be unit-tested directly with `node:assert`.
 */
import type { BranchInfo, RemoteBranchInfo } from '../types';

export type BranchSection = 'local' | 'remote';

export interface LeafNode<T> {
  kind: 'leaf';
  /** Stable key, scoped by section and full path (`local:leaf:dev/name/foo`). */
  key: string;
  /** Short final path segment shown in the UI (e.g. `001-something`). */
  name: string;
  /** Full ref name used for tooltips, menus and every branch action. */
  fullName: string;
  /** Full slash-delimited path (includes the remote for remote branches). */
  path: string;
  depth: number;
  isActive: boolean;
  branch: T;
}

export interface FolderNode<T> {
  kind: 'folder';
  /** Stable key, scoped by section + full folder path (`local:dev/name`). */
  key: string;
  /** Segment display name (e.g. `name`). */
  name: string;
  /** Full folder path (e.g. `dev/name` or `origin/dev/name`). */
  path: string;
  depth: number;
  children: Array<RefNode<T>>;
  /** Total number of leaf branches below this folder. */
  count: number;
  /** True when the checked-out branch lives below this folder. */
  hasActiveDescendant: boolean;
}

export type RefNode<T> = FolderNode<T> | LeafNode<T>;

export interface FlatRow<T> {
  node: RefNode<T>;
  depth: number;
}

interface TreeItem<T> {
  branch: T;
  segments: string[];
  fullName: string;
  isActive: boolean;
}

/** Drop empty segments so `a//b`, `/a`, `a/` never create empty folder rows. */
export function sanitizeSegments(segments: string[]): string[] {
  return segments.filter((segment) => segment.length > 0);
}

interface MutableFolder<T> {
  kind: 'folder';
  key: string;
  name: string;
  path: string;
  depth: number;
  children: Array<RefNode<T>>;
  count: number;
  hasActiveDescendant: boolean;
}

function buildTree<T>(section: BranchSection, items: Array<TreeItem<T>>): Array<RefNode<T>> {
  const roots: Array<RefNode<T>> = [];
  // Keys are globally unique within a section, so one map can track every
  // folder while we attach children to the right sibling array.
  const folders = new Map<string, MutableFolder<T>>();

  for (const item of items) {
    const segments = sanitizeSegments(item.segments);
    if (segments.length === 0) continue; // nothing usable -> no phantom row

    const pathParts: string[] = [];
    let siblings: Array<RefNode<T>> = roots;

    for (let i = 0; i < segments.length - 1; i += 1) {
      const segment = segments[i];
      pathParts.push(segment);
      const path = pathParts.join('/');
      const key = `${section}:${path}`;
      let folder = folders.get(key);
      if (!folder) {
        folder = {
          kind: 'folder',
          key,
          name: segment,
          path,
          depth: i,
          children: [],
          count: 0,
          hasActiveDescendant: false,
        };
        folders.set(key, folder);
        siblings.push(folder);
      }
      siblings = folder.children;
    }

    const leafName = segments[segments.length - 1];
    const fullPath = [...pathParts, leafName].join('/');
    const leaf: LeafNode<T> = {
      kind: 'leaf',
      key: `${section}:leaf:${fullPath}`,
      name: leafName,
      fullName: item.fullName,
      path: fullPath,
      depth: segments.length - 1,
      isActive: item.isActive,
      branch: item.branch,
    };
    siblings.push(leaf);
  }

  sortNodes(roots);
  summarize(roots);
  return roots;
}

/** Folders first (case-insensitive), leaves keep their incoming order. */
function sortNodes<T>(nodes: Array<RefNode<T>>): void {
  nodes.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'folder' ? -1 : 1;
    if (a.kind === 'folder' && b.kind === 'folder') {
      const an = a.name.toLowerCase();
      const bn = b.name.toLowerCase();
      if (an < bn) return -1;
      if (an > bn) return 1;
      return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
    }
    return 0;
  });
  for (const node of nodes) {
    if (node.kind === 'folder') sortNodes(node.children);
  }
}

function summarize<T>(nodes: Array<RefNode<T>>): { count: number; hasActive: boolean } {
  let count = 0;
  let hasActive = false;
  for (const node of nodes) {
    if (node.kind === 'leaf') {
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

/** Local branches: split the branch name on `/`. */
export function buildLocalBranchTree(branches: BranchInfo[]): Array<RefNode<BranchInfo>> {
  return buildTree(
    'local',
    branches.map((branch) => ({
      branch,
      segments: branch.name.split('/'),
      fullName: branch.name,
      isActive: branch.isActive,
    })),
  );
}

/** Remote branches: group by remote first, then the slash-delimited name. */
export function buildRemoteBranchTree(
  branches: RemoteBranchInfo[],
): Array<RefNode<RemoteBranchInfo>> {
  return buildTree(
    'remote',
    branches.map((branch) => ({
      branch,
      // `remote` stays a single segment even if its name contains `/`.
      segments: [branch.remote, ...branch.name.split('/')],
      fullName: branch.fullName,
      isActive: false,
    })),
  );
}

/** All folder keys on the path from a checked-out branch to the root. */
export function collectActiveAncestors<T>(nodes: Array<RefNode<T>>): Set<string> {
  const keys = new Set<string>();
  const walk = (list: Array<RefNode<T>>): void => {
    for (const node of list) {
      if (node.kind === 'folder' && node.hasActiveDescendant) {
        keys.add(node.key);
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return keys;
}

/** Every folder key in a (already filtered) tree — used while filtering. */
export function collectAllFolderKeys<T>(nodes: Array<RefNode<T>>): Set<string> {
  const keys = new Set<string>();
  const walk = (list: Array<RefNode<T>>): void => {
    for (const node of list) {
      if (node.kind === 'folder') {
        keys.add(node.key);
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return keys;
}

/**
 * Depth-first walk of the rows that are actually visible. A collapsed folder
 * contributes only its own row; `expandAll` (filter active) temporarily opens
 * every folder without mutating the caller's saved expansion set.
 */
export function flattenTree<T>(
  nodes: Array<RefNode<T>>,
  expanded: ReadonlySet<string>,
  options: { expandAll?: boolean } = {},
): Array<FlatRow<T>> {
  const rows: Array<FlatRow<T>> = [];
  const walk = (list: Array<RefNode<T>>, depth: number): void => {
    for (const node of list) {
      rows.push({ node, depth });
      if (node.kind === 'folder' && (options.expandAll || expanded.has(node.key))) {
        walk(node.children, depth + 1);
      }
    }
  };
  walk(nodes, 0);
  return rows;
}
