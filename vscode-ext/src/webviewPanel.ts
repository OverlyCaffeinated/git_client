/**
 * Singleton WebviewPanel hosting the shared React UI for the VS Code extension.
 *
 * The message names below are the ones in `ui/src/host-vscode.ts`:
 *   webview → extension: { type: 'rpc', id, method, params }
 *                        { type: 'openDirectoryDialog', id, title }
 *                        { type: 'ready' }
 *                        { type: 'openFileInEditor', repoPath, relativePath, line? }
 *                        { type: 'openSettings' }
 *   extension → webview: { type: 'rpcResult', id, ok, result | error }
 *                        { type: 'openDirectoryDialogResult', id, ok, path | error }
 *                        { type: 'hostEvent', event: { type: 'workspaceFolders', folders } }
 *                        { type: 'hostEvent', event: { type: 'config', config } }
 *                        { type: 'hostEvent', event: { type: 'visibility', visible } }
 *                        { type: 'hostEvent', event: { type: 'focusRepo', path } }
 */
import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isInsideRealRoot, resolveRepoFile } from './pathSafety';
import { RpcClient } from './rpcClient';

const VIEW_TYPE = 'overlyCaffeinatedGit.client';
const VIEW_TITLE = 'Overly Caffeinated Git';
/** Settings namespace contributed in package.json (GIT-65). */
const CONFIG_SECTION = 'overlyCaffeinatedGit';
/** GIT-91: the pull strategy setting lives in its own contributed namespace. */
const PULL_CONFIG_SECTION = 'gitClient';

export type PullStrategySetting = 'default' | 'merge' | 'rebase' | 'ff-only';
const PULL_STRATEGIES: readonly PullStrategySetting[] = [
  'default',
  'merge',
  'rebase',
  'ff-only',
];

function pullStrategy(value: unknown): PullStrategySetting {
  return typeof value === 'string' && PULL_STRATEGIES.includes(value as PullStrategySetting)
    ? (value as PullStrategySetting)
    : 'default';
}

/** The exact config shape the shared UI consumes. */
export interface ExtensionConfig {
  pageSize: number;
  pollIntervalSeconds: number;
  defaultHistoryScope: 'currentBranch' | 'allBranches';
  defaultPullStrategy: PullStrategySetting;
}

function clampSetting(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.min(max, Math.max(min, Math.round(value)))
    : fallback;
}

/** Read and validate VS Code settings, mirroring the manifest bounds. */
export function readConfiguration(): ExtensionConfig {
  const settings = vscode.workspace.getConfiguration(CONFIG_SECTION);
  const pullSettings = vscode.workspace.getConfiguration(PULL_CONFIG_SECTION);
  const scope = settings.get<string>('defaultHistoryScope');
  return {
    pageSize: clampSetting(settings.get<number>('pageSize'), 1000, 100, 5000),
    pollIntervalSeconds: clampSetting(settings.get<number>('pollIntervalSeconds'), 5, 0, 300),
    defaultHistoryScope: scope === 'allBranches' ? 'allBranches' : 'currentBranch',
    // The gitClient setting is authoritative; the extension-local key is a
    // compatibility fallback for older workspaces.
    defaultPullStrategy: pullStrategy(
      pullSettings.get<string>('defaultPullStrategy') ??
        settings.get<string>('defaultPullStrategy'),
    ),
  };
}

interface GitErrorLike {
  kind: string;
  message: string;
  hint: string | null;
  details: string | null;
  friendly: string;
}

interface WebviewAssets {
  /** Segments below `media/` where the bundle was found (`['assets']` or `[]`). */
  relativeDir: string[];
  script: string;
  style?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object';
}

