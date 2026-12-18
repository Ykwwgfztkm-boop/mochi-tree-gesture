/* =========================================================================
   MochiTree 手势交互版 — Service Worker
   Pre-caches the whole app (including the local MediaPipe Hands model and
   WASM runtime) so the installed PWA runs standalone & offline on a phone.
   Only the files MediaPipe actually requests for modelComplexity 0 on
   SIMD-capable browsers are pre-cached (~13 MB).
   ========================================================================= */
'use strict';

const CACHE = 'mochi-tree-v1';

const ASSETS = [
  './',
  './index.html',
  './gesture.js',
  './gesture.css',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-512-maskable.png',
  './icons/apple-touch-icon.png',
  './vendor/three.min.js',
  './vendor/confetti.browser.min.js',
  './vendor/mediapipe-hands/hands.js',
  './vendor/mediapipe-hands/hands_solution_packed_assets_loader.js',
  './vendor/mediapipe-hands/hands_solution_packed_assets.data',
  './vendor/mediapipe-hands/hands_solution_simd_wasm_bin.js',
  './vendor/mediapipe-hands/hands_solution_simd_wasm_bin.wasm',
  './vendor/mediapipe-hands/hands.binarypb',
  './vendor/mediapipe-hands/hand_landmark_lite.tflite'
];

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // cache each asset independently so one hiccup doesn't abort installation
    await Promise.all(ASSETS.map((url) =>
      cache.add(new Request(url, { cache: 'reload' })).catch((err) => {
        console.warn('[sw] precache failed:', url, err);
      })
    ));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // let CDN / external pass through

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(req, { ignoreSearch: true });

    // refresh in the background (stale-while-revalidate), only when online
    const network = fetch(req).then((res) => {
      if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
      return res;
    }).catch(() => null);

    if (cached) return cached;

    const fresh = await network;
    if (fresh) return fresh;

    if (req.mode === 'navigate') {
      const fallback = await cache.match('./index.html', { ignoreSearch: true });
      if (fallback) return fallback;
    }
    return new Response('离线中，且这个资源还没被缓存。', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  })());
});
