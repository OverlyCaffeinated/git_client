import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { detectMacPlatform, type ShortcutHostKind } from '../hooks/shortcutPolicy';
import {
  searchCommands,
  type PaletteAction,
  type PaletteCategory,
  type PaletteCommand,
} from './paletteCore';

export interface CommandPaletteProps {
  open: boolean;
  onClose(): void;
  /** Unranked command list; filtering/ranking happens inside the modal. */
  commands: readonly PaletteCommand[];
  onExecute(action: PaletteAction): void;
  hostKind?: ShortcutHostKind;
  /** "⌘" or "Ctrl"; detected from the platform when omitted. */
  mod?: string;
}

const CATEGORY_LABELS: Record<PaletteCategory, string> = {
  action: 'Action',
  branch: 'Branch',
  worktree: 'Worktree',
  tab: 'Tab',
  repo: 'Recent',
};

function optionId(index: number): string {
  return `command-palette-option-${index}`;
}

/**
 * Accessible command palette dialog (GIT-80).
 *
 * The listbox keeps DOM focus on its combobox input (`aria-activedescendant`
 * points at the active option), which is the pattern screen readers expect for
 * a filter-as-you-type list and lets typing never lose the caret.
 */
export function CommandPalette({
  open,
  onClose,
  commands,
  onExecute,
  hostKind = 'tauri',
  mod,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const optionRefs = useRef<Array<HTMLDivElement | null>>([]);

  const modLabel = mod ?? (detectMacPlatform() ? '⌘' : 'Ctrl');
  const results = useMemo(() => searchCommands(commands, query), [commands, query]);
  const active = results.length === 0 ? -1 : Math.min(activeIndex, results.length - 1);

  // Auto-focus on open, and hand focus back to whatever had it before. If an
  // executed command opened another dialog (e.g. "New branch…"), that dialog
  // owns focus and restoring it here would steal the caret, so only restore
  // when focus is still in this palette or on the body.
  useEffect(() => {
    if (!open) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    inputRef.current?.focus();
    return () => {
      const current = document.activeElement;
      const inside = dialogRef.current?.contains(current as Node) ?? false;
      if (previous && (!current || current === document.body || inside)) previous.focus();
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActiveIndex(0);
  }, [open]);

  useEffect(() => {
    if (!open || active < 0) return;
    optionRefs.current[active]?.scrollIntoView({ block: 'nearest' });
  }, [active, open, results.length]);

  if (!open) return null;

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (results.length === 0) return;
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      setActiveIndex((index) => {
        const current = Math.min(index, results.length - 1);
        return (current + delta + results.length) % results.length;
      });
      return;
    }
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      if (results.length > 0) setActiveIndex(event.key === 'Home' ? 0 : results.length - 1);
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      const command = results[active];
      if (!command || command.disabled) return;
      onClose();
      onExecute(command.action);
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === 'Tab') {
      // No focusable row inside a listbox: keep Tab inside the dialog.
      event.preventDefault();
      return;
    }
  };

  const handleBackdropClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) onClose();
  };

  return (
    <div className="palette-backdrop" onClick={handleBackdropClick}>
      <div
        ref={dialogRef}
        className="palette-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="Command palette"
        tabIndex={-1}
        // Handle keys on the dialog, not only the input: clicking a static
        // header/footer otherwise blurs the input and breaks arrow/Enter/Tab.
        onKeyDown={handleKeyDown}
      >
        <div className="palette-search-row">
          <span className="palette-search-icon" aria-hidden="true">⌕</span>
          <input
            ref={inputRef}
            className="palette-input"
            role="combobox"
            aria-label="Search commands, branches, worktrees and tabs"
            aria-autocomplete="list"
            aria-expanded="true"
            aria-controls="command-palette-listbox"
            aria-activedescendant={active >= 0 ? optionId(active) : undefined}
            autoComplete="off"
            spellCheck={false}
            placeholder="Type a command, branch, worktree or tab…"
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(0);
            }}
          />
          <kbd className="palette-kbd palette-esc" aria-hidden="true">Esc</kbd>
        </div>

        <div className="palette-list" role="listbox" id="command-palette-listbox" aria-label="Commands">
          {results.length === 0 ? (
            <div className="palette-empty" role="presentation">No matching commands</div>
          ) : (
            results.map((command, index) => (
              <div
                key={command.id}
                ref={(element) => {
                  optionRefs.current[index] = element;
                }}
                id={optionId(index)}
                className="palette-option"
                role="option"
                aria-selected={index === active}
                data-category={command.category}
                onMouseEnter={() => setActiveIndex(index)}
                onClick={() => {
                  onClose();
                  onExecute(command.action);
                }}
              >
                <span className={`palette-badge palette-badge--${command.category}`}>
                  {CATEGORY_LABELS[command.category]}
                </span>
                <span className="palette-option-text">
                  <span className="palette-label">{command.label}</span>
                  {command.detail && <span className="palette-detail">{command.detail}</span>}
                </span>
                {command.shortcut && <kbd className="palette-kbd palette-hint">{command.shortcut}</kbd>}
              </div>
            ))
          )}
        </div>

        <div className="palette-footer">
          <span>↑↓ navigate</span>
          <span>Enter run</span>
          <span>Esc close</span>
          {hostKind === 'vscode' && (
            <span className="palette-footer-note">
              In VS Code, {modLabel}+K is a workbench chord — use Alt+K or the ⌕ toolbar button.
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

export default CommandPalette;
