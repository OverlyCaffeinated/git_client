/**
 * Remote Manager (GIT-90).
 *
 * Lists every configured remote with its fetch and (when different) push URL,
 * and offers Edit, Fetch & Prune, confirmed Remove and an inline Add Remote
 * form. The component is presentational: App owns every mutation so the same
 * scoped refresh / error-toast path is used as for the visible controls.
 *
 * The state transitions and input validation live in pure helpers below so
 * they can be tested in Node without a DOM (this workspace has no DOM runner).
 */
import {
  useReducer,
  useState,
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { ConfirmDialog } from './ConfirmDialog';
import type { RemoteInfo } from '../types';

export interface RemoteManagerProps {
  path: string;
  remotes: RemoteInfo[];
  loading?: boolean;
  busy?: boolean;
  onClose(): void;
  onAdd(name: string, url: string): void;
  onEdit(name: string, url: string, pushUrl: string | null): void;
  onFetchPrune(): void;
  onRemove(name: string): void;
  /** Test/SSR hooks: render a sub-view without needing to simulate a click. */
  initialEditName?: string | null;
  initialConfirmName?: string | null;
}

/* ---------- Pure helpers (unit-tested in remoteManager.test.tsx) ---------- */

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** Validate a remote name with the same rules the backend applies. */
export function validateRemoteName(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return 'Enter a remote name.';
  if (CONTROL_CHARS.test(name)) return 'Name contains control characters.';
  if (trimmed !== name) return 'Name cannot have leading or trailing spaces.';
  if (name.startsWith('-')) return 'Name cannot start with a dash.';
  if (name.includes('/')) return 'Use a single name (no slashes).';
  if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(name)) {
    return 'Use letters, digits, dots, underscores and dashes.';
  }
  return null;
}

/** Validate a fetch or push URL before it reaches `git remote`. */
export function validateRemoteUrl(url: string): string | null {
  const trimmed = url.trim();
  if (!trimmed) return 'Enter a URL.';
  if (CONTROL_CHARS.test(url)) return 'URL contains control characters.';
  if (trimmed !== url) return 'URL cannot have leading or trailing spaces.';
  if (url.startsWith('-')) return 'URL cannot start with a dash.';
  return null;
}

/** A push URL is only worth displaying when it differs from the fetch URL. */
export function hasDistinctPushUrl(remote: RemoteInfo): boolean {
  return !!remote.pushUrl && remote.pushUrl !== remote.fetchUrl;
}

export interface RemoteManagerState {
  editing: string | null;
  confirmName: string | null;
}

export type RemoteManagerEvent =
  | { type: 'edit'; name: string }
  | { type: 'cancelEdit' }
  | { type: 'saved' }
  | { type: 'removeRequest'; name: string }
  | { type: 'cancelRemove' }
  | { type: 'removed' };

/** Removal always goes through a confirm step: only `removed` clears it. */
export function remoteManagerReducer(
  state: RemoteManagerState,
  event: RemoteManagerEvent,
): RemoteManagerState {
  switch (event.type) {
    case 'edit':
      return { ...state, editing: event.name, confirmName: null };
    case 'cancelEdit':
    case 'saved':
      return { ...state, editing: null };
    case 'removeRequest':
      return { ...state, confirmName: event.name, editing: null };
    case 'cancelRemove':
    case 'removed':
      return { ...state, confirmName: null };
  }
}

/* ---------- Component ---------- */

