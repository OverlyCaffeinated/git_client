import { useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { RepoSnapshot } from '../types';

export interface SidebarProps {
  snapshot: RepoSnapshot;
  selectedHash: string | null;
  onSelect(hash: string): void;
  onCheckout(name: string): void;
  /** `startPoint` is the clicked ref's hash/name; omitted for the Cmd/Ctrl+B shortcut. */
  onNewBranch(startPoint?: string | null): void;
  onDelete(name: string): void;
}

interface MenuState {
  x: number;
  y: number;
  label: string;
  checkoutName: string | null;
  deleteName: string | null;
  startPoint: string;
}

// The menu is position:fixed and sized by its content (title + up to three
// items). Estimate its footprint so a right-click near an edge cannot push it
// off-screen and clip the actions.
const MENU_WIDTH = 210;
const MENU_HEIGHT = 150;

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

type SectionKey = 'local' | 'remote' | 'tags';
type SectionLimits = Record<SectionKey, number>;

const initialLimits = (): SectionLimits => ({
  local: REF_WINDOW,
  remote: REF_WINDOW,
  tags: REF_WINDOW,
});

interface SectionProps {
  title: string;
  count: number;
  total: number;
  open: boolean;
  onToggle(): void;
  children: ReactNode;
}

function Section({ title, count, total, open, onToggle, children }: SectionProps) {
  // With a filter active, show "matched / total" so the header still reports
  // how many refs this repository actually has.
  const label = total !== count ? `${count}/${total}` : String(count);
  return (
    <section className={`sidebar-section${open ? '' : ' sidebar-section--closed'}`}>
      <button className="section-header" type="button" onClick={onToggle}>
        <span className="section-chevron" aria-hidden="true">{open ? '▾' : '▸'}</span>
        <span className="section-title">{title}</span>
        <span className="section-count">{label}</span>
      </button>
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

interface RefRowProps {
  label: string;
  icon: string;
  active?: boolean;
  selected?: boolean;
  badges?: ReactNode;
  hash: string | null;
  canCheckout: boolean;
  canDelete: boolean;
  onSelect(hash: string): void;
  onCheckout(): void;
  onNewBranch(startPoint: string): void;
  onDelete(): void;
  onMenu(x: number, y: number): void;
}

function RefRow({
  label,
  icon,
  active = false,
  selected = false,
  badges,
  hash,
  canCheckout,
  canDelete,
  onSelect,
  onCheckout,
  onNewBranch,
  onDelete,
  onMenu,
}: RefRowProps) {
  return (
    <div
      className={`ref-row${active ? ' ref-row--active' : ''}${selected ? ' ref-row--selected' : ''}${hash ? '' : ' ref-row--empty'}`}
      onClick={() => hash && onSelect(hash)}
      onContextMenu={(event) => {
        event.preventDefault();
        // Keep the event from reaching the window-level listener that closes
        // an already-open menu, so right-clicking a second row switches it.
        event.stopPropagation();
        onMenu(event.clientX, event.clientY);
      }}
      title={hash ? `${label} — click to inspect ${hash.slice(0, 8)}` : label}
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
            title="Delete"
            onClick={(event) => {
              event.stopPropagation();
              onDelete();
            }}
          >
            ×
          </button>
        )}
      </span>
    </div>
  );
}

export function Sidebar({
  snapshot,
  selectedHash,
  onSelect,
  onCheckout,
  onNewBranch,
  onDelete,
}: SidebarProps) {
  const [filter, setFilter] = useState('');
  // Typing in the filter stays responsive even with thousands of refs: the
  // expensive filtering work is deferred to an idle render.
  const deferredFilter = useDeferredValue(filter);
  const [limits, setLimits] = useState<SectionLimits>(initialLimits);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const repoKey = snapshot.path || snapshot.root || '';
  const prevRepoRef = useRef(repoKey);

  const [sections, setSections] = useState(() => ({
    local: true,
    remote: (snapshot.remoteBranches?.length ?? 0) <= AUTO_COLLAPSE_ABOVE,
    tags: (snapshot.tags?.length ?? 0) <= AUTO_COLLAPSE_ABOVE,
  }));

  // A different repository (or reopening this tab) gets fresh sections: big
  // remote/tag lists start closed so the sidebar never mounts tens of thousands
  // of rows on first paint.
  useEffect(() => {
    if (prevRepoRef.current === repoKey) return;
    prevRepoRef.current = repoKey;
    setSections({
      local: true,
      remote: (snapshot.remoteBranches?.length ?? 0) <= AUTO_COLLAPSE_ABOVE,
      tags: (snapshot.tags?.length ?? 0) <= AUTO_COLLAPSE_ABOVE,
    });
    setLimits(initialLimits());
  }, [repoKey, snapshot.remoteBranches, snapshot.tags]);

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
  const tags = useMemo(
    () => (snapshot.tags ?? []).filter((tag) => matches(deferredFilter, tag.name)),
    [snapshot.tags, deferredFilter],
  );

  const hasAnyRefs =
    (snapshot.branches?.length ?? 0) +
      (snapshot.remoteBranches?.length ?? 0) +
      (snapshot.tags?.length ?? 0) >
    0;
  const hasMatches = localBranches.length + remoteBranches.length + tags.length > 0;
  // A filter should reveal matching refs even in sections that start collapsed
  // (big remote/tag lists). Derive the open state so the user's saved section
  // preferences are untouched and return when the filter is cleared.
  const hasFilter = deferredFilter.trim().length > 0;

  const toggle = (key: keyof typeof sections) =>
    setSections((prev) => ({ ...prev, [key]: !prev[key] }));

  const openMenu = (
    event: { clientX: number; clientY: number },
    label: string,
    checkoutName: string | null,
    deleteName: string | null,
    startPoint: string,
  ) =>
    setMenu({ x: event.clientX, y: event.clientY, label, checkoutName, deleteName, startPoint });

  const menuPosition = menu ? clampMenuPosition(menu.x, menu.y) : null;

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
        {!hasAnyRefs ? (
          <div className="sidebar-empty">No refs yet</div>
        ) : !hasMatches ? (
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
              {localBranches.slice(0, limits.local).map((branch) => {
                // tipHash is already O(1) on the ref — no decoration scan.
                const hash = branch.tipHash;
                const badges = (
                  <>
                    {branch.ahead > 0 && <span className="ref-badge ahead">↑{branch.ahead}</span>}
                    {branch.behind > 0 && <span className="ref-badge behind">↓{branch.behind}</span>}
                  </>
                );
                return (
                  <RefRow
                    key={`local-${branch.name}`}
                    label={branch.name}
                    icon="⑂"
                    active={branch.isActive}
                    selected={hash !== null && hash === selectedHash}
                    badges={badges}
                    hash={hash}
                    canCheckout={!branch.isActive}
                    canDelete={!branch.isActive}
                    onSelect={onSelect}
                    onCheckout={() => onCheckout(branch.name)}
                    onNewBranch={onNewBranch}
                    onDelete={() => onDelete(branch.name)}
                    onMenu={(x, y) =>
                      openMenu(
                        { clientX: x, clientY: y },
                        branch.name,
                        branch.isActive ? null : branch.name,
                        branch.isActive ? null : branch.name,
                        hash ?? branch.name,
                      )
                    }
                  />
                );
              })}
              {localBranches.length > limits.local && (
                <ShowMore
                  remaining={localBranches.length - limits.local}
                  onClick={() => setLimits((prev) => ({ ...prev, local: prev.local + REF_WINDOW }))}
                />
              )}
            </Section>

            <Section
              title="Remote Branches"
              count={remoteBranches.length}
              total={snapshot.remoteBranches?.length ?? 0}
              open={sections.remote || (hasFilter && remoteBranches.length > 0)}
              onToggle={() => toggle('remote')}
            >
              {remoteBranches.slice(0, limits.remote).map((branch) => {
                const hash = branch.tipHash;
                return (
                  <RefRow
                    key={`remote-${branch.fullName}`}
                    label={branch.fullName}
                    icon="◎"
                    selected={hash !== null && hash === selectedHash}
                    hash={hash}
                    canCheckout
                    canDelete={false}
                    onSelect={onSelect}
                    onCheckout={() => onCheckout(branch.fullName)}
                    onNewBranch={onNewBranch}
                    onDelete={() => undefined}
                    onMenu={(x, y) =>
                      openMenu(
                        { clientX: x, clientY: y },
                        branch.fullName,
                        branch.fullName,
                        null,
                        hash ?? branch.fullName,
                      )
                    }
                  />
                );
              })}
              {remoteBranches.length > limits.remote && (
                <ShowMore
                  remaining={remoteBranches.length - limits.remote}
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
                    canDelete={false}
                    onSelect={onSelect}
                    onCheckout={() => undefined}
                    onNewBranch={onNewBranch}
                    onDelete={() => undefined}
                    onMenu={(x, y) =>
                      openMenu({ clientX: x, clientY: y }, tag.name, null, null, hash ?? tag.name)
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
        </div>
      )}
    </div>
  );
}

export default Sidebar;