/** Normalize errors into the GitError shape the shared UI renders. */
function asGitError(error: unknown): GitErrorLike {
  if (
    isRecord(error) &&
    typeof error.kind === 'string' &&
    typeof error.message === 'string'
  ) {
    return {
      kind: error.kind,
      message: error.message,
      hint: typeof error.hint === 'string' ? error.hint : null,
      details: typeof error.details === 'string' ? error.details : null,
      friendly: typeof error.friendly === 'string' ? error.friendly : error.message,
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { kind: 'other', message, hint: null, details: null, friendly: message };
}

/** Vite hashes its bundles, so discover the built JS/CSS on disk each load. */
function findAssets(mediaDir: string): WebviewAssets {
  // Return the directory we actually scanned so buildHtml can build matching
  // URIs instead of hardcoding `assets` for the fallback case.
  const relativeDir = existsSync(join(mediaDir, 'assets')) ? ['assets'] : [];
  const dir = join(mediaDir, ...relativeDir);
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name);
  const script = files.find((file) => file.endsWith('.js'));
  if (!script) {
    throw new Error(
      `Bundled webview JS not found in ${dir}. Run "npm --prefix ui run build:vscode" and "npm --prefix vscode-ext run build".`,
    );
  }
  return { relativeDir, script, style: files.find((file) => file.endsWith('.css')) };
}

/** True for a folder that is itself (or lies inside) a Git work tree. */
export function isInsideGitRepository(folderPath: string): boolean {
  try {
    let current = resolve(folderPath);
    while (true) {
      // `.git` is a directory for normal repos and a file for worktrees/submodules.
      if (existsSync(join(current, '.git'))) return true;
      const parent = dirname(current);
      if (parent === current) return false;
      current = parent;
    }
  } catch {
    return false;
  }
}

/** Deduplicated workspace folders that are Git repositories (GIT-56 / GIT-107). */
export function workspaceGitFolders(): string[] {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const folder of folders) {
    const path = folder.uri.fsPath;
    if (seen.has(path) || !isInsideGitRepository(path)) continue;
    seen.add(path);
    paths.push(path);
  }
  return paths;
}

export class GitClientPanel {
  private static current: GitClientPanel | undefined;

  private readonly panel: vscode.WebviewPanel;
  private readonly mediaUri: vscode.Uri;
  private readonly rpc: RpcClient;
  private readonly disposables: vscode.Disposable[] = [];
  private disposed = false;
  /** GIT-107: repository requested by the sidebar, sent after `ready`. */
  private pendingFocusPath: string | null = null;
  private readyReceived = false;

