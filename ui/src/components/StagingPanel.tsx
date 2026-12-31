import { useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { addToGitignore } from '../api';
import type { FileChange, RepoSnapshot } from '../types';
import { gitignoreRuleChoices, type GitignoreRuleChoice } from './gitignorePatterns';

export interface StagingPanelProps {
  snapshot: RepoSnapshot;
  onStage(paths: string[]): void;
  onUnstage(paths: string[]): void;
  /** Paths from unstaged/untracked rows; App splits them and confirms first. */
  onDiscard(paths: string[]): void;
  onDiscardAll(): void;
  onStageAll(): void;
  onUnstageAll(): void;
  /** GIT-97: refresh the snapshot after an ignore rule is appended. */
  onRefresh(): void;
  /** GIT-97: show the subtle success toast for an ignore action. */
  onNotice(message: string): void;
  /** GIT-97: surface a failed ignore action through the app's error toast. */
  onIgnoreError?(message: string, details?: string): void;
  /** Open the create-stash dialog (GIT-72); enabled only with local changes. */
  onStash(): void;
  /** `oldPath` lets the caller fetch a staged rename with both pathspecs. */
  onSelectFile(path: string, staged: boolean, oldPath: string | null): void;
  /** GIT-83: open the three-way resolver on one conflicted path. */
  onResolve(path: string): void;
  /** GIT-83: quick one-click resolutions from the conflict row. */
  onUseOurs(path: string): void;
  onUseTheirs(path: string): void;
  /** GIT-86: show the commit history of one tracked file. */
  onFileHistory?(path: string): void;
  /** GIT-87: blame a tracked working-tree file at HEAD. */
  onBlame?(path: string): void;
}

type FileStatusValue = FileChange['status'];

const BADGES: Record<FileStatusValue, string> = {
  added: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  untracked: 'U',
  typeChanged: 'T',
  conflict: 'X',
};

const BADGE_COLORS: Record<FileStatusValue, string> = {
  added: '#16a34a',
  modified: '#d97706',
  deleted: '#dc2626',
  renamed: '#2563eb',
  copied: '#0891b2',
  untracked: '#7c3aed',
  typeChanged: '#c026d3',
  conflict: '#e11d48',
};

function badgeFor(status: FileStatusValue): string {
  return BADGES[status] ?? '?';
}

function colorFor(status: FileStatusValue): string {
  return BADGE_COLORS[status] ?? '#6b7280';
}

/** Selection keys are prefixed so a path can be selected independently in
 * both the staged and the unstaged section (a file may appear in both). */
function selectionKey(staged: boolean, path: string): string {
  return `${staged ? 's' : 'u'}:${path}`;
}

/** Viewport point the ignore menu opens from. `align: 'right'` anchors the
 * caret button's bottom-right corner (right-aligning the menu to it); a
 * right-click opens from the cursor with the menu's left edge there. */
interface IgnoreMenuAnchor {
  x: number;
  y: number;
  align: 'left' | 'right';
}

const IGNORE_MENU_WIDTH = 220;
const IGNORE_MENU_ITEM_HEIGHT = 30;
const IGNORE_MENU_CHROME = 10;
const VIEWPORT_GAP = 8;

/** Clamp a fixed-position menu to the viewport so the last untracked row's
 * menu is never clipped by the section's `overflow: hidden` or scrolled out. */
function ignoreMenuPosition(anchor: IgnoreMenuAnchor, itemCount: number) {
  const viewportWidth = typeof window === 'undefined' ? 1280 : window.innerWidth;
  const viewportHeight = typeof window === 'undefined' ? 800 : window.innerHeight;
  const height = IGNORE_MENU_CHROME + itemCount * IGNORE_MENU_ITEM_HEIGHT;
  const rawLeft = anchor.align === 'right' ? anchor.x - IGNORE_MENU_WIDTH : anchor.x;
  return {
    left: Math.max(
      VIEWPORT_GAP,
      Math.min(rawLeft, viewportWidth - IGNORE_MENU_WIDTH - VIEWPORT_GAP),
    ),
    top: Math.max(VIEWPORT_GAP, Math.min(anchor.y, viewportHeight - height - VIEWPORT_GAP)),
  };
}

const styles: Record<string, CSSProperties> = {
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: 14,
    padding: 14,
    height: '100%',
    minHeight: 0,
    overflowY: 'auto',
    color: 'var(--text, #1f2937)',
    fontSize: '1rem',
  },
  header: {
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 8,
  },
  title: {
    margin: 0,
    fontSize: '1.1538rem',
    fontWeight: 650,
    letterSpacing: '0.01em',
  },
  count: {
    color: 'var(--muted, #6b7280)',
    fontSize: '0.9231rem',
  },
  section: {
    border: '1px solid var(--border, #e5e7eb)',
    borderRadius: 10,
    overflow: 'hidden',
    background: 'var(--panel-alt, transparent)',
  },
  sectionHead: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    padding: '8px 10px',
    background: 'var(--panel-header, rgba(127,127,127,0.06))',
    borderBottom: '1px solid var(--border, #e5e7eb)',
  },
  sectionTitle: {
    fontWeight: 650,
    fontSize: '0.9231rem',
    textTransform: 'uppercase',
    letterSpacing: '0.06em',
    flex: 1,
  },
  list: {
    display: 'flex',
    flexDirection: 'column',
  },
  row: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    padding: '6px 10px',
    borderBottom: '1px solid var(--border-subtle, rgba(127,127,127,0.14))',
    position: 'relative',
  },
  checkbox: {
    width: 14,
    height: 14,
    accentColor: 'var(--accent, #2563eb)',
    cursor: 'pointer',
    flex: '0 0 auto',
  },
  badge: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '1.3846rem',
    height: '1.3846rem',
    borderRadius: 4,
    color: '#fff',
    fontSize: '0.8462rem',
    fontWeight: 700,
    flex: '0 0 auto',
  },
  fileButton: {
    flex: 1,
    minWidth: 0,
    display: 'flex',
    alignItems: 'center',
    gap: 6,
    padding: '2px 4px',
    border: 0,
    borderRadius: 4,
    background: 'transparent',
    color: 'inherit',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    overflow: 'hidden',
  },
  oldPath: {
    color: 'var(--muted, #6b7280)',
    textDecoration: 'line-through',
    opacity: 0.8,
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  newPath: {
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  arrow: {
    color: 'var(--muted, #6b7280)',
    flex: '0 0 auto',
  },
  conflictAction: {
    border: '1px solid var(--border, #e5e7eb)',
    background: 'var(--red-soft, rgba(248,81,73,0.1))',
    color: 'var(--red, #ff9b95)',
    borderRadius: 5,
    padding: '3px 7px',
    fontSize: '0.8462rem',
    cursor: 'pointer',
    flex: '0 0 auto',
  },
  miniButton: {
    border: '1px solid var(--border, #e5e7eb)',
    background: 'var(--button-bg, transparent)',
    color: 'var(--text, #1f2937)',
    borderRadius: 5,
    padding: '3px 8px',
    fontSize: '0.8462rem',
    cursor: 'pointer',
    flex: '0 0 auto',
  },
  dangerButton: {
    border: '1px solid rgba(248,81,73,0.4)',
    background: 'var(--red-soft, rgba(248,81,73,0.1))',
    color: 'var(--red, #ff9b95)',
    borderRadius: 5,
    padding: '3px 8px',
    fontSize: '0.8462rem',
    cursor: 'pointer',
    flex: '0 0 auto',
  },
  empty: {
    padding: '14px 12px',
    color: 'var(--muted, #6b7280)',
    fontSize: '0.9231rem',
    lineHeight: 1.5,
  },
  loading: {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    padding: '18px 12px',
    color: 'var(--muted, #6b7280)',
    fontSize: '0.9231rem',
  },
  folderBadge: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '1.3846rem',
    height: '1.3846rem',
    borderRadius: 4,
    background: '#7c3aed',
    color: '#fff',
    fontSize: '0.6923rem',
    fontWeight: 700,
    flex: '0 0 auto',
  },
  folderIcon: {
    flex: '0 0 auto',
    fontSize: '1rem',
  },
  ignoreMenu: {
    // Fixed so `styles.section`'s overflow:hidden cannot clip the menu; the
    // concrete left/top come from ignoreMenuPosition() when it opens.
    position: 'fixed',
    left: 0,
    top: 0,
    zIndex: 1500,
    display: 'flex',
    flexDirection: 'column',
    minWidth: 200,
    padding: 4,
    borderRadius: 6,
    border: '1px solid var(--border, #e5e7eb)',
    background: 'var(--panel, #fff)',
    boxShadow: '0 6px 18px rgba(0,0,0,0.18)',
  },
  ignoreMenuItem: {
    padding: '6px 8px',
    border: 0,
    borderRadius: 4,
    background: 'transparent',
    color: 'inherit',
    font: 'inherit',
    fontSize: '0.9231rem',
    textAlign: 'left',
    cursor: 'pointer',
    whiteSpace: 'nowrap',
  },
};

