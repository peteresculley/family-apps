import type { Sleep } from './api';
import { DAY_START_HOUR, type Block as BlockOf, type DayStats as DayStatsOf } from '../../../server/src/sleepDays';

// The day/night rules live in server/src/sleepDays.ts so the server's AI tools count the same way.
export { DAY_START_HOUR, dayStats, isNight, lastDays, windowStart, youngest } from '../../../server/src/sleepDays';
export type Block = BlockOf<Sleep>;
export type DayStats = DayStatsOf<Sleep>;

const MIN = 60_000;

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

export interface Summary {
  days: number;
  totalMs: number | null;
  nightMs: number | null;
  napMs: number | null;
  naps: number | null;
  /** Average time awake between sleeps. */
  wakeWindowMs: number | null;
  /** Minutes after the window start (DAY_START_HOUR); format with formatOffset. */
  bedtime: number | null;
  wakeUp: number | null;
}

/** Median time awake between sleeps, over the finished days: a few odd days hardly move it. */
export function medianWakeWindow(days: DayStats[]): number | null {
  const xs = days.filter((x) => x.complete).flatMap((x) => x.wakeWindows).sort((a, b) => a - b);
  if (!xs.length) return null;
  const mid = xs.length >> 1;
  return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
}

/** Averages over finished days that have any sleep logged. */
export function summarize(days: DayStats[]): Summary {
  const d = days.filter((x) => x.complete && x.hasData);
  const offset = (t: number, x: DayStats) => (t - x.start) / MIN;
  return {
    days: d.length,
    totalMs: avg(d.map((x) => x.nightMs + x.napMs)),
    nightMs: avg(d.map((x) => x.nightMs)),
    napMs: avg(d.map((x) => x.napMs)),
    naps: avg(d.map((x) => x.naps)),
    wakeWindowMs: avg(d.flatMap((x) => x.wakeWindows)),
    bedtime: avg(d.filter((x) => x.bedtime !== null).map((x) => offset(x.bedtime!, x))),
    wakeUp: avg(d.filter((x) => x.wakeUp !== null).map((x) => offset(x.wakeUp!, x))),
  };
}

// ---------- formatting ----------

const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
const dayMonth = new Intl.DateTimeFormat(undefined, { weekday: 'short', day: 'numeric', month: 'short' });

export const formatTime = (t: number) => time.format(t);
export const formatWeekday = (t: number) => weekday.format(t);
export const formatDate = (t: number) => dayMonth.format(t);

export function formatDuration(ms: number) {
  const m = Math.round(ms / MIN);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}

/** Minutes after DAY_START_HOUR → a clock time. */
export function formatOffset(minutes: number) {
  const d = new Date(2000, 0, 1, DAY_START_HOUR, 0, 0, 0);
  d.setMinutes(d.getMinutes() + Math.round(minutes));
  return time.format(d);
}

export function formatAge(birthDate: string, now = new Date()) {
  const [y, m, d] = birthDate.split('-').map(Number);
  const born = new Date(y, m - 1, d);
  const days = Math.floor((now.getTime() - born.getTime()) / 86_400_000);
  if (days < 0) return '';
  if (days < 60) return `${Math.floor(days / 7)} weeks`;
  const months = (now.getFullYear() - y) * 12 + now.getMonth() - (m - 1) - (now.getDate() < d ? 1 : 0);
  if (months < 24) return `${months} months`;
  return `${Math.floor(months / 12)} years`;
}

/** An hour by itself, as the clock here shows it: "14" or "2 PM". */
export const hourLabel = (h: number) => (time.resolvedOptions().hour12 ? `${h % 12 || 12} ${h < 12 ? 'AM' : 'PM'}` : String(h).padStart(2, '0'));

/** The moment nearest to `t` at which the clock shows this: 23:50 is the evening before when `t` is just after midnight. */
export function nearestTime(t: number, hour: number, minute: number) {
  const d = new Date(t);
  const on = (day: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + day, hour, minute).getTime();
  return [-1, 0, 1].map(on).reduce((a, b) => (Math.abs(b - t) < Math.abs(a - t) ? b : a));
}

// <input type="datetime-local"> works in local time without a zone.
export function toLocalInput(t: number) {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
export const fromLocalInput = (s: string) => (s ? new Date(s).getTime() : NaN);
