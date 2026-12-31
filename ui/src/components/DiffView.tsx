import * as React from 'react';
import { host } from '../host';
import { OpenFileButton } from '../OpenFileButton';
import type { DiffLine, DiffHunk, FileDiff, LineOrigin } from '../types';
import {
  diffWordSpans,
  pairSplitRows,
  type SplitRow,
  type TokenSpan,
} from './diffLayout';
import { highlightSyntaxLine, type SyntaxKind } from './syntaxHighlight';
import { patchRequest, type PatchRequest } from './patchBuilder';
import {
  DiffOptionsToolbar,
  IGNORE_WHITESPACE_STAGE_TIP,
  useDiffOptions,
  type DiffPreferences,
} from './diffOptions';

export interface DiffViewProps {
  files: FileDiff[];
  loading: boolean;
  /**
   * Absolute repo root used by the "Open file" action. Optional: when absent
   * (or when the host cannot open files) no button is rendered, so all existing
   * callers keep their current UI.
   */
  repoPath?: string | null;
  /** Stable DOM id per file section, used by the full-diff modal to scroll. */
  fileId?: (file: FileDiff, index: number) => string;
  /** Files whose patch body is collapsed (full-diff modal). */
  collapsedPaths?: ReadonlySet<string>;
  /** Shows a collapse toggle and sticky header when provided. */
  onToggleCollapse?: (path: string) => void;
  /**
   * Controlled diff layout. When omitted, an inline view without a toggle
   * stays Unified; a view with `showViewToggle` follows the persisted
   * preference. Line-level staging is only offered in Unified mode.
   */
  viewMode?: DiffViewMode;
  /** Called when the in-view toggle is used (only when uncontrolled). */
  onViewModeChange?: (mode: DiffViewMode) => void;
  /** Render a compact Unified | Split toggle above the diff (narrow panes omit it). */
  showViewToggle?: boolean;
  /**
   * Working-tree diffs alone offer hunk/line mutations (GIT-70). Callers that
   * show commit diffs simply omit `onApplyPatch` / leave `mode` at 'commit'.
   */
  mode?: 'working' | 'commit';
  /** True for the staged (HEAD→index) side of the working tree. */
  staged?: boolean;
  /** Receives a ready-to-send patch; App owns the RPC and confirmation. */
  onApplyPatch?: (request: PatchRequest) => void;
  /**
   * GIT-88 options toolbar. `prefs` / `onPrefsChange` may be supplied by a
   * parent that owns fetching; otherwise the shared persisted prefs are used.
   */
  showOptionsToolbar?: boolean;
  prefs?: DiffPreferences;
  onPrefsChange?: (next: Partial<DiffPreferences>) => void;
  /** Optional "View Full File" pill state (driven by FullDiffModal). */
  showViewFullFile?: boolean;
  viewFullFile?: boolean;
  fullFileDisabled?: boolean;
  onViewFullFileChange?: (enabled: boolean) => void;
}

// ---------------------------------------------------------------------------
// Persisted view mode (shared by the full-diff modal and standalone views)
// ---------------------------------------------------------------------------

export type DiffViewMode = 'unified' | 'split';

/** Host storage key; localStorage in Tauri, webview state in VS Code. */
export const DIFF_VIEW_MODE_KEY = 'git.diff.viewMode';

export function readDiffViewMode(): DiffViewMode {
  try {
    return host.getStoredValue(DIFF_VIEW_MODE_KEY) === 'split' ? 'split' : 'unified';
  } catch {
    return 'unified';
  }
}

export function writeDiffViewMode(mode: DiffViewMode): void {
  try {
    host.setStoredValue(DIFF_VIEW_MODE_KEY, mode);
  } catch {
    // Storage may be unavailable (private mode); the toggle still works.
  }
}

export function useDiffViewMode(): [DiffViewMode, (mode: DiffViewMode) => void] {
  const [mode, setMode] = React.useState<DiffViewMode>(readDiffViewMode);
  const update = React.useCallback((next: DiffViewMode) => {
    setMode(next);
    writeDiffViewMode(next);
  }, []);
  return [mode, update];
}

/** The segmented Unified | Split control, reused in the modal and inline. */
export function DiffViewModeToggle({
  mode,
  onChange,
}: {
  mode: DiffViewMode;
  onChange: (mode: DiffViewMode) => void;
}): React.ReactElement {
  return (
    <div className="diff-view-toggle" role="group" aria-label="Diff view mode">
      <button
        type="button"
        aria-pressed={mode === 'unified'}
        title="Show a single unified diff column"
        onClick={() => onChange('unified')}
      >
        Unified
      </button>
      <button
        type="button"
        aria-pressed={mode === 'split'}
        title="Show old and new lines side by side"
        onClick={() => onChange('split')}
      >
        Split
      </button>
    </div>
  );
}

