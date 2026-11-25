// Day/night rules for the sleep log, shared by the server (MCP tools) and the Sleep app (web/sleep imports
// this file), so both agree on what "today", "night" and "nap" mean. No dependencies; local time of the
// process (the browser's, or the server's TZ).

export interface SleepSpan {
  startAt: number;
  /** null while still asleep. */
  endAt: number | null;
}

// A "day" here runs from 19:00 the evening before to 19:00 on the day itself, so a night's
// sleep is never cut in half at midnight: the row for Tuesday is Monday night plus Tuesday's naps.
// A sleep that starts between 19:00 and 06:00 counts as night sleep; anything else is a nap.

export const DAY_START_HOUR = 19;
const NIGHT_END_HOUR = 6;
const MIN = 60_000;

export const isNight = (s: SleepSpan) => {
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

export interface Block<S extends SleepSpan = SleepSpan> {
  sleep: S;
  night: boolean;
  /** Clipped to the day window. */
  from: number;
  to: number;
}

export interface DayStats<S extends SleepSpan = SleepSpan> {
  /** The calendar date this window ends on, at noon (use for labels). */
  date: number;
  start: number;
  end: number;
  complete: boolean;
  blocks: Block<S>[];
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

export function dayStats<S extends SleepSpan>(sleeps: S[], start: number, now = Date.now()): DayStats<S> {
  const end = shiftWindow(start, 1);
  const blocks: Block<S>[] = [];
  for (const s of sleeps) {
    const sEnd = s.endAt ?? now;
    if (s.startAt >= end || sEnd <= start) continue;
    blocks.push({ sleep: s, night: isNight(s), from: Math.max(s.startAt, start), to: Math.min(sEnd, end) });
  }
  const startsHere = blocks.filter((b) => b.sleep.startAt >= start);
  const nights = startsHere.filter((b) => b.night);
  const ended = nights.filter((b) => b.sleep.endAt !== null);
  const sum = (bs: Block<S>[]) => bs.reduce((n, b) => n + (b.to - b.from), 0);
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
export function lastDays<S extends SleepSpan>(sleeps: S[], n: number, now = Date.now()): DayStats<S>[] {
  const cur = windowStart(now);
  return Array.from({ length: n }, (_, i) => dayStats(sleeps, shiftWindow(cur, i - n + 1), now));
}
