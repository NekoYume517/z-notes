import { ToastHost } from './lib/components/toast';
import { createElement, Fragment } from 'react';
import { createRoot } from 'react-dom/client';

import AppShell from './lib/features/shell/AppShell';


const target = document.getElementById('app');

if (!target) {
  throw new Error('Root element #app not found');
}

const app = createRoot(target);
app.render(createElement(Fragment, null, createElement(ToastHost), createElement(AppShell)));

// Keep file drops inside the app. With Tauri's native drag/drop handler
// disabled (required for HTML5 row dragging on Windows), WebView2 delivers
// file drops as normal DOM events. A file dropped outside the editor must not
// navigate the webview to that file.
function ignoreFileDropOutsideHandlers(event: DragEvent): void {
  if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
}

window.addEventListener('dragover', ignoreFileDropOutsideHandlers);
window.addEventListener('drop', ignoreFileDropOutsideHandlers);

export default app;
