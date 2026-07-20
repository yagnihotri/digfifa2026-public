// DIG FIFA 2026 — service worker
// v2: network-first for same-origin requests so new deploys are picked up
// immediately; the cache is only a fallback for offline use.
const CACHE = 'digfifa-v4';
const PRECACHE = [
  '/',
  '/index.html',
  '/styles.css',
  '/app.js',
  '/bracket.mjs',
  '/manifest.json',
  '/icon.svg',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE).then((c) => c.addAll(PRECACHE)).then(() => self.skipWaiting())
  );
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

  // Never intercept non-GET requests or cross-origin traffic
  // (Firebase Auth/Firestore, googleapis, gstatic, fonts, CDNs).
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;

  // The deploy stamp must never be answered from any cache — it's how the
  // app detects that a new version shipped (see checkForNewVersion).
  if (url.pathname === '/version.json') return;

  // Network-first: always try the network so fresh deploys win,
  // update the cache on success, and fall back to cache when offline.
  e.respondWith(
    fetch(e.request)
      .then((res) => {
        if (res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() =>
        caches.match(e.request).then(
          (cached) => cached || (e.request.mode === 'navigate' ? caches.match('/index.html') : undefined)
        )
      )
  );
});
