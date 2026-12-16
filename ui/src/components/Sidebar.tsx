import { useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { RepoSnapshot, StashEntry, SubmoduleInfo, SubmoduleStatus, WorktreeInfo } from '../types';
import { copyTextToClipboard } from '../clipboard';
import { localBranchCopyName, remoteBranchCopyName } from './branchCopy';
import {
  buildLocalBranchTree,
  buildRemoteBranchTree,
  collectActiveAncestors,
  flattenTree,
} from './branchTree';
import {
  defaultWorktreesExpanded,
  filterWorktrees,
  isWorktreeOpen,
  worktreeTooltip,
} from './worktrees';
import {
  defaultStashesExpanded,
  filterStashes,
  stashMessage,
  stashTooltip,
} from './stashes';
import {
  canOpenSubmodule,
  filterSubmodules,
  submoduleLabel,
  submoduleStatusClass,
  submoduleStatusLabel,
  submoduleTooltip,
} from './submodules';

export interface SidebarProps {
  snapshot: RepoSnapshot;
  selectedHash: string | null;
  onSelect(hash: string): void;
  /** GIT-92: a tag row click jumps to its target and inspects that tag. */
  onSelectTag(name: string, hash: string): void;
  /** GIT-92: ask App to confirm deletion of one local tag. */
  onDeleteTag(name: string): void;
  onCheckout(name: string): void;
  /** `startPoint` is the clicked ref's hash/name; omitted for the Cmd/Ctrl+B shortcut. */
  onNewBranch(startPoint?: string | null): void;
  onDelete(name: string): void;
  /** GIT-76: integrate a branch into the checked-out one. */
  onMerge(name: string): void;
  onRebase(onto: string): void;
  onRename(name: string): void;
  /** GIT-75: compare a branch's tip against the current HEAD. */
  onCompareWithCurrent(target: string, label: string): void;
  /** Canonical paths of other open tabs (this tab is excluded). */
  openWorktreePaths: string[];
  onOpenWorktree(path: string): void;
  /** Worktree lifecycle actions (GIT-77). */
  onNewWorktree(): void;
  onPruneWorktrees(): void;
  onLockWorktree(path: string): void;
  onUnlockWorktree(path: string): void;
  onRemoveWorktree(path: string): void;
  /** GIT-95: submodule list fetched by the host; empty for normal repos. */
  submodules: SubmoduleInfo[];
  /** `null` means update every submodule (init + recursive). */
  onUpdateSubmodules(submodulePath: string | null): void;
  /** Disable row and header actions while an update is in flight. */
  submoduleBusy?: boolean;
  /** GIT-90: remote manager and local-branch upstream tracking. */
  onManageRemotes(): void;
  onSetUpstream(branch: string): void;
  onUnsetUpstream(branch: string): void;
  /** GIT-72: stash apply/pop are immediate; drop is confirmed in App. */
  onStashApply(reference: string): void;
  onStashPop(reference: string): void;
  onStashDrop(reference: string): void;
  /** Disable stash row actions while a mutation is in flight. */
  stashBusy?: boolean;
  /** GIT-100: clipboard feedback for copy-branch-name actions. */
  onToast?(kind: 'info' | 'error', message: string): void;
  /** GIT-89: tag row actions open a confirmed dialog in App; the remote picker
   * defaults to origin, so Sidebar only reports which tag was chosen. */
  onPushTag?(tagName: string): void;
  onDeleteRemoteTag?(tagName: string): void;
  /** Disable tag row actions while a remote tag mutation is in flight. */
  tagBusy?: boolean;
}

interface MenuState {
  x: number;
  y: number;
  label: string;
  kind: 'ref' | 'worktree' | 'stash';
  checkoutName: string | null;
  deleteName: string | null;
  /** GIT-92: set for tag rows, which get tag-specific inspect/delete actions. */
  tagName: string | null;
  startPoint: string;
  /** GIT-76: set only when the ref can be merged / rebased / renamed here. */
  mergeName: string | null;
  rebaseName: string | null;
  renameName: string | null;
  openPath: string | null;
  openLabel: string;
  inspectHash: string | null;
  /** Worktree row state that decides which lifecycle actions apply. */
  wtPath: string | null;
  wtLocked: boolean;
  wtPrunable: boolean;
  wtCurrent: boolean;
  /** The main worktree cannot be locked or removed. */
  wtMain: boolean;
  /** GIT-75: branch tip to compare against HEAD, with its display label. */
  compareHash: string | null;
  compareLabel: string;
  /** GIT-100: full branch name to copy; set only for local/remote branch rows. */
  copyBranchName: string | null;
  /** GIT-90: local branch whose upstream may be set / cleared. */
  setUpstreamBranch: string | null;
  unsetUpstreamBranch: string | null;
  stashReference: string | null;
}

interface MenuActions {
  mergeName: string | null;
  rebaseName: string | null;
  renameName: string | null;
  /** GIT-100: null for tags (and any non-branch ref). */
  copyBranchName: string | null;
}

// The menu is position:fixed and sized by its content (title + up to six
// items). Estimate its footprint so a right-click near an edge cannot push it
// off-screen and clip the actions.
const MENU_WIDTH = 240;
const MENU_HEIGHT = 340;

function clampMenuPosition(x: number, y: number): { left: number; top: number } {
  if (typeof window === 'undefined') return { left: x, top: y };
  return {
    left: Math.max(0, Math.min(x, window.innerWidth - MENU_WIDTH)),
    top: Math.max(0, Math.min(y, window.innerHeight - MENU_HEIGHT)),
  };
}

function matches(filter: string, ...values: (string | null | undefined)[]): boolean {
  const needle = filter.trim().toLowerCase();
  if (!needle) return true;
  return values.some((value) => !!value && value.toLowerCase().includes(needle));
}

/** Rows mounted per expanded section, and the point where sections auto-close. */
const REF_WINDOW = 100;
const AUTO_COLLAPSE_ABOVE = 100;

type SectionKey = 'remotes' | 'local' | 'remote' | 'tags' | 'stashes' | 'worktrees' | 'submodules';
type SectionState = Record<SectionKey, boolean>;
type SectionLimits = Record<SectionKey, number>;

const initialLimits = (): SectionLimits => ({
  remotes: REF_WINDOW,
  local: REF_WINDOW,
  remote: REF_WINDOW,
  tags: REF_WINDOW,
  stashes: REF_WINDOW,
  worktrees: REF_WINDOW,
  submodules: REF_WINDOW,
});

function initialSections(snapshot: RepoSnapshot): SectionState {
  return {
    remotes: true,
    local: true,
    remote: (snapshot.remoteBranches?.length ?? 0) <= AUTO_COLLAPSE_ABOVE,
    tags: (snapshot.tags?.length ?? 0) <= AUTO_COLLAPSE_ABOVE,
    // Stashes are the point of the section: show a useful, bounded list.
    stashes: defaultStashesExpanded(snapshot.stashes?.length ?? 0, AUTO_COLLAPSE_ABOVE),
    // Linked worktrees are the point of the section: show them immediately,
    // but keep single-worktree (and very large) lists uncluttered.
    worktrees: defaultWorktreesExpanded(
      snapshot.worktrees?.length ?? 0,
      AUTO_COLLAPSE_ABOVE,
    ),
    // The section is hidden entirely for repositories without submodules, so
    // it can start open for the few repositories that do declare them.
    submodules: true,
  };
}

interface SectionProps {
  title: string;
  count: number;
  total: number;
  open: boolean;
  onToggle(): void;
  /** Small header buttons (e.g. new/prune worktree) outside the toggle. */
  actions?: ReactNode;
  children: ReactNode;
}

function Section({ title, count, total, open, onToggle, actions, children }: SectionProps) {
  // With a filter active, show "matched / total" so the header still reports
  // how many refs this repository actually has.
  const label = total !== count ? `${count}/${total}` : String(count);
  return (
    <section className={`sidebar-section${open ? '' : ' sidebar-section--closed'}`}>
      <div className="section-header">
        <button className="section-toggle" type="button" onClick={onToggle}>
          <span className="section-chevron" aria-hidden="true">{open ? '▾' : '▸'}</span>
          <span className="section-title">{title}</span>
          <span className="section-count">{label}</span>
        </button>
        {actions && <span className="section-actions">{actions}</span>}
      </div>
      {open && <div className="section-body">{children}</div>}
    </section>
  );
}

/** Bounded "show more" control for one expanded section. */
function ShowMore({ remaining, onClick }: { remaining: number; onClick(): void }) {
  const step = Math.min(REF_WINDOW, remaining);
  return (
    <button className="section-more" type="button" onClick={onClick}>
      Show {step.toLocaleString()} more ({remaining.toLocaleString()} remaining)
    </button>
  );
}

/** Indent nested folders/leaves by 14px per level on top of the base padding. */
const indentFor = (depth: number): number => 8 + depth * 14;

interface RefFolderProps {
  name: string;
  fullPath: string;
  count: number;
  hasActiveDescendant: boolean;
  isOpen: boolean;
  depth: number;
  onToggle(): void;
}

function RefFolder({
  name,
  fullPath,
  count,
  hasActiveDescendant,
  isOpen,
  depth,
  onToggle,
}: RefFolderProps) {
  return (
    <button
      type="button"
      className="ref-folder"
      aria-expanded={isOpen}
      title={fullPath}
      style={{ paddingLeft: indentFor(depth) }}
      onClick={onToggle}
    >
      <span className="ref-folder-chevron" aria-hidden="true">{isOpen ? '▾' : '▸'}</span>
      <span className="ref-folder-name">{name}</span>
      {!isOpen && hasActiveDescendant && (
        <span className="ref-folder-active" title="Checked-out branch inside">✓</span>
      )}
      <span className="ref-folder-count">{count}</span>
    </button>
  );
}

/** Small trash glyph for the tag row's hover delete action (GIT-92). */
function TrashIcon(): ReactNode {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true" focusable="false">
      <path
        d="M3.5 4.5h9M6 2.5h4M5 4.5l.5 8h5l.5-8M7 7v3M9 7v3"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.3"
        strokeLinecap="round"
      />
    </svg>
  );
}

