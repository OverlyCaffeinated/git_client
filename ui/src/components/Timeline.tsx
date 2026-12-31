import * as React from 'react';
import { getFontScale, subscribeFontSize } from '../fontSize';
import type { CommitSummary, GraphLayout, HistoryScope, RepoSnapshot } from '../types';
import { GraphCanvas, graphContentWidth, graphRowHeight } from './GraphCanvas';
import {
  clampCommitMenuPosition,
  copyCommitText,
  fixupActionState,
  squashActionState,
} from './commitMenu';
import { computeWindowBounds } from './graphWindow';

/** Structural mirror of the store's per-tab filter; kept local to avoid a
 * component -> store import cycle. */
export interface CommitFilterValue {
  query: string;
  author: string;
  path: string;
}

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
  /** GIT-75: compare two selected commits (base first, target second). */
  onCompareCommits?(base: string, target: string, baseLabel: string, targetLabel: string): void;
  /** GIT-74: right-click commit actions. The host owns mutations/dialogs. */
  onNewBranch?(startPoint?: string | null): void;
  onNewTag?(hash: string): void;
  onCheckoutCommit?(hash: string): void;
  onCherryPick?(hash: string): void;
  onRevertCommit?(hash: string): void;
  onReset?(hash: string): void;
  /** GIT-84: open the interactive rebase planner based on this commit. */
  onInteractiveRebase?(ontoOid: string): void;
  /** GIT-85: open the quick-squash dialog for a strict, non-HEAD ancestor. */
  onSquashCommits?(oldestOid: string): void;
  /** GIT-85: create a `fixup!` commit from the staged changes. */
  onCreateFixupCommit?(hash: string): void;
  onToast?(kind: string, message: string): void;
  /** Commit search filters (GIT-73), owned by the active tab. */
  searchFilter?: CommitFilterValue;
  onSearchFilterChange?(patch: Partial<CommitFilterValue>): void;
  onClearSearch?(): void;
  /** True while a filtered reload is in flight. */
  searching?: boolean;
  /** Focus target for Mod+F / `/` (supplied by App). */
  searchInputRef?: React.RefObject<HTMLInputElement>;
}

interface ComparePick {
  hash: string;
  label: string;
}

interface CommitMenuState {
  /** Short display label for the compare flow (GIT-75). */
  label: string;
  hash: string;
  shortHash: string;
  subject: string;
  x: number;
  y: number;
}

const OVERSCAN = 8;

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

interface CommitSearchBarProps {
  filter: CommitFilterValue;
  onChange(patch: Partial<CommitFilterValue>): void;
  onClear(): void;
  searching: boolean;
  matchCount: number;
  hasMore: boolean;
  inputRef?: React.RefObject<HTMLInputElement>;
}

/** Compact, inline commit search. Author/path inputs stay hidden by default so
 * the bar is one line until the user asks for the extra filters (GIT-73). */
