import * as React from 'react';
import type { CommitSummary, GraphLayout, HistoryScope, RepoSnapshot } from '../types';
import { GraphCanvas, GRAPH_ROW_HEIGHT, graphContentWidth } from './GraphCanvas';
import { clampCommitMenuPosition, copyCommitText } from './commitMenu';
import { computeWindowBounds } from './graphWindow';

export interface TimelineProps {
  snapshot: RepoSnapshot;
  layout: GraphLayout;
  selectedHash: string | null;
  onSelect(hash: string): void;
  /** History pagination state owned by the active tab (GIT-62). */
  historyScope?: HistoryScope;
  historyLimit?: number;
  hasMoreCommits?: boolean;
  loadingMore?: boolean;
  onLoadMore?(): void;
  /** GIT-74: right-click commit actions. The host owns mutations/dialogs. */
  onNewBranch?(startPoint?: string | null): void;
  onNewTag?(hash: string): void;
  onCheckoutCommit?(hash: string): void;
  onCherryPick?(hash: string): void;
  onRevertCommit?(hash: string): void;
  onReset?(hash: string): void;
  onToast?(kind: string, message: string): void;
}

interface CommitMenuState {
  hash: string;
  shortHash: string;
  subject: string;
  x: number;
  y: number;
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
  const {
    snapshot,
    layout,
    selectedHash,
    onSelect,
    historyScope = 'currentBranch',
    historyLimit = 1000,
    hasMoreCommits = false,
    loadingMore = false,
    onLoadMore,
    onNewBranch,
    onNewTag,
    onCheckoutCommit,
    onCherryPick,
    onRevertCommit,
    onReset,
    onToast,
  } = props;

  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = React.useState(0);
  const [viewportHeight, setViewportHeight] = React.useState(600);
  // GIT-74: right-click commit menu. Same dismissal pattern as Sidebar.
  const [menu, setMenu] = React.useState<CommitMenuState | null>(null);