interface FileRowProps {
  change: FileChange;
  staged: boolean;
  selected: boolean;
  onToggle(): void;
  onSelect(): void;
  onAction(): void;
  onDiscard(): void;
  onResolve(): void;
  onUseOurs(): void;
  onUseTheirs(): void;
  onFileHistory?(): void;
  onBlame?(): void;
  /** GIT-97: set for untracked rows that offer the "Ignore…" menu. */
  ignoreChoices?: GitignoreRuleChoice[];
  ignoreMenuOpen: boolean;
  ignoreMenuAnchor: IgnoreMenuAnchor | null;
  /** Ref on the trigger + menu wrapper, used for outside-click dismissal. */
  menuWrapRef: RefObject<HTMLSpanElement>;
  onToggleIgnoreMenu(anchor: IgnoreMenuAnchor): void;
  onOpenIgnoreMenu(anchor: IgnoreMenuAnchor): void;
  onIgnore(pattern: string): void;
}

function FileRow({
  change,
  staged,
  selected,
  onToggle,
  onSelect,
  onAction,
  onDiscard,
  onResolve,
  onUseOurs,
  onUseTheirs,
  onFileHistory,
  onBlame,
  ignoreChoices,
  ignoreMenuOpen,
  ignoreMenuAnchor,
  menuWrapRef,
  onToggleIgnoreMenu,
  onOpenIgnoreMenu,
  onIgnore,
}: FileRowProps) {
  const actionLabel = staged ? 'Unstage' : 'Stage';
  // `--untracked-files=normal` reports a whole untracked directory as `dir/`.
  const isFolder = change.path.endsWith('/');
  const isUntracked = change.status === 'untracked' || isFolder;
  const canIgnore = !staged && isUntracked && !!ignoreChoices;
  const discardLabel = `${isUntracked ? 'Delete' : 'Discard'} ${change.path}`;
  // An untracked file has never been committed, so its history is always empty.
  const canHistory = !isUntracked && !!onFileHistory;
  return (
    <div
      style={styles.row}
      className="staging-row"
      onContextMenu={
        canIgnore
          ? (event) => {
              event.preventDefault();
              // A right-click always opens (and repositions) the menu; it must
              // never toggle an already-open menu closed.
              onOpenIgnoreMenu({ x: event.clientX, y: event.clientY, align: 'left' });
            }
          : undefined
      }
    >
      <input
        type="checkbox"
        style={styles.checkbox}
        checked={selected}
        onChange={onToggle}
        aria-label={`Select ${change.path} for batch action`}
      />
      {isFolder ? (
        <span style={styles.folderBadge} title="Untracked directory" aria-label="Untracked directory">
          DIR
        </span>
      ) : (
        <span
          style={{ ...styles.badge, background: colorFor(change.status) }}
          title={change.status}
          aria-label={`Status: ${change.status}`}
        >
          {badgeFor(change.status)}
        </span>
      )}
      <button type="button" style={styles.fileButton} onClick={onSelect} title={change.path}>
        {isFolder && (
          <span style={styles.folderIcon} aria-hidden="true">
            📁
          </span>
        )}
        {change.oldPath ? (
          <>
            <span style={styles.oldPath}>{change.oldPath}</span>
            <span style={styles.arrow} aria-hidden="true">
              →
            </span>
            <span style={styles.newPath}>{change.path}</span>
          </>
        ) : (
          <span style={styles.newPath}>{change.path}</span>
        )}
      </button>
      {!staged && (
        <span className="row-actions">
          <button
            type="button"
            className="row-action row-action--danger"
            onClick={onDiscard}
            aria-label={discardLabel}
            title={`${isUntracked ? 'Delete untracked' : 'Discard unstaged changes'}: ${change.path}`}
          >
            {isUntracked ? '×' : '↶'}
          </button>
        </span>
      )}
      {canIgnore && (
        <span
          className="row-actions ignore-actions"
          ref={ignoreMenuOpen ? menuWrapRef : undefined}
        >
          <button
            type="button"
            className="row-action ignore-action"
            aria-label={`Ignore options for ${change.path}`}
            aria-haspopup="menu"
            aria-expanded={ignoreMenuOpen}
            title="Add to .gitignore"
            onClick={(event) => {
              const rect = event?.currentTarget?.getBoundingClientRect?.();
              onToggleIgnoreMenu(
                rect
                  ? { x: rect.right, y: rect.bottom + 4, align: 'right' }
                  : { x: 0, y: 0, align: 'right' },
              );
            }}
          >
            ⋯
          </button>
          {ignoreMenuOpen && (
            <div
              role="menu"
              className="ignore-menu"
              style={{
                ...styles.ignoreMenu,
                ...ignoreMenuPosition(
                  ignoreMenuAnchor ?? { x: 0, y: 0, align: 'right' },
                  ignoreChoices?.length ?? 0,
                ),
              }}
              aria-label={`Ignore options for ${change.path}`}
            >
              {ignoreChoices?.map((choice) => (
                <button
                  key={choice.kind}
                  type="button"
                  role="menuitem"
                  className="ignore-menu__item"
                  style={styles.ignoreMenuItem}
                  onClick={() => onIgnore(choice.pattern)}
                >
                  {choice.label}
                </button>
              ))}
            </div>
          )}
        </span>
      )}
      {!staged && change.status === 'conflict' && (
        <span className="row-actions conflict-actions">
          <button
            type="button"
            style={styles.conflictAction}
            onClick={onResolve}
            aria-label={`Resolve conflict in ${change.path}`}
            title="Open the three-way conflict resolver"
          >
            Resolve
          </button>
          <button
            type="button"
            style={styles.conflictAction}
            onClick={onUseOurs}
            aria-label={`Use ours for ${change.path}`}
            title="Keep the version from the current branch and stage it"
          >
            Use Ours
          </button>
          <button
            type="button"
            style={styles.conflictAction}
            onClick={onUseTheirs}
            aria-label={`Use theirs for ${change.path}`}
            title="Keep the incoming version and stage it"
          >
            Use Theirs
          </button>
        </span>
      )}
      {canHistory && (
        <button
          type="button"
          style={styles.miniButton}
          className="row-action--history"
          onClick={onFileHistory}
          aria-label={`File history for ${change.path}`}
          title={`Show the commit history of ${change.path}`}
        >
          History
        </button>
      )}
      {onBlame && !isUntracked && (
        <button
          type="button"
          className="blame-action"
          onClick={onBlame}
          aria-label={`Blame ${change.path}`}
          title={`Blame ${change.path} at HEAD`}
        >
          Blame
        </button>
      )}
      <button type="button" style={styles.miniButton} onClick={onAction} aria-label={`${actionLabel} ${change.path}`}>
        {actionLabel}
      </button>
    </div>
  );
}

