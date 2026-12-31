import * as React from 'react';
import { getFontScale, subscribeFontSize } from '../fontSize';
import { subscribeTheme } from '../theme';
import type { CommitSummary, Decoration, GraphLayout, GraphRow } from '../types';
import {
  edgeTargetY,
  fitPillLabel,
  indexRowsByHash,
  rowCenterY,
  visibleEdges,
  windowRowTop,
} from './graphWindow';

/** Base row height at 100% text scale, shared with the virtualized Timeline. */
export const GRAPH_ROW_HEIGHT = 28;

/**
 * GIT-101: derive the active row height from the UI text scale so nodes, rail
 * edges, ref pills and virtualized scroll math stay aligned at every scale.
 * The scale multiplies the base height (28 -> 24 at 85%, 42 at 150%).
 */
export function graphRowHeight(scale: number): number {
  const safe = Number.isFinite(scale) && scale > 0 ? scale : 1;
  return Math.max(1, Math.round(GRAPH_ROW_HEIGHT * safe));
}

/** Length of the stub drawn for a parent that is absent from the layout
 * (filtered out or not loaded yet). A full row would point at the centre of an
 * unrelated commit and read as a false parent/child connection. */
const MISSING_PARENT_STUB = 10;

const LANE_WIDTH = 22;
const NODE_RADIUS = 5;
const DECORATION_AREA = 240;
const PILL_GAP = 4;
const PILL_MAX_WIDTH = 150;

/**
 * GIT-99: the graph is SVG, so its colors are resolved from CSS custom
 * properties rather than hardcoded hex. These dark values are only fallbacks
 * for environments without `getComputedStyle` (e.g. Node component tests).
 */
const FALLBACK_LANE_COLORS = [
  '#58a6ff',
  '#f778ba',
  '#ffb454',
  '#7ee787',
  '#d2a8ff',
  '#56d4dd',
  '#ff8a65',
  '#a5d6ff',
];

interface PillKindStyle {
  background: string;
  border: string;
  text: string;
}

type PillKind = 'head' | 'localBranch' | 'remoteBranch' | 'tag';

const FALLBACK_PILL_STYLES: Record<PillKind, PillKindStyle> = {
  head: { background: '#f85149', border: '#ff7b72', text: '#ffffff' },
  localBranch: { background: '#1f6feb', border: '#58a6ff', text: '#ffffff' },
  remoteBranch: { background: '#8957e5', border: '#bc8cff', text: '#ffffff' },
  tag: { background: '#9e6a03', border: '#e3b341', text: '#fff8dc' },
};

interface GraphPalette {
  lanes: string[];
  pills: Record<PillKind, PillKindStyle>;
}

/** Read a computed CSS custom property, falling back when unavailable/empty. */
function cssVar(styles: CSSStyleDeclaration | null, name: string, fallback: string): string {
  const value = styles?.getPropertyValue(name)?.trim();
  return value || fallback;
}

/** Resolve the live (light/dark/VS Code) graph palette from the document. */
function readGraphPalette(): GraphPalette {
  let styles: CSSStyleDeclaration | null = null;
  try {
    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
      styles = window.getComputedStyle?.(document.documentElement) ?? null;
    }
  } catch {
    styles = null;
  }
  const fallbackPills = FALLBACK_PILL_STYLES;
  const pill = (kind: PillKind): PillKindStyle => ({
    background: cssVar(styles, `--pill-${kind}-bg`, fallbackPills[kind].background),
    border: cssVar(styles, `--pill-${kind}-border`, fallbackPills[kind].border),
    text: cssVar(styles, `--pill-${kind}-text`, fallbackPills[kind].text),
  });
  return {
    lanes: FALLBACK_LANE_COLORS.map((fallback, index) =>
      cssVar(styles, `--graph-${index}`, fallback),
    ),
    pills: {
      head: pill('head'),
      localBranch: pill('localBranch'),
      remoteBranch: pill('remoteBranch'),
      tag: pill('tag'),
    },
  };
}

interface Pill {
  kind: PillKind;
  label: string;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
  fontSize: number;
}

export interface GraphCanvasProps {
  /** Full layout, so edges can resolve their real parent rows. */
  layout: GraphLayout;
  commits: CommitSummary[];
  decorations: Record<string, Decoration[]>;
  selectedHash: string | null;
  maxLane: number;
  /** Global index of the first rendered row (virtualized window start). */
  startIndex?: number;
  /** Global index one past the last rendered row. Defaults to all rows. */
  endIndex?: number;
  /** Active row height; defaults to the height derived from the font scale. */
  rowHeight?: number;
  /** Hovering a pill keeps its `<title>`; clicking it selects the commit. */
  onSelect?(hash: string): void;
}

