/**
 * VS Code webview adapter for `HostBridge`.
 *
 * The extension host owns the `git-rpc` child process. This adapter only moves
 * small JSON messages across `postMessage` and correlates responses by `id`:
 *
 *   { type: 'ready' }                                -> extension
 *   { type: 'rpc', id, method, params }              -> extension
 *   { type: 'openSettings' }                         -> extension
 *   { type: 'rpcResult', id, ok, result | error }    <- extension
 *   { type: 'hostEvent', event: { type: 'config', config } }      <- extension
 *   { type: 'hostEvent', event: { type: 'visibility', visible } } <- extension
 *   { type: 'hostEvent', event: { type: 'focusRepo', path } }     <- extension
 *
 * The failure payload is the exact serialized `GitError` from `git-core`; it
 * is rejected as-is so the shared UI can render its friendly/hint/details
 * fields exactly as the desktop host does.
 */
import { isPullStrategy } from './components/pullStrategy';
import type { GitError } from './types';
import type { HostBridge, HostConfig, HostEvent } from './host';

/** Minimal subset of the VS Code Webview API used by the UI. */
export interface VsCodeApi {
  postMessage(message: unknown): void;
  getState<T extends Record<string, unknown>>(): T | undefined;
  setState(state: Record<string, unknown>): void;
}

interface MessageEventLike {
  data: unknown;
}

type MessageListener = (event: MessageEventLike) => void;

/** Only `addEventListener`/`removeEventListener` are needed from `window`. */
export interface MessagePortLike {
  addEventListener(type: 'message', listener: MessageListener): void;
  removeEventListener(type: 'message', listener: MessageListener): void;
}

export interface VsCodeHostOptions {
  /** Overridable for tests; defaults to the webview's `acquireVsCodeApi()`. */
  getVsCodeApi?: () => VsCodeApi;
  /** Overridable for tests; defaults to the webview `window`. */
  getMessagePort?: () => MessagePortLike;
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(reason: unknown): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object';
}