type ChangeKind = 'add' | 'del' | 'ctx';

const STATUS_BADGES: Record<string, string> = {
  added: 'A',
  a: 'A',
  modified: 'M',
  m: 'M',
  deleted: 'D',
  d: 'D',
  renamed: 'R',
  r: 'R',
  copied: 'C',
  c: 'C',
  untracked: 'U',
  u: 'U',
  typechanged: 'T',
  t: 'T',
  conflict: 'X',
  x: 'X',
};

/* Semantic tokens with the dark desktop palette as fallbacks (as in
   Inspector.tsx): var(--green)/var(--accent)/… follow the active theme, so
   these badges stay readable in the desktop light theme and VS Code Light+. */
const BADGE_COLORS: Record<string, { background: string; text: string }> = {
  A: { background: 'var(--green-soft, rgba(46, 160, 67, 0.22))', text: 'var(--green, #7ee787)' },
  M: { background: 'var(--amber-soft, rgba(210, 153, 34, 0.22))', text: 'var(--amber, #e3b341)' },
  D: { background: 'var(--red-soft, rgba(248, 81, 73, 0.22))', text: 'var(--red, #ff7b72)' },
  R: { background: 'var(--accent-soft, rgba(88, 166, 255, 0.22))', text: 'var(--accent, #79c0ff)' },
  C: { background: 'var(--accent-soft, rgba(88, 166, 255, 0.18))', text: 'var(--accent, #a5d6ff)' },
  U: { background: 'var(--purple-soft, rgba(163, 113, 247, 0.22))', text: 'var(--purple, #d2a8ff)' },
  T: { background: 'var(--amber-soft, rgba(210, 153, 34, 0.22))', text: 'var(--amber, #e3b341)' },
  X: { background: 'var(--red-soft, rgba(248, 81, 73, 0.3))', text: 'var(--red, #ffa198)' },
};

/** Single-letter badge for a Rust FileStatus value (camelCase or already a letter). */
export const statusBadge = (status: unknown): string =>
  STATUS_BADGES[String(status ?? '').toLowerCase()] ?? '?';

function changeKind(origin: unknown): ChangeKind {
  const value = String(origin ?? '').toLowerCase();
  if (value === '+' || value.indexOf('add') !== -1) return 'add';
  if (value === '-' || value.indexOf('del') !== -1 || value.indexOf('remov') !== -1) return 'del';
  return 'ctx';
}

/** Addition/deletion counts derived from the hunks (no extra metadata needed). */
export const countFileChanges = (
  file: FileDiff,
): { additions: number; deletions: number } => {
  let additions = 0;
  let deletions = 0;
  for (const hunk of file?.hunks ?? []) {
    for (const line of hunk.lines ?? []) {
      const kind = changeKind(line.origin);
      if (kind === 'add') additions += 1;
      else if (kind === 'del') deletions += 1;
    }
  }
  return { additions, deletions };
};

const LINE_STYLES: Record<ChangeKind, { background: string; border: string; sign: string }> = {
  add: { background: 'rgba(46, 160, 67, 0.16)', border: '#2ea043', sign: '+' },
  del: { background: 'rgba(248, 81, 73, 0.16)', border: '#f85149', sign: '-' },
  ctx: { background: 'transparent', border: 'transparent', sign: ' ' },
};

const GUTTER_STYLE: React.CSSProperties = {
  flex: '0 0 52px',
  width: 52,
  padding: '0 8px',
  textAlign: 'right',
  color: 'var(--text-faint, #6e7681)',
  userSelect: 'none',
};

const SPLIT_GUTTER_STYLE: React.CSSProperties = {
  ...GUTTER_STYLE,
  flex: '0 0 40px',
  width: 40,
};

const SHIMMER_CSS = `
@keyframes git-diff-skeleton-pulse { 0%, 100% { opacity: 0.45; } 50% { opacity: 0.85; } }
.git-diff-skeleton-block { animation: git-diff-skeleton-pulse 1.4s ease-in-out infinite; }
`;

