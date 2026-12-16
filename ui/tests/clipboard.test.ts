/** Pure-Node tests for GIT-100: dual-host clipboard helper + full-name copy values. */
import assert from 'node:assert/strict';

import { copyTextToClipboard } from '../src/clipboard';
import { localBranchCopyName, remoteBranchCopyName } from '../src/components/branchCopy';
import {
  buildLocalBranchTree,
  buildRemoteBranchTree,
  flattenTree,
  type LeafNode,
} from '../src/components/branchTree';
import type { BranchInfo, RemoteBranchInfo } from '../src/types';

function setGlobal(name: 'navigator' | 'document', value: unknown): void {
  Object.defineProperty(globalThis, name, {
    value,
    configurable: true,
    writable: true,
  });
}

interface FakeDocument {
  document: Document;
  textarea: {
    value: string;
    style: Record<string, string>;
    setAttribute(name: string, value: string): void;
    select(): void;
  };
  attrs: Array<[string, string]>;
  commands: string[];
  appended: unknown[];
  removed: unknown[];
  focusCalls: number;
}

/** Minimal DOM stand-in covering exactly the legacy-copy path's needs. */
function fakeDocument(exec: (command: string) => boolean): FakeDocument {
  const attrs: Array<[string, string]> = [];
  const commands: string[] = [];
  const appended: unknown[] = [];
  const removed: unknown[] = [];
  let selected = 0;
  let focusCalls = 0;
  const textarea = {
    value: '',
    style: {} as Record<string, string>,
    setAttribute(name: string, value: string) {
      attrs.push([name, value]);
    },
    select() {
      selected += 1;
    },
  };
  const previousFocus = {
    focus() {
      focusCalls += 1;
    },
  };
  const document = {
    activeElement: previousFocus,
    createElement(tag: string) {
      assert.equal(tag, 'textarea');
      return textarea;
    },
    body: {
      appendChild(node: unknown) {
        appended.push(node);
      },
      removeChild(node: unknown) {
        removed.push(node);
      },
    },
    execCommand(command: string) {
      commands.push(command);
      return exec(command);
    },
  };
  return {
    document: document as unknown as Document,
    textarea,
    attrs,
    commands,
    appended,
    removed,
    get focusCalls() {
      return focusCalls;
    },
  };
}

function branch(name: string): BranchInfo {
  return {
    name,
    isActive: false,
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

function leafFor(name: string): LeafNode<BranchInfo> {
  // Resolve the deepest displayed leaf of a grouped branch, never its folder.
  const local = flattenTree(buildLocalBranchTree([branch(name)]), new Set(), {
    expandAll: true,
  });
  const found = local.map(({ node }) => node).find((node) => node.kind === 'leaf');
  assert.ok(found && found.kind === 'leaf');
  return found as LeafNode<BranchInfo>;
}

async function main(): Promise<void> {
  // --- 1. Clipboard API success path -------------------------------------
  let written: string | null = null;
  setGlobal('navigator', {
    clipboard: {
      writeText: async (text: string) => {
        written = text;
      },
    },
  });
  setGlobal('document', undefined); // must not be touched when writeText works
  assert.equal(await copyTextToClipboard('dev/josh/GIT-100/copy-branch'), true);
  assert.equal(written, 'dev/josh/GIT-100/copy-branch');

  // --- 2. Fallback when the Clipboard API is absent -----------------------
  setGlobal('navigator', {}); // no clipboard
  const fallback = fakeDocument(() => true);
  setGlobal('document', fallback.document);
  assert.equal(await copyTextToClipboard('origin/feature/foo'), true);
  assert.equal(fallback.textarea.value, 'origin/feature/foo');
  assert.deepEqual(fallback.textarea.style, {
    position: 'fixed',
    top: '0',
    left: '0',
    opacity: '0',
  }); // WebKit top:0/left:0 scroll guard
  assert.ok(
    fallback.attrs.some(([key, value]) => key === 'readonly' && value === ''),
    'temporary textarea is readonly',
  );
  assert.deepEqual(fallback.commands, ['copy']);
  assert.equal(fallback.appended.length, 1);
  assert.equal(fallback.removed.length, 1);
  assert.equal(fallback.removed[0], fallback.textarea);
  assert.equal(fallback.focusCalls, 1, 'focus restored to previous element');

  // --- 3. Fallback when writeText throws (permission denied) --------------
  setGlobal('navigator', {
    clipboard: {
      writeText: async () => {
        throw new Error('denied');
      },
    },
  });
  const afterThrow = fakeDocument(() => true);
  setGlobal('document', afterThrow.document);
  assert.equal(await copyTextToClipboard('dev/team/feature/leaf'), true);
  assert.equal(afterThrow.textarea.value, 'dev/team/feature/leaf');
  assert.deepEqual(afterThrow.commands, ['copy']);

  // --- 4. execCommand failure reports false, still cleans up --------------
  setGlobal('navigator', {});
  const execThrow = fakeDocument(() => {
    throw new Error('execCommand blocked');
  });
  setGlobal('document', execThrow.document);
  assert.equal(await copyTextToClipboard('x'), false);
  assert.equal(execThrow.removed.length, 1);
  assert.equal(execThrow.focusCalls, 1);

  // --- 5. No clipboard API and no document -> false -----------------------
  setGlobal('navigator', undefined);
  setGlobal('document', undefined);
  assert.equal(await copyTextToClipboard('x'), false);

  // --- 6. Full branch names are the copy values (not grouped leaf labels) --
  const nestedLocal = leafFor('dev/josh/GIT-100/copy-branch');
  assert.equal(nestedLocal.name, 'copy-branch', 'row label is only the leaf segment');
  assert.equal(localBranchCopyName(nestedLocal.branch), 'dev/josh/GIT-100/copy-branch');
  assert.notEqual(localBranchCopyName(nestedLocal.branch), nestedLocal.name);

  const nestedRemote = remoteBranch('origin', 'feature/team/GIT-100');
  const remoteTree = buildRemoteBranchTree([nestedRemote]);
  const remoteFlat = flattenTree(remoteTree, new Set(), { expandAll: true });
  const remoteLeaf = remoteFlat
    .map(({ node }) => node)
    .find((node) => node.kind === 'leaf');
  assert.ok(remoteLeaf && remoteLeaf.kind === 'leaf');
  assert.equal(remoteLeaf.name, 'GIT-100', 'row label is only the leaf segment');
  assert.equal(remoteBranchCopyName(nestedRemote), 'origin/feature/team/GIT-100');
  assert.equal(remoteBranchCopyName(nestedRemote), remoteLeaf.fullName);

  console.log('clipboard tests passed');
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
