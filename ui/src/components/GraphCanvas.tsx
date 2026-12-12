import * as React from 'react';
import type { CommitSummary, Decoration, GraphLayout, GraphRow } from '../types';

/** Row height shared with the virtualized Timeline list. */
export const GRAPH_ROW_HEIGHT = 28;

const LANE_WIDTH = 22;
const NODE_RADIUS = 5;
const DECORATION_AREA = 240;
const PILL_GAP = 4;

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
  layout: GraphLayout;
  commits: CommitSummary[];
  decorations: Record<string, Decoration[]>;
  selectedHash: string | null;
  maxLane: number;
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

    const width = Math.min(150, Math.max(34, label.length * 6.3 + 14));
    if (x + width > startX + DECORATION_AREA - 6) {
      line += 1;
      x = startX;
    }
    if (line > 1) break; // two compact lines fit inside a 28px row

    pills.push({ kind, label, title, x, y: line === 0 ? 3 : 15, width });
    x += width + PILL_GAP;
  }

  return pills;
}

function isMerge(kind: unknown): boolean {
  return String(kind ?? '').toLowerCase() === 'merge';
}

/**
 * Commit graph. Renders exactly one 28px row per entry in `layout.rows`, with
 * bezier parent edges, eight-lane colors, distinct merge edges, ref pills and
 * a highlighted selection. An empty layout renders a small graceful notice.
 */
export const GraphCanvas = (props: GraphCanvasProps): React.ReactElement => {
  const { commits, decorations, selectedHash } = props;
  const layout = props.layout;
  const maxLaneProp = props.maxLane;

  const rows: GraphRow[] = layout && Array.isArray(layout.rows) ? layout.rows : [];

  const commitByHash = React.useMemo(() => {
    const map = new Map<string, CommitSummary>();
    for (const commit of commits ?? []) map.set(commit.hash, commit);
    return map;
  }, [commits]);

  const rowIndexByHash = React.useMemo(() => {
    const map = new Map<string, number>();
    rows.forEach((row, index) => map.set(row.hash, index));
    return map;
  }, [rows]);

  const maxLane = React.useMemo(() => {
    let widest = Math.max(
      Number(maxLaneProp) || 0,
      Number(layout && layout.maxLane) || 0,
    );
    for (const row of rows) widest = Math.max(widest, Number(row.lane) + 1);
    for (const row of rows) {
      for (const connection of row.connections ?? []) {
        widest = Math.max(widest, Number(connection.toLane) + 1);
      }
    }
    return widest;
  }, [maxLaneProp, layout, rows]);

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

      {rows.map((row, rowIndex) => {
        const y = rowIndex * GRAPH_ROW_HEIGHT + GRAPH_ROW_HEIGHT / 2;
        const x = laneX(row.lane);
        const colorIndex = Number(row.colorIndex ?? row.lane);
        const color =
          LANE_COLORS[((Number.isFinite(colorIndex) ? colorIndex : 0) % LANE_COLORS.length + LANE_COLORS.length) % LANE_COLORS.length] ??
          LANE_COLORS[0];
        const parents: string[] = commitByHash.get(row.hash)?.parents ?? [];
        const hasParentInLayout = parents.some((parent) => rowIndexByHash.has(parent));
        const selected = selectedHash === row.hash;
        const refs = decorations && decorations[row.hash] ? decorations[row.hash] : [];
        const pills = buildPills(refs, maxLane * LANE_WIDTH + 8);

        return (
          <g key={row.hash}>
            {/* A single-row slice has no parent row to draw the edge from, so
             * add an incoming stub from the top edge to meet the child above. */}
            {!hasParentInLayout && parents.length > 0 && (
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
              const targetY =
                targetIndex === undefined
                  ? y + GRAPH_ROW_HEIGHT
                  : targetIndex * GRAPH_ROW_HEIGHT + GRAPH_ROW_HEIGHT / 2;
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

            {pills.map((pill) => {
              const style = PILL_STYLES[pill.kind] ?? PILL_STYLES.localBranch;
              return (
                <g key={`${row.hash}-pill-${pill.label}-${pill.x}`}>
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
