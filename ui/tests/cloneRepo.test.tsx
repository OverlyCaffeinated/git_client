/**
 * GIT-96: clone / init UI flow.
 *
 * There is no DOM runner here, so `react-test-renderer` mounts the real dialog
 * and EmptyState trees and fires their props directly; IPC is observed through
 * a temporary `host.invoke` stub. The pure folder-name derivation and palette
 * entries are asserted alongside the interactive flow.
 */
import assert from 'node:assert/strict';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';

import { EmptyState } from '../src/components/EmptyState';
import { CloneRepoDialog, deriveFolderName, previewPath } from '../src/components/CloneRepoDialog';
import { InitRepoDialog } from '../src/components/InitRepoDialog';
import { buildCommands } from '../src/components/paletteCore';
import { host } from '../src/host';

function textOf(node: unknown): string[] {
  if (node == null || typeof node === 'boolean') return [];
  if (typeof node === 'string' || typeof node === 'number') return [String(node)];
  if (Array.isArray(node)) return node.flatMap(textOf);
  if (typeof node === 'object' && 'props' in node) {
    return textOf((node as ReactTestInstance).props.children);
  }
  return [];
}

function input(renderer: ReactTestRenderer, label: string): ReactTestInstance {
  const found = renderer.root.find(
    (node) => node.type === 'input' && node.props['aria-label'] === label,
  );
  return found;
}

function change(renderer: ReactTestRenderer, label: string, value: string): void {
  act(() => {
    input(renderer, label).props.onChange({ target: { value } });
  });
}

function submit(renderer: ReactTestRenderer): void {
  const form = renderer.root.findByType('form');
  act(() => {
    form.props.onSubmit({ preventDefault: () => {} });
  });
}

/** Submit and let a promise that settles immediately flush through `act`. */
async function submitAndFlush(renderer: ReactTestRenderer): Promise<void> {
  const form = renderer.root.findByType('form');
  await act(async () => {
    form.props.onSubmit({ preventDefault: () => {} });
  });
}

const originalInvoke = host.invoke;

