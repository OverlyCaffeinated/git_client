import * as React from 'react';
import type { CommitSummary, GraphLayout, RepoSnapshot } from '../types';
import { GraphCanvas, GRAPH_ROW_HEIGHT, graphContentWidth } from './GraphCanvas';

export interface TimelineProps {
  snapshot: RepoSnapshot;
  layout: GraphLayout;
  selectedHash: string | null;
  onSelect(hash: string): void;
}

const OVERSCAN = 8;
const ROW_HEIGHT = GRAPH_ROW_HEIGHT;

function normalizeTimestamp(value: unknown): number | null {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return null;
  return number < 1e12 ? number * 1000 : number; // tolerate seconds or milliseconds
}

function relativeTime(value: unknown): string {
  const timestamp = normalizeTimestamp(value);
  if (timestamp === null) return '';
  const seconds = Math.round((Date.now() - timestamp) / 1000);
  if (seconds < 45) return 'just now';
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  if (seconds < 604800) return `${Math.floor(seconds / 86400)}d ago`;
  return new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' }).format(
    new Date(timestamp),
  );
}

/**
 * Virtualized commit timeline. Only the visible window (plus overscan) is
 * mounted, so repositories with 10,000+ commits stay responsive.
 */
export const Timeline = (props: TimelineProps): React.ReactElement => {
  const { snapshot, layout, selectedHash, onSelect } = props;

  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = React.useState(0);
  const [viewportHeight, setViewportHeight] = React.useState(600);

  const rows = React.useMemo(
    () => (layout && Array.isArray(layout.rows) ? layout.rows : []),
    [layout],
  );

  const commitByHash = React.useMemo(() => {
    const map = new Map<string, CommitSummary>();
    for (const commit of snapshot?.commits ?? []) map.set(commit.hash, commit);
    return map;
  }, [snapshot]);

  const indexByHash = React.useMemo(() => {
    const map = new Map<string, number>();
    rows.forEach((row, index) => map.set(row.hash, index));
    return map;
  }, [rows]);

  const graphMaxLane = React.useMemo(() => {
    let widest = Math.max(Number(layout && layout.maxLane) || 0, 0);
    for (const row of rows) {
      widest = Math.max(widest, Number(row.lane) + 1);
      for (const connection of row.connections ?? []) {
        widest = Math.max(widest, Number(connection.toLane) + 1);
      }
    }
    return widest;
  }, [layout, rows]);

  React.useEffect(() => {
    const element = scrollRef.current;
    if (!element) return;
    const measure = () => setViewportHeight(element.clientHeight || 600);
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(measure);
      observer.observe(element);
      return () => observer.disconnect();
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, []);

  // Keep the selected row visible without relying on browser-level
  // scrollIntoView, which would also scroll ancestors of this pane.
  React.useEffect(() => {
    if (!selectedHash) return;
    const index = indexByHash.get(selectedHash);
    const element = scrollRef.current;
    if (index === undefined || !element) return;
    const top = index * ROW_HEIGHT;
    const bottom = top + ROW_HEIGHT;
    const viewTop = element.scrollTop;
    const viewBottom = viewTop + element.clientHeight;
    if (top < viewTop || bottom > viewBottom) {
      element.scrollTop = Math.max(0, top - element.clientHeight / 2 + ROW_HEIGHT / 2);
      setScrollTop(element.scrollTop);
    }
  }, [selectedHash, indexByHash]);

  const total = rows.length;
  const graphWidth = graphContentWidth(graphMaxLane);

  if (total === 0) {
    return (
      <div
        className="timeline timeline-empty"
        style={{ padding: 24, color: 'var(--text-muted, #8b949e)', fontSize: 13 }}
      >
        No commits to show yet. Make a commit to start the timeline.
      </div>
    );
  }

  const start = Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN);
  const end = Math.min(total, Math.ceil((scrollTop + viewportHeight) / ROW_HEIGHT) + OVERSCAN);
  const visible = rows.slice(start, end);

  return (
    <div
      className="timeline"
      ref={scrollRef}
      onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
      style={{
        height: '100%',
        overflowY: 'auto',
        overflowX: 'auto',
        position: 'relative',
        flex: '1 1 auto',
      }}
    >
      <style>{`.timeline-row:hover { background: var(--bg-row-hover, rgba(139, 148, 158, 0.08)); }`}</style>
      <div
        className="timeline-spacer"
        style={{
          height: total * ROW_HEIGHT,
          minWidth: graphWidth + 420,
          position: 'relative',
        }}
      >
        <div
          className="timeline-window"
          style={{ position: 'absolute', top: start * ROW_HEIGHT, left: 0, right: 0 }}
        >
          {visible.map((row, offset) => {
            const commit = commitByHash.get(row.hash);
            const selected = selectedHash === row.hash;
            return (
              <div
                key={row.hash}
                className={`timeline-row${selected ? ' timeline-row-selected' : ''}`}
                role="button"
                tabIndex={-1}
                aria-selected={selected}
                data-hash={row.hash}
                onClick={() => onSelect(row.hash)}
                style={{
                  position: 'absolute',
                  top: offset * ROW_HEIGHT,
                  left: 0,
                  right: 0,
                  height: ROW_HEIGHT,
                  display: 'flex',
                  alignItems: 'center',
                  boxSizing: 'border-box',
                  cursor: 'pointer',
                  background: selected
                    ? 'var(--row-selected-bg, rgba(88, 166, 255, 0.14))'
                    : undefined,
                  borderBottom: '1px solid var(--row-border, rgba(139, 148, 158, 0.1))',
                }}
              >
                <div
                  className="timeline-graph"
                  style={{
                    flex: `0 0 ${graphWidth}px`,
                    width: graphWidth,
                    height: ROW_HEIGHT,
                    overflow: 'visible',
                    pointerEvents: 'none',
                  }}
                >
                  <GraphCanvas
                    layout={{ rows: [row], maxLane: graphMaxLane }}
                    commits={snapshot.commits}
                    decorations={snapshot.decorations}
                    selectedHash={selectedHash}
                    maxLane={graphMaxLane}
                  />
                </div>

                <div
                  className="timeline-meta"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    flex: '1 1 auto',
                    minWidth: 0,
                    paddingRight: 12,
                  }}
                >
                  <span
                    aria-hidden="true"
                    style={{
                      flex: '0 0 3px',
                      width: 3,
                      alignSelf: 'stretch',
                      background: selected ? 'var(--accent, #58a6ff)' : 'transparent',
                    }}
                  />
                  <span
                    className="timeline-subject"
                    title={commit?.subject ?? row.hash}
                    style={{
                      color: 'var(--text, #c9d1d9)',
                      fontWeight: selected ? 600 : 400,
                      fontSize: 12,
                      whiteSpace: 'nowrap',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      maxWidth: 520,
                    }}
                  >
                    {commit?.subject ?? '(no subject)'}
                  </span>
                  <span
                    className="timeline-author"
                    style={{ color: 'var(--text-muted, #8b949e)', fontSize: 11, whiteSpace: 'nowrap' }}
                  >
                    {commit?.authorName ?? 'Unknown'}
                  </span>
                  <span
                    className="timeline-time"
                    style={{ color: 'var(--text-faint, #6e7681)', fontSize: 11, whiteSpace: 'nowrap' }}
                  >
                    {relativeTime(commit?.authorTime)}
                  </span>
                  <span
                    className="timeline-hash"
                    style={{
                      marginLeft: 'auto',
                      color: 'var(--text-faint, #6e7681)',
                      fontFamily: 'var(--font-mono, ui-monospace, Menlo, monospace)',
                      fontSize: 11,
                      whiteSpace: 'nowrap',
                    }}
                  >
                    {commit?.shortHash ?? row.hash.slice(0, 7)}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
};
