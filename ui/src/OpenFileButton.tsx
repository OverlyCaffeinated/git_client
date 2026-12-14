import type { MouseEvent, ReactElement } from 'react';
// Keep this import specifier as './host': the VS Code Vite build aliases exactly
// that path to host-vscode.ts, so no Tauri adapter leaks into the webview.
import { host } from './host';

export interface OpenFileButtonProps {
  /** Absolute repository root, normally the active tab's repoPath. */
  repoPath?: string | null;
  /** Path relative to that root (a renamed file uses its new path). */
  relativePath?: string | null;
  /** Optional 1-based line to reveal in the editor. */
  line?: number;
  className?: string;
}

/**
 * "Open file" action for diff file headers.
 *
 * The button exists only when the active HostBridge can open files in its own
 * editor, so the Tauri desktop UI is completely unchanged. The extension host
 * validates that the resolved path stays inside `repoPath` before opening it.
 */
export function OpenFileButton({
  repoPath,
  relativePath,
  line,
  className,
}: OpenFileButtonProps): ReactElement | null {
  const openFile = host.openFileInEditor;
  // `--untracked-files=normal` emits collapsed directories ending in '/';
  // there is no single file to reveal in the editor for those entries.
  if (
    typeof openFile !== 'function' ||
    !repoPath ||
    !relativePath ||
    relativePath.endsWith('/')
  ) {
    return null;
  }

  const handleClick = (event: MouseEvent<HTMLButtonElement>): void => {
    // Diff headers can live inside clickable rows / dialogs; don't trigger them.
    event.stopPropagation();
    void openFile.call(host, repoPath, relativePath, line).catch(() => undefined);
  };

  return (
    <button
      type="button"
      className={`btn btn--ghost btn--small open-file-button${className ? ` ${className}` : ''}`}
      title={`Open ${relativePath} in the editor`}
      onClick={handleClick}
    >
      Open file
    </button>
  );
}

export default OpenFileButton;