async function main(): Promise<void> {
  // --- Pure derivation -------------------------------------------------------
  assert.equal(deriveFolderName('https://github.com/org/my-repo.git'), 'my-repo');
  assert.equal(deriveFolderName('https://github.com/org/my-repo.git/'), 'my-repo');
  assert.equal(deriveFolderName('git@github.com:org/my-repo.git'), 'my-repo');
  assert.equal(deriveFolderName('https://example.invalid/folder/'), 'folder');
  assert.equal(deriveFolderName('https://example.invalid/repo.git?tab=readme'), 'repo');
  assert.equal(deriveFolderName('file:///C:/repos/my-repo.git/'), 'my-repo');
  assert.equal(deriveFolderName('C:\\repos\\origin.git\\'), 'origin');
  // A scheme URL with no path segment must not yield the host or credentials.
  assert.equal(deriveFolderName('https://example.invalid/'), '');
  assert.equal(deriveFolderName('https://example.invalid'), '');
  assert.equal(deriveFolderName('https://alice:secret@github.com/'), '');
  assert.equal(deriveFolderName(''), '');
  assert.equal(previewPath('/tmp/projects/', 'my-repo'), '/tmp/projects/my-repo');

  // --- EmptyState renders Open / Clone / Init and wires their callbacks -----
  const markup = renderToStaticMarkup(
    <EmptyState onOpen={() => {}} onClone={() => {}} onInit={() => {}} />,
  );
  for (const label of ['Open Repository', 'Clone Repository...', 'Initialize Repository...']) {
    assert.ok(markup.includes(label), `EmptyState is missing ${label}`);
  }
  for (const className of ['empty-open-button', 'empty-clone-button', 'empty-init-button']) {
    assert.ok(markup.includes(className), `EmptyState is missing .${className}`);
  }

  const counts = { open: 0, clone: 0, init: 0 };
  let empty!: ReactTestRenderer;
  act(() => {
    empty = create(
      <EmptyState
        onOpen={() => { counts.open += 1; }}
        onClone={() => { counts.clone += 1; }}
        onInit={() => { counts.init += 1; }}
      />,
    );
  });
  try {
    for (const [className, key] of [
      ['empty-open-button', 'open'],
      ['empty-clone-button', 'clone'],
      ['empty-init-button', 'init'],
    ] as const) {
      const button = empty.root.find(
        (node) => node.type === 'button' && node.props.className === className,
      );
      act(() => {
        (button.props.onClick as () => void)();
      });
    }
    assert.deepEqual(counts, { open: 1, clone: 1, init: 1 });
  } finally {
    act(() => empty.unmount());
  }

  // --- Command Palette entries ----------------------------------------------
  const commands = buildCommands({ snapshot: null, tabs: [], activeTabId: '' });
  const cloneCommand = commands.find((command) => command.label === 'Clone Repository...');
  const initCommand = commands.find((command) => command.label === 'Initialize New Repository...');
  assert.ok(cloneCommand, 'palette offers Clone Repository...');
  assert.ok(initCommand, 'palette offers Initialize New Repository...');
  assert.deepEqual(cloneCommand?.action, { type: 'cloneRepo' });
  assert.deepEqual(initCommand?.action, { type: 'initRepo' });

  // --- Clone dialog: derive, call cloneRepository, open the returned path ----
  const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
  const opened: string[] = [];
  (host as unknown as {
    invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  }).invoke = async (command, args) => {
    calls.push({ command, args: args ?? {} });
    return '/private/repos/my-repo';
  };

  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(
      <CloneRepoDialog open onDone={(path) => opened.push(path)} onCancel={() => {}} />,
    );
  });
  try {
    change(renderer, 'Repository URL', 'https://github.com/org/my-repo.git');
    assert.equal(
      input(renderer, 'Destination folder name').props.value,
      'my-repo',
      'folder name is derived as the URL is typed',
    );
    // The derived name stays editable.
    change(renderer, 'Destination folder name', 'custom-name');
    change(renderer, 'Parent directory', '/tmp/projects');
    const preview = renderer.root.find((node) => node.props['data-testid'] === 'clone-target-preview');
    assert.equal(textOf(preview.props.children).join(''), '/tmp/projects/custom-name');

    // Loading state: a pending clone disables submit and shows the progress label.
    let finish!: (path: string) => void;
    (host as unknown as {
      invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
    }).invoke = (command, args) => {
      calls.push({ command, args: args ?? {} });
      return new Promise<string>((resolve) => {
        finish = resolve;
      });
    };
    submit(renderer);
    const pending = renderer.root.find((node) => node.type === 'button' && node.props.type === 'submit');
    assert.equal(pending.props.disabled, true, 'submit is disabled while cloning');
    assert.match(textOf(pending.props.children).join(''), /Cloning repository\.\.\./);
    await act(async () => {
      finish('/private/repos/from-promise');
    });
    assert.deepEqual(opened, ['/private/repos/from-promise']);

    // The successful clone was sent with flat camelCase params.
    assert.equal(calls.at(-1)?.command, 'clone_repository');
    assert.deepEqual(calls.at(-1)?.args, {
      url: 'https://github.com/org/my-repo.git',
      parentDir: '/tmp/projects',
      folderName: 'custom-name',
    });
  } finally {
    act(() => renderer.unmount());
  }

  // --- Error path: credentials in a failed URL are redacted -----------------
  (host as unknown as {
    invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  }).invoke = async () => {
    throw {
      message: 'fatal: unable to access https://alice:secret@example.com/repo.git',
      details: 'git clone -- https://alice:secret@example.com/repo.git /tmp/projects/x',
    };
  };
  act(() => {
    renderer = create(
      <CloneRepoDialog open onDone={(path) => opened.push(path)} onCancel={() => {}} />,
    );
  });
  try {
    change(renderer, 'Repository URL', 'https://example.invalid/repo.git');
    change(renderer, 'Parent directory', '/tmp/projects');
    await submitAndFlush(renderer);
    const alert = renderer.root.find((node) => node.props.role === 'alert');
    const shown = textOf(alert.props.children).join('');
    assert.match(shown, /\*\*\*@example\.com/);
    assert.doesNotMatch(shown, /secret/);
    assert.equal(opened.length, 1, 'a failed clone never opens a tab');
    const retry = renderer.root.find((node) => node.type === 'button' && node.props.type === 'submit');
    assert.equal(retry.props.disabled, false, 'submit is re-enabled after failure');
  } finally {
    act(() => renderer.unmount());
    host.invoke = originalInvoke;
  }

  // --- Init dialog calls initRepository with the default branch -------------
  const initCalls: Array<[string, string | null | undefined]> = [];
  const initOpened: string[] = [];
  act(() => {
    renderer = create(
      <InitRepoDialog
        open
        init={async (targetDir, defaultBranch) => {
          initCalls.push([targetDir, defaultBranch]);
          return '/tmp/projects/fresh';
        }}
        onDone={(path) => initOpened.push(path)}
        onCancel={() => {}}
      />,
    );
  });
  try {
    assert.equal(input(renderer, 'Initial branch').props.value, 'main');
    change(renderer, 'Folder to initialize', '/tmp/projects/fresh');
    await submitAndFlush(renderer);
    assert.deepEqual(initCalls, [['/tmp/projects/fresh', 'main']]);
    assert.deepEqual(initOpened, ['/tmp/projects/fresh']);
  } finally {
    act(() => renderer.unmount());
  }

  // --- Busy mirroring: App's Escape guard must see in-flight clone/init -----
  const cloneBusySignals: boolean[] = [];
  let finishClone!: (path: string) => void;
  (host as unknown as {
    invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
  }).invoke = () =>
    new Promise<string>((resolve) => {
      finishClone = resolve;
    });
  act(() => {
    renderer = create(
      <CloneRepoDialog
        open
        onBusyChange={(busy) => cloneBusySignals.push(busy)}
        onDone={() => {}}
        onCancel={() => {}}
      />,
    );
  });
  try {
    change(renderer, 'Repository URL', 'https://example.invalid/repo.git');
    change(renderer, 'Parent directory', '/tmp/projects');
    submit(renderer);
    assert.deepEqual(cloneBusySignals, [true], 'clone mirrors busy=true while in flight');
    act(() => renderer.unmount());
    assert.deepEqual(
      cloneBusySignals,
      [true, false],
      'closing a dialog mid-clone clears the mirrored busy flag',
    );
  } finally {
    await act(async () => {
      finishClone('/tmp/projects/repo');
    });
  }

  const initBusySignals: boolean[] = [];
  let finishInit!: (path: string) => void;
  act(() => {
    renderer = create(
      <InitRepoDialog
        open
        init={() =>
          new Promise<string>((resolve) => {
            finishInit = resolve;
          })
        }
        onBusyChange={(busy) => initBusySignals.push(busy)}
        onDone={() => {}}
        onCancel={() => {}}
      />,
    );
  });
  try {
    change(renderer, 'Folder to initialize', '/tmp/projects/fresh');
    submit(renderer);
    assert.deepEqual(initBusySignals, [true], 'init mirrors busy=true while in flight');
    act(() => renderer.unmount());
    assert.deepEqual(
      initBusySignals,
      [true, false],
      'closing a dialog mid-init clears the mirrored busy flag',
    );
  } finally {
    await act(async () => {
      finishInit('/tmp/projects/fresh');
    });
    host.invoke = originalInvoke;
  }

  console.log('GIT-96 clone/init UI tests passed');
  // React's async `act` installs a MessageChannel scheduler in Node, which
  // otherwise keeps the event loop alive after the assertions finish.
  process.exit(0);
}

main().catch((error) => {
  host.invoke = originalInvoke;
  console.error(error);
  process.exit(1);
});