  private constructor(extensionUri: vscode.Uri, rpc: RpcClient, repoPath?: string) {
    this.rpc = rpc;
    this.pendingFocusPath = repoPath?.trim() || null;
    this.mediaUri = vscode.Uri.joinPath(extensionUri, 'media');

    this.panel = vscode.window.createWebviewPanel(
      VIEW_TYPE,
      VIEW_TITLE,
      vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [this.mediaUri],
      },
    );
    this.panel.webview.onDidReceiveMessage(
      (message: unknown) => void this.onMessage(message),
      undefined,
      this.disposables,
    );
    this.panel.onDidDispose(() => this.onPanelDisposed(), undefined, this.disposables);
    // `retainContextWhenHidden` keeps the webview JS alive in the background,
    // so the UI must be told explicitly when to pause/resume polling (GIT-65).
    this.panel.onDidChangeViewState(
      (event) => this.sendVisibility(event.webviewPanel.visible),
      undefined,
      this.disposables,
    );
    // Setting changes are pushed live; the UI does not need a reload.
    vscode.workspace.onDidChangeConfiguration(
      (event) => {
        if (
          event.affectsConfiguration(CONFIG_SECTION) ||
          event.affectsConfiguration(PULL_CONFIG_SECTION)
        ) {
          this.sendConfig();
        }
      },
      undefined,
      this.disposables,
    );
    this.panel.webview.html = this.buildHtml();
    // Workspace folders are pushed when the UI posts `{ type: 'ready' }` (see
    // the `case 'ready'` handler) — no blind startup retries needed.
  }

  /** Create the panel or bring the existing one to the foreground. */
  static show(extensionUri: vscode.Uri, rpc: RpcClient, repoPath?: string): GitClientPanel {
    if (GitClientPanel.current) {
      GitClientPanel.current.panel.reveal(vscode.ViewColumn.One);
      GitClientPanel.current.focusRepo(repoPath);
      return GitClientPanel.current;
    }
    const panel = new GitClientPanel(extensionUri, rpc, repoPath);
    GitClientPanel.current = panel;
    return panel;
  }

  /** Ask the UI to select a specific repository once (or as soon as it is ready). */
  private focusRepo(repoPath?: string): void {
    const path = repoPath?.trim();
    if (!path) return;
    if (this.readyReceived) this.sendFocusRepo(path);
    else this.pendingFocusPath = path;
  }

  private sendFocusRepo(path: string): void {
    this.post({ type: 'hostEvent', event: { type: 'focusRepo', path } });
  }

  /** Dispose the singleton when the extension deactivates. */
  static disposeCurrent(): void {
    GitClientPanel.current?.dispose();
  }

  private buildHtml(): string {
    const assets = findAssets(this.mediaUri.fsPath);
    const webview = this.panel.webview;
    const scriptUri = webview.asWebviewUri(
      vscode.Uri.joinPath(this.mediaUri, ...assets.relativeDir, assets.script),
    );
    const styleUri = assets.style
      ? webview.asWebviewUri(
          vscode.Uri.joinPath(this.mediaUri, ...assets.relativeDir, assets.style),
        )
      : undefined;
    const nonce = randomBytes(16).toString('base64');
    // CSP directives require single quotes; double quotes would terminate the
    // surrounding `content="..."` HTML attribute and produce an invalid policy.
    const csp = [
      `default-src 'none';`,
      `style-src ${webview.cspSource} 'unsafe-inline';`,
      `script-src 'nonce-${nonce}';`,
      `img-src ${webview.cspSource} data:;`,
      `font-src ${webview.cspSource} data:;`,
    ].join(' ');

    return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="${csp}" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${VIEW_TITLE}</title>
    ${styleUri ? `<link rel="stylesheet" href="${styleUri}" />` : ''}
  </head>
  <body>
    <div id="root"></div>
    <script type="module" nonce="${nonce}" src="${scriptUri}"></script>
  </body>
</html>`;
  }

  private async onMessage(message: unknown): Promise<void> {
    if (!isRecord(message)) return;

    switch (message.type) {
      case 'rpc': {
        const id = message.id;
        const method = message.method;
        if (typeof id !== 'number' || typeof method !== 'string') return;
        const params = isRecord(message.params) ? message.params : {};
        try {
          const result = await this.rpc.call(method, params);
          this.post({ type: 'rpcResult', id, ok: true, result });
        } catch (error) {
          this.post({ type: 'rpcResult', id, ok: false, error: asGitError(error) });
        }
        return;
      }
      case 'openDirectoryDialog': {
        const id = message.id;
        if (typeof id !== 'number') return;
        const title = typeof message.title === 'string' ? message.title : undefined;
        try {
          const selection = await vscode.window.showOpenDialog({
            canSelectFolders: true,
            canSelectFiles: false,
            canSelectMany: false,
            ...(title ? { title } : {}),
          });
          this.post({
            type: 'openDirectoryDialogResult',
            id,
            ok: true,
            path: selection?.[0]?.fsPath ?? null,
          });
        } catch (error) {
          this.post({
            type: 'openDirectoryDialogResult',
            id,
            ok: false,
            error: asGitError(error),
          });
        }
        return;
      }
      case 'ready': {
        // Settings and visibility must land before workspace folders so
        // auto-opened tabs use the configured page size/scope and do not poll
        // while the panel is hidden. focusRepo goes last so it wins over the
        // initial first-tab selection.
        this.readyReceived = true;
        this.sendConfig();
        this.sendVisibility(this.panel.visible);
        this.sendWorkspaceFolders();
        if (this.pendingFocusPath) {
          this.sendFocusRepo(this.pendingFocusPath);
          this.pendingFocusPath = null;
        }
        return;
      }
      case 'openFileInEditor': {
        void this.openFile(message);
        return;
      }
      case 'openSettings': {
        void vscode.commands
          .executeCommand('workbench.action.openSettings', CONFIG_SECTION)
          .then(undefined, () => undefined);
        return;
      }
      default:
        return;
    }
  }

  private sendWorkspaceFolders(): void {
    this.post({
      type: 'hostEvent',
      event: { type: 'workspaceFolders', folders: workspaceGitFolders() },
    });
  }

  /** Push the current VS Code settings to the shared UI. */
  private sendConfig(): void {
    this.post({
      type: 'hostEvent',
      event: { type: 'config', config: readConfiguration() },
    });
  }

  /** Tell the UI whether polling should be active for this webview. */
  private sendVisibility(visible: boolean): void {
    this.post({
      type: 'hostEvent',
      event: { type: 'visibility', visible },
    });
  }

  private async openFile(message: Record<string, unknown>): Promise<void> {
    const { repoPath, relativePath } = message;
    const refused = `${VIEW_TITLE}: refused to open a file outside the repository.`;
    // Reject traversal (../), absolute paths and malformed messages before any
    // VS Code API call — the webview must only open files inside the repo root.
    const rootPath = typeof repoPath === 'string' ? repoPath : null;
    const filePath =
      rootPath && typeof relativePath === 'string'
        ? resolveRepoFile(rootPath, relativePath)
        : null;
    if (!filePath || !rootPath) {
      void vscode.window.showWarningMessage(refused);
      return;
    }

    // `resolveRepoFile` only checks the lexical path. A symlink inside the repo
    // can point anywhere on disk, so resolve both sides and compare the real
    // paths before opening a document. Open the resolved target so the file we
    // checked is the file VS Code receives.
    let realTarget: string;
    try {
      realTarget = realpathSync(filePath);
      if (!isInsideRealRoot(realpathSync(rootPath), realTarget)) {
        void vscode.window.showWarningMessage(refused);
        return;
      }
    } catch {
      void vscode.window.showWarningMessage(refused);
      return;
    }

    try {
      const uri = vscode.Uri.file(realTarget);
      const document = await vscode.workspace.openTextDocument(uri);
      const editor = await vscode.window.showTextDocument(document);
      const line = message.line;
      // A fractional/NaN line would make `Position` throw (e.g. 0.5 -> -0.5).
      // Only finite, 1-based integers are accepted; floor before converting.
      if (typeof line === 'number' && Number.isFinite(line) && line >= 1) {
        const position = new vscode.Position(Math.floor(line) - 1, 0);
        editor.selection = new vscode.Selection(position, position);
        editor.revealRange(new vscode.Range(position, position));
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      void vscode.window.showWarningMessage(`${VIEW_TITLE}: could not open file — ${detail}`);
    }
  }

  private post(message: Record<string, unknown>): void {
    if (this.disposed) return;
    void this.panel.webview.postMessage(message).then(undefined, () => undefined);
  }

  private onPanelDisposed(): void {
    if (GitClientPanel.current === this) GitClientPanel.current = undefined;
    this.disposeResources();
  }

  private disposeResources(): void {
    if (this.disposed) return;
    this.disposed = true;
    // `dispose()` tears down `onDidDispose` before VS Code fires it, so the
    // singleton must be cleared here too or a later `show()` reveals a dead panel.
    if (GitClientPanel.current === this) GitClientPanel.current = undefined;
    while (this.disposables.length) this.disposables.pop()?.dispose();
  }

  dispose(): void {
    this.disposeResources();
    this.panel.dispose();
  }
}