export function RemoteManagerModal({
  path,
  remotes,
  loading = false,
  busy = false,
  onClose,
  onAdd,
  onEdit,
  onFetchPrune,
  onRemove,
  initialEditName = null,
  initialConfirmName = null,
}: RemoteManagerProps) {
  const [state, dispatch] = useReducer(remoteManagerReducer, {
    editing: initialEditName,
    confirmName: initialConfirmName,
  });
  const [newName, setNewName] = useState('');
  const [newUrl, setNewUrl] = useState('');
  const [editUrl, setEditUrl] = useState('');
  const [editPushUrl, setEditPushUrl] = useState('');
  const [error, setError] = useState<string | null>(null);

  const startEdit = (remote: RemoteInfo) => {
    setEditUrl(remote.fetchUrl);
    setEditPushUrl(hasDistinctPushUrl(remote) ? remote.pushUrl : '');
    setError(null);
    dispatch({ type: 'edit', name: remote.name });
  };

  const handleBackdropClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (event.target === event.currentTarget) onClose();
  };

  const handleAdd = (event: FormEvent) => {
    event.preventDefault();
    const nameError = validateRemoteName(newName);
    if (nameError) return setError(nameError);
    const urlError = validateRemoteUrl(newUrl);
    if (urlError) return setError(urlError);
    setError(null);
    onAdd(newName, newUrl);
    setNewName('');
    setNewUrl('');
  };

  const handleSaveEdit = (event: FormEvent) => {
    event.preventDefault();
    const urlError = validateRemoteUrl(editUrl);
    if (urlError) return setError(urlError);
    const trimmedPush = editPushUrl.trim();
    if (trimmedPush) {
      const pushError = validateRemoteUrl(trimmedPush);
      if (pushError) return setError(pushError);
    }
    const name = state.editing;
    setError(null);
    onEdit(name as string, editUrl, trimmedPush || null);
    dispatch({ type: 'saved' });
  };

  return (
    <div className="modal-overlay" onClick={handleBackdropClick}>
      <div
        className="modal-card remote-manager"
        role="dialog"
        aria-modal="true"
        aria-labelledby="remote-manager-title"
      >
        <div className="remote-manager-head">
          <h2 id="remote-manager-title" className="modal-title">Manage Remotes</h2>
          <button
            className="btn btn--icon"
            type="button"
            onClick={onClose}
            aria-label="Close remote manager"
            title="Close"
          >
            ×
          </button>
        </div>

        <div className="remote-manager-body">
          {loading ? (
            <div className="remote-empty">Loading remotes…</div>
          ) : remotes.length === 0 ? (
            <div className="remote-empty">No remotes configured. Add one below.</div>
          ) : (
            <ul className="remote-list">
              {remotes.map((remote) => (
                <li className="remote-row" key={remote.name} data-remote={remote.name}>
                  <div className="remote-row-info">
                    <span className="remote-name" title={remote.name}>{remote.name}</span>
                    <span className="remote-url" title={remote.fetchUrl}>
                      <span className="remote-url-label">Fetch</span> {remote.fetchUrl}
                    </span>
                    {hasDistinctPushUrl(remote) && (
                      <span className="remote-url" title={remote.pushUrl}>
                        <span className="remote-url-label">Push</span> {remote.pushUrl}
                      </span>
                    )}
                  </div>
                  <span className="remote-row-actions">
                    <button
                      className="btn btn--small"
                      type="button"
                      disabled={busy}
                      aria-label={`Edit ${remote.name}`}
                      onClick={() => startEdit(remote)}
                    >
                      Edit
                    </button>
                    <button
                      className="btn btn--small"
                      type="button"
                      disabled={busy}
                      aria-label={`Fetch and prune ${remote.name}`}
                      onClick={() => onFetchPrune()}
                      title={`Fetch from all remotes and prune stale tracking branches (${remote.name})`}
                    >
                      Fetch &amp; Prune
                    </button>
                    <button
                      className="btn btn--small btn--danger"
                      type="button"
                      disabled={busy}
                      aria-label={`Remove ${remote.name}`}
                      onClick={() => dispatch({ type: 'removeRequest', name: remote.name })}
                    >
                      Remove
                    </button>
                  </span>
                  {state.editing === remote.name && (
                    <form className="remote-edit-form" onSubmit={handleSaveEdit}>
                      <label>
                        Fetch URL
                        <input
                          type="text"
                          value={editUrl}
                          onChange={(event) => setEditUrl(event.target.value)}
                          aria-label={`Fetch URL for ${remote.name}`}
                          spellCheck={false}
                        />
                      </label>
                      <label>
                        Push URL (optional)
                        <input
                          type="text"
                          value={editPushUrl}
                          onChange={(event) => setEditPushUrl(event.target.value)}
                          aria-label={`Push URL for ${remote.name}`}
                          placeholder="Same as fetch URL"
                          spellCheck={false}
                        />
                      </label>
                      <span className="remote-edit-actions">
                        <button type="submit" className="btn btn--small btn--primary" disabled={busy}>
                          Save
                        </button>
                        <button
                          type="button"
                          className="btn btn--small"
                          onClick={() => dispatch({ type: 'cancelEdit' })}
                        >
                          Cancel
                        </button>
                      </span>
                    </form>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>

        <form className="remote-add-form" onSubmit={handleAdd}>
          <div className="remote-add-title">Add Remote</div>
          <div className="remote-add-fields">
            <label>
              Name
              <input
                type="text"
                value={newName}
                onChange={(event) => setNewName(event.target.value)}
                placeholder="upstream"
                aria-label="New remote name"
                spellCheck={false}
              />
            </label>
            <label>
              URL
              <input
                type="text"
                value={newUrl}
                onChange={(event) => setNewUrl(event.target.value)}
                placeholder="https://github.com/owner/repo.git"
                aria-label="New remote URL"
                spellCheck={false}
              />
            </label>
            <button type="submit" className="btn btn--small btn--primary" disabled={busy}>
              Add Remote
            </button>
          </div>
          {error && <div className="remote-form-error" role="alert">{error}</div>}
        </form>
        <div className="remote-manager-path" title={path}>{path}</div>
      </div>

      <ConfirmDialog
        open={state.confirmName !== null}
        danger
        title="Remove remote?"
        confirmLabel="Remove"
        onConfirm={() => {
          const name = state.confirmName;
          dispatch({ type: 'removed' });
          if (name) onRemove(name);
        }}
        onCancel={() => dispatch({ type: 'cancelRemove' })}
      >
        <p>
          Remove remote <strong>{state.confirmName}</strong>? Its remote-tracking
          branches will remain in this repository.
        </p>
      </ConfirmDialog>
    </div>
  );
}

export default RemoteManagerModal;
