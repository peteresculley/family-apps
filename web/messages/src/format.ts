import type { Message } from './types';

const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'long' });
const date = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
const shortDate = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' });

const startOfDay = (t: number) => new Date(t).setHours(0, 0, 0, 0);
const DAY = 86_400_000;

export const formatTime = (t: number) => time.format(t);

export function formatDay(t: number) {
  const diff = Math.round((startOfDay(Date.now()) - startOfDay(t)) / DAY);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  if (diff < 7) return weekday.format(t);
  return date.format(t);
}

/** Compact timestamp for the chat list. */
export function formatListTime(t: number) {
  const diff = Math.round((startOfDay(Date.now()) - startOfDay(t)) / DAY);
  if (diff === 0) return time.format(t);
  if (diff === 1) return 'Yesterday';
  if (diff < 7) return weekday.format(t);
  return shortDate.format(t);
}

export const sameDay = (a: number, b: number) => startOfDay(a) === startOfDay(b);

export function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** A message in one line, for the list of chats and notices. */
export function messageText(m: Message) {
  return m.body || (m.attachment?.mime.startsWith('image/') ? '📷 Photo' : `📎 ${m.attachment?.filename}`);
}