/** `postMessage` normally carries an object, but tolerate JSON strings too. */
function messageData(value: unknown): Record<string, unknown> | null {
  if (isRecord(value)) return value;
  if (typeof value === 'string' && value.trimStart().startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(value);
      return isRecord(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }
  return null;
}

/** Copy only the recognized, finite numeric config fields from a host event. */
function configFrom(value: Record<string, unknown>): HostConfig {
  const config: HostConfig = {};
  if (typeof value.pageSize === 'number' && Number.isFinite(value.pageSize)) {
    config.pageSize = value.pageSize;
  }
  if (
    typeof value.pollIntervalSeconds === 'number' &&
    Number.isFinite(value.pollIntervalSeconds)
  ) {
    config.pollIntervalSeconds = value.pollIntervalSeconds;
  }
  if (typeof value.defaultHistoryScope === 'string') {
    config.defaultHistoryScope = value.defaultHistoryScope;
  }
  // GIT-91: ignore an unknown strategy so a stale/invalid host setting cannot
  // override a valid value already held by the UI.
  if (isPullStrategy(value.defaultPullStrategy)) {
    config.defaultPullStrategy = value.defaultPullStrategy;
  }
  return config;
}

/**
 * Accept the documented `{ type: 'hostEvent', event: ... }` envelope as well
 * as a bare `{ type: 'workspaceFolders', folders }` message so the extension
 * can push events without an extra wrapper.
 */
function hostEventFrom(data: Record<string, unknown>): HostEvent | null {
  const candidate =
    data.type === 'hostEvent' && isRecord(data.event) ? data.event : data;
  if (candidate.type === 'workspaceFolders' || candidate.type === 'initialWorkspaceFolders') {
    const rawFolders = candidate.folders ?? candidate.paths;
    if (!Array.isArray(rawFolders)) return null;
    const folders = rawFolders
      .filter(
        (folder): folder is string =>
          typeof folder === 'string' && folder.trim().length > 0,
      )
      .map((folder) => folder.trim());
    return { type: 'workspaceFolders', folders };
  }
  if (candidate.type === 'visibility') {
    return typeof candidate.visible === 'boolean'
      ? { type: 'visibility', visible: candidate.visible }
      : null;
  }
  if (candidate.type === 'config' && isRecord(candidate.config)) {
    const config = configFrom(candidate.config);
    // Ignore an event with no recognized fields so a malformed message cannot
    // reset the UI's effective config to an empty object.
    return Object.keys(config).length > 0 ? { type: 'config', config } : null;
  }
  if (candidate.type === 'focusRepo' && typeof candidate.path === 'string') {
    const path = candidate.path.trim();
    return path ? { type: 'focusRepo', path } : null;
  }
  return null;
}

/**
 * Create a VS Code bridge. A fresh instance is used in unit tests with fake
 * dependencies; the exported `host` below is the singleton used at runtime.
 */
export function createVsCodeHost(options: VsCodeHostOptions = {}): HostBridge {
  const acquire = options.getVsCodeApi ?? (() => {
    const global = globalThis as { acquireVsCodeApi?: () => VsCodeApi };
    if (!global.acquireVsCodeApi) throw new Error('acquireVsCodeApi is unavailable.');
    return global.acquireVsCodeApi();
  });

  // `acquireVsCodeApi()` may only be called once per webview; memoize it.
  let api: VsCodeApi | null = null;
  const vscode = (): VsCodeApi => (api ??= acquire());

  const pendingRpc = new Map<number, PendingRequest>();
  const pendingDialogs = new Map<number, PendingRequest>();
  const listeners = new Set<(event: HostEvent) => void>();
  let lastWorkspaceFolders: Extract<HostEvent, { type: 'workspaceFolders' }> | undefined;
  let lastConfig: Extract<HostEvent, { type: 'config' }> | undefined;
  let lastVisibility: Extract<HostEvent, { type: 'visibility' }> | undefined;
  let lastFocusRepo: Extract<HostEvent, { type: 'focusRepo' }> | undefined;
  let nextId = 1;

  const emit = (event: HostEvent): void => {
    // All host events are replayable: the extension pushes them on `{ ready }`
    // which can arrive before React mounts a subscriber.
    if (event.type === 'workspaceFolders') lastWorkspaceFolders = event;
    else if (event.type === 'config') lastConfig = event;
    else if (event.type === 'visibility') lastVisibility = event;
    else if (event.type === 'focusRepo') lastFocusRepo = event;
    for (const listener of listeners) listener(event);
  };

  const onMessage = (event: MessageEventLike): void => {
    const data = messageData(event.data);
    if (!data || typeof data.id !== 'number') {
      const hostEvent = data ? hostEventFrom(data) : null;
      if (hostEvent) emit(hostEvent);
      return;
    }

    if (data.type === 'rpcResult') {
      const request = pendingRpc.get(data.id);
      if (!request) return;
      pendingRpc.delete(data.id);
      if (data.ok === true) {
        request.resolve(data.result);
      } else {
        // Reject with the serialized GitError itself, not a wrapper Error.
        request.reject(data.error ?? new Error('Git command failed.'));
      }
      return;
    }

    if (data.type === 'openDirectoryDialogResult') {
      const request = pendingDialogs.get(data.id);
      if (!request) return;
      pendingDialogs.delete(data.id);
      if (data.ok === false) {
        request.reject(data.error ?? new Error('Could not open the folder picker.'));
        return;
      }
      const selection = data.path ?? data.folder ?? data.selection;
      request.resolve(
        typeof selection === 'string' && selection.trim() ? selection : null,
      );
      return;
    }

    const hostEvent = hostEventFrom(data);
    if (hostEvent) emit(hostEvent);
  };

  const post = (message: Record<string, unknown>): void => {
    vscode().postMessage(message);
  };

  /** Shared implementation behind openDirectoryDialog and pickRepoDirectory. */
  const openDirectory = (title = 'Open Git repository'): Promise<string | null> => {
    const id = nextId++;
    return new Promise<string | null>((resolve, reject) => {
      pendingDialogs.set(id, { resolve, reject });
      try {
        post({ type: 'openDirectoryDialog', id, title });
      } catch (error) {
        pendingDialogs.delete(id);
        reject(error);
      }
    });
  };

  const port = (options.getMessagePort ?? (() => {
    const global = globalThis as { window?: MessagePortLike };
    if (!global.window) throw new Error('window is unavailable.');
    return global.window;
  }))();
  port.addEventListener('message', onMessage);

  // Announce readiness as soon as the listener is in place. The extension can
  // then push workspace folders immediately instead of retrying on a timer.
  // One bridge instance announces once; the runtime `host` is a singleton.
  post({ type: 'ready' });

  return {
    kind: 'vscode',
    // GIT-99: the editor's own light/dark/high-contrast theme owns the palette.
    supportsThemeSwitcher: false,
    // GIT-105: VS Code updates extensions via the Marketplace, not Tauri.
    supportsAutoUpdate: false,

    invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
      const id = nextId++;
      return new Promise<T>((resolve, reject) => {
        pendingRpc.set(id, {
          resolve: resolve as (value: unknown) => void,
          reject,
        });
        try {
          post({ type: 'rpc', id, method: command, params: args ?? {} });
        } catch (error) {
          pendingRpc.delete(id);
          reject(error);
        }
      });
    },

    openDirectoryDialog(title?: string): Promise<string | null> {
      return openDirectory(title);
    },

    pickRepoDirectory(title = 'Choose repository folder'): Promise<string | null> {
      return openDirectory(title);
    },

    getStoredValue(key: string): string | null {
      const state = vscode().getState<Record<string, unknown>>() ?? {};
      const value = state[key];
      return typeof value === 'string' ? value : null;
    },

    setStoredValue(key: string, value: string): void {
      const state = { ...(vscode().getState<Record<string, unknown>>() ?? {}) };
      state[key] = value;
      vscode().setState(state);
    },

    subscribeHostEvents(listener: (event: HostEvent) => void): () => void {
      listeners.add(listener);
      // The extension may push folders/config/visibility before React has
      // mounted: replay every known event so a late subscriber sees them.
      // Config and visibility go first so workspace tabs auto-open with the
      // configured page size/scope and never poll while the panel is hidden;
      // focusRepo goes last so it wins over initial tab selection.
      if (lastConfig) listener(lastConfig);
      if (lastVisibility) listener(lastVisibility);
      if (lastWorkspaceFolders) listener(lastWorkspaceFolders);
      if (lastFocusRepo) listener(lastFocusRepo);
      return () => {
        listeners.delete(listener);
      };
    },

    async openFileInEditor(
      repoPath: string,
      relativePath: string,
      line?: number,
    ): Promise<void> {
      post({
        type: 'openFileInEditor',
        repoPath,
        relativePath,
        ...(line === undefined ? {} : { line }),
      });
    },

    openSettings(): void {
      post({ type: 'openSettings' });
    },
  };
}

