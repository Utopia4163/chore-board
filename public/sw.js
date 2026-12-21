/* Chore Board service worker. */

'use strict';

const CACHE = 'chore-board-v10';

const SHELL = [
  '/',
  '/styles.css',
  '/app.js',
  '/signin.js',
  '/kids.js',
  '/leaving.js',
  '/backup.js',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;

  // API: network only — live data, never cached (offline shows the app's own error state).
  if (url.pathname.includes('/api/')) return;

  // Navigations: network first, fall back to the cached shell for offline opens.
  if (e.request.mode === 'navigate') {
    e.respondWith(
      fetch(e.request)
        .then((res) => {
          if (url.pathname === '/') caches.open(CACHE).then((c) => c.put('/', res.clone())).catch(() => {});
          return res.clone();
        })
        .catch(() => caches.match('/'))
    );
    return;
  }

  // Static assets: NETWORK first (so new deploys show up on the very next
  // load — cache-first left users one version behind), cache fallback offline.
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res.ok) caches.open(CACHE).then((c) => c.put(e.request, res.clone())).catch(() => {});
        return res.clone();
      })
      .catch(() => caches.match(e.request))
  );
});
