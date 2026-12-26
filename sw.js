'use strict';
/* Service worker: cache the app shell only.
   Stems (stems/*.mp3, ~145MB total) are never cached — they are
   fetched from the network per song, as the playback engine expects. */

const CACHE_NAME = 'bluebird-dubwise-shell-v19';
const SHELL = [
  './',
  './index.html',
  './style.css',
  './app.js',
  './manifest.webmanifest',
  './assets/bluebird_logo.webp',
  './assets/icon-192.png',
  './assets/icon-512.png',
  './assets/scratch_short.mp3',
  './assets/scratch_long.mp3',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => Promise.all(SHELL.map((u) => cache.add(new Request(u, { cache: 'reload' })))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET') return;
  // Audio stems: network only, never cached.
  if (url.pathname.includes('/stems/')) return;
  // Version check must always reach the server.
  if (url.pathname.endsWith('/version.json')) return;
  if (url.origin !== self.location.origin) return;

  // Network first (always revalidate), cache only as an offline fallback.
  event.respondWith(
    fetch(event.request, { cache: 'no-cache' }).then((response) => {
      if (response && response.ok) {
        const copy = response.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
      }
      return response;
    }).catch(() => caches.match(event.request, { ignoreSearch: true }))
  );
});
