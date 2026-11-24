import type { Sleep } from './api';

// A "day" here runs from 19:00 the evening before to 19:00 on the day itself, so a night's
// sleep is never cut in half at midnight: the row for Tuesday is Monday night plus Tuesday's naps.
// A sleep that starts between 19:00 and 06:00 counts as night sleep; anything else is a nap.

export const DAY_START_HOUR = 19;
const NIGHT_END_HOUR = 6;
const MIN = 60_000;

export const isNight = (s: Sleep) => {
  const h = new Date(s.startAt).getHours();
  return h >= DAY_START_HOUR || h < NIGHT_END_HOUR;
};

/** Start of the day window containing t. */
export function windowStart(t: number): number {
  const d = new Date(t);
  if (d.getHours() < DAY_START_HOUR) d.setDate(d.getDate() - 1);
  d.setHours(DAY_START_HOUR, 0, 0, 0);
  return d.getTime();
}

/** Window starting at `start`, `n` days later (DST-safe). */
function shiftWindow(start: number, n: number): number {
  const d = new Date(start);
  d.setDate(d.getDate() + n);
  d.setHours(DAY_START_HOUR, 0, 0, 0);
  return d.getTime();
}

export interface Block {
  sleep: Sleep;
  night: boolean;
  /** Clipped to the day window. */
  from: number;
  to: number;
}

export interface DayStats {
  /** The calendar date this window ends on, at noon (use for labels). */
  date: number;
  start: number;
  end: number;
  complete: boolean;
  blocks: Block[];
  nightMs: number;
  napMs: number;
  naps: number;
  /** First night sleep starting in this window. */
  bedtime: number | null;
  /** When the last night sleep starting in this window ended. */
  wakeUp: number | null;
  /** Times woken in the night (gaps between night sleeps). */
  nightWakings: number;
  hasData: boolean;
}

export function dayStats(sleeps: Sleep[], start: number, now = Date.now()): DayStats {
  const end = shiftWindow(start, 1);
  const blocks: Block[] = [];
  for (const s of sleeps) {
    const sEnd = s.endAt ?? now;
    if (s.startAt >= end || sEnd <= start) continue;
    blocks.push({ sleep: s, night: isNight(s), from: Math.max(s.startAt, start), to: Math.min(sEnd, end) });
  }
  const startsHere = blocks.filter((b) => b.sleep.startAt >= start);
  const nights = startsHere.filter((b) => b.night);
  const ended = nights.filter((b) => b.sleep.endAt !== null);
  const sum = (bs: Block[]) => bs.reduce((n, b) => n + (b.to - b.from), 0);
  return {
    date: start + (36 - DAY_START_HOUR) * 60 * MIN,
    start,
    end,
    complete: end <= now,
    blocks,
    nightMs: sum(blocks.filter((b) => b.night)),
    napMs: sum(blocks.filter((b) => !b.night)),
    naps: startsHere.filter((b) => !b.night).length,
    bedtime: nights.length ? nights[0].sleep.startAt : null,
    wakeUp: ended.length && ended.length === nights.length ? ended[ended.length - 1].sleep.endAt : null,
    nightWakings: Math.max(0, nights.length - 1),
    hasData: blocks.length > 0,
  };
}

/** The last `n` day windows, oldest first, ending with the current one. */
export function lastDays(sleeps: Sleep[], n: number, now = Date.now()): DayStats[] {
  const cur = windowStart(now);
  return Array.from({ length: n }, (_, i) => dayStats(sleeps, shiftWindow(cur, i - n + 1), now));
}

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

export interface Summary {
  days: number;
  totalMs: number | null;
  nightMs: number | null;
  napMs: number | null;
  naps: number | null;
  nightWakings: number | null;
  /** Minutes after the window start (DAY_START_HOUR); format with formatOffset. */
  bedtime: number | null;
  wakeUp: number | null;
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
    nightWakings: avg(d.filter((x) => x.bedtime !== null).map((x) => x.nightWakings)),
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

// <input type="datetime-local"> works in local time without a zone.
export function toLocalInput(t: number) {
  const d = new Date(t);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}
export const fromLocalInput = (s: string) => (s ? new Date(s).getTime() : NaN);