function LoadingSkeleton(): React.ReactElement {
  return (
    <div className="diff-view diff-view-loading" aria-busy="true" aria-label="Loading diff">
      <style>{SHIMMER_CSS}</style>
      {[0, 1, 2].map((index) => (
        <div key={index} style={{ padding: '12px 16px', borderBottom: '1px solid var(--border, #30363d)' }}>
          <div
            className="git-diff-skeleton-block"
            style={{ height: 14, width: `${40 - index * 7}%`, background: 'var(--skeleton, #30363d)', borderRadius: 4, marginBottom: 12 }}
          />
          <div
            className="git-diff-skeleton-block"
            style={{ height: 10, width: '82%', background: 'var(--skeleton, #21262d)', borderRadius: 4, marginBottom: 7 }}
          />
          <div
            className="git-diff-skeleton-block"
            style={{ height: 10, width: '64%', background: 'var(--skeleton, #21262d)', borderRadius: 4 }}
          />
        </div>
      ))}
    </div>
  );
}

function EmptyState({ toolbar }: { toolbar?: React.ReactNode }): React.ReactElement {
  return (
    <div
      className="diff-view diff-view-empty"
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        padding: '40px 16px',
        color: 'var(--text-muted, #8b949e)',
        fontSize: '1rem',
      }}
    >
      {/* Keep the options toolbar above the empty state: enabling `-w` can
          empty a whitespace-only diff, and the toggle must stay reachable. */}
      {toolbar}
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 6,
        }}
      >
        <span style={{ fontSize: '1.6923rem', opacity: 0.6 }}>▤</span>
        <span>No file changes to display</span>
        <span style={{ fontSize: '0.8462rem', opacity: 0.8 }}>
          Select a commit or stage changes to see a diff here.
        </span>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Layered syntax + word-diff rendering
// ---------------------------------------------------------------------------

interface LayerSegment {
  text: string;
  syn: SyntaxKind | null;
  changed: boolean;
}

/**
 * Split a line at the union of syntax-token and changed-span boundaries so a
 * word-diff tint can be layered over syntax-colored text without either
 * clobbering the other.
 */
function layerSegments(
  text: string,
  tokens: readonly { start: number; end: number; kind: SyntaxKind }[] | null,
  spans: readonly TokenSpan[],
): LayerSegment[] {
  const cuts = new Set<number>([0, text.length]);
  if (tokens) {
    for (const token of tokens) {
      cuts.add(token.start);
      cuts.add(token.end);
    }
  }
  for (const span of spans) {
    cuts.add(span.start);
    cuts.add(span.end);
  }
  const boundaries = [...cuts].sort((a, b) => a - b);
  const segments: LayerSegment[] = [];
  for (let i = 0; i < boundaries.length - 1; i += 1) {
    const start = boundaries[i];
    const end = boundaries[i + 1];
    if (start >= end) continue;
    const token = tokens?.find((item) => item.start <= start && item.end >= end);
    const changed = spans.some((span) => span.start <= start && span.end >= end);
    segments.push({ text: text.slice(start, end), syn: token?.kind ?? null, changed });
  }
  return segments;
}

function LineContent({
  content,
  path,
  spans,
  side,
}: {
  content: string;
  path: string;
  spans?: readonly TokenSpan[];
  side: 'add' | 'del' | 'ctx';
}): React.ReactElement {
  const tokens = React.useMemo(() => highlightSyntaxLine(content, path), [content, path]);
  const segments = React.useMemo(
    () => layerSegments(content, tokens, spans ?? []),
    [content, tokens, spans],
  );
  if (segments.length === 1 && !segments[0].syn && !segments[0].changed) {
    return <>{content}</>;
  }
  return (
    <>
      {segments.map((segment, index) => {
        const className = [
          segment.syn ? `syn-${segment.syn}` : '',
          segment.changed && side !== 'ctx' ? `word-diff-${side}` : '',
        ]
          .filter(Boolean)
          .join(' ');
        return className ? (
          <span key={index} className={className}>
            {segment.text}
          </span>
        ) : (
          <React.Fragment key={index}>{segment.text}</React.Fragment>
        );
      })}
    </>
  );
}

/** Map each paired DiffLine to the spans that should be tinted for its side. */
function buildWordDiffMap(rows: readonly SplitRow[]): Map<DiffLine, TokenSpan[]> {
  const map = new Map<DiffLine, TokenSpan[]>();
  for (const row of rows) {
    // Context rows have identical text on both sides: no word diff to compute.
    if (row.kind !== 'modify' || !row.left || !row.right) continue;
    const diff = diffWordSpans(row.left.content, row.right.content);
    if (!diff.applied) continue;
    map.set(row.left, diff.left);
    map.set(row.right, diff.right);
  }
  return map;
}

function HunkHeader({ hunk }: { hunk: DiffHunk }): React.ReactElement {
  const header =
    hunk.header ||
    `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`;
  return (
    <div
      className="diff-hunk-header"
      style={{
        fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
        fontSize: '0.8462rem',
        color: 'var(--text-muted, #8b949e)',
        background: 'var(--surface-2, #161b22)',
        padding: '4px 10px',
        borderBottom: '1px solid var(--border, #30363d)',
        whiteSpace: 'pre',
        overflowX: 'auto',
      }}
    >
      {header}
    </div>
  );
}

