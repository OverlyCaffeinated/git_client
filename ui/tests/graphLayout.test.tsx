/**
 * GIT-101: virtualized Timeline / GraphCanvas layout tests at non-default
 * font scales. React is mounted with `react-test-renderer` in Node (no DOM).
 */
import assert from 'node:assert/strict';
import TestRenderer, { act } from 'react-test-renderer';

import {
  GRAPH_ROW_HEIGHT,
  GraphCanvas,
  graphRowHeight,
} from '../src/components/GraphCanvas';
import { Timeline } from '../src/components/Timeline';
import { disposeFontSize, setFontScalePercent } from '../src/fontSize';
import type { CommitSummary, GraphLayout, RepoSnapshot } from '../src/types';

const noop = (): void => {};
const listeners = new Map<string, Array<() => void>>();
const properties = new Map<string, string>();
const fakeDocument = {
  documentElement: {
    style: {
      setProperty: (name: string, value: string) => properties.set(name, value),
      getPropertyValue: (name: string) => properties.get(name) ?? '',
    },
  },
  addEventListener: (type: string, fn: () => void) => {
    listeners.set(type, [...(listeners.get(type) ?? []), fn]);
  },
  removeEventListener: (type: string, fn: () => void) => {
    listeners.set(type, (listeners.get(type) ?? []).filter((entry) => entry !== fn));
  },
};
const fakeWindow = {
  innerWidth: 1280,
  innerHeight: 800,
  addEventListener: fakeDocument.addEventListener,
  removeEventListener: fakeDocument.removeEventListener,
};
(globalThis as unknown as { window: typeof fakeWindow }).window = fakeWindow;
(globalThis as unknown as { document: typeof fakeDocument }).document = fakeDocument;

function commit(index: number): CommitSummary {
  const hash = `hash-${index}`;
  return {
    hash,
    shortHash: hash.slice(0, 7),
    subject: `Commit ${index}`,
    authorName: 'Ada',
    authorEmail: 'ada@example.com',
    authorTime: 1_700_000_000 + index,
    parents: index > 0 ? [`hash-${index - 1}`] : [],
    committerName: 'Ada',
    committerEmail: 'ada@example.com',
    committerTime: 1_700_000_000 + index,
    hasBody: false,
    body: null,
  };
}

function layoutFor(count: number): GraphLayout {
  return {
    maxLane: 1,
    rows: Array.from({ length: count }, (_unused, index) => ({
      hash: `hash-${index}`,
      lane: index % 2,
      colorIndex: index % 2,
      connections:
        index > 0
          ? [{ toHash: `hash-${index - 1}`, toLane: (index - 1) % 2, kind: 'direct' as const }]
          : [],
    })),
  };
}

function snapshot(count: number): RepoSnapshot {
  return {
    path: '/repos/app',
    root: '/repos/app',
    name: 'app',
    head: {
      branch: 'main',
      detached: false,
      commitHash: `hash-${count - 1}`,
      shortHash: `hash-${count - 1}`,
      unborn: false,
    },
    commits: Array.from({ length: count }, (_unused, i) => commit(i)),
    decorations: {
      'hash-0': [{ type: 'head' }, { type: 'localBranch', data: { name: 'main', upstream: null } }],
    },
    branches: [],
    remoteBranches: [],
    tags: [],
    worktrees: [],
    status: { staged: [], unstaged: [], untracked: [], hasConflicts: false },
    ahead: 0,
    behind: 0,
    hasMoreCommits: false,
    historyScope: 'currentBranch',
    historyLimit: 1000,
    historyAnchor: null,
    operation: null,
    stashes: [],
  };
}

type Node = TestRenderer.ReactTestInstance;

function findAll(node: Node, predicate: (candidate: Node) => boolean): Node[] {
  return node.findAll(predicate);
}

