import { createElement } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { configureBridge } from './lib/bridge';
import './styles.css';

configureBridge();

// Cache the application shell so a reload while offline still opens the app and
// lets IndexedDB serve the cached notes and drafts. Best effort: service workers
// need a secure context (https or localhost).
if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      // Progressive enhancement only; online use is unaffected.
    });
  });
}

const target = document.getElementById('app');
if (!target) throw new Error('Root element #app not found');

createRoot(target).render(createElement(App));
