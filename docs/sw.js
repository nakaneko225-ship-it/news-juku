// ニュース塾の通知係。新しいニュースが届いたときの通知を表示して、タップでアプリを開く
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'ニュース塾', {
    body: d.body || '新しいニュースが届いたよ',
    icon: 'icon-180.png', badge: 'icon-180.png', tag: 'news', data: { url: d.url || './' }
  }));
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || './', self.registration.scope).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => {
    for (const c of cs) { if ('focus' in c) { c.postMessage('news-updated'); return c.focus(); } }
    return self.clients.openWindow(url);
  }));
});
