/**
 * Clone Repository dialog (GIT-96).
 *
 * The URL field derives an editable destination folder name as the user types;
 * a parent-directory picker (with a manual path fallback) and a live full-path
 * preview make the exact clone target unambiguous. The command seam is
 * injectable so the flow can be exercised without a host or a network.
 */
import {
  useEffect,
  useRef,
  useState,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import * as api from '../api';
import { host } from '../host';
import { redactError } from '../redact';
import type { CloneRepositoryFn, RepoPath } from '../types';

export interface CloneRepoDialogProps {
  open: boolean;
  /** Pre-filled parent directory (usually the open repository's parent). */
  initialParentDir?: string;
  /** Injectable command seam; defaults to `api.cloneRepository`. */
  clone?: CloneRepositoryFn;
  /** Mirrors the in-flight flag so App can suppress Escape while cloning. */
  onBusyChange?(busy: boolean): void;
  /** Called with the canonical path returned by the backend. */
  onDone(path: RepoPath): void;
  onCancel(): void;
}

/**
 * Derive a folder name from the final path segment of a Git URL. Trailing
 * slashes, a `.git` suffix and scp-style `host:path` separators are handled;
 * query strings and fragments are ignored. Returns '' when none can be found.
 *
 * A `scheme://authority/path` URL must actually have a path: without one the
 * last segment would be the host (or embedded credentials), which is never a
 * safe folder name (e.g. `https://alice:secret@github.com/`).
 */
export function deriveFolderName(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return '';
  const withoutQuery = trimmed.split(/[?#]/, 1)[0] ?? trimmed;
  let candidate = withoutQuery;
  const schemeEnd = withoutQuery.indexOf('://');
  if (schemeEnd >= 0) {
    const scheme = withoutQuery.slice(0, schemeEnd).toLowerCase();
    candidate = withoutQuery.slice(schemeEnd + 3);
    // file:// URLs also accept backslash-separated Windows paths.
    const separator = scheme === 'file' ? /[\\/]/ : /\//;
    const firstSlash = candidate.search(separator);
    if (firstSlash < 0) return '';
    candidate = candidate.slice(firstSlash + 1);
  }
  const noTrailingSlash = candidate.replace(/[\\/]+$/, '');
  let segment = noTrailingSlash.split(/[\\/]/).filter(Boolean).pop() ?? '';
  // scp-style syntax (`git@host:repo.git`) has no path separator.
  if (!candidate.includes('/') && !candidate.includes('\\')) {
    const colon = noTrailingSlash.lastIndexOf(':');
    if (colon >= 0) segment = noTrailingSlash.slice(colon + 1);
  }
  if (/\.git$/i.test(segment)) segment = segment.slice(0, -4);
  return segment;
}

/** Human-readable `<parent>/<folder>` preview of the exact clone target. */
export function previewPath(parentDir: string, folderName: string): string {
  const parent = parentDir.trim().replace(/[\\/]+$/, '');
  const folder = folderName.trim();
  if (!parent) return folder;
  const separator = parent.includes('\\') && !parent.includes('/') ? '\\' : '/';
  return folder ? `${parent}${separator}${folder}` : parent;
}

export function CloneRepoDialog({
  open,
  initialParentDir = '',
  clone = api.cloneRepository,
  onBusyChange,
  onDone,
  onCancel,
}: CloneRepoDialogProps) {
  const [url, setUrl] = useState('');
  const [folderName, setFolderName] = useState('');
  const [folderEdited, setFolderEdited] = useState(false);
  const [parentDir, setParentDir] = useState(initialParentDir);
  const [browsing, setBrowsing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const urlRef = useRef<HTMLInputElement>(null);
  // Refs keep the reset effect tied to `open` alone: editing the parent path
  // while the dialog is open must not wipe the user's in-progress form, and a
  // callback identity change must not re-run the reset.
  const initialParentDirRef = useRef(initialParentDir);
  initialParentDirRef.current = initialParentDir;
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;

  useEffect(() => {
    if (!open) return;
    setUrl('');
    setFolderName('');
    setFolderEdited(false);
    setParentDir(initialParentDirRef.current);
    setBrowsing(false);
    setBusy(false);
    setError('');
    urlRef.current?.focus();
    return () => {
      // A dialog closed or unmounted mid-clone must leave App's busy flag clear.
      onBusyChangeRef.current?.(false);
    };
  }, [open]);

  if (!open) return null;

  const changeUrl = (value: string) => {
    setUrl(value);
    if (!folderEdited) setFolderName(deriveFolderName(value));
  };

  const browse = async () => {
    setBrowsing(true);
    setError('');
    try {
      const picked = await host.pickRepoDirectory('Choose parent directory');
      if (picked && picked.trim()) setParentDir(picked.trim());
    } catch (cause) {
      setError(redactError(cause, 'Could not open the folder picker.'));
    } finally {
      setBrowsing(false);
    }
  };

  const effectiveFolder = folderName.trim() || deriveFolderName(url);
  const canSubmit = !!url.trim() && !!parentDir.trim() && !busy && !browsing;

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSubmit) return;
    setBusy(true);
    onBusyChange?.(true);
    setError('');
    try {
      const path = await clone(url.trim(), parentDir.trim(), effectiveFolder || null);
      onDone(path);
    } catch (cause) {
      setError(redactError(cause, 'Could not clone the repository.'));
      setBusy(false);
    } finally {
      // Success closes/unmounts the dialog (whose cleanup also clears this),
      // but clearing here too keeps the flag correct for every exit path.
      onBusyChange?.(false);
    }
  };

  const handleBackdropClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget && !busy) onCancel();
  };

  return (
    <div className="modal-overlay" onClick={handleBackdropClick}>
      <div
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-labelledby="clone-repo-title"
      >
        <h2 id="clone-repo-title" className="modal-title">Clone repository</h2>
        <form onSubmit={(event) => void submit(event)}>
          <div className="modal-field">
            <label htmlFor="clone-url">Repository URL</label>
            <input
              id="clone-url"
              ref={urlRef}
              type="text"
              aria-label="Repository URL"
              value={url}
              onChange={(event) => changeUrl(event.target.value)}
              placeholder="https://github.com/org/my-repo.git"
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
            />
          </div>

          <div className="modal-field">
            <label htmlFor="clone-folder">Destination folder</label>
            <input
              id="clone-folder"
              type="text"
              aria-label="Destination folder name"
              value={folderName}
              onChange={(event) => {
                setFolderEdited(true);
                setFolderName(event.target.value);
              }}
              placeholder="my-repo"
              autoComplete="off"
              spellCheck={false}
              disabled={busy}
            />
            <p className="modal-message">
              Derived from the URL — edit it to choose a different folder name.
            </p>
          </div>

          <div className="modal-field">
            <label htmlFor="clone-parent">Parent directory</label>
            <div className="modal-inline">
              <input
                id="clone-parent"
                type="text"
                aria-label="Parent directory"
                value={parentDir}
                onChange={(event) => setParentDir(event.target.value)}
                placeholder="/path/to/projects"
                autoComplete="off"
                spellCheck={false}
                disabled={busy}
              />
              <button
                className="btn"
                type="button"
                aria-label="Choose parent directory"
                disabled={busy || browsing}
                onClick={() => void browse()}
              >
                {browsing ? 'Browsing…' : 'Browse…'}
              </button>
            </div>
          </div>

          <div className="modal-field">
            <span className="modal-label">Target path</span>
            <code className="clone-target-preview" data-testid="clone-target-preview">
              {previewPath(parentDir, effectiveFolder) || '—'}
            </code>
          </div>

          {error && <p className="modal-error" role="alert">{error}</p>}
          <div className="modal-actions">
            <button type="button" className="btn" disabled={busy} onClick={onCancel}>
              Cancel
            </button>
            <button type="submit" className="btn btn--primary" disabled={!canSubmit}>
              {busy ? 'Cloning repository...' : 'Clone Repository'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

export default CloneRepoDialog;
