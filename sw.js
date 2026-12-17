// Freedom Vial service worker: shows dose reminder notifications.
// No offline caching on purpose, so the app always loads the latest version.
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { title: 'Freedom Vial', body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Freedom Vial', {
    body: d.body || '',
    tag: d.tag || 'fv',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    data: { url: d.url || '/?tab=today' },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || '/?tab=today', self.location.origin).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if (w.url.startsWith(self.location.origin)) { await w.focus(); try { await w.navigate(url); } catch (_) {} return; }
    }
    await self.clients.openWindow(url);
  })());
});
