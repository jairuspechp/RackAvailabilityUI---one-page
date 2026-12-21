/* Cache the one-page app shell. Database API responses always go to the server. */
const CACHE = 'rack-availability-v42';
const ASSETS = ['/', '/index.html', '/css/styles.css', '/js/jsQR.js', '/manifest.webmanifest', '/Img/RTdbX.ico', '/Img/RTdbX.svg', '/Img/Tsukiden%20Animation.gif'];

self.addEventListener('install', (e) => e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting())));
self.addEventListener('activate', (e) => e.waitUntil(
  caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
));
self.addEventListener('fetch', (e) => {
  const r = e.request, u = new URL(r.url);
  if (r.method !== 'GET' || u.origin !== self.location.origin || u.pathname.startsWith('/api/')) return;
  e.respondWith(fetch(r).then((res) => {
    if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(r, copy)); }
    return res;
  }).catch(async () => (await caches.match(r)) || (r.mode === 'navigate' ? caches.match('/index.html') : Promise.reject(new Error('Offline')))));
});     