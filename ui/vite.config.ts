import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Vite is used as the dev server / bundler for the Tauri webview. The Rust
// sources live outside this folder and must never trigger a web reload.
export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: '127.0.0.1',
    watch: { ignored: ['**/src-tauri/**'] },
  },
  build: {
    target: 'es2020',
    outDir: 'dist',
    emptyOutDir: true,
  },
});