  React.useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenu(null);
    };
    window.addEventListener('click', close);
    window.addEventListener('contextmenu', close);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('contextmenu', close);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menu]);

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

  const total = rows.length;
  const repoKey = snapshot?.path || snapshot?.root || '';

  // The empty state does not mount `scrollRef`, so this must re-run when rows
  // appear (first commit) or when another repo is opened. Otherwise the
  // viewport stays at its 600px default and the lower timeline never renders.
  React.useEffect(() => {
    if (total === 0) return;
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
  }, [total, repoKey]);

  // A different repository starts at the top of its history.
  React.useEffect(() => {
    const element = scrollRef.current;
    if (element) element.scrollTop = 0;
    setScrollTop(0);
  }, [repoKey]);

  // Keep the selected row visible without relying on browser-level
  // scrollIntoView, which would also scroll ancestors of this pane. Only an
  // actual selection change may move the viewport: `indexByHash` also grows
  // when a page is appended, and snapping then would yank the user away from
  // the "Load more" control at the bottom (GIT-62).
  const previousSelectedHash = React.useRef(selectedHash);
  React.useEffect(() => {
    const selectionChanged = previousSelectedHash.current !== selectedHash;
    previousSelectedHash.current = selectedHash;
    if (!selectionChanged || !selectedHash) return;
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

  const { start, end } = computeWindowBounds(
    total,
    scrollTop,
    viewportHeight,
    OVERSCAN,
    ROW_HEIGHT,
  );
  const visible = rows.slice(start, end);
  const graphWidth = graphContentWidth(graphMaxLane);
  const windowHeight = (end - start) * ROW_HEIGHT;

  const loadedCount = snapshot.commits.length;
  const scopeLabel = historyScope === 'allRefs' ? 'all branches' : 'current branch';
  const headUnborn = snapshot.head?.unborn ?? false;
  const menuPosition = menu
    ? typeof window === 'undefined'
      ? { left: menu.x, top: menu.y }
      : clampCommitMenuPosition(menu.x, menu.y, window.innerWidth, window.innerHeight)
    : null;

  const openMenu = (
    event: React.MouseEvent<HTMLDivElement>,
    hash: string,
    shortHash: string,
    subject: string,
  ) => {
    event.preventDefault();
    // Keep the event from reaching the window-level dismiss listener, so
    // right-clicking a second row switches the menu instead of closing it.
    event.stopPropagation();
    onSelect(hash);
    setMenu({ hash, shortHash, subject, x: event.clientX, y: event.clientY });
  };

  const copySha = (value: string, label: string) => {
    void copyCommitText(value).then((copied) => {
      onToast?.(copied ? 'success' : 'error', copied ? `Copied ${label}.` : 'Could not copy to clipboard.');
    });
    setMenu(null);
  };

  return (
    <div
      className="timeline-shell"
      style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}
    >
      <div
        className="timeline"
        ref={scrollRef}
        onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
        style={{
          overflowY: 'auto',
          overflowX: 'auto',
          position: 'relative',
          flex: '1 1 auto',
          minHeight: 0,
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
                onContextMenu={(event) =>
                  openMenu(
                    event,
                    row.hash,
                    commit?.shortHash ?? row.hash.slice(0, 7),
                    commit?.subject ?? row.hash,
                  )
                }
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
                  paddingLeft: graphWidth,
                  background: selected
                    ? 'var(--row-selected-bg, rgba(88, 166, 255, 0.14))'
                    : undefined,
                  borderBottom: '1px solid var(--row-border, rgba(139, 148, 158, 0.1))',
                }}
              >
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

          {/* ONE graph over the whole window: parent indices and pass-through
           * rails stay correct across rows. Rows remain clickable through the
           * SVG; ref pills opt back in so their `<title>` tooltips work. */}
          <div
            className="timeline-graph"
            style={{
              position: 'absolute',
              top: 0,
              left: 0,
              width: graphWidth,
              height: windowHeight,
              pointerEvents: 'none',
              zIndex: 1,
            }}
          >
            <GraphCanvas
              layout={layout}
              commits={snapshot.commits}
              decorations={snapshot.decorations}
              selectedHash={selectedHash}
              maxLane={graphMaxLane}
              startIndex={start}
              endIndex={end}
              onSelect={onSelect}
            />
          </div>
        </div>
      </div>
      </div>

      {hasMoreCommits && onLoadMore && (
        <div className="timeline-footer">
          <span>
            Showing {loadedCount.toLocaleString()} commits · Load{' '}
            {historyLimit.toLocaleString()} more ({scopeLabel})
          </span>
          <button
            className="btn btn--ghost btn--small"
            type="button"
            disabled={loadingMore}
            aria-busy={loadingMore}
            onClick={onLoadMore}
            title="Append the next page of commit history"
          >
            {loadingMore ? 'Loading…' : 'Load more commits'}
          </button>
        </div>
      )}

      {/* GIT-74: fixed-position so the timeline's own overflow cannot clip it. */}
      {menu && (
        <div
          className="context-menu"
          style={{ left: menuPosition?.left, top: menuPosition?.top }}
          onClick={(event) => event.stopPropagation()}
        >
          <div className="context-menu-title">
            {menu.subject ? `${menu.shortHash} — ${menu.subject}` : menu.shortHash}
          </div>
          <button
            className="context-item"
            type="button"
            onClick={() => copySha(menu.hash, 'full SHA')}
          >
            Copy full SHA
          </button>
          <button
            className="context-item"
            type="button"
            onClick={() => copySha(menu.shortHash, 'short SHA')}
          >
            Copy short SHA
          </button>
          <button
            className="context-item"
            type="button"
            onClick={() => {
              onNewBranch?.(menu.hash);
              setMenu(null);
            }}
          >
            Create branch here…
          </button>
          <button
            className="context-item"
            type="button"
            onClick={() => {
              onNewTag?.(menu.hash);
              setMenu(null);
            }}
          >
            Create tag here…
          </button>
          <button
            className="context-item"
            type="button"
            onClick={() => {
              onCheckoutCommit?.(menu.hash);
              setMenu(null);
            }}
          >
            Checkout commit (detached)…
          </button>
          <button
            className="context-item"
            type="button"
            disabled={headUnborn}
            title={headUnborn ? 'No HEAD to apply onto yet' : undefined}
            onClick={() => {
              onCherryPick?.(menu.hash);
              setMenu(null);
            }}
          >
            Cherry-pick onto current branch
          </button>
          <button
            className="context-item"
            type="button"
            disabled={headUnborn}
            title={headUnborn ? 'No HEAD to revert onto yet' : undefined}
            onClick={() => {
              onRevertCommit?.(menu.hash);
              setMenu(null);
            }}
          >
            Revert commit
          </button>
          <button
            className="context-item context-item--danger"
            type="button"
            onClick={() => {
              onReset?.(menu.hash);
              setMenu(null);
            }}
          >
            Reset current branch here…
          </button>
        </div>
      )}
    </div>
  );
};
