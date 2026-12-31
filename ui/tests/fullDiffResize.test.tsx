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
  FULL_DIFF_MAIN_MIN,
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

function pointerDown(handle: Node, clientX: number, button = 0): void {
  act(() => {
    (handle.props.onPointerDown as (event: unknown) => void)({
      clientX,
      button,
      preventDefault: () => {},
    });
  });
}

function mouseDown(handle: Node, clientX: number, button = 0): void {
  act(() => {
    (handle.props.onMouseDown as (event: unknown) => void)({
      clientX,
      button,
      preventDefault: () => {},
    });
  });
}

function assertNoDragListeners(): void {
  for (const type of ['pointermove', 'pointerup', 'pointercancel', 'mousemove', 'mouseup']) {
    assert.equal(listeners.get(type)?.size ?? 0, 0, `no ${type} drag listener remains`);
  }
  assert.equal(bodyClasses.has('is-resizing'), false, 'body is-resizing class removed');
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

  /* 6. Responsive fitting clamps the rendered column and aria-valuenow without
        overwriting the user's persisted preference, and restores it when the
        window widens. */
  fakeWindow.innerWidth = 1400;
  storage.set(FULL_DIFF_SIDEBAR_WIDTH_KEY, '600');
  const fitted = 900 - FULL_DIFF_MAIN_MIN - HANDLE_WIDTH; // 534 keeps the main pane >= 360px
  renderer = mount();
  try {
    assert.equal(separator(renderer).props['aria-valuenow'], 600);
    fakeWindow.innerWidth = 900;
    fireWindow('resize');
    assert.equal(columns(renderer), `${fitted}px ${HANDLE_WIDTH}px minmax(0, 1fr)`);
    assert.equal(separator(renderer).props['aria-valuenow'], fitted, 'ARIA reports fitted width');
    assert.equal(storage.get(FULL_DIFF_SIDEBAR_WIDTH_KEY), '600', 'storage is untouched');

    fakeWindow.innerWidth = 1400;
    fireWindow('resize');
    assert.equal(columns(renderer), `600px ${HANDLE_WIDTH}px minmax(0, 1fr)`);
    assert.equal(separator(renderer).props['aria-valuenow'], 600);

    // Reopening in a narrow viewport fits again while keeping the preference.
    act(() => renderer.unmount());
    fakeWindow.innerWidth = 900;
    renderer = mount();
    assert.equal(separator(renderer).props['aria-valuenow'], fitted);
    assert.equal(storage.get(FULL_DIFF_SIDEBAR_WIDTH_KEY), '600');
    fakeWindow.innerWidth = 1400;
    fireWindow('resize');
    assert.equal(separator(renderer).props['aria-valuenow'], 600);
  } finally {
    act(() => renderer.unmount());
    fakeWindow.innerWidth = 1400;
  }

  /* 7. Closing the modal mid-drag (while it renders null, not unmounted)
        releases global listeners and the body-wide is-resizing class. */
  storage.set(FULL_DIFF_SIDEBAR_WIDTH_KEY, '300');
  renderer = mount();
  try {
    pointerDown(separator(renderer), 100);
    assert.equal(bodyClasses.has('is-resizing'), true);
    assert.match(separator(renderer).props.className, /pane-handle is-dragging/);
    act(() => {
      renderer.update(<FullDiffModal {...baseProps} open={false} />);
    });
    assert.equal(renderer.toJSON(), null);
    assertNoDragListeners();

    // Reopening gives a clean, draggable handle.
    act(() => {
      renderer.update(<FullDiffModal {...baseProps} open={true} />);
    });
    assert.equal(separator(renderer).props.className, 'pane-handle');
    pointerDown(separator(renderer), 100);
    assert.equal(bodyClasses.has('is-resizing'), true);
    fireWindow('pointerup');
    assertNoDragListeners();
  } finally {
    act(() => renderer.unmount());
  }

  /* 8. Only the primary (left) button starts a resize drag. */
  storage.set(FULL_DIFF_SIDEBAR_WIDTH_KEY, '300');
  renderer = mount();
  try {
    for (const button of [1, 2]) {
      pointerDown(separator(renderer), 100, button);
      assert.equal(separator(renderer).props.className, 'pane-handle');
      assertNoDragListeners();
      mouseDown(separator(renderer), 100, button);
      assert.equal(separator(renderer).props.className, 'pane-handle');
      assertNoDragListeners();
    }
    pointerDown(separator(renderer), 100, 0);
    assert.match(separator(renderer).props.className, /pane-handle is-dragging/);
    fireWindow('pointerup');
    assertNoDragListeners();
  } finally {
    act(() => renderer.unmount());
  }

  /* 9. Dragging starts from the fitted width in a narrow viewport, so small
        movements have an immediate effect instead of a dead zone. */
  fakeWindow.innerWidth = 900;
  storage.set(FULL_DIFF_SIDEBAR_WIDTH_KEY, '600');
  renderer = mount();
  try {
    assert.equal(separator(renderer).props['aria-valuenow'], fitted);
    // With the old startWidth=600 this 50px leftward drag had no visible effect.
    pointerDown(separator(renderer), 100);
    fireWindow('pointermove', { clientX: 50 });
    assert.equal(separator(renderer).props['aria-valuenow'], fitted - 50);
    assert.equal(columns(renderer), `${fitted - 50}px ${HANDLE_WIDTH}px minmax(0, 1fr)`);
    assert.equal(storage.get(FULL_DIFF_SIDEBAR_WIDTH_KEY), String(fitted - 50));
    fireWindow('pointercancel');
    assertNoDragListeners();

    pointerDown(separator(renderer), 100);
    fireWindow('pointermove', { clientX: 120 });
    assert.equal(separator(renderer).props['aria-valuenow'], fitted - 30);
    assert.equal(storage.get(FULL_DIFF_SIDEBAR_WIDTH_KEY), String(fitted - 30));
    // Dragging far right still respects the fitted cap (main pane >= 360px).
    fireWindow('pointermove', { clientX: 1000 });
    assert.equal(separator(renderer).props['aria-valuenow'], fitted);
    assert.equal(columns(renderer), `${fitted}px ${HANDLE_WIDTH}px minmax(0, 1fr)`);
    assert.equal(storage.get(FULL_DIFF_SIDEBAR_WIDTH_KEY), String(FULL_DIFF_SIDEBAR_MAX));
    fireWindow('pointerup');
    assertNoDragListeners();
  } finally {
    act(() => renderer.unmount());
    fakeWindow.innerWidth = 1400;
  }

  /* 10. Keyboard stepping starts from the fitted width and persists the
         clamped result; aria-valuenow always reports the fitted width. */
  fakeWindow.innerWidth = 900;
  storage.set(FULL_DIFF_SIDEBAR_WIDTH_KEY, '600');
  renderer = mount();
  try {
    assert.equal(separator(renderer).props['aria-valuenow'], fitted);
    keyDown(separator(renderer), 'ArrowLeft');
    assert.equal(separator(renderer).props['aria-valuenow'], fitted - 16);
    assert.equal(storage.get(FULL_DIFF_SIDEBAR_WIDTH_KEY), String(fitted - 16));
    keyDown(separator(renderer), 'ArrowRight');
    assert.equal(separator(renderer).props['aria-valuenow'], fitted);
    assert.equal(storage.get(FULL_DIFF_SIDEBAR_WIDTH_KEY), String(fitted));
    keyDown(separator(renderer), 'ArrowRight', true);
    assert.equal(
      separator(renderer).props['aria-valuenow'],
      fitted,
      'ARIA reports fitted width even when the preference exceeds it',
    );
    assert.equal(storage.get(FULL_DIFF_SIDEBAR_WIDTH_KEY), String(fitted + 48));
    keyDown(separator(renderer), 'Home');
    assert.equal(separator(renderer).props['aria-valuenow'], FULL_DIFF_SIDEBAR_MIN);
    assert.equal(storage.get(FULL_DIFF_SIDEBAR_WIDTH_KEY), String(FULL_DIFF_SIDEBAR_MIN));
    keyDown(separator(renderer), 'End');
    assert.equal(
      separator(renderer).props['aria-valuenow'],
      fitted,
      'ARIA reports fitted width even when stored preference is MAX',
    );
    assert.equal(storage.get(FULL_DIFF_SIDEBAR_WIDTH_KEY), String(FULL_DIFF_SIDEBAR_MAX));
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
