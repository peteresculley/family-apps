// Day/night rules for the sleep log, shared by the server (MCP tools) and the Sleep app (web/sleep imports
// this file), so both agree on what "today", "night" and "nap" mean. Local time is the process' own (the browser's),
// or that of the time zone given as `tz`.
import { fromLocal, localParts } from './localTime.js';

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
/** Longer awake gaps are taken to be missing log entries, not wake windows. */
const MAX_WAKE_WINDOW = 18 * 60 * MIN;

export const isNight = (s: SleepSpan, tz?: string) => {
  const h = localParts(s.startAt, tz).hour;
  return h >= DAY_START_HOUR || h < NIGHT_END_HOUR;
};

/** The youngest of the children: the baby the cameras watch, whose wake-up can be logged from the camera view. */
export const youngest = <C extends { birthDate: string | null }>(children: C[]): C | undefined =>
  children.reduce<C | undefined>((y, c) => (!y || (c.birthDate ?? '') > (y.birthDate ?? '') ? c : y), undefined);

/** Start of the day window containing t. */
export function windowStart(t: number, tz?: string): number {
  const p = localParts(t, tz);
  return fromLocal(p.year, p.month, p.hour < DAY_START_HOUR ? p.day - 1 : p.day, DAY_START_HOUR, 0, 0, tz);
}

/** Window starting at `start`, `n` days later (DST-safe). */
function shiftWindow(start: number, n: number, tz?: string): number {
  const p = localParts(start, tz);
  return fromLocal(p.year, p.month, p.day + n, DAY_START_HOUR, 0, 0, tz);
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
  /** Wake windows ending in this window: time awake between the previous sleep and each sleep starting here. */
  wakeWindows: number[];
  hasData: boolean;
}

export function dayStats<S extends SleepSpan>(sleeps: S[], start: number, now = Date.now(), tz?: string): DayStats<S> {
  const end = shiftWindow(start, 1, tz);
  const blocks: Block<S>[] = [];
  for (const s of sleeps) {
    const sEnd = s.endAt ?? now;
    if (s.startAt >= end || sEnd <= start) continue;
    blocks.push({ sleep: s, night: isNight(s, tz), from: Math.max(s.startAt, start), to: Math.min(sEnd, end) });
  }
  const startsHere = blocks.filter((b) => b.sleep.startAt >= start);
  const nights = startsHere.filter((b) => b.night);
  const ended = nights.filter((b) => b.sleep.endAt !== null);
  const sorted = [...sleeps].sort((a, b) => a.startAt - b.startAt);
  const wakeWindows: number[] = [];
  for (let i = 1; i < sorted.length; i++) {
    const s = sorted[i], prev = sorted[i - 1];
    if (s.startAt < start || s.startAt >= end || prev.endAt === null) continue;
    const gap = s.startAt - prev.endAt;
    if (gap > 0 && gap <= MAX_WAKE_WINDOW) wakeWindows.push(gap);
  }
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
    wakeWindows,
    hasData: blocks.length > 0,
  };
}

/** The last `n` day windows, oldest first, ending with the current one. */
export function lastDays<S extends SleepSpan>(sleeps: S[], n: number, now = Date.now(), tz?: string): DayStats<S>[] {
  const cur = windowStart(now, tz);
  return Array.from({ length: n }, (_, i) => dayStats(sleeps, shiftWindow(cur, i - n + 1, tz), now, tz));
}
