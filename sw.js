const CACHE_NAME = 'networth-pwa-v2';
const PRECACHE_URLS = [
  './',
  './index.html',
  './manifest.json',
  './vendor/chart.umd.js',
  './vendor/supabase.umd.js',
  './vendor/fonts/fraunces-latin.woff2',
  './vendor/fonts/ibmplexsans-latin.woff2',
  './vendor/fonts/ibmplexmono-400-latin.woff2',
  './vendor/fonts/ibmplexmono-500-latin.woff2',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_URLS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  // only handle same-origin GET requests — CoinGecko/FMP/exchange-rate/Supabase calls go straight to the network, untouched
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;

  const isDocument = req.mode === 'navigate' || req.destination === 'document';

  if (isDocument) {
    // network-first for the app's own HTML, so a fresh deploy shows up on the very next load
    // instead of waiting for a background revalidation to catch up
    event.respondWith(
      fetch(req).then((response) => {
        const copy = response.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
        return response;
      }).catch(() => caches.match(req))
    );
    return;
  }

  // cache-first for static assets (fonts, vendor libraries, icons) — these rarely change
  event.respondWith(
    caches.match(req).then((cached) => cached || fetch(req).then((response) => {
      if (response.ok) {
        const copy = response.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(req, copy));
      }
      return response;
    }))
  );
});