/** Pixel width of a graph row, including the reservation for ref pills. */
export const graphContentWidth = (maxLane: number): number =>
  Math.max(1, maxLane) * LANE_WIDTH + 16 + DECORATION_AREA;

const laneX = (lane: number): number =>
  LANE_WIDTH / 2 + Math.max(0, lane) * LANE_WIDTH;

/* The decoration data is adjacently tagged JSON; keep the access defensive so
 * this component does not depend on exactly how types.ts models the union. */
function decorationData(dec: Decoration): Record<string, unknown> {
  const data: unknown = (dec as { data?: unknown }).data;
  return data !== null && typeof data === 'object'
    ? (data as Record<string, unknown>)
    : {};
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  return value === null || value === undefined ? '' : String(value);
}

function pillKind(dec: Decoration): PillKind {
  // Serde emits camelCase variants, but normalise case so older snapshots or
  // hand-built data cannot turn into an undefined style lookup.
  const value = String((dec as { type?: unknown }).type ?? '').toLowerCase();
  switch (value) {
    case 'head':
      return 'head';
    case 'localbranch':
      return 'localBranch';
    case 'remotebranch':
      return 'remoteBranch';
    case 'tag':
      return 'tag';
    default:
      return 'localBranch';
  }
}

/**
 * Build pills for one row. `rowTop` is the row's offset inside the visible
 * window, so clip paths and rendered pill geometry share the same absolute Y.
 * Pill height/line spacing follow `rowHeight` so two compact lines still fit
 * cleanly inside a scaled row.
 */
function buildPills(
  refs: Decoration[],
  startX: number,
  rowTop = 0,
  rowHeight = GRAPH_ROW_HEIGHT,
): Pill[] {
  const pills: Pill[] = [];
  const pillScale = rowHeight / GRAPH_ROW_HEIGHT;
  const pillHeight = Math.max(9, Math.round(11 * pillScale));
  // Two compact lines stay fully inside the row at every font scale.
  const firstLineY = Math.max(2, Math.round((rowHeight - pillHeight * 2 - 2) / 2));
  const lineStride = pillHeight + 2;
  let x = startX;
  let line = 0;

  for (const ref of refs) {
    const kind = pillKind(ref);
    const data = decorationData(ref);
    let label = '';
    let title = '';

    switch (kind) {
      case 'head':
        label = 'HEAD';
        title = 'HEAD — currently checked out';
        break;
      case 'localBranch': {
        const name = asText(data.name) || 'branch';
        label = name;
        const upstream = asText(data.upstream);
        title = `Local branch: ${name}${upstream ? ` → ${upstream}` : ''}`;
        break;
      }
      case 'remoteBranch': {
        const remote = asText(data.remote) || 'remote';
        const name = asText(data.name) || 'branch';
        label = `${remote}/${name}`;
        title = `Remote branch: ${label}`;
        break;
      }
      case 'tag': {
        const name = asText(data.name) || 'tag';
        label = name;
        title = `Tag: ${name} (${data.annotated ? 'annotated' : 'lightweight'})`;
        break;
      }
    }

    // Truncate first, then advance by the actual (bounded) width so pills on
    // the same line can never overlap or spill past the decoration area.
    const fitted = fitPillLabel(label, PILL_MAX_WIDTH, 5.6 * pillScale, 12 * pillScale);
    if (x + fitted.width > startX + DECORATION_AREA - 6) {
      line += 1;
      x = startX;
    }
    if (line > 1) break; // two compact lines fit inside a scaled row

    pills.push({
      kind,
      label: fitted.label,
      title, // full name stays in the tooltip even when the label is clipped
      x,
      y: rowTop + firstLineY + line * lineStride,
      width: fitted.width,
      height: pillHeight,
      fontSize: 9 * pillScale,
    });
    x += fitted.width + PILL_GAP;
  }

  return pills;
}

function isMerge(kind: unknown): boolean {
  return String(kind ?? '').toLowerCase() === 'merge';
}

/** Lane palette colour of the row an edge leaves (shared by rails and nodes). */
function laneColor(row: GraphRow, lanes: string[]): string {
  const colorIndex = Number(row.colorIndex ?? row.lane);
  const normalized =
    ((Number.isFinite(colorIndex) ? colorIndex : 0) % lanes.length + lanes.length) % lanes.length;
  return lanes[normalized] ?? lanes[0] ?? FALLBACK_LANE_COLORS[0];
}

