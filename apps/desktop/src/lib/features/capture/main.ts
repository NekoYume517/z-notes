// Independent entry for the quick-capture window (N26).
//
// Loaded by `capture.html`, mounted into the capture window only. Keeping it
// out of `main.ts` / `AppShell` means the mini window never pulls in the shell
// or the editor, and keeping it as a real HTML entry means Vite builds it as a
// separate page that the Tauri window can load by `capture.html`.
import { ToastHost } from '../../components/toast';
import { createElement, Fragment } from 'react';
import { createRoot } from 'react-dom/client';
import CaptureApp from './CaptureApp';

const target = document.getElementById('app');

if (!target) {
  throw new Error('Root element #app not found');
}

const app = createRoot(target);
app.render(createElement(Fragment, null, createElement(ToastHost), createElement(CaptureApp)));

export default app;
