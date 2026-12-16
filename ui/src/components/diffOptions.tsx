/**
 * GIT-88 diff viewer options shared by DiffView and FullDiffModal.
 *
 * Ignore-whitespace and context-line preferences live in host storage (the
 * Tauri host uses localStorage; the VS Code webview uses its own state), and a
 * tiny module-level subscription keeps every mounted viewer in sync when the
 * toolbar changes them. The wire object built here is passed unchanged to the
 * six diff commands, which all accept an optional `options` argument.
 */
import * as React from 'react';
import { host } from '../host';
import type { DiffOptions, FileBlobContent } from '../types';
import { highlightSyntaxLine } from './syntaxHighlight';

export const IGNORE_WHITESPACE_KEY = 'git.diff.ignoreWhitespace';
export const CONTEXT_LINES_KEY = 'git.diff.contextLines';
/** Matches git-core's clamp; "Full context" maps to this value. */
export const MAX_CONTEXT_LINES = 10000;

export const IGNORE_WHITESPACE_STAGE_TIP =
  "Disable 'Ignore Whitespace' to stage individual hunks/lines";

/** The four context choices offered by the compact dropdown. */
export type ContextLines = 3 | 8 | 20 | 'full';

export interface DiffPreferences {
  ignoreWhitespace: boolean;
  contextLines: ContextLines;
}

export const CONTEXT_LINE_CHOICES: ReadonlyArray<{ value: ContextLines; label: string }> = [
  { value: 3, label: '3 lines' },
  { value: 8, label: '8 lines' },
  { value: 20, label: '20 lines' },
  { value: 'full', label: 'Full context' },
];

/** Parse a stored value, falling back to the default of three lines. */
export function parseContextLines(value: string | null | undefined): ContextLines {
  if (value === 'full') return 'full';
  if (value === '8' || value === '20') return Number(value) as ContextLines;
  return 3;
}

/** Clamp a numeric context choice to the backend's 0..=10000 range. */
export function clampContextLines(value: number): number {
  if (!Number.isFinite(value)) return 3;
  return Math.max(0, Math.min(MAX_CONTEXT_LINES, Math.trunc(value)));
}

/** Wire value for `DiffOptions.contextLines` ("Full context" => 10000). */
export function contextLinesToApi(value: ContextLines): number {
  return value === 'full' ? MAX_CONTEXT_LINES : clampContextLines(value);
}

export function readDiffOptions(): DiffPreferences {
  let ignoreWhitespace = false;
  let contextLines: ContextLines = 3;
  try {
    ignoreWhitespace = host.getStoredValue(IGNORE_WHITESPACE_KEY) === 'true';
    contextLines = parseContextLines(host.getStoredValue(CONTEXT_LINES_KEY));
  } catch {
    // Storage can be unavailable (private mode); defaults still work.
  }
  return { ignoreWhitespace, contextLines };
}

export function writeDiffOptions(prefs: DiffPreferences): void {
  try {
    host.setStoredValue(IGNORE_WHITESPACE_KEY, prefs.ignoreWhitespace ? 'true' : 'false');
    host.setStoredValue(CONTEXT_LINES_KEY, String(prefs.contextLines));
  } catch {
    // The in-memory value still applies for this session.
  }
}

/** Build the flat camelCase `options` object sent to every diff command. */
export function apiDiffOptions(prefs: DiffPreferences): DiffOptions {
  return {
    ignoreWhitespace: prefs.ignoreWhitespace,
    contextLines: contextLinesToApi(prefs.contextLines),
  };
}

// One shared, observable preference object. Components that only need to read
// (App's fetch effects, for example) re-render when the toolbar writes.
let current: DiffPreferences | null = null;
const listeners = new Set<() => void>();

export function getDiffPreferences(): DiffPreferences {
  if (!current) current = readDiffOptions();
  return current;
}

export function setDiffPreferences(next: Partial<DiffPreferences>): DiffPreferences {
  current = { ...getDiffPreferences(), ...next };
  writeDiffOptions(current);
  for (const listener of listeners) listener();
  return current;
}

export function useDiffOptions(): [DiffPreferences, (next: Partial<DiffPreferences>) => void] {
  const [, force] = React.useReducer((value: number) => value + 1, 0);
  React.useEffect(() => {
    listeners.add(force);
    return () => {
      listeners.delete(force);
    };
  }, [force]);
  const update = React.useCallback((next: Partial<DiffPreferences>) => {
    setDiffPreferences(next);
  }, []);
  return [getDiffPreferences(), update];
}

export interface DiffOptionsToolbarProps {
  ignoreWhitespace: boolean;
  contextLines: ContextLines;
  onIgnoreWhitespaceChange(enabled: boolean): void;
  onContextLinesChange(value: ContextLines): void;
  /** Show the "View Full File" pill (commit/compare diffs only). */
  showViewFullFile?: boolean;
  viewFullFile?: boolean;
  viewFullFileDisabled?: boolean;
  onViewFullFileChange?(enabled: boolean): void;
}

