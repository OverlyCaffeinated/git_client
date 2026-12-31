/**
 * GIT-102: interactive Full Diff sidebar resize tests without a browser/DOM.
 *
 * `react-test-renderer` mounts the real FullDiffModal tree in Node; handlers and
 * global window listeners are driven directly to verify pointer/mouse drag,
 * keyboard resizing, double-click reset, responsive fitting and host storage
 * persistence on both host adapters (through the shared HostBridge seam).
 */
import assert from 'node:assert/strict';
import TestRenderer, { act } from 'react-test-renderer';

import { FullDiffModal, type FullDiffModalProps } from '../src/components/FullDiffModal';
import { host } from '../src/host';
import {
  FULL_DIFF_SIDEBAR_DEFAULT,
  FULL_DIFF_SIDEBAR_MAX,
  FULL_DIFF_SIDEBAR_MIN,
  FULL_DIFF_SIDEBAR_WIDTH_KEY,
  HANDLE_WIDTH,
} from '../src/paneLayout';
import type { FileDiffSummary } from '../src/types';

type Listener = (event: unknown) => void;
const listeners = new Map<string, Set<Listener>>();
const bodyClasses = new Set<string>();

const fakeWindow = {
  innerWidth: 1400,
  requestAnimationFrame: (callback: () => void) => {
    callback();
    return 1;
  },
  cancelAnimationFrame: () => {},
  addEventListener: (type: string, fn: Listener) => {
    listeners.set(type, new Set([...(listeners.get(type) ?? []), fn]));
  },
  removeEventListener: (type: string, fn: Listener) => {
    listeners.get(type)?.delete(fn);
  },
};
const fakeDocument = {
  activeElement: null as HTMLElement | null,
  body: {
    classList: {
      add: (name: string) => bodyClasses.add(name),
      remove: (name: string) => bodyClasses.delete(name),
      contains: (name: string) => bodyClasses.has(name),
    },
  },
  getElementById: () => null,
};
(globalThis as unknown as { window: typeof fakeWindow }).window = fakeWindow;
(globalThis as unknown as { document: typeof fakeDocument }).document = fakeDocument;

/** Storage seam shared by Tauri and VS Code webviews. */
const storage = new Map<string, string>();
let storageBroken = false;
const originalGet = host.getStoredValue;
const originalSet = host.setStoredValue;
host.getStoredValue = (key: string) => {
  if (storageBroken) throw new Error('storage unavailable');
  return storage.get(key) ?? null;
};
host.setStoredValue = (key: string, value: string) => {
  if (storageBroken) throw new Error('storage unavailable');
  storage.set(key, value);
};

const files: FileDiffSummary[] = [
  {
    path: 'src/components/FullDiffModal.tsx',
    oldPath: null,
    status: 'modified',
    additions: 12,
    deletions: 3,
    isBinary: false,
  },
];
const baseProps: FullDiffModalProps = {
  open: true,
  title: 'Make sidebar split adjustable',
  files,
  loading: false,
  onClose: () => {},
};

type Node = TestRenderer.ReactTestInstance;

function separator(renderer: TestRenderer.ReactTestRenderer): Node {
  return renderer.root.find((node) => node.props.role === 'separator');
}

function body(renderer: TestRenderer.ReactTestRenderer): Node {
  return renderer.root.find(
    (node) => node.type === 'div' && node.props.className === 'full-diff-body',
  );
}

function columns(renderer: TestRenderer.ReactTestRenderer): string {
  return body(renderer).props.style.gridTemplateColumns as string;
}

function fireWindow(type: string, event: unknown = {}): void {
  act(() => {
    for (const listener of [...(listeners.get(type) ?? [])]) listener(event);
  });
}

function pointerDown(handle: Node, clientX: number): void {
  act(() => {
    (handle.props.onPointerDown as (event: unknown) => void)({
      clientX,
      preventDefault: () => {},
    });
  });
}

function mouseDown(handle: Node, clientX: number): void {
  act(() => {
    (handle.props.onMouseDown as (event: unknown) => void)({
      clientX,
      preventDefault: () => {},
    });
  });
}

function keyDown(handle: Node, key: string, shiftKey = false): {
  prevented: boolean;
  stopped: boolean;
} {
  let prevented = false;
  let stopped = false;
  act(() => {
    (handle.props.onKeyDown as (event: unknown) => void)({
      key,
      shiftKey,
      preventDefault: () => {
        prevented = true;
      },
      stopPropagation: () => {
        stopped = true;
      },
    });
  });
  return { prevented, stopped };
}

