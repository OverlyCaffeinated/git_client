import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

// Vite is used as the dev server / bundler for the Tauri webview. The Rust
// sources live outside this folder and must never trigger a web reload.
//
// `vite build --mode vscode` swaps the `./host` module for the VS Code adapter
// before resolution, so no `@tauri-apps/*` code enters the webview bundle. The
// default build keeps its existing Tauri output directory and behavior.
export default defineConfig(({ mode }) => {
  const vscode = mode === 'vscode';
  // `fileURLToPath` handles Windows drive letters correctly; `.pathname` would
  // yield `/C:/.../host-vscode.ts` and break the VS Code build on Windows.
  const hostAdapter = fileURLToPath(new URL('./src/host-vscode.ts', import.meta.url));
  const hostSource = fileURLToPath(new URL('./src/host.ts', import.meta.url));

  return {
    plugins: [react()],
    resolve: {
      alias: vscode
        ? [
            // Covers `./host`, `../host`, `../../host`, ... from any module in
            // ui/src/**, including ui/src/components/** (GIT-57 open-in-editor).
            { find: /^(?:\.\.?\/)+host$/, replacement: hostAdapter },
            // Also catch imports that resolve to the shared module by path.
            { find: hostSource, replacement: hostAdapter },
          ]
        : [],
    },
    clearScreen: false,
    server: {
      port: 1420,
      strictPort: true,
      host: '127.0.0.1',
      watch: { ignored: ['**/src-tauri/**'] },
    },
    build: {
      target: 'es2020',
      outDir: vscode ? 'dist-vscode' : 'dist',
      emptyOutDir: true,
    },
  };
});
