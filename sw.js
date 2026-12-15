const CACHE_NAME = 'om-hamza-pwa-v1';
const ASSETS = [
  './',
  './index.html',
  './styles.css',
  './azkar-data.js',
  './app.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  // Network-first for HTML/JS/CSS so updates apply automatically when online,
  // with instant fallback to cache when offline. Shell files are fetched with
  // cache: 'no-store' because GitHub Pages serves them with max-age=600, and a
  // stale app.js next to fresh HTML breaks the page.
  const url = new URL(event.request.url);
  const isShell =
    url.origin === self.location.origin &&
    (event.request.mode === 'navigate' || /\.(?:html|js|css|webmanifest)$/i.test(url.pathname));

  event.respondWith(
    fetch(event.request, isShell ? { cache: 'no-store' } : undefined)
      .then((response) => {
        if (response && response.status === 200) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      if (clients.length > 0) {
        return clients[0].focus();
      }
      return self.clients.openWindow('./index.html');
    })
  );
});