interface RefRowProps {
  /** Short name shown in the row (leaf segment for grouped branches). */
  label: string;
  icon: string;
  /** Full ref name used for the tooltip; defaults to `label`. */
  title?: string;
  depth?: number;
  active?: boolean;
  selected?: boolean;
  badges?: ReactNode;
  hash: string | null;
  canCheckout: boolean;
  canDelete: boolean;
  /** GIT-92: tags use a trash icon and a tag-specific tooltip. */
  deleteTitle?: string;
  deleteIcon?: ReactNode;
  onSelect(hash: string): void;
  onCheckout(): void;
  onNewBranch(startPoint: string): void;
  onDelete(): void;
  onMenu(x: number, y: number): void;
  /** GIT-100: supplied only for local/remote branch rows. */
  onCopy?(): void;
  /** GIT-89: supplied only for tag rows. */
  onTagPush?(): void;
  onTagDelete?(): void;
  tagBusy?: boolean;
}

function RefRow({
  label,
  icon,
  title,
  depth = 0,
  active = false,
  selected = false,
  badges,
  hash,
  canCheckout,
  canDelete,
  deleteTitle,
  deleteIcon,
  onSelect,
  onCheckout,
  onNewBranch,
  onDelete,
  onMenu,
  onCopy,
  onTagPush,
  onTagDelete,
  tagBusy = false,
}: RefRowProps) {
  const rowTitle = title ?? label;
  return (
    <div
      className={`ref-row${active ? ' ref-row--active' : ''}${selected ? ' ref-row--selected' : ''}${hash ? '' : ' ref-row--empty'}`}
      style={{ paddingLeft: indentFor(depth) }}
      onClick={() => hash && onSelect(hash)}
      onContextMenu={(event) => {
        event.preventDefault();
        // Keep the event from reaching the window-level listener that closes
        // an already-open menu, so right-clicking a second row switches it.
        event.stopPropagation();
        onMenu(event.clientX, event.clientY);
      }}
      title={hash ? `${rowTitle} — click to inspect ${hash.slice(0, 8)}` : rowTitle}
    >
      <span className="ref-icon" aria-hidden="true">{icon}</span>
      <span className="ref-name">{label}</span>
      {active && <span className="ref-check" title="Checked out">✓</span>}
      {badges}
      <span className="row-actions">
        {canCheckout && (
          <button
            className="row-action"
            type="button"
            title="Checkout"
            onClick={(event) => {
              event.stopPropagation();
              onCheckout();
            }}
          >
            ⤴
          </button>
        )}
        {onCopy && (
          <button
            className="row-action"
            type="button"
            title="Copy branch name"
            aria-label={`Copy branch name ${rowTitle}`}
            onClick={(event) => {
              event.stopPropagation();
              onCopy();
            }}
          >
            <svg
              viewBox="0 0 16 16"
              width="13"
              height="13"
              aria-hidden="true"
              focusable="false"
            >
              <rect
                x="5.5"
                y="5.5"
                width="9"
                height="9"
                rx="1.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.3"
              />
              <path
                d="M10.5 5.5V3.2c0-.66-.54-1.2-1.2-1.2H3.2C2.54 2 2 2.54 2 3.2v6.1c0 .66.54 1.2 1.2 1.2h2.3"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.3"
                strokeLinecap="round"
              />
            </svg>
          </button>
        )}
        {onTagPush && (
          <button
            className="row-action"
            type="button"
            title="Push tag to remote…"
            aria-label={`Push tag ${rowTitle} to remote`}
            disabled={tagBusy}
            onClick={(event) => {
              event.stopPropagation();
              onTagPush();
            }}
          >
            ↑
          </button>
        )}
        {onTagDelete && (
          <button
            className="row-action row-action--danger"
            type="button"
            title="Delete remote tag…"
            aria-label={`Delete remote tag ${rowTitle}`}
            disabled={tagBusy}
            onClick={(event) => {
              event.stopPropagation();
              onTagDelete();
            }}
          >
            ⌫
          </button>
        )}
        <button
          className="row-action"
          type="button"
          title="New branch from here"
          onClick={(event) => {
            event.stopPropagation();
            onNewBranch(hash ?? label);
          }}
        >
          ＋
        </button>
        {canDelete && (
          <button
            className="row-action row-action--danger"
            type="button"
            title={deleteTitle ?? 'Delete'}
            aria-label={deleteTitle ? `${deleteTitle} ${rowTitle}` : undefined}
            onClick={(event) => {
              event.stopPropagation();
              onDelete();
            }}
          >
            {deleteIcon ?? '×'}
          </button>
        )}
      </span>
    </div>
  );
}

