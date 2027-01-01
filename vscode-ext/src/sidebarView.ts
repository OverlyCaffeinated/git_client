/**
 * GIT-107: VS Code sidebar (Activity Bar) view for the extension.
 *
 * Renders a compact, theme-aware repository dashboard in the primary side bar
 * and opens the full shared React UI in an editor panel when the user selects a
 * repository or clicks "Open Full View". The sidebar stays small and responsive
 * instead of squeezing the three-pane desktop layout into ~300px.
 *
 * The static HTML shell is loaded once; refresh results are delivered via
 * `postMessage` so scroll/focus survive updates even with
 * `retainContextWhenHidden: true`.
 *
 * Messages (webview → extension):
 *   { type: 'ready' | 'refresh' | 'openFullView' }
 *   { type: 'openRepo', path }
 * Messages (extension → webview):
 *   { type: 'repos', repos: SidebarRepo[] }
 */
import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { basename } from 'node:path';
import type { RpcClient } from './rpcClient';
import { workspaceGitFolders } from './webviewPanel';

export const SIDEBAR_VIEW_ID = 'overlyCaffeinatedGit.sidebar';
const OPEN_COMMAND = 'overlyCaffeinatedGit.open';

/** Wire-safe row model posted to the sidebar webview. */
export interface SidebarRepo {
  path: string;
  name: string;
  head: string;
  sync: string;
  staged: number;
  unstaged: number;
  untracked: number;
  hasConflicts: boolean;
  operation: string | null;
  error?: string;
}

const OPERATION_LABELS: Record<string, string> = {
  merge: 'merge',
  rebase: 'rebase',
  cherryPick: 'cherry-pick',
  revert: 'revert',
};

function operationLabel(value: unknown): string | null {
  return typeof value === 'string' ? (OPERATION_LABELS[value] ?? value) : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object';
}

