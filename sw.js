/* Offline support: app shell is cache-first (refreshed in background), sprites are cached on first view. */
const SHELL = 'ledger-shell-v2';
const SPRITES = 'ledger-sprites-v1';
const FILES = ['./', 'index.html', 'app.js', 'core.js', 'manifest.webmanifest', 'icon.svg'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(FILES)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k !== SHELL && k !== SPRITES).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET') return;
  if (url.origin === location.origin) {
    // Stale-while-revalidate for the app shell.
    e.respondWith(caches.open(SHELL).then(async c => {
      const hit = await c.match(e.request, { ignoreSearch: true });
      const net = fetch(e.request).then(r => { if (r.ok) c.put(e.request, r.clone()); return r; }).catch(() => hit);
      return hit || net;
    }));
  } else if (url.hostname === 'play.pokemonshowdown.com' && url.pathname.startsWith('/sprites/')) {
    e.respondWith(caches.open(SPRITES).then(async c => {
      const hit = await c.match(e.request);
      if (hit) return hit;
      const r = await fetch(e.request, { mode: 'no-cors' });
      c.put(e.request, r.clone());
      return r;
    }).catch(() => Response.error()));
  }
  // Replay/paste fetches go straight to the network; their data is stored in IndexedDB by the app.
});
