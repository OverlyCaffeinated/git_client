/**
 * The single seam between the shared React UI and the host embedding it.
 *
 * Shared components import `host` from this module and never import Tauri or
 * VS Code APIs themselves. The Tauri desktop build uses the default adapter
 * below; the VS Code webview build aliases `./host` to `host-vscode.ts` at
 * bundle time, so no `@tauri-apps/*` code is even pulled into that bundle.
 *
 * Commands keep their Tauri snake_case names (see `api.ts`); a host adapter is
 * responsible only for transport, dialogs, storage and host-pushed events.
 */

export type HostKind = 'tauri' | 'vscode';

/**
 * An event pushed by the host into the webview. Currently the only event is
 * the initial (or changed) set of VS Code workspace folders, which the store
 * turns into repository tabs.
 */
export interface HostEvent {
  type: 'workspaceFolders';
  /** Absolute filesystem paths of the workspace folders. */
  folders: string[];
}

export interface HostBridge {
  kind: HostKind;

  /** Invoke a command by its canonical name; args use camelCase keys. */
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;

  /** Ask the host for a directory; `null` means the user cancelled. */
  openDirectoryDialog(title?: string): Promise<string | null>;

  /** Persistence that works in both a Tauri window and a VS Code webview. */
  getStoredValue(key: string): string | null;
  setStoredValue(key: string, value: string): void;

  /** Subscribe to host-pushed events; returns an unsubscribe function. */
  subscribeHostEvents?(listener: (event: HostEvent) => void): () => void;

  /** Ask the host to reveal a file in its own editor (VS Code). */
  openFileInEditor?(repoPath: string, relativePath: string, line?: number): Promise<void>;
}

// Default to the desktop host. Vite's `vscode` mode replaces this module with
// `host-vscode.ts`, which exports the same `host` instance.
export { host, host as default } from './host-tauri';