function count(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

/** Normalize an `open_repository` result (bare snapshot or wrapper) for the sidebar. */
export function asSidebarRepo(path: string, result: unknown, error?: string): SidebarRepo {
  const snap = isRecord(result) && isRecord(result.snapshot) ? result.snapshot : result;
  const head = isRecord(snap) && isRecord(snap.head) ? snap.head : null;
  const status = isRecord(snap) && isRecord(snap.status) ? snap.status : null;
  const name =
    isRecord(snap) && typeof snap.name === 'string' && snap.name.trim() ? snap.name : basename(path);
  if (error) {
    return {
      path,
      name,
      head: '',
      sync: '',
      staged: 0,
      unstaged: 0,
      untracked: 0,
      hasConflicts: false,
      operation: null,
      error,
    };
  }
  const branch = head && typeof head.branch === 'string' ? head.branch : null;
  const headText = head?.detached
    ? 'detached HEAD'
    : head?.unborn
      ? 'no commits yet'
      : branch ?? 'HEAD';
  const ahead = isRecord(snap) && typeof snap.ahead === 'number' ? snap.ahead : 0;
  const behind = isRecord(snap) && typeof snap.behind === 'number' ? snap.behind : 0;
  const sync = `${ahead > 0 ? `↑${ahead}` : ''}${behind > 0 ? `↓${behind}` : ''}`;
  return {
    path,
    name,
    head: headText,
    sync,
    staged: status ? count(status.staged) : 0,
    unstaged: status ? count(status.unstaged) : 0,
    untracked: status ? count(status.untracked) : 0,
    hasConflicts: !!status?.hasConflicts,
    operation: operationLabel(isRecord(snap) ? snap.operation : null),
  };
}

/** Static sidebar shell with strict per-load nonce CSP and safe DOM updates. */
export function buildSidebarHtml(nonce: string): string {
  const csp = `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';`;
  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta http-equiv="Content-Security-Policy" content="${csp}" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Overly Caffeinated Git</title>
    <style>
      body {
        margin: 0;
        padding: 10px;
        font-family: var(--vscode-font-family);
        font-size: var(--vscode-font-size);
        color: var(--vscode-foreground);
      }
      .header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 6px;
        margin-bottom: 10px;
      }
      .header h2 { margin: 0; font-size: 1em; font-weight: 600; }
      .header button {
        border: 1px solid var(--vscode-button-border, transparent);
        border-radius: 3px;
        padding: 3px 7px;
        background: var(--vscode-button-secondaryBackground, var(--vscode-button-background));
        color: var(--vscode-button-secondaryForeground, var(--vscode-button-foreground));
        cursor: pointer;
        font: inherit;
      }
      .header button:hover { filter: brightness(1.1); }
      .repo {
        display: flex;
        flex-direction: column;
        align-items: flex-start;
        gap: 4px;
        width: 100%;
        margin-bottom: 8px;
        padding: 8px 10px;
        text-align: left;
        border: 1px solid var(--vscode-panel-border, transparent);
        border-radius: 4px;
        background: var(--vscode-sideBar-background);
        color: inherit;
        font: inherit;
        cursor: pointer;
      }
      .repo:hover { background: var(--vscode-list-hoverBackground); }
      .repo-name { font-weight: 600; overflow: hidden; text-overflow: ellipsis; max-width: 100%; }
      .repo-head { color: var(--vscode-descriptionForeground); font-size: 0.9em; }
      .sync { margin-left: 6px; color: var(--vscode-textLink-foreground); }
      .repo-changes { display: flex; flex-wrap: wrap; gap: 4px; }
      .badge {
        border-radius: 3px;
        padding: 1px 5px;
        font-size: 0.85em;
        background: var(--vscode-badge-background);
        color: var(--vscode-badge-foreground);
      }
      .badge--staged { background: var(--vscode-testing-iconPassed, #2ea043); color: #fff; }
      .badge--warn { background: var(--vscode-editorWarning-foreground, #d29922); color: #fff; }
      .clean { color: var(--vscode-descriptionForeground); font-size: 0.85em; }
      .empty { color: var(--vscode-descriptionForeground); line-height: 1.5; }
    </style>
  </head>
  <body>
    <div class="header">
      <h2>Overly Caffeinated Git</h2>
      <div>
        <button type="button" data-action="refresh" title="Refresh repositories">Refresh</button>
        <button type="button" data-action="openFullView" title="Open the full Git Client view">Open Full View</button>
      </div>
    </div>
    <main class="repos" id="repos"><p class="empty">Loading repositories…</p></main>
    <script nonce="${nonce}">
      const api = acquireVsCodeApi();
      const root = document.getElementById('repos');

      function makeBadge(text, extraClass) {
        const badge = document.createElement('span');
        badge.className = extraClass ? 'badge ' + extraClass : 'badge';
        badge.textContent = text;
        return badge;
      }

      function renderRepos(repos) {
        root.replaceChildren();
        if (!repos.length) {
          const empty = document.createElement('p');
          empty.className = 'empty';
          empty.textContent = 'Open a Git repository in VS Code to see it here.';
          root.appendChild(empty);
          return;
        }
        for (const repo of repos) {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'repo';
          button.dataset.action = 'openRepo';
          button.dataset.path = repo.path;
          button.title = repo.path;

          const name = document.createElement('span');
          name.className = 'repo-name';
          name.textContent = repo.name;
          button.appendChild(name);

          const head = document.createElement('span');
          head.className = 'repo-head';
          head.textContent = repo.error ? '' : repo.head;
          if (!repo.error && repo.sync) {
            const sync = document.createElement('span');
            sync.className = 'sync';
            sync.textContent = repo.sync;
            head.appendChild(sync);
          }
          button.appendChild(head);

          const changes = document.createElement('span');
          changes.className = 'repo-changes';
          if (repo.error) {
            changes.appendChild(makeBadge(repo.error, 'badge--warn'));
          } else {
            if (repo.staged > 0) changes.appendChild(makeBadge(repo.staged + ' staged', 'badge--staged'));
            const others = repo.unstaged + repo.untracked;
            if (others > 0) changes.appendChild(makeBadge(others + ' changes'));
            if (repo.hasConflicts) changes.appendChild(makeBadge('conflicts', 'badge--warn'));
            if (repo.operation) changes.appendChild(makeBadge(repo.operation, 'badge--warn'));
            if (!changes.childNodes.length) {
              const clean = document.createElement('span');
              clean.className = 'clean';
              clean.textContent = 'clean';
              changes.appendChild(clean);
            }
          }
          button.appendChild(changes);
          root.appendChild(button);
        }
      }

      window.addEventListener('message', (event) => {
        const data = event.data;
        if (data && data.type === 'repos' && Array.isArray(data.repos)) renderRepos(data.repos);
      });
      document.addEventListener('click', (event) => {
        const target = event.target instanceof Element ? event.target.closest('[data-action]') : null;
        if (!target) return;
        api.postMessage({
          type: target.getAttribute('data-action'),
          path: target.getAttribute('data-path') || undefined,
        });
      });
    </script>
  </body>
</html>`;
}

export class GitClientSidebarView implements vscode.WebviewViewProvider {
  private view: vscode.WebviewView | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  /** Generation counter so overlapping refreshes cannot apply stale results. */
  private refreshGeneration = 0;

  constructor(private readonly rpc: RpcClient) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    // A re-resolve can happen before the previous view's onDidDispose fires;
    // clean up its listeners first so they never accumulate or clobber this one.
    this.dispose();
    this.view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.onDidReceiveMessage(
      (message: unknown) => void this.onMessage(message),
      undefined,
      this.disposables,
    );
    webviewView.onDidDispose(
      () => {
        if (this.view === webviewView) this.dispose();
      },
      undefined,
      this.disposables,
    );
    webviewView.onDidChangeVisibility(
      () => {
        if (webviewView.visible && this.view === webviewView) void this.refresh();
      },
      undefined,
      this.disposables,
    );
    vscode.workspace.onDidChangeWorkspaceFolders(
      () => {
        if (this.view === webviewView) void this.refresh();
      },
      undefined,
      this.disposables,
    );
    // Load the static shell once; subsequent updates go through postMessage.
    webviewView.webview.html = buildSidebarHtml(randomBytes(16).toString('base64'));
    void this.refresh();
  }

  /** Re-read workspace repositories and post them to the sidebar view. */
  async refresh(): Promise<void> {
    const gen = ++this.refreshGeneration;
    const view = this.view;
    if (!view) return;
    const repos: SidebarRepo[] = [];
    for (const path of workspaceGitFolders()) {
      if (gen !== this.refreshGeneration || this.view !== view) return;
      try {
        const result = await this.rpc.call('open_repository', {
          path,
          opts: { limit: 1, includeStatus: true },
        });
        if (gen !== this.refreshGeneration || this.view !== view) return;
        repos.push(asSidebarRepo(path, result));
      } catch (error) {
        if (gen !== this.refreshGeneration || this.view !== view) return;
        const detail = error instanceof Error ? error.message : '';
        repos.push(asSidebarRepo(path, null, 'unavailable' + (detail ? `: ${detail}` : '')));
      }
    }
    if (gen !== this.refreshGeneration || this.view !== view) return;
    void view.webview.postMessage({ type: 'repos', repos }).then(undefined, () => undefined);
  }

  private async onMessage(message: unknown): Promise<void> {
    if (!isRecord(message)) return;
    switch (message.type) {
      case 'ready':
      case 'refresh':
        await this.refresh();
        return;
      case 'openFullView':
        await vscode.commands.executeCommand(OPEN_COMMAND);
        return;
      case 'openRepo': {
        const repoPath =
          typeof message.path === 'string' && message.path.trim() ? message.path.trim() : undefined;
        await vscode.commands.executeCommand(OPEN_COMMAND, repoPath);
        return;
      }
      default:
        return;
    }
  }

  /** Public so extension deactivation can dispose workspace listeners. */
  dispose(): void {
    this.refreshGeneration += 1;
    this.view = undefined;
    while (this.disposables.length) this.disposables.pop()?.dispose();
  }
}
