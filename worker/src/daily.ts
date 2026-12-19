import { requireHuman, requirePerson } from './auth.js';
import type { DB } from './db.js';
import { notFound, readBody, type App, type Services } from './http.js';
import { HttpError, now, personIds } from './store.js';
import { fromLocal, localDate, localParts } from '../../server/src/localTime.js';

// The Health app's Daily tab: things each family member does every day (vitamins, exercise), checked off by anyone.
// A check belongs to a local date, so each day starts with a fresh list and the old days stay as the record.
// Removing an item archives it (archived_at) so its record stays. Everyone sees and changes everything; AI
// assistants may read, add, rename and check off, but not remove.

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

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The local date `n` days after `date`. */
function addDays(date: string, n: number, tz: string) {
  const [y, m, d] = date.split('-').map(Number);
  return localDate(fromLocal(y, m, d + n, 12, 0, 0, tz), tz);
}

/** Today's items, each with the record of the days before. */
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
  return { today, days, nextDayAt: fromLocal(p.year, p.month, p.day + 1, 0, 0, 0, tz), items };
}

function parseName(v: unknown): string {
  const s = typeof v === 'string' ? v.trim().replace(/\s+/g, ' ') : '';
  if (!s) throw new HttpError(400, 'Name is empty');
  if (s.length > MAX_NAME) throw new HttpError(400, 'Name is too long');
  return s;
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
    const date = b.date === undefined ? today : b.date;
    if (typeof date !== 'string' || !DATE.test(date)) throw new HttpError(400, 'date must be YYYY-MM-DD');
    if (date > today || date <= addDays(today, -EDITABLE_DAYS, tz)) throw new HttpError(400, `Only the last ${EDITABLE_DAYS} days can be changed`);
    if (date < localDate(cur.created_at, tz)) throw new HttpError(400, `${cur.name} wasn't on the list yet then`);
    if (b.done)
      db.prepare('INSERT OR IGNORE INTO daily_checks (item_id, date, checked_by, checked_at) VALUES (?, ?, ?, ?)').run(cur.id, date, c.get('user').id, now());
    else db.prepare('DELETE FROM daily_checks WHERE item_id = ? AND date = ?').run(cur.id, date);
    changed();
    return c.json({ item: itemOut(cur.id) });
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
