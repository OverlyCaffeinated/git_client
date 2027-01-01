/** VS Code extension entry point for the shared Git client UI (GIT-56). */
import * as vscode from 'vscode';
import { RpcClient } from './rpcClient';
import { GitClientSidebarView, SIDEBAR_VIEW_ID } from './sidebarView';
import { GitClientPanel } from './webviewPanel';

let rpc: RpcClient | undefined;
let output: vscode.OutputChannel | undefined;

export function activate(context: vscode.ExtensionContext): void {
  output = vscode.window.createOutputChannel('Overly Caffeinated Git');
  context.subscriptions.push(output);

  rpc = new RpcClient({
    extensionPath: context.extensionUri.fsPath,
    logger: output,
  });
  context.subscriptions.push({ dispose: () => rpc?.dispose() });

  // GIT-107: register the Activity Bar sidebar webview alongside the full editor panel.
  const sidebarView = new GitClientSidebarView(rpc);
  context.subscriptions.push(
    sidebarView,
    vscode.window.registerWebviewViewProvider(
      SIDEBAR_VIEW_ID,
      sidebarView,
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('overlyCaffeinatedGit.open', (repoPath?: string) => {
      if (rpc) GitClientPanel.show(context.extensionUri, rpc, repoPath);
    }),
  );

  // F5 in Extension Development Host should land directly in the UI. Normal
  // installs stay passive until the command is invoked.
  if (context.extensionMode === vscode.ExtensionMode.Development) {
    void vscode.commands.executeCommand('overlyCaffeinatedGit.open');
  }
}

export function deactivate(): void {
  GitClientPanel.disposeCurrent();
  rpc?.dispose();
  rpc = undefined;
  output = undefined;
}
