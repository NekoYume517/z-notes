// Independent entry for the quick-capture window (N26).
//
// Loaded by `capture.html`, mounted into the capture window only. Keeping it
// out of `main.ts` / `AppShell` means the mini window never pulls in the shell
// or the editor, and keeping it as a real HTML entry means Vite builds it as a
// separate page that the Tauri window can load by `capture.html`.
import { mount } from 'svelte';

import CaptureApp from './CaptureApp.svelte';

const target = document.getElementById('app');

if (!target) {
  throw new Error('Root element #app not found');
}

const app = mount(CaptureApp, { target });

export default app;