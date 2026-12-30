import { requireHuman, requirePerson } from './auth.js';
import type { DB } from './db.js';
import { notFound, readBody, type App, type Services } from './http.js';
import { HttpError, now, personIds } from './store.js';
import { fromLocal, localDate, localParts } from '../../server/src/localTime.js';

// The Today app's Today tab: things each family member does every day (vitamins, exercise), checked off by anyone.
// A check belongs to a local date, so each day starts with a fresh list and the old days stay as the record.
// Removing an item archives it (archived_at) so its record stays. Everyone sees and changes everything; AI
// assistants may read, add, rename and check off, but not remove.
//
// Its Calendar tab: events, things to do on one day only (daily_events). They are on the Today list on their date, and
// nowhere but in the calendar on other days, done or not. Unlike items they can be deleted: there's no record to keep.

const MAX_NAME = 80;
/** Days of record that come with each item: today and the 6 before. */
export const RECORD_DAYS = 7;
/** How far back a day can still be checked off (a forgotten tick). */
const EDITABLE_DAYS = RECORD_DAYS;

export interface DailyItemDTO {
  id: number;
  memberId: number;
  name: string;
  /** Local date (YYYY-MM-DD) it was added; days before it aren't missed. */
  since: string;
  /** Checked off on `date`: by whom (a user id) and when. */
  done: { by: number | null; at: number } | null;
  /** The days of `days` it was checked off. */
  doneDates: string[];
  createdAt: number;
}

/** Something to do on one day, from the calendar. */
export interface DailyEventDTO {
  id: number;
  memberId: number;
  name: string;
  /** Local date (YYYY-MM-DD). */
  date: string;
  done: { by: number | null; at: number } | null;
  createdAt: number;
}

/** The most days GET /api/daily/events gives at once. */
const MAX_EVENT_DAYS = 400;

const eventOut = (r: any): DailyEventDTO => ({
  id: r.id,
  memberId: r.member_id,
  name: r.name,
  date: r.date,
  done: r.done_at === null ? null : { by: r.done_by, at: r.done_at },
  createdAt: r.created_at,
});

const eventsBetween = (db: DB, from: string, to: string) =>
  (db.prepare('SELECT * FROM daily_events WHERE date >= ? AND date <= ? ORDER BY date, id').all(from, to) as any[]).map(eventOut);

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The local date `n` days after `date`. */
export function addDays(date: string, n: number, tz: string) {
  const [y, m, d] = date.split('-').map(Number);
  return localDate(fromLocal(y, m, d + n, 12, 0, 0, tz), tz);
}

/** Today's items, each with the record of the days before, and today's events. */
export function dailyList(db: DB, tz: string, t = now()) {
  const today = localDate(t, tz);
  const p = localParts(t, tz);
  const days = Array.from({ length: RECORD_DAYS }, (_, i) => addDays(today, i - RECORD_DAYS + 1, tz));
  const rows = db.prepare('SELECT * FROM daily_items WHERE archived_at IS NULL ORDER BY id').all() as any[];
  const checks = db.prepare('SELECT item_id, date, checked_by, checked_at FROM daily_checks WHERE date >= ? AND date <= ?').all(days[0], today) as any[];
  const items: DailyItemDTO[] = rows.map((r) => {
    const mine = checks.filter((c) => c.item_id === r.id);
    const todays = mine.find((c) => c.date === today);
    return {
      id: r.id,
      memberId: r.member_id,
      name: r.name,
      since: localDate(r.created_at, tz),
      done: todays ? { by: todays.checked_by, at: todays.checked_at } : null,
      doneDates: mine.map((c) => c.date).sort(),
      createdAt: r.created_at,
    };
  });
  return { today, days, nextDayAt: fromLocal(p.year, p.month, p.day + 1, 0, 0, 0, tz), items, events: eventsBetween(db, today, today) };
}

export interface HistoryItemDTO {
  id: number;
  memberId: number;
  name: string;
  /** First and last day it was on the list (local dates); until is null while it still is. */
  since: string;
  until: string | null;
  /** The days of the range it was checked off. */
  doneDates: string[];
  /** Days in a row it was checked off up to today (or yesterday, while today is still open); 0 once removed. */
  streak: number;
  /** The longest run of days in a row, ever. */
  bestStreak: number;
}

export const HISTORY_MAX_DAYS = 366;

