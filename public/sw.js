// Service worker: the page shell and the latest articles stay available without a connection.
// Pages and API reads are network first with the last copy as fallback.
const SHELL = 'reader-shell-v1', DATA = 'reader-data-v1';
const CACHED_API = /^\/api\/(articles|feeds|me)(\/\d+)?$/;

addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(['/', '/app.js', '/manifest.webmanifest', '/icon-192.png', '/icon.svg'])).then(() => skipWaiting()));
});
addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== SHELL && k !== DATA).map((k) => caches.delete(k)))).then(() => clients.claim()));
});

// Keep the newest `max` entries whose path (and query) match `re`.
async function trim(cache, re, max) {
  const keys = (await cache.keys()).filter((r) => { const u = new URL(r.url); return re.test(u.pathname + u.search); });
  for (const r of keys.slice(0, Math.max(0, keys.length - max))) await cache.delete(r);
}
async function networkFirst(e, req, cacheName, fallbackKey) {
  const cache = await caches.open(cacheName);
  try {
    const res = await fetch(req);
    if (res.ok) {
      // Saving the copy happens after the answer is handed to the page, so it does not delay it.
      const copy = res.clone();
      e.waitUntil((async () => {
        await cache.put(fallbackKey || req, copy);
        if (cacheName === DATA) { await trim(cache, /^\/api\/articles\/\d+$/, 80); await trim(cache, /^\/api\/articles\?/, 20); }
      })().catch(() => {}));
    }
    return res;
  } catch (err) {
    const hit = await cache.match(fallbackKey || req);
    if (hit) return hit;
    if (cacheName === DATA) return new Response('{"error":"offline"}', { status: 503, headers: { 'Content-Type': 'application/json' } });
    throw err;
  }
}
addEventListener('fetch', (e) => {
  const req = e.request, u = new URL(req.url);
  if (req.method !== 'GET' || u.origin !== location.origin) return;
  if (u.pathname.startsWith('/api/')) { if (CACHED_API.test(u.pathname)) e.respondWith(networkFirst(e, req, DATA)); return; }
  e.respondWith(networkFirst(e, req, SHELL, req.mode === 'navigate' ? '/' : undefined));
});

// Web Push: the push has no text. Ask the server what the last notification said; fall back to a plain message.
addEventListener('push', (e) => {
  e.waitUntil((async () => {
    let n = { title: 'Reader', body: 'New articles' };
    try { const r = await fetch('/api/push/latest', { cache: 'no-store' }); if (r.ok) n = await r.json(); } catch {}
    await registration.showNotification(String(n.title || 'Reader'), { body: String(n.body || ''), icon: '/icon-192.png', tag: 'reader-new', renotify: true });
  })());
});
addEventListener('notificationclick', (e) => {
  e.notification.close();
  e.waitUntil(clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => cs.length ? cs[0].focus() : clients.openWindow('/')));
});