const CommitSearchBar = ({
  filter,
  onChange,
  onClear,
  searching,
  matchCount,
  hasMore,
  inputRef,
}: CommitSearchBarProps): React.ReactElement => {
  const [expanded, setExpanded] = React.useState(false);
  // Whitespace-only input is not a filter: the backend trims it too, so do not
  // show the "Filtered · N matches" badge or a clear button for spaces.
  const active = Boolean(filter.query.trim() || filter.author.trim() || filter.path.trim());
  const advancedActive = Boolean(filter.author.trim() || filter.path.trim());
  const fieldStyle: React.CSSProperties = {
    flex: '1 1 auto',
    minWidth: 0,
    height: '2rem',
    boxSizing: 'border-box',
    padding: '0 8px',
    color: 'var(--text, #c9d1d9)',
    background: 'var(--bg-input, rgba(255,255,255,0.04))',
    border: '1px solid var(--border, rgba(139,148,158,0.3))',
    borderRadius: 4,
    fontSize: '0.9231rem',
    outlineOffset: 1,
  };
  const buttonStyle: React.CSSProperties = {
    height: '2rem',
    padding: '0 8px',
    color: 'var(--text-muted, #8b949e)',
    background: 'transparent',
    border: '1px solid var(--border, rgba(139,148,158,0.3))',
    borderRadius: 4,
    cursor: 'pointer',
    fontSize: '0.8462rem',
    whiteSpace: 'nowrap',
  };

  return (
    <div
      className="timeline-search"
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: expanded ? 5 : 0,
        padding: '6px 8px',
        borderBottom: '1px solid var(--row-border, rgba(139,148,158,0.1))',
        flex: '0 0 auto',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span aria-hidden="true" style={{ color: 'var(--text-faint, #6e7681)', fontSize: '1rem' }}>
          ⌕
        </span>
        <input
          ref={inputRef}
          type="text"
          className="timeline-search-input"
          value={filter.query}
          placeholder="Search commits (message or SHA)…"
          aria-label="Search commits by message or SHA"
          onChange={(event) => onChange({ query: event.target.value })}
          style={fieldStyle}
        />
        <button
          type="button"
          className="timeline-search-toggle"
          aria-expanded={expanded}
          title="Filter by author or file path"
          onClick={() => setExpanded((value) => !value)}
          style={{
            ...buttonStyle,
            color: advancedActive ? 'var(--accent, #58a6ff)' : buttonStyle.color,
          }}
        >
          Filters{advancedActive ? ' •' : ''}
        </button>
        {active && (
          <button
            type="button"
            className="timeline-search-clear"
            title="Clear search filters"
            aria-label="Clear search filters"
            onClick={onClear}
            style={{ ...buttonStyle, fontSize: '1.0769rem', lineHeight: '1.8462rem', padding: '0 7px' }}
          >
            ×
          </button>
        )}
        {active && (
          <span
            className="timeline-search-status"
            role="status"
            aria-live="polite"
            style={{
              flex: '0 0 auto',
              fontSize: '0.7692rem',
              color: 'var(--text-muted, #8b949e)',
              background: 'var(--bg-row-hover, rgba(139,148,158,0.08))',
              borderRadius: 999,
              padding: '2px 7px',
              whiteSpace: 'nowrap',
            }}
          >
            {searching
              ? 'Searching…'
              : matchCount === 0
                ? 'No matching commits'
                : `Filtered · ${matchCount.toLocaleString()} matches${hasMore ? '+' : ''}`}
          </span>
        )}
      </div>
      {expanded && (
        <div style={{ display: 'flex', gap: 6 }}>
          <input
            type="text"
            className="timeline-search-author"
            value={filter.author}
            placeholder="Author"
            aria-label="Filter commits by author"
            onChange={(event) => onChange({ author: event.target.value })}
            style={fieldStyle}
          />
          <input
            type="text"
            className="timeline-search-path"
            value={filter.path}
            placeholder="File path"
            aria-label="Filter commits by file path"
            onChange={(event) => onChange({ path: event.target.value })}
            style={fieldStyle}
          />
        </div>
      )}
    </div>
  );
};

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
    onInteractiveRebase,
    onSquashCommits,
    onCreateFixupCommit,
    onToast,
    searchFilter = { query: '', author: '', path: '' },
    onSearchFilterChange,
    onClearSearch,
    searching = false,
    searchInputRef,
    onCompareCommits,
  } = props;

  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = React.useState(0);
  const [viewportHeight, setViewportHeight] = React.useState(600);
  // GIT-101: virtualized row height follows the active font scale and is
  // forwarded to GraphCanvas so SVG geometry and click targets stay aligned.
  const [fontScale, setFontScale] = React.useState(getFontScale);
  React.useEffect(() => subscribeFontSize((state) => setFontScale(state.scale)), []);
  const ROW_HEIGHT = graphRowHeight(fontScale);
  // GIT-74: right-click commit menu. Same dismissal pattern as Sidebar.
  const [menu, setMenu] = React.useState<CommitMenuState | null>(null);
  // GIT-75: an anchor and optional second commit, picked via the context menu
  // ("Select for compare" / "Compare with <short>") or modifier-clicks.
  const [compareAnchor, setCompareAnchor] = React.useState<ComparePick | null>(null);
  const [compareTarget, setCompareTarget] = React.useState<ComparePick | null>(null);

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

  // A different repository, filter or scope starts at the top of page 1. The
  // key is derived from trimmed values so clearing a filter (including typing
  // whitespace only) also discards a stale scroll position from the old list.
  const filterKey = [
    searchFilter.query.trim(),
    searchFilter.author.trim(),
    searchFilter.path.trim(),
    historyScope,
  ].join('\u0000');
  React.useEffect(() => {
    const element = scrollRef.current;
    if (element) element.scrollTop = 0;
    setScrollTop(0);
  }, [repoKey, filterKey]);

  // Preserve the top visible commit when the row height changes (GIT-101):
  // scaling scrollTop by the new/old row ratio keeps the viewport anchored.
  // This must run before the out-of-bounds clamp below: when zooming out near
  // the bottom of a long history, the old scrollTop can exceed the new total
  // content height, and clamping first would reset the viewport to the top.
  const previousRowHeight = React.useRef(ROW_HEIGHT);
  const anchoredScrollTop = React.useRef<number | null>(null);
  React.useEffect(() => {
    const before = previousRowHeight.current;
    previousRowHeight.current = ROW_HEIGHT;
    if (before === ROW_HEIGHT) return;
    const element = scrollRef.current;
    if (!element || element.scrollTop <= 0) return;
    const next = Math.round((element.scrollTop * ROW_HEIGHT) / before);
    // The clamp effect in this same commit still sees the pre-scale `scrollTop`
    // from React state, so hand it the anchored position instead.
    anchoredScrollTop.current = next;
    element.scrollTop = next;
    setScrollTop(next);
  }, [ROW_HEIGHT]);

  // A filter that shrinks the result (down to zero, which unmounts the scroll
  // container) leaves `scrollTop` far past the content. Without a reset the
  // remounted window would render an empty slice that the user cannot scroll
  // back out of, because a short list has no scrollbar.
  React.useEffect(() => {
    const effectiveTop = anchoredScrollTop.current ?? scrollTop;
    anchoredScrollTop.current = null;
    if (total !== 0 && effectiveTop <= total * ROW_HEIGHT) return;
    const element = scrollRef.current;
    if (element) element.scrollTop = 0;
    if (scrollTop !== 0) setScrollTop(0);
  }, [total, scrollTop, ROW_HEIGHT]);

  // A new repository discards any half-built comparison (GIT-75).
  React.useEffect(() => {
    setCompareAnchor(null);
    setCompareTarget(null);
    setMenu(null);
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
  }, [selectedHash, indexByHash, ROW_HEIGHT]);

  const hasFilter = Boolean(
    searchFilter.query.trim() || searchFilter.author.trim() || searchFilter.path.trim(),
  );
  // `computeWindowBounds` handles an empty layout, so the search bar stays
  // mounted even when a filter matches nothing (the user must be able to clear).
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
  // GIT-84: an interactive rebase needs a clean worktree, no operation in
  // progress, and a real ancestor of HEAD as its (exclusive) base.
  const status = snapshot.status;
  const worktreeDirty =
    !!status &&
    (status.hasConflicts ||
      status.staged.length + status.unstaged.length + status.untracked.length > 0);
  const headIndex = snapshot.commits.findIndex((commit) => commit.hash === snapshot.head?.commitHash);
  const interactiveRebaseBlocker = (hash: string): string | null => {
    if (headUnborn) return 'No HEAD to rebase onto yet';
    if (snapshot.operation) return 'Finish or abort the operation in progress first';
    if (worktreeDirty) return 'Commit or stash your working-tree changes first';
    if (!onInteractiveRebase) return 'Interactive rebase is not available in this host';
    const index = snapshot.commits.findIndex((commit) => commit.hash === hash);
    if (headIndex >= 0 ? index <= headIndex : index < 0) {
      return 'Choose an ancestor of HEAD (not HEAD itself) as the rebase base';
    }
    return null;
  };
  const rebaseBlocker = menu ? interactiveRebaseBlocker(menu.hash) : null;
  // GIT-85: availability of the two quick-cleanup actions for the clicked row.
  const menuSquash = menu
    ? squashActionState(snapshot.commits ?? [], snapshot.head?.commitHash, menu.hash)
    : null;
  const menuFixup = fixupActionState(snapshot.status);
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
    setMenu({ hash, shortHash, subject, label: shortHash, x: event.clientX, y: event.clientY });
  };

  const copySha = (value: string, label: string) => {
    void copyCommitText(value).then((copied) => {
      onToast?.(copied ? 'success' : 'error', copied ? `Copied ${label}.` : 'Could not copy to clipboard.');
    });
    setMenu(null);
  };

  // GIT-75: compare selection helpers.
  const shortLabel = (hash: string): string =>
    commitByHash.get(hash)?.shortHash ?? hash.slice(0, 7);

  const clearCompare = (): void => {
    setCompareAnchor(null);
    setCompareTarget(null);
    setMenu(null);
  };

  const launchCompare = (base: ComparePick, target: ComparePick): void => {
    onCompareCommits?.(base.hash, target.hash, base.label, target.label);
    clearCompare();
  };

  const pickForCompare = (hash: string): void => {
    if (!onCompareCommits) return;
    const pick = { hash, label: shortLabel(hash) };
    if (!compareAnchor || compareAnchor.hash === hash) {
      setCompareAnchor(pick);
      setCompareTarget(null);
      return;
    }
    setCompareTarget(pick);
  };

  return (
    <div
      className="timeline-shell"
      style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}
    >
      <CommitSearchBar
        filter={searchFilter}
        onChange={(patch) => onSearchFilterChange?.(patch)}
        onClear={() => onClearSearch?.()}
        searching={searching}
        matchCount={loadedCount}
        hasMore={hasMoreCommits}
        inputRef={searchInputRef}
      />
      {total === 0 ? (
        <div
          className="timeline timeline-empty"
          style={{
            flex: '1 1 auto',
            padding: 24,
            color: 'var(--text-muted, #8b949e)',
            fontSize: '1rem',
          }}
        >
          {hasFilter
            ? 'No commits match the current filters.'
            : 'No commits to show yet. Make a commit to start the timeline.'}
        </div>
      ) : (
        <>
          <div
            className="timeline"
            ref={scrollRef}
            onScroll={(event) => {
              // A fixed-position menu would otherwise float over unrelated
              // commits after the timeline scrolls (GIT-74).
              setMenu(null);
              setScrollTop(event.currentTarget.scrollTop);
            }}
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
                const isAnchor = compareAnchor?.hash === row.hash;
                const isTarget = compareTarget?.hash === row.hash;
                return (
                  <div
                    key={row.hash}
                    className={`timeline-row${selected ? ' timeline-row-selected' : ''}${isAnchor ? ' timeline-row-compare-anchor' : ''}${isTarget ? ' timeline-row-compare-target' : ''}`}
                    role="button"
                    tabIndex={-1}
                    aria-selected={selected}
                    data-hash={row.hash}
                    onClick={(event) => {
                      if (event.shiftKey || event.metaKey || event.ctrlKey) {
                        event.preventDefault();
                        pickForCompare(row.hash);
                        return;
                      }
                      onSelect(row.hash);
                    }}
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
                        : isAnchor
                          ? 'var(--row-compare-anchor-bg, rgba(88, 166, 255, 0.12))'
                          : isTarget
                            ? 'var(--row-compare-target-bg, rgba(163, 113, 247, 0.14))'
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
                          fontSize: '0.9231rem',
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
                        style={{ color: 'var(--text-muted, #8b949e)', fontSize: '0.8462rem', whiteSpace: 'nowrap' }}
                      >
                        {commit?.authorName ?? 'Unknown'}
                      </span>
                      <span
                        className="timeline-time"
                        style={{ color: 'var(--text-faint, #6e7681)', fontSize: '0.8462rem', whiteSpace: 'nowrap' }}
                      >
                        {relativeTime(commit?.authorTime)}
                      </span>
                      <span
                        className="timeline-hash"
                        style={{
                          marginLeft: 'auto',
                          color: 'var(--text-faint, #6e7681)',
                          fontFamily: 'var(--font-mono, ui-monospace, Menlo, monospace)',
                          fontSize: '0.8462rem',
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
                  rowHeight={ROW_HEIGHT}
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
        </>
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
            onClick={() => {
              setCompareAnchor({ hash: menu.hash, label: menu.label });
              setCompareTarget(null);
              setMenu(null);
            }}
          >
            Select for compare
          </button>
          {compareAnchor && compareAnchor.hash !== menu.hash && (
            <button
              className="context-item"
              type="button"
              onClick={() => launchCompare(compareAnchor, { hash: menu.hash, label: menu.label })}
            >
              Compare with {compareAnchor.label}
            </button>
          )}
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
          {menuSquash?.visible && (
            <button
              className="context-item"
              type="button"
              disabled={menuSquash.disabled || !onSquashCommits}
              title={menuSquash.reason}
              onClick={() => {
                onSquashCommits?.(menu.hash);
                setMenu(null);
              }}
            >
              Squash into This Commit…
            </button>
          )}
          <button
            className="context-item"
            type="button"
            disabled={menuFixup.disabled || !onCreateFixupCommit}
            title={menuFixup.reason}
            onClick={() => {
              onCreateFixupCommit?.(menu.hash);
              setMenu(null);
            }}
          >
            Create Fixup Commit for This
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
            disabled={!!rebaseBlocker}
            title={rebaseBlocker ?? undefined}
            onClick={() => {
              onInteractiveRebase?.(menu.hash);
              setMenu(null);
            }}
          >
            Interactive Rebase from Here…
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

      {compareAnchor && onCompareCommits && (
        <div className="timeline-compare-bar">
          <span>
            {compareTarget
              ? `Compare ${compareAnchor.label} → ${compareTarget.label}`
              : `Selected ${compareAnchor.label} for compare — Shift/Cmd-click another commit`}
          </span>
          {compareTarget && (
            <button
              className="btn btn--ghost btn--small"
              type="button"
              onClick={() => launchCompare(compareAnchor, compareTarget)}
            >
              Compare 2 commits
            </button>
          )}
          <button
            className="btn btn--ghost btn--small"
            type="button"
            onClick={clearCompare}
            title="Clear the comparison selection"
          >
            Clear
          </button>
        </div>
      )}
    </div>
  );
};
