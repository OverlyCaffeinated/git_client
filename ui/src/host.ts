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

/** Progress payload emitted while downloading a desktop app update (GIT-105). */
export interface UpdateProgressEvent {
  event: 'started' | 'progress' | 'finished';
  contentLength?: number;
  chunkLength?: number;
}

/** Host-agnostic handle for an available desktop app update (GIT-105). */
export interface AppUpdate {
  currentVersion: string;
  version: string;
  date?: string;
  body?: string;
  downloadAndInstall(onProgress?: (event: UpdateProgressEvent) => void): Promise<void>;
  close(): Promise<void>;
}

/**
 * Lightweight preferences shared by both hosts. VS Code pushes these from
 * `contributes.configuration`; Tauri reads/writes them through host storage.
 * All fields are optional so a partial update can be replayed on its own.
 */
export interface HostConfig {
  /** Commits per history page (100..5000). */
  pageSize?: number;
  /** Seconds between external-change polls; 0 disables auto-refresh (0..300). */
  pollIntervalSeconds?: number;
  /** VS Code setting value: 'currentBranch' | 'allBranches'. */
  defaultHistoryScope?: string;
  /** GIT-91: VS Code `gitClient.defaultPullStrategy` pushed into the webview. */
  defaultPullStrategy?: string;
}

/**
 * An event pushed by the host into the webview. `workspaceFolders` becomes
 * repository tabs, `visibility` pauses polling for a backgrounded webview and
 * `config` keeps page size / refresh settings in sync with the host.
 */
export type HostEvent =
  | {
      type: 'workspaceFolders';
      /** Absolute filesystem paths of the workspace folders. */
      folders: string[];
    }
  | { type: 'visibility'; visible: boolean }
  | { type: 'config'; config: HostConfig }
  /** GIT-107: focus (or open) a specific repository requested from VS Code. */
  | { type: 'focusRepo'; path: string };

export interface HostBridge {
  kind: HostKind;

  /**
   * GIT-99: only the Tauri desktop owns the app chrome, so only it exposes the
   * Light / Dark / System switcher. In the VS Code webview the `--vscode-*`
   * tokens drive the palette and this switcher must stay hidden.
   */
  supportsThemeSwitcher: boolean;

  /**
   * GIT-105: only the Tauri desktop app supports in-app auto-updates via
   * GitHub Releases. VS Code manages extension updates through the Marketplace.
   */
  supportsAutoUpdate: boolean;

  /** Invoke a command by its canonical name; args use camelCase keys. */
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T>;

  /** Ask the host for a directory; `null` means the user cancelled. */
  openDirectoryDialog(title?: string): Promise<string | null>;

  /**
   * GIT-96: choose a repository parent/ destination folder. Delegates to the
   * same native picker as `openDirectoryDialog` on both hosts.
   */
  pickRepoDirectory(title?: string): Promise<string | null>;

  /** Persistence that works in both a Tauri window and a VS Code webview. */
  getStoredValue(key: string): string | null;
  setStoredValue(key: string, value: string): void;

  /** Subscribe to host-pushed events; returns an unsubscribe function. */
  subscribeHostEvents?(listener: (event: HostEvent) => void): () => void;

  /** Ask the host to reveal a file in its own editor (VS Code). */
  openFileInEditor?(repoPath: string, relativePath: string, line?: number): Promise<void>;

  /** Open the host's own settings surface (VS Code Settings view). */
  openSettings?(): void;

  /** Check for an available desktop app update (Tauri only, GIT-105). */
  checkForUpdate?(): Promise<AppUpdate | null>;

  /** Relaunch the desktop app after installing an update (Tauri only, GIT-105). */
  relaunchApp?(): Promise<void>;
}

// Default to the desktop host. Vite's `vscode` mode replaces this module with
// `host-vscode.ts`, which exports the same `host` instance.
export { host, host as default } from './host-tauri';