function SplitCell({
  line,
  cellKind,
  side,
  path,
  spans,
}: {
  line: DiffLine | null;
  cellKind: ChangeKind;
  side: 'left' | 'right';
  path: string;
  spans?: readonly TokenSpan[];
}): React.ReactElement {
  if (!line) {
    return (
      <div
        className={`diff-split-cell diff-split-cell--empty diff-split-cell--${side}`}
        style={{ background: 'var(--bg-row, rgba(127,127,127,0.06))' }}
      />
    );
  }
  const style = LINE_STYLES[cellKind];
  const sign = side === 'left' ? '-' : '+';
  return (
    <div
      className={`diff-split-cell diff-split-cell--${side} diff-split-cell--${cellKind}`}
      style={{
        display: 'flex',
        minWidth: 0,
        background: style.background,
        boxShadow: `inset ${side === 'left' ? 2 : -2}px 0 0 ${style.border}`,
      }}
    >
      <span
        className={`diff-gutter ${side === 'left' ? 'diff-gutter-old' : 'diff-gutter-new'}`}
        style={SPLIT_GUTTER_STYLE}
      >
        {side === 'left' ? line.oldNumber ?? '' : line.newNumber ?? ''}
      </span>
      <span
        className="diff-prefix"
        style={{
          flex: '0 0 16px',
          width: 16,
          textAlign: 'center',
          color: cellKind === 'add' ? 'var(--green, #7ee787)' : cellKind === 'del' ? 'var(--red, #ff7b72)' : 'var(--text-faint, #6e7681)',
          userSelect: 'none',
        }}
      >
        {cellKind === 'ctx' ? ' ' : sign}
      </span>
      <code
        className="diff-content diff-split-content"
        style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', paddingRight: 8, flex: '1 1 auto', minWidth: 0, color: 'var(--text, #c9d1d9)' }}
      >
        <LineContent
          content={line.content}
          path={path}
          spans={spans}
          side={cellKind === 'add' ? 'add' : cellKind === 'del' ? 'del' : 'ctx'}
        />
      </code>
    </div>
  );
}

const isChangeLine = (origin: LineOrigin | unknown): boolean => changeKind(origin) !== 'ctx';

/** Only real, complete working-tree patches can be rebuilt and applied. */
export const canMutateFile = (file: FileDiff): boolean => {
  const status = String(file.status ?? '').toLowerCase();
  if (file.isBinary || file.truncated || file.path.endsWith('/')) return false;
  // Untracked previews are synthetic; renames/copies need extra mode headers.
  // Type changes need old/new mode lines and conflicts cannot be patched at all.
  if (
    ['untracked', 'u', 'renamed', 'r', 'copied', 'c', 'typechanged', 't', 'conflict', 'x'].includes(
      status,
    )
  ) {
    return false;
  }
  return (file.hunks ?? []).some((hunk) => (hunk.lines ?? []).length > 0);
};

const ACTION_STYLE: React.CSSProperties = {
  background: 'var(--surface-3, #21262d)',
  border: '1px solid var(--border, #30363d)',
  borderRadius: 4,
  color: 'var(--text, #c9d1d9)',
  cursor: 'pointer',
  fontFamily: 'inherit',
  fontSize: '0.8462rem',
  padding: '2px 7px',
};
const DANGER_STYLE: React.CSSProperties = { ...ACTION_STYLE, color: 'var(--red-text, #ff7b72)' };

function HunkView({
  hunk,
  path,
  mode,
  file,
  canMutate = false,
  staged = false,
  selected,
  onApplyPatch,
  onToggleLine,
  disabledReason,
}: {
  hunk: DiffHunk;
  path: string;
  mode: DiffViewMode;
  file?: FileDiff;
  canMutate?: boolean;
  staged?: boolean;
  selected?: ReadonlySet<number>;
  onApplyPatch?: (request: PatchRequest) => void;
  onToggleLine?: (index: number, shift: boolean) => void;
  /** GIT-88: why hunk/line mutations are unavailable (shown as a tooltip). */
  disabledReason?: string;
}): React.ReactElement {
  const rows = React.useMemo(() => pairSplitRows(hunk.lines ?? []), [hunk.lines]);
  const wordMap = React.useMemo(() => buildWordDiffMap(rows), [rows]);
  const count = selected?.size ?? 0;
  // Split cells do not expose line toggles; hide partial-line actions there so
  // an invisible selection can never be staged/discarded. Whole-hunk actions
  // remain available in both layouts.
  const lineSelectionEnabled = mode === 'unified';
  const apply = (action: 'stage' | 'unstage' | 'discard', partial: boolean): void => {
    if (!file || !onApplyPatch) return;
    const label = partial ? `selected lines (${count})` : 'hunk';
    onApplyPatch(
      patchRequest(
        action,
        file,
        hunk,
        partial ? (selected ?? new Set<number>()) : null,
        `${action === 'stage' ? 'Stage' : action === 'unstage' ? 'Unstage' : 'Discard'} ${label}`,
      ),
    );
  };
  const actions = disabledReason ? (
    <div className="diff-hunk-actions diff-hunk-actions--disabled" style={{ whiteSpace: 'normal' }} title={disabledReason}>
      <button
        type="button"
        className="diff-hunk-action"
        style={ACTION_STYLE}
        disabled
        title={disabledReason}
      >
        {staged ? 'Unstage hunk' : 'Stage hunk'}
      </button>
      {/* A staged hunk is unstaged, not discarded: no discard action exists. */}
      {!staged && (
        <button
          type="button"
          className="diff-hunk-action diff-hunk-action--danger"
          style={DANGER_STYLE}
          disabled
          title={disabledReason}
        >
          Discard hunk
        </button>
      )}
      <span style={{ color: 'var(--text-faint, #6e7681)', fontSize: '0.7692rem' }}>{disabledReason}</span>
    </div>
  ) : canMutate && onApplyPatch && (
    <div className="diff-hunk-actions" style={{ whiteSpace: 'normal' }}>
      {staged ? (
        <>
          <button type="button" className="diff-hunk-action" style={ACTION_STYLE} onClick={() => apply('unstage', false)}>
            Unstage hunk
          </button>
          {lineSelectionEnabled && count > 0 && (
            <button type="button" className="diff-hunk-action" style={ACTION_STYLE} onClick={() => apply('unstage', true)}>
              Unstage selected lines ({count})
            </button>
          )}
        </>
      ) : (
        <>
          <button type="button" className="diff-hunk-action" style={ACTION_STYLE} onClick={() => apply('stage', false)}>
            Stage hunk
          </button>
          <button type="button" className="diff-hunk-action diff-hunk-action--danger" style={DANGER_STYLE} onClick={() => apply('discard', false)}>
            Discard hunk
          </button>
          {lineSelectionEnabled && count > 0 && (
            <>
              <button type="button" className="diff-hunk-action" style={ACTION_STYLE} onClick={() => apply('stage', true)}>
                Stage selected lines ({count})
              </button>
              <button type="button" className="diff-hunk-action diff-hunk-action--danger" style={DANGER_STYLE} onClick={() => apply('discard', true)}>
                Discard selected lines ({count})
              </button>
            </>
          )}
        </>
      )}
      <span style={{ color: 'var(--text-faint, #6e7681)', fontSize: '0.7692rem' }}>
        {lineSelectionEnabled
          ? 'Click +/− lines to select; Shift-click selects a range.'
          : 'Switch to Unified to select individual lines.'}
      </span>
    </div>
  );

  return (
    <div className="diff-hunk" style={{ margin: '8px 0', border: '1px solid var(--border, #30363d)', borderRadius: 6, overflow: 'hidden' }}>
      <div>
        <HunkHeader hunk={hunk} />
        {actions}
      </div>
      {mode === 'split' ? (
        <div className="diff-split-grid" style={{ overflowX: 'auto' }}>
          {rows.map((row: SplitRow, rowIndex: number) => {
            const leftKind: ChangeKind =
              row.kind === 'add' ? 'ctx' : row.kind === 'del' || row.kind === 'modify' ? 'del' : 'ctx';
            const rightKind: ChangeKind =
              row.kind === 'del' ? 'ctx' : row.kind === 'add' || row.kind === 'modify' ? 'add' : 'ctx';
            return (
              <div
                key={rowIndex}
                className={`diff-split-row diff-split-row--${row.kind}`}
                style={{ display: 'flex', minHeight: '1.3846rem', lineHeight: '1.3846rem', fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)', fontSize: '0.9231rem', whiteSpace: 'pre' }}
              >
                <SplitCell line={row.left} cellKind={leftKind} side="left" path={path} spans={row.left ? wordMap.get(row.left) : undefined} />
                <SplitCell line={row.right} cellKind={rightKind} side="right" path={path} spans={row.right ? wordMap.get(row.right) : undefined} />
              </div>
            );
          })}
        </div>
      ) : (
        <div style={{ overflowX: 'auto' }}>
          {(hunk.lines ?? []).map((line: DiffLine, lineIndex: number) => {
            const kind = changeKind(line.origin);
            const style = LINE_STYLES[kind];
            const selectable = canMutate && isChangeLine(line.origin);
            const isSelected = selectable && selected?.has(lineIndex) === true;
            return (
              <div
                key={lineIndex}
                className={`diff-line diff-line-${kind}${isSelected ? ' diff-line-selected' : ''}`}
                role={selectable ? 'button' : undefined}
                tabIndex={selectable ? 0 : undefined}
                aria-pressed={selectable ? isSelected : undefined}
                title={selectable ? 'Select this line (Shift-click for a range)' : undefined}
                onClick={selectable ? (event) => onToggleLine?.(lineIndex, event.shiftKey) : undefined}
                onKeyDown={
                  selectable
                    ? (event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                          event.preventDefault();
                          onToggleLine?.(lineIndex, event.shiftKey);
                        }
                      }
                    : undefined
                }
                style={{
                  display: 'flex',
                  width: 'max-content',
                  minWidth: '100%',
                  background: isSelected ? 'rgba(88, 166, 255, 0.18)' : style.background,
                  borderLeft: `2px solid ${isSelected ? '#58a6ff' : style.border}`,
                  cursor: selectable ? 'pointer' : undefined,
                  fontFamily: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
                  fontSize: '0.9231rem',
                  lineHeight: '1.3846rem',
                }}
              >
                <span className="diff-gutter diff-gutter-old" style={GUTTER_STYLE}>
                  {line.oldNumber ?? ''}
                </span>
                <span className="diff-gutter diff-gutter-new" style={GUTTER_STYLE}>
                  {line.newNumber ?? ''}
                </span>
                <span
                  className="diff-prefix"
                  style={{
                    flex: '0 0 16px',
                    width: 16,
                    textAlign: 'center',
                    color: kind === 'add' ? 'var(--green, #7ee787)' : kind === 'del' ? 'var(--red, #ff7b72)' : 'var(--text-faint, #6e7681)',
                    userSelect: 'none',
                  }}
                >
                  {style.sign}
                </span>
                <code
                  className="diff-content"
                  style={{ whiteSpace: 'pre', paddingRight: 16, flex: '1 0 auto', color: 'var(--text, #c9d1d9)' }}
                >
                  <LineContent content={line.content} path={path} spans={wordMap.get(line)} side={kind} />
                </code>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/**
 * Reusable diff viewer. Renders file headers with status badges and
 * +/- counts, notices, and color-tinted hunks in unified or side-by-side mode.
 *
 * Truncation happens in git-core (MAX_DIFF_LINES): the omitted lines are never
 * generated, so there is nothing for a "Load full diff" button to fetch. A real
 * untruncated view would require threading a new option through git-core,
 * commands.rs and api.ts while dropping the memory guard the cap provides.
 * We show an honest notice pointing users to `git diff` instead.
 */
export const DiffView = (props: DiffViewProps): React.ReactElement => {
  const {
    files,
    loading,
    repoPath,
    fileId,
    collapsedPaths,
    onToggleCollapse,
    viewMode,
    onViewModeChange,
    showViewToggle,
    mode: mutationMode = 'commit',
    staged = false,
    onApplyPatch,
    showOptionsToolbar = false,
    prefs: providedPrefs,
    onPrefsChange,
    showViewFullFile = false,
    viewFullFile = false,
    fullFileDisabled = false,
    onViewFullFileChange,
  } = props;
  // GIT-88: prefs can be controlled by a parent that refetches diffs, or use
  // the shared persisted values so all mounted viewers stay in sync.
  const [storedPrefs, updatePrefs] = useDiffOptions();
  const prefs = providedPrefs ?? storedPrefs;
  const handlePrefsChange = React.useCallback(
    (next: Partial<DiffPreferences>) => {
      if (onPrefsChange) onPrefsChange(next);
      else updatePrefs(next);
    },
    [onPrefsChange, updatePrefs],
  );
  // Uncontrolled DiffView defaults to unified: a saved "split" preference from
  // the full-diff modal must not leak into narrow sidebars with no toggle.
  const [storedMode, setStoredMode] = useDiffViewMode();
  const mode = viewMode ?? (showViewToggle ? storedMode : 'unified');
  const handleModeChange = React.useCallback(
    (next: DiffViewMode) => {
      if (onViewModeChange) onViewModeChange(next);
      else setStoredMode(next);
    },
    [onViewModeChange, setStoredMode],
  );

  // Hooks must run on every render, including the loading/empty states.
  const [selectedLines, setSelectedLines] = React.useState<Record<string, ReadonlySet<number>>>({});
  const lastClickRef = React.useRef<{ key: string; index: number } | null>(null);

  // Line indices belong to the exact diff they were picked from. Clear them
  // when the files, the staged/unstaged side, the repository, or the layout
  // changes: Split mode has no line toggles, so a selection made in Unified
  // must not survive a switch and stay actionable while invisible.
  const filesSignature = (files ?? [])
    .map((file) =>
      [
        file.path,
        file.status,
        (file.hunks ?? [])
          .map((hunk) => `${hunk.header}:${hunk.lines?.length ?? 0}`)
          .join('|'),
      ].join(':'),
    )
    .join('\u0000');
  React.useEffect(() => {
    setSelectedLines({});
    lastClickRef.current = null;
  }, [filesSignature, staged, repoPath, mode]);

  const toggleLine = React.useCallback(
    (key: string, index: number, shift: boolean, hunk: DiffHunk): void => {
      if (!isChangeLine(hunk.lines?.[index]?.origin)) return;
      // Capture the anchor before mutating it: state updaters run later, and
      // reading the ref inside the updater would see this click's index.
      const anchor = lastClickRef.current;
      setSelectedLines((previous) => {
        const next = new Set(previous[key] ?? []);
        if (shift && anchor?.key === key) {
          const from = Math.min(anchor.index, index);
          const to = Math.max(anchor.index, index);
          for (let i = from; i <= to; i += 1) {
            if (isChangeLine(hunk.lines?.[i]?.origin)) next.add(i);
          }
        } else if (next.has(index)) {
          next.delete(index);
        } else {
          next.add(index);
        }
        return { ...previous, [key]: next };
      });
      lastClickRef.current = { key, index };
    },
    [],
  );

  const handleApply = React.useCallback(
    (request: PatchRequest): void => {
      // A discard opens a confirmation dialog that may be cancelled, so keep
      // the selection until the refresh proves the patch was applied. Applied
      // patches immediately change the diff and invalidate their hunk indices.
      if (request.action !== 'discard') {
        setSelectedLines({});
        lastClickRef.current = null;
      }
      onApplyPatch?.(request);
    },
    [onApplyPatch],
  );

  // Built once so the toolbar survives an empty diff: `-w` can legitimately
  // remove every hunk, and the user must still be able to switch it back off.
  const toolbar =
    showViewToggle || showOptionsToolbar ? (
      <div className="diff-view-toolbar" style={{ alignSelf: 'stretch' }}>
        {showViewToggle && <DiffViewModeToggle mode={mode} onChange={handleModeChange} />}
        {showOptionsToolbar && (
          <DiffOptionsToolbar
            ignoreWhitespace={prefs.ignoreWhitespace}
            contextLines={prefs.contextLines}
            onIgnoreWhitespaceChange={(ignoreWhitespace) => handlePrefsChange({ ignoreWhitespace })}
            onContextLinesChange={(contextLines) => handlePrefsChange({ contextLines })}
            showViewFullFile={showViewFullFile}
            viewFullFile={viewFullFile}
            viewFullFileDisabled={fullFileDisabled}
            onViewFullFileChange={onViewFullFileChange}
          />
        )}
      </div>
    ) : null;

  if (loading) return <LoadingSkeleton />;

  const safeFiles: FileDiff[] = Array.isArray(files) ? files : [];
  if (safeFiles.length === 0) return <EmptyState toolbar={toolbar} />;

  return (
    <div className="diff-view" style={{ overflow: 'auto', height: '100%' }}>
      {toolbar}
      {safeFiles.map((file, fileIndex) => {
        const key = `${file.path}:${fileIndex}`;
        const badge = statusBadge(file.status);
        const badgeColor = BADGE_COLORS[badge] ?? {
          background: 'var(--bg-row, #30363d)',
          text: 'var(--text, #c9d1d9)',
        };
        const { additions, deletions } = countFileChanges(file);
        const isRename = Boolean(file.oldPath) && file.oldPath !== file.path;
        const pathLabel = isRename ? `${file.oldPath} → ${file.path}` : file.path;
        // Reveal the first hunk when possible; the host treats missing/invalid
        // lines as "open at the top of the file".
        const firstLine = file.hunks?.[0]?.newStart;
        const notices: string[] = [];
        if (file.isBinary) {
          const oldSize = file.oldSize == null ? '?' : String(file.oldSize);
          const newSize = file.newSize == null ? '?' : String(file.newSize);
          notices.push(`Binary file changed (${oldSize} → ${newSize} bytes)`);
        }
        if (file.notice) notices.push(file.notice);
        if (file.truncated) {
          const shown = (file.hunks ?? []).reduce(
            (count, hunk) => count + (hunk.lines?.length ?? 0),
            0,
          );
          notices.push(
            `Diff truncated — showing the first ${shown} of ${file.totalLines} lines. ` +
              'The backend did not generate the remaining lines; use git diff in the repository for the complete patch.',
          );
        }

        return (
          <section
            key={key}
            id={fileId?.(file, fileIndex)}
            className="diff-file"
            style={{ borderBottom: '1px solid var(--border, #30363d)', padding: '10px 12px' }}
          >
            <header
              className={onToggleCollapse ? 'diff-file-header--sticky' : undefined}
              style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}
            >
              <span
                className="diff-status-badge"
                title={String(file.status ?? '')}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  width: '1.5385rem',
                  height: '1.5385rem',
                  borderRadius: 4,
                  background: badgeColor.background,
                  color: badgeColor.text,
                  fontFamily: 'var(--font-mono, monospace)',
                  fontWeight: 700,
                  fontSize: '0.9231rem',
                }}
              >
                {badge}
              </span>
              <span
                className="diff-file-path"
                title={pathLabel}
                style={{ fontFamily: 'var(--font-mono, monospace)', fontSize: '0.9231rem', color: 'var(--text, #c9d1d9)', overflow: 'hidden', textOverflow: 'ellipsis' }}
              >
                {pathLabel}
              </span>
              <span className="diff-counts" style={{ marginLeft: 'auto', fontFamily: 'var(--font-mono, monospace)', fontSize: '0.8462rem', whiteSpace: 'nowrap' }}>
                <span style={{ color: 'var(--green, #7ee787)' }}>+{additions}</span>
                <span style={{ color: 'var(--text-faint, #6e7681)' }}> </span>
                <span style={{ color: 'var(--red, #ff7b72)' }}>−{deletions}</span>
              </span>
              {/* A collapsed untracked directory (`dir/`) has no file to open. */}
              {!file.path.endsWith('/') && (
                <OpenFileButton
                  repoPath={repoPath}
                  relativePath={file.path}
                  line={firstLine && firstLine > 0 ? firstLine : undefined}
                />
              )}
              {onToggleCollapse && (
                <button
                  type="button"
                  className="diff-collapse-toggle"
                  title={collapsedPaths?.has(file.path) ? 'Expand file' : 'Collapse file'}
                  onClick={() => onToggleCollapse(file.path)}
                >
                  {collapsedPaths?.has(file.path) ? '▸' : '▾'}
                </button>
              )}
            </header>

            {notices.length > 0 && (
              <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 4 }}>
                {notices.map((notice, noticeIndex) => (
                  <div
                    key={noticeIndex}
                    className="diff-notice"
                    style={{
                      fontSize: '0.8462rem',
                      color: 'var(--text-muted, #8b949e)',
                      background: 'var(--notice-bg, rgba(88, 166, 255, 0.08))',
                      border: '1px solid var(--border, #30363d)',
                      borderRadius: 4,
                      padding: '4px 8px',
                    }}
                  >
                    {notice}
                  </div>
                ))}
              </div>
            )}

            {!collapsedPaths?.has(file.path) &&
              (file.hunks ?? []).map((hunk, hunkIndex) => {
                // `-w` patches cannot be reliably applied with `git apply
                // --cached`, so stage/discard actions are disabled until the
                // toggle is turned off (GIT-88).
                const patchable = canMutateFile(file);
                const disabledReason =
                  mutationMode === 'working' &&
                  Boolean(onApplyPatch) &&
                  prefs.ignoreWhitespace &&
                  patchable
                    ? IGNORE_WHITESPACE_STAGE_TIP
                    : undefined;
                const canMutate =
                  mutationMode === 'working' &&
                  Boolean(onApplyPatch) &&
                  patchable &&
                  !prefs.ignoreWhitespace;
                // Include the side and repo so stale indices from the staged
                // view or a previous repository can never match this hunk.
                const key = `${repoPath ?? ''}:${String(staged)}:${file.path}:${fileIndex}:${hunkIndex}:${hunk.header}:${hunk.lines?.length ?? 0}`;
                return (
                  <HunkView
                    key={hunkIndex}
                    hunk={hunk}
                    path={file.path}
                    mode={mode}
                    file={canMutate ? file : undefined}
                    canMutate={canMutate}
                    staged={staged}
                    selected={selectedLines[key]}
                    onApplyPatch={canMutate ? handleApply : undefined}
                    onToggleLine={canMutate ? (index, shift) => toggleLine(key, index, shift, hunk) : undefined}
                    disabledReason={disabledReason}
                  />
                );
              })}
          </section>
        );
      })}
    </div>
  );
};
