self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(self.clients.claim());
});

// Receive real Web Push notifications even when VibeSync app/browser tab is CLOSED
self.addEventListener('push', event => {
  let data = { title: 'VibeSync', body: 'New alert', type: 'message' };
  if (event.data) {
    try {
      data = Object.assign(data, event.data.json());
    } catch (e) {
      data.body = event.data.text();
    }
  }

  const isCall = data.type === 'call';
  const options = {
    body: data.body,
    icon: '/icon.svg',
    badge: '/icon.svg',
    vibrate: isCall ? [500, 250, 500, 250, 500, 250, 500] : [200, 100, 200],
    tag: isCall ? `vibesync-call-${data.fromCode}` : `vibesync-msg-${data.fromCode || 'chat'}`,
    renotify: true,
    requireInteraction: isCall,
    data: data,
    actions: isCall
      ? [
          { action: 'answer', title: '✅ Answer' },
          { action: 'decline', title: '❌ Decline' }
        ]
      : [{ action: 'open', title: '💬 Open Chat' }]
  };

  event.waitUntil(self.registration.showNotification(data.title, options));
});

self.addEventListener('notificationclick', event => {
  const data = event.notification.data || {};
  const action = event.action;
  event.notification.close();

  // If user tapped "❌ Decline" right on the lock screen / notification bar
  if (data.type === 'call' && action === 'decline') {
    event.waitUntil(
      fetch('/api/call/decline', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fromCode: data.toCode, toCode: data.fromCode })
      }).catch(() => {})
    );
    return;
  }

  // Build deep link so VibeSync immediately answers or opens the caller's chat
  let targetUrl = '/';
  if (data.type === 'call' && data.fromCode) {
    const mode = action === 'answer' ? 'answer' : 'ring';
    targetUrl = `/?incomingCall=${encodeURIComponent(data.fromCode)}&video=${data.isVideo ? '1' : '0'}&action=${mode}&name=${encodeURIComponent(data.fromName || data.fromCode)}`;
  } else if (data.fromCode) {
    targetUrl = `/?openChat=${encodeURIComponent(data.fromCode)}`;
  }

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(clientList => {
      for (const client of clientList) {
        if ('focus' in client) {
          client.postMessage({ type: 'NOTIFICATION_ACTION', data, action });
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});
