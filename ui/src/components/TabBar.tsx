import type { RepoTab } from '../store';

export interface TabBarProps {
  tabs: RepoTab[];
  activeTabId: string;
  onSelect(id: string): void;
  onClose(id: string): void;
  onNew(): void;
}

function titleFor(tab: RepoTab): string {
  if (tab.snapshot?.name) return tab.snapshot.name;
  if (tab.repoPath) {
    const parts = tab.repoPath.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] ?? tab.repoPath;
  }
  return 'New Tab';
}

/** Compact repository tab strip mounted above the top bar (GIT-45). */
export function TabBar({ tabs, activeTabId, onSelect, onClose, onNew }: TabBarProps) {
  return (
    <nav className="tabbar" role="tablist" aria-label="Open repositories">
      <div className="tabbar-scroll">
        {tabs.map((tab, index) => {
          const title = titleFor(tab);
          const active = tab.id === activeTabId;
          const tooltip = tab.snapshot?.path ?? tab.repoPath ?? title;
          return (
            // Keep the close button a SIBLING of the tab: nesting a focusable
            // button inside role="tab" breaks tablist semantics and lets the
            // close button's keydown bubble into tab selection.
            <div
              className={`repo-tab-wrap${active ? ' repo-tab-wrap--active' : ''}`}
              key={tab.id}
            >
              <button
                type="button"
                role="tab"
                aria-selected={active}
                className={`repo-tab${active ? ' repo-tab--active' : ''}`}
                title={tooltip}
                onClick={() => onSelect(tab.id)}
              >
                <span className="repo-tab-index" aria-hidden="true">
                  {index + 1}
                </span>
                <span className="repo-tab-title">{title}</span>
                {tab.loading && <span className="repo-tab-busy" aria-label="Loading" />}
              </button>
              <button
                type="button"
                className="repo-tab-close"
                title={`Close ${title}`}
                aria-label={`Close ${title}`}
                onClick={() => onClose(tab.id)}
              >
                ×
              </button>
            </div>
          );
        })}
      </div>
      <button
        type="button"
        className="tabbar-new"
        onClick={onNew}
        title="New tab (Cmd/Ctrl+T)"
        aria-label="New tab"
      >
        +
      </button>
    </nav>
  );
}

export default TabBar;
