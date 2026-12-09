import { mount } from 'svelte';
import AppShell from './lib/features/shell/AppShell.svelte';
import './app.css';

const target = document.getElementById('app');

if (!target) {
  throw new Error('Root element #app not found');
}

const app = mount(AppShell, { target });

export default app;