function main(): void {
  disposeFontSize();

  /* 1. Row-height derivation from the active text scale. */
  assert.equal(GRAPH_ROW_HEIGHT, 28);
  assert.equal(graphRowHeight(0.85), 24);
  assert.equal(graphRowHeight(1), 28);
  assert.equal(graphRowHeight(1.25), 35);
  assert.equal(graphRowHeight(1.5), 42);
  assert.equal(graphRowHeight(Number.NaN), 28, 'invalid scale falls back to 1');

  const layout = layoutFor(3);
  const decorations = {
    // Three long labels force a wrap onto the second pill line.
    'hash-0': [
      { type: 'head' as const },
      { type: 'localBranch' as const, data: { name: 'feature/very-long-branch-name', upstream: null } },
      { type: 'remoteBranch' as const, data: { remote: 'origin', name: 'another-long-branch' } },
      { type: 'tag' as const, data: { name: 'v1.0.0', annotated: false } },
    ],
  };

  /* 2. GraphCanvas with an explicit non-default row height: node, edge and pill
        geometry all share the same scaled coordinates. */
  for (const rowHeight of [24, 35, 42]) {
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        <GraphCanvas
          layout={layout}
          commits={snapshot(3).commits}
          decorations={decorations}
          selectedHash={null}
          maxLane={1}
          rowHeight={rowHeight}
        />,
      );
    });
    try {
      const svg = renderer.root.findByType('svg');
      assert.equal(svg.props.height, 3 * rowHeight, `svg height at rowHeight=${rowHeight}`);
      assert.equal(svg.props.viewBox, `0 0 ${svg.props.width} ${3 * rowHeight}`);
      const circles = findAll(renderer.root, (n) => n.type === 'circle');
      // One graph node per row (no selected ring).
      assert.equal(circles.length, 3);
      circles.forEach((circle, index) => {
        assert.equal(circle.props.cy, index * rowHeight + rowHeight / 2);
      });
      const edges = findAll(renderer.root, (n) => n.type === 'path');
      assert.equal(edges.length, 2);
      // Edge from row 1 (lane 1, x=33) to row 0 (lane 0, x=11).
      assert.equal(edges[0].props.d.includes(`M 33 ${rowHeight * 1.5}`), true);
      assert.equal(edges[0].props.d.endsWith(`${rowHeight / 2}`), true);
      const pillRects = findAll(renderer.root, (n) => n.type === 'rect');
      assert.ok(pillRects.length >= 3, 'multiple ref pills render');
      for (const rect of pillRects) {
        const rowIndex = Math.floor(rect.props.y / rowHeight);
        assert.ok(
          rect.props.y >= rowIndex * rowHeight &&
            rect.props.y + rect.props.height <= (rowIndex + 1) * rowHeight,
          `pill stays inside its scaled row (rowHeight=${rowHeight})`,
        );
      }
    } finally {
      act(() => renderer.unmount());
    }
  }

  /* 3. GraphCanvas follows the font-scale store when no explicit rowHeight is
        passed (e.g. standalone embedding). */
  {
    disposeFontSize();
    setFontScalePercent(150);
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        <GraphCanvas
          layout={layout}
          commits={snapshot(3).commits}
          decorations={decorations}
          selectedHash={null}
          maxLane={1}
        />,
      );
    });
    try {
      assert.equal(renderer.root.findByType('svg').props.height, 3 * 42);
    } finally {
      act(() => renderer.unmount());
      disposeFontSize();
    }
  }

  /* 4. Timeline virtualized spacer, window and rows scale together with
        GraphCanvas at 85%, 125% and 150%. */
  for (const percent of [85, 125, 150]) {
    disposeFontSize();
    setFontScalePercent(percent);
    const expected = graphRowHeight(percent / 100);
    const total = 100;
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        <Timeline
          snapshot={snapshot(total)}
          layout={layoutFor(total)}
          selectedHash={null}
          onSelect={noop}
        />,
      );
    });
    try {
      const spacer = renderer.root.findByProps({ className: 'timeline-spacer' });
      assert.equal(spacer.props.style.height, total * expected, `spacer at ${percent}%`);

      const rows = findAll(
        renderer.root,
        (n) => typeof n.props.className === 'string' && n.props.className.startsWith('timeline-row'),
      );
      assert.ok(rows.length > 8, 'virtualized window renders overscan rows');
      rows.forEach((row, offset) => {
        assert.equal(row.props.style.height, expected, `row height at ${percent}%`);
        assert.equal(row.props.style.top, offset * expected, `row offset at ${percent}%`);
      });

      const windowEl = renderer.root.findByProps({ className: 'timeline-window' });
      assert.equal(windowEl.props.style.top, 0);
      const svg = renderer.root.findByType('svg');
      assert.equal(
        svg.props.height,
        rows.length * expected,
        `GraphCanvas height matches the timeline window at ${percent}%`,
      );
      const circles = findAll(renderer.root, (n) => n.type === 'circle');
      assert.equal(circles.length, rows.length, 'one graph node per visible row');
      circles.forEach((circle, offset) => {
        assert.equal(circle.props.cy, offset * expected + expected / 2);
      });
      assert.equal(properties.get('--font-scale'), String(percent / 100));
    } finally {
      act(() => renderer.unmount());
      disposeFontSize();
    }
  }

  /* 5. Zooming out near the bottom of a long history keeps the viewport
        anchored (GIT-101 review fix). The pre-scale scrollTop exceeds the new
        total content height, so the out-of-bounds clamp must not reset to the
        top before the row-height anchor scales the position. */
  {
    disposeFontSize();
    setFontScalePercent(150);
    const total = 100;
    const tallRow = graphRowHeight(1.5); // 42
    const shortRow = graphRowHeight(1); // 28
    const fakeTimeline = { scrollTop: 0, clientHeight: 600 };
    let renderer!: TestRenderer.ReactTestRenderer;
    act(() => {
      renderer = TestRenderer.create(
        <Timeline
          snapshot={snapshot(total)}
          layout={layoutFor(total)}
          selectedHash={null}
          onSelect={noop}
        />,
        {
          createNodeMock: (element) =>
            element.type === 'div' && element.props.className === 'timeline'
              ? fakeTimeline
              : null,
        },
      );
    });
    try {
      const windowTop = () =>
        renderer.root.findByProps({ className: 'timeline-window' }).props.style.top as number;

      // Scroll to the bottom of the taller layout (4200px content, 600px view).
      fakeTimeline.scrollTop = total * tallRow - fakeTimeline.clientHeight;
      act(() => {
        renderer.root.findByProps({ className: 'timeline' }).props.onScroll({
          currentTarget: fakeTimeline,
        });
      });
      const anchoredIndex = Math.floor(fakeTimeline.scrollTop / tallRow);
      assert.equal(windowTop(), (anchoredIndex - 8) * tallRow);

      // Zoom out: 3600 > total * 28 (2800) would trip the clamp if it ran
      // first. The anchor scales to 2400 and the same commit stays visible.
      act(() => setFontScalePercent(100));
      assert.equal(fakeTimeline.scrollTop, Math.round(3600 * shortRow / tallRow));
      assert.equal(windowTop(), (anchoredIndex - 8) * shortRow);
      assert.ok(windowTop() > 0, 'viewport stays near the bottom instead of jumping to top');

      // A filter shrinking the list at an unchanged row height still clamps
      // the out-of-bounds scroll position back to the top.
      act(() => {
        renderer.update(
          <Timeline
            snapshot={snapshot(5)}
            layout={layoutFor(5)}
            selectedHash={null}
            onSelect={noop}
          />,
        );
      });
      assert.equal(fakeTimeline.scrollTop, 0);
      assert.equal(windowTop(), 0);
    } finally {
      act(() => renderer.unmount());
      disposeFontSize();
    }
  }

  console.log('graph layout scaling tests passed');
}

main();