interface FileSectionProps {
  title: string;
  files: FileChange[];
  staged: boolean;
  selectedKeys: Set<string>;
  emptyHint: string;
  onToggle(key: string): void;
  onSelectFile(path: string, staged: boolean, oldPath: string | null): void;
  onAction(paths: string[]): void;
  onDiscard(paths: string[]): void;
  onDiscardAll(): void;
  onAll(): void;
  onResolve(path: string): void;
  onUseOurs(path: string): void;
  onUseTheirs(path: string): void;
  onFileHistory?(path: string): void;
  onBlame?(path: string): void;
  ignoreMenuPath: string | null;
  ignoreMenuAnchor: IgnoreMenuAnchor | null;
  menuWrapRef: RefObject<HTMLSpanElement>;
  onToggleIgnoreMenu(path: string, anchor: IgnoreMenuAnchor): void;
  onOpenIgnoreMenu(path: string, anchor: IgnoreMenuAnchor): void;
  onIgnore(pattern: string): void;
}

function FileSection({
  title,
  files,
  staged,
  selectedKeys,
  emptyHint,
  onToggle,
  onSelectFile,
  onAction,
  onDiscard,
  onDiscardAll,
  onAll,
  onResolve,
  onUseOurs,
  onUseTheirs,
  onFileHistory,
  onBlame,
  ignoreMenuPath,
  ignoreMenuAnchor,
  menuWrapRef,
  onToggleIgnoreMenu,
  onOpenIgnoreMenu,
  onIgnore,
}: FileSectionProps) {
  const prefix = staged ? 's:' : 'u:';
  const sectionPaths = new Set(files.map((file) => file.path));
  const selectedPaths = Array.from(selectedKeys)
    .filter((key) => key.startsWith(prefix))
    .map((key) => key.slice(prefix.length))
    // Never show or submit a path that is no longer in this section.
    .filter((path) => sectionPaths.has(path));
  const allLabel = staged ? 'Unstage All' : 'Stage All';
  const batchLabel = staged ? 'Unstage selected' : 'Stage selected';

  return (
    <section style={styles.section} aria-label={title}>
      <div style={styles.sectionHead}>
        <span style={styles.sectionTitle}>{title}</span>
        <span style={styles.count}>{files.length}</span>
        {!staged && selectedPaths.length > 0 && (
          <button
            type="button"
            style={styles.dangerButton}
            onClick={() => onDiscard(selectedPaths)}
          >
            Discard selected ({selectedPaths.length})
          </button>
        )}
        {selectedPaths.length > 0 && (
          <button type="button" style={styles.miniButton} onClick={() => onAction(selectedPaths)}>
            {batchLabel} ({selectedPaths.length})
          </button>
        )}
        {!staged && files.length > 0 && (
          <button type="button" style={styles.dangerButton} onClick={onDiscardAll}>
            Discard all
          </button>
        )}
        <button type="button" style={styles.miniButton} onClick={onAll}>
          {allLabel}
        </button>
      </div>
      {files.length === 0 ? (
        <div style={styles.empty}>{emptyHint}</div>
      ) : (
        <div style={styles.list}>
          {files.map((change) => {
            const key = selectionKey(staged, change.path);
            // Only unstaged/untracked rows can be ignored. The unstaged section
            // mixes tracked edits and untracked entries; a staged row is never
            // eligible because its file is already in the index.
            const ignoreChoices =
              !staged && (change.status === 'untracked' || change.path.endsWith('/'))
                ? gitignoreRuleChoices(change.path)
                : undefined;
            return (
              <FileRow
                key={`${staged ? 'staged' : 'unstaged'}:${change.path}`}
                change={change}
                staged={staged}
                selected={selectedKeys.has(key)}
                onToggle={() => onToggle(key)}
                onSelect={() => onSelectFile(change.path, staged, change.oldPath ?? null)}
                onAction={() => onAction([change.path])}
                onDiscard={() => onDiscard([change.path])}
                onResolve={() => onResolve(change.path)}
                onUseOurs={() => onUseOurs(change.path)}
                onUseTheirs={() => onUseTheirs(change.path)}
                onFileHistory={onFileHistory ? () => onFileHistory(change.path) : undefined}
                onBlame={onBlame ? () => onBlame(change.path) : undefined}
                ignoreChoices={ignoreChoices}
                ignoreMenuOpen={!staged && ignoreMenuPath === change.path}
                ignoreMenuAnchor={ignoreMenuAnchor}
                menuWrapRef={menuWrapRef}
                onToggleIgnoreMenu={(anchor) => onToggleIgnoreMenu(change.path, anchor)}
                onOpenIgnoreMenu={(anchor) => onOpenIgnoreMenu(change.path, anchor)}
                onIgnore={onIgnore}
              />
            );
          })}
        </div>
      )}
    </section>
  );
}

