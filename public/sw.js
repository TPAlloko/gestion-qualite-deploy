self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));

const DUREE_POPUP_MS = 3000;

self.addEventListener('push', event => {
  const data = event.data ? event.data.json() : { title: 'Notification', body: '' };
  const tag = data.tag || 'demande-decision';
  event.waitUntil((async () => {
    await self.registration.showNotification(data.title, {
      body: data.body,
      icon: '/favicon.ico',
      badge: '/favicon.ico',
      tag,
      renotify: true,
      silent: false,
      vibrate: [200, 100, 200],
      data: { url: data.url || '/demandes' },
    });
    // Fermeture automatique après 3 secondes
    await new Promise(r => setTimeout(r, DUREE_POPUP_MS));
    const notifs = await self.registration.getNotifications({ tag });
    notifs.forEach(n => n.close());
  })());
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil(clients.openWindow((event.notification.data && event.notification.data.url) || '/demandes'));
});
