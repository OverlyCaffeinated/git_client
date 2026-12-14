import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { host } from './host';
import { AppProvider } from './store';
import './styles.css';

// Expose the active host to CSS and host-specific integration checks.
document.documentElement.dataset.host = host.kind;

const container = document.getElementById('root');
if (!container) throw new Error('Root element #root was not found.');

createRoot(container).render(
  <React.StrictMode>
    <AppProvider>
      <App />
    </AppProvider>
  </React.StrictMode>,
);
