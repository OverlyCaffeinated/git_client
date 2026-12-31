import {
  useEffect,
  useRef,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import {
  detectMacPlatform,
  isShortcutEnabled,
  type ShortcutHostKind,
  type ShortcutId,
} from '../hooks/shortcutPolicy';

export interface ShortcutsOverlayProps {
  open: boolean;
  onClose(): void;
  /** The active host; defaults to Tauri so existing callers show every shortcut. */
  hostKind?: ShortcutHostKind;
}

interface Shortcut {
  id: ShortcutId;
  keys: string[];
  label: string;
}

interface ShortcutGroup {
  title: string;
  items: Shortcut[];
}

function groupsFor(mod: string, hostKind: ShortcutHostKind): ShortcutGroup[] {
  const groups: ShortcutGroup[] = [
    {
      title: 'Command palette',
      items: [
        { id: 'palette', keys: [mod, 'K'], label: 'Open command palette' },
        // VS Code's workbench intercepts Mod+Shift+P globally, so advertising
        // it there points users at a chord the webview never receives.
        ...(hostKind === 'tauri'
          ? [
              {
                id: 'paletteFallback' as const,
                keys: [mod, 'Shift', 'P'],
                label: 'Open command palette (fallback)',
              },
            ]
          : []),
        { id: 'paletteFallback', keys: ['Alt', 'K'], label: 'Open command palette (Alt)' },
      ],
    },
    {
      title: 'Repository',
      items: [
        { id: 'open', keys: [mod, 'O'], label: 'Open repository' },
        { id: 'refresh', keys: [mod, 'R'], label: 'Refresh snapshot' },
        { id: 'newTab', keys: [mod, 'T'], label: 'New repository tab' },
        { id: 'closeTab', keys: [mod, 'W'], label: 'Close current tab' },
      ],
    },
    {
      title: 'Navigation',
      items: [
        { id: 'navigateDown', keys: ['↑', '↓'], label: 'Move between commits' },
        { id: 'navigateUp', keys: ['j', 'k'], label: 'Move between commits (keyboard)' },
        { id: 'jumpHead', keys: [mod, 'H'], label: 'Jump to HEAD' },
        { id: 'search', keys: [mod, 'F'], label: 'Search commits' },
        { id: 'search', keys: ['/'], label: 'Search commits (no modifier)' },
      ],
    },
    {
      title: 'Branches',
      items: [{ id: 'newBranch', keys: [mod, 'B'], label: 'Create a new branch' }],
    },
    {
      title: 'Layout',
      items: [
        { id: 'toggleLeftSidebar', keys: [mod, '['], label: 'Toggle left sidebar' },
        { id: 'toggleRightSidebar', keys: [mod, ']'], label: 'Toggle right sidebar' },
        {
          id: 'toggleCommandLog',
          keys: [mod, 'Shift', 'L'],
          label: 'Toggle Git command log',
        },
      ],
    },
    {
      title: 'Font size',
      items: [
        { id: 'fontIncrease', keys: [mod, '='], label: 'Increase interface text' },
        { id: 'fontDecrease', keys: [mod, '-'], label: 'Decrease interface text' },
        { id: 'fontReset', keys: [mod, '0'], label: 'Reset interface text to 100%' },
      ],
    },
    {
      title: 'Commit',
      items: [{ id: 'commit', keys: [mod, 'Enter'], label: 'Open Changes and focus summary' }],
    },
    {
      title: 'General',
      items: [
        { id: 'toggleShortcuts', keys: ['?'], label: 'Show / hide this cheat sheet' },
        { id: 'escape', keys: ['Esc'], label: 'Close overlay or clear selection' },
      ],
    },
  ];

  // One policy drives both the hook and this list, so the cheat sheet never
  // advertises a chord the workbench will swallow in VS Code.
  return groups
    .map((group) => ({
      ...group,
      items: group.items.filter((item) => isShortcutEnabled(hostKind, item.id)),
    }))
    .filter((group) => group.items.length > 0);
}

const styles: Record<string, CSSProperties> = {
  backdrop: {
    position: 'fixed',
    inset: 0,
    zIndex: 2000,
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
    background: 'rgba(0, 0, 0, 0.55)',
    backdropFilter: 'blur(2px)',
  },
  dialog: {
    position: 'relative',
    width: '100%',
    maxWidth: 620,
    maxHeight: 'calc(100vh - 40px)',
    overflowY: 'auto',
    boxSizing: 'border-box',
    padding: '24px 28px 28px',
    borderRadius: 14,
    border: '1px solid var(--border, #232c38)',
    background: 'var(--bg-elevated, #141b24)',
    color: 'var(--text, #e6edf3)',
    boxShadow: '0 24px 70px rgba(0,0,0,0.55)',
  },
  close: {
    position: 'absolute',
    top: 14,
    right: 14,
    width: 28,
    height: 28,
    borderRadius: 7,
    border: '1px solid var(--border, #232c38)',
    background: 'var(--bg-row, #151c25)',
    color: 'var(--text-muted, #9aa8b8)',
    fontSize: '1.3846rem',
    lineHeight: 1,
    cursor: 'pointer',
  },
  title: {
    margin: 0,
    fontSize: '1.5385rem',
    fontWeight: 700,
  },
  subtitle: {
    margin: '6px 0 20px',
    fontSize: '0.9231rem',
    color: 'var(--text-muted, #9aa8b8)',
  },
  grid: {
    display: 'grid',
    gridTemplateColumns: 'repeat(auto-fit, minmax(248px, 1fr))',
    gap: '18px 28px',
  },
  groupTitle: {
    margin: '0 0 8px',
    fontSize: '0.8462rem',
    fontWeight: 700,
    textTransform: 'uppercase',
    letterSpacing: '0.08em',
    color: 'var(--accent, #58a6ff)',
  },
  list: {
    margin: 0,
    padding: 0,
    listStyle: 'none',
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
  },
  item: {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
    fontSize: '0.9615rem',
  },
  label: {
    color: 'var(--text, #e6edf3)',
  },
  keys: {
    display: 'flex',
    alignItems: 'center',
    gap: 4,
    flex: '0 0 auto',
  },
  kbd: {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: 22,
    padding: '2px 6px',
    borderRadius: 5,
    border: '1px solid var(--border, #232c38)',
    borderBottomWidth: 2,
    background: 'var(--bg-input, #090d12)',
    color: 'var(--text, #e6edf3)',
    fontFamily: 'inherit',
    fontSize: '0.8462rem',
    fontWeight: 600,
  },
  plus: {
    color: 'var(--text-muted, #9aa8b8)',
    fontSize: '0.7692rem',
  },
  footer: {
    marginTop: 22,
    paddingTop: 14,
    borderTop: '1px solid var(--border, #232c38)',
    fontSize: '0.8462rem',
    color: 'var(--text-muted, #9aa8b8)',
  },
};

export function ShortcutsOverlay({ open, onClose, hostKind = 'tauri' }: ShortcutsOverlayProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const restoreFocusRef = useRef<HTMLElement | null>(null);

  // Move focus into the dialog when it opens and give it back on close so the
  // previously focused control keeps its place in the keyboard flow.
  useEffect(() => {
    if (!open) return;
    restoreFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus();
    return () => {
      restoreFocusRef.current?.focus();
      restoreFocusRef.current = null;
    };
  }, [open]);

  if (!open) return null;

  const mod = detectMacPlatform() ? '⌘' : 'Ctrl';
  const groups = groupsFor(mod, hostKind);

  const handleBackdropClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) onClose();
  };

  // Keep Tab (and Shift+Tab) inside the modal while it is open.
  const trapFocus = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const focusable = Array.from(
      dialog.querySelectorAll<HTMLElement>(
        'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((element) => element.getClientRects().length > 0);

    if (focusable.length === 0) {
      event.preventDefault();
      dialog.focus();
      return;
    }
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = document.activeElement;
    if (event.shiftKey && (active === first || active === dialog || !dialog.contains(active))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (active === last || active === dialog || !dialog.contains(active))) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <div style={styles.backdrop} onClick={handleBackdropClick}>
      <div
        ref={dialogRef}
        tabIndex={-1}
        onKeyDown={trapFocus}
        style={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-label="Keyboard shortcuts"
      >
        <button
          ref={closeRef}
          type="button"
          style={styles.close}
          onClick={onClose}
          aria-label="Close keyboard shortcuts"
          title="Close"
        >
          ×
        </button>
        <h2 style={styles.title}>Keyboard shortcuts</h2>
        <p style={styles.subtitle}>
          {hostKind === 'vscode'
            ? 'A quick reference for this webview — chords reserved by VS Code are not listed.'
            : 'A quick reference for getting around the app.'}
        </p>

        <div style={styles.grid}>
          {groups.map((group) => (
            <section key={group.title}>
              <h3 style={styles.groupTitle}>{group.title}</h3>
              <ul style={styles.list}>
                {group.items.map((item) => (
                  <li key={`${group.title}:${item.label}`} style={styles.item}>
                    <span style={styles.label}>{item.label}</span>
                    <span style={styles.keys}>
                      {item.keys.map((key, index) => (
                        <span key={`${key}-${index}`} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                          {index > 0 && <span style={styles.plus}>+</span>}
                          <kbd style={styles.kbd}>{key}</kbd>
                        </span>
                      ))}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>

        <div style={styles.footer}>
          Press Esc or click outside to close. Shortcuts are paused while this dialog is open or
          while you type in a field.
        </div>
      </div>
    </div>
  );
}

export default ShortcutsOverlay;
