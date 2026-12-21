// Hält die App-Dateien bereit, damit sie auch bei schlechtem Netz startet.
const CACHE = 'finden-v7';
const FILES = ['./', 'index.html', 'app.js', 'backend.js', 'config.js', 'manifest.webmanifest', 'icons/f-icon.svg', 'icons/f-192.png', 'icons/f-512.png', 'icons/f-maskable-512.png',
  'vendor/qrcode.js', 'vendor/leaflet/leaflet.js', 'vendor/leaflet/leaflet.css', 'vendor/firebase-app-compat.js', 'vendor/firebase-auth-compat.js', 'vendor/firebase-database-compat.js'];
self.addEventListener('install', e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(FILES))); self.skipWaiting(); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))); self.clients.claim(); });
self.addEventListener('fetch', e => {
  const u = new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== location.origin) return;
  // Erst das Netz fragen (immer die neueste Version), sonst aus dem Speicher.
  e.respondWith(fetch(e.request).then(r => { const c = r.clone(); caches.open(CACHE).then(x => x.put(e.request, c)); return r; }).catch(() => caches.match(e.request)));
});
