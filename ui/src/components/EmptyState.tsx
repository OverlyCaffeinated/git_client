import type { CSSProperties } from 'react';
import type { RecentRepo } from './recentRepos';

export interface EmptyStateProps {
  onOpen(): void;
  /** GIT-96: open the clone / init dialogs from the welcome screen. */
  onClone?(): void;
  onInit?(): void;
  recentRepos?: RecentRepo[];
  onOpenRecent?(path: string): void;
  onRemoveRecent?(path: string): void;
  onClearRecents?(): void;
}

const styles: Record<string, CSSProperties> = {
  root: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: '100%',
    padding: 32,
    boxSizing: 'border-box',
    color: 'var(--text, #e6edf3)',
  },
  card: {
    width: '100%',
    maxWidth: 520,
    textAlign: 'center',
    padding: '48px 40px',
    borderRadius: 16,
    border: '1px solid var(--border, #232c38)',
    background:
      'linear-gradient(160deg, var(--bg-panel, #0f141b) 0%, var(--bg-elevated, #141b24) 100%)',
    boxShadow: '0 18px 50px rgba(0,0,0,0.45)',
  },
  iconWrap: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 72,
    height: 72,
    borderRadius: 20,
    background: 'var(--accent-soft, rgba(88, 166, 255, 0.13))',
    color: 'var(--accent, #58a6ff)',
    marginBottom: 18,
  },
  title: {
    margin: '0 0 10px',
    fontSize: '1.8462rem',
    fontWeight: 700,
    letterSpacing: '-0.02em',
  },
  description: {
    margin: '0 auto 26px',
    maxWidth: 380,
    lineHeight: 1.6,
    fontSize: '1.0769rem',
    color: 'var(--text-muted, #9aa8b8)',
  },
  actions: {
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 10,
  },
  button: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 8,
    padding: '11px 20px',
    borderRadius: 9,
    border: 0,
    background: 'var(--accent-strong, #2f7fd4)',
    color: '#fff',
    fontWeight: 650,
    fontSize: '1.0769rem',
    cursor: 'pointer',
    boxShadow: '0 6px 16px rgba(0,0,0,0.35)',
  },
  buttonSecondary: {
    display: 'inline-flex',
    alignItems: 'center',
    gap: 8,
    padding: '11px 20px',
    borderRadius: 9,
    border: '1px solid var(--border, #303b4a)',
    background: 'var(--bg-elevated, #141b24)',
    color: 'var(--text, #e6edf3)',
    fontWeight: 600,
    fontSize: '1.0769rem',
    cursor: 'pointer',
  },
  hint: {
    marginTop: 20,
    fontSize: '0.9231rem',
    color: 'var(--text-muted, #9aa8b8)',
  },
  recentSection: {
    marginTop: 28,
    paddingTop: 18,
    borderTop: '1px solid var(--border, #232c38)',
    textAlign: 'left',
  },
  recentHeader: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    marginBottom: 8,
  },
  recentTitle: {
    fontSize: '0.9231rem',
    fontWeight: 650,
    color: 'var(--text-muted, #9aa8b8)',
    letterSpacing: '0.04em',
    textTransform: 'uppercase',
  },
  clearButton: {
    padding: '3px 8px',
    borderRadius: 6,
    border: '1px solid var(--border, #232c38)',
    background: 'transparent',
    color: 'var(--text-muted, #9aa8b8)',
    fontSize: '0.8462rem',
    cursor: 'pointer',
  },
  recentList: {
    display: 'flex',
    flexDirection: 'column',
    gap: 4,
    maxHeight: 260,
    overflowY: 'auto',
  },
  recentItem: {
    display: 'flex',
    alignItems: 'center',
    gap: 4,
    borderRadius: 8,
    border: '1px solid transparent',
  },
  recentOpen: {
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    flex: 1,
    minWidth: 0,
    padding: '8px 10px',
    border: 0,
    background: 'transparent',
    color: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
  },
  recentName: {
    fontSize: '1rem',
    fontWeight: 600,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  recentPath: {
    fontFamily: 'var(--mono, monospace)',
    fontSize: '0.8462rem',
    color: 'var(--text-muted, #9aa8b8)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  recentRemove: {
    flex: '0 0 auto',
    width: '2rem',
    height: '2rem',
    marginRight: 4,
    borderRadius: 6,
    border: 0,
    background: 'transparent',
    color: 'var(--text-muted, #9aa8b8)',
    fontSize: '1.2308rem',
    lineHeight: 1,
    cursor: 'pointer',
  },
  recentHint: {
    marginTop: 8,
    fontSize: '0.8462rem',
    color: 'var(--text-muted, #9aa8b8)',
  },
};