export function StagingPanel({
  snapshot,
  onStage,
  onUnstage,
  onDiscard,
  onDiscardAll,
  onStageAll,
  onUnstageAll,
  onStash,
  onSelectFile,
  onResolve,
  onUseOurs,
  onUseTheirs,
  onFileHistory,
  onBlame,
  onRefresh,
  onNotice,
  onIgnoreError,
}: StagingPanelProps) {
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [ignoreMenu, setIgnoreMenu] = useState<{
    path: string;
    anchor: IgnoreMenuAnchor;
  } | null>(null);
  const menuWrapRef = useRef<HTMLSpanElement>(null);
  const ignoringRef = useRef(false);

  const toggleIgnoreMenu = (path: string, anchor: IgnoreMenuAnchor) => {
    setIgnoreMenu((current) => (current?.path === path ? null : { path, anchor }));
  };

  // Right-click opens/repositions even if the menu was already open; only the
  // caret button toggles it closed.
  const openIgnoreMenu = (path: string, anchor: IgnoreMenuAnchor) => {
    setIgnoreMenu({ path, anchor });
  };

  // The menu is position:fixed so the section's overflow cannot clip it, which
  // means it needs the usual outside-click / Escape dismissal. The ref covers
  // both the caret trigger and the menu items, so neither is lost mid-click.
  useEffect(() => {
    if (!ignoreMenu || typeof document === 'undefined') return;
    const onPointerDown = (event: PointerEvent) => {
      if (!menuWrapRef.current?.contains(event.target as Node)) setIgnoreMenu(null);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setIgnoreMenu(null);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [ignoreMenu]);

  // A new repository (or a refresh that changes its path) invalidates the row
  // the menu belonged to.
  useEffect(() => {
    setIgnoreMenu(null);
  }, [snapshot.path]);

  // GIT-97: the panel invokes addToGitignore itself with the repo path, then
  // asks App to refresh the snapshot and show the subtle success toast.
  const handleIgnore = async (pattern: string) => {
    if (ignoringRef.current) return; // guard against double-clicks
    ignoringRef.current = true;
    setIgnoreMenu(null);
    try {
      const result = await addToGitignore(snapshot.path, pattern);
      onNotice(
        result.alreadyPresent
          ? `"${result.pattern}" is already in .gitignore`
          : `Added "${result.pattern}" to .gitignore`,
      );
      onRefresh();
    } catch (error) {
      if (!onIgnoreError) return;
      if (typeof error === 'string' && error.trim()) {
        onIgnoreError(error);
        return;
      }
      const err = error as { message?: string; details?: string } | null;
      onIgnoreError(err?.message ?? 'Could not update .gitignore.', err?.details);
    } finally {
      ignoringRef.current = false;
    }
  };

  const toggleKey = (key: string) => {
    setSelectedKeys((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  // Keys that still point at a file in the current snapshot. Pruning them
  // prevents ghost batch buttons on empty sections and stops stale paths from
  // being submitted after a refresh moves or removes files.
  const validKeys = useMemo(() => {
    const keys = new Set<string>();
    const status = snapshot.status;
    for (const file of status?.staged ?? []) keys.add(selectionKey(true, file.path));
    for (const file of status?.unstaged ?? []) keys.add(selectionKey(false, file.path));
    for (const file of status?.untracked ?? []) keys.add(selectionKey(false, file.path));
    return keys;
  }, [snapshot]);

  const activeKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const key of selectedKeys) if (validKeys.has(key)) keys.add(key);
    return keys;
  }, [selectedKeys, validKeys]);

  useEffect(() => {
    // A refresh reloads status asynchronously; while it is null there is no
    // file list to validate against. Keep the checked keys so a background
    // poll cannot silently discard the user's batch selection, and prune only
    // once a real status has arrived.
    if (snapshot.status === null) return;
    setSelectedKeys((previous) => (previous.size === activeKeys.size ? previous : activeKeys));
  }, [activeKeys, snapshot.status]);

  const clearSide = (staged: boolean) => {
    const prefix = staged ? 's:' : 'u:';
    setSelectedKeys((previous) => {
      const next = new Set<string>();
      for (const key of previous) if (!key.startsWith(prefix)) next.add(key);
      return next;
    });
  };

  // Only clear the side that was acted upon: a partially staged file can be
  // selected in both sections, and the other side's choice must survive.
  const clearPaths = (paths: string[], staged: boolean) => {
    if (paths.length === 0) return;
    setSelectedKeys((previous) => {
      const next = new Set(previous);
      for (const path of paths) next.delete(selectionKey(staged, path));
      return next;
    });
  };

  const handleStage = (paths: string[]) => {
    onStage(paths);
    clearPaths(paths, false);
  };

  const handleUnstage = (paths: string[]) => {
    onUnstage(paths);
    clearPaths(paths, true);
  };

  const handleStageAll = () => {
    onStageAll();
    clearSide(false);
  };

  const handleUnstageAll = () => {
    onUnstageAll();
    clearSide(true);
  };

  const status = snapshot.status;
  const staged = status?.staged ?? [];
  const unstaged = [...(status?.unstaged ?? []), ...(status?.untracked ?? [])];
  // `git stash push` needs an initial commit, so do not offer it on an unborn HEAD.
  const canStash = !!status && !snapshot.head.unborn && staged.length + unstaged.length > 0;

  return (
    <div style={styles.root}>
      <div style={styles.header}>
        <h2 style={styles.title}>Staging</h2>
        <span style={styles.count}>
          {status === null
            ? 'Loading…'
            : `${staged.length} staged · ${unstaged.length} unstaged`}
        </span>
        <button
          type="button"
          className="btn btn--ghost btn--small"
          disabled={!canStash}
          onClick={onStash}
          title="Save tracked and (optionally) untracked changes to a new stash"
        >
          Stash…
        </button>
      </div>
      {status?.hasConflicts && (
        <div
          style={{
            border: '1px solid rgba(248,81,73,0.5)',
            background: 'var(--red-soft, rgba(248,81,73,0.13))',
            color: 'var(--red, #ff9b95)',
            borderRadius: 8,
            padding: '8px 10px',
            fontSize: '0.9231rem',
          }}
          role="status"
        >
          This repository has merge conflicts. Resolve them before committing.
        </div>
      )}
      {status === null ? (
        // Never claim the tree is clean while the async status is in flight.
        <div style={styles.loading} role="status" aria-live="polite">
          <span className="git-diff-skeleton-block" aria-hidden="true">
            ◌
          </span>
          Loading working-tree status…
        </div>
      ) : (
        <>
          <FileSection
            title="Staged Changes"
            files={staged}
            staged
            selectedKeys={activeKeys}
            emptyHint="Nothing staged yet. Select files below to include them in your next commit."
            onToggle={toggleKey}
            onSelectFile={onSelectFile}
            onAction={handleUnstage}
            onDiscard={onDiscard}
            onDiscardAll={onDiscardAll}
            onAll={handleUnstageAll}
            onResolve={onResolve}
            onUseOurs={onUseOurs}
            onUseTheirs={onUseTheirs}
            onFileHistory={onFileHistory}
            onBlame={onBlame}
            ignoreMenuPath={ignoreMenu?.path ?? null}
            ignoreMenuAnchor={ignoreMenu?.anchor ?? null}
            menuWrapRef={menuWrapRef}
            onToggleIgnoreMenu={toggleIgnoreMenu}
            onOpenIgnoreMenu={openIgnoreMenu}
            onIgnore={handleIgnore}
          />
          <FileSection
            title="Unstaged / Untracked Changes"
            files={unstaged}
            staged={false}
            selectedKeys={activeKeys}
            emptyHint="Working tree is clean — no unstaged or untracked changes."
            onToggle={toggleKey}
            onSelectFile={onSelectFile}
            onAction={handleStage}
            onDiscard={onDiscard}
            onDiscardAll={onDiscardAll}
            onAll={handleStageAll}
            onResolve={onResolve}
            onUseOurs={onUseOurs}
            onUseTheirs={onUseTheirs}
            onFileHistory={onFileHistory}
            onBlame={onBlame}
            ignoreMenuPath={ignoreMenu?.path ?? null}
            ignoreMenuAnchor={ignoreMenu?.anchor ?? null}
            menuWrapRef={menuWrapRef}
            onToggleIgnoreMenu={toggleIgnoreMenu}
            onOpenIgnoreMenu={openIgnoreMenu}
            onIgnore={handleIgnore}
          />
        </>
      )}
    </div>
  );
}

export default StagingPanel;
