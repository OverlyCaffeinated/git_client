/**
 * Minimal `vscode` stand-in used only by the bundled webviewPanel tests.
 *
 * The production build leaves `vscode` external (VS Code injects it). For unit
 * tests esbuild remaps `vscode` to this file via `--alias`, so no extension host
 * is needed to exercise the panel's HTML, asset paths and singleton lifecycle.
 */
import { EventEmitter } from 'node:events';
import { join } from 'node:path';

type Listener = (...args: any[]) => void;
type Disposable = { dispose(): void };

export const ViewColumn = { One: 1 };

export class Position {
  constructor(
    readonly line: number,
    readonly character: number,
  ) {}
}
export class Selection {
  constructor(
    readonly anchor: Position,
    readonly active: Position,
  ) {}
}
export class Range {
  constructor(
    readonly start: Position,
    readonly end: Position,
  ) {}
}

class UriValue {
  constructor(readonly fsPath: string) {}
  toString(): string {
    return `vscode-webview://root${this.fsPath.replace(/\\/g, '/')}`;
  }
}

export const Uri = {
  file(path: string): UriValue {
    return new UriValue(path);
  },
  joinPath(base: { fsPath: string }, ...segments: string[]): UriValue {
    return new UriValue(join(base.fsPath, ...segments));
  },
};

export class FakeWebview {
  cspSource = 'vscode-webview://root';
  html = '';
  options: { enableScripts?: boolean } = {};
  readonly posted: Record<string, unknown>[] = [];
  private readonly messages = new EventEmitter();

  asWebviewUri(uri: { fsPath: string }): UriValue {
    return new UriValue(uri.fsPath);
  }

  postMessage(message: unknown): Promise<void> {
    this.posted.push(message as Record<string, unknown>);
    return Promise.resolve();
  }

  onDidReceiveMessage(
    listener: Listener,
    _thisArg?: unknown,
    disposables?: Disposable[],
  ): Disposable {
    this.messages.on('message', listener);
    const disposable = { dispose: () => this.messages.off('message', listener) };
    disposables?.push(disposable);
    return disposable;
  }

  /** Test helper: deliver a message from the webview to the extension. */
  fire(data: unknown): void {
    this.messages.emit('message', data);
  }
}

export class FakePanel {
  readonly webview = new FakeWebview();
  readonly revealed: unknown[] = [];
  disposed = false;
  visible = true;
  private readonly onDispose = new EventEmitter();
  private readonly onViewState = new EventEmitter();

  onDidDispose(listener: Listener, _thisArg?: unknown, disposables?: Disposable[]): Disposable {
    this.onDispose.on('dispose', listener);
    const disposable = { dispose: () => this.onDispose.off('dispose', listener) };
    disposables?.push(disposable);
    return disposable;
  }

  onDidChangeViewState(
    listener: Listener,
    _thisArg?: unknown,
    disposables?: Disposable[],
  ): Disposable {
    this.onViewState.on('viewState', listener);
    const disposable = { dispose: () => this.onViewState.off('viewState', listener) };
    disposables?.push(disposable);
    return disposable;
  }

  /** Test helper: change visibility and fire the VS Code view-state event. */
  setVisible(visible: boolean): void {
    this.visible = visible;
    this.onViewState.emit('viewState', { webviewPanel: this });
  }

  reveal(column?: unknown): void {
    this.revealed.push(column);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.onDispose.emit('dispose');
  }
}

export class FakeWebviewView {
  readonly webview = new FakeWebview();
  visible = true;
  disposed = false;
  private readonly onDispose = new EventEmitter();
  private readonly onVisibility = new EventEmitter();

  onDidDispose(listener: Listener, _thisArg?: unknown, disposables?: Disposable[]): Disposable {
    this.onDispose.on('dispose', listener);
    const disposable = { dispose: () => this.onDispose.off('dispose', listener) };
    disposables?.push(disposable);
    return disposable;
  }

