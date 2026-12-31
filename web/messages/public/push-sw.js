// Notifications of new messages: the part of the service worker that isn't generated (vite.config.ts imports it).
// What arrives is made in worker/src/push.ts.

const appWindows = async () =>
  (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })).filter((w) => new URL(w.url).pathname.startsWith('/c/'));

/** How the notifications are used (web/shared/track.ts does this for the pages). Never in the way. */
const track = (name) =>
  fetch('/api/usage', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ app: 'messages', sentAt: Date.now(), events: [{ key: crypto.randomUUID(), kind: 'notification', name, at: Date.now() }] }),
  }).catch(() => {});

async function onPush({ conversationId, messageId, title, body }) {
  // Someone is looking at the app: it shows the message itself (src/store.ts).
  const visible = (await appWindows()).filter((w) => w.visibilityState === 'visible');
  if (visible.length) {
    visible.forEach((w) => w.postMessage({ type: 'pushed', conversationId, messageId }));
    return track('in the open app');
  }
  // One notification per chat, with its last few messages.
  const tag = `chat-${conversationId}`;
  const [shown] = await self.registration.getNotifications({ tag });
  const lines = [...(shown?.data?.lines ?? []), body].slice(-5);
  await self.registration.showNotification(title, {
    body: lines.join('\n'),
    tag,
    renotify: true,
    icon: '/c/icon-192.png',
    data: { conversationId, lines },
  });
  await track('shown');
}

async function onClick(notification) {
  notification.close();
  const { conversationId } = notification.data;
  const [open] = await appWindows();
  if (!open) return self.clients.openWindow(`/c/${conversationId}`);
  await open.focus();
  open.postMessage({ type: 'open', conversationId });
}

self.addEventListener('push', (e) => e.waitUntil(onPush(e.data.json())));
self.addEventListener('notificationclick', (e) => e.waitUntil(Promise.all([onClick(e.notification), track('tapped')])));
self.addEventListener('notificationclose', (e) => e.waitUntil(track('dismissed')));