/**
 * Commit graph for a virtualized row window. Renders one row per entry between
 * `startIndex` and `endIndex`, but resolves edges and incoming rails against
 * the FULL layout so multi-row connections and pass-through lanes stay intact.
 */
export const GraphCanvas = (props: GraphCanvasProps): React.ReactElement => {
  const { decorations, selectedHash, onSelect } = props;
  const layout = props.layout;
  const maxLaneProp = props.maxLane;

  const allRows: GraphRow[] = layout && Array.isArray(layout.rows) ? layout.rows : [];
  const total = allRows.length;
  const start = Math.max(0, Math.min(total, Math.floor(Number(props.startIndex) || 0)));
  const end = Math.max(
    start,
    Math.min(
      total,
      props.endIndex === undefined ? total : Math.floor(Number(props.endIndex) || 0),
    ),
  );
  const rows = allRows.slice(start, end);

  // Lookups are built from the full layout once per layout change, never once
  // per virtualized row.
  const rowIndexByHash = React.useMemo(() => indexRowsByHash(allRows), [allRows]);

  // GIT-99: CSS variables change with the resolved theme, so re-resolve them
  // and redraw the SVG whenever the theme store emits a change (including OS
  // changes while following System).
  const [themeVersion, setThemeVersion] = React.useState(0);
  React.useEffect(() => subscribeTheme(() => setThemeVersion((version) => version + 1)), []);
  const palette = React.useMemo(readGraphPalette, [themeVersion]);

  // GIT-101: follow the UI text scale unless the parent supplied an explicit
  // row height (Timeline passes its virtualized row height).
  const [scale, setScale] = React.useState(getFontScale);
  React.useEffect(() => subscribeFontSize((state) => setScale(state.scale)), []);
  const rawRowHeight = props.rowHeight ?? graphRowHeight(scale);
  const rowHeight =
    Number.isFinite(rawRowHeight) && rawRowHeight > 0 ? Math.round(rawRowHeight) : GRAPH_ROW_HEIGHT;

  // Every rail crossing this window, including pass-through lanes and rails
  // entering from above. Each one is drawn from its true source row so its
  // curve is independent of where the window happens to start.
  const drawnEdges = React.useMemo(
    () => visibleEdges(allRows, start, end, rowIndexByHash),
    [allRows, start, end, rowIndexByHash],
  );

  const clipPrefix = React.useId().replace(/:/g, '');
  const pillClipId = (rowNumber: number, pillNumber: number): string =>
    `${clipPrefix}-pill-${rowNumber}-${pillNumber}`;

  const maxLane = React.useMemo(() => {
    let widest = Math.max(
      Number(maxLaneProp) || 0,
      Number(layout && layout.maxLane) || 0,
    );
    for (const row of allRows) widest = Math.max(widest, Number(row.lane) + 1);
    for (const row of allRows) {
      for (const connection of row.connections ?? []) {
        widest = Math.max(widest, Number(connection.toLane) + 1);
      }
    }
    return widest;
  }, [maxLaneProp, layout, allRows]);

  const width = graphContentWidth(maxLane);
  const height = Math.max(rowHeight, rows.length * rowHeight);

  if (rows.length === 0) {
    return (
      <div
        className="graph-canvas-empty"
        style={{
          height: rowHeight,
          display: 'flex',
          alignItems: 'center',
          color: 'var(--text-muted, #8b949e)',
          fontSize: '0.8462rem',
        }}
      >
        No commits to graph
      </div>
    );
  }

  const decorationStart = maxLane * LANE_WIDTH + 8;
  const decoratedRows = rows.map((row, offset) => {
    const rowTop = windowRowTop(start + offset, start, rowHeight);
    return {
      row,
      globalIndex: start + offset,
      rowTop,
      pills: buildPills(
        (decorations && decorations[row.hash]) || [],
        decorationStart,
        rowTop,
        rowHeight,
      ),
    };
  });

  return (
    <svg
      className="graph-canvas"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="xMinYMin meet"
      role="img"
      aria-label="Commit history graph"
      style={{ display: 'block', minWidth: width, overflow: 'hidden' }}
    >
      <defs>
        {decoratedRows.flatMap(({ globalIndex, pills }) =>
          pills.map((pill, pillIndex) => (
            <clipPath
              key={`clip-${globalIndex}-${pillIndex}`}
              id={pillClipId(globalIndex, pillIndex)}
            >
              <rect
                x={pill.x + 2}
                y={pill.y + 1}
                width={Math.max(0, pill.width - 4)}
                height={Math.max(7, pill.height - 2)}
                rx={4}
              />
            </clipPath>
          )),
        )}
      </defs>

      {/* Faint lane backbones keep columns readable across many rows. */}
      {Array.from({ length: maxLane }, (_unused, lane) => (
        <line
          key={`lane-${lane}`}
          x1={laneX(lane)}
          y1={0}
          x2={laneX(lane)}
          y2={height}
          stroke="var(--graph-lane-guide, rgba(139, 148, 158, 0.12))"
          strokeWidth={1}
        />
      ))}

      {/* Draw every rail crossing the window first, behind the nodes. Real
       * source/target positions keep curves stable while scrolling; anything
       * outside [0, height] is clipped by the SVG. */}
      {drawnEdges.map(({ sourceIndex, edgeIndex, toHash, toLane, kind, targetIndex }) => {
        const sourceRow = allRows[sourceIndex];
        const y1 = rowCenterY(sourceIndex, start, rowHeight);
        const y2 = edgeTargetY(
          targetIndex,
          start,
          rowHeight,
          y1 + Math.round(MISSING_PARENT_STUB * (rowHeight / GRAPH_ROW_HEIGHT)),
        );
        const sourceX = laneX(sourceRow.lane);
        const targetX = laneX(toLane);
        const bend = (y2 - y1) / 2;
        const merge = isMerge(kind);
        return (
          <path
            key={`edge-${sourceIndex}-${edgeIndex}-${toHash}`}
            d={`M ${sourceX} ${y1} C ${sourceX} ${y1 + bend}, ${targetX} ${y2 - bend}, ${targetX} ${y2}`}
            fill="none"
            stroke={laneColor(sourceRow, palette.lanes)}
            strokeWidth={merge ? 1.6 : 2}
            strokeDasharray={merge ? '5 3' : undefined}
            strokeLinecap="round"
            opacity={merge ? 0.8 : 1}
          />
        );
      })}

      {decoratedRows.map(({ row, globalIndex, rowTop, pills }) => {
        const y = rowTop + rowHeight / 2;
        const x = laneX(row.lane);
        const color = laneColor(row, palette.lanes);
        const selected = selectedHash === row.hash;

        return (
          <g key={row.hash}>
            {selected && (
              <circle
                cx={x}
                cy={y}
                r={NODE_RADIUS + 4}
                fill="none"
                stroke="var(--graph-selected-ring, #ffffff)"
                strokeWidth={2}
                opacity={0.9}
              />
            )}
            <circle
              cx={x}
              cy={y}
              r={NODE_RADIUS}
              fill={color}
              stroke={
                selected
                  ? 'var(--graph-selected-ring, #ffffff)'
                  : 'var(--graph-node-border, #0d1117)'
              }
              strokeWidth={selected ? 2 : 1.5}
            />

            {pills.map((pill, pillIndex) => {
              const style = palette.pills[pill.kind] ?? palette.pills.localBranch;
              const clipPath = `url(#${pillClipId(globalIndex, pillIndex)})`;
              return (
                <g
                  key={`${row.hash}-pill-${pill.label}-${pill.x}`}
                  // The timeline suppresses pointer events on the graph so
                  // rows stay clickable; pills opt back in for `<title>` hovers.
                  style={{ pointerEvents: 'auto', cursor: onSelect ? 'pointer' : undefined }}
                  onClick={onSelect ? () => onSelect(row.hash) : undefined}
                >
                  <title>{pill.title}</title>
                  <rect
                    x={pill.x}
                    y={pill.y}
                    width={pill.width}
                    height={pill.height}
                    rx={5}
                    fill={style.background}
                    fillOpacity={0.22}
                    stroke={style.border}
                    strokeWidth={1}
                  />
                  <text
                    x={pill.x + pill.width / 2}
                    y={pill.y + pill.height * 0.77}
                    textAnchor="middle"
                    fontSize={pill.fontSize}
                    fontFamily="var(--font-ui, system-ui, sans-serif)"
                    fill={style.text}
                    clipPath={clipPath}
                  >
                    {pill.label}
                  </text>
                </g>
              );
            })}
          </g>
        );
      })}
    </svg>
  );
};
