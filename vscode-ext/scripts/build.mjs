import { build } from 'esbuild';
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The extension host is bundled for Node (the VS Code extension host) with the
// `vscode` module left external — VS Code injects it at runtime. The shared
// React UI is built separately (`npm --prefix ui run build:vscode`) and copied
// into `media/` so the webview can serve it as local resources.
const extensionRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const workspaceRoot = resolve(extensionRoot, '..');
const uiDist = join(workspaceRoot, 'ui', 'dist-vscode');
const mediaDir = join(extensionRoot, 'media');

await build({
  entryPoints: [join(extensionRoot, 'src', 'extension.ts')],
  outfile: join(extensionRoot, 'dist', 'extension.js'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  external: ['vscode'],
  sourcemap: false,
  logLevel: 'info',
});

if (existsSync(uiDist)) {
  rmSync(mediaDir, { recursive: true, force: true });
  mkdirSync(mediaDir, { recursive: true });
  cpSync(uiDist, mediaDir, { recursive: true });
  console.log(`[vscode-ext] copied UI assets from ${uiDist} to ${mediaDir}`);
} else {
  // Keep standalone `npm run build` working before the UI has been built.
  console.warn(
    `[vscode-ext] ${uiDist} not found — run "npm --prefix ui run build:vscode" before launching the extension.`,
  );
}
