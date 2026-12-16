// Calendar arithmetic in a named time zone, for code that runs where the process' own zone is UTC (Workers). Without a
// zone everything uses the process' local time (the browser's, or TZ). No dependencies: the web apps import this too.

export interface LocalParts {
  year: number;
  /** 1–12 */
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

const formats = new Map<string, Intl.DateTimeFormat>();

function format(tz: string) {
  let f = formats.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formats.set(tz, f);
  }
  return f;
}

/** What the clock and calendar show at `t`. */
export function localParts(t: number, tz?: string): LocalParts {
  if (!tz) {
    const d = new Date(t);
    return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), hour: d.getHours(), minute: d.getMinutes(), second: d.getSeconds() };
  }
  const p = Object.fromEntries(format(tz).formatToParts(t).map((x) => [x.type, Number(x.value)]));
  return { year: p.year, month: p.month, day: p.day, hour: p.hour, minute: p.minute, second: p.second };
}

/** Minutes and all: how far the zone is ahead of UTC at `t`, in ms. */
function offset(t: number, tz: string) {
  const p = localParts(t, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(t / 1000) * 1000;
}

/**
 * The moment the clock shows this. Like new Date(y, m, d, …): days and months may overflow (day 0, hour 25), a time that
 * happens twice (autumn) is the first one, and one that is skipped (spring) is moved on by the hour skipped.
 */
export function fromLocal(year: number, month: number, day: number, hour = 0, minute = 0, second = 0, tz?: string): number {
  if (!tz) return new Date(year, month - 1, day, hour, minute, second).getTime();
  const wall = Date.UTC(year, month - 1, day, hour, minute, second);
  const before = offset(wall - 86_400_000, tz);
  const first = wall - before;
  if (offset(first, tz) === before) return first;
  const after = offset(wall + 86_400_000, tz);
  return offset(wall - after, tz) === after ? wall - after : first;
}

const two = (n: number) => String(n).padStart(2, '0');

/** YYYY-MM-DD */
export function localDate(t: number, tz?: string): string {
  const p = localParts(t, tz);
  return `${p.year}-${two(p.month)}-${two(p.day)}`;
}

/** YYYY-MM-DD HH:MM */
export function localDateTime(t: number, tz?: string): string {
  const p = localParts(t, tz);
  return `${localDate(t, tz)} ${two(p.hour)}:${two(p.minute)}`;
}