function mount(rendererProps: Partial<FullDiffModalProps> = {}): TestRenderer.ReactTestRenderer {
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(<FullDiffModal {...baseProps} {...rendererProps} />);
  });
  return renderer;
}

function main(): void {
  /* 1. Default initialization, ARIA contract and storage fallback. */
  storage.clear();
  storageBroken = true;
  let renderer = mount();
  try {
    const handle = separator(renderer);
    assert.equal(handle.props['aria-orientation'], 'vertical');
    assert.equal(handle.props['aria-label'], 'Resize changed files sidebar');
    assert.equal(handle.props['aria-valuemin'], FULL_DIFF_SIDEBAR_MIN);
    assert.equal(handle.props['aria-valuemax'], FULL_DIFF_SIDEBAR_MAX);
    assert.equal(handle.props['aria-valuenow'], FULL_DIFF_SIDEBAR_DEFAULT);
    assert.equal(handle.props.tabIndex, 0);
    assert.equal(columns(renderer), `${FULL_DIFF_SIDEBAR_DEFAULT}px ${HANDLE_WIDTH}px minmax(0, 1fr)`);
    assert.equal(body(renderer).findAll((node) => node.props.className === 'pane-handle').length, 1);
  } finally {
    act(() => renderer.unmount());
  }
  storageBroken = false;

  storage.set(FULL_DIFF_SIDEBAR_WIDTH_KEY, 'not a number');
  renderer = mount();
  try {
    assert.equal(separator(renderer).props['aria-valuenow'], FULL_DIFF_SIDEBAR_DEFAULT);
  } finally {
    act(() => renderer.unmount());
  }

  /* 2. Restores and clamps a persisted width. */
  storage.set(FULL_DIFF_SIDEBAR_WIDTH_KEY, '420');
  renderer = mount();
  try {
    assert.equal(separator(renderer).props['aria-valuenow'], 420);
    assert.equal(columns(renderer), `420px ${HANDLE_WIDTH}px minmax(0, 1fr)`);
  } finally {
    act(() => renderer.unmount());
  }

  storage.set(FULL_DIFF_SIDEBAR_WIDTH_KEY, '5000');
  renderer = mount();
  try {
    assert.equal(separator(renderer).props['aria-valuenow'], FULL_DIFF_SIDEBAR_MAX);
  } finally {
    act(() => renderer.unmount());
  }

  storage.set(FULL_DIFF_SIDEBAR_WIDTH_KEY, '12');
  renderer = mount();
  try {
    assert.equal(separator(renderer).props['aria-valuenow'], FULL_DIFF_SIDEBAR_MIN);
  } finally {
    act(() => renderer.unmount());
  }

  /* 3. Pointer drag updates width, classes and host storage; pointerup cleans up. */
  storage.set(FULL_DIFF_SIDEBAR_WIDTH_KEY, '300');
  renderer = mount();
  try {
    let handle = separator(renderer);
    pointerDown(handle, 100);
    assert.match(handle.props.className, /pane-handle is-dragging/);
    assert.equal(bodyClasses.has('is-resizing'), true);

    fireWindow('pointermove', { clientX: 180 });
    handle = separator(renderer);
    assert.equal(handle.props['aria-valuenow'], 380);
    assert.equal(columns(renderer), `380px ${HANDLE_WIDTH}px minmax(0, 1fr)`);
    assert.equal(storage.get(FULL_DIFF_SIDEBAR_WIDTH_KEY), '380');

    fireWindow('pointerup');
    assert.equal(bodyClasses.has('is-resizing'), false);
    assert.equal(separator(renderer).props.className, 'pane-handle');
    assert.equal(listeners.get('pointermove')?.size, 0, 'global pointermove listener removed');
    assert.equal(listeners.get('pointerup')?.size, 0, 'global pointerup listener removed');
    assert.equal(listeners.get('mousemove')?.size, 0, 'global mousemove listener removed');
    assert.equal(listeners.get('mouseup')?.size, 0, 'global mouseup listener removed');

    // Dragging far right clamps to MAX; far left clamps to MIN.
    pointerDown(separator(renderer), 0);
    fireWindow('pointermove', { clientX: 1000 });
    assert.equal(separator(renderer).props['aria-valuenow'], FULL_DIFF_SIDEBAR_MAX);
    assert.equal(storage.get(FULL_DIFF_SIDEBAR_WIDTH_KEY), String(FULL_DIFF_SIDEBAR_MAX));
    fireWindow('pointermove', { clientX: -1000 });
    assert.equal(separator(renderer).props['aria-valuenow'], FULL_DIFF_SIDEBAR_MIN);
    assert.equal(storage.get(FULL_DIFF_SIDEBAR_WIDTH_KEY), String(FULL_DIFF_SIDEBAR_MIN));
    fireWindow('pointerup');

    // Mouse-only drag path works identically.
    mouseDown(separator(renderer), 50);
    fireWindow('mousemove', { clientX: 100 });
    assert.equal(separator(renderer).props['aria-valuenow'], FULL_DIFF_SIDEBAR_MIN + 50);
    fireWindow('mouseup');
    assert.equal(listeners.get('mousemove')?.size, 0);
  } finally {
    act(() => renderer.unmount());
  }

  /* 4. Keyboard resizing and double-click reset. */
  storage.set(FULL_DIFF_SIDEBAR_WIDTH_KEY, '300');
  renderer = mount();
  try {
    let event = keyDown(separator(renderer), 'ArrowRight');
    assert.equal(event.prevented, true);
    assert.equal(event.stopped, true);
    assert.equal(separator(renderer).props['aria-valuenow'], 316);
    assert.equal(storage.get(FULL_DIFF_SIDEBAR_WIDTH_KEY), '316');

    keyDown(separator(renderer), 'ArrowRight', true);
    assert.equal(separator(renderer).props['aria-valuenow'], 364);

    keyDown(separator(renderer), 'ArrowLeft');
    assert.equal(separator(renderer).props['aria-valuenow'], 348);

    keyDown(separator(renderer), 'ArrowLeft', true);
    assert.equal(separator(renderer).props['aria-valuenow'], 300);

    keyDown(separator(renderer), 'Home');
    assert.equal(separator(renderer).props['aria-valuenow'], FULL_DIFF_SIDEBAR_MIN);
    keyDown(separator(renderer), 'End');
    assert.equal(separator(renderer).props['aria-valuenow'], FULL_DIFF_SIDEBAR_MAX);
    assert.equal(columns(renderer), `${FULL_DIFF_SIDEBAR_MAX}px ${HANDLE_WIDTH}px minmax(0, 1fr)`);

    act(() => {
      (separator(renderer).props.onDoubleClick as () => void)();
    });
    assert.equal(separator(renderer).props['aria-valuenow'], FULL_DIFF_SIDEBAR_DEFAULT);
    assert.equal(columns(renderer), `${FULL_DIFF_SIDEBAR_DEFAULT}px ${HANDLE_WIDTH}px minmax(0, 1fr)`);
    assert.equal(storage.get(FULL_DIFF_SIDEBAR_WIDTH_KEY), String(FULL_DIFF_SIDEBAR_DEFAULT));
  } finally {
    act(() => renderer.unmount());
  }

  /* 5. Unmount mid-drag cleans up global listeners. */
  renderer = mount();
  pointerDown(separator(renderer), 0);
  assert.ok((listeners.get('pointermove')?.size ?? 0) > 0);
  act(() => renderer.unmount());
  assert.equal(listeners.get('pointermove')?.size, 0, 'unmount removes drag listeners');
  assert.equal(bodyClasses.has('is-resizing'), false);

  /* 6. Responsive fitting clamps the rendered column without overwriting the
        user's persisted preference, and restores it when the window widens. */
  fakeWindow.innerWidth = 1400;
  storage.set(FULL_DIFF_SIDEBAR_WIDTH_KEY, '600');
  renderer = mount();
  try {
    assert.equal(separator(renderer).props['aria-valuenow'], 600);
    const fitted = 900 - 360 - HANDLE_WIDTH; // 534 keeps the main pane >= 360px
    fakeWindow.innerWidth = 900;
    fireWindow('resize');
    assert.equal(columns(renderer), `${fitted}px ${HANDLE_WIDTH}px minmax(0, 1fr)`);
    assert.equal(separator(renderer).props['aria-valuenow'], 600, 'preference is preserved');
    assert.equal(storage.get(FULL_DIFF_SIDEBAR_WIDTH_KEY), '600', 'storage is untouched');

    fakeWindow.innerWidth = 1400;
    fireWindow('resize');
    assert.equal(columns(renderer), `600px ${HANDLE_WIDTH}px minmax(0, 1fr)`);

    // Reopening the modal restores the same preference.
    act(() => renderer.unmount());
    renderer = mount();
    assert.equal(separator(renderer).props['aria-valuenow'], 600);
  } finally {
    act(() => renderer.unmount());
    fakeWindow.innerWidth = 1400;
  }

  host.getStoredValue = originalGet;
  host.setStoredValue = originalSet;
  console.log('Full Diff sidebar resize UI tests passed');
}

try {
  main();
} catch (error) {
  host.getStoredValue = originalGet;
  host.setStoredValue = originalSet;
  console.error(error);
  process.exit(1);
}