/** The last `count` days (ending today) of every item that was on the list then, removed ones too. */
export function dailyHistory(db: DB, tz: string, count: number, t = now()) {
  const today = localDate(t, tz);
  const yesterday = addDays(today, -1, tz);
  const days = Array.from({ length: count }, (_, i) => addDays(today, i - count + 1, tz));
  const checks = db.prepare('SELECT item_id, date FROM daily_checks ORDER BY date').all() as { item_id: number; date: string }[];
  const items: HistoryItemDTO[] = [];
  for (const r of db.prepare('SELECT * FROM daily_items ORDER BY id').all() as any[]) {
    const since = localDate(r.created_at, tz);
    // Removed on a day: on the list until the day before, unless it was checked off that day.
    const dates = checks.filter((c) => c.item_id === r.id).map((c) => c.date);
    let until: string | null = null;
    if (r.archived_at !== null) {
      const removed = localDate(r.archived_at, tz);
      until = dates.includes(removed) ? removed : addDays(removed, -1, tz);
    }
    if (since > today || (until !== null && (until < since || until < days[0]))) continue;
    let best = 0;
    let run = 0;
    let prev = '';
    for (const d of dates) {
      run = prev && addDays(prev, 1, tz) === d ? run + 1 : 1;
      best = Math.max(best, run);
      prev = d;
    }
    let streak = 0;
    if (until === null) {
      const set = new Set(dates);
      for (let d = set.has(today) ? today : yesterday; set.has(d); d = addDays(d, -1, tz)) streak++;
    }
    items.push({
      id: r.id,
      memberId: r.member_id,
      name: r.name,
      since,
      until,
      doneDates: dates.filter((d) => d >= days[0] && d <= today),
      streak,
      bestStreak: best,
    });
  }
  return { today, days, items };
}

function parseName(v: unknown): string {
  const s = typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '';
  if (!s) throw new HttpError(400, 'Name is empty');
  if (s.length > MAX_NAME) throw new HttpError(400, 'Name is too long');
  return s;
}

export function parseDate(v: unknown, what = 'date'): string {
  // Through Date, so that 30 February isn't one.
  const t = typeof v === 'string' && DATE.test(v) ? Date.parse(`${v}T00:00Z`) : NaN;
  if (Number.isNaN(t) || new Date(t).toISOString().slice(0, 10) !== v) throw new HttpError(400, `${what} must be a date, YYYY-MM-DD`);
  return v;
}

function parseMember(db: DB, v: unknown): number {
  if (!Number.isInteger(v) || !db.prepare('SELECT 1 FROM family_members WHERE id = ?').get(v)) throw new HttpError(400, 'No such family member');
  return v as number;
}