/** Re-exported so consumers can narrow a rejected error without importing core. */
export type HostGitError = GitError;

// Defer touching `window`/`acquireVsCodeApi` until the UI first uses the host.
// Importing this module (e.g. in a Node test) must have no side effects.
let singleton: HostBridge | null = null;
const instance = (): HostBridge => (singleton ??= createVsCodeHost());

export const host: HostBridge = {
  kind: 'vscode',
  supportsThemeSwitcher: false,
  supportsAutoUpdate: false,
  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    return instance().invoke<T>(command, args);
  },
  openDirectoryDialog(title?: string): Promise<string | null> {
    return instance().openDirectoryDialog(title);
  },
  pickRepoDirectory(title?: string): Promise<string | null> {
    return instance().pickRepoDirectory(title);
  },
  getStoredValue(key: string): string | null {
    return instance().getStoredValue(key);
  },
  setStoredValue(key: string, value: string): void {
    instance().setStoredValue(key, value);
  },
  subscribeHostEvents(listener: (event: HostEvent) => void): () => void {
    const bridge = instance();
    return bridge.subscribeHostEvents?.(listener) ?? (() => {});
  },
  openFileInEditor(repoPath: string, relativePath: string, line?: number): Promise<void> {
    return instance().openFileInEditor?.(repoPath, relativePath, line) ?? Promise.resolve();
  },
  openSettings(): void {
    instance().openSettings?.();
  },
};

export default host;