/** Ignore Whitespace pill + Context Lines dropdown (+ optional full-file pill). */
export function DiffOptionsToolbar({
  ignoreWhitespace,
  contextLines,
  onIgnoreWhitespaceChange,
  onContextLinesChange,
  showViewFullFile = false,
  viewFullFile = false,
  viewFullFileDisabled = false,
  onViewFullFileChange,
}: DiffOptionsToolbarProps): React.ReactElement {
  return (
    <div className="diff-options-toolbar" role="group" aria-label="Diff options">
      <button
        type="button"
        className={`diff-option-pill${ignoreWhitespace ? ' is-active' : ''}`}
        aria-pressed={ignoreWhitespace}
        title="Ignore all whitespace when generating the diff (git diff -w)"
        onClick={() => onIgnoreWhitespaceChange(!ignoreWhitespace)}
      >
        Ignore Whitespace (−w)
      </button>
      <label className="diff-option-context">
        <span>Context lines</span>
        <select
          aria-label="Context lines"
          value={String(contextLines)}
          onChange={(event) => onContextLinesChange(parseContextLines(event.target.value))}
        >
          {CONTEXT_LINE_CHOICES.map((choice) => (
            <option key={String(choice.value)} value={String(choice.value)}>
              {choice.label}
            </option>
          ))}
        </select>
      </label>
      {showViewFullFile && (
        <button
          type="button"
          className={`diff-option-pill${viewFullFile ? ' is-active' : ''}`}
          aria-pressed={viewFullFile}
          disabled={viewFullFileDisabled}
          title={
            viewFullFileDisabled
              ? 'Full file view is unavailable for deleted or binary files'
              : 'Show the whole file at this revision instead of the diff'
          }
          onClick={() => onViewFullFileChange?.(!viewFullFile)}
        >
          View Full File
        </button>
      )}
    </div>
  );
}

/** Split a line into syntax-colored spans using the shared highlighter. */
export function highlightFullFileLine(
  text: string,
  path: string,
): React.ReactNode {
  const tokens = highlightSyntaxLine(text, path);
  if (!tokens || tokens.length === 0) return text;
  const cuts = new Set<number>([0, text.length]);
  for (const token of tokens) {
    cuts.add(Math.min(token.start, text.length));
    cuts.add(Math.min(token.end, text.length));
  }
  const boundaries = [...cuts].sort((a, b) => a - b);
  const pieces: React.ReactNode[] = [];
  for (let index = 0; index < boundaries.length - 1; index += 1) {
    const start = boundaries[index];
    const end = boundaries[index + 1];
    if (start >= end) continue;
    const token = tokens.find((item) => item.start <= start && item.end >= end);
    const segment = text.slice(start, end);
    pieces.push(
      token ? (
        <span key={index} className={`syn-${token.kind}`}>
          {segment}
        </span>
      ) : (
        <React.Fragment key={index}>{segment}</React.Fragment>
      ),
    );
  }
  return pieces.length > 0 ? pieces : text;
}

export interface FullFileViewProps {
  blob: FileBlobContent | null;
  loading?: boolean;
  error?: string | null;
}

/** Syntax-highlighted whole-file rendering with a line-number gutter. */
export function FullFileView({ blob, loading = false, error = null }: FullFileViewProps): React.ReactElement {
  if (loading) {
    return <div className="full-file-view full-file-message">Loading full file…</div>;
  }
  if (error) {
    return <div className="full-file-view full-file-message" role="alert">Could not load full file: {error}</div>;
  }
  if (!blob) {
    return <div className="full-file-view full-file-message">No full file to display.</div>;
  }
  if (blob.isBinary || blob.content === null) {
    return (
      <div className="full-file-view full-file-message">
        {blob.isBinary ? 'Binary file — text preview unavailable.' : 'File is too large to display inline.'}
      </div>
    );
  }
  // A trailing newline creates a final empty element; it is not a real line.
  const lines = blob.content.split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return (
    <div className="full-file-view">
      <div className="full-file-header">
        <span className="full-file-path">{blob.path}</span>
        <span className="full-file-rev">@ {blob.rev}</span>
        <span className="full-file-size">{blob.sizeBytes} bytes</span>
        {blob.truncated && <span className="full-file-truncated">truncated</span>}
      </div>
      <pre className="full-file-code">
        {lines.map((line, index) => (
          <div className="full-file-line" key={index}>
            <span className="full-file-line-number" aria-hidden="true">{index + 1}</span>
            <code className="full-file-line-content">
              {highlightFullFileLine(line, blob.path)}
            </code>
          </div>
        ))}
      </pre>
    </div>
  );
}
