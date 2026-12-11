/*
 * Z-Notes browser shell service worker (N70).
 *
 * The notes themselves already live in IndexedDB, so the one thing missing for
 * an offline refresh was the application shell: without a worker, a reload while
 * offline fails with ERR_INTERNET_DISCONNECTED before any of the cached data can
 * be read. This worker precaches the built HTML shell and its fingerprint-named
 * assets on install, then serves navigations network-first (cache fallback) and
 * `/assets/*` cache-first. The API, auth, sync and collaboration endpoints are
 * never intercepted, so the online behaviour and the share/API split are
 * unchanged.
 *
 * Bump CACHE_VERSION when the caching strategy itself changes; a fingerprinted
 * build does not need it (the asset hashes change per build).
 */

const CACHE_VERSION = 'znotes-shell-v1';
const SHELL = '/index.html';

self.addEventListener('install', (event) => {
  event.waitUntil(installShell());
});

async function installShell() {
  const cache = await caches.open(CACHE_VERSION);
  try {
    const response = await fetch(SHELL, { cache: 'reload' });
    if (response && response.ok) {
      const html = await response.clone().text();
      await cache.put(SHELL, response.clone());
      await cache.put('/', response.clone());
      const assets = new Set();
      for (const match of html.matchAll(/(?:src|href)="(\/[^"]+\.(?:js|css))"/g)) {
        assets.add(match[1]);
      }
      await Promise.all(
        [...assets].map(async (url) => {
          try {
            const asset = await fetch(url, { cache: 'reload' });
            if (asset && asset.ok) await cache.put(url, asset);
          } catch {
            // A single missing asset must not fail the whole install.
          }
        }),
      );
    }
  } catch {
    // Offline installs are impossible; the previous worker (if any) stays.
  }
  await self.skipWaiting();
}

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((key) => key !== CACHE_VERSION).map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  const path = url.pathname;

  // Leave the API, authentication, native sync, collaboration and admin
  // endpoints on the network. The share JSON endpoint lives under /api/ too.
  if (path.startsWith('/api/') || path === '/sync' || path.startsWith('/collab')) {
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(navigationResponse(request));
    return;
  }
  if (path.startsWith('/assets/')) {
    event.respondWith(assetResponse(request));
  }
});

async function navigationResponse(request) {
  const cache = await caches.open(CACHE_VERSION);
  try {
    return await fetch(request);
  } catch {
    return (
      (await cache.match(request)) ||
      (await cache.match('/')) ||
      (await cache.match(SHELL)) ||
      new Response('离线，且本机没有缓存这个页面。', {
        status: 503,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      })
    );
  }
}

async function assetResponse(request) {
  const cache = await caches.open(CACHE_VERSION);
  const cached = await cache.match(request);
  if (cached) return cached;
  try {
    const response = await fetch(request);
    if (response && response.ok) await cache.put(request, response.clone());
    return response;
  } catch {
    return cached || Response.error();
  }
}
