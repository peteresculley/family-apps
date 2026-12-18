/** "3 years", "14 months", "5 weeks", from a YYYY-MM-DD birth date. */
export function age(birthDate: string, now = new Date()): string {
  const [y, m, d] = birthDate.split('-').map(Number);
  const months = (now.getFullYear() - y) * 12 + (now.getMonth() + 1 - m) - (now.getDate() < d ? 1 : 0);
  if (months >= 24) return `${Math.floor(months / 12)} years`;
  if (months >= 2) return `${months} months`;
  const weeks = Math.max(0, Math.floor((now.getTime() - new Date(y, m - 1, d).getTime()) / (7 * 86_400_000)));
  return weeks === 1 ? '1 week' : `${weeks} weeks`;
}

export const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export const dayName = (t: number) => new Date(t).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' });

/** "just now", "5 min ago", "3 h ago", or the date. */
export function ago(t: number, now = Date.now()) {
  const m = Math.round((now - t) / 60_000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  if (m < 24 * 60) return `${Math.round(m / 60)} h ago`;
  return dayName(t);
}
