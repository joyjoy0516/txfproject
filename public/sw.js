// 手機推播（Web Push）：主機推來的通知在這裡顯示；進場訊號按「收到」或點開就回報主機停止重送
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('push', (e) => {
  let m = {}; try { m = e.data.json(); } catch { m = { title: '台指期', body: e.data ? e.data.text() : '' }; }
  const opt = { body: m.body || '', tag: m.key || 'txf', renotify: true, requireInteraction: !!m.urgent, data: { key: m.key, urgent: !!m.urgent },
    icon: '/icon-192.png', badge: '/icon-192.png', vibrate: m.urgent ? [400, 150, 400, 150, 400] : [200] };
  if (m.urgent) opt.actions = [{ action: 'ack', title: '收到' }];
  e.waitUntil(self.registration.showNotification(m.title || '台指期', opt));
});
self.addEventListener('notificationclick', (e) => {
  const d = e.notification.data || {}; e.notification.close();
  const ack = d.urgent && d.key ? fetch('/api/push/ack', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key: d.key }) }).catch(() => {}) : Promise.resolve();
  const open = e.action === 'ack' ? Promise.resolve() : self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((ws) => { for (const w of ws) if ('focus' in w) return w.focus(); return self.clients.openWindow('/'); });
  e.waitUntil(Promise.all([ack, open]));
});
