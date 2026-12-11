import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';

const resolvePath = (relative: string): string =>
  fileURLToPath(new URL(relative, import.meta.url));

/**
 * Browser build of the Z-Notes desktop frontend.
 *
 * The application code is the desktop's own Svelte tree (`apps/desktop/src`);
 * nothing is copied. Only the Tauri platform modules are aliased to the HTTP
 * adapter in `src/shims`, which is the entire "build for browser" switch the
 * N70 contract asks for. Keeping the desktop source untouched is what makes
 * desktop and browser one interface instead of two.
 */
export default defineConfig({
  plugins: [svelte()],
  resolve: {
    alias: {
      '@tauri-apps/api/core': resolvePath('./src/shims/core.ts'),
      '@tauri-apps/api/event': resolvePath('./src/shims/event.ts'),
      '@tauri-apps/api/window': resolvePath('./src/shims/window.ts'),
      '@tauri-apps/api/webview': resolvePath('./src/shims/webview.ts'),
      '@tauri-apps/plugin-opener': resolvePath('./src/shims/opener.ts'),
      '@desktop': resolvePath('../desktop/src'),
    },
  },
  server: {
    port: 5174,
    strictPort: true,
    fs: { allow: [resolvePath('..')] },
    proxy: {
      '/api': 'http://127.0.0.1:8787',
      '/share': 'http://127.0.0.1:8787',
    },
  },
  build: {
    target: 'es2020',
    outDir: 'dist',
    assetsDir: 'assets',
    sourcemap: false,
    rollupOptions: {
      input: resolvePath('./index.html'),
    },
  },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.ts'],
  },
});