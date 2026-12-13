import type { CSSProperties } from 'react';

export interface EmptyStateProps {
  onOpen(): void;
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
    fontSize: 24,
    fontWeight: 700,
    letterSpacing: '-0.02em',
  },
  description: {
    margin: '0 auto 26px',
    maxWidth: 380,
    lineHeight: 1.6,
    fontSize: 14,
    color: 'var(--text-muted, #9aa8b8)',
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
    fontSize: 14,
    cursor: 'pointer',
    boxShadow: '0 6px 16px rgba(0,0,0,0.35)',
  },
  hint: {
    marginTop: 20,
    fontSize: 12,
    color: 'var(--text-muted, #9aa8b8)',
  },
};

export function EmptyState({ onOpen }: EmptyStateProps) {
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
        <button type="button" style={styles.button} onClick={onOpen}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 7.5A1.5 1.5 0 0 1 4.5 6h4.2l1.6 2H19.5A1.5 1.5 0 0 1 21 9.5v8A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5z" />
          </svg>
          Open Repository
        </button>
        <div style={styles.hint}>Any local folder with a Git repository will work — no setup required.</div>
      </div>
    </div>
  );
}

export default EmptyState;