interface WorktreeRowProps {
  worktree: WorktreeInfo;
  /** Already open in another tab: the row action becomes "Switch to tab". */
  isOpen: boolean;
  selected: boolean;
  onSelect(hash: string): void;
  onOpen(path: string): void;
  onMenu(x: number, y: number): void;
}

function WorktreeRow({ worktree, isOpen, selected, onSelect, onOpen, onMenu }: WorktreeRowProps) {
  const disabled = worktree.isBare || worktree.isPrunable;
  const canOpen = !disabled && !worktree.isCurrent;

  return (
    <div
      className={`ref-row${worktree.isCurrent ? ' ref-row--active' : ''}${selected ? ' ref-row--selected' : ''}${disabled ? ' ref-row--empty ref-row--disabled' : ''}`}
      title={worktreeTooltip(worktree)}
      onClick={() => {
        if (disabled) return;
        if (worktree.isCurrent) {
          if (worktree.headHash) onSelect(worktree.headHash);
        } else {
          onOpen(worktree.path);
        }
      }}
      onContextMenu={(event) => {
        // Bare entries have no lifecycle; prunable and current entries still
        // get a menu so they can be pruned / locked respectively.
        if (worktree.isBare) return;
        event.preventDefault();
        event.stopPropagation();
        onMenu(event.clientX, event.clientY);
      }}
    >
      <span className="ref-icon" aria-hidden="true">⌂</span>
      <span className="ref-name">{worktree.name}</span>
      {worktree.branch && (
        <span className="ref-badge ref-badge--branch" title="Checked-out branch">
          {worktree.branch}
        </span>
      )}
      {worktree.isDetached && !worktree.isBare && (
        <span className="ref-badge" title="Detached HEAD">detached</span>
      )}
      {worktree.isCurrent && <span className="ref-check" title="Current worktree">✓</span>}
      {isOpen && !worktree.isCurrent && (
        <span className="ref-badge ref-badge--open" title="Open in another tab">open</span>
      )}
      {worktree.isLocked && (
        <span className="ref-badge ref-badge--locked" title="Locked worktree">locked</span>
      )}
      {worktree.isPrunable && (
        <span className="ref-badge ref-badge--missing" title="Worktree directory is missing">missing</span>
      )}
      {worktree.isBare && (
        <span className="ref-badge" title="Bare repository">bare</span>
      )}
      <span className="row-actions">
        {canOpen && (
          <button
            className="row-action"
            type="button"
            title={isOpen ? 'Switch to open tab' : 'Open in new tab'}
            onClick={(event) => {
              event.stopPropagation();
              onOpen(worktree.path);
            }}
          >
            ↗
          </button>
        )}
      </span>
    </div>
  );
}

interface SubmoduleRowProps {
  submodule: SubmoduleInfo;
  busy: boolean;
  onUpdate(): void;
  onOpen(path: string): void;
}

function SubmoduleRow({ submodule, busy, onUpdate, onOpen }: SubmoduleRowProps) {
  const status = (submodule.status ?? 'clean') as SubmoduleStatus;
  const canOpen = canOpenSubmodule(submodule);

  return (
    <div className="ref-row submodule-row" title={submoduleTooltip(submodule)}>
      <span className="ref-icon" aria-hidden="true">◧</span>
      <span className="ref-name">{submodule.path}</span>
      <span className="ref-badge ref-badge--oid" title="Pinned commit">
        {submoduleLabel(submodule)}
      </span>
      <span
        className={`ref-badge submodule-status submodule-status--${submoduleStatusClass(status)}`}
        title={`Submodule status: ${submoduleStatusLabel(status)}`}
      >
        {submoduleStatusLabel(status)}
      </span>
      <span className="row-actions">
        <button
          className="row-action"
          type="button"
          title={`Update ${submodule.path} (init & recursive)`}
          aria-label={`Update submodule ${submodule.path}`}
          disabled={busy}
          onClick={(event) => {
            event.stopPropagation();
            onUpdate();
          }}
        >
          ↻
        </button>
        <button
          className="row-action"
          type="button"
          title={canOpen ? 'Open in new tab' : 'Initialize the submodule first'}
          aria-label={`Open submodule ${submodule.path} in new tab`}
          disabled={busy || !canOpen}
          onClick={(event) => {
            event.stopPropagation();
            onOpen(submodule.absPath);
          }}
        >
          ↗
        </button>
      </span>
    </div>
  );
}