  onDidChangeVisibility(
    listener: Listener,
    _thisArg?: unknown,
    disposables?: Disposable[],
  ): Disposable {
    this.onVisibility.on('visibility', listener);
    const disposable = { dispose: () => this.onVisibility.off('visibility', listener) };
    disposables?.push(disposable);
    return disposable;
  }

  setVisible(visible: boolean): void {
    this.visible = visible;
    this.onVisibility.emit('visibility');
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.onDispose.emit('dispose');
  }
}

export interface FakeEditor {
  selection: unknown;
  readonly revealed: unknown[];
  revealRange(range: unknown): void;
}

export const window = {
  panels: [] as FakePanel[],
  views: [] as FakeWebviewView[],
  registeredViews: new Map<string, { provider: unknown; options?: unknown }>(),
  warnings: [] as string[],
  editors: [] as FakeEditor[],
  registeredViewProviders: new Map<string, unknown>(),
  createOutputChannel(): { dispose(): void } {
    return { dispose: () => undefined };
  },
  registerWebviewViewProvider(id: string, provider: unknown, options?: unknown): Disposable {
    window.registeredViews.set(id, { provider, options });
    window.registeredViewProviders.set(id, provider);
    return { dispose: () => window.registeredViews.delete(id) };
  },
  createWebviewPanel(): FakePanel {
    const panel = new FakePanel();
    window.panels.push(panel);
    return panel;
  },
  showOpenDialog(): Promise<undefined> {
    return Promise.resolve(undefined);
  },
  showWarningMessage(message?: string): Promise<undefined> {
    if (message) window.warnings.push(message);
    return Promise.resolve(undefined);
  },
  showTextDocument(): Promise<FakeEditor> {
    const editor: FakeEditor = {
      selection: undefined,
      revealed: [],
      revealRange(range: unknown) {
        this.revealed.push(range);
      },
    };
    window.editors.push(editor);
    return Promise.resolve(editor);
  },
};

const configurationChanged = new EventEmitter();
const workspaceFoldersChanged = new EventEmitter();

export const workspace = {
  workspaceFolders: undefined as unknown,
  opened: [] as string[],
  /** Flat settings map read by `getConfiguration(section).get(key)`. */
  configuration: {} as Record<string, unknown>,
  onDidChangeWorkspaceFolders(
    listener: Listener,
    _thisArg?: unknown,
    disposables?: Disposable[],
  ): Disposable {
    workspaceFoldersChanged.on('change', listener);
    const disposable = { dispose: () => workspaceFoldersChanged.off('change', listener) };
    disposables?.push(disposable);
    return disposable;
  },
  changeWorkspaceFolders(): void {
    workspaceFoldersChanged.emit('change');
  },
  onDidChangeConfiguration(
    listener: Listener,
    _thisArg?: unknown,
    disposables?: Disposable[],
  ): Disposable {
    configurationChanged.on('change', listener);
    const disposable = { dispose: () => configurationChanged.off('change', listener) };
    disposables?.push(disposable);
    return disposable;
  },
  getConfiguration(_section?: string) {
    return {
      get<T>(key: string): T | undefined {
        return workspace.configuration[key] as T | undefined;
      },
    };
  },
  /** Test helper: fire a settings change affecting `section`. */
  changeConfiguration(section: string): void {
    configurationChanged.emit('change', {
      affectsConfiguration: (candidate: string) => candidate.startsWith(section),
    });
  },
  openTextDocument(uri: { fsPath: string }): Promise<unknown> {
    workspace.opened.push(uri.fsPath);
    return Promise.resolve({});
  },
};

export const commands = {
  executed: [] as { command: string; args: unknown[] }[],
  registerCommand(command: string, _callback: (...args: unknown[]) => unknown): Disposable {
    return { dispose: () => undefined };
  },
  executeCommand(command: string, ...args: unknown[]): Promise<undefined> {
    commands.executed.push({ command, args });
    return Promise.resolve(undefined);
  },
};

export const ExtensionMode = { Development: 1 };
