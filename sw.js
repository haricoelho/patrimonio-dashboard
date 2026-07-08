const CACHE_NAME = 'networth-pwa-v1';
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
  const url = new URL(event.request.url);
  // only handle same-origin GET requests — CoinGecko/FMP/exchange-rate/Supabase calls go straight to the network, untouched
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;

  event.respondWith(
    caches.match(event.request).then((cached) => {
      const network = fetch(event.request).then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return response;
      }).catch(() => cached);
      return cached || network;
    })
  );
});