/** Keep long filesystem paths readable without hiding the repository name. */
function truncatePath(path: string, max = 46): string {
  return path.length <= max ? path : `…${path.slice(path.length - max + 1)}`;
}

export function EmptyState({
  onOpen,
  onClone,
  onInit,
  recentRepos = [],
  onOpenRecent,
  onRemoveRecent,
  onClearRecents,
}: EmptyStateProps) {
  return (
    <div style={styles.root}>
      <div style={styles.card}>
        <span style={styles.iconWrap} aria-hidden="true">
          <svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4.2l1.6 2H19.5A1.5 1.5 0 0 1 21 9.5v8A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5z" />
            <path d="M8.5 13.5 11 16l4.5-5" />
          </svg>
        </span>
        <h1 style={styles.title}>Welcome to your Git workspace</h1>
        <p style={styles.description}>
          Open a repository to explore its history, branches, and working tree — and stage and commit
          changes without leaving the app.
        </p>
        <div style={styles.actions}>
          <button
            type="button"
            className="empty-open-button"
            style={styles.button}
            onClick={onOpen}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4.2l1.6 2H19.5A1.5 1.5 0 0 1 21 9.5v8A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5z" />
            </svg>
            Open Repository
          </button>
          <button
            type="button"
            className="empty-clone-button"
            style={styles.buttonSecondary}
            onClick={onClone}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M4 8h10a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2z" />
              <path d="M8 8V5a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-3" />
            </svg>
            Clone Repository...
          </button>
          <button
            type="button"
            className="empty-init-button"
            style={styles.buttonSecondary}
            onClick={onInit}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M12 5v14M5 12h14" />
            </svg>
            Initialize Repository...
          </button>
        </div>
        <div style={styles.hint}>Open an existing folder, clone a remote, or initialise a new repository.</div>

        {recentRepos.length > 0 && (
          <section style={styles.recentSection} aria-label="Recent Repositories">
            <div style={styles.recentHeader}>
              <span style={styles.recentTitle}>Recent Repositories</span>
              <button
                type="button"
                style={styles.clearButton}
                onClick={onClearRecents}
                title="Forget all recent repositories"
              >
                Clear
              </button>
            </div>
            <div style={styles.recentList}>
              {recentRepos.map((repo) => (
                <div className="recent-repo-item" style={styles.recentItem} key={repo.path}>
                  <button
                    type="button"
                    className="recent-repo-open"
                    style={styles.recentOpen}
                    title={repo.path}
                    onClick={() => onOpenRecent?.(repo.path)}
                  >
                    <span style={styles.recentName}>{repo.name}</span>
                    <span style={styles.recentPath}>{truncatePath(repo.path)}</span>
                  </button>
                  <button
                    type="button"
                    className="recent-repo-remove"
                    style={styles.recentRemove}
                    aria-label={`Remove ${repo.name} from recent repositories`}
                    title="Remove from recent repositories"
                    onClick={() => onRemoveRecent?.(repo.path)}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
            <div style={styles.recentHint}>
              Missing a folder? Use × to remove it from the list.
            </div>
          </section>
        )}
      </div>
    </div>
  );
}

export default EmptyState;
