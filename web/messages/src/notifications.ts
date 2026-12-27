import { api } from './api';

// Notifications on this device, shown by the service worker (public/push-sw.js) when the app isn't on screen.

export type NotificationState =
  | 'on'
  | 'ask'
  | 'blocked'
  /** An iPhone or iPad only allows them once the app is on the home screen. */
  | 'install'
  | 'unsupported';

export function notificationState(): NotificationState {
  if (!('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window))
    return /iPhone|iPad/.test(navigator.userAgent) ? 'install' : 'unsupported';
  return { granted: 'on', denied: 'blocked', default: 'ask' }[Notification.permission] as NotificationState;
}

/** Asks for permission (so only after a tap), then registers. */
export async function turnOnNotifications() {
  if ((await Notification.requestPermission()) === 'granted') await registerDevice();
}

/** Tells the server where to reach this browser. Each time the app opens: the address can change, and it ends with the session. */
export async function registerDevice() {
  if (notificationState() !== 'on') return;
  const { pushManager } = await navigator.serviceWorker.ready;
  const { key } = await api.pushKey();
  let sub = await pushManager.getSubscription();
  if (sub && toBase64Url(sub.options.applicationServerKey) !== key) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  await api.subscribe(sub.toJSON());
}

function toBase64Url(b: ArrayBuffer | null) {
  return btoa(String.fromCharCode(...new Uint8Array(b ?? []))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** Takes away a chat's notification, once it has been read. */
export async function clearNotification(conversationId: number) {
  const reg = await navigator.serviceWorker?.getRegistration();
  for (const n of (await reg?.getNotifications?.({ tag: `chat-${conversationId}` })) ?? []) n.close();
}
