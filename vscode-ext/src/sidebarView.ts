/**
 * GIT-107: VS Code sidebar (Activity Bar) view for the extension.
 *
 * Renders a compact, theme-aware repository dashboard in the primary side bar
 * and opens the full shared React UI in an editor panel when the user selects a
 * repository or clicks "Open Full View". The sidebar stays small and responsive
 * instead of squeezing the three-pane desktop layout into ~300px.
 *
 * Messages (webview → extension):
 *   { type: 'ready' | 'refresh' | 'openFullView' }
 *   { type: 'openRepo', path }
 */
import * as vscode from 'vscode';
import { randomBytes } from 'node:crypto';
import { basename } from 'node:path';
import type { RpcClient } from './rpcClient';
import { workspaceGitFolders } from './webviewPanel';

export const SIDEBAR_VIEW_ID = 'overlyCaffeinatedGit.sidebar';
const OPEN_COMMAND = 'overlyCaffeinatedGit.open';

interface SidebarRepo {
  path: string;
  name: string;
  branch: string | null;
  detached: boolean;
  unborn: boolean;
  ahead: number;
  behind: number;
  staged: number;
  unstaged: number;
  untracked: number;
  hasConflicts: boolean;
  operation: string | null;
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object';
}

function count(value: unknown): number {
  return Array.isArray(value) ? value.length : 0;
}

/** Normalize an `open_repository` snapshot into the compact sidebar model. */
function asSidebarRepo(path: string, result: unknown): SidebarRepo {
  const snap = isRecord(result) && isRecord(result.snapshot) ? result.snapshot : result;
  const head = isRecord(snap) && isRecord(snap.head) ? snap.head : null;
  const status = isRecord(snap) && isRecord(snap.status) ? snap.status : null;
  const name =
    isRecord(snap) && typeof snap.name === 'string' && snap.name.trim() ? snap.name : basename(path);
  const branch = head && typeof head.branch === 'string' ? head.branch : null;
  return {
    path,
    name,
    branch,
    detached: !!head?.detached,
    unborn: !!head?.unborn,
    ahead: isRecord(snap) && typeof snap.ahead === 'number' ? snap.ahead : 0,
    behind: isRecord(snap) && typeof snap.behind === 'number' ? snap.behind : 0,
    staged: status ? count(status.staged) : 0,
    unstaged: status ? count(status.unstaged) : 0,
    untracked: status ? count(status.untracked) : 0,
    hasConflicts: !!status?.hasConflicts,
    operation:
      isRecord(snap) && typeof snap.operation === 'string' ? snap.operation : null,
  };
}

function renderRepo(repo: SidebarRepo): string {
  const head = repo.detached
    ? 'detached HEAD'
    : repo.unborn
      ? 'no commits yet'
      : repo.branch ?? 'HEAD';
  const sync =
    (repo.ahead > 0 ? `<span class="sync">↑${repo.ahead}</span>` : '') +
    (repo.behind > 0 ? `<span class="sync">↓${repo.behind}</span>` : '');
  const changes: string[] = [];
  if (repo.staged > 0) changes.push(`<span class="badge badge--staged">${repo.staged} staged</span>`);
  if (repo.unstaged > 0 || repo.untracked > 0) {
    changes.push(`<span class="badge">${repo.unstaged + repo.untracked} changes</span>`);
  }
  if (repo.hasConflicts) changes.push('<span class="badge badge--warn">conflicts</span>');
  if (repo.operation) changes.push(`<span class="badge badge--warn">${escapeHtml(repo.operation)}</span>`);
  return `<button type="button" class="repo" data-action="openRepo" data-path="${escapeHtml(repo.path)}" title="${escapeHtml(repo.path)}">
    <span class="repo-name">${escapeHtml(repo.name)}</span>
    <span class="repo-head">${escapeHtml(head)}${sync}</span>
    <span class="repo-changes">${changes.join('') || '<span class="clean">clean</span>'}</span>
  </button>`;
}

/** Self-contained sidebar HTML: no external assets, strict per-load nonce CSP. */
export function buildSidebarHtml(repos: SidebarRepo[], nonce: string): string {
  const csp = `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';`;
  const list = repos.length
    ? repos.map(renderRepo).join('\n')
    : '<p class="empty">Open a Git repository in VS Code to see it here.</p>';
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
    <main class="repos">${list}</main>
    <script nonce="${nonce}">
      const api = acquireVsCodeApi();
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

  constructor(private readonly rpc: RpcClient) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.onDidReceiveMessage(
      (message: unknown) => void this.onMessage(message),
      undefined,
      this.disposables,
    );
    webviewView.onDidDispose(() => this.dispose(), undefined, this.disposables);
    webviewView.onDidChangeVisibility(
      () => {
        if (webviewView.visible) void this.refresh();
      },
      undefined,
      this.disposables,
    );
    vscode.workspace.onDidChangeWorkspaceFolders(
      () => void this.refresh(),
      undefined,
      this.disposables,
    );
    this.render([]);
    void this.refresh();
  }

  /** Re-read workspace repositories and update the sidebar view. */
  async refresh(): Promise<void> {
    if (!this.view) return;
    const repos: SidebarRepo[] = [];
    for (const path of workspaceGitFolders()) {
      try {
        const result = await this.rpc.call('open_repository', {
          path,
          opts: { limit: 1, includeStatus: true },
        });
        repos.push(asSidebarRepo(path, result));
      } catch {
        // A missing or broken repository must not break the sidebar: show the
        // folder anyway so the user can open the full UI to inspect the error.
        repos.push(asSidebarRepo(path, null));
      }
    }
    this.render(repos);
  }

  private render(repos: SidebarRepo[]): void {
    if (!this.view) return;
    const nonce = randomBytes(16).toString('base64');
    this.view.webview.html = buildSidebarHtml(repos, nonce);
  }

  private async onMessage(message: unknown): Promise<void> {
    if (!isRecord(message)) return;
    switch (message.type) {
      case 'ready':
      case 'refresh':
        await this.refresh();
        return;
      case 'openFullView':
      case 'openRepo':
        await vscode.commands.executeCommand(OPEN_COMMAND);
        return;
      default:
        return;
    }
  }

  private dispose(): void {
    this.view = undefined;
    while (this.disposables.length) this.disposables.pop()?.dispose();
  }
}
