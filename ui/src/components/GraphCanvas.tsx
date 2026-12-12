import * as React from 'react';
import type { CommitSummary, Decoration, GraphLayout, GraphRow } from '../types';
import {
  collectParentHashes,
  edgeTargetY,
  fitPillLabel,
  incomingStubHashes,
} from './graphWindow';

/** Row height shared with the virtualized Timeline list. */
export const GRAPH_ROW_HEIGHT = 28;

const LANE_WIDTH = 22;
const NODE_RADIUS = 5;
const DECORATION_AREA = 240;
const PILL_GAP = 4;
const PILL_MAX_WIDTH = 150;

/** Eight-lane palette, chosen to stay legible on a dark surface. */
const LANE_COLORS = [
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

const PILL_STYLES: Record<PillKind, PillKindStyle> = {
  head: { background: '#f85149', border: '#ff7b72', text: '#ffffff' },
  localBranch: { background: '#1f6feb', border: '#58a6ff', text: '#ffffff' },
  remoteBranch: { background: '#8957e5', border: '#bc8cff', text: '#ffffff' },
  tag: { background: '#9e6a03', border: '#e3b341', text: '#fff8dc' },
};

interface Pill {
  kind: PillKind;
  label: string;
  title: string;
  x: number;
  y: number;
  width: number;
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

function buildPills(refs: Decoration[], startX: number): Pill[] {
  const pills: Pill[] = [];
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
    const fitted = fitPillLabel(label, PILL_MAX_WIDTH);
    if (x + fitted.width > startX + DECORATION_AREA - 6) {
      line += 1;
      x = startX;
    }
    if (line > 1) break; // two compact lines fit inside a 28px row

    pills.push({
      kind,
      label: fitted.label,
      title, // full name stays in the tooltip even when the label is clipped
      x,
      y: line === 0 ? 3 : 15,
      width: fitted.width,
    });
    x += fitted.width + PILL_GAP;
  }

  return pills;
}

function isMerge(kind: unknown): boolean {
  return String(kind ?? '').toLowerCase() === 'merge';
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
  // per virtualized row (and no O(N) commit map is needed here at all).
  const rowIndexByHash = React.useMemo(() => {
    const map = new Map<string, number>();
    allRows.forEach((row, index) => map.set(row.hash, index));
    return map;
  }, [allRows]);

  const parentHashes = React.useMemo(() => collectParentHashes(allRows), [allRows]);
  const stubHashes = React.useMemo(
    () => incomingStubHashes(allRows, start, end, parentHashes),
    [allRows, start, end, parentHashes],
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
  const height = Math.max(GRAPH_ROW_HEIGHT, rows.length * GRAPH_ROW_HEIGHT);

  if (rows.length === 0) {
    return (
      <div
        className="graph-canvas-empty"
        style={{
          height: GRAPH_ROW_HEIGHT,
          display: 'flex',
          alignItems: 'center',
          color: 'var(--text-muted, #8b949e)',
          fontSize: 11,
        }}
      >
        No commits to graph
      </div>
    );
  }

  const decorationStart = maxLane * LANE_WIDTH + 8;
  const decoratedRows = rows.map((row, offset) => ({
    row,
    globalIndex: start + offset,
    pills: buildPills((decorations && decorations[row.hash]) || [], decorationStart),
  }));

  return (
    <svg
      className="graph-canvas"
      width={width}
      height={height}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="xMinYMin meet"
      role="img"
      aria-label="Commit history graph"
      style={{ display: 'block', minWidth: width, overflow: 'visible' }}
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
                height={9}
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

      {decoratedRows.map(({ row, globalIndex, pills }) => {
        const offset = globalIndex - start;
        const y = offset * GRAPH_ROW_HEIGHT + GRAPH_ROW_HEIGHT / 2;
        const x = laneX(row.lane);
        const colorIndex = Number(row.colorIndex ?? row.lane);
        const color =
          LANE_COLORS[((Number.isFinite(colorIndex) ? colorIndex : 0) % LANE_COLORS.length + LANE_COLORS.length) % LANE_COLORS.length] ??
          LANE_COLORS[0];
        const selected = selectedHash === row.hash;

        return (
          <g key={row.hash}>
            {/* The parent that feeds this rail lives in an earlier row outside
             * the window, so continue it from the top edge. Tips (no children)
             * and commits already fed by a visible earlier row need no stub. */}
            {stubHashes.has(row.hash) && (
              <line
                x1={x}
                y1={y - GRAPH_ROW_HEIGHT / 2}
                x2={x}
                y2={y}
                stroke={color}
                strokeWidth={2}
                opacity={0.85}
              />
            )}

            {(row.connections ?? []).map((connection, edgeIndex) => {
              const targetIndex = rowIndexByHash.get(connection.toHash);
              const targetY = edgeTargetY(
                targetIndex,
                start,
                end,
                GRAPH_ROW_HEIGHT,
                y + GRAPH_ROW_HEIGHT,
              );
              const targetX = laneX(connection.toLane);
              const bend = (targetY - y) / 2;
              const merge = isMerge(connection.kind);
              return (
                <path
                  key={`${row.hash}-edge-${edgeIndex}-${connection.toHash}`}
                  d={`M ${x} ${y} C ${x} ${y + bend}, ${targetX} ${targetY - bend}, ${targetX} ${targetY}`}
                  fill="none"
                  stroke={color}
                  strokeWidth={merge ? 1.6 : 2}
                  strokeDasharray={merge ? '5 3' : undefined}
                  strokeLinecap="round"
                  opacity={merge ? 0.8 : 1}
                />
              );
            })}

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
              stroke={selected ? '#ffffff' : 'var(--graph-node-border, #0d1117)'}
              strokeWidth={selected ? 2 : 1.5}
            />

            {pills.map((pill, pillIndex) => {
              const style = PILL_STYLES[pill.kind] ?? PILL_STYLES.localBranch;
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
                    height={11}
                    rx={5}
                    fill={style.background}
                    fillOpacity={0.22}
                    stroke={style.border}
                    strokeWidth={1}
                  />
                  <text
                    x={pill.x + pill.width / 2}
                    y={pill.y + 8.5}
                    textAnchor="middle"
                    fontSize={9}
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
