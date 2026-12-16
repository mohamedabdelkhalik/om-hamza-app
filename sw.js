/* Om Hamza appointments PWA - offline-first service worker.
   The app has to open, save an appointment, chime and speak with no connection
   at all after the first online load, so every asset it needs is precached and
   served cache-first with a background refresh. */

const CACHE_VERSION = 'v2';
// Cache names are per-origin, so another app on this same domain keeps its own
// caches. Only this app's caches are ever deleted below.
const CACHE_PREFIX = 'om-hamza-pwa-';
const CACHE_NAME = CACHE_PREFIX + CACHE_VERSION;

// The complete app shell: markup, styles, data, logic, manifest and icons.
// The chime is synthesised with the Web Audio API and the reminder is spoken by
// the phone's own speech engine, so there is no audio file to cache.
const PRECACHE = [
  './index.html',
  './styles.css',
  './azkar-data.js',
  './app.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

// Every navigation, whatever its path or query string, is answered with this.
const NAV_FALLBACK = './index.html';

const OFFLINE_HTML =
  '<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8">' +
  '<meta name="viewport" content="width=device-width,initial-scale=1">' +
  '<title>مواعيد أم حمزة</title>' +
  '<body style="font-family:system-ui,sans-serif;padding:2rem;text-align:center;background:#f6f8fc;color:#0f172a">' +
  '<h1 style="font-size:1.2rem">التطبيق لسه بيتحمل</h1>' +
  '<p>افتحي التطبيق مرة واحدة وانت متصلة بالإنترنت، وبعدها هيشتغل من غير نت خالص.</p>' +
  '<button onclick="location.reload()" style="padding:.7rem 1.2rem;border:0;border-radius:.6rem;background:#0f766e;color:#fff;font-size:1rem">إعادة المحاولة</button>' +
  '</body></html>';

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      // Cache each file on its own: one flaky asset must not abort the whole
      // install, otherwise the app never becomes available offline.
      await Promise.all(
        PRECACHE.map(async (url) => {
          try {
            const response = await fetch(new Request(url, { cache: 'reload' }));
            if (response && (response.ok || response.type === 'opaque')) {
              await cache.put(url, response);
            }
          } catch (err) {
            /* keep installing with whatever did arrive */
          }
        })
      );
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

// Refresh a cached entry in the background so the next open gets the new build.
function refresh(cache, request, key) {
  return fetch(request, { cache: 'no-store' })
    .then((response) => {
      if (response && response.status === 200) {
        cache.put(key || request, response.clone());
      }
      return response;
    })
    .catch(() => null);
}

async function handleNavigation(event) {
  const cache = await caches.open(CACHE_NAME);
  // ignoreSearch: a shortcut or a shared link with ?params must still open.
  const cached =
    (await cache.match(NAV_FALLBACK, { ignoreSearch: true })) ||
    (await cache.match(event.request, { ignoreSearch: true }));

  const networkUpdate = refresh(cache, event.request, NAV_FALLBACK);

  if (cached) {
    event.waitUntil(networkUpdate);
    return cached;
  }

  const fresh = await networkUpdate;
  if (fresh) return fresh;

  return new Response(OFFLINE_HTML, {
    status: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8' }
  });
}

async function handleAsset(event) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(event.request, { ignoreSearch: true });
  const networkUpdate = refresh(cache, event.request);

  if (cached) {
    event.waitUntil(networkUpdate);
    return cached;
  }

  const fresh = await networkUpdate;
  if (fresh) return fresh;

  return new Response('', { status: 504, statusText: 'Offline' });
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;

  if (request.mode === 'navigate') {
    event.respondWith(handleNavigation(event));
    return;
  }

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(handleAsset(event));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      if (clients.length > 0) {
        return clients[0].focus();
      }
      return self.clients.openWindow(NAV_FALLBACK);
    })
  );
});
