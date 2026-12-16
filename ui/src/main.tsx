import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { host } from './host';
import { AppProvider } from './store';
import { initTheme } from './theme';
import './styles.css';

// Expose the active host to CSS and host-specific integration checks.
document.documentElement.dataset.host = host.kind;

// GIT-99: resolve the persisted/system preference and write `data-theme`
// synchronously, before React renders, so the first paint uses the right
// palette. The VS Code webview keeps its native `--vscode-*` theme instead.
if (host.supportsThemeSwitcher) initTheme();

const container = document.getElementById('root');
if (!container) throw new Error('Root element #root was not found.');

createRoot(container).render(
  <React.StrictMode>
    <AppProvider>
      <App />
    </AppProvider>
  </React.StrictMode>,
);
