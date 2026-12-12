import { useEffect, useState, type ReactNode } from 'react';
import type { Decoration, RepoSnapshot } from '../types';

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

function hashFromDecorations(
  snapshot: RepoSnapshot,
  predicate: (decoration: Decoration) => boolean,
): string | null {
  for (const [hash, decorations] of Object.entries(snapshot.decorations ?? {})) {
    if ((decorations ?? []).some(predicate)) return hash;
  }
  return null;
}

interface SectionProps {
  title: string;
  count: number;
  open: boolean;
  onToggle(): void;
  children: ReactNode;
}

function Section({ title, count, open, onToggle, children }: SectionProps) {
  return (
    <section className={`sidebar-section${open ? '' : ' sidebar-section--closed'}`}>
      <button className="section-header" type="button" onClick={onToggle}>
        <span className="section-chevron" aria-hidden="true">{open ? '▾' : '▸'}</span>
        <span className="section-title">{title}</span>
        <span className="section-count">{count}</span>
      </button>
      {open && <div className="section-body">{children}</div>}
    </section>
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
  const [sections, setSections] = useState({ local: true, remote: true, tags: true });
  const [menu, setMenu] = useState<MenuState | null>(null);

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

  const localBranches = (snapshot.branches ?? []).filter((branch) =>
    matches(filter, branch.name, branch.upstream),
  );
  const remoteBranches = (snapshot.remoteBranches ?? []).filter((branch) =>
    matches(filter, branch.name, branch.remote, branch.fullName),
  );
  const tags = (snapshot.tags ?? []).filter((tag) => matches(filter, tag.name));

  const hasAnyRefs =
    (snapshot.branches?.length ?? 0) +
      (snapshot.remoteBranches?.length ?? 0) +
      (snapshot.tags?.length ?? 0) >
    0;
  const hasMatches = localBranches.length + remoteBranches.length + tags.length > 0;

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
              open={sections.local}
              onToggle={() => toggle('local')}
            >
              {localBranches.map((branch) => {
                const hash =
                  hashFromDecorations(
                    snapshot,
                    (decoration) =>
                      decoration.type === 'localBranch' && decoration.data.name === branch.name,
                  ) ?? branch.tipHash;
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
            </Section>

            <Section
              title="Remote Branches"
              count={remoteBranches.length}
              open={sections.remote}
              onToggle={() => toggle('remote')}
            >
              {remoteBranches.map((branch) => {
                const hash =
                  hashFromDecorations(
                    snapshot,
                    (decoration) =>
                      decoration.type === 'remoteBranch' &&
                      decoration.data.remote === branch.remote &&
                      decoration.data.name === branch.name,
                  ) ?? branch.tipHash;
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
            </Section>

            <Section
              title="Tags"
              count={tags.length}
              open={sections.tags}
              onToggle={() => toggle('tags')}
            >
              {tags.map((tag) => {
                const hash =
                  hashFromDecorations(
                    snapshot,
                    (decoration) => decoration.type === 'tag' && decoration.data.name === tag.name,
                  ) ?? tag.targetHash;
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