export function registerDailyRoutes(app: App, s: Services) {
  const { db, hub, tz } = s;
  const person = requirePerson(s);
  const human = requireHuman(s);
  const get = (id: number) => db.prepare('SELECT * FROM daily_items WHERE id = ? AND archived_at IS NULL').get(id) as any;
  const changed = () => hub.publish(personIds(db), { type: 'daily.changed' });
  const itemOut = (id: number) => dailyList(db, tz).items.find((i) => i.id === id)!;

  app.get('/api/daily', person, (c) => c.json(dailyList(db, tz)));

  app.get('/api/daily/history', person, (c) => {
    const days = Number(c.req.query('days') ?? 30);
    if (!Number.isInteger(days) || days < 1 || days > HISTORY_MAX_DAYS) throw new HttpError(400, `days must be 1 to ${HISTORY_MAX_DAYS}`);
    return c.json(dailyHistory(db, tz, days));
  });

  app.post('/api/daily/items', person, async (c) => {
    const b = await readBody<{ memberId?: unknown; name?: unknown }>(c);
    const memberId = parseMember(db, b.memberId);
    const name = parseName(b.name);
    const id = Number(
      db.prepare('INSERT INTO daily_items (member_id, name, created_by, created_at) VALUES (?, ?, ?, ?)').run(memberId, name, c.get('user').id, now())
        .lastInsertRowid,
    );
    changed();
    return c.json({ item: itemOut(id) }, 201);
  });

  app.patch('/api/daily/items/:id', person, async (c) => {
    const cur = get(Number(c.req.param('id')));
    if (!cur) return notFound(c);
    const b = await readBody<{ memberId?: unknown; name?: unknown }>(c);
    const name = b.name === undefined ? cur.name : parseName(b.name);
    const memberId = b.memberId === undefined ? cur.member_id : parseMember(db, b.memberId);
    db.prepare('UPDATE daily_items SET name = ?, member_id = ? WHERE id = ?').run(name, memberId, cur.id);
    changed();
    return c.json({ item: itemOut(cur.id) });
  });

  // Checks an item off (done: true) or not, today unless `date` names one of the last days.
  app.put('/api/daily/items/:id/done', person, async (c) => {
    const cur = get(Number(c.req.param('id')));
    if (!cur) return notFound(c);
    const b = await readBody<{ done?: unknown; date?: unknown }>(c);
    if (typeof b.done !== 'boolean') throw new HttpError(400, 'done must be true or false');
    const today = localDate(now(), tz);
    const date = b.date === undefined ? today : parseDate(b.date);
    if (date > today || date <= addDays(today, -EDITABLE_DAYS, tz)) throw new HttpError(400, `Only the last ${EDITABLE_DAYS} days can be changed`);
    if (date < localDate(cur.created_at, tz)) throw new HttpError(400, `${cur.name} wasn't on the list yet then`);
    if (b.done)
      db.prepare('INSERT OR IGNORE INTO daily_checks (item_id, date, checked_by, checked_at) VALUES (?, ?, ?, ?)').run(cur.id, date, c.get('user').id, now());
    else db.prepare('DELETE FROM daily_checks WHERE item_id = ? AND date = ?').run(cur.id, date);
    changed();
    return c.json({ item: itemOut(cur.id) });
  });

  // Today for the person asking, for the Android app's home screen widget (TodayWidget.java). member is null when nobody in
  // the family is linked to their sign-in.
  app.get('/api/daily/mine', person, (c) => {
    const member = db.prepare('SELECT id, name FROM family_members WHERE user_id = ?').get(c.get('user').id) as { id: number; name: string } | undefined;
    const { today, nextDayAt, items, events } = dailyList(db, tz);
    const mine = [...events, ...items].filter((i) => i.memberId === member?.id).map((i) => ({ name: i.name, done: !!i.done }));
    return c.json({ today, nextDayAt, member: member ?? null, items: mine });
  });

  // ----- The calendar -----

  const getEvent = (id: number) => db.prepare('SELECT * FROM daily_events WHERE id = ?').get(id) as any;

  app.get('/api/daily/events', person, (c) => {
    const from = parseDate(c.req.query('from'), 'from');
    const to = parseDate(c.req.query('to'), 'to');
    if (Date.parse(to) - Date.parse(from) > MAX_EVENT_DAYS * 86_400_000) throw new HttpError(400, `At most ${MAX_EVENT_DAYS} days at once`);
    return c.json({ events: eventsBetween(db, from, to) });
  });

  app.post('/api/daily/events', person, async (c) => {
    const b = await readBody<{ memberId?: unknown; name?: unknown; date?: unknown }>(c);
    const memberId = parseMember(db, b.memberId);
    const name = parseName(b.name);
    const date = parseDate(b.date);
    const id = Number(
      db.prepare('INSERT INTO daily_events (member_id, name, date, created_by, created_at) VALUES (?, ?, ?, ?, ?)').run(memberId, name, date, c.get('user').id, now())
        .lastInsertRowid,
    );
    changed();
    return c.json({ event: eventOut(getEvent(id)) }, 201);
  });

  app.patch('/api/daily/events/:id', person, async (c) => {
    const cur = getEvent(Number(c.req.param('id')));
    if (!cur) return notFound(c);
    const b = await readBody<{ memberId?: unknown; name?: unknown; date?: unknown }>(c);
    const name = b.name === undefined ? cur.name : parseName(b.name);
    const memberId = b.memberId === undefined ? cur.member_id : parseMember(db, b.memberId);
    const date = b.date === undefined ? cur.date : parseDate(b.date);
    db.prepare('UPDATE daily_events SET name = ?, member_id = ?, date = ? WHERE id = ?').run(name, memberId, date, cur.id);
    changed();
    return c.json({ event: eventOut(getEvent(cur.id)) });
  });

  // On any day: done early, or ticked afterwards.
  app.put('/api/daily/events/:id/done', person, async (c) => {
    const cur = getEvent(Number(c.req.param('id')));
    if (!cur) return notFound(c);
    const b = await readBody<{ done?: unknown }>(c);
    if (typeof b.done !== 'boolean') throw new HttpError(400, 'done must be true or false');
    if (!b.done) db.prepare('UPDATE daily_events SET done_by = NULL, done_at = NULL WHERE id = ?').run(cur.id);
    else if (cur.done_at === null) db.prepare('UPDATE daily_events SET done_by = ?, done_at = ? WHERE id = ?').run(c.get('user').id, now(), cur.id);
    changed();
    return c.json({ event: eventOut(getEvent(cur.id)) });
  });

  app.delete('/api/daily/events/:id', human, (c) => {
    if (!db.prepare('DELETE FROM daily_events WHERE id = ?').run(Number(c.req.param('id'))).changes) return notFound(c);
    changed();
    return c.json({ ok: true });
  });

  // Off the list from now on; its record stays.
  app.delete('/api/daily/items/:id', human, (c) => {
    const cur = get(Number(c.req.param('id')));
    if (!cur) return notFound(c);
    db.prepare('UPDATE daily_items SET archived_at = ? WHERE id = ?').run(now(), cur.id);
    changed();
    return c.json({ ok: true });
  });
}
