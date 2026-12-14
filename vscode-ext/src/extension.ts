/** VS Code extension entry point for the shared Git client UI (GIT-56). */
import * as vscode from 'vscode';
import { RpcClient } from './rpcClient';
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

  context.subscriptions.push(
    vscode.commands.registerCommand('overlyCaffeinatedGit.open', () => {
      if (rpc) GitClientPanel.show(context.extensionUri, rpc);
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
