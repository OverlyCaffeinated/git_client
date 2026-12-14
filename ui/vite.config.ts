import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Vite is used as the dev server / bundler for the Tauri webview. The Rust
// sources live outside this folder and must never trigger a web reload.
//
// `vite build --mode vscode` swaps the `./host` module for the VS Code adapter
// before resolution, so no `@tauri-apps/*` code enters the webview bundle. The
// default build keeps its existing Tauri output directory and behavior.
export default defineConfig(({ mode }) => {
  const vscode = mode === 'vscode';
  const hostAdapter = decodeURIComponent(
    new URL('./src/host-vscode.ts', import.meta.url).pathname,
  );

  return {
    plugins: [react()],
    resolve: {
      alias: vscode ? [{ find: /^\.\/host$/, replacement: hostAdapter }] : [],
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
