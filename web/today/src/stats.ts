import type { HistoryItem } from './api';

// Statistics for the History tab. Today counts only once it's checked off: the day isn't over yet.

/** Whether the item was on the list that day. */
export const onList = (i: HistoryItem, day: string) => day >= i.since && (i.until === null || day <= i.until);

/** The days that count for an item: on the list, and over (or today, once done). */
export function counted(i: HistoryItem, days: string[], today: string) {
  return days.filter((d) => onList(i, d) && (d !== today || i.doneDates.includes(d)));
}

/** Done and counted days of a set of items over `days`. */
export function tally(items: HistoryItem[], days: string[], today: string) {
  let done = 0;
  let total = 0;
  for (const i of items) {
    const c = counted(i, days, today);
    total += c.length;
    done += c.filter((d) => i.doneDates.includes(d)).length;
  }
  return { done, total };
}

export const percent = ({ done, total }: { done: number; total: number }) => (total ? Math.round((done / total) * 100) : null);

/** Monday = 0 … Sunday = 6. */
export const weekday = (d: string) => (new Date(`${d}T00:00Z`).getUTCDay() + 6) % 7;

export const dayLabel = (d: string) =>
  new Date(`${d}T12:00`).toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