interface StashRowProps {
  stash: StashEntry;
  selected: boolean;
  busy?: boolean;
  onSelect(hash: string): void;
  onApply(): void;
  onPop(): void;
  onDrop(): void;
  onMenu(x: number, y: number): void;
}

function StashRow({ stash, selected, busy, onSelect, onApply, onPop, onDrop, onMenu }: StashRowProps) {
  return (
    <div
      className={`ref-row${selected ? ' ref-row--selected' : ''}`}
      title={stashTooltip(stash)}
      onClick={() => onSelect(stash.hash)}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onMenu(event.clientX, event.clientY);
      }}
    >
      <span className="ref-icon" aria-hidden="true">✦</span>
      <span className="ref-badge ref-badge--stash" title="Stash selector">{stash.reference}</span>
      <span className="ref-name">{stashMessage(stash)}</span>
      <span className="row-actions">
        <button
          className="row-action"
          type="button"
          title="Apply stash"
          aria-label={`Apply ${stash.reference}`}
          disabled={busy}
          onClick={(event) => {
            event.stopPropagation();
            onApply();
          }}
        >
          ⤴
        </button>
        <button
          className="row-action"
          type="button"
          title="Pop stash"
          aria-label={`Pop ${stash.reference}`}
          disabled={busy}
          onClick={(event) => {
            event.stopPropagation();
            onPop();
          }}
        >
          ↩
        </button>
        <button
          className="row-action row-action--danger"
          type="button"
          title="Drop stash…"
          aria-label={`Drop ${stash.reference}`}
          disabled={busy}
          onClick={(event) => {
            event.stopPropagation();
            onDrop();
          }}
        >
          ×
        </button>
      </span>
    </div>
  );
}

/** Folder keys whose active branch should be revealed on open / repo switch. */
function initialExpandedFolders(snapshot: RepoSnapshot): Set<string> {
  return new Set([
    ...collectActiveAncestors(buildLocalBranchTree(snapshot.branches ?? [])),
    ...collectActiveAncestors(buildRemoteBranchTree(snapshot.remoteBranches ?? [])),
  ]);
}

export function Sidebar({
  snapshot,
  selectedHash,
  onSelect,
  onSelectTag,
  onDeleteTag,
  onCheckout,
  onNewBranch,
  onDelete,
  onMerge,
  onRebase,
  onRename,
  onCompareWithCurrent,
  openWorktreePaths,
  onOpenWorktree,
  onNewWorktree,
  onPruneWorktrees,
  onLockWorktree,
  onUnlockWorktree,
  onRemoveWorktree,
  submodules,
  onUpdateSubmodules,
  submoduleBusy = false,
  onManageRemotes,
  onSetUpstream,
  onUnsetUpstream,
  onStashApply,
  onStashPop,
  onStashDrop,
  stashBusy = false,
  onToast,
  onPushTag,
  onDeleteRemoteTag,
  tagBusy = false,
}: SidebarProps) {
  const [filter, setFilter] = useState('');
  // Typing in the filter stays responsive even with thousands of refs: the
  // expensive filtering work is deferred to an idle render.
  const deferredFilter = useDeferredValue(filter);
  const [limits, setLimits] = useState<SectionLimits>(initialLimits);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const repoKey = snapshot.path || snapshot.root || '';
  const prevRepoRef = useRef(repoKey);

  const [sections, setSections] = useState<SectionState>(() => initialSections(snapshot));

  // Only the ancestors of the checked-out branch start open; everything else
  // is collapsed so large prefixed lists don't mount thousands of rows.
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(() =>
    initialExpandedFolders(snapshot),
  );

  // A different repository (or reopening this tab) gets fresh sections and
  // folder state, re-expanding the new repo's active branch ancestors.
  useEffect(() => {
    if (prevRepoRef.current === repoKey) return;
    prevRepoRef.current = repoKey;
    setSections(initialSections(snapshot));
    setLimits(initialLimits());
    setExpandedFolders(initialExpandedFolders(snapshot));
  }, [
    repoKey,
    snapshot.branches,
    snapshot.remoteBranches,
    snapshot.tags,
    snapshot.stashes,
    snapshot.worktrees,
    submodules,
  ]);

  useEffect(() => {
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

  const localBranches = useMemo(
    () => (snapshot.branches ?? []).filter((branch) => matches(deferredFilter, branch.name, branch.upstream)),
    [snapshot.branches, deferredFilter],
  );
  const remoteBranches = useMemo(
    () => (snapshot.remoteBranches ?? []).filter((branch) =>
      matches(deferredFilter, branch.name, branch.remote, branch.fullName),
    ),
    [snapshot.remoteBranches, deferredFilter],
  );
  // GIT-90: configured remote names are derivable from remote-tracking refs, so
  // the Remotes header needs no extra IPC round trip on every snapshot.
  const remoteNames = useMemo(
    () => [...new Set((snapshot.remoteBranches ?? []).map((branch) => branch.remote))].sort(),
    [snapshot.remoteBranches],
  );
  const filteredRemoteNames = useMemo(
    () => remoteNames.filter((name) => matches(deferredFilter, name)),
    [remoteNames, deferredFilter],
  );
  const tags = useMemo(
    () => (snapshot.tags ?? []).filter((tag) => matches(deferredFilter, tag.name)),
    [snapshot.tags, deferredFilter],
  );
  const stashes = useMemo(
    () => filterStashes(snapshot.stashes ?? [], deferredFilter),
    [snapshot.stashes, deferredFilter],
  );
  const worktrees = useMemo(
    () => filterWorktrees(snapshot.worktrees ?? [], deferredFilter),
    [snapshot.worktrees, deferredFilter],
  );
  const filteredSubmodules = useMemo(
    () => filterSubmodules(submodules, deferredFilter),
    [submodules, deferredFilter],
  );

  // Memoize tree construction on the (filtered) ref arrays.
  const localTree = useMemo(() => buildLocalBranchTree(localBranches), [localBranches]);
  const remoteTree = useMemo(() => buildRemoteBranchTree(remoteBranches), [remoteBranches]);

  const hasMatches =
    localBranches.length +
      remoteBranches.length +
      filteredRemoteNames.length +
      tags.length +
      stashes.length +
      worktrees.length +
      filteredSubmodules.length >
    0;
  // A filter should reveal matching refs even in sections that start collapsed
  // (big remote/tag lists). Derive the open state so the user's saved section
  // preferences are untouched and return when the filter is cleared.
  const hasFilter = deferredFilter.trim().length > 0;

  // Flatten only rows that are currently visible. Collapsed folders contribute
  // just their own row; while filtering, every folder with matches opens
  // temporarily via derived state (the saved map is never overwritten).
  const localRows = useMemo(
    () => flattenTree(localTree, expandedFolders, { expandAll: hasFilter }),
    [localTree, expandedFolders, hasFilter],
  );
  const remoteRows = useMemo(
    () => flattenTree(remoteTree, expandedFolders, { expandAll: hasFilter }),
    [remoteTree, expandedFolders, hasFilter],
  );

  const toggle = (key: keyof typeof sections) =>
    setSections((prev) => ({ ...prev, [key]: !prev[key] }));

  // Toggling one folder leaves every descendant's saved state untouched, so
  // collapsing and reopening a parent restores the child folders exactly.
  const toggleFolder = (key: string) =>
    setExpandedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  // GIT-100: one feedback path for both the row hover action and the context
  // menu. The helper handles the webview fallback; toast reports the outcome.
  const handleCopyBranchName = (name: string): void => {
    void copyTextToClipboard(name).then((copied) => {
      if (copied) onToast?.('info', `Copied "${name}" to clipboard`);
      else onToast?.('error', 'Could not copy branch name to clipboard');
    });
  };

  const openMenu = (
    event: { clientX: number; clientY: number },
    label: string,
    checkoutName: string | null,
    deleteName: string | null,
    startPoint: string,
    actions: MenuActions,
    compareHash: string | null = null,
    compareLabel: string = label,
    setUpstreamBranch: string | null = null,
    unsetUpstreamBranch: string | null = null,
    tagName: string | null = null,
  ) =>
    setMenu({
      x: event.clientX,
      y: event.clientY,
      label,
      kind: 'ref',
      checkoutName,
      deleteName,
      tagName,
      startPoint,
      ...actions,
      openPath: null,
      openLabel: '',
      inspectHash: null,
      wtPath: null,
      wtLocked: false,
      wtPrunable: false,
      wtCurrent: false,
      wtMain: false,
      compareHash,
      compareLabel,
      setUpstreamBranch,
      unsetUpstreamBranch,
      stashReference: null,
    });

  // Merging/rebasing needs a real checked-out branch and no other operation in
  // progress. Renaming a local branch is always available, including active.
  const canIntegrate =
    !snapshot.head.unborn && !snapshot.head.detached && !snapshot.operation;

  const openWorktreeMenu = (
    event: { clientX: number; clientY: number },
    worktree: WorktreeInfo,
    isOpen: boolean,
  ) => {
    // Open-in-tab only applies to a live, non-current worktree: a missing
    // (prunable) directory would produce a dangling tab and an error toast, and
    // the current worktree is already open in this tab.
    const openPath =
      !worktree.isCurrent && !worktree.isPrunable ? worktree.path : null;
    const hasAction =
      openPath !== null ||
      worktree.headHash !== null ||
      worktree.isPrunable ||
      (!worktree.isMain && !worktree.isPrunable);
    if (!hasAction) {
      setMenu(null);
      return;
    }
    setMenu({
      x: event.clientX,
      y: event.clientY,
      label: worktree.path,
      kind: 'worktree',
      checkoutName: null,
      deleteName: null,
      tagName: null,
      startPoint: '',
      mergeName: null,
      rebaseName: null,
      renameName: null,
      openPath,
      openLabel: isOpen ? 'Switch to tab' : 'Open in new tab',
      inspectHash: worktree.headHash,
      wtPath: worktree.path,
      wtLocked: worktree.isLocked,
      wtPrunable: worktree.isPrunable,
      wtCurrent: worktree.isCurrent,
      wtMain: worktree.isMain,
      compareHash: null,
      compareLabel: '',
      copyBranchName: null,
      setUpstreamBranch: null,
      unsetUpstreamBranch: null,
      stashReference: null,
    });
  };

  const openStashMenu = (
    event: { clientX: number; clientY: number },
    stash: StashEntry,
  ) =>
    setMenu({
      x: event.clientX,
      y: event.clientY,
      label: `${stash.reference} — ${stash.message}`,
      kind: 'stash',
      checkoutName: null,
      deleteName: null,
      tagName: null,
      startPoint: '',
      mergeName: null,
      rebaseName: null,
      renameName: null,
      openPath: null,
      openLabel: '',
      inspectHash: stash.hash,
      wtPath: null,
      wtLocked: false,
      wtPrunable: false,
      wtCurrent: false,
      wtMain: false,
      compareHash: null,
      compareLabel: '',
      copyBranchName: null,
      setUpstreamBranch: null,
      unsetUpstreamBranch: null,
      stashReference: stash.reference,
    });

  const menuPosition = menu ? clampMenuPosition(menu.x, menu.y) : null;
  const currentBranch = snapshot.head.branch ?? 'HEAD';

  return (
    <div className="sidebar">
      <div className="sidebar-heading">
        <span>References</span>
        <input
          className="filter-input"
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          placeholder="Filter refs…"
          aria-label="Filter references"
          spellCheck={false}
        />
      </div>

      <div className="sidebar-scroll">
        {/* The Worktrees section owns the "New worktree" action, so sections
            stay available even in an empty repository. Only an active filter
            with no hits replaces them with a message. */}
        {hasFilter && !hasMatches ? (
          <div className="sidebar-empty">No matching refs</div>
        ) : (
          <>
            <Section
              title="Local Branches"
              count={localBranches.length}
              total={snapshot.branches?.length ?? 0}
              open={sections.local}
              onToggle={() => toggle('local')}
            >
              {localRows.slice(0, limits.local).map(({ node, depth }) =>
                node.kind === 'folder' ? (
                  <RefFolder
                    key={node.key}
                    name={node.name}
                    fullPath={node.path}
                    count={node.count}
                    hasActiveDescendant={node.hasActiveDescendant}
                    isOpen={hasFilter || expandedFolders.has(node.key)}
                    depth={depth}
                    onToggle={() => toggleFolder(node.key)}
                  />
                ) : (
                  <RefRow
                    key={node.key}
                    label={node.name}
                    title={node.fullName}
                    depth={depth}
                    icon="⑂"
                    active={node.branch.isActive}
                    selected={node.branch.tipHash !== null && node.branch.tipHash === selectedHash}
                    badges={(
                      <>
                        {node.branch.ahead > 0 && <span className="ref-badge ahead">↑{node.branch.ahead}</span>}
                        {node.branch.behind > 0 && <span className="ref-badge behind">↓{node.branch.behind}</span>}
                      </>
                    )}
                    hash={node.branch.tipHash}
                    canCheckout={!node.branch.isActive}
                    canDelete={!node.branch.isActive}
                    onSelect={onSelect}
                    onCheckout={() => onCheckout(node.branch.name)}
                    onNewBranch={onNewBranch}
                    onDelete={() => onDelete(node.branch.name)}
                    onCopy={() => handleCopyBranchName(localBranchCopyName(node.branch))}
                    onMenu={(x, y) =>
                      openMenu(
                        { clientX: x, clientY: y },
                        node.branch.name,
                        node.branch.isActive ? null : node.branch.name,
                        node.branch.isActive ? null : node.branch.name,
                        node.branch.tipHash ?? node.branch.name,
                        {
                          mergeName:
                            canIntegrate && !node.branch.isActive ? node.branch.name : null,
                          rebaseName:
                            canIntegrate && !node.branch.isActive ? node.branch.name : null,
                          renameName: node.branch.name,
                          copyBranchName: localBranchCopyName(node.branch),
                        },
                        node.branch.isActive ? null : node.branch.tipHash,
                        node.branch.name,
                        node.branch.name,
                        node.branch.upstream ? node.branch.name : null,
                      )
                    }
                  />
                ),
              )}
              {localRows.length > limits.local && (
                <ShowMore
                  remaining={localRows.length - limits.local}
                  onClick={() => setLimits((prev) => ({ ...prev, local: prev.local + REF_WINDOW }))}
                />
              )}
            </Section>

            <Section
              title="Remotes"
              count={filteredRemoteNames.length}
              total={remoteNames.length}
              open={sections.remotes || (hasFilter && filteredRemoteNames.length > 0)}
              onToggle={() => toggle('remotes')}
              actions={
                <button
                  className="section-action"
                  type="button"
                  aria-label="Manage remotes"
                  title="Add, edit or remove remotes"
                  onClick={onManageRemotes}
                >
                  <span aria-hidden="true">⚙</span> Manage
                </button>
              }
            >
              {remoteNames.length === 0 && !hasFilter && (
                <div className="sidebar-empty">No remotes configured</div>
              )}
              {filteredRemoteNames
                .slice(0, limits.remotes)
                .map((name) => (
                  <button
                    className="ref-row remote-summary-row"
                    type="button"
                    key={name}
                    title={`Remote ${name} — open the manager to edit its URLs`}
                    onClick={onManageRemotes}
                  >
                    <span className="ref-icon" aria-hidden="true">⇄</span>
                    <span className="ref-name">{name}</span>
                  </button>
                ))}
            </Section>

            <Section
              title="Remote Branches"
              count={remoteBranches.length}
              total={snapshot.remoteBranches?.length ?? 0}
              open={sections.remote || (hasFilter && remoteBranches.length > 0)}
              onToggle={() => toggle('remote')}
            >
              {remoteRows.slice(0, limits.remote).map(({ node, depth }) =>
                node.kind === 'folder' ? (
                  <RefFolder
                    key={node.key}
                    name={node.name}
                    fullPath={node.path}
                    count={node.count}
                    hasActiveDescendant={node.hasActiveDescendant}
                    isOpen={hasFilter || expandedFolders.has(node.key)}
                    depth={depth}
                    onToggle={() => toggleFolder(node.key)}
                  />
                ) : (
                  <RefRow
                    key={node.key}
                    label={node.name}
                    title={node.fullName}
                    depth={depth}
                    icon="◎"
                    selected={node.branch.tipHash !== null && node.branch.tipHash === selectedHash}
                    hash={node.branch.tipHash}
                    canCheckout
                    canDelete={false}
                    onSelect={onSelect}
                    onCheckout={() => onCheckout(node.branch.fullName)}
                    onNewBranch={onNewBranch}
                    onDelete={() => undefined}
                    onCopy={() => handleCopyBranchName(remoteBranchCopyName(node.branch))}
                    onMenu={(x, y) =>
                      openMenu(
                        { clientX: x, clientY: y },
                        node.branch.fullName,
                        node.branch.fullName,
                        null,
                        node.branch.tipHash ?? node.branch.fullName,
                        {
                          mergeName: canIntegrate ? node.branch.fullName : null,
                          rebaseName: canIntegrate ? node.branch.fullName : null,
                          renameName: null,
                          copyBranchName: remoteBranchCopyName(node.branch),
                        },
                        node.branch.tipHash,
                        node.branch.fullName,
                      )
                    }
                  />
                ),
              )}
              {remoteRows.length > limits.remote && (
                <ShowMore
                  remaining={remoteRows.length - limits.remote}
                  onClick={() => setLimits((prev) => ({ ...prev, remote: prev.remote + REF_WINDOW }))}
                />
              )}
            </Section>

            <Section
              title="Tags"
              count={tags.length}
              total={snapshot.tags?.length ?? 0}
              open={sections.tags || (hasFilter && tags.length > 0)}
              onToggle={() => toggle('tags')}
            >
              {tags.slice(0, limits.tags).map((tag) => {
                const hash = tag.targetHash;
                return (
                  <RefRow
                    key={`tag-${tag.name}`}
                    label={tag.name}
                    icon="◆"
                    selected={hash !== null && hash === selectedHash}
                    badges={tag.annotated ? <span className="ref-badge">annotated</span> : undefined}
                    hash={hash}
                    canCheckout={false}
                    canDelete
                    deleteTitle="Delete tag"
                    deleteIcon={<TrashIcon />}
                    onSelect={(target) => {
                      onSelectTag(tag.name, target);
                    }}
                    onCheckout={() => undefined}
                    onNewBranch={onNewBranch}
                    onDelete={() => onDeleteTag(tag.name)}
                    onTagPush={onPushTag ? () => onPushTag(tag.name) : undefined}
                    onTagDelete={onDeleteRemoteTag ? () => onDeleteRemoteTag(tag.name) : undefined}
                    tagBusy={tagBusy}
                    onMenu={(x, y) =>
                      openMenu(
                        { clientX: x, clientY: y },
                        tag.name,
                        null,
                        null,
                        hash ?? tag.name,
                        {
                          mergeName: null,
                          rebaseName: null,
                          renameName: null,
                          copyBranchName: null,
                        },
                        null,
                        tag.name,
                        null,
                        null,
                        tag.name,
                      )
                    }
                  />
                );
              })}
              {tags.length > limits.tags && (
                <ShowMore
                  remaining={tags.length - limits.tags}
                  onClick={() => setLimits((prev) => ({ ...prev, tags: prev.tags + REF_WINDOW }))}
                />
              )}
            </Section>

            {(snapshot.stashes?.length ?? 0) > 0 && (
              <Section
                title="Stashes"
                count={stashes.length}
                total={snapshot.stashes?.length ?? 0}
                open={sections.stashes || (hasFilter && stashes.length > 0)}
                onToggle={() => toggle('stashes')}
              >
                {stashes.slice(0, limits.stashes).map((stash) => (
                  <StashRow
                    key={stash.reference}
                    stash={stash}
                    selected={stash.hash === selectedHash}
                    busy={stashBusy}
                    onSelect={onSelect}
                    onApply={() => onStashApply(stash.reference)}
                    onPop={() => onStashPop(stash.reference)}
                    onDrop={() => onStashDrop(stash.reference)}
                    onMenu={(x, y) => openStashMenu({ clientX: x, clientY: y }, stash)}
                  />
                ))}
                {stashes.length > limits.stashes && (
                  <ShowMore
                    remaining={stashes.length - limits.stashes}
                    onClick={() => setLimits((prev) => ({ ...prev, stashes: prev.stashes + REF_WINDOW }))}
                  />
                )}
              </Section>
            )}

            {/* GIT-95: the section only exists for repositories that actually
                declare submodules, so normal repos stay completely uncluttered. */}
            {submodules.length > 0 && (
              <Section
                title="Submodules"
                count={filteredSubmodules.length}
                total={submodules.length}
                open={sections.submodules || (hasFilter && filteredSubmodules.length > 0)}
                onToggle={() => toggle('submodules')}
                actions={
                  <button
                    className="section-action"
                    type="button"
                    title="Update all submodules (init & recursive)"
                    aria-label="Update all submodules"
                    aria-busy={submoduleBusy}
                    disabled={submoduleBusy}
                    onClick={() => onUpdateSubmodules(null)}
                  >
                    {submoduleBusy ? (
                      <span className="submodule-spinner" aria-hidden="true" />
                    ) : null}
                    Update All
                  </button>
                }
              >
                {filteredSubmodules.length === 0 && !hasFilter && (
                  <div className="sidebar-empty">No submodules yet</div>
                )}
                {filteredSubmodules.slice(0, limits.submodules).map((submodule) => (
                  <SubmoduleRow
                    key={submodule.path}
                    submodule={submodule}
                    busy={submoduleBusy}
                    onUpdate={() => onUpdateSubmodules(submodule.path)}
                    onOpen={onOpenWorktree}
                  />
                ))}
                {filteredSubmodules.length > limits.submodules && (
                  <ShowMore
                    remaining={filteredSubmodules.length - limits.submodules}
                    onClick={() =>
                      setLimits((prev) => ({ ...prev, submodules: prev.submodules + REF_WINDOW }))
                    }
                  />
                )}
              </Section>
            )}

            <Section
              title="Worktrees"
              count={worktrees.length}
              total={snapshot.worktrees?.length ?? 0}
              open={sections.worktrees || (hasFilter && worktrees.length > 0)}
              onToggle={() => toggle('worktrees')}
              actions={
                <>
                  {(snapshot.worktrees ?? []).some((worktree) => worktree.isPrunable) && (
                    <button
                      className="section-action"
                      type="button"
                      title="Prune missing worktrees"
                      onClick={onPruneWorktrees}
                    >
                      Prune missing
                    </button>
                  )}
                  <button
                    className="section-action"
                    type="button"
                    title="New worktree…"
                    onClick={onNewWorktree}
                  >
                    +
                  </button>
                </>
              }
            >
              {worktrees.length === 0 && !hasFilter && (
                <div className="sidebar-empty">No worktrees yet</div>
              )}
              {worktrees.slice(0, limits.worktrees).map((worktree) => {
                const isOpen = isWorktreeOpen(worktree, openWorktreePaths);
                return (
                  <WorktreeRow
                    key={worktree.path}
                    worktree={worktree}
                    isOpen={isOpen}
                    selected={
                      worktree.headHash !== null && worktree.headHash === selectedHash
                    }
                    onSelect={onSelect}
                    onOpen={onOpenWorktree}
                    onMenu={(x, y) =>
                      openWorktreeMenu({ clientX: x, clientY: y }, worktree, isOpen)
                    }
                  />
                );
              })}
              {worktrees.length > limits.worktrees && (
                <ShowMore
                  remaining={worktrees.length - limits.worktrees}
                  onClick={() =>
                    setLimits((prev) => ({ ...prev, worktrees: prev.worktrees + REF_WINDOW }))
                  }
                />
              )}
            </Section>
          </>
        )}
      </div>

      {menu && (
        <div
          className="context-menu"
          style={{ left: menuPosition?.left, top: menuPosition?.top }}
          onClick={(event) => event.stopPropagation()}
        >
          <div className="context-menu-title">{menu.label}</div>
          {menu.kind === 'stash' ? (
            <>
              {menu.stashReference && (
                <>
                  <button
                    className="context-item"
                    type="button"
                    onClick={() => {
                      onStashApply(menu.stashReference as string);
                      setMenu(null);
                    }}
                  >
                    Apply
                  </button>
                  <button
                    className="context-item"
                    type="button"
                    onClick={() => {
                      onStashPop(menu.stashReference as string);
                      setMenu(null);
                    }}
                  >
                    Pop
                  </button>
                  <button
                    className="context-item context-item--danger"
                    type="button"
                    onClick={() => {
                      onStashDrop(menu.stashReference as string);
                      setMenu(null);
                    }}
                  >
                    Drop…
                  </button>
                </>
              )}
            </>
          ) : menu.kind === 'worktree' ? (
            <>
              {menu.openPath && (
                <button
                  className="context-item"
                  type="button"
                  onClick={() => {
                    onOpenWorktree(menu.openPath as string);
                    setMenu(null);
                  }}
                >
                  {menu.openLabel}
                </button>
              )}
              {menu.inspectHash && (
                <button
                  className="context-item"
                  type="button"
                  onClick={() => {
                    onSelect(menu.inspectHash as string);
                    setMenu(null);
                  }}
                >
                  Inspect HEAD commit
                </button>
              )}
              {menu.wtPrunable && (
                <button
                  className="context-item"
                  type="button"
                  onClick={() => {
                    onPruneWorktrees();
                    setMenu(null);
                  }}
                >
                  Prune missing worktrees
                </button>
              )}
              {menu.wtPath && !menu.wtPrunable && !menu.wtMain && (
                <button
                  className="context-item"
                  type="button"
                  onClick={() => {
                    if (menu.wtLocked) onUnlockWorktree(menu.wtPath as string);
                    else onLockWorktree(menu.wtPath as string);
                    setMenu(null);
                  }}
                >
                  {menu.wtLocked ? 'Unlock' : 'Lock…'}
                </button>
              )}
              {menu.wtPath && !menu.wtPrunable && !menu.wtMain && !menu.wtCurrent && (
                <button
                  className="context-item context-item--danger"
                  type="button"
                  onClick={() => {
                    onRemoveWorktree(menu.wtPath as string);
                    setMenu(null);
                  }}
                >
                  Remove worktree…
                </button>
              )}
            </>
          ) : (
            <>
              {/* GIT-92 + GIT-89: tag rows get tag-specific actions; the generic
                  branch Checkout/Delete items do not apply to tags. */}
              {menu.tagName && (
                <>
                  <button
                    className="context-item"
                    type="button"
                    onClick={() => {
                      const name = menu.tagName as string;
                      const target = menu.startPoint;
                      onSelectTag(name, target);
                      setMenu(null);
                    }}
                  >
                    Inspect tag details
                  </button>
                  {onPushTag && (
                    <button
                      className="context-item"
                      type="button"
                      title="Publish this tag to a remote (origin by default)"
                      disabled={tagBusy}
                      onClick={() => {
                        onPushTag(menu.tagName as string);
                        setMenu(null);
                      }}
                    >
                      Push Tag to Remote…
                    </button>
                  )}
                  <button
                    className="context-item context-item--danger"
                    type="button"
                    onClick={() => {
                      onDeleteTag(menu.tagName as string);
                      setMenu(null);
                    }}
                  >
                    Delete tag…
                  </button>
                  {onDeleteRemoteTag && (
                    <button
                      className="context-item context-item--danger"
                      type="button"
                      title="Delete this tag from a remote (origin by default)"
                      disabled={tagBusy}
                      onClick={() => {
                        onDeleteRemoteTag(menu.tagName as string);
                        setMenu(null);
                      }}
                    >
                      Delete Remote Tag…
                    </button>
                  )}
                </>
              )}
              {menu.checkoutName && (
                <button
                  className="context-item"
                  type="button"
                  onClick={() => {
                    onCheckout(menu.checkoutName as string);
                    setMenu(null);
                  }}
                >
                  Checkout…
                </button>
              )}
              {menu.copyBranchName && (
                <button
                  className="context-item"
                  type="button"
                  onClick={() => {
                    const name = menu.copyBranchName as string;
                    setMenu(null);
                    handleCopyBranchName(name);
                  }}
                >
                  Copy branch name
                </button>
              )}
              {menu.mergeName && (
                <button
                  className="context-item"
                  type="button"
                  title={`Merge ${menu.mergeName} into ${currentBranch}`}
                  onClick={() => {
                    onMerge(menu.mergeName as string);
                    setMenu(null);
                  }}
                >
                  Merge into {currentBranch}…
                </button>
              )}
              {menu.rebaseName && (
                <button
                  className="context-item"
                  type="button"
                  title={`Rebase ${currentBranch} onto ${menu.rebaseName}`}
                  onClick={() => {
                    onRebase(menu.rebaseName as string);
                    setMenu(null);
                  }}
                >
                  Rebase {currentBranch} onto {menu.rebaseName}…
                </button>
              )}
              {menu.compareHash && (
                <button
                  className="context-item"
                  type="button"
                  onClick={() => {
                    onCompareWithCurrent(menu.compareHash as string, menu.compareLabel);
                    setMenu(null);
                  }}
                >
                  Compare with current branch
                </button>
              )}
              {menu.setUpstreamBranch && (
                <button
                  className="context-item"
                  type="button"
                  title="Choose a remote branch to track"
                  onClick={() => {
                    onSetUpstream(menu.setUpstreamBranch as string);
                    setMenu(null);
                  }}
                >
                  Set Upstream…
                </button>
              )}
              {menu.unsetUpstreamBranch && (
                <button
                  className="context-item"
                  type="button"
                  title="Stop tracking this branch's upstream"
                  onClick={() => {
                    onUnsetUpstream(menu.unsetUpstreamBranch as string);
                    setMenu(null);
                  }}
                >
                  Unset Upstream
                </button>
              )}
              <button
                className="context-item"
                type="button"
                onClick={() => {
                  onNewBranch(menu.startPoint);
                  setMenu(null);
                }}
              >
                New branch from here…
              </button>
              {menu.renameName && (
                <button
                  className="context-item"
                  type="button"
                  onClick={() => {
                    onRename(menu.renameName as string);
                    setMenu(null);
                  }}
                >
                  Rename…
                </button>
              )}
              {menu.deleteName && (
                <button
                  className="context-item context-item--danger"
                  type="button"
                  onClick={() => {
                    onDelete(menu.deleteName as string);
                    setMenu(null);
                  }}
                >
                  Delete…
                </button>
              )}
            </>
          )}
        </div>
      )}
    </div>
  );
}

export default Sidebar;
